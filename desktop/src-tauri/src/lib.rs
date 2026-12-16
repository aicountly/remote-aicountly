//! `AicountlyRemote.exe` — the user-session half of the Windows agent.
//!
//! Everything a person sees and everything that touches the desktop they are
//! looking at: the window, the tray, the screen capture, the input injection,
//! the clipboard, and the WebRTC session. The machine's own lifecycle — device
//! identity, presence, restart — belongs to the service, which runs in
//! Session 0 and has no desktop. See `agents/windows-service`.
//!
//! # The property the whole application is built around
//!
//! > **A running session is always visible, and can always be stopped from
//! > here.**
//!
//! There is no state in which the agent is sharing a screen or accepting input
//! without the window and the tray saying so, because both render from one
//! [`AgentState`] and `is_session_active()` is derived from its status rather
//! than stored beside it. And `stop_control` needs no permission and no
//! network round trip to take effect — [`ControlGate::revoke`] is local, and
//! the next input event is dropped whatever the server thinks.

#![deny(missing_docs)]

pub mod agent;
pub mod browser_sign_in;
pub mod commands;
pub mod companion;
pub mod ipc;
pub mod machine;
pub mod platform;
pub mod portal;
pub mod runtime;
pub mod secure_desktop;
pub mod session;
pub mod tray;

pub use agent::{Agent, AgentError};

use remote_core::AGENT_VERSION;

/// The product name, as a person sees it.
pub const PRODUCT_NAME: &str = "AICountly Remote";

/// AICountly's privacy policy — the page the web app's consent banner links
/// to — linked from the About panel, because an application that can be
/// handed control of a computer should say where its privacy terms are.
pub const PRIVACY_POLICY_URL: &str = "https://aicountly.com/privacy-policy";

/// This build's version. One authoritative value — see `desktop/Cargo.toml`.
pub const VERSION: &str = AGENT_VERSION;

/// The argument the installer's sign-in `Run` entry starts the agent with
/// (`installers/windows/hooks.nsh`).
pub const BACKGROUND_ARGUMENT: &str = "--background";

/// Stop control from anywhere: a system-wide shortcut, registered by the Rust
/// side alone, that revokes control locally exactly as the Stop button does.
pub const STOP_CONTROL_SHORTCUT: &str = "CommandOrControl+Alt+Shift+S";

/// [`STOP_CONTROL_SHORTCUT`], the way this platform writes it.
#[must_use]
pub fn stop_shortcut_label() -> &'static str {
    if cfg!(target_os = "macos") {
        "⌘⌥⇧S"
    } else {
        "Ctrl+Alt+Shift+S"
    }
}

/// Whether a state change should bring the window forward: somebody asking
/// to control this computer, a companion link waiting for an answer, or a
/// monitor to pick — each once, when it first appears. `last` is the previous
/// answer's key.
///
/// A request for control is the question this application exists to ask, and
/// its dialog lives only in the window. It used to be left out here, so with
/// the window closed to the tray — which is where it is on a computer
/// somebody is being helped on — the request waited for ever and the helper
/// was never answered.
#[must_use]
pub fn needs_attention(state: &remote_core::AgentState, last: &mut Option<String>) -> bool {
    use remote_core::{CompanionPhase, ControlStateView};

    let control = state
        .active_session()
        .filter(|session| session.control.state == ControlStateView::Requested)
        .map(|session| {
            format!(
                "control:{}:{}",
                session.session_uuid,
                session.control.requester_uuid.as_deref().unwrap_or("")
            )
        });

    let companion = state
        .active_companion()
        .filter(|companion| {
            matches!(
                companion.phase,
                CompanionPhase::AwaitingConfirmation | CompanionPhase::ChoosingMonitor
            ) && !(companion.phase == CompanionPhase::ChoosingMonitor
                && companion.monitors.is_empty())
        })
        .map(|companion| format!("{}:{:?}", companion.companion_uuid, companion.phase));

    // Remote 2.0: somebody asking for this computer by its Remote ID. Their
    // request lapses in a minute, so it must not wait behind a closed window.
    let request = state
        .incoming_requests
        .first()
        .map(|request| format!("request:{}", request.session_uuid));

    let key = control.or(companion).or(request);

    let raise = key.is_some() && key != *last;
    *last = key;

    raise
}

/// Whether the agent was started in the background — by the sign-in `Run`
/// entry — rather than by a person opening it.
///
/// A background start goes to the tray without putting a window in front of
/// whoever just signed in; every other start shows the window. Only the exact
/// argument counts, and the program name (the first item) never does.
#[must_use]
pub fn is_background_launch<I>(arguments: I) -> bool
where
    I: IntoIterator,
    I::Item: AsRef<std::ffi::OsStr>,
{
    arguments
        .into_iter()
        .skip(1)
        .any(|argument| argument.as_ref() == std::ffi::OsStr::new(BACKGROUND_ARGUMENT))
}

/// Whether closing the window hides it (true) or lets the application exit.
///
/// The setting decides — except that a running session always keeps the
/// application, and with it the tray icon and the way to stop control, alive.
#[must_use]
pub fn keep_running_after_close(run_in_background: bool, session_active: bool) -> bool {
    run_in_background || session_active
}

/// Register [`STOP_CONTROL_SHORTCUT`]: stop control from anywhere.
///
/// Only where there is something to stop. A shortcut that cannot be
/// registered — another application holds it — is logged and costs the
/// shortcut, never the application; the window and the tray still stop
/// control.
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn register_stop_control_shortcut(app: &tauri::AppHandle) {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

    let registered =
        app.global_shortcut()
            .on_shortcut(STOP_CONTROL_SHORTCUT, |app, _shortcut, event| {
                use tauri::Manager;

                if event.state() != ShortcutState::Pressed {
                    return;
                }

                let agent = app.state::<std::sync::Arc<Agent>>();

                if agent.state().is_being_controlled() {
                    let state = agent.stop_control();
                    tray::refresh(app, &state);
                    let _ = tauri::Emitter::emit(app, "aicountly-remote://state", state);
                }
            });

    if let Err(error) = registered {
        tracing::warn!(%error, "the Stop control shortcut could not be registered");
    }
}

/// Build and run the Tauri application.
///
/// Kept out of `main.rs` so `main.rs` is four lines and everything testable is
/// in the library.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // To a file, and to standard error. A release build has
    // `windows_subsystem = "windows"` and therefore no console at all, so a
    // subscriber that only wrote to standard output was a subscriber whose
    // every line Windows discarded — see `remote_core::logging`.
    remote_core::logging::init("agent");

    // Before anything opens a TLS connection: with two rustls providers in
    // this binary there is no default, and asking for one panics — which a
    // release build turns into the window vanishing (`remote_core::tls`).
    remote_core::tls::install_default_crypto_provider();

    let agent = std::sync::Arc::new(agent::Agent::load());

    // Cisco's OpenH264, which the screen is encoded with: downloaded onto this
    // computer, not shipped (`commands::codec`, docs/legal/OPENH264.md).
    let codec = commands::codec::manager(&agent.config());

    let builder = tauri::Builder::default()
        // One instance — and registered first, before any plugin that claims
        // something only one process can hold. A second copy must find the
        // running one, hand it its arguments and exit before it touches
        // anything else. Registered after the global shortcut, a second copy
        // died on "HotKey already registered" (the running copy holds it)
        // before it could ask the running copy to show its window: close the
        // window, double-click the icon, and nothing happened until the
        // process was ended in Task Manager (found on 2026-12-07 with the
        // signed beta, b202612061640).
        //
        // Why one: a second copy of the agent would mean two tray icons, two
        // presence connections claiming the same device, and two processes
        // each believing it owns the session.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // A second sign-in start (`--background`) must not pull the window
            // up over what the person is doing; a person opening the agent
            // again must.
            if !is_background_launch(argv) {
                tray::show_window(app);
            }
        }))
        // The browser sign-in's way back (`browser_sign_in`). After
        // single-instance, whose `deep-link` feature hands the running copy
        // the link a second launch was started with.
        .plugin(tauri_plugin_deep_link::init());

    // Stop control from anywhere: the plugin here, the shortcut itself in
    // `setup` (`register_stop_control_shortcut`). Given to the plugin's
    // builder, a shortcut that cannot be registered — another application
    // holds it — fails the plugin's initialisation, and with it the whole
    // application; registered in `setup`, it costs only the shortcut.
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());

    builder
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(agent)
        .manage(codec)
        .manage(std::sync::Arc::new(browser_sign_in::Flow::default()))
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::get_permissions,
            commands::get_configuration,
            commands::save_configuration,
            commands::enrol_device,
            commands::device_identity,
            commands::start_desktop_sign_in,
            commands::poll_desktop_sign_in,
            commands::confirm_enrolment,
            browser_sign_in::browser_sign_in_start,
            browser_sign_in::browser_sign_in_reopen,
            browser_sign_in::browser_sign_in_cancel,
            browser_sign_in::browser_sign_in_reset,
            browser_sign_in::browser_sign_in_status,
            browser_sign_in::browser_sign_in_two_step,
            commands::open_public_support,
            commands::open_manage_profile,
            commands::email_support,
            commands::unregister_device,
            commands::enable_unattended,
            commands::disable_unattended,
            commands::grant_control,
            commands::deny_control,
            commands::stop_control,
            commands::end_session,
            commands::allow_companion,
            commands::decline_companion,
            commands::choose_companion_monitor,
            commands::leave_companion,
            commands::request_permission,
            commands::relaunch_app,
            commands::identify_monitors,
            commands::open_url,
            commands::check_for_update,
            commands::install_update,
            commands::portal_show,
            commands::portal_check,
            commands::portal_set_bounds,
            commands::portal_hide,
            commands::portal_action,
            commands::portal_sign_out,
            commands::about,
            commands::show_log_folder,
            commands::access::refresh_from_server,
            commands::access::reveal_temporary_password,
            commands::access::regenerate_temporary_password,
            commands::access::update_access,
            commands::access::stop_all_incoming,
            commands::access::answer_request,
            commands::access::rename_this_computer,
            commands::computers::list_computers,
            commands::computers::owner_account,
            commands::computers::list_favourites,
            commands::computers::computer_history,
            commands::computers::session_record,
            commands::computers::start_help_session,
            commands::computers::help_participants,
            commands::computers::answer_help_participant,
            commands::computers::end_help_session,
            commands::codec::codec_status,
            commands::codec::install_codec,
            commands::codec::remove_codec,
            commands::codec::set_codec_enabled,
        ])
        .setup(|app| {
            use tauri::Manager;

            tray::install(app.handle())?;

            #[cfg(any(target_os = "windows", target_os = "macos"))]
            register_stop_control_shortcut(app.handle());

            browser_sign_in::install(app.handle());

            // The main window is created hidden (tauri.conf.json). The sign-in
            // `Run` entry passes `--background`, and that start belongs in the
            // tray; any other start is a person opening the agent.
            if !is_background_launch(std::env::args_os()) {
                tray::show_window(app.handle());
            }

            // The connection loop: authenticate, stay reachable, and notice
            // what changed on the server. Its handle lives in Tauri's managed
            // state so it is dropped — and the loop stops — when the
            // application does.
            let agent = app.state::<std::sync::Arc<Agent>>().inner().clone();
            let handle = app.handle().clone();
            let attention = std::sync::Mutex::new(None::<String>);

            // Loaded, or downloaded, a few seconds from now in the background;
            // every session's screen track encodes from its slot.
            let codec = app
                .state::<remote_webrtc::video::CodecManager>()
                .inner()
                .clone();
            commands::codec::start(app.handle(), &codec);

            app.manage(runtime::start(
                agent,
                std::sync::Arc::new(move |state: remote_core::AgentState| {
                    // A question for the person at this machine — a companion
                    // link to allow, a monitor to pick — brings the window
                    // forward once, rather than waiting in a hidden window.
                    if let Ok(mut last) = attention.lock() {
                        if needs_attention(&state, &mut last) {
                            tray::show_window(&handle);
                        }
                    }

                    tray::refresh(&handle, &state);

                    // One event, one payload, the same one the tray and the
                    // window both render from — so there is no path by which
                    // the two disagree about whether a session is running.
                    let _ = tauri::Emitter::emit(&handle, "aicountly-remote://state", state);
                }),
                remote_webrtc::webrtc_rs::WebRtcFactory::new(codec.source()),
            ));

            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window hides it; it does not quit. The tray menu
            // spells the difference out — "Close window" and "Quit AICountly
            // Remote" are separate items — because quitting the UI on a
            // machine an administrator enabled unattended access for is a
            // decision, not an accident.
            //
            // "Keep running when the window is closed" in Settings turns that
            // off, but never while a session is running: the window and the
            // tray are how a person sees and stops it.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                use tauri::Manager;

                let agent = window.app_handle().state::<std::sync::Arc<Agent>>();

                if keep_running_after_close(
                    agent.config().run_in_background,
                    agent.state().is_session_active(),
                ) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("AICountly Remote failed to start")
        .run(on_run_event);
}

/// What the running application does about the operating system's own events.
///
/// macOS has one Windows does not. Clicking the Dock icon, or opening the
/// application from Finder, while it is already running does not start a
/// second copy — so the single-instance handler above never hears of it — but
/// asks the running one to *reopen*. Closing the window only hides it, so that
/// request used to find nothing visible and do nothing: the application was
/// running, the Dock said so, and the only way back to the window was the
/// menu-bar icon. Shown, unminimised and focused, as a second launch is on
/// Windows.
fn on_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Reopen { .. } = event {
        tray::show_window(app);
    }

    #[cfg(not(target_os = "macos"))]
    let _ = (app, event);
}

#[cfg(test)]
mod tests {
    use super::{is_background_launch, keep_running_after_close, needs_attention};
    use remote_core::{AgentEvent, AgentState, CompanionPhase, CompanionSummary};

    fn asked() -> AgentState {
        AgentState::not_enrolled("1.0.0")
            .apply(AgentEvent::Enrolled {
                device_uuid: "d".into(),
                device_name: "Mac".into(),
                company_name: None,
                key_fingerprint: "AAAA".into(),
            })
            .apply(AgentEvent::Authenticated)
            .apply(AgentEvent::CompanionRequested(CompanionSummary {
                companion_uuid: "companion-1".into(),
                session_uuid: "s".into(),
                display_id: "123-456".into(),
                company_name: None,
                requested_by_name: None,
                expires_at: None,
                started_at: None,
                phase: CompanionPhase::AwaitingConfirmation,
                monitors: Vec::new(),
                monitor: None,
                controller_name: None,
            }))
    }

    /// The window comes forward once per question, not on every poll that
    /// repeats it.
    #[test]
    fn a_companion_question_raises_the_window_once() {
        let mut last = None;

        assert!(needs_attention(&asked(), &mut last));
        assert!(
            !needs_attention(&asked(), &mut last),
            "the same question again"
        );

        let idle = asked().apply(AgentEvent::CompanionDismissed {
            companion_uuid: "companion-1".into(),
        });
        assert!(!needs_attention(&idle, &mut last));
        assert!(needs_attention(&asked(), &mut last), "asked again later");
    }

    /// Somebody asking to control this computer brings the window forward:
    /// the dialog that answers them is nowhere else, and the window is
    /// usually closed to the tray.
    #[test]
    fn a_request_for_control_raises_the_window_once_per_request() {
        use remote_core::{ControlStateView, ControlSummary, SessionSummary};

        let hosting = AgentState::not_enrolled("1.0.0")
            .apply(AgentEvent::Enrolled {
                device_uuid: "d".into(),
                device_name: "PC".into(),
                company_name: None,
                key_fingerprint: "AAAA".into(),
            })
            .apply(AgentEvent::Authenticated)
            .apply(AgentEvent::SessionStarted(SessionSummary {
                session_uuid: "s".into(),
                display_id: "AR-1".into(),
                connected_name: "Sam".into(),
                company_name: None,
                started_at: "2026-02-10T09:00:00Z".into(),
                unattended: false,
                control: ControlSummary {
                    state: ControlStateView::None,
                    clipboard: false,
                    requester_uuid: None,
                    requester_name: None,
                },
            }));

        let asked_by = |who: &str| {
            hosting.clone().apply(AgentEvent::ControlChanged {
                state: ControlStateView::Requested,
                clipboard: false,
                requester_uuid: Some(who.into()),
                requester_name: Some("Sam".into()),
            })
        };

        let mut last = None;

        assert!(!needs_attention(&hosting, &mut last), "nobody is asking");
        assert!(needs_attention(&asked_by("viewer-1"), &mut last));
        assert!(
            !needs_attention(&asked_by("viewer-1"), &mut last),
            "the same request, read again on the next poll"
        );
        assert!(
            needs_attention(&asked_by("viewer-2"), &mut last),
            "somebody else asking is a new question"
        );
    }

    #[test]
    fn closing_the_window_exits_only_when_the_setting_is_off_and_nothing_is_running() {
        assert!(keep_running_after_close(true, false));
        assert!(keep_running_after_close(true, true));
        assert!(keep_running_after_close(false, true));
        assert!(!keep_running_after_close(false, false));
    }

    #[test]
    fn the_sign_in_run_entry_starts_in_the_background() {
        assert!(is_background_launch([
            "AICountly Remote.exe",
            "--background"
        ]));
    }

    #[test]
    fn a_plain_start_shows_the_window() {
        assert!(!is_background_launch(["AICountly Remote.exe"]));
        assert!(!is_background_launch(Vec::<String>::new()));
    }

    #[test]
    fn only_the_exact_argument_counts() {
        assert!(!is_background_launch([
            "AICountly Remote.exe",
            "--background=false"
        ]));
        assert!(!is_background_launch([
            "AICountly Remote.exe",
            "background"
        ]));
        assert!(!is_background_launch([
            "AICountly Remote.exe",
            "--Background"
        ]));
    }

    #[test]
    fn the_program_name_is_never_an_argument() {
        assert!(!is_background_launch(["--background"]));
    }

    /// A second copy must reach the running one before it claims anything
    /// only one process can hold. With the global shortcut registered first,
    /// the second copy died on "HotKey already registered" and the running
    /// copy's hidden window never came back (2026-12-07).
    #[test]
    fn the_single_instance_plugin_is_registered_before_any_other() {
        let source = include_str!("lib.rs");
        let run = &source[source.find("pub fn run()").expect("run() exists")..];
        let first_plugin = run.find(".plugin(").expect("run() registers plugins");
        let single = ["tauri_plugin_single_instance", "::init("].concat();

        assert!(
            run[first_plugin..].starts_with(&[".plugin(", &single].concat()),
            "the first plugin registered in run() must be the single-instance plugin"
        );
    }

    /// Given to the plugin's builder, a shortcut another application holds
    /// fails the plugin's initialisation and the whole application with it.
    #[test]
    fn the_stop_control_shortcut_is_registered_where_a_failure_is_survivable() {
        let source = include_str!("lib.rs");
        let builder_shortcut = [".with_", "shortcut("].concat();

        assert!(!source.contains(&builder_shortcut));
        assert!(source.contains("fn register_stop_control_shortcut("));
    }
}
