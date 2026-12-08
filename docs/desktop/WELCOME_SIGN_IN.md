# Welcome screen and browser sign-in

What a signed-out AICOUNTLY Remote window shows, and how "Sign in with
AICountly", "Create an account" and "Need remote assistance?" work. This
replaces the device-code screen and the embedded confirmation page
(`SignInScreen`, `DesktopSignInPending`) for people signing in from the
window. The device-code commands are still in the Rust side, unused by the
window.

## The rule

The person types their password only into their own default browser. The
application never shows a credential page, never sees a password, and keeps
the one-time results in memory only. The one thing typed in the window is the
AICountly Remote two-step code (authenticator app or recovery code), when the
account has two-step verification on — see below.

## Routes and handlers

| Trigger | Window (TS) | Rust command / handler | Goes to | Result |
|---|---|---|---|---|
| Sign in with AICountly | `WelcomeScreen` → `browserSignInStart('sign_in')` | `browser_sign_in::browser_sign_in_start` | `{portal}/login/authentication_jump/remote?returnUrl=aicountlyremote:///auth/callback&response_type=code&code_challenge=<S256>&code_challenge_method=S256&state=<nonce>` in the default browser (`open::that_detached`) | `waiting`, or `launch_failed` |
| Create an account | `browserSignInStart('register')` | same | `{portal}/login/register?…same parameters…&jumpto=remote` | `waiting`, or `launch_failed` |
| Reopen browser | `browserSignInReopen()` | `browser_sign_in_reopen` | the same attempt's address again | `waiting`, or `expired` after 15 min |
| Verify (two-step code) | `browserSignInTwoStep(code)` | `browser_sign_in_two_step` | `POST {api}/v1/remote/me/two-step/verify` `{code}` or `{recoveryCode}` with Bearer `ses_key`, then `devices/enrol` with `X-Remote-Two-Step` | `verifying` → `done`; a refused code → `two_step` with the server's sentence; `expired` after 10 min |
| Cancel | `browserSignInCancel()` | `browser_sign_in_cancel` | — | `cancelled` (welcome with a note); any result still on its way is dropped |
| Try again / Back to welcome | `browserSignInStart(retryIntent)` / `browserSignInReset()` | `browser_sign_in_start` / `browser_sign_in_reset` | a fresh attempt / — | as above / `idle` |
| Portal returns | — | deep link → `browser_sign_in::handle_url` | `aicountlyremote:///auth/callback?sso_code=…&state=…` | checked, then `processing` → `done`, or an error phase |
| Portal error | — | `handle_url` | `…?sso_error=…&state=…` | `denied` (`access_denied`), `unavailable` (`temporarily_unavailable`), `expired`, `failed` |
| Need remote assistance? | `openPublicSupport()` | `commands::open_public_support` | `https://aicountly.com/support/#remote` | the email fallback is shown in the window as well |
| Email support | `emailSupport()` | `commands::email_support` | `mailto:support@aicountly.com?subject=AICountly%20Remote%20support` | — |
| Copy email address | `navigator.clipboard.writeText` | — | — | "Email address copied.", or the address is selected |
| Appearance | `<select>` in `WelcomeScreen` | — | `localStorage['aicountly-remote.appearance']` | `system` / `light` / `dark`, on the welcome root only |
| Sign out | `unregisterDevice()` | `commands::unregister_device` (also `Flow::reset`) | — | back to `idle` |

Status reaches the window as the `aicountly-remote://browser-sign-in` event and
from `browser_sign_in_status`. The payload is `{ phase, intent, message }` and
never carries the code, `state`, verifier, address or token.

## What happens on a callback

1. `remote_core::identity::parse_callback` is strict. The scheme must be
   `aicountlyremote` with no host and the path must be `/auth/callback`. A
   parameter that appears twice means the link is refused.
2. `Flow::accept`:
   * with no attempt waiting, the link is ignored, whether it is late, repeated
     or from a cold start with nothing pending;
   * a `state` that is not this attempt's is ignored, and the attempt keeps
     waiting;
   * the attempt is spent on the first match (single use);
   * past 15 minutes the attempt ends as `expired`;
   * an `sso_error` must carry this attempt's `state` too, so a web page cannot
     end somebody's sign-in.
3. `browser_sign_in::redeem` makes these calls:
   * `POST {portal}/api/sso/exchange` `{sso_code, redirect_uri, code_verifier, product: "remote"}`
     returns the `auth_token`;
   * `POST {portal}/api/seskey` with Bearer `auth_token` returns the `ses_key`;
   * `POST {api}/v1/remote/devices/enrol` with Bearer `ses_key` registers this
     computer's public key as a personal device (no `companyId`), the same as
     the device-code path. The server is idempotent for the same owner and key.
4. `Flow::complete` records the enrolment only if the attempt is still current,
   under the same lock that `cancel` takes. It then tells the service to
   authenticate, stashes the `auth_token` for the workspace's portal view
   (memory only), emits the new state and brings the window forward. The
   window opens the workspace (the portal tab).

If `devices/enrol` answers `403 TWO_STEP_REQUIRED` (the person has AICountly
Remote two-step verification on; the portal's own MFA does not count), the
signed-in result — `ses_key`, `auth_token` and the enrolment request — is held
in memory and the window asks for the code (`two_step`). One code is checked at
a time (`verifying`). A wrong or used code, or a lockout, returns to
`two_step` with Remote's own sentence; a dead `ses_key` (401) ends as
`expired`. The held result is dropped on cancel, on sign-out, and after
10 minutes.

An attempt nobody answers ends on its own: a timer marks it `expired` after
15 minutes in the browser, or 10 minutes at the code, unless it has moved on.

Clicking the same button again within 2 s does nothing. Nothing new starts
while a returned sign-in is being processed.

## The workspace's sign-in

The workspace is the web portal in a child webview (`portal.rs`). It never
shows a sign-in page. `portal::navigation_for` refuses the AICountly sign-in
pages (`/login`, `/logout`, `/auth`, `/register`, `/signup`, `/sso`, `/oauth`
on `aicountly.com` and its subdomains) and the identity providers. It emits
`aicountly-remote://portal-sign-in` instead, and the window shows this welcome
screen in its `workspace` mode ("Welcome back. Sign in to open your
workspace.", no "Create an account").

For a computer that is registered already, the same browser sign-in skips the
`ses_key` and enrolment and only exchanges the code for the `auth_token`
(`Redeemed::Session`). The `auth_token` is held for the portal
(`portal::stash_sign_in`), and the portal opens on
`/auth/desktop#desktop_token=…`, which signs it in.

The sign-in is held for the portal **before** the enrolment is recorded.
Recording it makes the window open the portal straight away. When the token
was held only after recording (1.0.0), the portal sometimes opened without it
and showed the AICountly sign-in page inside the window, even though the
browser sign-in had worked.

## Signing out of the app

**Sign out** (in the window's header, and a card in App settings) signs the
person out of this app only. `portal_sign_out` drops any sign-in or hand-off
still held for the portal, then runs one script in the workspace, on the
portal's own origin only, that clears its `localStorage` and `sessionStorage`
and does `location.replace('/')`. It emits `aicountly-remote://portal-sign-in`
straight away, so the window shows the workspace welcome screen without
waiting for the page's own redirect. The portal's `/logout` is never called,
so the person stays signed in to AICountly in their browser and elsewhere.
`clear_all_browsing_data` is not used either, because it would also clear the
main window's own storage. The computer stays registered: unattended access,
the background service and any session in progress are untouched, and the
session banner and its Stop buttons stay above the welcome screen. To remove
the computer itself, use **Sign this computer out** under This computer.

## Registration across devices

The portal keeps `returnUrl`, PKCE and `state` through registration and its
OTP step. After registering, it sends the person to sign in, and that sign-in
completes the hand-off (portal PR: `feat/remote-native-signin`). If the email
is verified on another device, or the attempt runs out, the desktop shows
"Sign-in link expired". The text says the account may already exist, and the
button signs in.

## Deep link registration

`tauri-plugin-deep-link` with `plugins.deep-link.desktop.schemes =
["aicountlyremote"]` in `tauri.conf.json`. The installer registers the scheme
on Windows (NSIS) and `Info.plist` does it on macOS. A debug build registers
it at run time (`register_all`). `tauri-plugin-single-instance`'s `deep-link`
feature hands a second launch's link to the running copy.

## Known limit

PKCE stops a stolen code being redeemed without the verifier. It does not stop
another program that registers `aicountlyremote:` on the same machine from
starting its own sign-in. That is the same limit as every native-app sign-in on
the portal (portal `AICOUNTLY_AUTH_WORKFLOW.md` §18.8.4).

## Logs

Only phase changes and failure kinds are logged (the two-step code, its
verification token and the server's refusal text are not), such as "sign-in code refused
or expired" or "the API was unreachable". Codes, `state`, verifiers, tokens,
`ses_key`s and addresses never appear. The device uuid is logged on success,
as elsewhere.

## Deploy order

The portal change ships first. Until it does, the portal refuses
`aicountlyremote:` (an unregistered return URL) and the desktop waits. Then a
new signed desktop release.
