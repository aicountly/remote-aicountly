//! The agent's client for the Remote API.
//!
//! Every request the agent makes, in one place, so that the two credentials
//! the agent handles cannot be confused for one another:
//!
//! * a **portal `ses_key`**, held only while a person is signing in to
//!   register the machine, and used for exactly one call — enrolment;
//! * a **device credential**, obtained by proving possession of the private
//!   key, used for everything afterwards, and never written to disk.
//!
//! Neither is ever logged. [`DeviceCredential`] has a `Debug` implementation
//! that prints its expiry, and the `ses_key` is taken by value at the single
//! call site that needs it rather than being stored on the client at all.

use std::time::Duration;

use remote_device::AgentCapabilities;
use remote_protocol::Monitor;
use remote_security::DeviceKeypair;
use serde::{Deserialize, Serialize};

use crate::config::AgentConfig;

/// How long any single request may take.
///
/// Short, because the agent is not waiting on a person: an API that has not
/// answered in fifteen seconds has not answered, and the reconnection loop is
/// a better answer than a socket held open for a minute.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// A device access credential and when it stops working.
///
/// Held in memory only. Writing it to disk would turn a short-lived,
/// re-obtainable credential into a durable one that somebody could steal off
/// a machine — which is the exact thing proof-of-possession exists to avoid.
#[derive(Clone, PartialEq, Eq)]
pub struct DeviceCredential {
    token: String,
    /// ISO-8601 UTC, as the API returned it.
    pub expires_at: String,
    /// What this credential is allowed to be used for.
    pub scopes: Vec<String>,
}

impl DeviceCredential {
    /// This computer's own credential, to show that the machine asking is the
    /// one already registered — sent with a sign-in at a registered computer,
    /// so the computer answers to whoever is signed in at it.
    #[must_use]
    pub fn proof(&self) -> String {
        self.token.clone()
    }

    /// The `Authorization` header value.
    #[must_use]
    pub fn header_value(&self) -> String {
        format!("Bearer {}", self.token)
    }

    /// Whether the credential covers a scope.
    #[must_use]
    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|held| held == scope)
    }

    /// Seconds from now until it expires, or `None` if the expiry is not an
    /// instant this build can read.
    #[must_use]
    pub fn seconds_remaining(&self) -> Option<i64> {
        let expires = time::OffsetDateTime::parse(
            &self.expires_at,
            &time::format_description::well_known::Rfc3339,
        )
        .ok()?
        .unix_timestamp();

        Some(expires - time::OffsetDateTime::now_utc().unix_timestamp())
    }

    /// Whether it is close enough to expiry to be renewed now.
    ///
    /// An expiry that cannot be parsed counts as expiring: a spare round trip
    /// costs nothing, and a session refused because the credential had
    /// quietly run out costs a support call. Both halves of the agent — the
    /// window's connection loop and the service's presence loop — renew
    /// through this one answer so they cannot disagree about what "expiring"
    /// means.
    #[must_use]
    pub fn is_expiring(&self, margin: Duration) -> bool {
        match self.seconds_remaining() {
            Some(remaining) => remaining <= margin.as_secs() as i64,
            None => true,
        }
    }
}

/// Prints the expiry and the scopes. Never the token.
impl std::fmt::Debug for DeviceCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceCredential")
            .field("expires_at", &self.expires_at)
            .field("scopes", &self.scopes)
            .finish_non_exhaustive()
    }
}

/// A device authentication challenge.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Challenge {
    /// 64 hex characters.
    pub nonce: String,
    /// The instant the agent signs into the canonical payload.
    pub issued_at: i64,
    /// When it stops being redeemable.
    pub expires_at: String,
    /// Who the assertion is for.
    pub audience: String,
}

/// The header a two-step verification travels in.
const TWO_STEP_HEADER: &str = "X-Remote-Two-Step";

/// Proof that the person passed AICountly Remote's two-step verification a
/// moment ago ([`ApiClient::verify_two_step`]). Memory only; never printed.
pub struct TwoStepToken(String);

impl std::fmt::Debug for TwoStepToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TwoStepToken(<redacted>)")
    }
}

/// The verify call's body: six digits are an authenticator code, anything
/// else a recovery code.
fn two_step_body(answer: &str) -> serde_json::Value {
    let answer = answer.trim();
    let digits: String = answer.chars().filter(|c| !c.is_whitespace()).collect();

    if digits.len() == 6 && digits.chars().all(|c| c.is_ascii_digit()) {
        serde_json::json!({ "code": digits })
    } else {
        serde_json::json!({ "recoveryCode": answer })
    }
}

/// What the agent sends to `POST /devices/enrol`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrolmentRequest {
    /// Which organisation, if any. `None` is the ordinary case — the
    /// person's own computer — and is left out of the request entirely.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub company_id: Option<i64>,
    /// What to call this machine.
    pub device_name: String,
    /// The **public** half. The private one never leaves the machine.
    pub public_key: String,
    /// `DESKTOP`, `LAPTOP`, `SERVER`.
    pub device_type: String,
    /// `Windows`.
    pub operating_system: String,
    /// `11 24H2`.
    pub os_version: String,
    /// `x86_64`.
    pub architecture: String,
    /// The machine's name.
    pub hostname: String,
    /// This build.
    pub agent_version: String,
    /// What the software can do. An upper bound the server intersects.
    pub capabilities: AgentCapabilities,
    /// Which machine this is — a hash, never the system's own identifier — so
    /// a reinstall is recognised as the same computer and keeps its Remote ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    /// [`DeviceCredential::proof`], when this computer is registered already
    /// and somebody signs in at it: the computer then answers to them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_proof: Option<String>,
}

/// What the agent sends to `POST /desktop-signin/start`.
///
/// The field names are the API's, and `deviceType` is always `DESKTOP`: this
/// is the only kind of thing that enrols this way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSignInRequest {
    /// What the device will be called.
    pub device_name: String,
    /// The **public** half of the device keypair.
    pub public_key: String,
    /// Always `DESKTOP`.
    pub device_type: String,
    /// `Windows`.
    pub operating_system: String,
    /// `11 24H2`.
    pub os_version: String,
    /// `x86_64`.
    pub architecture: String,
    /// The machine's name, as the console shows it.
    pub hostname: String,
    /// This build.
    pub agent_version: String,
    /// What the software can do, already constrained by what the machine
    /// permits.
    pub capabilities: AgentCapabilities,
    /// Which machine this is — a hash, never the system's own identifier — so
    /// a reinstall is recognised as the same computer and keeps its Remote ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
}

/// What `POST /desktop-signin/start` answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSignInStart {
    /// `ABCD-1234` — the short code to compare with the browser.
    pub user_code: String,
    /// The long one, which is the proof. Never shown to anybody.
    pub device_code: String,
    /// Where to go to confirm.
    pub verification_uri: String,
    /// The same, with the code already in it — what the agent opens.
    pub verification_uri_complete: String,
    /// When the code lapses, ISO-8601 UTC.
    pub expires_at: String,
    /// How often to poll, as the server asks.
    pub interval_seconds: u64,
}

/// Where a device-code sign-in has got to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopSignInStatus {
    /// Nobody has answered yet.
    Pending,
    /// Somebody confirmed it, and the device is enrolled.
    Confirmed,
    /// Somebody refused it.
    Denied,
    /// Nobody answered in time.
    Expired,
}

/// What one poll reports.
///
/// One struct rather than an enum, so a status this build does not know about
/// is still a well-formed answer the window can render rather than a
/// deserialisation failure in the middle of a sign-in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSignInOutcome {
    /// Pending, confirmed, denied or expired.
    pub status: DesktopSignInStatus,
    /// The enrolled device — only once confirmed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<DeviceResource>,
    /// Which organisation it was enrolled into.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub company_name: Option<String>,
    /// A one-time code for the confirming person's AICountly sign-in, which
    /// the embedded portal redeems so it is signed in too
    /// (docs/desktop/PORTAL.md). Only on the poll that claimed the sign-in,
    /// and only when the confirming page sent one. Kept on the Rust side —
    /// `poll_desktop_sign_in` removes it before the window sees the outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub portal_handoff: Option<String>,
}

/// The device resource, as the API renders it.
///
/// `Serialize` as well as `Deserialize` because a confirmed device-code
/// sign-in carries one back to the window.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceResource {
    /// The device's public identifier.
    pub uuid: String,
    /// What it is called.
    pub device_name: String,
    /// `PENDING`, `ACTIVE`, `SUSPENDED`, `REVOKED`.
    pub status: String,
    /// Which organisation.
    pub company_id: Option<i64>,
    /// The public key fingerprint, grouped for reading.
    pub key_fingerprint: Option<String>,
    /// Whether unattended access is on.
    pub unattended_access_enabled: bool,
    /// When it was switched on.
    pub unattended_enabled_at: Option<String>,
    /// When somebody last connected that way.
    pub unattended_last_used_at: Option<String>,
    /// How many people wait for an answer to a request for unattended access. Zero from an older API.
    #[serde(default)]
    pub unattended_waiting: u32,
    /// How many people besides the owner can connect with nobody here.
    #[serde(default)]
    pub unattended_people: u32,
    /// What the software declared.
    pub capabilities: AgentCapabilities,
    /// Remote 2.0: this computer's permanent Remote ID, grouped for reading
    /// (`482 719 603`). An address, not a secret. Absent from an older API.
    #[serde(default)]
    pub remote_id: Option<String>,
    /// Remote 2.0: bumped on every rename, so a rename made from a stale view
    /// is refused rather than silently overwriting a newer name.
    #[serde(default = "first_name_version")]
    pub name_version: i64,
}

fn first_name_version() -> i64 {
    1
}

impl DeviceResource {
    /// Whether the API considers this device usable.
    #[must_use]
    pub fn is_active(&self) -> bool {
        self.status == "ACTIVE"
    }

    /// Whether an administrator has revoked it.
    #[must_use]
    pub fn is_revoked(&self) -> bool {
        self.status == "REVOKED"
    }
}

/// What `GET /devices/me` says the organisation currently permits.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePolicyView {
    /// Remote control.
    pub allow_remote_control: bool,
    /// Unattended access.
    pub allow_unattended_access: bool,
    /// Clipboard synchronisation.
    pub allow_clipboard_sync: bool,
    /// Restarting the machine.
    pub allow_device_reboot: bool,
    /// File transfer.
    pub allow_file_transfer: bool,
    /// Machine reasons a capability is off, for the interface to explain.
    #[serde(default)]
    pub restrictions: Vec<String>,
    /// Which sharing surfaces the organisation permits, as the API spells
    /// them: `SAFE_SHARE`, `BROWSER_TAB`, `APPLICATION_WINDOW`,
    /// `ENTIRE_MONITOR`.
    ///
    /// `None` and `Some([])` are deliberately different things, which is why
    /// this is an `Option` rather than a defaulted `Vec`. `None` is a server
    /// that does not send the field at all, and it constrains nothing —
    /// enforcing an absent policy would stop every agent sharing the moment it
    /// met an older API. `Some([])` is an organisation that permits no
    /// sharing anywhere, and it is honoured.
    #[serde(default)]
    pub allowed_share_modes: Option<Vec<String>>,
}

/// The whole of one screen — the only surface a desktop agent can offer.
///
/// A browser picker can hand back a tab or a single window; this agent
/// captures a monitor and has no way to capture anything smaller. So this is
/// the one mode its hosting has to be measured against, and an organisation
/// that allows only `APPLICATION_WINDOW` allows this machine nothing.
pub const ENTIRE_MONITOR: &str = "ENTIRE_MONITOR";

impl DevicePolicyView {
    /// Whether this organisation permits sharing a whole screen.
    ///
    /// True when the server did not say (see `allowed_share_modes`), because
    /// an agent that refused on silence would be an agent that stops working
    /// against an API that predates this field.
    #[must_use]
    pub fn allows_entire_monitor(&self) -> bool {
        match self.allowed_share_modes.as_deref() {
            None => true,
            Some(modes) => modes.iter().any(|mode| mode == ENTIRE_MONITOR),
        }
    }

    /// The policy as a capability set, for intersecting with the declaration.
    #[must_use]
    pub fn as_capabilities(&self) -> AgentCapabilities {
        AgentCapabilities {
            // Not an unconditional yes: this agent shares a whole screen or
            // nothing, so a policy without `ENTIRE_MONITOR` is a policy under
            // which it cannot share at all — whatever other surfaces a browser
            // may still be offered.
            screen_share: self.allows_entire_monitor(),
            // Viewing somebody else's screen is not a surface this machine
            // offers, so the share modes have nothing to say about it.
            screen_view: true,
            remote_control: self.allow_remote_control,
            unattended_access: self.allow_unattended_access,
            file_transfer: self.allow_file_transfer,
            clipboard_sync: self.allow_clipboard_sync,
            reboot: self.allow_device_reboot,
        }
    }
}

/// The whole of `GET /devices/me`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSelf {
    /// The device row.
    pub device: DeviceResource,
    /// The declaration ∧ the organisation's ceiling, as the server computed it.
    pub capabilities: AgentCapabilities,
    /// What the organisation permits.
    pub policy: DevicePolicyView,
    /// ICE configuration and how often to report presence.
    pub realtime: RealtimeConfig,
    /// Version and update information.
    pub agent: AgentAdvisory,
    /// Sessions waiting for this machine to host: unattended connections and,
    /// from Remote 2.0, requests the person here accepted (`access_mode`
    /// `REQUEST`).
    #[serde(default)]
    pub pending_sessions: Vec<PendingSession>,
    /// Remote 2.0: requests made by this computer's Remote ID, waiting for the
    /// person here to Accept or Decline. Nothing is hosted for them until then.
    #[serde(default)]
    pub incoming_requests: Vec<IncomingRequest>,
    /// Remote 2.0: what the person here allows. `None` from an older API.
    #[serde(default)]
    pub access: Option<AccessState>,
    /// Sessions this machine's owner is sharing from a browser and has asked
    /// this machine to join as their control companion. Each waits for the
    /// person at the machine to confirm it, here, before anything is joined.
    #[serde(default)]
    pub pending_companions: Vec<PendingCompanion>,
}

/// A control-companion link waiting for the person at the machine to confirm.
///
/// The owner shares a screen from the browser and links this machine to that
/// share, so somebody they grant control to can use its mouse and keyboard.
/// Nothing is joined until the person here says yes, once, for this link.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingCompanion {
    /// The link's own identifier — what join, decline and leave are called on.
    pub companion_uuid: String,
    /// The session the owner is sharing in.
    pub session_uuid: String,
    /// `123-456` — the label to read out loud, as the browser shows it.
    #[serde(default)]
    pub display_id: String,
    /// Which organisation the session belongs to.
    #[serde(default)]
    pub company_name: Option<String>,
    /// Who asked — the owner, from their browser.
    #[serde(default)]
    pub requested_by_name: Option<String>,
    /// When they asked.
    #[serde(default)]
    pub requested_at: Option<String>,
    /// When the request lapses unanswered (five minutes).
    #[serde(default)]
    pub expires_at: Option<String>,
}

/// ICE and presence configuration from the API.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeConfig {
    /// The ICE servers, per session, never inlined in this binary.
    #[serde(default)]
    pub ice_servers: Vec<serde_json::Value>,
    /// Whether a TURN relay is configured at all.
    pub relay_available: bool,
    /// How often to say the machine is still there.
    pub presence_interval_seconds: u64,
}

/// What the deployment expects of the agent.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAdvisory {
    /// The build this deployment expects.
    pub minimum_version: String,
    /// Where the signed update manifest lives, when updates are configured.
    pub update_feed_url: Option<String>,
    /// The server's clipboard ceiling. The agent uses this, not its own.
    pub clipboard_max_bytes: usize,
}

/// A session the agent has been asked to host.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingSession {
    /// The session's public identifier.
    pub uuid: String,
    /// `AR-10282`.
    pub display_id: String,
    /// Which organisation.
    pub company_name: Option<String>,
    /// Who started it.
    pub owner_name: Option<String>,
    /// When it expires.
    pub expires_at: Option<String>,
    /// `UNATTENDED`, or `REQUEST` for a request the person here accepted.
    /// Absent from an older API, which only ever listed unattended sessions.
    #[serde(default)]
    pub access_mode: Option<String>,
}

impl PendingSession {
    /// Whether nobody at this machine agreed to it at the time — an
    /// unattended connection — as opposed to a request somebody here accepted.
    #[must_use]
    pub fn is_unattended(&self) -> bool {
        self.access_mode.as_deref() != Some("REQUEST")
    }
}

/// A request made by this computer's Remote ID, waiting for an answer here.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingRequest {
    /// The session the request is.
    pub session_uuid: String,
    /// The requester's seat in it.
    pub participant_uuid: String,
    /// The name on the requester's AICountly account.
    pub requester_name: String,
    /// Always true today: every request comes from a signed-in account.
    pub requester_verified: bool,
    /// Their organisation, where the session is a company's.
    #[serde(default)]
    pub company_name: Option<String>,
    /// `APPROVAL` or `TEMPORARY_PASSWORD`.
    pub method: String,
    /// Whether they asked to control, not only to view.
    pub requested_control: bool,
    /// When the request lapses unanswered.
    #[serde(default)]
    pub expires_at: Option<String>,
}

/// What the person at this computer allows (Remote 2.0).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessState {
    /// Whether requests by Remote ID reach this computer at all.
    pub incoming_requests_enabled: bool,
    /// When "Stop all incoming access" was last used, until requests are on again.
    #[serde(default)]
    pub incoming_stopped_at: Option<String>,
    /// The temporary password's settings and whether one is live.
    pub temporary_password: TemporaryPasswordState,
}

/// The temporary password, as `GET /devices/me` describes it — never the password itself.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemporaryPasswordState {
    /// Whether this computer offers temporary passwords.
    pub enabled: bool,
    /// Connect without asking when the password is right.
    pub auto_accept: bool,
    /// Whether a password connection may control, or only view.
    pub allow_control: bool,
    /// Whether one is live now.
    pub live: bool,
    /// When the live one expires.
    #[serde(default)]
    pub expires_at: Option<String>,
}

/// A freshly issued temporary password: the only place it exists in clear.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedPassword {
    /// `K7QXM2RD9PZT`.
    pub password: String,
    /// `K7QX-M2RD-9PZT`, for showing.
    pub formatted: String,
    /// When it stops working.
    pub expires_at: String,
}

impl std::fmt::Debug for IssuedPassword {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IssuedPassword")
            .field("password", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// A change to what this computer allows; `None` leaves a setting as it is.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessUpdate {
    /// Requests by Remote ID on or off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub incoming_requests_enabled: Option<bool>,
    /// Temporary passwords on or off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temporary_password_enabled: Option<bool>,
    /// Connect without asking when the password is right.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temporary_password_auto_accept: Option<bool>,
    /// Whether a password connection may control.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temporary_password_allow_control: Option<bool>,
}

/// Control, as the API currently has it for one session.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionControlView {
    /// The participant whose machine can be controlled — this one, normally.
    #[serde(default)]
    pub controllable_host_uuid: Option<String>,
    /// Who currently holds control.
    #[serde(default)]
    pub controller_uuid: Option<String>,
    /// Their name, for the indicator.
    #[serde(default)]
    pub controller_name: Option<String>,
    /// Whether the clipboard was granted alongside it.
    #[serde(default)]
    pub clipboard_enabled: bool,
    /// Everyone waiting for an answer.
    #[serde(default)]
    pub pending_requests: Vec<PendingControlRequest>,
    /// The organisation's switch, so the dialog cannot offer what would be
    /// refused.
    #[serde(default)]
    pub allow_remote_control: bool,
    /// Whether the clipboard may be offered at all.
    #[serde(default)]
    pub allow_clipboard_sync: bool,
    /// Whether a restart may be asked for at all.
    #[serde(default)]
    pub allow_device_reboot: bool,
    /// The opaque identifier of the grant `controller_uuid` holds (the
    /// controller and the instant it was granted). What re-arms the gate after
    /// a local Stop: only a grant with a different identifier does.
    #[serde(default)]
    pub grant_id: Option<String>,
    /// The control-companion link in this session, when there is one.
    #[serde(default)]
    pub companion: Option<CompanionView>,
    /// What the companion's owner is sharing from the browser.
    #[serde(default)]
    pub shared_surface: Option<SharedSurface>,
    /// Why control cannot be offered right now: `NO_COMPANION`,
    /// `COMPANION_NOT_READY`, `NOT_SHARING`, `SURFACE_NOT_MONITOR`.
    #[serde(default)]
    pub control_blocked_reason: Option<String>,
}

/// A control-companion link, as the control view describes it.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionView {
    /// The link's identifier.
    #[serde(default)]
    pub uuid: String,
    /// `PENDING`, `JOINED`, `ACTIVE`, `DECLINED`, `ENDED`, `EXPIRED`.
    #[serde(default)]
    pub status: String,
    /// The machine's name.
    #[serde(default)]
    pub device_name: Option<String>,
    /// The machine's device uuid.
    #[serde(default)]
    pub device_uuid: Option<String>,
    /// The browser participant whose share this machine is the companion of —
    /// the sharer. If they leave, the link is over.
    #[serde(default)]
    pub linked_participant_uuid: Option<String>,
    /// This machine's own participant in the session, once joined.
    #[serde(default)]
    pub participant_uuid: Option<String>,
    /// The monitor this machine reported as the one being shared.
    #[serde(default)]
    pub monitor: Option<serde_json::Value>,
    /// Whether the server considers the companion controllable.
    #[serde(default)]
    pub ready: bool,
}

impl CompanionView {
    /// Whether the link is finished, one way or another. A finished link is
    /// the one thing — with the sharer leaving and the session ending — that
    /// ends a companion.
    #[must_use]
    pub fn is_over(&self) -> bool {
        matches!(self.status.as_str(), "ENDED" | "EXPIRED" | "DECLINED")
    }
}

/// The surface the companion's owner is sharing, as their browser reported it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedSurface {
    /// `monitor`, `window`, `browser`, or `unknown` (Firefox, Safari).
    #[serde(default, deserialize_with = "surface_kind")]
    pub display_surface: SurfaceKind,
    /// The captured track's width, from `track.getSettings()`.
    #[serde(default)]
    pub width: Option<u32>,
    /// The captured track's height.
    #[serde(default)]
    pub height: Option<u32>,
    /// Whether the browser reported the surface itself, rather than the server
    /// assuming it.
    #[serde(default)]
    pub verified: bool,
}

/// What kind of surface a browser is sharing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SurfaceKind {
    /// An entire screen — the only kind a companion can be controlled through.
    Monitor,
    /// One window, a browser tab, or anything else.
    Other,
    /// The browser did not say.
    #[default]
    Unknown,
}

fn surface_kind<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<SurfaceKind, D::Error> {
    let value: Option<String> = Option::deserialize(deserializer)?;

    Ok(match value.as_deref() {
        Some("monitor") => SurfaceKind::Monitor,
        None | Some("unknown") | Some("") => SurfaceKind::Unknown,
        Some(_) => SurfaceKind::Other,
    })
}

impl SharedSurface {
    /// The size to match a monitor against, when the browser reported one.
    #[must_use]
    pub fn size(&self) -> Option<(u32, u32)> {
        match (self.width, self.height) {
            (Some(width), Some(height)) if width > 0 && height > 0 => Some((width, height)),
            _ => None,
        }
    }
}

/// How the companion decided which monitor is being shared (`matchedBy`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum MonitorMatch {
    /// The machine has one monitor.
    AutoSingle,
    /// Exactly one monitor has the shared surface's aspect ratio.
    AutoAspect,
    /// The person at the machine picked it.
    User,
}

impl MonitorMatch {
    /// The API's spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AutoSingle => "AUTO_SINGLE",
            Self::AutoAspect => "AUTO_ASPECT",
            Self::User => "USER",
        }
    }

    /// From [`remote_protocol::SurfaceMatch::matched_by`]'s spelling.
    #[must_use]
    pub fn from_api(value: &str) -> Option<Self> {
        match value {
            "AUTO_SINGLE" => Some(Self::AutoSingle),
            "AUTO_ASPECT" => Some(Self::AutoAspect),
            "USER" => Some(Self::User),
            _ => None,
        }
    }
}

/// The body of `POST /devices/me/companions/{uuid}/monitor`.
///
/// The monitor in the companion's injection space — points on macOS, physical
/// pixels on Windows — which is the space its normalised coordinates are
/// mapped into.
#[must_use]
pub fn companion_monitor_body(monitor: &Monitor, matched_by: MonitorMatch) -> serde_json::Value {
    serde_json::json!({
        "monitor": {
            "id": monitor.id,
            "name": monitor.name,
            "x": monitor.x,
            "y": monitor.y,
            "width": monitor.width,
            "height": monitor.height,
            "scale": monitor.scale,
        },
        "matchedBy": matched_by.as_str(),
    })
}

/// Somebody waiting for control of this machine.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingControlRequest {
    /// Their participant uuid.
    pub participant_uuid: String,
    /// Their name, as the dialog shows it.
    #[serde(default)]
    pub display_name: String,
    /// When they asked.
    #[serde(default)]
    pub requested_at: Option<String>,
}

/// What the person at the machine decided.
///
/// Three answers and no fourth. There is no "always allow": that is unattended
/// access, which is a separate entitlement, a separate policy switch, a
/// separate permission and a separate deliberate act — and never something a
/// consent dialog can quietly become.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlDecision {
    /// Allow this person to control the machine.
    Grant,
    /// Not now.
    Deny,
    /// Stop control that was already granted.
    Revoke,
}

impl ControlDecision {
    /// The wire spelling, matching `ControlService::decideAsDevice`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Grant => "GRANT",
            Self::Deny => "DENY",
            Self::Revoke => "REVOKE",
        }
    }
}

/// A uuid that is about to become part of a request path.
///
/// Checked rather than trusted: it reaches the agent over a data channel from
/// another participant, and anything but a plain identifier is refused here
/// rather than producing a request to a path nobody intended.
fn require_identifier(value: &str) -> Result<(), ApiError> {
    if value.is_empty()
        || value.len() > 64
        || !value.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err(ApiError::Refused {
            status: 400,
            code: "IDENTIFIER_INVALID".into(),
            message: "That is not an identifier.".into(),
        });
    }

    Ok(())
}

/// One of the owner's computers (`GET /devices/me/computers`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnComputer {
    /// The device's id.
    pub uuid: String,
    /// What its owner calls it.
    pub device_name: String,
    /// Remote 2.0: its permanent Remote ID, `482 719 603`, once it has one.
    #[serde(default)]
    pub remote_id: Option<String>,
    /// `Windows` or `macOS`.
    #[serde(default)]
    pub operating_system: Option<String>,
    /// The operating system's version.
    #[serde(default)]
    pub os_version: Option<String>,
    /// `ACTIVE` or `SUSPENDED` — a removed computer is not listed.
    pub status: String,
    /// Reachable now.
    #[serde(default)]
    pub online: bool,
    /// When it was last heard from.
    #[serde(default)]
    pub last_seen_at: Option<String>,
    /// When it was registered.
    #[serde(default)]
    pub enrolled_at: Option<String>,
    /// Whether it can be connected to with nobody at it.
    #[serde(default)]
    pub unattended_access_enabled: bool,
    /// This machine.
    #[serde(default)]
    pub is_this_computer: bool,
}

/// The owner's computers and how many there are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnComputers {
    /// This one first, then by name.
    pub computers: Vec<OwnComputer>,
    /// How many are registered.
    pub count: u32,
}

/// Remote 2.0: one of the owner's saved Remote IDs (`GET /devices/me/favourites`).
///
/// A label in their address book. Presence and the computer's own name are
/// only ever filled in for the owner's own computers; for anybody else's they
/// stay `UNKNOWN` and empty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Favourite {
    /// The favourite's own id.
    pub uuid: String,
    /// `482 719 603`.
    pub remote_id: String,
    /// What the owner calls it.
    pub label: String,
    /// Shown first.
    #[serde(default)]
    pub pinned: bool,
    /// One of the owner's own computers.
    #[serde(default)]
    pub own_computer: bool,
    /// `ONLINE`, `OFFLINE` or `UNKNOWN`.
    #[serde(default)]
    pub presence: Option<String>,
    /// The computer's own name, for the owner's own computers only.
    #[serde(default)]
    pub device_name: Option<String>,
    /// `Windows` or `macOS`, for the owner's own computers only.
    #[serde(default)]
    pub operating_system: Option<String>,
    /// Whether it can be reached with nobody at it, for the owner's own computers only.
    #[serde(default)]
    pub unattended_access_enabled: bool,
}

/// The owner's saved Remote IDs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Favourites {
    /// Pinned first, then by label.
    pub favourites: Vec<Favourite>,
}

/// The person a computer belongs to, for the account menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerAccount {
    /// `None` for a computer with no owner.
    #[serde(default)]
    pub owner: Option<AccountCard>,
}

/// What an account menu shows about a person.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountCard {
    /// Their full name; empty until the portal has told the server.
    #[serde(default)]
    pub name: String,
    /// Their registered e-mail.
    #[serde(default)]
    pub email: Option<String>,
    /// Their AICountly customer id.
    pub cust_id: String,
    /// Their registered mobile, already masked by the server (`+91••••••••10`).
    #[serde(default)]
    pub mobile_masked: Option<String>,
    /// Their profile photo, if the server keeps one.
    #[serde(default)]
    pub photo: Option<AccountPhoto>,
}

/// A profile photo, as the server sends it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountPhoto {
    /// `image/png`, `image/jpeg`, `image/webp` or `image/gif`.
    pub content_type: String,
    /// The image, base64.
    pub base64: String,
}

/// One session a computer took part in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySession {
    /// The session's id.
    pub uuid: String,
    /// Its short public id, e.g. `AR-10042`.
    #[serde(default)]
    pub display_id: String,
    /// `ATTENDED` or `UNATTENDED`.
    #[serde(default)]
    pub access_mode: String,
    /// `HOST` (its screen was shared) or `COMPANION`.
    #[serde(default)]
    pub role: String,
    /// How it ended, or that it is still running.
    #[serde(default)]
    pub status: String,
    /// When it started.
    #[serde(default)]
    pub started_at: Option<String>,
    /// When it ended.
    #[serde(default)]
    pub ended_at: Option<String>,
    /// How long it lasted.
    #[serde(default)]
    pub duration_seconds: Option<u64>,
    /// The other people in it, by name.
    #[serde(default)]
    pub peers: Vec<String>,
    /// Whether anybody controlled the computer in it.
    #[serde(default)]
    pub controlled: bool,
}

/// Something that happened to a computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEvent {
    /// The audit event, e.g. `UNATTENDED_ACCESS_ENABLED`.
    pub event: String,
    /// When.
    #[serde(default)]
    pub at: Option<String>,
    /// In a sentence.
    #[serde(default)]
    pub summary: String,
    /// Who, when it was a person.
    #[serde(default)]
    pub actor_name: Option<String>,
}

/// A computer's history (`GET /devices/me/history`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceHistory {
    /// Sessions the owner connected to from anywhere, that this computer was
    /// not part of. Absent from an older server.
    #[serde(default)]
    pub outgoing: Vec<HistorySession>,
    /// Newest first.
    #[serde(default)]
    pub sessions: Vec<HistorySession>,
    /// Newest first.
    #[serde(default)]
    pub events: Vec<HistoryEvent>,
}

/// A help session this computer hosts, as it was created.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelpSession {
    /// The session's id.
    pub uuid: String,
    /// Its short public id.
    #[serde(default)]
    pub display_id: String,
    /// The nine-digit code the helper types.
    #[serde(default)]
    pub session_code: Option<String>,
    /// Its status.
    #[serde(default)]
    pub status: String,
}

/// Somebody in, or waiting for, a session this computer hosts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedParticipant {
    /// Their participant id.
    pub uuid: String,
    /// Their name.
    #[serde(default)]
    pub display_name: String,
    /// `VIEWER`, `GUEST`…
    #[serde(default)]
    pub role: String,
    /// `REQUESTED`, `APPROVED`, `JOINED`…
    #[serde(default)]
    pub status: String,
    /// When they asked to join.
    #[serde(default)]
    pub requested_at: Option<String>,
    /// When they joined.
    #[serde(default)]
    pub joined_at: Option<String>,
}

/// Who is waiting, and who is in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedParticipants {
    /// Waiting to be admitted.
    #[serde(default)]
    pub waiting: Vec<HostedParticipant>,
    /// In the session.
    #[serde(default)]
    pub joined: Vec<HostedParticipant>,
}

/// The agent's HTTP client.
pub struct ApiClient {
    config: AgentConfig,
    http: reqwest::Client,
    credential: Option<DeviceCredential>,
}

impl ApiClient {
    /// A client for one deployment.
    pub fn new(config: AgentConfig) -> Result<Self, ApiError> {
        let http = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .user_agent(format!(
                "AicountlyRemote/{} ({})",
                crate::AGENT_VERSION,
                std::env::consts::OS
            ))
            // The agent talks to one host it was configured with. A redirect
            // to somewhere else is not something to follow with a credential
            // attached.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| ApiError::Transport(error.to_string()))?;

        Ok(Self {
            config,
            http,
            credential: None,
        })
    }

    /// The credential currently held, if any.
    #[must_use]
    pub fn credential(&self) -> Option<&DeviceCredential> {
        self.credential.as_ref()
    }

    /// Forget the credential — on revocation, or when it stops being accepted.
    pub fn clear_credential(&mut self) {
        self.credential = None;
    }

    /// Attach a credential this client did not obtain itself.
    ///
    /// For a second client built to make one call on a credential the
    /// connection loop already holds — the alternative is sharing one client
    /// across tasks behind a lock, which would make a slow request block an
    /// unrelated one.
    #[must_use]
    pub fn with_credential(mut self, credential: DeviceCredential) -> Self {
        self.credential = Some(credential);

        self
    }

    /// Start a device-code sign-in.
    ///
    /// Unauthenticated, and deliberately: this runs before the machine has any
    /// credential at all. The long `deviceCode` the server returns is the
    /// proof, exactly as `devices/auth/challenge` works.
    ///
    /// # Why this is here rather than in the window
    ///
    /// It used to be a `fetch` in `services/api.ts`, and it was the only API
    /// call the agent made from its web view. A web view is a browser: the
    /// JSON content type makes it send a preflight, and the API answers a
    /// cross-origin preflight from an origin nobody configured with no CORS
    /// headers at all — correctly, since `corsAllowedOrigins` exists for
    /// `npm run dev` and the deployed app shares an origin with the API. The
    /// browser then blocked the response, `fetch` rejected, and the window
    /// reported "AICountly Remote could not be reached. Check this computer's
    /// network connection" on a machine whose network was fine.
    ///
    /// Here there is no origin, no preflight and no content security policy —
    /// this is `reqwest`, the same client every other call already used.
    pub async fn start_desktop_sign_in(
        &self,
        request: &DesktopSignInRequest,
    ) -> Result<DesktopSignInStart, ApiError> {
        let url = self.config.endpoint("/v1/remote/desktop-signin/start")?;

        let response = self
            .http
            .post(url)
            .json(request)
            .send()
            .await
            .map_err(|error| ApiError::Transport(error.to_string()))?;

        Self::read(response).await
    }

    /// Ask what became of a device-code sign-in.
    ///
    /// Unauthenticated for the same reason as `start_desktop_sign_in`: the
    /// device code is the proof, and nobody who only saw the short code the
    /// screen displays was ever given it.
    pub async fn poll_desktop_sign_in(
        &self,
        device_code: &str,
    ) -> Result<DesktopSignInOutcome, ApiError> {
        let url = self.config.endpoint("/v1/remote/desktop-signin/poll")?;

        let response = self
            .http
            .post(url)
            .json(&serde_json::json!({ "deviceCode": device_code }))
            .send()
            .await
            .map_err(|error| ApiError::Transport(error.to_string()))?;

        Self::read(response).await
    }

    /// Redeem the portal sign-in hand-off this machine's claiming poll was
    /// given, for the `auth_token` the confirming page handed over.
    ///
    /// **With this device's credential**, which is the point. The hand-off used
    /// to be redeemed by the embedded portal page over the network with nothing
    /// but the one-time code, so the code alone yielded a person's estate-wide
    /// `auth_token` — redeemable by anything that came by it, from anywhere.
    /// Redeeming here instead means the private key in this machine's key store
    /// is part of the proof, and the token reaches the portal page in a URL
    /// fragment, which no server sees.
    pub async fn redeem_portal_handoff(&self, code: &str) -> Result<String, ApiError> {
        #[derive(Deserialize)]
        struct Body {
            #[serde(rename = "authToken")]
            auth_token: String,
        }

        let body: Body = self
            .post(
                "/v1/remote/desktop-signin/handoff",
                &serde_json::json!({ "code": code }),
            )
            .await?;

        Ok(body.auth_token)
    }

    /// Register this machine.
    ///
    /// The **only** call that takes a `ses_key`, and it takes it by value so
    /// it is not left on the client afterwards. Everything else the agent does
    /// uses a device credential, which is what makes a stolen agent
    /// installation useless without the machine's own key store.
    pub async fn enrol(
        &self,
        ses_key: &str,
        request: &EnrolmentRequest,
    ) -> Result<DeviceResource, ApiError> {
        self.enrol_with(ses_key, None, request).await
    }

    /// [`ApiClient::enrol`] for a person whose AICountly Remote account has
    /// two-step verification on: the same call, carrying the verification
    /// [`TwoStepToken`] from [`ApiClient::verify_two_step`] as
    /// `X-Remote-Two-Step`. Without it the API answers `403 TWO_STEP_REQUIRED`
    /// ([`ApiError::is_two_step_required`]).
    pub async fn enrol_verified(
        &self,
        ses_key: &str,
        two_step: &TwoStepToken,
        request: &EnrolmentRequest,
    ) -> Result<DeviceResource, ApiError> {
        self.enrol_with(ses_key, Some(two_step), request).await
    }

    async fn enrol_with(
        &self,
        ses_key: &str,
        two_step: Option<&TwoStepToken>,
        request: &EnrolmentRequest,
    ) -> Result<DeviceResource, ApiError> {
        #[derive(Deserialize)]
        struct Body {
            device: DeviceResource,
        }

        let url = self.config.endpoint("/v1/remote/devices/enrol")?;

        let mut call = self.http.post(url).bearer_auth(ses_key).json(request);
        if let Some(token) = two_step {
            call = call.header(TWO_STEP_HEADER, token.0.as_str());
        }

        let response = call
            .send()
            .await
            .map_err(|error| ApiError::Transport(error.to_string()))?;

        let body: Body = Self::read(response).await?;

        Ok(body.device)
    }

    /// Pass AICountly Remote's two-step verification while signing in to
    /// register this machine: `POST /v1/remote/me/two-step/verify` with the
    /// same `ses_key`, and the code the person typed.
    ///
    /// A six-digit answer (spaces ignored) is sent as the authenticator
    /// `code`; anything else as a `recoveryCode`. The answer and the token are
    /// never logged.
    pub async fn verify_two_step(
        &self,
        ses_key: &str,
        answer: &str,
    ) -> Result<TwoStepToken, ApiError> {
        #[derive(Deserialize)]
        struct Body {
            #[serde(rename = "verificationToken")]
            verification_token: String,
        }

        let url = self.config.endpoint("/v1/remote/me/two-step/verify")?;

        let response = self
            .http
            .post(url)
            .bearer_auth(ses_key)
            .json(&two_step_body(answer))
            .send()
            .await
            .map_err(|error| ApiError::Transport(error.to_string()))?;

        let body: Body = Self::read(response).await?;

        Ok(TwoStepToken(body.verification_token))
    }

    /// Ask for a challenge and answer it, obtaining a device credential.
    ///
    /// One method rather than two, because the two halves are meaningless
    /// apart: a challenge nobody signs is a row that expires, and a signature
    /// with no challenge cannot be made.
    pub async fn authenticate(
        &mut self,
        device_uuid: &str,
        keypair: &DeviceKeypair,
    ) -> Result<DeviceCredential, ApiError> {
        #[derive(Deserialize)]
        struct VerifyBody {
            token: String,
            #[serde(rename = "expiresAt")]
            expires_at: String,
            scopes: Vec<String>,
        }

        let challenge: Challenge = {
            let url = self.config.endpoint("/v1/remote/devices/auth/challenge")?;
            let response = self
                .http
                .post(url)
                .json(&serde_json::json!({ "deviceUuid": device_uuid }))
                .send()
                .await
                .map_err(|error| ApiError::Transport(error.to_string()))?;

            Self::read(response).await?
        };

        let signature = keypair.sign_challenge(device_uuid, &challenge.nonce, challenge.issued_at);

        let url = self.config.endpoint("/v1/remote/devices/auth/verify")?;
        let response = self
            .http
            .post(url)
            .json(&serde_json::json!({
                "deviceUuid": device_uuid,
                "nonce": challenge.nonce,
                "issuedAt": challenge.issued_at,
                "signature": signature,
            }))
            .send()
            .await
            .map_err(|error| ApiError::Transport(error.to_string()))?;

        let body: VerifyBody = Self::read(response).await?;

        let credential = DeviceCredential {
            token: body.token,
            expires_at: body.expires_at,
            scopes: body.scopes,
        };

        self.credential = Some(credential.clone());

        Ok(credential)
    }

    /// What this device currently is, and what it may currently do.
    pub async fn describe_self(&self) -> Result<DeviceSelf, ApiError> {
        self.get("/v1/remote/devices/me").await
    }

    /// Say the machine is still there.
    pub async fn report_presence(&self, online: bool) -> Result<(), ApiError> {
        let _: serde_json::Value = self
            .post(
                "/v1/remote/devices/me/presence",
                &serde_json::json!({
                    "state": if online { "ONLINE" } else { "OFFLINE" },
                    "agentVersion": crate::AGENT_VERSION,
                }),
            )
            .await?;

        Ok(())
    }

    /// A token for this device's own presence room.
    pub async fn presence_token(&self) -> Result<serde_json::Value, ApiError> {
        self.post(
            "/v1/remote/devices/me/presence-token",
            &serde_json::json!({}),
        )
        .await
    }

    /// Join a session as its screen-sharing host.
    pub async fn join_session(&self, session_uuid: &str) -> Result<serde_json::Value, ApiError> {
        require_identifier(session_uuid)?;

        self.post(
            &format!("/v1/remote/devices/me/sessions/{session_uuid}/join"),
            &serde_json::json!({}),
        )
        .await
    }

    /// Who is waiting for control, who has it, and what is permitted.
    ///
    /// Polled while a session is running, and it is the **only** thing that
    /// puts a consent dialog in front of the person at the machine. A peer
    /// cannot conjure one by sending a data-channel message, because nothing
    /// reads one for this purpose.
    pub async fn session_control(
        &self,
        session_uuid: &str,
    ) -> Result<SessionControlView, ApiError> {
        require_identifier(session_uuid)?;

        self.get(&format!(
            "/v1/remote/devices/me/sessions/{session_uuid}/control"
        ))
        .await
    }

    /// Tell the API what the person at this machine decided about control.
    ///
    /// The agent's own gate has **already** applied the decision by the time
    /// this is called — it is local and needs no network, which is what makes
    /// Stop control trustworthy. This is how the server and the controlling
    /// browser find out, so it is reported after the fact and a failure here
    /// does not leave the machine being controlled.
    pub async fn report_control_decision(
        &self,
        session_uuid: &str,
        participant_uuid: &str,
        decision: ControlDecision,
        allow_clipboard: bool,
    ) -> Result<serde_json::Value, ApiError> {
        require_identifier(session_uuid)?;
        require_identifier(participant_uuid)?;

        self.post(
            &format!("/v1/remote/devices/me/sessions/{session_uuid}/control"),
            &serde_json::json!({
                "participantUuid": participant_uuid,
                "decision": decision.as_str(),
                // Never inferred from the grant. Control and the clipboard are
                // different exposures and the person ticked one of them.
                "allowClipboard": allow_clipboard && decision == ControlDecision::Grant,
            }),
        )
        .await
    }

    /// Join a session as its owner's control companion, after the person at
    /// the machine confirmed the link.
    ///
    /// Idempotent: called again, it returns a fresh signalling token for the
    /// same participant — which is how the companion renews its connection.
    /// The response has the shape of [`Self::join_session`]'s, plus the link.
    pub async fn join_companion(
        &self,
        companion_uuid: &str,
    ) -> Result<serde_json::Value, ApiError> {
        require_identifier(companion_uuid)?;

        self.post(
            &format!("/v1/remote/devices/me/companions/{companion_uuid}/join"),
            &serde_json::json!({}),
        )
        .await
    }

    /// The person at the machine said no to the link.
    pub async fn decline_companion(&self, companion_uuid: &str) -> Result<(), ApiError> {
        require_identifier(companion_uuid)?;

        let _: serde_json::Value = self
            .post(
                &format!("/v1/remote/devices/me/companions/{companion_uuid}/decline"),
                &serde_json::json!({}),
            )
            .await?;

        Ok(())
    }

    /// Report which monitor is the one being shared. Makes the link `ACTIVE`.
    pub async fn report_companion_monitor(
        &self,
        companion_uuid: &str,
        monitor: &Monitor,
        matched_by: MonitorMatch,
    ) -> Result<(), ApiError> {
        require_identifier(companion_uuid)?;

        let _: serde_json::Value = self
            .post(
                &format!("/v1/remote/devices/me/companions/{companion_uuid}/monitor"),
                &companion_monitor_body(monitor, matched_by),
            )
            .await?;

        Ok(())
    }

    /// Leave: the person at the machine ended the link, or the app is quitting.
    pub async fn leave_companion(&self, companion_uuid: &str) -> Result<(), ApiError> {
        require_identifier(companion_uuid)?;

        let _: serde_json::Value = self
            .post(
                &format!("/v1/remote/devices/me/companions/{companion_uuid}/leave"),
                &serde_json::json!({}),
            )
            .await?;

        Ok(())
    }

    /// Switch this machine's own unattended access off.
    pub async fn disable_unattended(&self) -> Result<DeviceResource, ApiError> {
        #[derive(Deserialize)]
        struct Body {
            device: DeviceResource,
        }

        let body: Body = self
            .post(
                "/v1/remote/devices/me/unattended/disable",
                &serde_json::json!({}),
            )
            .await?;

        Ok(body.device)
    }

    /// Revoke this machine on the server — the first half of "Sign this
    /// computer out", made while the key that proves which machine is asking
    /// still exists.
    ///
    /// The route names no device; the credential does, so this can revoke
    /// nothing but this machine. Its answer is the last thing the credential
    /// is good for: every device call after it is refused, because the row it
    /// names is no longer active.
    pub async fn revoke_self(&self) -> Result<DeviceResource, ApiError> {
        #[derive(Deserialize)]
        struct Body {
            device: DeviceResource,
        }

        let body: Body = self
            .post("/v1/remote/devices/me/revoke", &serde_json::json!({}))
            .await?;

        Ok(body.device)
    }

    /// The owner's computers, this one first: what the window's "Your
    /// computers" list and its count are drawn from.
    ///
    /// With the device's own credential, because the window holds no other.
    /// The route answers only with the computers of the person this machine
    /// belongs to, and nothing about anybody else's.
    pub async fn own_computers(&self) -> Result<OwnComputers, ApiError> {
        self.get("/v1/remote/devices/me/computers").await
    }

    /// Remote 2.0: the owner's saved Remote IDs, for Home and Favourites.
    /// Read-only: they are added, renamed and removed on the web.
    pub async fn own_favourites(&self) -> Result<Favourites, ApiError> {
        self.get("/v1/remote/devices/me/favourites").await
    }

    /// Who this computer belongs to, for the account menu.
    pub async fn own_account(&self) -> Result<OwnerAccount, ApiError> {
        self.get("/v1/remote/devices/me/owner").await
    }

    /// This computer's history: the sessions it took part in and what
    /// changed on it, newest first.
    pub async fn own_history(&self, limit: u32) -> Result<DeviceHistory, ApiError> {
        self.get(&format!(
            "/v1/remote/devices/me/history?limit={}",
            limit.clamp(1, 50)
        ))
        .await
    }

    /// The security record of one session in this computer's history: every
    /// network address involved, whose each is, and the session's timeline.
    /// Passed to the window as the server wrote it.
    pub async fn session_record(&self, session_uuid: &str) -> Result<serde_json::Value, ApiError> {
        require_identifier(session_uuid)?;

        self.get(&format!(
            "/v1/remote/devices/me/sessions/{session_uuid}/record"
        ))
        .await
    }

    /// Start a help session that this computer hosts: an attended session in
    /// its owner's name, whose code the person here reads out to whoever is
    /// helping. Joining it as its screen is the ordinary
    /// [`ApiClient::join_session`] afterwards.
    pub async fn start_help_session(
        &self,
        issue_summary: Option<&str>,
    ) -> Result<HelpSession, ApiError> {
        #[derive(Deserialize)]
        struct Body {
            session: HelpSession,
        }

        let body = match issue_summary.map(str::trim).filter(|text| !text.is_empty()) {
            Some(text) => serde_json::json!({ "issueSummary": text }),
            None => serde_json::json!({}),
        };

        let body: Body = self.post("/v1/remote/devices/me/sessions", &body).await?;

        Ok(body.session)
    }

    /// Who is waiting to be admitted to a session this computer hosts, and
    /// who is in it.
    pub async fn hosted_participants(
        &self,
        session_uuid: &str,
    ) -> Result<HostedParticipants, ApiError> {
        require_identifier(session_uuid)?;

        self.get(&format!(
            "/v1/remote/devices/me/sessions/{session_uuid}/participants"
        ))
        .await
    }

    /// Admit, or decline, somebody waiting to join a session this computer
    /// hosts — the answer the person at the machine gave.
    pub async fn answer_participant(
        &self,
        session_uuid: &str,
        participant_uuid: &str,
        admit: bool,
    ) -> Result<HostedParticipant, ApiError> {
        require_identifier(session_uuid)?;
        require_identifier(participant_uuid)?;

        #[derive(Deserialize)]
        struct Body {
            participant: HostedParticipant,
        }

        let verb = if admit { "admit" } else { "decline" };
        let body: Body = self
            .post(
                &format!(
                    "/v1/remote/devices/me/sessions/{session_uuid}/participants/{participant_uuid}/{verb}"
                ),
                &serde_json::json!({}),
            )
            .await?;

        Ok(body.participant)
    }

    /// End a session this computer hosts, for everybody in it.
    pub async fn end_hosted_session(&self, session_uuid: &str) -> Result<(), ApiError> {
        require_identifier(session_uuid)?;

        let _: serde_json::Value = self
            .post(
                &format!("/v1/remote/devices/me/sessions/{session_uuid}/end"),
                &serde_json::json!({}),
            )
            .await?;

        Ok(())
    }

    /// Remote 2.0: the person here accepts a request. Control is granted only
    /// if it was asked for and `allow_control` is true.
    pub async fn accept_request(
        &self,
        session_uuid: &str,
        allow_control: bool,
    ) -> Result<(), ApiError> {
        require_identifier(session_uuid)?;
        let _: serde_json::Value = self
            .post(
                &format!("/v1/remote/devices/me/requests/{session_uuid}/accept"),
                &serde_json::json!({ "allowControl": allow_control }),
            )
            .await?;
        Ok(())
    }

    /// Remote 2.0: the person here declines a request.
    pub async fn decline_request(&self, session_uuid: &str) -> Result<(), ApiError> {
        require_identifier(session_uuid)?;
        let _: serde_json::Value = self
            .post(
                &format!("/v1/remote/devices/me/requests/{session_uuid}/decline"),
                &serde_json::json!({}),
            )
            .await?;
        Ok(())
    }

    /// Remote 2.0: a new temporary password, replacing the old one.
    pub async fn rotate_temporary_password(&self) -> Result<IssuedPassword, ApiError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Body {
            temporary_password: IssuedPassword,
        }
        let body: Body = self
            .post(
                "/v1/remote/devices/me/temporary-password",
                &serde_json::json!({}),
            )
            .await?;
        Ok(body.temporary_password)
    }

    /// Remote 2.0: change what this computer allows.
    pub async fn update_access(&self, update: &AccessUpdate) -> Result<AccessState, ApiError> {
        #[derive(Deserialize)]
        struct Body {
            access: AccessState,
        }
        let body: Body = self
            .send_json(
                reqwest::Method::PATCH,
                "/v1/remote/devices/me/access",
                &serde_json::to_value(update)
                    .map_err(|error| ApiError::Malformed(error.to_string()))?,
            )
            .await?;
        Ok(body.access)
    }

    /// Remote 2.0: "Stop all incoming access". Returns how many sessions it ended.
    pub async fn stop_all_incoming(&self) -> Result<(u32, AccessState), ApiError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Body {
            ended_sessions: u32,
            access: AccessState,
        }
        let body: Body = self
            .post("/v1/remote/devices/me/stop-all", &serde_json::json!({}))
            .await?;
        Ok((body.ended_sessions, body.access))
    }

    /// Remote 2.0: rename this computer. `expected_version` is the name
    /// version the caller last saw; a newer rename elsewhere is refused.
    pub async fn rename_self(
        &self,
        name: &str,
        expected_version: Option<i64>,
    ) -> Result<DeviceResource, ApiError> {
        #[derive(Deserialize)]
        struct Body {
            device: DeviceResource,
        }
        let mut body = serde_json::json!({ "deviceName": name });
        if let Some(version) = expected_version {
            body["expectedNameVersion"] = serde_json::json!(version);
        }
        let body: Body = self
            .send_json(reqwest::Method::PATCH, "/v1/remote/devices/me", &body)
            .await?;
        Ok(body.device)
    }

    async fn send_json<T: for<'de> Deserialize<'de>>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<T, ApiError> {
        let credential = self.credential.as_ref().ok_or(ApiError::NoCredential)?;
        let url = self.config.endpoint(path)?;

        let response = self
            .http
            .request(method, url)
            .header(reqwest::header::AUTHORIZATION, credential.header_value())
            .json(body)
            .send()
            .await
            .map_err(|error| ApiError::Transport(error.to_string()))?;

        Self::read(response).await
    }

    async fn get<T: for<'de> Deserialize<'de>>(&self, path: &str) -> Result<T, ApiError> {
        let credential = self.credential.as_ref().ok_or(ApiError::NoCredential)?;
        let url = self.config.endpoint(path)?;

        let response = self
            .http
            .get(url)
            .header(reqwest::header::AUTHORIZATION, credential.header_value())
            .send()
            .await
            .map_err(|error| ApiError::Transport(error.to_string()))?;

        Self::read(response).await
    }

    async fn post<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<T, ApiError> {
        let credential = self.credential.as_ref().ok_or(ApiError::NoCredential)?;
        let url = self.config.endpoint(path)?;

        let response = self
            .http
            .post(url)
            .header(reqwest::header::AUTHORIZATION, credential.header_value())
            .json(body)
            .send()
            .await
            .map_err(|error| ApiError::Transport(error.to_string()))?;

        Self::read(response).await
    }

    /// Turn a response into a value or a typed error.
    ///
    /// The API's error shape is `{"error": {"code", "message"}}` throughout,
    /// and the machine `code` is the contract — the agent switches on it, and
    /// shows the `message` to the person. A body that is not that shape gets a
    /// generic code rather than the raw text, because raw text from a proxy or
    /// a WAF is not something to render in a product's window.
    async fn read<T: for<'de> Deserialize<'de>>(
        response: reqwest::Response,
    ) -> Result<T, ApiError> {
        let status = response.status();

        if status.is_success() {
            #[derive(Deserialize)]
            struct Envelope<T> {
                data: T,
            }

            let envelope: Envelope<T> = response
                .json()
                .await
                .map_err(|error| ApiError::Malformed(error.to_string()))?;

            return Ok(envelope.data);
        }

        #[derive(Deserialize)]
        struct ErrorEnvelope {
            error: ApiErrorBody,
        }

        #[derive(Deserialize)]
        struct ApiErrorBody {
            code: String,
            message: String,
        }

        let parsed: Option<ErrorEnvelope> = response.json().await.ok();

        Err(match parsed {
            Some(ErrorEnvelope { error }) => ApiError::Refused {
                status: status.as_u16(),
                code: error.code,
                message: error.message,
            },
            None => ApiError::Refused {
                status: status.as_u16(),
                code: "UNEXPECTED_RESPONSE".into(),
                message: "AICountly Remote returned something unexpected.".into(),
            },
        })
    }
}

/// Why an API call did not succeed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ApiError {
    /// The network, TLS, or a timeout.
    #[error("could not reach AICountly Remote: {0}")]
    Transport(String),

    /// The API answered, and said no.
    #[error("{message}")]
    Refused {
        /// The HTTP status.
        status: u16,
        /// The machine code the agent switches on.
        code: String,
        /// The sentence to show a person.
        message: String,
    },

    /// The answer was not the shape this build expects.
    #[error("AICountly Remote returned something this version does not understand: {0}")]
    Malformed(String),

    /// A device-authenticated call with no credential held.
    #[error("this device is not authenticated")]
    NoCredential,

    /// The configuration would not produce a usable URL.
    #[error(transparent)]
    Config(#[from] crate::config::ConfigError),
}

impl ApiError {
    /// Whether the short-lived device credential was not accepted (401
    /// `DEVICE_UNAUTHENTICATED`): expired, minted against a stale row, or
    /// refused for some other reason that authenticating again answers.
    ///
    /// Not revocation. Whether the device is still registered is decided
    /// when it authenticates, where the server says `DEVICE_NOT_ACTIVE` for a
    /// removed one.
    #[must_use]
    pub fn is_credential_refused(&self) -> bool {
        matches!(
            self,
            Self::Refused { status: 401, code, .. } if code == "DEVICE_UNAUTHENTICATED"
        )
    }

    /// Whether a signed-in call was refused only because the person has
    /// AICountly Remote two-step verification on and has not passed it yet
    /// (`403 TWO_STEP_REQUIRED`). The sign-in is still good; ask for the code.
    #[must_use]
    pub fn is_two_step_required(&self) -> bool {
        matches!(self, Self::Refused { status: 403, code, .. } if code == "TWO_STEP_REQUIRED")
    }

    /// Whether this device has been revoked or has stopped being accepted.
    ///
    /// The agent stops rather than retrying, and says so — a revoked device
    /// retrying forever is a machine that looks broken instead of removed.
    ///
    /// Includes a refused credential (`DEVICE_UNAUTHENTICATED`) for the
    /// callers that only need to stop what they are doing; the connection
    /// loop checks [`ApiError::is_credential_refused`] first, because a
    /// refused credential is answered by authenticating again, not by
    /// treating the computer as removed.
    #[must_use]
    pub fn is_device_rejected(&self) -> bool {
        matches!(
            self,
            Self::Refused { code, .. }
                if code == "DEVICE_NOT_ACTIVE"
                    || code == "DEVICE_UNAUTHENTICATED"
                    || code == "DEVICE_AUTH_FAILED"
                    || code == "DEVICE_REVOKED"
        )
    }

    /// Whether the organisation is read-only in AICountly Remote: its subscription lapsed, so Manage's
    /// company lifecycle answers its writes `423 COMPANY_RESTRICTED`. Not this machine's fault and not
    /// final — renewing lifts it — so it is retried with back-off and its own sentence is shown.
    #[must_use]
    pub fn is_company_restricted(&self) -> bool {
        matches!(self, Self::Refused { status: 423, code, .. } if code == "COMPANY_RESTRICTED")
    }

    /// The server's own sentence for a read-only organisation (it names the date, and what to do), when it
    /// is one a window may show: a single short line of plain text. `None` for any other error.
    #[must_use]
    pub fn company_restricted_message(&self) -> Option<&str> {
        match self {
            Self::Refused { message, .. } if self.is_company_restricted() => {
                let message = message.trim();
                let plain = !message.is_empty()
                    && message.chars().count() <= 300
                    && !message
                        .chars()
                        .any(|c| c == '<' || c == '>' || c.is_control());

                plain.then_some(message)
            }
            _ => None,
        }
    }

    /// Whether trying again could plausibly work.
    #[must_use]
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Transport(_) => true,
            Self::Refused { status, .. } => {
                *status >= 500 || *status == 429 || self.is_company_restricted()
            }
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn six_digits_are_an_authenticator_code_and_anything_else_a_recovery_code() {
        assert_eq!(
            two_step_body(" 012 345 "),
            serde_json::json!({ "code": "012345" })
        );
        assert_eq!(
            two_step_body("ABCD-EFGH-1234"),
            serde_json::json!({ "recoveryCode": "ABCD-EFGH-1234" })
        );
        assert_eq!(
            two_step_body("12345"),
            serde_json::json!({ "recoveryCode": "12345" })
        );
    }

    #[test]
    fn two_step_required_is_recognised_and_the_token_never_prints() {
        let refused = ApiError::Refused {
            status: 403,
            code: "TWO_STEP_REQUIRED".into(),
            message: "Enter the code.".into(),
        };
        assert!(refused.is_two_step_required());
        assert!(!ApiError::Refused {
            status: 403,
            code: "FORBIDDEN".into(),
            message: String::new(),
        }
        .is_two_step_required());

        let token = TwoStepToken("secret-verification".into());
        assert!(!format!("{token:?}").contains("secret"));
    }

    fn credential() -> DeviceCredential {
        DeviceCredential {
            token: "device.super-secret-token-value".into(),
            expires_at: "2026-02-10T09:15:00Z".into(),
            scopes: vec!["device.presence".into(), "device.session".into()],
        }
    }

    /// A credential in a log line is a credential that left the machine.
    #[test]
    fn debug_output_never_contains_the_token() {
        let rendered = format!("{:?}", credential());

        assert!(!rendered.contains("super-secret-token-value"));
        assert!(rendered.contains("expires_at"));
    }

    /// Both loops renew through this, so a credential that is about to expire
    /// has to read as expiring in one place rather than two.
    #[test]
    fn a_credential_knows_when_it_is_nearly_expired() {
        let soon = DeviceCredential {
            token: "t".into(),
            expires_at: (time::OffsetDateTime::now_utc() + Duration::from_secs(30))
                .format(&time::format_description::well_known::Rfc3339)
                .expect("formats"),
            scopes: vec![],
        };
        assert!(soon.is_expiring(Duration::from_secs(60)));
        assert!(!soon.is_expiring(Duration::from_secs(5)));

        let later = DeviceCredential {
            token: "t".into(),
            expires_at: (time::OffsetDateTime::now_utc() + Duration::from_secs(3_600))
                .format(&time::format_description::well_known::Rfc3339)
                .expect("formats"),
            scopes: vec![],
        };
        assert!(!later.is_expiring(Duration::from_secs(60)));
        assert!(later.seconds_remaining().unwrap_or_default() > 3_500);

        // An expiry this build cannot read is treated as expiring: renewing
        // costs a round trip, trusting it costs a refused session.
        let unreadable = DeviceCredential {
            token: "t".into(),
            expires_at: "whenever".into(),
            scopes: vec![],
        };
        assert_eq!(unreadable.seconds_remaining(), None);
        assert!(unreadable.is_expiring(Duration::from_secs(60)));
    }

    #[test]
    fn a_credential_knows_its_own_scopes() {
        let credential = credential();

        assert!(credential.has_scope("device.presence"));
        assert!(!credential.has_scope("device.admin"));
        assert!(credential.header_value().starts_with("Bearer "));
    }

    /// A revoked device stops rather than retrying forever and looking broken.
    #[test]
    fn a_revoked_device_is_recognised_and_not_retried() {
        for code in [
            "DEVICE_NOT_ACTIVE",
            "DEVICE_UNAUTHENTICATED",
            "DEVICE_AUTH_FAILED",
            "DEVICE_REVOKED",
        ] {
            let error = ApiError::Refused {
                status: 403,
                code: code.into(),
                message: "no".into(),
            };

            assert!(error.is_device_rejected(), "{code}");
            assert!(!error.is_retryable(), "{code} must not be retried");
        }
    }

    /// A refused credential is answered by authenticating again; only what
    /// authenticating says decides that the computer was removed. Before the
    /// connection loop told the two apart, every personal device was signed
    /// out on its first call after registering.
    #[test]
    fn a_refused_credential_is_not_a_removed_device() {
        let refused = ApiError::Refused {
            status: 401,
            code: "DEVICE_UNAUTHENTICATED".into(),
            message: "This device credential is no longer valid.".into(),
        };
        assert!(refused.is_credential_refused());

        for (status, code) in [
            (403, "DEVICE_NOT_ACTIVE"),
            (403, "DEVICE_AUTH_FAILED"),
            (403, "DEVICE_REVOKED"),
            (403, "COMPANY_ACCESS_DENIED"),
            (500, "INTERNAL"),
        ] {
            let other = ApiError::Refused {
                status,
                code: code.into(),
                message: "no".into(),
            };
            assert!(!other.is_credential_refused(), "{code}");
        }

        assert!(!ApiError::Transport("down".into()).is_credential_refused());
    }

    /// A read-only organisation (AICountly company lifecycle) is the server's to explain, and renewing
    /// lifts it: its sentence is shown and the agent keeps trying.
    #[test]
    fn a_read_only_organisation_keeps_the_servers_sentence_and_is_retried() {
        let restricted = ApiError::Refused {
            status: 423,
            code: "COMPANY_RESTRICTED".into(),
            message: "This company is read-only until 1 Dec 2026 because its subscription ended."
                .into(),
        };

        assert!(restricted.is_company_restricted());
        assert!(restricted.is_retryable());
        assert!(!restricted.is_device_rejected());
        assert_eq!(
            restricted.company_restricted_message(),
            Some("This company is read-only until 1 Dec 2026 because its subscription ended.")
        );

        let html = ApiError::Refused {
            status: 423,
            code: "COMPANY_RESTRICTED".into(),
            message: "<html>blocked</html>".into(),
        };
        assert_eq!(html.company_restricted_message(), None, "never markup");

        let other = ApiError::Refused {
            status: 423,
            code: "LOCKED".into(),
            message: "y".into(),
        };
        assert!(!other.is_company_restricted());
        assert!(!other.is_retryable());
        assert_eq!(other.company_restricted_message(), None);
    }

    #[test]
    fn transport_failures_and_server_errors_are_retried() {
        assert!(ApiError::Transport("connection reset".into()).is_retryable());
        assert!(ApiError::Refused {
            status: 503,
            code: "X".into(),
            message: "y".into()
        }
        .is_retryable());
        assert!(ApiError::Refused {
            status: 429,
            code: "RATE_LIMITED".into(),
            message: "y".into()
        }
        .is_retryable());

        // A 403 is an answer, not a blip.
        assert!(!ApiError::Refused {
            status: 403,
            code: "X".into(),
            message: "y".into()
        }
        .is_retryable());
    }

    /// The session id goes into a URL path; anything but a plain identifier
    /// would produce a request to a path nobody intended.
    #[tokio::test]
    async fn a_session_identifier_that_could_escape_the_path_is_refused() {
        let mut client = ApiClient::new(AgentConfig::default()).expect("builds");
        client.credential = Some(credential());

        for candidate in [
            "../../../admin",
            "abc/../../v1/remote/company/1/policy",
            "abc?x=1",
            "abc#frag",
            "",
            &"a".repeat(65),
        ] {
            let error = client.join_session(candidate).await.unwrap_err();

            assert!(
                matches!(&error, ApiError::Refused { code, .. } if code == "IDENTIFIER_INVALID"),
                "{candidate} should have been refused, got {error:?}"
            );

            // The same check guards the control report, which carries two
            // identifiers that both arrived over a data channel.
            let error = client
                .report_control_decision(candidate, "participant-1", ControlDecision::Grant, false)
                .await
                .unwrap_err();
            assert!(
                matches!(&error, ApiError::Refused { code, .. } if code == "IDENTIFIER_INVALID")
            );

            let error = client
                .report_control_decision("session-1", candidate, ControlDecision::Grant, false)
                .await
                .unwrap_err();
            assert!(
                matches!(&error, ApiError::Refused { code, .. } if code == "IDENTIFIER_INVALID")
            );
        }
    }

    /// The companion endpoints carry an identifier that arrived over the
    /// network, and refuse one that could escape the path.
    #[tokio::test]
    async fn a_companion_identifier_that_could_escape_the_path_is_refused() {
        let mut client = ApiClient::new(AgentConfig::default()).expect("builds");
        client.credential = Some(credential());

        let monitor = Monitor {
            id: 1,
            name: "Built-in display".into(),
            primary: true,
            x: 0,
            y: 0,
            width: 1512,
            height: 982,
            scale: 2.0,
            refresh_hz: None,
            orientation: remote_protocol::Orientation::Landscape,
        };

        for candidate in ["../sessions/1", "a/b", "", "x?y=1"] {
            let refused = |error: ApiError| matches!(&error, ApiError::Refused { code, .. } if code == "IDENTIFIER_INVALID");

            assert!(refused(client.join_companion(candidate).await.unwrap_err()));
            assert!(refused(
                client.decline_companion(candidate).await.unwrap_err()
            ));
            assert!(refused(
                client.leave_companion(candidate).await.unwrap_err()
            ));
            assert!(refused(
                client
                    .report_companion_monitor(candidate, &monitor, MonitorMatch::User)
                    .await
                    .unwrap_err()
            ));
        }
    }

    /// `GET /devices/me` with a link waiting, in the shape the API renders.
    #[test]
    fn pending_companions_are_read_from_the_device_description() {
        let body = serde_json::json!({
            "device": {
                "uuid": "device-1", "deviceName": "Rahul's MacBook", "status": "ACTIVE",
                "companyId": 481, "keyFingerprint": "AAAA", "unattendedAccessEnabled": false,
                "unattendedEnabledAt": null, "unattendedLastUsedAt": null,
                "capabilities": AgentCapabilities::companion_only(),
            },
            "capabilities": AgentCapabilities::companion_only(),
            "policy": {
                "allowRemoteControl": true, "allowUnattendedAccess": false,
                "allowClipboardSync": false, "allowDeviceReboot": false, "allowFileTransfer": false,
            },
            "realtime": { "iceServers": [], "relayAvailable": false, "presenceIntervalSeconds": 60 },
            "agent": { "minimumVersion": "1.0.0", "updateFeedUrl": null, "clipboardMaxBytes": 65536 },
            "pendingSessions": [],
            "pendingCompanions": [{
                "companionUuid": "companion-1",
                "sessionUuid": "session-1",
                "displayId": "123-456",
                "companyName": "Northwind",
                "requestedByName": "Rahul Gupta",
                "requestedAt": "2026-10-25T09:00:00Z",
                "expiresAt": "2026-10-25T09:05:00Z",
            }],
        });

        let described: DeviceSelf = serde_json::from_value(body.clone()).expect("parses");
        let pending = &described.pending_companions[0];

        assert_eq!(pending.companion_uuid, "companion-1");
        assert_eq!(pending.session_uuid, "session-1");
        assert_eq!(pending.display_id, "123-456");
        assert_eq!(pending.company_name.as_deref(), Some("Northwind"));
        assert_eq!(pending.requested_by_name.as_deref(), Some("Rahul Gupta"));
        assert_eq!(pending.expires_at.as_deref(), Some("2026-10-25T09:05:00Z"));

        // An API from before companions sends no such key: none waiting.
        let mut older = body;
        older.as_object_mut().unwrap().remove("pendingCompanions");
        let described: DeviceSelf = serde_json::from_value(older).expect("parses");
        assert!(described.pending_companions.is_empty());
    }

    /// The device control view with the companion's additions.
    #[test]
    fn the_control_view_carries_the_companion_the_surface_and_the_grant() {
        let view: SessionControlView = serde_json::from_value(serde_json::json!({
            "controllableHostUuid": "companion-participant",
            "controllerUuid": "participant-b",
            "controllerName": "Sam",
            "clipboardEnabled": false,
            "pendingRequests": [],
            "allowRemoteControl": true,
            "allowClipboardSync": false,
            "allowDeviceReboot": false,
            "grantId": "participant-b:2026-10-25T09:01:00Z",
            "companion": {
                "uuid": "companion-1",
                "status": "ACTIVE",
                "deviceName": "Rahul's MacBook",
                "deviceUuid": "device-1",
                "linkedParticipantUuid": "participant-a",
                "participantUuid": "companion-participant",
                "monitor": { "id": 1, "name": "Built-in display", "x": 0, "y": 0, "width": 1512, "height": 982, "scale": 2.0 },
                "ready": true,
            },
            "sharedSurface": { "displaySurface": "monitor", "width": 3024, "height": 1964, "verified": true },
            "controlBlockedReason": null,
        }))
        .expect("parses");

        assert_eq!(
            view.grant_id.as_deref(),
            Some("participant-b:2026-10-25T09:01:00Z")
        );

        let companion = view.companion.as_ref().expect("a companion");
        assert_eq!(
            companion.linked_participant_uuid.as_deref(),
            Some("participant-a")
        );
        assert!(companion.ready);
        assert!(!companion.is_over());

        let surface = view.shared_surface.expect("a surface");
        assert_eq!(surface.display_surface, SurfaceKind::Monitor);
        assert_eq!(surface.size(), Some((3024, 1964)));
        assert!(surface.verified);
        assert!(view.control_blocked_reason.is_none());

        for status in ["ENDED", "EXPIRED", "DECLINED"] {
            let over = CompanionView {
                status: status.into(),
                ..companion.clone()
            };
            assert!(over.is_over(), "{status}");
        }
    }

    /// Firefox and Safari report `unknown`; a window is not a monitor; a
    /// browser that reported no size cannot be matched by size.
    #[test]
    fn a_surface_that_is_not_a_monitor_reads_as_what_it_is() {
        let parse = |value: serde_json::Value| -> SharedSurface {
            serde_json::from_value(value).expect("parses")
        };

        assert_eq!(
            parse(serde_json::json!({"displaySurface": "window", "width": 800, "height": 600}))
                .display_surface,
            SurfaceKind::Other
        );
        assert_eq!(
            parse(serde_json::json!({"displaySurface": "unknown"})).display_surface,
            SurfaceKind::Unknown
        );
        assert_eq!(
            parse(serde_json::json!({})).display_surface,
            SurfaceKind::Unknown
        );
        assert_eq!(
            parse(serde_json::json!({"width": 0, "height": 900})).size(),
            None
        );

        // An older API's control view has none of the companion's keys.
        let view: SessionControlView = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(
            view.companion.is_none() && view.shared_surface.is_none() && view.grant_id.is_none()
        );
    }

    /// What `POST …/monitor` sends: the monitor in injection space and how it
    /// was chosen, in the API's spelling.
    #[test]
    fn the_monitor_report_is_shaped_the_way_the_api_reads_it() {
        let monitor = Monitor {
            id: 69_733_382,
            name: "Built-in display".into(),
            primary: true,
            x: 0,
            y: 0,
            width: 1512,
            height: 982,
            scale: 2.0,
            refresh_hz: Some(120),
            orientation: remote_protocol::Orientation::Landscape,
        };

        let body = companion_monitor_body(&monitor, MonitorMatch::AutoAspect);

        assert_eq!(
            body,
            serde_json::json!({
                "monitor": {
                    "id": 69_733_382, "name": "Built-in display", "x": 0, "y": 0,
                    "width": 1512, "height": 982, "scale": 2.0,
                },
                "matchedBy": "AUTO_ASPECT",
            })
        );

        for kind in [
            MonitorMatch::AutoSingle,
            MonitorMatch::AutoAspect,
            MonitorMatch::User,
        ] {
            assert_eq!(MonitorMatch::from_api(kind.as_str()), Some(kind));
            assert_eq!(
                serde_json::to_value(kind).unwrap(),
                serde_json::json!(kind.as_str())
            );
        }
        assert_eq!(MonitorMatch::from_api("GUESSED"), None);
    }

    /// The clipboard is a separate exposure and never rides along with a
    /// decision that is not a grant.
    #[test]
    fn the_three_decisions_are_spelled_the_way_the_api_reads_them() {
        assert_eq!(ControlDecision::Grant.as_str(), "GRANT");
        assert_eq!(ControlDecision::Deny.as_str(), "DENY");
        assert_eq!(ControlDecision::Revoke.as_str(), "REVOKE");
    }

    #[tokio::test]
    async fn a_device_call_with_no_credential_is_refused_before_the_network() {
        let client = ApiClient::new(AgentConfig::default()).expect("builds");

        assert_eq!(
            client.describe_self().await.unwrap_err(),
            ApiError::NoCredential
        );
        assert_eq!(
            client.revoke_self().await.unwrap_err(),
            ApiError::NoCredential
        );
    }

    /// A loopback HTTP server that answers one request with `body` and hands
    /// back what it was sent — enough to see what the real client puts on the
    /// wire, without a mock-server crate.
    async fn answer_once(body: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("binds a loopback port");
        let base = format!("http://{}/api", listener.local_addr().expect("an address"));

        let request = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("a request arrives");
            let mut received = Vec::new();
            let mut chunk = [0_u8; 4096];

            // The head, then as much body as it says follows: answering before
            // the body has been read can reset the connection under the reply.
            loop {
                let read = socket.read(&mut chunk).await.expect("reads");
                if read == 0 {
                    break;
                }
                received.extend_from_slice(&chunk[..read]);

                let Some(head) = received.windows(4).position(|w| w == b"\r\n\r\n") else {
                    continue;
                };
                let length = String::from_utf8_lossy(&received[..head])
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if received.len() >= head + 4 + length {
                    break;
                }
            }

            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(reply.as_bytes()).await.expect("answers");
            let _ = socket.shutdown().await;

            String::from_utf8_lossy(&received).into_owned()
        });

        (base, request)
    }

    /// Signing out revokes this machine with its own credential, at the route
    /// that takes no device — so nothing in the request could name another
    /// one — and the window is told what the server now says the device is.
    #[tokio::test]
    async fn revoking_itself_sends_its_own_credential_to_the_route_that_names_no_device() {
        let (base, request) = answer_once(
            r#"{"data":{"device":{"uuid":"device-1","deviceName":"WS-01","status":"REVOKED",
                "companyId":null,"keyFingerprint":"AAAA BBBB","unattendedAccessEnabled":false,
                "unattendedEnabledAt":null,"unattendedLastUsedAt":null,"revokedAt":"2026-10-30T09:00:00+00:00",
                "capabilities":{"screen_share":true,"screen_view":true,"remote_control":true,
                "unattended_access":false,"file_transfer":false,"clipboard_sync":true,"reboot":false}}}}"#,
        )
        .await;

        let client = ApiClient::new(AgentConfig {
            api_base_url: base,
            ..AgentConfig::default()
        })
        .expect("builds")
        .with_credential(credential());

        let device = client
            .revoke_self()
            .await
            .expect("the server's answer is read");

        assert!(device.is_revoked());
        assert!(!device.unattended_access_enabled);

        let sent = request.await.expect("the server saw one request");
        assert!(
            sent.starts_with("POST /api/v1/remote/devices/me/revoke HTTP/1.1\r\n"),
            "{sent}"
        );
        assert!(
            sent.to_ascii_lowercase()
                .contains("\r\nauthorization: bearer device.super-secret-token-value\r\n"),
            "the device credential, and nothing else, says which machine this is"
        );
    }

    /// "Your computers" in the window: the owner's machines, read with this
    /// one's credential, from the route that names no device.
    #[tokio::test]
    async fn the_owners_computers_are_read_with_this_computers_credential() {
        let (base, request) = answer_once(
            r#"{"data":{"count":2,"computers":[
                {"uuid":"d-1","deviceName":"Office PC","operatingSystem":"Windows","osVersion":"11",
                 "status":"ACTIVE","online":true,"lastSeenAt":"2026-10-31T09:00:00+00:00",
                 "enrolledAt":"2026-10-30T08:00:00+00:00","unattendedAccessEnabled":false,"isThisComputer":true},
                {"uuid":"d-2","deviceName":"Home Mac","operatingSystem":"macOS","osVersion":"15.1",
                 "status":"ACTIVE","online":false,"lastSeenAt":null,"enrolledAt":null,
                 "unattendedAccessEnabled":true,"isThisComputer":false}]}}"#,
        )
        .await;

        let client = ApiClient::new(AgentConfig {
            api_base_url: base,
            ..AgentConfig::default()
        })
        .expect("builds")
        .with_credential(credential());

        let listing = client.own_computers().await.expect("read");

        assert_eq!(listing.count, 2);
        assert!(listing.computers[0].is_this_computer);
        assert!(listing.computers[1].unattended_access_enabled);
        assert!(!listing.computers[1].online);

        let sent = request.await.expect("one request");
        assert!(
            sent.starts_with("GET /api/v1/remote/devices/me/computers HTTP/1.1\r\n"),
            "{sent}"
        );
    }

    /// The person at the machine admits somebody: the answer goes to the
    /// session and participant the window named, and nowhere else.
    #[tokio::test]
    async fn admitting_somebody_posts_to_that_session_and_that_participant() {
        let (base, request) = answer_once(
            r#"{"data":{"participant":{"uuid":"p-1","displayName":"Ravi","role":"VIEWER","status":"APPROVED",
                "requestedAt":"2026-10-31T09:00:00+00:00","joinedAt":null}}}"#,
        )
        .await;

        let client = ApiClient::new(AgentConfig {
            api_base_url: base,
            ..AgentConfig::default()
        })
        .expect("builds")
        .with_credential(credential());

        let admitted = client
            .answer_participant("sess-1", "p-1", true)
            .await
            .expect("read");
        assert_eq!(admitted.status, "APPROVED");

        let sent = request.await.expect("one request");
        assert!(
            sent.starts_with(
                "POST /api/v1/remote/devices/me/sessions/sess-1/participants/p-1/admit HTTP/1.1\r\n"
            ),
            "{sent}"
        );
    }

    #[test]
    fn a_help_session_and_a_history_read_from_what_the_api_sends() {
        let session: HelpSession = serde_json::from_value(serde_json::json!({
            "uuid": "s-1", "displayId": "AR-10042", "sessionCode": "583194726", "status": "WAITING",
            "scopeType": "PERSONAL", "ownerName": "Priya"
        }))
        .expect("extra fields are ignored");
        assert_eq!(session.session_code.as_deref(), Some("583194726"));

        let history: DeviceHistory = serde_json::from_value(serde_json::json!({
            "sessions": [{"uuid": "s-1", "displayId": "AR-1", "accessMode": "UNATTENDED", "role": "HOST",
                          "status": "ENDED", "startedAt": null, "endedAt": null, "durationSeconds": 60,
                          "peers": ["Priya"], "controlled": true}],
            "events": [{"event": "DEVICE_ENROLLED", "at": null, "summary": "Registered", "actorName": null}]
        }))
        .expect("reads");
        assert_eq!(history.sessions[0].peers, vec!["Priya".to_owned()]);
        assert_eq!(history.events[0].summary, "Registered");
    }

    #[test]
    fn a_participant_or_session_id_that_could_leave_its_path_is_refused() {
        let client = ApiClient::new(AgentConfig::default())
            .expect("builds")
            .with_credential(credential());

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");

        for bad in ["../x", "a/b", ""] {
            assert!(runtime
                .block_on(client.answer_participant("sess-1", bad, true))
                .is_err());
            assert!(runtime.block_on(client.hosted_participants(bad)).is_err());
        }
    }

    /// An older API does not send `allowedShareModes` at all, and an agent
    /// that read silence as refusal would stop sharing the day it met one.
    #[test]
    fn a_policy_that_does_not_mention_share_modes_constrains_nothing() {
        let policy: DevicePolicyView = serde_json::from_value(serde_json::json!({
            "allowRemoteControl": true,
            "allowUnattendedAccess": true,
            "allowClipboardSync": true,
            "allowDeviceReboot": true,
            "allowFileTransfer": true
        }))
        .unwrap();

        assert_eq!(policy.allowed_share_modes, None);
        assert!(policy.allows_entire_monitor());
        assert!(policy.as_capabilities().screen_share);
    }

    /// And an organisation that permits no surface at all is a different
    /// thing from a server that did not say, which is the whole reason the
    /// field is an `Option`.
    #[test]
    fn a_policy_that_permits_no_surface_is_not_the_same_as_silence() {
        let nothing = policy_allowing(Some(vec![]));

        assert!(!nothing.allows_entire_monitor());
        assert!(!nothing.as_capabilities().screen_share);
    }

    /// The surfaces a browser can offer and this agent cannot. An
    /// organisation that allows a window but not a screen allows this machine
    /// nothing: there is no window picker here.
    #[test]
    fn the_surfaces_this_agent_cannot_offer_do_not_let_it_share() {
        for modes in [
            vec!["SAFE_SHARE".to_owned()],
            vec!["BROWSER_TAB".to_owned()],
            vec!["APPLICATION_WINDOW".to_owned()],
            vec!["SAFE_SHARE".to_owned(), "APPLICATION_WINDOW".to_owned()],
        ] {
            let policy = policy_allowing(Some(modes.clone()));

            assert!(
                !policy.allows_entire_monitor(),
                "a whole screen is not among {modes:?}"
            );
        }

        for modes in [
            vec![ENTIRE_MONITOR.to_owned()],
            vec!["APPLICATION_WINDOW".to_owned(), ENTIRE_MONITOR.to_owned()],
        ] {
            assert!(policy_allowing(Some(modes)).allows_entire_monitor());
        }
    }

    /// The field as the API actually sends it, parsed from the wire rather
    /// than built in Rust.
    #[test]
    fn share_modes_are_read_from_the_policy_block() {
        let policy: DevicePolicyView = serde_json::from_value(serde_json::json!({
            "allowRemoteControl": true,
            "allowUnattendedAccess": true,
            "allowClipboardSync": true,
            "allowDeviceReboot": true,
            "allowFileTransfer": true,
            "allowedShareModes": ["SAFE_SHARE", "APPLICATION_WINDOW"],
            "restrictions": []
        }))
        .unwrap();

        assert!(!policy.allows_entire_monitor());

        let effective = AgentCapabilities::windows().intersect(policy.as_capabilities());
        assert!(
            !effective.screen_share,
            "the declaration cannot add it back"
        );
    }

    fn policy_allowing(modes: Option<Vec<String>>) -> DevicePolicyView {
        DevicePolicyView {
            allow_remote_control: true,
            allow_unattended_access: true,
            allow_clipboard_sync: true,
            allow_device_reboot: true,
            allow_file_transfer: true,
            restrictions: Vec::new(),
            allowed_share_modes: modes,
        }
    }

    /// The body the API reads field by field, in the names it reads them by.
    #[test]
    fn a_sign_in_request_is_sent_in_the_names_the_api_reads() {
        let body = serde_json::to_value(DesktopSignInRequest {
            device_name: "WS-01".into(),
            public_key: "AAAA".into(),
            device_type: "DESKTOP".into(),
            operating_system: "Windows".into(),
            os_version: "11 24H2".into(),
            architecture: "x86_64".into(),
            hostname: "WS-01".into(),
            agent_version: "1.0.0".into(),
            capabilities: AgentCapabilities::windows(),
            machine_id: None,
        })
        .unwrap();

        assert_eq!(body["deviceName"], "WS-01");
        assert_eq!(body["publicKey"], "AAAA");
        assert_eq!(body["deviceType"], "DESKTOP");
        assert_eq!(body["operatingSystem"], "Windows");
        assert_eq!(body["osVersion"], "11 24H2");
        assert_eq!(body["architecture"], "x86_64");
        assert_eq!(body["hostname"], "WS-01");
        assert_eq!(body["agentVersion"], "1.0.0");
        assert!(body["capabilities"].is_object());
    }

    /// `POST /desktop-signin/start`, as the API answers it.
    #[test]
    fn the_code_to_show_is_read_from_the_start_response() {
        let start: DesktopSignInStart = serde_json::from_value(serde_json::json!({
            "userCode": "ABCD-1234",
            "deviceCode": "a".repeat(64),
            "verificationUri": "https://remote.aicountly.com/desktop-signin",
            "verificationUriComplete": "https://remote.aicountly.com/desktop-signin?code=ABCD-1234",
            "expiresAt": "2026-09-15T12:10:00Z",
            "intervalSeconds": 2
        }))
        .unwrap();

        assert_eq!(start.user_code, "ABCD-1234");
        assert_eq!(start.interval_seconds, 2);
        assert!(start.verification_uri_complete.ends_with("?code=ABCD-1234"));
    }

    /// A poll that is still waiting carries a status and nothing else, and
    /// travels back to the window in the same shape it arrived in.
    #[test]
    fn a_pending_poll_carries_nothing_but_its_status() {
        let outcome: DesktopSignInOutcome =
            serde_json::from_value(serde_json::json!({ "status": "pending" })).unwrap();

        assert_eq!(outcome.status, DesktopSignInStatus::Pending);
        assert!(outcome.device.is_none());

        assert_eq!(
            serde_json::to_value(&outcome).unwrap(),
            serde_json::json!({ "status": "pending" }),
            "an absent device is absent, not null: the window reads a union on status"
        );
    }

    /// And a confirmed one carries the device the server enrolled.
    #[test]
    fn a_confirmed_poll_carries_the_device() {
        let outcome: DesktopSignInOutcome = serde_json::from_value(serde_json::json!({
            "status": "confirmed",
            "companyName": "Northwind",
            "device": {
                "uuid": "device-1",
                "deviceName": "WS-01",
                "status": "ACTIVE",
                "companyId": 481,
                "keyFingerprint": "AAAA BBBB",
                "unattendedAccessEnabled": false,
                "capabilities": {
                    "screen_share": true,
                    "screen_view": true,
                    "remote_control": true,
                    "unattended_access": false,
                    "file_transfer": false,
                    "clipboard_sync": true,
                    "reboot": false
                }
            }
        }))
        .unwrap();

        assert_eq!(outcome.status, DesktopSignInStatus::Confirmed);
        assert_eq!(outcome.company_name.as_deref(), Some("Northwind"));
        assert_eq!(outcome.device.expect("a device").device_name, "WS-01");
    }

    /// The property that made these two calls move out of the web view: they
    /// are the only ones that work before the machine has a credential.
    #[tokio::test]
    async fn signing_in_needs_no_credential() {
        let client = ApiClient::new(AgentConfig::default()).unwrap();

        // No `NoCredential`: whatever happens, it is not refused for want of
        // one, which is what every other call on this client would do.
        for error in [
            client
                .start_desktop_sign_in(&DesktopSignInRequest {
                    device_name: "WS-01".into(),
                    public_key: "AAAA".into(),
                    device_type: "DESKTOP".into(),
                    operating_system: "Windows".into(),
                    os_version: "11".into(),
                    architecture: "x86_64".into(),
                    hostname: "WS-01".into(),
                    agent_version: "1.0.0".into(),
                    capabilities: AgentCapabilities::windows(),
                    machine_id: None,
                })
                .await
                .err(),
            client.poll_desktop_sign_in("a").await.err(),
        ] {
            assert!(
                !matches!(error, Some(ApiError::NoCredential)),
                "a device-code call must not ask for a credential"
            );
        }
    }

    #[test]
    fn the_policy_view_becomes_a_capability_ceiling() {
        let policy = DevicePolicyView {
            allow_remote_control: true,
            allow_unattended_access: false,
            allow_clipboard_sync: false,
            allow_device_reboot: true,
            allow_file_transfer: true,
            restrictions: vec!["UNATTENDED_ACCESS_NOT_ENTITLED".into()],
            allowed_share_modes: Some(vec![ENTIRE_MONITOR.into()]),
        };

        let ceiling = policy.as_capabilities();

        assert!(ceiling.remote_control);
        assert!(!ceiling.unattended_access);
        assert!(!ceiling.clipboard_sync);
        assert!(ceiling.screen_share);

        // And the declaration intersected with it removes what policy refuses.
        let effective = AgentCapabilities::windows().intersect(ceiling);
        assert!(!effective.unattended_access);
        assert!(effective.reboot);
    }

    #[test]
    fn a_device_resource_knows_whether_it_is_usable() {
        let active = DeviceResource {
            uuid: "u".into(),
            device_name: "WS-01".into(),
            status: "ACTIVE".into(),
            company_id: Some(481),
            key_fingerprint: Some("AAAA BBBB".into()),
            unattended_access_enabled: false,
            unattended_enabled_at: None,
            unattended_last_used_at: None,
            unattended_waiting: 0,
            unattended_people: 0,
            capabilities: AgentCapabilities::windows(),
            remote_id: Some("482 719 603".into()),
            name_version: 1,
        };

        assert!(active.is_active());
        assert!(!active.is_revoked());

        let revoked = DeviceResource {
            status: "REVOKED".into(),
            ..active
        };
        assert!(!revoked.is_active());
        assert!(revoked.is_revoked());
    }

    /// The enrolment body carries the public key and nothing else that matters.
    #[test]
    fn the_enrolment_request_carries_only_the_public_half() {
        let keys = DeviceKeypair::generate();

        let request = EnrolmentRequest {
            company_id: Some(481),
            device_name: "WS-01".into(),
            public_key: keys.public_key_base64(),
            device_type: "DESKTOP".into(),
            operating_system: "Windows".into(),
            os_version: "11 24H2".into(),
            architecture: "x86_64".into(),
            hostname: "WS-01".into(),
            agent_version: crate::AGENT_VERSION.into(),
            capabilities: AgentCapabilities::windows(),
            machine_id: None,
            device_proof: None,
        };

        let json = serde_json::to_string(&request).unwrap();
        let secret =
            remote_security::DeviceKeypair::from_secret_bytes(keys.secret_bytes().as_ref())
                .unwrap()
                .secret_bytes();

        assert!(json.contains("publicKey"));
        assert!(
            !json.contains(&remote_security::display_fingerprint(&hex_of(
                secret.as_ref()
            )))
        );
        assert!(!json.to_lowercase().contains("privatekey"));
        assert!(!json.to_lowercase().contains("secret"));
    }

    fn hex_of(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }
}

#[cfg(test)]
mod remote_two_tests {
    //! Remote 2.0 wire shapes (docs/remote-2.0/CONTRACTS.md).
    use super::*;

    #[test]
    fn a_pending_session_is_unattended_unless_it_is_an_accepted_request() {
        let pending = |mode: Option<&str>| PendingSession {
            uuid: "s".into(),
            display_id: "RS-1".into(),
            company_name: None,
            owner_name: None,
            expires_at: None,
            access_mode: mode.map(str::to_owned),
        };

        // An API from before 2.0 sends no mode: everything it hands out is unattended.
        assert!(pending(None).is_unattended());
        assert!(pending(Some("UNATTENDED")).is_unattended());
        assert!(!pending(Some("REQUEST")).is_unattended());
    }

    #[test]
    fn incoming_requests_and_access_read_from_the_api() {
        let request: IncomingRequest = serde_json::from_value(serde_json::json!({
            "sessionUuid": "s-1",
            "participantUuid": "p-1",
            "requesterName": "Asha Rao",
            "requesterVerified": true,
            "companyName": null,
            "method": "TEMPORARY_PASSWORD",
            "requestedControl": true,
            "expiresAt": "2026-12-08T12:01:00+00:00",
            "createdAt": "2026-12-08T12:00:00+00:00"
        }))
        .expect("an incoming request");
        assert_eq!(request.requester_name, "Asha Rao");
        assert!(request.requested_control);

        let access: AccessState = serde_json::from_value(serde_json::json!({
            "incomingRequestsEnabled": false,
            "incomingStoppedAt": "2026-12-08T12:00:00+00:00",
            "temporaryPassword": { "enabled": true, "autoAccept": false, "allowControl": true, "live": false, "expiresAt": null }
        }))
        .expect("access state");
        assert!(!access.incoming_requests_enabled);
        assert!(!access.temporary_password.live);
    }

    #[test]
    fn a_temporary_password_never_reaches_a_log() {
        let issued = IssuedPassword {
            password: "ABCDEFGHJKMN".into(),
            formatted: "ABCD-EFGH-JKMN".into(),
            expires_at: "2026-12-08T12:15:00+00:00".into(),
        };

        let logged = format!("{issued:?}");
        assert!(!logged.contains("ABCD"), "{logged}");
        assert!(logged.contains("<redacted>"));
    }

    #[test]
    fn an_access_update_sends_only_what_changed() {
        let update = AccessUpdate {
            incoming_requests_enabled: Some(false),
            ..AccessUpdate::default()
        };

        assert_eq!(
            serde_json::to_value(&update).expect("json"),
            serde_json::json!({ "incomingRequestsEnabled": false })
        );
    }
}
