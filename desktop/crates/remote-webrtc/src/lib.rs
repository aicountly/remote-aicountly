//! The WebRTC seam.
//!
//! The agent talks to [`PeerSession`] and to nothing else. Which library is
//! behind it is a decision made once, here, and changing it later is a change
//! to this crate and to no other — which is the whole reason the trait exists.
//!
//! # It reuses the existing architecture, and adds nothing
//!
//! There is no second relay protocol and no second signalling service. The
//! agent obtains a signalling token from the same
//! `POST /sessions/{uuid}/signalling-token` endpoint the browser uses, gets
//! its ICE configuration in the same response, joins the same room, exchanges
//! the same `offer` / `answer` / `ice-candidate` messages, and speaks the same
//! `aicountly-remote` data channel for chat and files. The API is the
//! authority; the signalling service verifies and relays.
//!
//! # No TURN credential is ever built into this binary
//!
//! [`IceConfiguration`] is deserialised from the API's per-session response.
//! There is no constant here, no environment variable, and no field a build
//! could bake one into — a credential in a shipped binary is a credential
//! anybody who downloads the installer has.
//!
//! # Screen frames
//!
//! Frames go from [`remote_device::Frame`] into the H.264 encoder in
//! [`video`] and out over SRTP. They are never written to disk, never sent to
//! the API, never retained past the encode. There is no method here that
//! would let them be.

#![forbid(unsafe_code)]
#![deny(missing_docs)]

use std::fmt;

use remote_device::{CaptureProfile, Frame};
use serde::{Deserialize, Serialize};

pub mod audio;
pub mod video;

#[cfg(feature = "webrtc-rs")]
pub mod webrtc_rs;

/// The ICE servers for one session, exactly as the API sent them.
///
/// Obtained per session from
/// `POST /v1/remote/sessions/{uuid}/signalling-token`, never configured
/// locally. When `relay_available` is false the API is telling us no TURN is
/// configured — which the interface says out loud rather than showing
/// "Reconnecting…" forever at a peer it will never reach.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IceConfiguration {
    /// The `RTCIceServer` list, in the browser's own shape.
    #[serde(default)]
    pub ice_servers: Vec<serde_json::Value>,
    /// Whether a relay exists at all.
    #[serde(default)]
    pub relay_available: bool,
}

impl IceConfiguration {
    /// Whether anything at all was configured.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.ice_servers.is_empty()
    }

    /// The number of servers, for the diagnostics panel.
    ///
    /// The count, never the list: an ICE server entry carries an ephemeral
    /// TURN username and credential, and a diagnostics panel is a screenshot
    /// waiting to happen.
    #[must_use]
    pub fn server_count(&self) -> usize {
        self.ice_servers.len()
    }
}

/// How a peer connection is going.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerState {
    /// Not started.
    New,
    /// Gathering and checking candidates.
    Connecting,
    /// Media and data are flowing.
    Connected,
    /// Lost, and trying to recover.
    Disconnected,
    /// Gone for good.
    Failed,
    /// Closed deliberately.
    Closed,
}

impl PeerState {
    /// Whether media is flowing.
    #[must_use]
    pub fn is_live(self) -> bool {
        matches!(self, Self::Connected)
    }

    /// Whether this is the end of the road.
    #[must_use]
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Failed | Self::Closed)
    }
}

/// What the transport tells the agent about the link.
///
/// [`Congestion`] is what drives capture quality: the encoder cannot know that
/// the network has stopped keeping up, and a capture that keeps producing
/// 1080p30 into a link that cannot carry it grows a queue of frames nobody
/// will ever see.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Congestion {
    /// What the transport thinks the link will carry, bits per second.
    pub available_bitrate_bps: Option<u64>,
    /// Fraction of packets lost, 0.0–1.0.
    pub packet_loss: f64,
    /// Round-trip time in milliseconds.
    pub round_trip_ms: f64,
}

impl Congestion {
    /// Whether the capture should step down.
    ///
    /// Deliberately conservative on both sides. Reacting to a single bad
    /// reading makes the session oscillate; not reacting at all makes it
    /// stutter and never recover.
    #[must_use]
    pub fn should_degrade(&self) -> bool {
        self.packet_loss > 0.08 || self.round_trip_ms > 500.0
    }

    /// Whether there is headroom to step back up.
    #[must_use]
    pub fn should_improve(&self) -> bool {
        self.packet_loss < 0.01 && self.round_trip_ms < 150.0
    }

    /// The profile this reading suggests.
    #[must_use]
    pub fn adjust(&self, profile: CaptureProfile) -> CaptureProfile {
        if self.should_degrade() {
            return profile.degraded();
        }

        if self.should_improve() {
            return profile.improved();
        }

        profile
    }
}

/// Works out, reading by reading, how much the link will carry.
///
/// The encoder holds an average bitrate and knows nothing about the link. A
/// session that goes on sending 3 Mbit/s into an uplink that carries 1 does
/// not lose packets at first: they wait — in the router, in a relay's TCP
/// buffer — and the picture arrives later and later, seconds behind what the
/// person at the computer is doing, until the queue overflows. This reads the
/// three signs of that queue and lowers the rate the moment one appears:
///
/// * the browser's own estimate (REMB) dropping, which it does when packets
///   start arriving later than they were sent;
/// * the round trip rising well above the lowest this session has seen;
/// * packets being lost.
///
/// Down by a quarter at a time (or straight to the browser's figure), then a
/// reading's pause for the queue to drain; up by an eighth after two quiet
/// readings. Multiplicative down and gentle up, the shape every congestion
/// controller has, because the cost of too much is seconds of lag and the
/// cost of too little is a slightly softer picture.
#[derive(Debug, Clone, PartialEq)]
pub struct RateGovernor {
    ceiling_bps: u32,
    rate_bps: u32,
    lowest_round_trip_ms: Option<f64>,
    last_estimate_bps: Option<u64>,
    quiet_readings: u32,
    pause: u32,
}

impl RateGovernor {
    /// Below this a screen is not worth sending.
    pub const FLOOR_BPS: u32 = 250_000;

    /// A governor that starts at `ceiling_bps` — what the chosen quality
    /// would send on a link with room — and never goes above it.
    #[must_use]
    pub fn new(ceiling_bps: u32) -> Self {
        let ceiling_bps = ceiling_bps.max(Self::FLOOR_BPS);

        Self {
            ceiling_bps,
            rate_bps: ceiling_bps,
            lowest_round_trip_ms: None,
            last_estimate_bps: None,
            quiet_readings: 0,
            pause: 0,
        }
    }

    /// The rate in force.
    #[must_use]
    pub fn rate_bps(&self) -> u32 {
        self.rate_bps
    }

    /// The rate it never exceeds.
    #[must_use]
    pub fn ceiling_bps(&self) -> u32 {
        self.ceiling_bps
    }

    /// Take a reading and return the rate to send at from here.
    pub fn observe(&mut self, reading: &Congestion) -> u32 {
        let round_trip = reading.round_trip_ms;

        // The lowest round trip is the path with nothing queued on it. It
        // creeps up a little each reading so a session that moves to a longer
        // path is not held to the shorter one's figure for ever.
        if round_trip > 0.0 {
            let crept = self.lowest_round_trip_ms.map(|lowest| lowest * 1.02);
            self.lowest_round_trip_ms = Some(crept.map_or(round_trip, |c| c.min(round_trip)));
        }

        let queued = round_trip > 0.0
            && self
                .lowest_round_trip_ms
                .is_some_and(|lowest| round_trip > lowest + (lowest * 0.75).max(150.0));

        let estimate_fell = match (self.last_estimate_bps, reading.available_bitrate_bps) {
            (Some(before), Some(now)) => now.saturating_mul(100) < before.saturating_mul(90),
            _ => false,
        };
        // The browser's figure also caps the rate outright once it is below
        // it by a margin: it only ever rises towards what it is being sent.
        let estimate_below = reading
            .available_bitrate_bps
            .is_some_and(|now| estimate_fell && now < u64::from(self.rate_bps));

        if reading.available_bitrate_bps.is_some() {
            self.last_estimate_bps = reading.available_bitrate_bps;
        }

        let lossy = reading.packet_loss > 0.04;

        if self.pause > 0 {
            // The reading after a step down describes the link as it was
            // before the step: acting on it too would step twice for one
            // queue.
            self.pause -= 1;
            self.quiet_readings = 0;

            return self.rate_bps;
        }

        if queued || lossy || estimate_fell {
            let mut next = u64::from(self.rate_bps) * 3 / 4;

            if estimate_below {
                if let Some(estimate) = reading.available_bitrate_bps {
                    next = next.min(estimate * 9 / 10);
                }
            }

            self.rate_bps = u32::try_from(next)
                .unwrap_or(self.ceiling_bps)
                .clamp(Self::FLOOR_BPS, self.ceiling_bps);
            self.quiet_readings = 0;
            self.pause = 1;

            return self.rate_bps;
        }

        self.quiet_readings += 1;

        if self.quiet_readings >= 2 && reading.packet_loss < 0.01 {
            self.rate_bps = (self.rate_bps + self.rate_bps / 8).min(self.ceiling_bps);
        }

        self.rate_bps
    }
}

/// A message from the signalling service, to be handed to the session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum SignalMessage {
    /// An SDP offer from the peer.
    Offer {
        /// Who sent it.
        from: String,
        /// The SDP.
        payload: serde_json::Value,
    },
    /// An SDP answer.
    Answer {
        /// Who sent it.
        from: String,
        /// The SDP.
        payload: serde_json::Value,
    },
    /// A trickled ICE candidate.
    IceCandidate {
        /// Who sent it.
        from: String,
        /// The candidate.
        payload: serde_json::Value,
    },
}

/// Where control messages go as they arrive. See
/// [`PeerSession::set_control_sink`].
///
/// Called from the connection's own reader, never from the host's loop, so it
/// must not wait on anything the loop holds.
pub type ControlSink = std::sync::Arc<dyn Fn(Vec<u8>) + Send + Sync>;

/// One peer connection, as the agent uses it.
///
/// Async, because everything underneath is. Deliberately small: the agent
/// negotiates, sends frames, sends and receives on two data channels, reads
/// congestion, and closes.
#[allow(async_fn_in_trait)]
pub trait PeerSession: Send {
    /// Create the offer, and with it the data channels.
    async fn create_offer(&mut self) -> Result<serde_json::Value, WebRtcError>;

    /// Accept a peer's offer and produce the answer.
    async fn accept_offer(
        &mut self,
        offer: serde_json::Value,
    ) -> Result<serde_json::Value, WebRtcError>;

    /// Accept the answer to our offer.
    async fn accept_answer(&mut self, answer: serde_json::Value) -> Result<(), WebRtcError>;

    /// Add a trickled candidate.
    async fn add_ice_candidate(&mut self, candidate: serde_json::Value) -> Result<(), WebRtcError>;

    /// Local candidates gathered since the last call, drained.
    ///
    /// Drained rather than accumulated: the signalling client trickles each
    /// one exactly once, and a candidate re-sent after a reconnect is one the
    /// peer has already tried.
    fn take_local_candidates(&mut self) -> Vec<serde_json::Value>;

    /// Push one captured frame into the encoder.
    ///
    /// Takes the frame by value and drops it: nothing here retains a frame,
    /// and there is no method that would return one.
    ///
    /// The frame is the capture's own: [`remote_device::PixelFormat::Bgra8`]
    /// as `ScreenCaptureProvider::next_frame` returns it on Windows, `Rgba8`,
    /// or `I420`, at any size and with any row padding. It is cropped to even
    /// dimensions, scaled down to the session's [`CaptureProfile`] if it is
    /// larger, encoded as H.264 and sent. `timestamp_us` should be the capture
    /// time on any clock — Windows stamps microseconds since 1970, the Mac
    /// capture microseconds since it started — because only the differences
    /// between frames are used: they become the RTP timestamps, so a still
    /// screen's gaps reach the viewer as gaps. A timestamp that stands still,
    /// runs backwards or leaps ahead of the wall clock is replaced by the
    /// wall-clock gap.
    ///
    /// `Ok(())` does not promise the frame was sent. A frame is deliberately
    /// dropped — and that is not an error — when the connection is not yet
    /// (or not currently) up, when it arrives faster than the profile's frame
    /// rate, or when the encoder's rate control skips it to stay inside the
    /// bitrate. Each of those is the alternative to a queue.
    ///
    /// # Errors
    ///
    /// [`WebRtcError::Media`] for a frame that does not describe its own
    /// bytes, a layout the encoder does not take (`Nv12`), a session with no
    /// video track (a control-only session), or a viewer whose browser did
    /// not accept H.264 — and [`video::CODEC_UNAVAILABLE`] when this computer
    /// has no H.264 codec to encode with (Cisco's has not been downloaded, or
    /// was switched off), which [`WebRtcError::is_codec_unavailable`]
    /// recognises: the connection is fine, and the host should say so rather
    /// than send nothing in silence. [`WebRtcError::WrongState`] once the
    /// connection has failed or been closed.
    async fn send_frame(&mut self, frame: Frame) -> Result<(), WebRtcError>;

    /// Send the picture that was sent last once more, as a keyframe, if the
    /// viewer is waiting for one.
    ///
    /// For the turns in which the capture had nothing new: a capture that
    /// delivers on change is silent while the desktop is still, and a viewer
    /// who joined or lost a packet just then would otherwise look at nothing
    /// until something on the screen moved. Does nothing when no keyframe has
    /// been asked for, or when no frame has been sent yet.
    ///
    /// A session with no video track has nothing to do, which is the default.
    async fn refresh_picture(&mut self) -> Result<(), WebRtcError> {
        Ok(())
    }

    /// Make the next frame sent an IDR — a keyframe a decoder can start from
    /// with no history.
    ///
    /// The session already asks for one itself when the connection comes up
    /// (and comes back up), and whenever the viewer's browser reports a lost
    /// picture with a PLI or FIR. This is for the host's own reasons: a new
    /// viewer joining a session, or a switch to a different monitor.
    ///
    /// A session with no video track has nothing to do, which is the default.
    fn request_keyframe(&mut self) {}

    /// Follow a new capture profile: a quality change from the interface, or
    /// a step `Congestion::adjust` suggested.
    ///
    /// The encoder takes its ceiling, frame rate and bitrate from the profile,
    /// so the host passes the same profile here that it passes to
    /// `ScreenCaptureProvider::reconfigure`. A change that reshapes the stream
    /// restarts it with a keyframe at the next frame.
    ///
    /// A session with no video track has nothing to do, which is the default.
    fn set_capture_profile(&mut self, profile: CaptureProfile) {
        let _ = profile;
    }

    /// Hold what the screen track sends to `bits_per_second`, which is what
    /// a [`RateGovernor`] has worked out the link will carry; `None` for no
    /// limit beyond the profile's own.
    ///
    /// A session with no video track has nothing to do, which is the default.
    fn set_send_budget(&mut self, bits_per_second: Option<u32>) {
        let _ = bits_per_second;
    }

    /// Send a control-protocol message on the control channel.
    async fn send_control(&mut self, bytes: &[u8]) -> Result<(), WebRtcError>;

    /// Take whatever has arrived on the control channel since the last call.
    ///
    /// **Never waits.** It returns what is there — usually nothing — and the
    /// caller's loop carries on. Messages handed to a [`ControlSink`] are not
    /// returned here as well.
    async fn receive_control(&mut self) -> Result<Vec<Vec<u8>>, WebRtcError>;

    /// Where to hand the computer's sound, if this session has a sound track.
    ///
    /// A session that shows a screen always has one — it is offered beside
    /// the screen track, so switching the sound on mid-session needs no
    /// renegotiation — and nothing is ever sent on it unless the host hands
    /// sound in here. The handle can go to another thread; see
    /// [`audio::AudioSink`]. `None` for a control-only session, and by
    /// default.
    fn audio_sink(&self) -> Option<audio::AudioSink> {
        None
    }

    /// Hand every control message to `sink` the moment it arrives, instead of
    /// holding it for the next [`PeerSession::receive_control`].
    ///
    /// Input is latency: a mouse that waits for the host's loop to come round
    /// — past a frame being encoded, or a question to the API — is a mouse
    /// that lags and stutters. With a sink, a message is applied as it is
    /// read off the channel, whatever the loop is doing.
    ///
    /// The default keeps messages for `receive_control`, which is what a
    /// session with no reader of its own (a test's fake) does.
    fn set_control_sink(&mut self, sink: ControlSink) {
        let _ = sink;
    }

    /// Whether the control channel is open, so a message sent now is
    /// delivered rather than refused. A companion sends its monitor layout the
    /// moment this turns true.
    async fn control_channel_open(&mut self) -> bool;

    /// The connection's current state.
    fn state(&self) -> PeerState;

    /// The most recent congestion reading, if the transport has produced one.
    async fn congestion(&self) -> Option<Congestion>;

    /// Close everything.
    async fn close(&mut self) -> Result<(), WebRtcError>;
}

/// Builds peer sessions.
///
/// The agent holds one of these and never names the implementation, which is
/// what makes swapping it a one-file change.
#[allow(async_fn_in_trait)]
pub trait PeerSessionFactory: Send + Sync {
    /// The session type this factory produces.
    type Session: PeerSession;

    /// Create a session for one peer, using the ICE configuration the API gave
    /// us for this session.
    ///
    /// The session offers one H.264 video track, encoded under `profile`
    /// (see [`PeerSession::set_capture_profile`] to change it later).
    async fn create(
        &self,
        ice: IceConfiguration,
        profile: CaptureProfile,
    ) -> Result<Self::Session, WebRtcError>;

    /// Create a **control-only** session: data channels, and no video track.
    ///
    /// What a control companion uses. The picture comes from its owner's
    /// browser, so the companion offers no media at all — not an empty track
    /// it never fills, which a browser would still try to render. It never
    /// makes the first offer either: it answers the controller's.
    async fn create_control_only(
        &self,
        ice: IceConfiguration,
    ) -> Result<Self::Session, WebRtcError>;

    /// A name for the diagnostics panel: "webrtc-rs 0.20".
    fn implementation(&self) -> &'static str;
}

/// Why a WebRTC operation failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum WebRtcError {
    /// The peer connection could not be created.
    #[error("the secure connection could not be created: {0}")]
    Setup(String),

    /// SDP that could not be used.
    #[error("the session description was not usable: {0}")]
    Sdp(String),

    /// A data channel operation failed.
    #[error("the data channel failed: {0}")]
    DataChannel(String),

    /// The frame could not be encoded or sent.
    #[error("the video track failed: {0}")]
    Media(String),

    /// The connection is not in a state where this makes sense.
    #[error("the connection is {0:?}")]
    WrongState(PeerState),

    /// This build has no WebRTC implementation compiled in.
    ///
    /// Only reachable when the `webrtc-rs` feature is off, which is how CI
    /// type-checks the abstraction without building the media stack.
    #[error("this build has no WebRTC implementation")]
    NotCompiledIn,
}

impl WebRtcError {
    /// Whether this is a frame that could not be sent because there is no
    /// H.264 codec on this computer — [`video::CODEC_UNAVAILABLE`]. Not a
    /// broken connection and not a bad frame: the host carries on, and says
    /// so to the person at the computer, who can switch the codec on.
    #[must_use]
    pub fn is_codec_unavailable(&self) -> bool {
        matches!(self, Self::Media(message) if message == video::CODEC_UNAVAILABLE)
    }
}

/// A session identifier and the participant it belongs to.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionIdentity {
    /// The session.
    pub session_uuid: String,
    /// This agent's participant row in it.
    pub participant_uuid: String,
    /// The room to join, which is the session uuid.
    pub room: String,
}

/// Prints the identifiers, which are not secrets, and never a token.
impl fmt::Debug for SessionIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionIdentity")
            .field("session_uuid", &self.session_uuid)
            .field("participant_uuid", &self.participant_uuid)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reading(packet_loss: f64, round_trip_ms: f64) -> Congestion {
        Congestion {
            available_bitrate_bps: Some(2_000_000),
            packet_loss,
            round_trip_ms,
        }
    }

    /// A capture that keeps producing 1080p30 into a link that cannot carry it
    /// grows a queue of frames nobody will ever see.
    #[test]
    fn a_congested_link_steps_the_capture_down() {
        let profile = CaptureProfile::adaptive();

        let degraded = reading(0.15, 120.0).adjust(profile);
        assert!(degraded.max_dimension < profile.max_dimension);

        let slow = reading(0.0, 900.0).adjust(profile);
        assert!(slow.max_dimension < profile.max_dimension);
    }

    /// The host tells a missing codec from every other media failure, and the
    /// message says what to switch on.
    #[test]
    fn a_missing_codec_is_recognised_and_names_the_setting() {
        let missing = WebRtcError::Media(video::CODEC_UNAVAILABLE.to_owned());

        assert!(missing.is_codec_unavailable());
        assert!(video::CODEC_UNAVAILABLE.starts_with("the H.264 codec is not installed"));
        assert!(video::CODEC_UNAVAILABLE
            .contains("OpenH264 Video Codec provided by Cisco Systems, Inc."));
        assert!(video::CODEC_UNAVAILABLE.contains("App settings"));

        assert!(
            !WebRtcError::Media("the viewer's browser did not accept H.264 video".into())
                .is_codec_unavailable()
        );
        assert!(!WebRtcError::WrongState(PeerState::Closed).is_codec_unavailable());
    }

    #[test]
    fn a_healthy_link_steps_it_back_up_towards_the_ceiling() {
        let degraded = CaptureProfile::adaptive().degraded().degraded();

        let improved = reading(0.0, 20.0).adjust(degraded);

        assert!(improved.max_dimension >= degraded.max_dimension);
    }

    /// Reacting to every reading makes the session oscillate. A middling link
    /// is left alone.
    #[test]
    fn a_middling_link_is_left_alone() {
        let profile = CaptureProfile::adaptive();
        let middling = reading(0.03, 300.0);

        assert!(!middling.should_degrade());
        assert!(!middling.should_improve());
        assert_eq!(middling.adjust(profile), profile);
    }

    #[test]
    fn peer_states_answer_the_two_questions_the_ui_asks() {
        assert!(PeerState::Connected.is_live());
        assert!(!PeerState::Connecting.is_live());

        assert!(PeerState::Failed.is_terminal());
        assert!(PeerState::Closed.is_terminal());
        assert!(!PeerState::Disconnected.is_terminal());
    }

    /// The ICE configuration is deserialised from the API's response. There is
    /// no constant and no field a build could bake a credential into.
    #[test]
    fn the_ice_configuration_comes_from_the_api_and_nowhere_else() {
        let from_api: IceConfiguration = serde_json::from_str(
            r#"{
                "iceServers": [
                    {"urls": ["stun:stun.l.google.com:19302"]},
                    {"urls": ["turn:turn.aicountly.com:3478"], "username": "1770000000", "credential": "ephemeral"}
                ],
                "relayAvailable": true
            }"#,
        )
        .expect("parses the API's shape");

        assert_eq!(from_api.server_count(), 2);
        assert!(from_api.relay_available);

        // The default is empty: nothing is configured until the API says so.
        let default = IceConfiguration::default();
        assert!(default.is_empty());
        assert!(!default.relay_available);
    }

    /// A diagnostics panel showing the ICE list would show an ephemeral TURN
    /// credential — and a diagnostics panel is a screenshot waiting to happen.
    #[test]
    fn the_diagnostics_view_of_ice_is_a_count_not_a_list() {
        let ice = IceConfiguration {
            ice_servers: vec![serde_json::json!({
                "urls": ["turn:turn.aicountly.com:3478"],
                "username": "1770000000",
                "credential": "a-real-ephemeral-credential"
            })],
            relay_available: true,
        };

        assert_eq!(ice.server_count(), 1);
        assert!(!format!("{}", ice.server_count()).contains("credential"));
    }

    #[test]
    fn signal_messages_match_the_signalling_services_wire_format() {
        let offer: SignalMessage = serde_json::from_str(
            r#"{"type":"offer","from":"peer-uuid","payload":{"sdp":"v=0","type":"offer"}}"#,
        )
        .expect("parses");

        assert!(matches!(offer, SignalMessage::Offer { .. }));

        let candidate: SignalMessage = serde_json::from_str(
            r#"{"type":"ice-candidate","from":"peer-uuid","payload":{"candidate":"candidate:1"}}"#,
        )
        .expect("parses");

        assert!(matches!(candidate, SignalMessage::IceCandidate { .. }));
    }

    #[test]
    fn a_session_identity_prints_no_credential() {
        let identity = SessionIdentity {
            session_uuid: "session-uuid".into(),
            participant_uuid: "participant-uuid".into(),
            room: "session-uuid".into(),
        };

        let rendered = format!("{identity:?}");

        assert!(rendered.contains("session_uuid"));
        assert!(!rendered.to_lowercase().contains("token"));
    }

    fn link(estimate: Option<u64>, packet_loss: f64, round_trip_ms: f64) -> Congestion {
        Congestion {
            available_bitrate_bps: estimate,
            packet_loss,
            round_trip_ms,
        }
    }

    /// A link with room is sent the quality that was chosen, and no more.
    #[test]
    fn a_clear_link_is_sent_the_whole_rate() {
        let mut governor = RateGovernor::new(3_700_000);

        for _ in 0..30 {
            assert_eq!(governor.observe(&link(None, 0.0, 40.0)), 3_700_000);
        }
    }

    /// The round trip climbing above the path's own is a queue building:
    /// the rate comes down before anything is lost, pauses a reading, and
    /// keeps coming down while the queue is still there.
    #[test]
    fn a_growing_round_trip_brings_the_rate_down() {
        let mut governor = RateGovernor::new(4_000_000);

        governor.observe(&link(None, 0.0, 40.0));
        assert_eq!(governor.observe(&link(None, 0.0, 400.0)), 3_000_000);
        assert_eq!(
            governor.observe(&link(None, 0.0, 900.0)),
            3_000_000,
            "the pause"
        );
        assert_eq!(governor.observe(&link(None, 0.0, 900.0)), 2_250_000);
    }

    /// A far-away viewer has a long round trip and no queue: not congestion.
    #[test]
    fn a_long_but_steady_path_is_not_a_queue() {
        let mut governor = RateGovernor::new(4_000_000);

        for _ in 0..20 {
            assert_eq!(governor.observe(&link(None, 0.0, 320.0)), 4_000_000);
        }
        assert_eq!(governor.observe(&link(None, 0.0, 420.0)), 4_000_000);
    }

    /// The browser lowering its estimate is the earliest sign, and its
    /// figure is where the rate goes.
    #[test]
    fn the_browsers_estimate_falling_sets_the_rate() {
        let mut governor = RateGovernor::new(4_000_000);

        governor.observe(&link(Some(3_000_000), 0.0, 40.0));
        assert_eq!(governor.observe(&link(Some(1_000_000), 0.0, 45.0)), 900_000);
    }

    /// A low estimate that is not falling is only the browser not having
    /// seen more yet — a still screen sends almost nothing — and is left
    /// alone.
    #[test]
    fn a_low_estimate_that_is_steady_changes_nothing() {
        let mut governor = RateGovernor::new(4_000_000);

        for _ in 0..10 {
            assert_eq!(governor.observe(&link(Some(400_000), 0.0, 40.0)), 4_000_000);
        }
    }

    /// Loss brings it down too, never below the floor, and a link that has
    /// cleared gets its rate back a step at a time.
    #[test]
    fn loss_brings_it_down_to_the_floor_and_quiet_brings_it_back() {
        let mut governor = RateGovernor::new(1_000_000);

        for _ in 0..40 {
            governor.observe(&link(None, 0.2, 40.0));
        }
        assert_eq!(governor.rate_bps(), RateGovernor::FLOOR_BPS);

        let mut previous = governor.rate_bps();
        let mut rose = false;
        for _ in 0..40 {
            let rate = governor.observe(&link(None, 0.0, 40.0));
            assert!(rate >= previous);
            rose |= rate > previous;
            previous = rate;
        }
        assert!(rose);
        assert_eq!(governor.rate_bps(), 1_000_000);
    }
}
