//! The Tauri commands — the only surface the window can reach.
//!
//! Deliberately small, and deliberately not a passthrough. There is no
//! `invoke("run", ...)`, no command that takes a path or a program name, and
//! no command that returns a secret. Every one of these does one named thing.
//!
//! The `capabilities/` directory beside this one is the other half: Tauri's
//! own allowlist, which decides what the web layer may call at all. Both have
//! to permit a command for it to be reachable.

use std::sync::Arc;

use remote_core::AgentConfig;
use remote_device::PermissionSummary;
use remote_security::EnrolmentRecord;
use serde::{Deserialize, Serialize};

use crate::{ipc, platform, Agent};

pub mod access;
pub mod codec;
pub mod computers;

/// What the About panel shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct About {
    /// The product name.
    pub product: String,
    /// This build's version.
    pub version: String,
    /// Which build of that version (`yyyyMMddHHmm`, the commit's time), or
    /// `None` for a local build. The same number is in the installer's name,
    /// so somebody can tell which one they are running.
    pub build: Option<String>,
    /// `Windows`, `macOS`, or `unsupported`.
    pub platform: String,
    /// Whether this build has a real platform implementation — either role.
    pub supported: bool,
    /// Whether it can host a session: share this screen and be controlled.
    pub supports_hosting: bool,
    /// Whether it can be its owner's control companion for a browser share.
    pub supports_companion: bool,
    /// Whether it can send what the computer is playing beside its screen.
    /// Where it cannot, the setting for it is not offered.
    pub supports_sound: bool,
    /// Whether a controller can be let answer the operating system's own
    /// prompts (Windows' administrator box and lock screen). Where it cannot,
    /// neither the tick box in the consent dialog nor the setting is offered.
    pub supports_secure_desktop: bool,
    /// The system-wide Stop control shortcut, as this platform writes it.
    pub stop_shortcut: String,
    /// Where the device key is kept — "Windows DPAPI (machine scope)".
    ///
    /// The store's *name*, never anything in it. A support engineer needs to
    /// know where the key lives; nobody needs the key.
    pub key_storage: String,
    /// Where this process is writing its log, if it has one.
    ///
    /// The *path*, so a support engineer can be asked for the file. There is
    /// no command that returns its contents: a log is read by the person who
    /// owns the machine, not shipped anywhere by the agent.
    pub log_file: Option<String>,
    /// The background service, as this process sees it.
    pub service: ipc::ServiceStatus,
    /// AICountly's privacy policy, which the About panel links to.
    pub privacy_policy_url: String,
}

/// The state the window renders from.
#[tauri::command]
pub fn get_state(agent: tauri::State<'_, Arc<Agent>>) -> remote_core::AgentState {
    agent.state()
}

/// What the machine currently permits.
#[tauri::command]
pub fn get_permissions(agent: tauri::State<'_, Arc<Agent>>) -> PermissionSummary {
    agent.permissions()
}

/// The settings the person can change.
#[tauri::command]
pub fn get_configuration(agent: tauri::State<'_, Arc<Agent>>) -> AgentConfig {
    agent.config()
}

/// Save the settings, after validating them.
#[tauri::command]
pub fn save_configuration(
    agent: tauri::State<'_, Arc<Agent>>,
    config: AgentConfig,
) -> Result<AgentConfig, String> {
    // The video codec's switch is saved by `codec::set_codec_enabled`, which
    // also acts on it. A form saved with an older copy of the setting must
    // not quietly switch it back.
    let config = AgentConfig {
        openh264_enabled: agent.config().openh264_enabled,
        ..config
    };

    agent
        .set_config(config)
        .map_err(|error| error.to_string())?;

    Ok(agent.config())
}

/// Register this machine.
///
/// The key is this machine's own — the one already in the operating system's
/// key store, or a new one on first use. Reusing it is what makes the server
/// recognise a computer that registers again as the same computer rather than
/// a new one ([`Agent::enrolment_public_key`]). What crosses back into the web
/// layer is the **public** half, which is what the enrolment call sends —
/// there is no command that returns a private key, and adding one would be the
/// only way to get it out of this process.
#[tauri::command]
pub fn enrol_device(agent: tauri::State<'_, Arc<Agent>>) -> Result<EnrolmentMaterial, String> {
    let public_key = agent
        .enrolment_public_key()
        .map_err(|error| error.to_string())?;
    let description = agent.describe().map_err(|error| error.to_string())?;

    Ok(EnrolmentMaterial {
        public_key,
        host_name: description.host_name,
        operating_system: description.operating_system,
        os_version: description.os_version,
        architecture: description.architecture,
        agent_version: description.agent_version,
        capabilities: agent.capabilities(),
    })
}

/// What this computer is called on the network, before anybody signs in.
///
/// The device key's fingerprint, created on first run and kept. It is shown
/// on the sign-in screen so somebody can read it out — the way AnyDesk shows
/// an ID — while every control the machine has stays shut until the sign-in
/// finishes. An identifier on its own reaches nothing: a connection needs a
/// credential, and a credential needs a person to sign in for it.
#[tauri::command]
pub fn device_identity(agent: tauri::State<'_, Arc<Agent>>) -> Result<String, String> {
    agent.device_identity().map_err(|error| error.to_string())
}

/// Start a device-code sign-in, and hand back the code to show.
///
/// This call lives on this side of the bridge because the web view is a
/// browser, and a browser making a JSON request to another origin sends a
/// preflight first. The API answers a preflight from an origin nobody
/// configured with no CORS headers — which is right, since the deployed app
/// shares an origin with it — so the web view's own `fetch` was blocked and
/// the window reported a network problem on a machine with a working network.
/// `reqwest` has no origin and asks nobody's permission.
#[tauri::command]
pub async fn start_desktop_sign_in(
    agent: tauri::State<'_, Arc<Agent>>,
    material: EnrolmentMaterial,
) -> Result<remote_core::DesktopSignInStart, String> {
    let client = remote_core::ApiClient::new(agent.config()).map_err(|error| error.to_string())?;

    let request = remote_core::DesktopSignInRequest {
        device_name: material.host_name.clone(),
        public_key: material.public_key,
        device_type: "DESKTOP".to_owned(),
        operating_system: material.operating_system,
        os_version: material.os_version,
        architecture: material.architecture,
        hostname: material.host_name,
        agent_version: material.agent_version,
        capabilities: material.capabilities,
        machine_id: crate::machine::machine_id(),
    };

    client
        .start_desktop_sign_in(&request)
        .await
        .map_err(|error| error.to_string())
}

/// Ask what became of a device-code sign-in.
#[tauri::command]
pub async fn poll_desktop_sign_in(
    agent: tauri::State<'_, Arc<Agent>>,
    device_code: String,
) -> Result<remote_core::DesktopSignInOutcome, String> {
    let client = remote_core::ApiClient::new(agent.config()).map_err(|error| error.to_string())?;

    let mut outcome = client
        .poll_desktop_sign_in(&device_code)
        .await
        .map_err(|error| error.to_string())?;

    // The portal's sign-in hand-off stays here: the window never holds it.
    //
    // Redeemed now, with this machine's device credential, rather than handed
    // to the portal page to redeem over the network — the code on its own used
    // to be enough to obtain the person's estate-wide `auth_token`, from
    // anywhere. What the page gets is the token itself, in a fragment.
    //
    // If this machine has no credential to redeem with (an older server, no
    // network for a moment, a key store that will not open), the code is stashed
    // and the page redeems it as it always did: a sign-in that works is worth
    // more than a hand-off that is perfectly bound, and the server refuses the
    // unauthenticated path on its own schedule.
    if let Some(code) = outcome.portal_handoff.take() {
        match redeem_handoff(
            &agent,
            outcome.device.as_ref().map(|device| device.uuid.as_str()),
            &code,
        )
        .await
        {
            Some(auth_token) => {
                if !crate::portal::stash_sign_in(auth_token) {
                    tracing::warn!("the redeemed hand-off is not a token the portal can be given");
                }
            }
            None => crate::portal::stash_handoff(code),
        }
    }

    Ok(outcome)
}

/// Redeem a portal hand-off with this machine's device credential.
///
/// `None` — never an error the person sees — when there is no device to
/// authenticate as, no credential to be had, or the server refuses: the caller
/// then falls back to letting the page redeem the code.
async fn redeem_handoff(agent: &Agent, device_uuid: Option<&str>, code: &str) -> Option<String> {
    let device_uuid = device_uuid?;

    // The connection loop's credential when it has one with life left, as
    // `revoke_on_server` does; otherwise prove possession once, here.
    let margin = std::time::Duration::from_secs(SIGN_OUT_CREDENTIAL_MARGIN_SECONDS);
    let held = agent.device_client().filter(|client| {
        client
            .credential()
            .is_some_and(|credential| !credential.is_expiring(margin))
    });

    let client = match held {
        Some(client) => client,
        None => {
            let keypair = agent.device_key().ok()?;
            let mut client = remote_core::ApiClient::new(agent.config()).ok()?;
            client.authenticate(device_uuid, &keypair).await.ok()?;
            client
        }
    };

    match client.redeem_portal_handoff(code).await {
        Ok(token) => Some(token),
        Err(error) => {
            tracing::warn!(%error, "portal hand-off not redeemed by this machine; the portal will redeem the code");
            None
        }
    }
}

/// Everything the enrolment call needs, and nothing else.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrolmentMaterial {
    /// The **public** half of the device keypair.
    pub public_key: String,
    /// The machine's name.
    pub host_name: String,
    /// `Windows`.
    pub operating_system: String,
    /// `11 24H2`.
    pub os_version: String,
    /// `x86_64`.
    pub architecture: String,
    /// This build.
    pub agent_version: String,
    /// What the software can do, already constrained by what the machine
    /// permits. The server intersects it with policy on top.
    pub capabilities: remote_device::AgentCapabilities,
}

/// What the window reports back once the server has accepted this machine's
/// enrolment.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrolmentConfirmation {
    /// The uuid the API issued.
    pub device_uuid: String,
    /// Which organisation, if any. `None` is a personal device — the
    /// person's own computer, which needs no organisation.
    #[serde(default)]
    pub company_id: Option<i64>,
    /// Its name, for the "Organisation" row. The API's device resource
    /// carries only the id, so the window supplies the name the sign-in
    /// poll reported alongside it.
    pub company_name: Option<String>,
    /// What the person named this machine.
    pub device_name: String,
}

/// Record that the server accepted this machine's enrolment.
///
/// `enrol_device` already created the keypair, and the window's own call to
/// `POST /devices/enrol` already succeeded — a device row exists on the
/// server whether or not this call is ever made. What this brings into line
/// is the **running agent**: without it, `AgentState.deviceUuid` stays `None`
/// forever, the window keeps showing "Not registered", and the connection
/// loop's `let Some(device_uuid) = state.device_uuid.clone() else { continue }`
/// never lets it attempt to authenticate — even though the key this call
/// fingerprints is already sitting in secure storage.
///
/// The fingerprint shown is computed fresh from the key this machine actually
/// stored, never taken from anything the caller claims, so what a person
/// compares against the console can never drift from what is real.
#[tauri::command]
pub fn confirm_enrolment(
    agent: tauri::State<'_, Arc<Agent>>,
    confirmation: EnrolmentConfirmation,
) -> Result<remote_core::AgentState, String> {
    record_confirmed_enrolment(&agent, confirmation)
}

/// [`confirm_enrolment`]'s work, shared with the browser sign-in
/// (`crate::browser_sign_in`), which enrols from this side of the bridge.
pub(crate) fn record_confirmed_enrolment(
    agent: &Agent,
    confirmation: EnrolmentConfirmation,
) -> Result<remote_core::AgentState, String> {
    let key_fingerprint = agent
        .device_key()
        .map_err(|error| error.to_string())?
        .display_fingerprint();

    let record = EnrolmentRecord {
        device_uuid: confirmation.device_uuid,
        company_id: confirmation.company_id,
        company_name: confirmation.company_name,
        device_name: confirmation.device_name,
        key_fingerprint,
        api_base_url: agent.config().api_base_url,
        enrolled_at: now_iso(),
    };

    let state = agent.record_enrolment(&record);

    // The service holds its own credential and reports presence with it, so
    // that a registered machine is reachable before anybody signs in. It
    // reads the record this call just wrote — telling it to look now is what
    // turns "registered" into "reachable" without waiting for its next
    // interval. Fail-soft: the service not running is a normal state, and the
    // record on disk is what matters.
    if let Err(error) = ipc::authenticate() {
        tracing::debug!(%error, "the background service was not told to authenticate");
    }

    Ok(state)
}

/// Sign this computer out: revoke it on the server, then remove its key.
///
/// The server first, with the machine's own device credential against
/// `POST /devices/me/revoke`, because once the key is gone nothing is left to
/// prove which machine is asking. This used to be the window's job, with a
/// portal credential the window has no way to obtain — so the call was always
/// refused, and every computer signed out this way stayed ACTIVE on its
/// owner's Computers page for good.
///
/// Best effort, and never a reason to stay signed in: if the computer is
/// offline, or the API refuses or does not answer in time, that is logged and
/// the local half goes ahead regardless. What it leaves is a row an
/// administrator can still revoke in the console — no worse than before.
#[tauri::command]
pub async fn unregister_device(
    agent: tauri::State<'_, Arc<Agent>>,
    flow: tauri::State<'_, Arc<crate::browser_sign_in::Flow>>,
) -> Result<remote_core::AgentState, String> {
    // Signed out, the welcome screen starts clean: no finished attempt, and
    // nothing still waiting that could sign this computer straight back in.
    flow.reset();

    if let Some(device_uuid) = agent.state().device_uuid {
        let wait = std::time::Duration::from_secs(SIGN_OUT_SERVER_SECONDS);

        match tokio::time::timeout(wait, revoke_on_server(&agent, &device_uuid)).await {
            Ok(Ok(())) => {
                tracing::info!(device = %device_uuid, "this computer revoked itself on the server");
            }
            Ok(Err(error)) => tracing::warn!(
                device = %device_uuid,
                %error,
                "this computer could not be revoked on the server; signing it out here regardless"
            ),
            Err(_) => tracing::warn!(
                device = %device_uuid,
                "the server did not answer in time; signing this computer out here regardless"
            ),
        }
    }

    agent
        .forget_device_key()
        .map_err(|error| error.to_string())?;

    Ok(agent.apply(remote_core::AgentEvent::EnrolmentRemoved))
}

/// How long signing out waits for the server before going ahead without it.
///
/// Longer than one request's own timeout, so a slow API still gets its
/// answer in, and short enough that somebody who pressed the button is not
/// left watching it for the better part of a minute.
const SIGN_OUT_SERVER_SECONDS: u64 = 20;

/// How much life the connection loop's credential needs left to be used for
/// signing out, rather than proving possession again — the margin the loop
/// itself renews at.
const SIGN_OUT_CREDENTIAL_MARGIN_SECONDS: u64 = 60;

/// The server half of [`unregister_device`]: this machine revoking its own row.
///
/// With the credential the connection loop holds, when it has one with time
/// left. Otherwise with a fresh one, proved with the key that is about to be
/// deleted: the loop may be between credentials, or may never have got one on
/// this run because the network was down until a moment ago.
async fn revoke_on_server(agent: &Agent, device_uuid: &str) -> Result<(), String> {
    let margin = std::time::Duration::from_secs(SIGN_OUT_CREDENTIAL_MARGIN_SECONDS);

    let held = agent.device_client().filter(|client| {
        client
            .credential()
            .is_some_and(|credential| !credential.is_expiring(margin))
    });

    let client = match held {
        Some(client) => client,
        None => {
            let keypair = agent.device_key().map_err(|error| error.to_string())?;
            let mut client =
                remote_core::ApiClient::new(agent.config()).map_err(|error| error.to_string())?;

            client
                .authenticate(device_uuid, &keypair)
                .await
                .map_err(|error| error.to_string())?;

            client
        }
    };

    client
        .revoke_self()
        .await
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Record that unattended access was switched on.
///
/// The *decision* is the API's — its own endpoint, its own permission, its own
/// confirmation, its own audit event. This only brings the window's state into
/// line with what the server said.
#[tauri::command]
pub fn enable_unattended(
    agent: tauri::State<'_, Arc<Agent>>,
    enabled_at: Option<String>,
) -> remote_core::AgentState {
    agent.set_unattended(remote_core::UnattendedState {
        enabled: true,
        enabled_at,
        last_used_at: None,
        waiting: 0,
        people: 0,
        allowed_by_policy: true,
    })
}

/// Switch this machine's own unattended access off, on the server.
///
/// Not a recording, unlike [`enable_unattended`] above: this one *is* the
/// decision, and it is made with the agent's own device credential against
/// `POST /devices/me/unattended/disable` — the route the API provides for
/// exactly this, and the asymmetry it was built with. A machine may always
/// stop being reachable unattended; switching it back on needs a person in
/// the console, with the confirmation that endpoint demands.
///
/// It awaits the server and returns the failure rather than swallowing it,
/// because unattended access is the server's state and not this window's.
/// Recording it locally without telling the server produced a window that
/// said unattended access was off while the machine was still reachable —
/// until the next poll of `GET /devices/me` quietly put the switch back,
/// which is how somebody finds out that the button they pressed did nothing.
#[tauri::command]
pub async fn disable_unattended(
    agent: tauri::State<'_, Arc<Agent>>,
) -> Result<remote_core::AgentState, String> {
    let client = agent
        .device_client()
        .ok_or("This computer is not registered, so there is nothing to switch off.")?;

    let device = client
        .disable_unattended()
        .await
        .map_err(|error| error.to_string())?;

    // The server's answer, not an assumption about it. `allowed_by_policy` is
    // the one field it does not carry: it belongs to the organisation's policy
    // rather than to the device row, and the poll owns it.
    Ok(agent.set_unattended(remote_core::UnattendedState {
        enabled: device.unattended_access_enabled,
        enabled_at: device.unattended_enabled_at,
        last_used_at: device.unattended_last_used_at,
        // Off: nobody can connect, and nobody's request is waiting any more.
        waiting: device.unattended_waiting,
        people: device.unattended_people,
        allowed_by_policy: agent.state().unattended.allowed_by_policy,
    }))
}

/// The person at the machine says yes to control.
///
/// `secure_desktop` is the extra consent box — "also let them answer Windows
/// administrator prompts". It is carried the same way as `clipboard`, and the
/// front end passes `false` whenever the box is absent or unticked, so
/// ordinary control never drags the Secure Desktop in with it.
#[tauri::command]
pub fn grant_control(
    agent: tauri::State<'_, Arc<Agent>>,
    participant_uuid: String,
    clipboard: bool,
    secure_desktop: bool,
) -> remote_core::AgentState {
    agent.grant_control(&participant_uuid, clipboard, secure_desktop)
}

/// The person at the machine says no.
#[tauri::command]
pub fn deny_control(agent: tauri::State<'_, Arc<Agent>>) -> remote_core::AgentState {
    agent.deny_control()
}

/// **Stop control.** Local, immediate, and needing nothing from anybody.
///
/// The API is told afterwards by the web layer. If that call fails, the
/// machine is still not being controlled — which is the whole reason the gate
/// is local.
#[tauri::command]
pub fn stop_control(agent: tauri::State<'_, Arc<Agent>>) -> remote_core::AgentState {
    agent.stop_control()
}

/// Yes: let people in this session control this computer while its owner
/// shares it. Picked up by the connection loop, which joins.
#[tauri::command]
pub fn allow_companion(
    agent: tauri::State<'_, Arc<Agent>>,
    companion_uuid: String,
) -> remote_core::AgentState {
    agent.decide_companion(&companion_uuid, true);

    agent.state()
}

/// No. The connection loop tells the API; the question leaves the screen now.
#[tauri::command]
pub fn decline_companion(
    agent: tauri::State<'_, Arc<Agent>>,
    companion_uuid: String,
) -> remote_core::AgentState {
    agent.decide_companion(&companion_uuid, false);

    agent.companion_dismissed(&companion_uuid)
}

/// The person picked which monitor they are sharing.
#[tauri::command]
pub fn choose_companion_monitor(
    agent: tauri::State<'_, Arc<Agent>>,
    companion_uuid: String,
    monitor_id: u32,
) -> remote_core::AgentState {
    agent.choose_companion_monitor(&companion_uuid, monitor_id);

    agent.state()
}

/// Stop being this session's control companion. Local, and needing nobody.
#[tauri::command]
pub fn leave_companion(agent: tauri::State<'_, Arc<Agent>>) -> remote_core::AgentState {
    // Control stops at once; leaving the link follows in the loop.
    if agent.state().is_being_controlled() {
        agent.stop_control();
    }

    agent.leave_companion();

    agent.state()
}

/// Ask macOS to prompt for a permission, named by the `PermissionSummary`
/// field it reports in: `input_injection` (Accessibility) or `screen_capture`
/// (Screen Recording, which a Mac needs only to host). Returns what the
/// machine permits afterwards — usually unchanged until the person has acted
/// in System Settings, and for Screen Recording until they have also quit and
/// reopened the app.
///
/// The name is not checked against a list here: the platform's provider is
/// the one list of what it can ask for, and refuses every other name as
/// unsupported, so a second list here could only ever drift from it.
#[tauri::command]
pub fn request_permission(
    agent: tauri::State<'_, Arc<Agent>>,
    permission: String,
) -> Result<PermissionSummary, String> {
    agent
        .request_permission(&permission)
        .map_err(|error| error.to_string())?;

    Ok(agent.permissions())
}

/// Quit and start the app again. macOS applies a Screen Recording grant only
/// to a process started after it, and closing the window only hides it, so
/// "quit and reopen" needs a button that really does both.
#[tauri::command]
pub fn relaunch_app(app: tauri::AppHandle) {
    app.restart();
}

/// Put each monitor's name on the monitor itself for a few seconds, so the
/// person choosing which one they share can see which is which.
///
/// Async because creating a window from a synchronous command deadlocks on
/// Windows.
#[tauri::command]
pub async fn identify_monitors(
    app: tauri::AppHandle,
    agent: tauri::State<'_, Arc<Agent>>,
) -> Result<(), String> {
    let layout = agent.monitor_layout().map_err(|error| error.to_string())?;

    for monitor in &layout.monitors {
        show_identify(&app, monitor);
    }

    Ok(())
}

/// How long an Identify label stays up.
const IDENTIFY_SECONDS: u64 = 4;

/// The Identify label's size, in logical units.
const IDENTIFY_SIZE: (f64, f64) = (420.0, 220.0);

fn show_identify(app: &tauri::AppHandle, monitor: &remote_protocol::Monitor) {
    use tauri::Manager;

    let label = format!("identify-{}", monitor.id);

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.close();
    }

    let url = tauri::WebviewUrl::App(
        format!("index.html#identify={}", fragment_encode(&monitor.name)).into(),
    );

    let Ok(window) = tauri::WebviewWindowBuilder::new(app, &label, url)
        .title("AICountly Remote")
        .decorations(false)
        .always_on_top(true)
        .resizable(false)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .inner_size(IDENTIFY_SIZE.0, IDENTIFY_SIZE.1)
        .build()
    else {
        return;
    };

    let (x, y) = identify_position(monitor, IDENTIFY_SIZE);

    // The monitor is described in the platform's injection space: points on
    // macOS, which Tauri calls logical; physical pixels on Windows.
    #[cfg(target_os = "macos")]
    let _ = window.set_position(tauri::LogicalPosition::new(x, y));
    #[cfg(not(target_os = "macos"))]
    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));

    let _ = window.show();

    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(IDENTIFY_SECONDS)).await;
        let _ = window.close();
    });
}

/// Where to put an Identify label: centred on the monitor. On Windows the
/// monitor is in physical pixels and the label's size is logical, so it is
/// scaled by the monitor's scale to centre properly.
#[must_use]
pub fn identify_position(monitor: &remote_protocol::Monitor, size: (f64, f64)) -> (f64, f64) {
    let scale = if cfg!(target_os = "macos") {
        1.0
    } else {
        monitor.scale
    };

    (
        f64::from(monitor.x) + (f64::from(monitor.width) - size.0 * scale).max(0.0) / 2.0,
        f64::from(monitor.y) + (f64::from(monitor.height) - size.1 * scale).max(0.0) / 2.0,
    )
}

/// Percent-encode a monitor name for the Identify window's URL fragment.
#[must_use]
pub fn fragment_encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());

    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }

    encoded
}

/// End the session.
#[tauri::command]
pub fn end_session(agent: tauri::State<'_, Arc<Agent>>) -> remote_core::AgentState {
    if let Some(session) = agent.state().active_session() {
        let _ = ipc::session_ended(&session.session_uuid);
    }

    agent.end_session()
}

/// Open a URL in the person's own browser.
///
/// **An allowlist, not a passthrough.** The sign-in flow and the "manage this
/// device" link both need to open a browser, and a command that opened
/// anything would be a way to launch a local file or a `file://` path from the
/// web layer.
#[tauri::command]
pub fn open_url(agent: tauri::State<'_, Arc<Agent>>, url: String) -> Result<(), String> {
    let config = agent.config();

    if !is_permitted_url(&url, &config) {
        return Err("That address is not one AICountly Remote opens.".into());
    }

    open::that(&url).map_err(|error| error.to_string())
}

/// The public support page's AICountly Remote section: help for somebody who
/// is not signed in, and cannot be. Fixed, not taken from the window.
pub const PUBLIC_SUPPORT_URL: &str = "https://aicountly.com/support/#remote";

/// Where a person edits their own AICountly profile: the Manage app.
pub const MANAGE_PROFILE_URL: &str = "https://manage.aicountly.com/#/profile";

/// The same page on the sandbox, for an app pointed at the sandbox.
pub const MANAGE_PROFILE_URL_SANDBOX: &str = "https://manage.gh.aicountly.com/#/profile";

/// Which Manage this app's deployment goes with. Fixed addresses, chosen by
/// the configured API host: nothing from the window reaches the browser.
pub fn manage_profile_url(api_base_url: &str) -> &'static str {
    let host = tauri::Url::parse(api_base_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
        .unwrap_or_default();

    if host.starts_with("sandbox.") || host.contains(".gh.") {
        MANAGE_PROFILE_URL_SANDBOX
    } else {
        MANAGE_PROFILE_URL
    }
}

/// Open the person's profile in Manage, in their own browser. Manage signs
/// them in through its own portal round trip; no credential is in the address.
#[tauri::command]
pub fn open_manage_profile(agent: tauri::State<'_, Arc<Agent>>) -> Result<(), String> {
    open::that_detached(manage_profile_url(&agent.config().api_base_url)).map_err(|error| {
        tracing::warn!(kind = ?error.kind(), "the profile page could not be opened");
        "Your profile could not be opened in the browser.".to_owned()
    })
}

/// The support mailbox, for when no browser opens.
pub const SUPPORT_EMAIL: &str = "support@aicountly.com";

/// An email to [`SUPPORT_EMAIL`], subject "AICountly Remote support".
pub const SUPPORT_MAILTO: &str =
    "mailto:support@aicountly.com?subject=AICountly%20Remote%20support";

/// Open the public support page in the default browser.
///
/// Needs no sign-in and starts nothing: no sign-in attempt, no session, no
/// request to the API. An error tells the window to show the email fallback.
#[tauri::command]
pub fn open_public_support() -> Result<(), String> {
    open::that_detached(PUBLIC_SUPPORT_URL).map_err(|error| {
        tracing::warn!(kind = ?error.kind(), "the support page could not be opened");
        "The support page could not be opened.".to_owned()
    })
}

/// Start an email to support in the default mail application.
#[tauri::command]
pub fn email_support() -> Result<(), String> {
    open::that_detached(SUPPORT_MAILTO).map_err(|error| {
        tracing::warn!(kind = ?error.kind(), "no mail application opened for support");
        "No email application opened. Copy the address instead.".to_owned()
    })
}

/// Show the folder this application writes its log in, in the file manager.
///
/// For the moment somebody is asked "can you send me the log": the About
/// panel named the path and left the person to find it by hand. Nothing is
/// read, copied or sent here — the person attaches the file themselves, which
/// keeps a log something its owner hands over rather than something the
/// application ships. The folder is this process's own, never one the web
/// layer names.
#[tauri::command]
pub fn show_log_folder() -> Result<(), String> {
    let folder = remote_core::log_path("agent")
        .as_deref()
        .and_then(log_folder)
        .ok_or("This copy of AICountly Remote is not writing a log.")?;

    open::that(folder).map_err(|error| error.to_string())
}

/// The folder a log file is in.
fn log_folder(log_file: &std::path::Path) -> Option<std::path::PathBuf> {
    log_file
        .parent()
        .filter(|folder| !folder.as_os_str().is_empty())
        .map(std::path::Path::to_path_buf)
}

/// Whether a URL is one the agent will open.
///
/// `https` only, and only under an origin this deployment was configured with.
/// Pulled out so the rule is tested rather than trusted.
#[must_use]
pub fn is_permitted_url(url: &str, config: &AgentConfig) -> bool {
    if !url.starts_with("https://") {
        return false;
    }

    // `api_base_url` is the API under `/api`; the device-code sign-in page
    // (docs/desktop/DEVICE_ENROLMENT.md) that the agent opens to be confirmed
    // is the *application* on the same host, one level up. Deriving it rather
    // than adding a fourth config field keeps there being exactly one place —
    // `api_base_url` — that says which deployment this agent talks to.
    let app_origin = config
        .api_base_url
        .trim_end_matches('/')
        .strip_suffix("/api")
        .map(str::to_owned);

    // Compared as origins with an explicit boundary, so
    // `https://my.aicountly.com.attacker.example` does not match
    // `https://my.aicountly.com`.
    //
    // The download page and this product's directory on the downloads host
    // are fixed, not configured: they are where an update is offered, and
    // the update banner opens them for anyone who would rather install by
    // hand.
    let download_page = remote_core::update::DOWNLOAD_PAGE_URL
        .split('#')
        .next()
        .map(str::to_owned);

    let permitted = [
        Some(config.portal_url.clone()),
        Some(config.api_base_url.clone()),
        app_origin,
        download_page,
        Some(remote_core::update::DOWNLOADS_BASE_URL.to_owned()),
        Some(crate::PRIVACY_POLICY_URL.to_owned()),
    ];

    permitted.iter().flatten().any(|origin| {
        let origin = origin.trim_end_matches('/');

        url == origin
            || url.starts_with(&format!("{origin}/"))
            || url.starts_with(&format!("{origin}?"))
            || url.starts_with(&format!("{origin}#"))
    })
}

/// Show the web portal in the window's content area, at `path` if given.
///
/// The portal is this deployment's web application (`portal::portal_origin`);
/// the window chooses only the page and where it is drawn.
///
/// `async`, like every command here that creates or drives a webview: a
/// synchronous command runs on the main thread, and creating a webview there
/// deadlocks on Windows (see `portal::show`).
#[tauri::command]
pub async fn portal_show(
    app: tauri::AppHandle,
    agent: tauri::State<'_, Arc<Agent>>,
    path: Option<String>,
    bounds: crate::portal::PortalBounds,
) -> Result<(), String> {
    let origin = crate::portal::portal_origin(&agent.config().api_base_url)
        .ok_or("AICountly Remote's address is not set up for this computer.")?;

    crate::portal::show(&app, &origin, path.as_deref(), bounds)
}

/// Find out, off screen, whether the workspace is signed in — so the window
/// does not say "signed in" and then stop for a sign-in when Connect or
/// Contacts is opened (`portal::check`).
#[tauri::command]
pub async fn portal_check(
    app: tauri::AppHandle,
    agent: tauri::State<'_, Arc<Agent>>,
) -> Result<(), String> {
    let origin = crate::portal::portal_origin(&agent.config().api_base_url)
        .ok_or("AICountly Remote's address is not set up for this computer.")?;

    crate::portal::check(&app, &origin)
}

/// The window's layout changed: move the portal with it.
#[tauri::command]
pub async fn portal_set_bounds(
    app: tauri::AppHandle,
    bounds: crate::portal::PortalBounds,
) -> Result<(), String> {
    crate::portal::set_bounds(&app, bounds)
}

/// Take the portal off the screen, keeping its page and sign-in.
#[tauri::command]
pub async fn portal_hide(app: tauri::AppHandle) -> Result<(), String> {
    crate::portal::hide(&app)
}

/// Back, reload, or open the current portal page in the browser.
#[tauri::command]
pub async fn portal_action(app: tauri::AppHandle, action: String) -> Result<(), String> {
    crate::portal::act(&app, &action)
}

/// Sign out of the app only: the workspace forgets its sign-in and the window
/// shows its welcome screen. Not the person's browser, not the AICountly
/// portal elsewhere (no `/logout`), and not this computer — its registration,
/// unattended access and the background service stay as they are. A session
/// in progress is not touched either.
#[tauri::command]
pub async fn portal_sign_out(
    app: tauri::AppHandle,
    agent: tauri::State<'_, Arc<Agent>>,
) -> Result<(), String> {
    let origin = crate::portal::portal_origin(&agent.config().api_base_url)
        .ok_or("AICountly Remote's address is not set up for this computer.")?;

    crate::portal::sign_out(&app, &origin)?;
    crate::browser_sign_in::workspace_signed_out(&app);
    tracing::info!("signed out of the app; this computer stays registered");

    Ok(())
}

/// Whether a newer version is published for this computer.
///
/// Never an error: a check that cannot reach the downloads host, or reads a
/// manifest it does not understand, is "no update" and the application goes
/// on exactly as before. Only logged, for a support engineer.
#[tauri::command]
pub async fn check_for_update() -> Option<remote_core::UpdateInfo> {
    let (platform, arch) = remote_core::update::current_platform()?;

    let checker = match remote_core::UpdateChecker::new() {
        Ok(checker) => checker,
        Err(error) => {
            tracing::info!(%error, "the update check could not start; carrying on");
            return None;
        }
    };

    match checker
        .check(crate::VERSION, remote_core::AGENT_BUILD, platform, arch)
        .await
    {
        Ok(update) => {
            if let Some(update) = &update {
                tracing::info!(
                    latest = %update.latest_version,
                    build = update.latest_build.as_deref().unwrap_or("-"),
                    "a newer build is published"
                );
            }
            update
        }
        Err(error) => {
            tracing::info!(%error, "the update check failed; carrying on");
            None
        }
    }
}

/// What the window says once an installer has been opened.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStarted {
    /// The version being installed.
    pub version: String,
    /// `windows` or `macos`: what the person is about to see differs.
    pub platform: String,
    /// How long until this application closes, so the installer can replace it.
    pub closes_in_seconds: u64,
}

/// How long the window stays up after the installer opens: long enough to
/// read what happens next, short enough to be out of the installer's way.
const UPDATE_CLOSE_DELAY_SECONDS: u64 = 4;

/// How an install the person asked for is getting on, for the window's
/// progress line.
pub const UPDATE_PROGRESS_EVENT: &str = "aicountly-remote://update-progress";

/// One step of [`install_update`], as the window is told about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    /// `downloading`, then `starting` once the verified installer is about
    /// to be opened.
    pub phase: &'static str,
    /// Bytes fetched so far.
    pub received: u64,
    /// Bytes the manifest says there are.
    pub total: u64,
}

/// Download this computer's installer, verify it, open it, and close.
///
/// Nothing about what to fetch comes from the window: the manifest is read
/// again here, and only the installer it names for this platform and
/// architecture is fetched — from the downloads host, checked against the
/// manifest's size and SHA-256 (`remote_core::update`). The operating system
/// then does what it does with the file: on Windows the installer runs (and
/// asks for elevation itself); on macOS the disk image opens in Finder.
///
/// An unsigned build goes the same way (owner's decision, 12 Dec 2026; see
/// `remote_core::update`): same host, same checks, same folder, opened the
/// same way. Nothing is done to make the operating system or an antivirus
/// look at it any less — no exclusion, no renaming, no flag cleared — and
/// the window has already said the build is not code-signed.
///
/// Refused while a session is running: closing this application ends it, and
/// somebody is on the other end.
#[tauri::command]
pub async fn install_update(
    app: tauri::AppHandle,
    agent: tauri::State<'_, Arc<Agent>>,
) -> Result<UpdateStarted, String> {
    use tauri::Emitter;

    if agent.state().active_session().is_some() {
        return Err(
            "Finish the current session first — installing the update closes AICountly Remote."
                .into(),
        );
    }

    let (platform, arch) = remote_core::update::current_platform()
        .ok_or("Updates are not published for this computer.")?;

    let checker = remote_core::UpdateChecker::new().map_err(|error| error.to_string())?;

    let update = checker
        .check(crate::VERSION, remote_core::AGENT_BUILD, platform, arch)
        .await
        .map_err(|error| error.to_string())?
        .ok_or("This is already the latest version of AICountly Remote.")?;

    let installer = update
        .installer
        .ok_or("There is no installer for this computer to download automatically. Use the download page instead.")?;

    tracing::info!(
        version = %update.latest_version,
        file = %installer.file,
        signed = installer.signed,
        "downloading the update installer"
    );

    // One event per whole percent, not one per chunk.
    let mut last_percent = None;
    let progress_app = app.clone();
    let on_progress = move |progress: remote_core::update::DownloadProgress| {
        let percent = progress
            .received
            .saturating_mul(100)
            .checked_div(progress.total)
            .unwrap_or(0);

        if last_percent != Some(percent) {
            last_percent = Some(percent);
            let _ = progress_app.emit(
                UPDATE_PROGRESS_EVENT,
                UpdateProgress {
                    phase: "downloading",
                    received: progress.received,
                    total: progress.total,
                },
            );
        }
    };

    // The same folder whether or not the build is signed. A zipped installer
    // is unpacked there, to the one file its name promises.
    let path = checker
        .fetch(
            &installer,
            &std::env::temp_dir().join("AicountlyRemoteUpdate"),
            on_progress,
        )
        .await
        .map_err(|error| error.to_string())?;

    let _ = app.emit(
        UPDATE_PROGRESS_EVENT,
        UpdateProgress {
            phase: "starting",
            received: installer.size,
            total: installer.size,
        },
    );

    open::that(&path).map_err(|error| format!("The installer could not be opened: {error}"))?;

    tracing::info!(version = %update.latest_version, "opened the update installer; closing");

    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(UPDATE_CLOSE_DELAY_SECONDS)).await;
        app.exit(0);
    });

    Ok(UpdateStarted {
        version: update.latest_version,
        platform: platform.to_owned(),
        closes_in_seconds: UPDATE_CLOSE_DELAY_SECONDS,
    })
}

/// What the About panel shows.
#[tauri::command]
pub fn about(agent: tauri::State<'_, Arc<Agent>>) -> About {
    let _ = agent;

    About {
        product: crate::PRODUCT_NAME.to_owned(),
        version: crate::VERSION.to_owned(),
        build: remote_core::AGENT_BUILD.map(str::to_owned),
        platform: platform::platform_name().to_owned(),
        supported: platform::is_supported(),
        supports_hosting: platform::supports_hosting(),
        supports_companion: platform::supports_companion(),
        supports_sound: platform::sound::supported(),
        supports_secure_desktop: platform::supports_secure_desktop(),
        stop_shortcut: crate::stop_shortcut_label().to_owned(),
        key_storage: platform::secure_storage().describe().to_owned(),
        log_file: remote_core::log_path("agent").map(|path| path.display().to_string()),
        service: ipc::service_status(),
        privacy_policy_url: crate::PRIVACY_POLICY_URL.to_owned(),
    }
}

fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> AgentConfig {
        AgentConfig::default()
    }

    #[test]
    fn manage_profile_follows_the_deployment() {
        assert_eq!(
            manage_profile_url("https://remote.aicountly.com/api"),
            MANAGE_PROFILE_URL
        );
        assert_eq!(
            manage_profile_url("https://sandbox.remote.aicountly.com/api"),
            MANAGE_PROFILE_URL_SANDBOX
        );
        assert_eq!(
            manage_profile_url("https://remote.gh.aicountly.com/api"),
            MANAGE_PROFILE_URL_SANDBOX
        );
        // Nothing parseable: the production page, never an address built from input.
        assert_eq!(manage_profile_url("not a url"), MANAGE_PROFILE_URL);
    }

    /// A command that opened anything would be a way to launch a local file
    /// from the web layer.
    #[test]
    fn only_https_urls_under_a_configured_origin_are_opened() {
        assert!(is_permitted_url("https://my.aicountly.com", &config()));
        assert!(is_permitted_url(
            "https://my.aicountly.com/login",
            &config()
        ));
        assert!(is_permitted_url(
            "https://remote.aicountly.com/api/v1/remote/devices",
            &config()
        ));
    }

    /// The folder shown is the one the log file is in, and a bare file name
    /// — which has no folder to show — opens nothing.
    #[test]
    fn the_log_folder_is_the_one_the_log_file_is_in() {
        assert_eq!(
            log_folder(std::path::Path::new("/var/log/aicountly/agent.log")),
            Some(std::path::PathBuf::from("/var/log/aicountly"))
        );
        assert_eq!(log_folder(std::path::Path::new("agent.log")), None);
    }

    /// The About panel's link, and nothing that merely starts like it.
    #[test]
    fn the_privacy_policy_is_opened_and_its_lookalikes_are_not() {
        assert!(is_permitted_url(crate::PRIVACY_POLICY_URL, &config()));
        assert!(!is_permitted_url(
            "https://aicountly.com/privacy-policy.attacker.example",
            &config()
        ));
        assert!(!is_permitted_url("https://aicountly.com/", &config()));
    }

    /// The page a device-code sign-in opens to be confirmed
    /// (docs/desktop/DEVICE_ENROLMENT.md) is the application itself, one
    /// level up from `api_base_url`'s `/api` — not under it.
    #[test]
    fn the_device_signin_page_on_the_same_host_is_opened() {
        assert!(is_permitted_url(
            "https://remote.aicountly.com/desktop-signin?code=ABCD-1234",
            &config()
        ));
    }

    #[test]
    fn a_local_file_or_a_program_is_never_opened() {
        for candidate in [
            "file:///C:/Windows/System32/cmd.exe",
            r"C:\Windows\System32\cmd.exe",
            "cmd.exe",
            "javascript:alert(1)",
            "ms-settings:",
            "http://my.aicountly.com",
            "",
        ] {
            assert!(
                !is_permitted_url(candidate, &config()),
                "{candidate:?} must not be opened"
            );
        }
    }

    /// On Windows a synchronous command runs on the main thread, and creating
    /// or driving a webview from there waits on that same thread forever —
    /// which is how 1.0.2's portal hung the whole application on its first
    /// use. Every command that creates or drives a webview must be `async`.
    /// Read from this file's own source because the deadlock cannot be
    /// reproduced off Windows, so no runtime test here would catch it.
    #[test]
    fn every_command_that_touches_a_webview_is_async() {
        let source = include_str!("mod.rs");

        for command in [
            "portal_show",
            "portal_check",
            "portal_set_bounds",
            "portal_hide",
            "portal_action",
            "portal_sign_out",
            "identify_monitors",
            "install_update",
        ] {
            assert!(
                source.contains(&format!("pub async fn {command}(")),
                "`{command}` must be an async command — a synchronous one deadlocks on Windows"
            );
            assert!(
                !source.contains(&format!("pub fn {command}(")),
                "`{command}` must not be a synchronous command"
            );
        }
    }

    /// The update banner's two links: the download page, and an installer on
    /// the downloads host — and nothing else on either host.
    #[test]
    fn the_download_page_and_published_installers_are_opened() {
        for candidate in [
            "https://aicountly.com/remote",
            "https://aicountly.com/remote#download",
            "https://downloads.aicountly.com/remote/1.1.0/Aicountly-Remote-1.1.0-x64-Setup.exe",
        ] {
            assert!(
                is_permitted_url(candidate, &config()),
                "{candidate:?} should be opened"
            );
        }

        for candidate in [
            "https://aicountly.com/",
            "https://aicountly.com/remoteevil",
            "https://downloads.aicountly.com/connect/x.exe",
            "https://downloads.aicountly.com.attacker.example/remote/x.exe",
            "http://downloads.aicountly.com/remote/x.exe",
        ] {
            assert!(
                !is_permitted_url(candidate, &config()),
                "{candidate:?} must not be opened"
            );
        }
    }

    /// `startsWith` on a bare origin is how
    /// `https://my.aicountly.com.attacker.example` gets let in.
    #[test]
    fn a_lookalike_origin_does_not_match() {
        for candidate in [
            "https://my.aicountly.com.attacker.example/login",
            "https://my.aicountly.com-attacker.example",
            "https://remote.aicountly.com.evil.test/api",
        ] {
            assert!(
                !is_permitted_url(candidate, &config()),
                "{candidate:?} must not be opened"
            );
        }
    }

    /// There is no command that returns a private key, and the enrolment
    /// material is the reason there does not need to be one.
    #[test]
    fn the_enrolment_material_carries_only_the_public_half() {
        let material = EnrolmentMaterial {
            public_key: "cHVibGlj".into(),
            host_name: "WS-01".into(),
            operating_system: "Windows".into(),
            os_version: "11 24H2".into(),
            architecture: "x86_64".into(),
            agent_version: "1.0.0".into(),
            capabilities: remote_device::AgentCapabilities::windows(),
        };

        let json = serde_json::to_string(&material).unwrap().to_lowercase();

        assert!(json.contains("publickey"));
        assert!(!json.contains("privatekey"));
        assert!(!json.contains("secret"));
        assert!(!json.contains("token"));
    }

    fn monitor(x: i32, y: i32, width: u32, height: u32, scale: f64) -> remote_protocol::Monitor {
        remote_protocol::Monitor {
            id: 1,
            name: "Display 1".into(),
            primary: true,
            x,
            y,
            width,
            height,
            scale,
            refresh_hz: None,
            orientation: remote_protocol::Orientation::Landscape,
        }
    }

    /// The label lands in the middle of the monitor it names, wherever that
    /// monitor sits in the layout.
    #[test]
    fn an_identify_label_is_centred_on_its_monitor() {
        let (x, y) = identify_position(&monitor(-1920, 0, 1920, 1080, 1.0), (420.0, 220.0));

        assert_eq!((x, y), (-1920.0 + 750.0, 430.0));

        // Smaller than the label: pinned to the corner rather than off-screen.
        let (x, y) = identify_position(&monitor(100, 50, 200, 100, 1.0), (420.0, 220.0));
        assert_eq!((x, y), (100.0, 50.0));
    }

    #[test]
    fn a_monitor_name_is_escaped_for_the_identify_url() {
        assert_eq!(fragment_encode("Display 2"), "Display%202");
        assert_eq!(fragment_encode("a#b&c"), "a%23b%26c");
        assert_eq!(
            fragment_encode("Built-in_display.1~"),
            "Built-in_display.1~"
        );
    }

    /// The store's name, never anything in it.
    #[test]
    fn the_about_panel_names_the_key_store_and_nothing_in_it() {
        let name = platform::secure_storage().describe();

        assert!(!name.is_empty());
        assert!(!name.to_lowercase().contains("key ="));
    }
}
