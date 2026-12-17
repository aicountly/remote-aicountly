//! The AICountly Remote web portal, inside this window.
//!
//! Everything the portal offers — the dashboard, starting and joining a
//! session, support requests, history, computers, settings and the
//! administration pages — is the web application at the deployment's own
//! origin (`api_base_url` without its `/api`). Rather than a second copy of
//! every page, the window shows that application in a **child webview** laid
//! over the window's content area. The menus, permissions and behaviour are
//! the web portal's own, so they cannot drift from it.
//!
//! The boundary that makes this safe is Tauri's, and it is not configurable
//! by accident: a webview showing a remote origin can reach none of this
//! application's commands unless a capability names that origin under
//! `remote`, and none does (`capabilities/default.json`). The portal is a
//! browser tab that happens to be drawn inside this window.
//!
//! What it may load is narrower than a browser tab:
//!
//!   * the portal's own origin, which is the only thing it is ever *told* to
//!     open, and AICountly's other pages that are not a sign-in;
//!   * **never a sign-in page.** The AICountly sign-in, its sign-out, and the
//!     identity providers it offers are not loaded here: the window shows its
//!     own welcome screen instead ([`PORTAL_SIGN_IN_EVENT`]), and the person
//!     signs in in their own browser (`browser_sign_in.rs`), which hands the
//!     result back to the portal ([`stash_sign_in`]). No password is ever
//!     typed into this application;
//!   * nothing else. Any other link opens in the person's own browser, and a
//!     link that asks for a new window does too, unless it is the portal
//!     itself, which then opens in place.

use std::sync::{Mutex, OnceLock};

use remote_core::identity::Intent;
use tauri::{Manager, Url};

/// The child webview's label.
pub const PORTAL_LABEL: &str = "portal";

/// Where the portal sits in the window, in logical pixels — what the window's
/// own layout measured for the space it leaves for it.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
pub struct PortalBounds {
    /// From the left of the window's content area.
    pub x: f64,
    /// From the top of the window's content area.
    pub y: f64,
    /// Width.
    pub width: f64,
    /// Height.
    pub height: f64,
}

impl PortalBounds {
    fn rect(self) -> tauri::Rect {
        tauri::Rect {
            position: tauri::LogicalPosition::new(self.x.max(0.0), self.y.max(0.0)).into(),
            size: tauri::LogicalSize::new(self.width.max(1.0), self.height.max(1.0)).into(),
        }
    }
}

/// Identity providers the AICountly sign-in page sends people to. The portal
/// going to one of these is a sign-in, which happens in the browser instead.
const IDENTITY_PROVIDERS: &[&str] = &[
    "accounts.google.com",
    "accounts.youtube.com",
    "login.microsoftonline.com",
    "login.live.com",
    "login.microsoft.com",
    "www.linkedin.com",
    "appleid.apple.com",
];

/// The portal's origin for this deployment: `api_base_url` without `/api`,
/// HTTPS only.
#[must_use]
pub fn portal_origin(api_base_url: &str) -> Option<Url> {
    let origin = api_base_url.trim_end_matches('/').strip_suffix("/api")?;
    let url = Url::parse(origin).ok()?;

    (url.scheme() == "https" && url.host_str().is_some()).then_some(url)
}

/// The portal URL for a path the window asked for.
///
/// Only a path — never a URL — so the window cannot point the portal anywhere
/// but this deployment, and only a plain absolute path: `//host` would be a
/// different host, and a backslash is one on Windows.
pub fn portal_url(origin: &Url, path: &str) -> Result<Url, String> {
    let valid = path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains('\\')
        && !path.chars().any(char::is_control);

    if !valid {
        return Err("That is not a page in AICountly Remote.".into());
    }

    let url = origin
        .join(path)
        .map_err(|_| "That is not a page in AICountly Remote.".to_owned())?;

    if url.origin() != origin.origin() {
        return Err("That is not a page in AICountly Remote.".into());
    }

    Ok(url)
}

/// The first path segments of AICountly's sign-in pages: the sign-in, its
/// product jumps, sign-out and registration.
const SIGN_IN_PATHS: &[&str] = &[
    "login", "logout", "auth", "register", "signup", "sso", "oauth",
];

/// The event that tells the window the portal needs somebody signed in.
pub const PORTAL_SIGN_IN_EVENT: &str = "aicountly-remote://portal-sign-in";

/// What the portal may do with an address it is about to load.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Navigation {
    /// Load it here.
    Stay,
    /// A sign-in page: not loaded here; the window shows its own sign-in,
    /// for what the page was for — a plain sign-in, or choosing or adding an
    /// account from the workspace's account menu.
    SignIn(Intent),
    /// Somewhere else on the web: the person's own browser.
    Browser,
    /// Not loaded anywhere.
    Refuse,
}

/// Decide what the portal does with `url`.
#[must_use]
pub fn navigation_for(url: &Url, origin: &Url) -> Navigation {
    match url.scheme() {
        // What a webview loads before anything else, and the error pages it
        // shows when a load fails.
        "about" => return Navigation::Stay,
        "https" => {}
        _ => return Navigation::Refuse,
    }

    if url.origin() == origin.origin() {
        return Navigation::Stay;
    }

    let Some(host) = url.host_str() else {
        return Navigation::Refuse;
    };

    if IDENTITY_PROVIDERS.contains(&host) {
        return Navigation::SignIn(Intent::SignIn);
    }

    if host == "aicountly.com" || host.ends_with(".aicountly.com") {
        let first = url
            .path_segments()
            .and_then(|mut segments| segments.next())
            .unwrap_or("")
            .to_ascii_lowercase();
        return if SIGN_IN_PATHS.contains(&first.as_str()) {
            Navigation::SignIn(account_intent(url))
        } else {
            Navigation::Stay
        };
    }

    Navigation::Browser
}

/// What a sign-in page was for: the account menu's "Switch account" and
/// "Choose an account" (`/login/switch_account`, `/login/select_account`,
/// `prompt=select_account`) and "Add account" (`/login/add_account`,
/// `add=1`) keep their meaning in the browser; anything else is a sign-in.
fn account_intent(url: &Url) -> Intent {
    let path = url.path().to_ascii_lowercase();
    let query = |key: &str, value: &str| url.query_pairs().any(|(k, v)| k == key && v == value);

    if path.starts_with("/login/add_account") || query("add", "1") {
        Intent::AddAccount
    } else if path.starts_with("/login/switch_account")
        || path.starts_with("/login/select_account")
        || query("prompt", "select_account")
    {
        Intent::ChooseAccount
    } else {
        Intent::SignIn
    }
}

/// Whether the portal may navigate to `url` itself.
#[must_use]
pub fn may_navigate(url: &Url, origin: &Url) -> bool {
    navigation_for(url, origin) == Navigation::Stay
}

// ------------------------------------------------------ signing the portal in

/// The confirming person's sign-in, as a one-time code the agent's poll
/// received (`commands::poll_desktop_sign_in`), waiting for the portal to
/// redeem it. Held here rather than in the window, which never sees it.
static HANDOFF: Mutex<Option<String>> = Mutex::new(None);

/// A sign-in the agent has already redeemed, waiting for the portal to open.
///
/// Preferred over [`HANDOFF`]: redeeming with this machine's device credential
/// is what stops the one-time code being a credential in its own right, and the
/// token travels to the page in a fragment rather than over the network.
static SIGN_IN: Mutex<Option<String>> = Mutex::new(None);

/// Keep a hand-off code for the next time the portal is shown.
pub fn stash_handoff(code: String) {
    if is_handoff_code(&code) {
        if let Ok(mut held) = HANDOFF.lock() {
            *held = Some(code);
        }
    }
}

fn take_handoff() -> Option<String> {
    HANDOFF.lock().ok()?.take()
}

/// Hold a sign-in the agent redeemed itself. Anything that is not a plausible
/// token is dropped rather than put in an address — and said so: `false`, so
/// the caller can tell the person instead of opening a workspace that is not
/// signed in (which is what happened while the portal's `/api/sso/exchange`
/// handed out the sealed form of the token).
#[must_use]
pub fn stash_sign_in(auth_token: String) -> bool {
    if !is_sign_in_token(&auth_token) {
        return false;
    }
    match SIGN_IN.lock() {
        Ok(mut held) => {
            *held = Some(auth_token);
            true
        }
        Err(_) => false,
    }
}

fn take_sign_in() -> Option<String> {
    SIGN_IN.lock().ok()?.take()
}

/// Drop a held sign-in that turned out not to be needed (a sign-in that was
/// cancelled before it was recorded).
pub fn forget_sign_in() {
    let _ = take_sign_in();
}

/// Drop a held hand-off code, so a sign-out is not undone by the next
/// `portal_show` redeeming it.
pub fn forget_handoff() {
    let _ = take_handoff();
}

/// What the portal mints: 32 bytes, hex. Checked before the value is put in an
/// address, so a server answering with something else cannot steer the page.
fn is_sign_in_token(token: &str) -> bool {
    token.len() == 64
        && token
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// 64 lowercase hex, as the server issues it — and therefore safe to put in
/// a URL fragment unescaped.
fn is_handoff_code(code: &str) -> bool {
    code.len() == 64
        && code
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Random, new every time the application starts. The portal page reads it
/// from `__AICOUNTLY_REMOTE_DESKTOP__` (set by [`marker_script`]) and accepts a
/// hand-off only when the address carries the same value — which a link
/// cannot know, so no link can sign the portal in as somebody else.
#[must_use]
pub fn launch_nonce() -> &'static str {
    static NONCE: OnceLock<String> = OnceLock::new();

    NONCE.get_or_init(|| {
        format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        )
    })
}

/// The page that redeems a hand-off, with the code and this launch's nonce in
/// the fragment — never sent to a server.
///
/// A path of its own, not `/`: if the portal were already on `/`, an address
/// that differed only in its fragment would not load the page again, and the
/// web application would never see the code. The web application turns
/// `/auth/desktop` back into `/` before anything renders.
#[must_use]
pub fn handoff_path(code: &str, nonce: &str) -> String {
    format!("/auth/desktop#desktop_handoff={code}&n={nonce}")
}

/// The same page, for a sign-in this agent has already redeemed: the token
/// itself, in the fragment, which is never sent to a server and is taken out of
/// the address by the page before anything else reads it.
#[must_use]
pub fn sign_in_path(auth_token: &str, nonce: &str) -> String {
    format!("/auth/desktop#desktop_token={auth_token}&n={nonce}")
}

/// A hand-over (`/auth/desktop#…`), carried on the page that was asked for.
///
/// The web application takes a hand-over out of the fragment of any page
/// (`captureDesktopHandoff`) and leaves the page and its query as they were, so
/// the person lands where they meant to go, signed in. The start page is kept
/// when no page was asked for, when it was the start page anyway, when the path
/// has a fragment of its own, and when the portal is already showing that very
/// page — an address that differs only in its fragment does not load again.
#[must_use]
pub fn handover_on(handover: &str, wanted: Option<&str>, showing: Option<&Url>) -> String {
    let Some((_, fragment)) = handover.split_once('#') else {
        return handover.to_owned();
    };

    match wanted {
        Some(path) if path != "/" && !path.contains('#') => {
            let same_page = showing.is_some_and(|url| {
                let here = match url.query() {
                    Some(query) => format!("{}?{query}", url.path()),
                    None => url.path().to_owned(),
                };
                here == path
            });

            if same_page {
                handover.to_owned()
            } else {
                format!("{path}#{fragment}")
            }
        }
        _ => handover.to_owned(),
    }
}

/// Tells the portal page it is inside the desktop application, this
/// launch's nonce and the application's version (which the connection check
/// records) — on the portal's own origin only, never on a sign-in page it
/// passes through.
#[must_use]
pub fn marker_script(origin: &Url, nonce: &str) -> String {
    let origin = origin.origin().ascii_serialization();
    let version = remote_core::AGENT_VERSION;

    format!(
        "if (window.location.origin === {origin:?}) {{ \
           Object.defineProperty(window, '__AICOUNTLY_REMOTE_DESKTOP__', \
             {{ value: Object.freeze({{ nonce: {nonce:?}, version: {version:?} }}), configurable: false, enumerable: false, writable: false }}); \
         }}"
    )
}

/// Signs the portal page out **of this window only**: forgets the sign-in the
/// web application keeps in its own `localStorage` and `sessionStorage`, then
/// reloads its start page, which — with no sign-in — asks for one, and the
/// window shows its welcome screen ([`PORTAL_SIGN_IN_EVENT`]).
///
/// One script, so the clearing cannot race a separate navigation. On the
/// portal's own origin only. Deliberately not the portal's `/logout`: that
/// would sign the person out of AICountly everywhere, in their browser too.
/// And not `clear_all_browsing_data`, which would also wipe the main window's
/// own storage (its theme, say).
#[must_use]
pub fn sign_out_script(origin: &Url) -> String {
    let origin = origin.origin().ascii_serialization();

    format!(
        "(function () {{ \
           if (window.location.origin !== {origin:?}) return; \
           try {{ window.localStorage.clear(); }} catch (e) {{}} \
           try {{ window.sessionStorage.clear(); }} catch (e) {{}} \
           window.location.replace('/'); \
         }})();"
    )
}

/// Sign the portal page out of this window (see [`sign_out_script`]), and
/// drop any sign-in still held for it. A portal that was never opened has
/// nothing stored, so there is nothing to do there.
///
/// **Only from an `async` command**, like everything that drives the webview.
pub fn sign_out(app: &tauri::AppHandle, origin: &Url) -> Result<(), String> {
    forget_sign_in();
    forget_handoff();

    match app.get_webview(PORTAL_LABEL) {
        Some(portal) => portal
            .eval(sign_out_script(origin))
            .map_err(|error| error.to_string()),
        None => Ok(()),
    }
}

/// Where the portal is, as the window is told after every page it loads.
///
/// The window shows Back, Reload and Open in browser only while the portal is
/// off its own pages — on the AICountly sign-in page or an identity
/// provider's, which is where somebody can get stuck and need a way back. On
/// its own pages the portal is signed in and has its own menus, and a second
/// row of browser buttons above them only made the window look like a browser
/// with a website in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortalPage {
    /// The page is one of the portal's own — its origin — not a sign-in page.
    pub on_portal: bool,
}

/// The event that carries a [`PortalPage`] to the window.
pub const PORTAL_PAGE_EVENT: &str = "aicountly-remote://portal-page";

/// What a page the portal loaded means for the window.
#[must_use]
pub fn page_of(url: &Url, origin: &Url) -> PortalPage {
    PortalPage {
        on_portal: url.scheme() == "https" && url.origin() == origin.origin(),
    }
}

/// Whether a link the portal would leave for belongs in the person's own
/// browser. Only `https`: nothing in the portal has reason to open anything
/// else, and `file:` or a custom scheme must never be handed to the system.
#[must_use]
pub fn opens_in_browser(url: &Url) -> bool {
    url.scheme() == "https"
}

/// Show the portal at `bounds`, creating it the first time, and open `path`
/// if one is given.
///
/// **Only ever from an `async` command or another thread** — never a
/// synchronous command or an event handler. Creating a webview waits on the
/// main thread, and a synchronous command *is* the main thread, so on Windows
/// it waits for itself forever (Tauri documents this on every webview
/// builder; it is a WebView2 limitation). That is what 1.0.2 shipped: the
/// first `portal_show` hung, and with the main thread stuck every command
/// after it — Open in browser, Back, Reload, Sign in again — went unanswered.
/// `commands::tests::every_command_that_touches_a_webview_is_async` holds the
/// line.
pub fn show(
    app: &tauri::AppHandle,
    origin: &Url,
    path: Option<&str>,
    bounds: PortalBounds,
) -> Result<(), String> {
    CHECKING.store(false, std::sync::atomic::Ordering::SeqCst);
    open(app, origin, path, bounds, true)
}

/// Set while the workspace is being looked at off screen ([`check`]), so a
/// sign-in it turns out to need does not pull the window up from the tray.
static CHECKING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Whether the workspace is only being checked, with nobody looking at it.
pub fn checking() -> bool {
    CHECKING.load(std::sync::atomic::Ordering::SeqCst)
}

/// Find out, without showing it, whether the workspace is signed in.
///
/// The window used to say "signed in" from this computer's registration alone
/// and learn that the workspace had nobody signed in only when one of its pages
/// was first opened — Connect, Contacts, Manage devices — which then stopped
/// for a sign-in in the middle of what the person was doing. The workspace is
/// loaded off screen instead, as the window opens: if it goes to a sign-in
/// page, the window says so at once ([`PORTAL_SIGN_IN_EVENT`]). A sign-in that
/// is waiting to be handed over is handed over here too, so it is kept even if
/// no workspace page is opened before the application closes.
///
/// Nothing new is trusted: it is the same web view, the same origin and the
/// same navigation rules as [`show`].
pub fn check(app: &tauri::AppHandle, origin: &Url) -> Result<(), String> {
    let waiting = SIGN_IN.lock().map(|held| held.is_some()).unwrap_or(false)
        || HANDOFF.lock().map(|held| held.is_some()).unwrap_or(false);

    // Already loaded this launch, and nothing to hand over: it has said what
    // it needs, and a page the person may be on is left alone.
    if app.get_webview(PORTAL_LABEL).is_some() && !waiting {
        return Ok(());
    }

    CHECKING.store(true, std::sync::atomic::Ordering::SeqCst);
    let off_screen = PortalBounds {
        x: 0.0,
        y: 0.0,
        width: 800.0,
        height: 600.0,
    };
    open(app, origin, None, off_screen, false)
}

fn open(
    app: &tauri::AppHandle,
    origin: &Url,
    path: Option<&str>,
    bounds: PortalBounds,
    visible: bool,
) -> Result<(), String> {
    // A sign-in waiting to be handed over goes first: the portal opens on the
    // page that redeems it, and lands on its dashboard signed in.
    //
    // The page that was asked for is kept: the hand-over rides on it, in the
    // fragment. Before, the first page opened after signing in was replaced by
    // the start page, so a Remote ID typed on Home was dropped and nothing was
    // asked of that computer until it was typed a second time.
    let handover = match (take_sign_in(), take_handoff()) {
        // Redeemed already, with this machine's device credential.
        (Some(token), _) => Some(sign_in_path(&token, launch_nonce())),
        // Not redeemed: an older server, or this machine had no credential to
        // redeem with. The page redeems the code itself, as it always did.
        (None, Some(code)) => Some(handoff_path(&code, launch_nonce())),
        (None, None) => None,
    };
    let showing = app
        .get_webview(PORTAL_LABEL)
        .and_then(|portal| portal.url().ok());
    let target = match handover {
        Some(handover) => Some(portal_url(
            origin,
            &handover_on(&handover, path, showing.as_ref()),
        )?),
        None => path.map(|path| portal_url(origin, path)).transpose()?,
    };

    if let Some(portal) = app.get_webview(PORTAL_LABEL) {
        if visible {
            portal
                .set_bounds(bounds.rect())
                .map_err(|error| error.to_string())?;
        }
        if let Some(target) = target {
            portal.navigate(target).map_err(|error| error.to_string())?;
        }
        if visible {
            portal.show().map_err(|error| error.to_string())?;
        }
        return Ok(());
    }

    let window = app
        .get_window("main")
        .ok_or("The AICountly Remote window is not open.")?;

    let start = match target {
        Some(target) => target,
        None => origin.clone(),
    };

    let navigation_origin = origin.clone();
    let window_origin = origin.clone();
    let page_origin = origin.clone();
    let handle = app.clone();
    let page_handle = app.clone();
    let sign_in_handle = app.clone();

    let builder =
        tauri::webview::WebviewBuilder::new(PORTAL_LABEL, tauri::WebviewUrl::External(start))
            .initialization_script(marker_script(origin, launch_nonce()))
            .on_navigation(move |url| match navigation_for(url, &navigation_origin) {
                Navigation::Stay => true,
                Navigation::SignIn(intent) => {
                    // Never the sign-in page in this window: the welcome
                    // screen, and a sign-in in the person's own browser.
                    // Handed to the async runtime: this runs inside WebView2's
                    // own callback, on the main thread.
                    let handle = sign_in_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        crate::browser_sign_in::workspace_needs_sign_in(&handle, intent);
                    });
                    false
                }
                Navigation::Browser => {
                    let _ = open::that_detached(url.as_str());
                    false
                }
                Navigation::Refuse => false,
            })
            .on_new_window(move |url, _features| {
                // The portal's own pages open in place; everything else in the
                // browser. Either way no second window appears.
                //
                // This runs inside WebView2's own callback, on the main
                // thread, so nothing here may wait on that thread: the
                // navigation is handed to the async runtime instead.
                if url.origin() == window_origin.origin() {
                    let handle = handle.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(portal) = handle.get_webview(PORTAL_LABEL) {
                            let _ = portal.navigate(url);
                        }
                    });
                } else if let Navigation::SignIn(intent) = navigation_for(&url, &window_origin) {
                    let handle = handle.clone();
                    tauri::async_runtime::spawn(async move {
                        crate::browser_sign_in::workspace_needs_sign_in(&handle, intent);
                    });
                } else if opens_in_browser(&url) {
                    let _ = open::that_detached(url.as_str());
                }

                tauri::webview::NewWindowResponse::Deny
            })
            .on_page_load(move |_portal, payload| {
                // Told on every load, started and finished: a redirect to the
                // sign-in page shows the buttons as it starts, and the return
                // to the portal hides them once it has arrived. Emitted from
                // the async runtime, like the navigation above, because this
                // also runs inside WebView2's own callback.
                let page = page_of(payload.url(), &page_origin);
                let handle = page_handle.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = tauri::Emitter::emit(&handle, PORTAL_PAGE_EVENT, page);
                });
            });

    let rect = bounds.rect();
    let portal = window
        .add_child(builder, rect.position, rect.size)
        .map_err(|error| error.to_string())?;

    if !visible {
        portal.hide().map_err(|error| error.to_string())?;
    }

    Ok(())
}

/// Move or resize the portal, when the window's layout changes.
pub fn set_bounds(app: &tauri::AppHandle, bounds: PortalBounds) -> Result<(), String> {
    match app.get_webview(PORTAL_LABEL) {
        Some(portal) => portal
            .set_bounds(bounds.rect())
            .map_err(|error| error.to_string()),
        None => Ok(()),
    }
}

/// Take the portal off the screen. It keeps its page and its sign-in, so
/// coming back to it is instant.
pub fn hide(app: &tauri::AppHandle) -> Result<(), String> {
    match app.get_webview(PORTAL_LABEL) {
        Some(portal) => portal.hide().map_err(|error| error.to_string()),
        None => Ok(()),
    }
}

/// Back, reload, or open the current page in the browser.
pub fn act(app: &tauri::AppHandle, action: &str) -> Result<(), String> {
    let portal = app
        .get_webview(PORTAL_LABEL)
        .ok_or("AICountly Remote is not open yet.")?;

    match action {
        "back" => portal
            .eval("history.back()")
            .map_err(|error| error.to_string()),
        "reload" => portal.reload().map_err(|error| error.to_string()),
        "open_in_browser" => {
            let url = portal.url().map_err(|error| error.to_string())?;
            if !opens_in_browser(&url) {
                return Err("This page cannot be opened in a browser.".into());
            }
            open::that_detached(url.as_str()).map_err(|error| error.to_string())
        }
        // "Sign this computer out": the portal's sign-in goes with it, so the
        // next person to use this computer is not signed in as the last one.
        "sign_out" => {
            portal
                .clear_all_browsing_data()
                .map_err(|error| error.to_string())?;
            portal.hide().map_err(|error| error.to_string())
        }
        _ => Err("Unknown action.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn origin() -> Url {
        portal_origin("https://remote.aicountly.com/api").unwrap()
    }

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn the_window_knows_a_sign_in_page_from_the_portals_own() {
        for own in [
            "https://remote.aicountly.com/",
            "https://remote.aicountly.com/sessions/42?tab=events",
            "https://remote.aicountly.com/desktop-signin?code=ABCD-1234",
        ] {
            assert!(page_of(&url(own), &origin()).on_portal, "{own}");
        }

        for elsewhere in [
            "https://my.aicountly.com/login/authentication_jump/remote",
            "https://accounts.google.com/o/oauth2/v2/auth",
            "http://remote.aicountly.com/",
            "about:blank",
        ] {
            assert!(
                !page_of(&url(elsewhere), &origin()).on_portal,
                "{elsewhere}"
            );
        }
    }

    #[test]
    fn the_portal_is_the_deployment_one_level_above_its_api() {
        assert_eq!(origin().as_str(), "https://remote.aicountly.com/");
        assert_eq!(
            portal_origin("https://remote.gh.aicountly.com/api/")
                .unwrap()
                .as_str(),
            "https://remote.gh.aicountly.com/"
        );

        // Not HTTPS, or not an API URL the portal can be derived from.
        assert_eq!(portal_origin("http://remote.aicountly.com/api"), None);
        assert_eq!(portal_origin("https://remote.aicountly.com/v1"), None);
        assert_eq!(portal_origin("file:///api"), None);
    }

    #[test]
    fn a_page_is_a_path_on_the_portal_and_nothing_else() {
        assert_eq!(
            portal_url(&origin(), "/").unwrap().as_str(),
            "https://remote.aicountly.com/"
        );
        assert_eq!(
            portal_url(&origin(), "/desktop-signin?code=ABCD-1234")
                .unwrap()
                .as_str(),
            "https://remote.aicountly.com/desktop-signin?code=ABCD-1234"
        );
        assert_eq!(
            portal_url(&origin(), "/sessions").unwrap().as_str(),
            "https://remote.aicountly.com/sessions"
        );

        for path in [
            "https://evil.example/",
            "//evil.example/x",
            "/\\evil.example",
            "sessions",
            "",
            "javascript:alert(1)",
            "/x\ny",
        ] {
            assert!(
                portal_url(&origin(), path).is_err(),
                "{path:?} must be refused"
            );
        }
    }

    #[test]
    fn the_portal_stays_in_the_window() {
        for candidate in [
            "https://remote.aicountly.com/sessions",
            "https://remote.aicountly.com/login",
            "https://aicountly.com/remote",
            "https://aicountly.com/support/",
            "about:blank",
        ] {
            assert!(
                may_navigate(&url(candidate), &origin()),
                "{candidate:?} should stay in the portal"
            );
        }
    }

    #[test]
    fn a_sign_in_page_is_never_loaded_in_the_window() {
        for candidate in [
            "https://my.aicountly.com/login?returnUrl=x",
            "https://my.aicountly.com/login/authentication_jump/remote?x=1",
            "https://my.aicountly.com/Logout",
            "https://my.aicountly.com/register",
            "https://accounts.google.com/o/oauth2/auth?x=1",
            "https://login.microsoftonline.com/common/oauth2",
            "https://www.linkedin.com/oauth/v2/authorization",
        ] {
            assert_eq!(
                navigation_for(&url(candidate), &origin()),
                Navigation::SignIn(Intent::SignIn),
                "{candidate:?} is a sign-in"
            );
            assert!(!may_navigate(&url(candidate), &origin()));
        }

        assert_eq!(
            navigation_for(&url("https://example.com/login"), &origin()),
            Navigation::Browser
        );
    }

    #[test]
    fn the_account_menu_keeps_its_meaning() {
        for (candidate, intent) in [
            (
                "https://my.aicountly.com/login/switch_account/remote?uuid=42",
                Intent::ChooseAccount,
            ),
            (
                "https://my.aicountly.com/login/select_account",
                Intent::ChooseAccount,
            ),
            (
                "https://my.aicountly.com/login/authentication_jump/remote?prompt=select_account",
                Intent::ChooseAccount,
            ),
            (
                "https://my.aicountly.com/login/add_account",
                Intent::AddAccount,
            ),
            (
                "https://my.aicountly.com/login/authentication_jump/remote?add=1",
                Intent::AddAccount,
            ),
            (
                "https://my.aicountly.com/login/authentication_jump/remote",
                Intent::SignIn,
            ),
        ] {
            assert_eq!(
                navigation_for(&url(candidate), &origin()),
                Navigation::SignIn(intent),
                "{candidate}"
            );
        }
    }

    #[test]
    fn everything_else_leaves_for_the_browser_or_is_refused() {
        for candidate in [
            "https://example.com/",
            "https://aicountly.com.evil.example/",
            "https://evilaicountly.com/",
            "http://remote.aicountly.com/",
            "file:///C:/Windows/System32/cmd.exe",
            "javascript:alert(1)",
        ] {
            assert!(
                !may_navigate(&url(candidate), &origin()),
                "{candidate:?} must not load in the portal"
            );
        }

        assert!(opens_in_browser(&url("https://example.com/")));
        assert!(!opens_in_browser(&url(
            "file:///C:/Windows/System32/cmd.exe"
        )));
        assert!(!opens_in_browser(&url("ms-settings:privacy")));
        assert!(!opens_in_browser(&url("http://example.com/")));
    }

    #[test]
    fn a_handoff_opens_the_portal_start_page_with_the_code_and_nonce_in_the_fragment() {
        let code = "c".repeat(64);
        let url = portal_url(&origin(), &handoff_path(&code, "n0nce")).unwrap();

        assert_eq!(url.path(), "/auth/desktop");
        assert_eq!(url.query(), None, "the code must never be sent to a server");
        assert_eq!(
            url.fragment(),
            Some(format!("desktop_handoff={code}&n=n0nce").as_str())
        );
    }

    /// The first page asked for after signing in used to be dropped for the
    /// start page: a Remote ID typed on Home vanished and nothing was asked.
    #[test]
    fn a_hand_over_rides_on_the_page_that_was_asked_for() {
        let token = "e".repeat(64);
        let handover = sign_in_path(&token, "n0nce");
        let wanted = "/connect?remoteId=391825074&mode=CONTROL&go=1";

        let carried = handover_on(&handover, Some(wanted), None);
        let opened = portal_url(&origin(), &carried).unwrap();
        assert_eq!(opened.path(), "/connect");
        assert_eq!(opened.query(), Some("remoteId=391825074&mode=CONTROL&go=1"));
        assert_eq!(
            opened.fragment(),
            Some(format!("desktop_token={token}&n=n0nce").as_str()),
            "the sign-in stays in the fragment, never sent to a server"
        );

        // No page, or the start page: as before.
        assert_eq!(handover_on(&handover, None, None), handover);
        assert_eq!(handover_on(&handover, Some("/"), None), handover);
        assert_eq!(handover_on(&handover, Some("/a#b"), None), handover);

        // Already on that page: only the fragment would differ, which loads nothing.
        let here = url(&format!("https://remote.aicountly.com{wanted}"));
        assert_eq!(handover_on(&handover, Some(wanted), Some(&here)), handover);
        let elsewhere = url("https://remote.aicountly.com/");
        assert_eq!(
            handover_on(&handover, Some(wanted), Some(&elsewhere)),
            carried
        );
    }

    #[test]
    fn only_a_well_formed_code_is_kept_for_the_portal() {
        assert!(is_handoff_code(&"0a".repeat(32)));

        for code in [
            "",
            "short",
            &"Z".repeat(64),
            &"A".repeat(64),
            &format!("{}&n=x", "a".repeat(60)),
        ] {
            assert!(!is_handoff_code(code), "{code:?} must not be kept");
        }
    }

    #[test]
    fn a_stashed_code_is_given_up_once() {
        let code = "d".repeat(64);
        stash_handoff(code.clone());

        assert_eq!(take_handoff(), Some(code));
        assert_eq!(take_handoff(), None);

        stash_handoff("not a code".into());
        assert_eq!(take_handoff(), None);
    }

    /// The agent redeemed the hand-off itself, so what reaches the page is the
    /// sign-in — in the fragment, which is never sent to a server, so it is not
    /// written to an access log the way a query string is.
    #[test]
    fn a_redeemed_sign_in_reaches_the_page_in_the_fragment() {
        let token = "e".repeat(64);
        let url = portal_url(&origin(), &sign_in_path(&token, "n0nce")).unwrap();

        assert_eq!(url.path(), "/auth/desktop");
        assert_eq!(
            url.query(),
            None,
            "the sign-in must never be sent to a server"
        );
        assert_eq!(
            url.fragment(),
            Some(format!("desktop_token={token}&n=n0nce").as_str())
        );
    }

    #[test]
    fn only_a_well_formed_sign_in_is_kept_for_the_portal() {
        assert!(is_sign_in_token(&"0a".repeat(32)));

        for token in [
            "",
            "short",
            &"Z".repeat(64),
            &format!("{}&n=x", "a".repeat(60)),
        ] {
            assert!(!is_sign_in_token(token), "{token:?} must not be kept");
        }
    }

    #[test]
    fn a_stashed_sign_in_is_given_up_once() {
        let token = "f".repeat(64);
        assert!(stash_sign_in(token.clone()));

        assert_eq!(take_sign_in(), Some(token));
        assert_eq!(take_sign_in(), None);

        // Said so, not silently dropped: the sealed form the portal's
        // exchange once handed out is not a token the page accepts.
        assert!(!stash_sign_in("not a token".into()));
        assert!(!stash_sign_in("dGhpcyBpcyBzZWFsZWQ=".into()));
        assert_eq!(take_sign_in(), None);
    }

    #[test]
    fn the_nonce_is_random_hex_and_the_same_for_the_whole_launch() {
        let nonce = launch_nonce();

        assert_eq!(nonce.len(), 64);
        assert!(nonce.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(launch_nonce(), nonce);
    }

    #[test]
    fn the_marker_is_set_on_the_portal_origin_only() {
        let script = marker_script(&origin(), "abc123");

        assert!(script.contains(r#"window.location.origin === "https://remote.aicountly.com""#));
        assert!(script.contains("__AICOUNTLY_REMOTE_DESKTOP__"));
        assert!(script.contains(r#"nonce: "abc123""#));
    }

    #[test]
    fn signing_out_clears_the_portals_storage_on_its_own_origin_only() {
        let script = sign_out_script(&origin());

        assert!(script
            .contains(r#"window.location.origin !== "https://remote.aicountly.com") return;"#));
        assert!(script.contains("window.localStorage.clear()"));
        assert!(script.contains("window.sessionStorage.clear()"));
        assert!(script.contains("window.location.replace('/')"));
        // Cleared before the page is replaced, in the same script.
        assert!(script.find("sessionStorage.clear()") < script.find("location.replace"));
        // Never the portal's own sign-out, which would sign the person out everywhere.
        assert!(!script.to_ascii_lowercase().contains("logout"));
    }

    #[test]
    fn bounds_never_collapse_to_nothing_or_go_negative() {
        let rect = PortalBounds {
            x: -5.0,
            y: 10.0,
            width: 0.0,
            height: -1.0,
        }
        .rect();

        assert_eq!(rect.position, tauri::LogicalPosition::new(0.0, 10.0).into());
        assert_eq!(rect.size, tauri::LogicalSize::new(1.0, 1.0).into());
    }
}
