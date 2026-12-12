//! Signing in — and creating an account — in the person's own browser.
//!
//! The welcome screen's "Sign in with AICountly" and "Create an account" open
//! the AICountly portal in the operating system's default browser, never in a
//! window of this application, so the person types their password only into a
//! browser they recognise, with their password manager and their existing
//! session. The portal hands the result back on
//! `aicountlyremote:///auth/callback` with a one-time `sso_code`.
//!
//! One attempt at a time, held here and nowhere else:
//!
//! * a fresh PKCE verifier and `state` for each attempt
//!   ([`remote_core::identity::AttemptSecrets`]), never written down;
//! * the callback must carry this attempt's `state`, within
//!   [`ATTEMPT_LIFETIME`], once — a late, repeated or foreign link is ignored;
//! * the code is exchanged with the verifier, the resulting `auth_token` mints
//!   a `ses_key`, and that enrols this computer with its own key
//!   (`POST /v1/remote/devices/enrol`) — the same server-side checks as every
//!   other enrolment;
//! * when the person has AICountly Remote two-step verification on, the API
//!   answers the enrolment `TWO_STEP_REQUIRED`; the signed-in result is held
//!   in memory for [`TWO_STEP_LIFETIME`] while the window asks for the code
//!   from their authenticator app (or a recovery code), which is checked with
//!   `POST /v1/remote/me/two-step/verify` before enrolling again with the
//!   verification. The password never reaches this application; the code is
//!   sent once and kept nowhere;
//! * cancelling, or starting again, moves the attempt's generation on, and a
//!   result for an older generation is dropped before anything is recorded;
//! * an attempt nobody answers ends as expired on its own, so the window
//!   never waits forever.
//!
//! Nothing secret is logged: not the code, the `state`, the verifier, the
//! token, the `ses_key`, nor the address the browser was sent to.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use remote_core::identity::{
    self, AttemptSecrets, AuthToken, Callback, IdentityClient, IdentityError, Intent, SesKey,
};
use remote_core::AgentConfig;
use serde::Serialize;

use crate::Agent;

/// How long an attempt waits for the browser to come back.
pub const ATTEMPT_LIFETIME: Duration = Duration::from_secs(15 * 60);

/// How long a signed-in result waits for the two-step code. Well inside the
/// life of the portal session key it holds.
pub const TWO_STEP_LIFETIME: Duration = Duration::from_secs(10 * 60);

/// Clicks closer together than this, on the same button, are one click.
pub const DEBOUNCE: Duration = Duration::from_secs(2);

/// The event the window listens to for [`Status`] changes.
pub const STATUS_EVENT: &str = "aicountly-remote://browser-sign-in";

/// Where an attempt stands, as the window renders it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    /// Nothing in progress: the welcome screen.
    Idle,
    /// The browser was opened; waiting for it to come back.
    Waiting,
    /// The browser came back; signing in and registering this computer.
    Processing,
    /// Signed in, but AICountly Remote two-step verification is on: waiting
    /// for the code from the person's authenticator app.
    TwoStep,
    /// Checking the two-step code and registering this computer.
    Verifying,
    /// The person cancelled. The welcome screen, with a short note.
    Cancelled,
    /// The browser could not be opened.
    LaunchFailed,
    /// The portal or the API said no (the person declined, or may not
    /// register a computer).
    Denied,
    /// The attempt, or its one-time code, ran out of time.
    Expired,
    /// AICountly could not be reached, or was temporarily unavailable.
    Unavailable,
    /// Anything else that stopped the sign-in.
    Failed,
    /// Signed in; the workspace is opening.
    Done,
}

/// What the window is told.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Where the attempt stands.
    pub phase: Phase,
    /// What the person asked for — so "Try again" repeats it.
    pub intent: Intent,
    /// A sentence for the person, when the phase alone does not say enough.
    pub message: Option<String>,
}

struct Attempt {
    generation: u64,
    intent: Intent,
    secrets: AttemptSecrets,
    url: String,
    created: Instant,
}

struct Inner {
    generation: u64,
    phase: Phase,
    intent: Intent,
    message: Option<String>,
    attempt: Option<Attempt>,
    last_open: Option<(Intent, Instant)>,
    two_step: Option<TwoStepTurn>,
}

/// A signed-in result waiting for its two-step code. Memory only; none of it
/// is ever printed.
pub struct TwoStepPending {
    /// The portal session key the enrolment is made with.
    pub ses_key: SesKey,
    /// The portal sign-in, for the workspace page afterwards.
    pub auth_token: AuthToken,
    /// The enrolment to make once verified.
    pub request: remote_core::EnrolmentRequest,
}

/// [`TwoStepPending`], and which attempt it belongs to.
pub struct TwoStepTurn {
    /// The attempt it belongs to.
    pub generation: u64,
    created: Instant,
    /// What is waiting.
    pub pending: TwoStepPending,
}

/// What [`Flow::take_two_step`] decided.
pub enum TakeTwoStep {
    /// Check the code for this turn.
    Verify(Box<TwoStepTurn>),
    /// It ran out of time; the status says so.
    Expired,
    /// Nothing is waiting for a code (already checking one, or cancelled).
    Nothing,
}

/// What [`Flow::begin`] decided.
#[derive(Debug, PartialEq, Eq)]
pub enum Begin {
    /// Open this address in the browser.
    Open {
        /// The authorisation address. Never logged.
        url: String,
        /// The attempt it belongs to.
        generation: u64,
    },
    /// Nothing to do: a repeated click, or a sign-in already finishing.
    Unchanged,
}

/// What [`Flow::accept`] decided about a callback.
#[derive(Debug, PartialEq, Eq)]
pub enum Accept {
    /// Not this attempt's, or no attempt is waiting: ignore it.
    Ignore,
    /// Redeem this code with this verifier.
    Redeem {
        /// The one-time `sso_code`.
        code: String,
        /// The attempt's PKCE verifier.
        verifier: String,
        /// The attempt it belongs to.
        generation: u64,
    },
    /// The attempt ended; the status says how.
    Ended,
}

/// The one sign-in attempt this application has, if any.
pub struct Flow {
    inner: Mutex<Inner>,
}

impl Default for Flow {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner {
                generation: 0,
                phase: Phase::Idle,
                intent: Intent::SignIn,
                message: None,
                attempt: None,
                last_open: None,
                two_step: None,
            }),
        }
    }
}

impl Flow {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The current status.
    #[must_use]
    pub fn status(&self) -> Status {
        let inner = self.lock();
        Status {
            phase: inner.phase,
            intent: inner.intent,
            message: inner.message.clone(),
        }
    }

    /// Start an attempt for `intent`, replacing any earlier one.
    ///
    /// A second click on the same button within [`DEBOUNCE`] while the first
    /// is waiting changes nothing, and nothing new starts while a returned
    /// sign-in is being finished.
    ///
    /// # Errors
    /// When the configured portal is not an https address.
    pub fn begin(
        &self,
        config: &AgentConfig,
        intent: Intent,
        now: Instant,
    ) -> Result<Begin, IdentityError> {
        let mut inner = self.lock();

        if matches!(
            inner.phase,
            Phase::Processing | Phase::TwoStep | Phase::Verifying
        ) {
            return Ok(Begin::Unchanged);
        }

        if inner.phase == Phase::Waiting
            && inner.last_open.is_some_and(|(last, at)| {
                last == intent && now.saturating_duration_since(at) < DEBOUNCE
            })
        {
            return Ok(Begin::Unchanged);
        }

        let secrets = AttemptSecrets::generate();
        let url = identity::authorize_url(config, intent, &secrets)?;

        inner.generation += 1;
        let generation = inner.generation;

        inner.attempt = Some(Attempt {
            generation,
            intent,
            secrets,
            url: url.clone(),
            created: now,
        });
        inner.phase = Phase::Waiting;
        inner.intent = intent;
        inner.message = None;
        inner.last_open = Some((intent, now));

        Ok(Begin::Open { url, generation })
    }

    /// The waiting attempt's address again, for "Reopen browser" — unless it
    /// has run out of time, in which case the attempt ends as expired.
    pub fn reopen(&self, now: Instant) -> Option<(String, u64)> {
        let mut inner = self.lock();

        let intent = inner.intent;
        let attempt = inner.attempt.as_ref()?;

        if now.saturating_duration_since(attempt.created) >= ATTEMPT_LIFETIME {
            inner.attempt = None;
            inner.phase = Phase::Expired;
            inner.message = None;
            return None;
        }

        if inner.phase == Phase::Waiting
            && inner.last_open.is_some_and(|(last, at)| {
                last == intent && now.saturating_duration_since(at) < DEBOUNCE
            })
        {
            return None;
        }

        let reopened = (attempt.url.clone(), attempt.generation);
        inner.phase = Phase::Waiting;
        inner.message = None;
        inner.last_open = Some((intent, now));
        Some(reopened)
    }

    /// The browser could not be opened for `generation`.
    ///
    /// The attempt is kept: some systems report a failure and open the
    /// browser anyway, and a callback for it is still honoured.
    pub fn launch_failed(&self, generation: u64) {
        let mut inner = self.lock();
        if inner.generation == generation && inner.phase == Phase::Waiting {
            inner.phase = Phase::LaunchFailed;
            inner.message = None;
            inner.last_open = None;
        }
    }

    /// Cancel whatever is in progress. A result still on its way is dropped.
    pub fn cancel(&self) {
        let mut inner = self.lock();
        inner.generation += 1;
        inner.attempt = None;
        inner.two_step = None;
        inner.last_open = None;
        inner.message = None;
        inner.phase = Phase::Cancelled;
    }

    /// A finished sign-in is history: back to idle, so the welcome screen
    /// starts fresh when the workspace asks for a sign-in again.
    pub fn clear_done(&self) {
        let mut inner = self.lock();
        if inner.phase == Phase::Done {
            inner.phase = Phase::Idle;
            inner.message = None;
        }
    }

    /// Back to the welcome screen, quietly (after signing out, or "Back").
    pub fn reset(&self) {
        let mut inner = self.lock();
        inner.generation += 1;
        inner.attempt = None;
        inner.two_step = None;
        inner.last_open = None;
        inner.message = None;
        inner.phase = Phase::Idle;
    }

    /// Decide what to do with a callback.
    pub fn accept(&self, callback: Callback, now: Instant) -> Accept {
        let mut inner = self.lock();

        let Some(attempt) = inner.attempt.as_ref() else {
            return Accept::Ignore;
        };

        match callback {
            Callback::Code { code, state } => {
                if !attempt.secrets.state_matches(&state) {
                    return Accept::Ignore;
                }

                // Single use: whatever happens next, this attempt is spent.
                let attempt = inner.attempt.take().expect("checked above");

                if now.saturating_duration_since(attempt.created) >= ATTEMPT_LIFETIME {
                    inner.phase = Phase::Expired;
                    inner.message = None;
                    return Accept::Ended;
                }

                inner.phase = Phase::Processing;
                inner.intent = attempt.intent;
                inner.message = None;

                Accept::Redeem {
                    code,
                    verifier: attempt.secrets.verifier().to_owned(),
                    generation: attempt.generation,
                }
            }
            Callback::Error { error, state } => {
                // An error must name this attempt. One that names none could
                // have been opened by any web page, and must not be able to
                // end somebody's sign-in.
                let ours = state.is_some_and(|state| attempt.secrets.state_matches(&state));
                if !ours {
                    return Accept::Ignore;
                }

                inner.attempt = None;
                inner.last_open = None;
                let (phase, message) = phase_for_portal_error(&error);
                inner.phase = phase;
                inner.message = message;
                Accept::Ended
            }
        }
    }

    /// Finish `generation`: run `commit` — recording the enrolment — only if
    /// that attempt is still the current one, under the same lock a cancel
    /// takes, so a cancel either wins entirely or not at all.
    pub fn complete<T>(
        &self,
        generation: u64,
        commit: impl FnOnce() -> Result<T, String>,
    ) -> Option<Result<T, String>> {
        let mut inner = self.lock();

        if inner.generation != generation
            || !matches!(inner.phase, Phase::Processing | Phase::Verifying)
        {
            return None;
        }

        let result = commit();
        match &result {
            Ok(_) => {
                inner.phase = Phase::Done;
                inner.message = None;
            }
            Err(message) => {
                inner.phase = Phase::Failed;
                inner.message = Some(message.clone());
            }
        }
        Some(result)
    }

    /// End `generation` with a failure, if it is still the current one.
    pub fn fail(&self, generation: u64, phase: Phase, message: Option<String>) -> bool {
        let mut inner = self.lock();

        if inner.generation != generation
            || !matches!(inner.phase, Phase::Processing | Phase::Verifying)
        {
            return false;
        }

        inner.phase = phase;
        inner.message = message;
        true
    }

    /// The enrolment for `generation` needs the person's two-step code: hold
    /// the signed-in result and ask. False — and the result is dropped — when
    /// that attempt was cancelled or replaced meanwhile.
    pub fn need_two_step(&self, generation: u64, pending: TwoStepPending, now: Instant) -> bool {
        let mut inner = self.lock();

        if inner.generation != generation || inner.phase != Phase::Processing {
            return false;
        }

        inner.two_step = Some(TwoStepTurn {
            generation,
            created: now,
            pending,
        });
        inner.phase = Phase::TwoStep;
        inner.message = None;
        true
    }

    /// Take the waiting result to check a code against. One at a time: while
    /// a code is being checked, another submission finds nothing.
    pub fn take_two_step(&self, now: Instant) -> TakeTwoStep {
        let mut inner = self.lock();

        if inner.phase != Phase::TwoStep {
            return TakeTwoStep::Nothing;
        }
        let Some(turn) = inner.two_step.take() else {
            return TakeTwoStep::Nothing;
        };

        if now.saturating_duration_since(turn.created) >= TWO_STEP_LIFETIME {
            inner.phase = Phase::Expired;
            inner.message = None;
            return TakeTwoStep::Expired;
        }

        inner.phase = Phase::Verifying;
        inner.message = None;
        TakeTwoStep::Verify(Box::new(turn))
    }

    /// The code was not accepted: ask again, with `message`, if this turn is
    /// still current. Its original deadline stands.
    pub fn two_step_again(&self, turn: TwoStepTurn, message: String) -> bool {
        let mut inner = self.lock();

        if inner.generation != turn.generation || inner.phase != Phase::Verifying {
            return false;
        }

        inner.two_step = Some(turn);
        inner.phase = Phase::TwoStep;
        inner.message = Some(message);
        true
    }

    /// A short note on the two-step panel (an empty or over-long answer).
    pub fn two_step_note(&self, message: &str) {
        let mut inner = self.lock();
        if inner.phase == Phase::TwoStep {
            inner.message = Some(message.to_owned());
        }
    }

    /// End `generation` as expired if it is still waiting — for the browser or
    /// for a two-step code — and its time is up. True when it ended.
    pub fn expire(&self, generation: u64, now: Instant) -> bool {
        let mut inner = self.lock();

        let browser_late = matches!(inner.phase, Phase::Waiting | Phase::LaunchFailed)
            && inner.attempt.as_ref().is_some_and(|attempt| {
                attempt.generation == generation
                    && now.saturating_duration_since(attempt.created) >= ATTEMPT_LIFETIME
            });
        let code_late = inner.phase == Phase::TwoStep
            && inner.two_step.as_ref().is_some_and(|turn| {
                turn.generation == generation
                    && now.saturating_duration_since(turn.created) >= TWO_STEP_LIFETIME
            });

        if !(browser_late || code_late) {
            return false;
        }

        inner.attempt = None;
        inner.two_step = None;
        inner.last_open = None;
        inner.phase = Phase::Expired;
        inner.message = None;
        true
    }
}

/// What a portal `sso_error` means to the person.
fn phase_for_portal_error(error: &str) -> (Phase, Option<String>) {
    match error {
        "access_denied" => (Phase::Denied, None),
        "temporarily_unavailable" | "server_error" => (Phase::Unavailable, None),
        "expired_token" | "invalid_grant" => (Phase::Expired, None),
        _ => (
            Phase::Failed,
            Some("AICountly could not complete the sign-in. Start again to try once more.".into()),
        ),
    }
}

/// How a failed redemption ends.
#[derive(Debug)]
pub struct Failure {
    /// The phase it ends in.
    pub phase: Phase,
    /// A sentence for the person, if the phase alone is not enough.
    pub message: Option<String>,
    /// What to log: a kind, never a value.
    pub log: &'static str,
}

impl From<IdentityError> for Failure {
    fn from(error: IdentityError) -> Self {
        let (phase, log) = match error {
            IdentityError::InvalidGrant => (Phase::Expired, "sign-in code refused or expired"),
            IdentityError::Unavailable => (Phase::Unavailable, "sign-in service unavailable"),
            IdentityError::Transport(_) => (Phase::Unavailable, "sign-in service unreachable"),
            IdentityError::InsecurePortal => (Phase::Failed, "portal address is not https"),
            IdentityError::Refused(_) => (Phase::Failed, "sign-in service refused"),
            IdentityError::Malformed => (Phase::Failed, "sign-in service answer not understood"),
        };
        let message = (phase == Phase::Failed).then(|| error.to_string());
        Self {
            phase,
            message,
            log,
        }
    }
}

impl From<remote_core::ApiError> for Failure {
    fn from(error: remote_core::ApiError) -> Self {
        match error {
            remote_core::ApiError::Refused {
                status, message, ..
            } => Self {
                phase: if status == 401 || status == 403 {
                    Phase::Denied
                } else {
                    Phase::Failed
                },
                // The API's own sentence, written for people ("This device was
                // revoked by an administrator…").
                message: Some(message),
                log: "registration refused by the API",
            },
            remote_core::ApiError::Transport(_) => Self {
                phase: Phase::Unavailable,
                message: None,
                log: "the API was unreachable",
            },
            other => Self {
                phase: Phase::Failed,
                message: Some(other.to_string()),
                log: "registration failed",
            },
        }
    }
}

/// What a redemption produced.
pub enum Redeemed {
    /// This computer is registered.
    Enrolled {
        /// The device the API enrolled.
        device: remote_core::DeviceResource,
        /// The portal sign-in, for the workspace page. Memory only.
        auth_token: AuthToken,
    },
    /// Signed in, but the person's two-step code is needed first.
    TwoStep(TwoStepPending),
    /// This computer was registered already: the sign-in is for the
    /// workspace (the portal) only.
    Session {
        /// The portal sign-in, for the workspace page. Memory only.
        auth_token: AuthToken,
    },
}

/// Exchange the code, mint a `ses_key`, and enrol this computer.
///
/// # Errors
/// A [`Failure`] saying how the attempt ends.
pub async fn redeem(agent: &Agent, code: &str, verifier: &str) -> Result<Redeemed, Failure> {
    let config = agent.config();
    let identity = IdentityClient::new(&config)?;

    let auth_token = identity.exchange(code, verifier).await?;

    // Registered already — the workspace asked for a sign-in, not this
    // computer. Nothing to enrol.
    // A revoked computer keeps its uuid but is not registered: it signs in
    // the whole way, so the server's refusal reaches the person.
    let state = agent.state();
    if state.device_uuid.is_some() && state.status != remote_core::AgentStatus::Revoked {
        answer_to_whoever_signed_in(agent, &identity, &auth_token).await;
        return Ok(Redeemed::Session { auth_token });
    }

    let ses_key = identity.ses_key(&auth_token).await?;

    let failed = |log: &'static str| Failure {
        phase: Phase::Failed,
        message: Some("This computer's identity could not be prepared. Try again.".into()),
        log,
    };
    let public_key = agent
        .enrolment_public_key()
        .map_err(|_| failed("the device key could not be read"))?;
    let description = agent
        .describe()
        .map_err(|_| failed("the device could not be described"))?;

    let request = remote_core::EnrolmentRequest {
        company_id: None,
        device_name: description.host_name.clone(),
        public_key,
        device_type: "DESKTOP".to_owned(),
        operating_system: description.operating_system,
        os_version: description.os_version,
        architecture: description.architecture,
        hostname: description.host_name,
        agent_version: description.agent_version,
        capabilities: agent.capabilities(),
        machine_id: crate::machine::machine_id(),
        device_proof: None,
    };

    let api = remote_core::ApiClient::new(config)?;
    match api.enrol(ses_key.expose(), &request).await {
        Ok(device) => Ok(Redeemed::Enrolled { device, auth_token }),
        Err(error) if error.is_two_step_required() => Ok(Redeemed::TwoStep(TwoStepPending {
            ses_key,
            auth_token,
            request,
        })),
        Err(error) => Err(error.into()),
    }
}

/// Somebody signed in at a computer that is registered already: tell the API
/// who, with this computer's own credential to show it is the one asking.
///
/// A personal computer belongs to the person signed in at it. Before this, a
/// PC first signed in by one person stayed in that person's list — and kept
/// showing their computers on it — after a colleague signed in with their own
/// account. For the same person it changes nothing but the details the server
/// holds, which now include which machine this is.
///
/// Best effort: the sign-in itself has already succeeded, and a refusal here
/// (two-step verification wanted, the network, an older server) leaves the
/// computer registered as it was.
async fn answer_to_whoever_signed_in(
    agent: &Agent,
    identity: &IdentityClient,
    auth_token: &AuthToken,
) {
    let Some(request) = registered_request(agent) else {
        return;
    };

    let ses_key = match identity.ses_key(auth_token).await {
        Ok(ses_key) => ses_key,
        Err(_) => {
            tracing::info!("the sign-in could not be told to AICountly Remote; the computer stays as registered");
            return;
        }
    };

    let Ok(api) = remote_core::ApiClient::new(agent.config()) else {
        return;
    };

    match api.enrol(ses_key.expose(), &request).await {
        Ok(_) => tracing::info!("this computer answers to the person signed in at it"),
        Err(error) if error.is_two_step_required() => tracing::info!(
            "two-step verification is on; the computer stays registered to whoever registered it"
        ),
        Err(_) => tracing::info!(
            "AICountly Remote did not take the sign-in for this computer; it stays as registered"
        ),
    }
}

/// This computer as it is registered, with its credential as proof — or
/// `None` when it has no credential to show at this moment.
fn registered_request(agent: &Agent) -> Option<remote_core::EnrolmentRequest> {
    let device_proof = agent.device_proof()?;
    let public_key = agent.enrolment_public_key().ok()?;
    let description = agent.describe().ok()?;

    Some(remote_core::EnrolmentRequest {
        company_id: None,
        device_name: description.host_name.clone(),
        public_key,
        device_type: "DESKTOP".to_owned(),
        operating_system: description.operating_system,
        os_version: description.os_version,
        architecture: description.architecture,
        hostname: description.host_name,
        agent_version: description.agent_version,
        capabilities: agent.capabilities(),
        machine_id: crate::machine::machine_id(),
        device_proof: Some(device_proof),
    })
}

/// What checking a two-step code produced.
pub enum Verified {
    /// This computer is registered.
    Enrolled {
        /// The device the API enrolled.
        device: remote_core::DeviceResource,
        /// The portal sign-in, for the workspace page. Memory only.
        auth_token: AuthToken,
    },
    /// The code was not accepted; ask again with this sentence.
    Again(TwoStepPending, String),
}

/// A server sentence a window may show: one short line of plain text.
fn plain(message: &str) -> Option<String> {
    let message = message.trim();
    let ok = !message.is_empty()
        && message.chars().count() <= 300
        && !message
            .chars()
            .any(|c| c == '<' || c == '>' || c.is_control());
    ok.then(|| message.to_owned())
}

/// Check `answer` with AICountly Remote, then enrol with the verification.
///
/// # Errors
/// A [`Failure`] when the sign-in cannot continue; a wrong code is
/// [`Verified::Again`] instead.
pub async fn verify_and_enrol(
    agent: &Agent,
    pending: TwoStepPending,
    answer: &str,
) -> Result<Verified, Failure> {
    let api = remote_core::ApiClient::new(agent.config())?;

    let token = match api.verify_two_step(pending.ses_key.expose(), answer).await {
        Ok(token) => token,
        // The portal session key itself is no longer accepted.
        Err(remote_core::ApiError::Refused { status: 401, .. }) => {
            return Err(Failure {
                phase: Phase::Expired,
                message: None,
                log: "the sign-in expired while waiting for the two-step code",
            });
        }
        Err(remote_core::ApiError::Refused {
            status, message, ..
        }) if (400..500).contains(&status) => {
            tracing::info!(status, "a two-step code was not accepted");
            let message = plain(&message).unwrap_or_else(|| {
                "That code didn't work. Enter the current code from your authenticator app.".into()
            });
            return Ok(Verified::Again(pending, message));
        }
        Err(remote_core::ApiError::Transport(_)) => {
            tracing::info!("the two-step check could not reach the API");
            return Ok(Verified::Again(
                pending,
                "AICountly Remote couldn't be reached. Check your connection, then try again."
                    .into(),
            ));
        }
        Err(error) => return Err(error.into()),
    };

    let device = api
        .enrol_verified(pending.ses_key.expose(), &token, &pending.request)
        .await?;

    Ok(Verified::Enrolled {
        device,
        auth_token: pending.auth_token,
    })
}

pub use glue::*;

mod glue {
    //! The Tauri side: commands, the deep-link handler, and the event.

    use super::{
        Accept, Begin, Flow, Intent, Status, TakeTwoStep, Verified, ATTEMPT_LIFETIME, STATUS_EVENT,
        TWO_STEP_LIFETIME,
    };
    use crate::{tray, Agent};
    use remote_core::identity::AuthToken;
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tauri::{Emitter, Manager};

    fn emit(app: &tauri::AppHandle, flow: &Flow) -> Status {
        let status = flow.status();
        let _ = app.emit(STATUS_EVENT, status.clone());
        status
    }

    /// End `generation` as expired once `after` has passed, if it is still
    /// waiting then — so an attempt nobody answers does not wait forever.
    fn expire_later(app: &tauri::AppHandle, flow: Arc<Flow>, generation: u64, after: Duration) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(after).await;
            if flow.expire(generation, Instant::now()) {
                tracing::info!("a sign-in attempt expired unanswered");
                emit(&app, &flow);
            }
        });
    }

    fn open(app: &tauri::AppHandle, flow: &Flow, url: &str, generation: u64) {
        if let Err(error) = open::that_detached(url) {
            // The kind of failure only: the address carries the attempt's
            // challenge and state.
            tracing::warn!(kind = ?error.kind(), "the default browser could not be opened");
            flow.launch_failed(generation);
        } else {
            tracing::info!("opened the default browser for sign-in");
        }
        emit(app, flow);
    }

    /// Open the portal in the default browser to sign in or create an
    /// account.
    #[tauri::command]
    pub fn browser_sign_in_start(
        app: tauri::AppHandle,
        agent: tauri::State<'_, Arc<Agent>>,
        flow: tauri::State<'_, Arc<Flow>>,
        intent: Intent,
    ) -> Result<Status, String> {
        // A computer that is registered already can still be asked to sign in:
        // the workspace (the portal) needs its own sign-in, which this gives it.
        match flow
            .begin(&agent.config(), intent, Instant::now())
            .map_err(|error| error.to_string())?
        {
            Begin::Open { url, generation } => {
                tracing::info!(?intent, "browser sign-in started");
                open(&app, &flow, &url, generation);
                expire_later(&app, flow.inner().clone(), generation, ATTEMPT_LIFETIME);
            }
            Begin::Unchanged => {}
        }

        Ok(flow.status())
    }

    /// Open the waiting attempt's page again.
    #[tauri::command]
    pub fn browser_sign_in_reopen(
        app: tauri::AppHandle,
        flow: tauri::State<'_, Arc<Flow>>,
    ) -> Status {
        let before = flow.status();
        if let Some((url, generation)) = flow.reopen(Instant::now()) {
            open(&app, &flow, &url, generation);
        } else if before != flow.status() {
            emit(&app, &flow);
        }
        flow.status()
    }

    /// Cancel the attempt in progress.
    #[tauri::command]
    pub fn browser_sign_in_cancel(
        app: tauri::AppHandle,
        flow: tauri::State<'_, Arc<Flow>>,
    ) -> Status {
        flow.cancel();
        tracing::info!("browser sign-in cancelled");
        emit(&app, &flow)
    }

    /// Back to the welcome screen.
    #[tauri::command]
    pub fn browser_sign_in_reset(
        app: tauri::AppHandle,
        flow: tauri::State<'_, Arc<Flow>>,
    ) -> Status {
        flow.reset();
        emit(&app, &flow)
    }

    /// Where the attempt stands.
    #[tauri::command]
    pub fn browser_sign_in_status(flow: tauri::State<'_, Arc<Flow>>) -> Status {
        flow.status()
    }

    /// The code from the person's authenticator app, or a recovery code, for
    /// a sign-in that needs AICountly Remote two-step verification. Sent once
    /// and kept nowhere; never logged.
    #[tauri::command]
    pub async fn browser_sign_in_two_step(
        app: tauri::AppHandle,
        flow: tauri::State<'_, Arc<Flow>>,
        code: String,
    ) -> Result<Status, String> {
        let flow = flow.inner().clone();
        let answer = code.trim();

        if answer.is_empty() || answer.chars().count() > 64 {
            flow.two_step_note(
                "Enter the 6-digit code from your authenticator app, or one of your recovery codes.",
            );
            return Ok(emit(&app, &flow));
        }

        let turn = match flow.take_two_step(Instant::now()) {
            TakeTwoStep::Verify(turn) => *turn,
            TakeTwoStep::Expired => {
                tracing::info!("a two-step code arrived after the sign-in expired");
                return Ok(emit(&app, &flow));
            }
            TakeTwoStep::Nothing => return Ok(flow.status()),
        };
        emit(&app, &flow);

        let agent = app.state::<Arc<Agent>>().inner().clone();
        let generation = turn.generation;
        let created = turn.created;

        match super::verify_and_enrol(&agent, turn.pending, answer).await {
            Ok(Verified::Again(pending, message)) => {
                let turn = super::TwoStepTurn {
                    generation,
                    created,
                    pending,
                };
                if flow.two_step_again(turn, message) {
                    emit(&app, &flow);
                }
            }
            Ok(Verified::Enrolled { device, auth_token }) => {
                record(&app, &flow, &agent, generation, &device, auth_token);
            }
            Err(failure) => {
                tracing::warn!(reason = failure.log, "browser sign-in did not complete");
                if flow.fail(generation, failure.phase, failure.message) {
                    emit(&app, &flow);
                }
            }
        }

        Ok(flow.status())
    }

    /// A link the operating system handed this application.
    pub fn handle_url(app: &tauri::AppHandle, raw: &str) {
        let Some(callback) = remote_core::identity::parse_callback(raw) else {
            tracing::info!("ignored a link that is not a sign-in callback");
            return;
        };

        let flow = app.state::<Arc<Flow>>().inner().clone();

        match flow.accept(callback, Instant::now()) {
            Accept::Ignore => {
                tracing::info!("ignored a sign-in callback that belongs to no waiting attempt");
            }
            Accept::Ended => {
                tracing::info!(phase = ?flow.status().phase, "the browser ended the sign-in");
                emit(app, &flow);
                tray::show_window(app);
            }
            Accept::Redeem {
                code,
                verifier,
                generation,
            } => {
                emit(app, &flow);
                tray::show_window(app);

                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    finish(&app, &flow, &code, &verifier, generation).await;
                });
            }
        }
    }

    async fn finish(
        app: &tauri::AppHandle,
        flow: &Arc<Flow>,
        code: &str,
        verifier: &str,
        generation: u64,
    ) {
        let agent = app.state::<Arc<Agent>>().inner().clone();

        match super::redeem(&agent, code, verifier).await {
            Ok(super::Redeemed::Enrolled { device, auth_token }) => {
                record(app, flow, &agent, generation, &device, auth_token);
            }
            Ok(super::Redeemed::Session { auth_token }) => {
                record_session(app, flow, generation, auth_token);
            }
            Ok(super::Redeemed::TwoStep(pending)) => {
                if flow.need_two_step(generation, pending, Instant::now()) {
                    tracing::info!("signed in; waiting for the two-step code");
                    emit(app, flow);
                    tray::show_window(app);
                    expire_later(app, flow.clone(), generation, TWO_STEP_LIFETIME);
                }
            }
            Err(failure) => {
                tracing::warn!(reason = failure.log, "browser sign-in did not complete");
                if flow.fail(generation, failure.phase, failure.message) {
                    emit(app, flow);
                }
            }
        }
    }

    /// The portal went to a sign-in page, which this window never shows: the
    /// window shows its own welcome screen instead (`PORTAL_SIGN_IN_EVENT`).
    ///
    /// An account-menu action — choosing, switching or adding an account —
    /// was something the person just clicked, so its browser step starts
    /// straight away, with the portal's chooser or add-account page.
    pub fn workspace_needs_sign_in(app: &tauri::AppHandle, intent: Intent) {
        let flow = app.state::<Arc<Flow>>().inner().clone();
        flow.clear_done();

        if intent != Intent::SignIn {
            let agent = app.state::<Arc<Agent>>().inner().clone();
            match flow.begin(&agent.config(), intent, Instant::now()) {
                Ok(Begin::Open { url, generation }) => {
                    tracing::info!(?intent, "the workspace asked for an account choice");
                    open(app, &flow, &url, generation);
                    expire_later(app, flow.clone(), generation, ATTEMPT_LIFETIME);
                }
                Ok(Begin::Unchanged) => {}
                Err(_) => tracing::warn!("the portal address is not usable for sign-in"),
            }
        }

        emit(app, &flow);
        tracing::info!("the workspace needs a sign-in; showing the welcome screen");
        let _ = app.emit(crate::portal::PORTAL_SIGN_IN_EVENT, ());

        // Found out by the check made as the window opens, with nobody
        // looking at the workspace: the window says so when it is next looked
        // at, and is not pulled up from the tray for it.
        if !crate::portal::checking() {
            tray::show_window(app);
        }
    }

    /// The person signed out of the app (`commands::portal_sign_out`): the
    /// welcome screen at once, starting fresh, without waiting for the portal
    /// page's own redirect to the sign-in page.
    pub fn workspace_signed_out(app: &tauri::AppHandle) {
        let flow = app.state::<Arc<Flow>>().inner().clone();
        flow.clear_done();
        emit(app, &flow);
        let _ = app.emit(crate::portal::PORTAL_SIGN_IN_EVENT, ());
    }

    /// What the welcome screen says when the portal's answer could not be
    /// handed to the workspace.
    const UNUSABLE_SIGN_IN: &str = "AICountly answered the sign-in in a form this app cannot use. Try again in a moment; if it keeps happening, contact support.";

    /// A sign-in for the workspace of a computer registered already: hand it
    /// to the portal, if `generation` is still current.
    fn record_session(app: &tauri::AppHandle, flow: &Flow, generation: u64, auth_token: AuthToken) {
        // Held for the portal *before* the window hears of it, so the portal
        // it opens finds the sign-in waiting. A token the portal cannot be
        // handed is a failed sign-in, said so on the welcome screen — not a
        // "done" that opens a workspace with nobody signed in, which then asks
        // for a sign-in again and again.
        let held = crate::portal::stash_sign_in(auth_token.into_inner());

        match flow.complete(generation, || {
            if held {
                Ok(())
            } else {
                Err(UNUSABLE_SIGN_IN.to_owned())
            }
        }) {
            Some(Ok(())) => {
                tracing::info!("signed the workspace in through the browser");
                emit(app, flow);
                tray::show_window(app);
            }
            Some(Err(_)) => {
                tracing::warn!(
                    "the portal answered the sign-in with a token the workspace cannot use; not handed over"
                );
                emit(app, flow);
                tray::show_window(app);
            }
            None => {
                crate::portal::forget_sign_in();
                tracing::info!("a workspace sign-in finished after it was cancelled; not used");
            }
        }
    }

    /// Record the enrolment, if `generation` is still current, and open the
    /// workspace.
    fn record(
        app: &tauri::AppHandle,
        flow: &Flow,
        agent: &Agent,
        generation: u64,
        device: &remote_core::DeviceResource,
        auth_token: AuthToken,
    ) {
        // Held for the portal *before* the enrolment is recorded. Recording it
        // tells the window this computer is signed in, and the window opens
        // the portal at once — before this function got as far as stashing
        // it, the portal opened without the sign-in and went to the AICountly
        // sign-in page instead.
        if !crate::portal::stash_sign_in(auth_token.into_inner()) {
            // The computer is still registered with it; the workspace will ask
            // for a sign-in of its own, and that one says what went wrong.
            tracing::warn!(
                "the portal answered the sign-in with a token the workspace cannot use; not handed over"
            );
        }

        let committed = flow.complete(generation, || {
            crate::commands::record_confirmed_enrolment(
                agent,
                crate::commands::EnrolmentConfirmation {
                    device_uuid: device.uuid.clone(),
                    company_id: device.company_id,
                    company_name: None,
                    device_name: device.device_name.clone(),
                },
            )
        });

        match committed {
            None => {
                crate::portal::forget_sign_in();
                tracing::info!("a browser sign-in finished after it was cancelled; not recorded");
            }
            Some(Err(_)) => {
                crate::portal::forget_sign_in();
                tracing::warn!("the enrolment could not be recorded on this computer");
                emit(app, flow);
            }
            Some(Ok(state)) => {
                tracing::info!(device = %device.uuid, "signed in through the browser");
                tray::refresh(app, &state);
                let _ = app.emit("aicountly-remote://state", state);
                emit(app, flow);
                tray::show_window(app);
            }
        }
    }

    /// Wire the deep-link plugin to [`handle_url`]: links that arrive while
    /// running (including those a second launch forwards), and one this
    /// process was started with.
    pub fn install(app: &tauri::AppHandle) {
        use tauri_plugin_deep_link::DeepLinkExt;

        // A development build is not installed, so nothing has registered the
        // scheme for it; the installer does that for a release.
        #[cfg(all(debug_assertions, any(windows, target_os = "linux")))]
        if let Err(error) = app.deep_link().register_all() {
            tracing::warn!(%error, "the sign-in link scheme could not be registered");
        }

        let handle = app.clone();
        app.deep_link().on_open_url(move |event| {
            for url in event.urls() {
                handle_url(&handle, url.as_str());
            }
        });

        if let Ok(Some(urls)) = app.deep_link().get_current() {
            for url in urls {
                handle_url(app, url.as_str());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> AgentConfig {
        AgentConfig::default()
    }

    fn state_of(url: &str) -> String {
        url.split(['?', '&'])
            .find_map(|pair| pair.strip_prefix("state="))
            .expect("state")
            .to_owned()
    }

    fn opened(flow: &Flow, intent: Intent, now: Instant) -> (String, u64) {
        match flow.begin(&config(), intent, now).expect("https portal") {
            Begin::Open { url, generation } => (url, generation),
            Begin::Unchanged => panic!("expected a new attempt"),
        }
    }

    fn code(state: &str) -> Callback {
        Callback::Code {
            code: "one-time".into(),
            state: state.into(),
        }
    }

    #[test]
    fn a_second_click_within_the_debounce_changes_nothing() {
        let flow = Flow::default();
        let now = Instant::now();
        opened(&flow, Intent::SignIn, now);

        assert_eq!(
            flow.begin(&config(), Intent::SignIn, now + Duration::from_millis(500))
                .unwrap(),
            Begin::Unchanged
        );
        // A different button is a different request.
        assert!(matches!(
            flow.begin(
                &config(),
                Intent::Register,
                now + Duration::from_millis(600)
            )
            .unwrap(),
            Begin::Open { .. }
        ));
    }

    #[test]
    fn the_matching_callback_is_redeemed_once() {
        let flow = Flow::default();
        let now = Instant::now();
        let (url, generation) = opened(&flow, Intent::SignIn, now);
        let state = state_of(&url);

        match flow.accept(code(&state), now) {
            Accept::Redeem {
                generation: got, ..
            } => assert_eq!(got, generation),
            other => panic!("expected a redemption, got {other:?}"),
        }
        assert_eq!(flow.status().phase, Phase::Processing);

        // The same link again — a double-click on the browser's prompt.
        assert_eq!(flow.accept(code(&state), now), Accept::Ignore);
    }

    #[test]
    fn a_foreign_state_is_ignored_and_the_attempt_survives() {
        let flow = Flow::default();
        let now = Instant::now();
        let (url, _) = opened(&flow, Intent::SignIn, now);

        assert_eq!(flow.accept(code("someone-else"), now), Accept::Ignore);
        assert_eq!(flow.status().phase, Phase::Waiting);
        assert!(matches!(
            flow.accept(code(&state_of(&url)), now),
            Accept::Redeem { .. }
        ));
    }

    #[test]
    fn a_callback_with_no_attempt_is_ignored() {
        let flow = Flow::default();
        assert_eq!(
            flow.accept(code("anything"), Instant::now()),
            Accept::Ignore
        );
    }

    #[test]
    fn a_late_callback_expires_the_attempt() {
        let flow = Flow::default();
        let now = Instant::now();
        let (url, _) = opened(&flow, Intent::SignIn, now);

        assert_eq!(
            flow.accept(code(&state_of(&url)), now + ATTEMPT_LIFETIME),
            Accept::Ended
        );
        assert_eq!(flow.status().phase, Phase::Expired);
        assert_eq!(flow.status().intent, Intent::SignIn, "retry remembers");
    }

    #[test]
    fn an_older_attempts_callback_is_ignored_after_starting_again() {
        let flow = Flow::default();
        let now = Instant::now();
        let (first, _) = opened(&flow, Intent::SignIn, now);
        opened(&flow, Intent::SignIn, now + DEBOUNCE);

        assert_eq!(flow.accept(code(&state_of(&first)), now), Accept::Ignore);
    }

    #[test]
    fn cancelling_drops_a_result_still_on_its_way() {
        let flow = Flow::default();
        let now = Instant::now();
        let (url, _) = opened(&flow, Intent::Register, now);
        let Accept::Redeem { generation, .. } = flow.accept(code(&state_of(&url)), now) else {
            panic!("expected a redemption");
        };

        flow.cancel();

        let mut recorded = false;
        assert!(flow
            .complete(generation, || {
                recorded = true;
                Ok(())
            })
            .is_none());
        assert!(!recorded, "a cancelled sign-in records nothing");
        assert_eq!(flow.status().phase, Phase::Cancelled);
        assert!(!flow.fail(generation, Phase::Failed, None));
    }

    #[test]
    fn a_current_result_is_recorded() {
        let flow = Flow::default();
        let now = Instant::now();
        let (url, _) = opened(&flow, Intent::SignIn, now);
        let Accept::Redeem { generation, .. } = flow.accept(code(&state_of(&url)), now) else {
            panic!("expected a redemption");
        };

        assert_eq!(flow.complete(generation, || Ok(7)), Some(Ok(7)));
        assert_eq!(flow.status().phase, Phase::Done);
    }

    #[test]
    fn a_portal_error_needs_this_attempts_state() {
        let flow = Flow::default();
        let now = Instant::now();
        let (url, _) = opened(&flow, Intent::SignIn, now);

        let stateless = Callback::Error {
            error: "access_denied".into(),
            state: None,
        };
        assert_eq!(flow.accept(stateless, now), Accept::Ignore);
        assert_eq!(flow.status().phase, Phase::Waiting);

        let ours = Callback::Error {
            error: "access_denied".into(),
            state: Some(state_of(&url)),
        };
        assert_eq!(flow.accept(ours, now), Accept::Ended);
        assert_eq!(flow.status().phase, Phase::Denied);
    }

    #[test]
    fn reopening_an_expired_attempt_ends_it() {
        let flow = Flow::default();
        let now = Instant::now();
        opened(&flow, Intent::SignIn, now);

        assert!(flow.reopen(now + DEBOUNCE).is_some());
        assert!(flow.reopen(now + ATTEMPT_LIFETIME).is_none());
        assert_eq!(flow.status().phase, Phase::Expired);
    }

    #[test]
    fn a_launch_failure_keeps_the_intent_for_retry() {
        let flow = Flow::default();
        let now = Instant::now();
        let (_, generation) = opened(&flow, Intent::Register, now);

        flow.launch_failed(generation);
        let status = flow.status();
        assert_eq!(status.phase, Phase::LaunchFailed);
        assert_eq!(status.intent, Intent::Register);
        // Retry is immediate, not debounced.
        assert!(matches!(
            flow.begin(&config(), Intent::Register, now).unwrap(),
            Begin::Open { .. }
        ));
    }

    fn pending() -> TwoStepPending {
        TwoStepPending {
            ses_key: SesKey::for_test("ses-key-secret"),
            auth_token: AuthToken::for_test("auth-token-secret"),
            request: remote_core::EnrolmentRequest {
                company_id: None,
                device_name: "PC".into(),
                public_key: "key".into(),
                device_type: "DESKTOP".into(),
                operating_system: "Windows".into(),
                os_version: "11".into(),
                architecture: "x86_64".into(),
                hostname: "PC".into(),
                agent_version: "1.0.0".into(),
                capabilities: remote_device::AgentCapabilities::windows(),
                machine_id: None,
                device_proof: None,
            },
        }
    }

    /// Up to the point the API asked for the two-step code.
    fn at_two_step(flow: &Flow, now: Instant) -> u64 {
        let (url, _) = opened(flow, Intent::SignIn, now);
        let Accept::Redeem { generation, .. } = flow.accept(code(&state_of(&url)), now) else {
            panic!("expected a redemption");
        };
        assert!(flow.need_two_step(generation, pending(), now));
        generation
    }

    #[test]
    fn two_step_holds_the_sign_in_and_takes_one_code_at_a_time() {
        let flow = Flow::default();
        let now = Instant::now();
        let generation = at_two_step(&flow, now);
        assert_eq!(flow.status().phase, Phase::TwoStep);

        // Nothing new starts while the code is awaited.
        assert_eq!(
            flow.begin(&config(), Intent::SignIn, now + DEBOUNCE)
                .unwrap(),
            Begin::Unchanged
        );

        let TakeTwoStep::Verify(turn) = flow.take_two_step(now) else {
            panic!("expected a turn");
        };
        assert_eq!(turn.generation, generation);
        assert_eq!(flow.status().phase, Phase::Verifying);
        assert!(matches!(flow.take_two_step(now), TakeTwoStep::Nothing));

        // A wrong code: asked again, with the server's sentence.
        assert!(flow.two_step_again(*turn, "That code didn't work.".into()));
        let status = flow.status();
        assert_eq!(status.phase, Phase::TwoStep);
        assert_eq!(status.message.as_deref(), Some("That code didn't work."));

        let TakeTwoStep::Verify(_) = flow.take_two_step(now) else {
            panic!("expected a second turn");
        };
        assert_eq!(flow.complete(generation, || Ok(())), Some(Ok(())));
        assert_eq!(flow.status().phase, Phase::Done);
    }

    #[test]
    fn cancelling_during_two_step_drops_the_held_sign_in() {
        let flow = Flow::default();
        let now = Instant::now();
        let generation = at_two_step(&flow, now);
        let TakeTwoStep::Verify(turn) = flow.take_two_step(now) else {
            panic!("expected a turn");
        };

        flow.cancel();

        assert!(!flow.two_step_again(*turn, "again".into()));
        assert!(flow.complete(generation, || Ok(())).is_none());
        assert!(matches!(flow.take_two_step(now), TakeTwoStep::Nothing));
        assert_eq!(flow.status().phase, Phase::Cancelled);
    }

    #[test]
    fn a_late_two_step_code_expires_the_sign_in() {
        let flow = Flow::default();
        let now = Instant::now();
        at_two_step(&flow, now);

        assert!(matches!(
            flow.take_two_step(now + TWO_STEP_LIFETIME),
            TakeTwoStep::Expired
        ));
        assert_eq!(flow.status().phase, Phase::Expired);
    }

    #[test]
    fn an_unanswered_attempt_expires_on_its_own() {
        let flow = Flow::default();
        let now = Instant::now();
        let (url, generation) = opened(&flow, Intent::Register, now);

        assert!(!flow.expire(generation, now + ATTEMPT_LIFETIME - DEBOUNCE));
        assert_eq!(flow.status().phase, Phase::Waiting);

        assert!(flow.expire(generation, now + ATTEMPT_LIFETIME));
        let status = flow.status();
        assert_eq!(status.phase, Phase::Expired);
        assert_eq!(status.intent, Intent::Register);
        assert_eq!(flow.accept(code(&state_of(&url)), now), Accept::Ignore);
    }

    #[test]
    fn an_old_timer_does_not_end_a_newer_attempt() {
        let flow = Flow::default();
        let now = Instant::now();
        let (_, first) = opened(&flow, Intent::SignIn, now);
        opened(&flow, Intent::SignIn, now + DEBOUNCE);

        assert!(!flow.expire(first, now + ATTEMPT_LIFETIME));
        assert_eq!(flow.status().phase, Phase::Waiting);
    }

    #[test]
    fn an_unanswered_two_step_expires_on_its_own() {
        let flow = Flow::default();
        let now = Instant::now();
        let generation = at_two_step(&flow, now);

        assert!(!flow.expire(generation, now + TWO_STEP_LIFETIME - DEBOUNCE));
        assert!(flow.expire(generation, now + TWO_STEP_LIFETIME));
        assert_eq!(flow.status().phase, Phase::Expired);
        assert!(matches!(flow.take_two_step(now), TakeTwoStep::Nothing));
    }

    #[test]
    fn the_status_never_carries_the_attempts_secrets() {
        let flow = Flow::default();
        let (url, _) = opened(&flow, Intent::SignIn, Instant::now());
        let json = serde_json::to_string(&flow.status()).unwrap();

        assert!(!json.contains(&state_of(&url)));
        assert!(!json.contains("http"));
    }
}
