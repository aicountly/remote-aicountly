# Remote 2.0 — audit before building

Written 2026-12-08, against `main` at 57cb8e7 plus open PR #135 (sign-in and rebrand fixes). This audit was done
before any 2.0 code was written. It records what was already there, what was missing, and why each 2.0 piece is
built the way it is.

## 1. Why somebody had to press "Share screen" after accepting

**Symptom.** The person helping is let in, and then the person being helped still has to press **Share screen**,
then **Continue to choose screen**, then pick a screen in the browser's picker. Only after that does any picture
appear. To the person at the computer this looks like a second, redundant approval.

**Root cause.** In the web and portal flow, accepting someone and sharing the screen are two separate actions, and
the browser makes it impossible to merge them:

| Step | Where | What it does |
| --- | --- | --- |
| Allow | `web/src/features/room/useRemoteSession.ts:587` `approve()` | `POST …/participants/{id}/approve`, then reload. It only **admits** the viewer. |
| Share | `web/src/features/room/ConsentDialog.tsx:69` | A consent dialog the person must click: "Continue to choose screen". |
| Picker | `web/src/services/webrtc/screenCapture.ts:177` | `navigator.mediaDevices.getDisplayMedia(…)` |

`getDisplayMedia()` has to be called from a **transient user activation** (`docs/ARCHITECTURE.md` §3, "from a user
gesture"). The activation from the Allow click is used up by the time the async approval round trip finishes, so the
browser would refuse a capture started from there. A second click is the only way the browser allows capture. The
desktop app's portal webview runs the same web code and has no bridge to native capture (no IPC; only the
`__AICOUNTLY_REMOTE_DESKTOP__` marker is injected), so the desktop app inherited the same two steps.

**What already worked.** A session hosted **natively** by the desktop app has never needed this.
`desktop/src-tauri/src/session.rs:900` `CapturePump::should_start` starts Windows.Graphics.Capture (or the macOS
capturer) through `agent.start_capture` (`session.rs:932/957`) as soon as the viewer's peer connection reaches
`Connected`. Until now only unattended sessions went down this path.

**Fix.** A request made by Remote ID is a **device-hosted** session (`access_mode = 'REQUEST'`). The desktop app
shows its own native accept dialog. Accepting is the authorisation. The session then appears in the agent's
`pendingSessions` and is hosted natively, so capture starts automatically when the viewer connects. Nothing in the
browser has to ask for capture, so the browser's gesture rule no longer applies. The web room's existing "Waiting for
the host to admit you" state covers the wait on the viewer's side. The code-based help flow (**Get help**) and
browser-hosted sessions are unchanged. They still capture through the browser, because there the browser is the
only thing that can.

## 2. Gaps against the 2.0 brief (backend)

| Brief item | State at 57cb8e7 | 2.0 change |
| --- | --- | --- |
| Permanent Remote ID | None. The 9-digit code was per **session** (`session_code`). | `remote_devices.remote_id CHAR(9)`, unique over all rows, never reused; backfilled. |
| Custom name | Web rename only; last write wins. | Rename from the device too; `name_version` optimistic concurrency (409 `DEVICE_NAME_CHANGED`). |
| Favourites | None. | `remote_favourites` per account; presence only for your own computers. |
| Connect by ID, manual accept (Mode A) | None. | `POST /v1/remote/connect` → REQUEST session; device accepts or declines. |
| Temporary password (Mode B) | None. | `remote_device_access_credentials`, 12 characters (~59 bits), 15 min, single use, 5-failure lockout. |
| Unattended with password / trusted grants (Mode C) | Owner-only unattended via the portal plus 2-step verification. | **Not in this stage** (see PLAN.md, stage 3). The existing owner-only unattended access is unchanged. |
| Stop all incoming access | None. The emergency shortcut ended only the local session. | `POST /devices/me/stop-all`: ends every live session for the device, turns off requests, passwords and unattended access. |
| Unlink revokes everything | Revoke stopped the device credential. Live sessions ran until they timed out. | Revoke now also revokes the temporary password and closes every live session (`SESSION_ENDED_DEVICE_REVOKED`). |
| Enumeration resistance | n/a | Flat `COMPUTER_UNAVAILABLE` / `INVALID_CREDENTIAL`, per-person and per-device rate limits. |

## 3. Desktop audit

* Tauri 2.11.5. A React shell plus a child WebView2 portal at `https://remote.aicountly.com`. The portal has no IPC,
  and 2.0 does not add any.
* The host loop (`src-tauri/src/runtime.rs`) polls `GET /v1/remote/devices/me` and hosts each `pendingSessions`
  entry. Before 2.0 it passed `unattended = true` for all of them. It now passes `pending.is_unattended()`, so a
  REQUEST session is shown as attended, with the normal banner and stop controls.
* Capture: Windows.Graphics.Capture on Windows; `CGDisplayCreateImage` on macOS (ScreenCaptureKit is **not** built).
  Video uses webrtc-rs with H.264 through Cisco OpenH264. Input uses SendInput or CGEventPost behind `ControlGate`.
  The Secure Desktop helper lives in the Windows service.
* The device credential is Ed25519 proof of possession, which mints a 900-second `device.` token. Scopes:
  `device.self`, `device.session`, `device.presence`. Every 2.0 host-side call uses it, and none needs the person's
  portal token.

## 4. Connect audit (chat and files only)

* Connect is CodeIgniter 4 on PostgreSQL. Realtime is **polling only**; its websocket is a stub.
* It has **no token scope model**: a ses_key opens everything that user can see in Connect.
* Remote embedded the Connect widget with its default `calling` engine. A hidden widget still polled for calls and
  could ring an incoming-call dialog over a shared screen.
* **2.0 change in this repository:** `calling: false` in `web/src/connect/ConnectMount.tsx`. Remote gets chat and
  files from Connect and never a second call engine.
* **Not done here (needs connect-aicountly):** a capability-scoped adapter modelled on `MailSessionPolicy`, a
  `remote_session` conversation type with a `remote` product context, expiry tied to the session, and antivirus
  scanning of transferred files. Until that exists, in-session chat and file transfer stay Remote's own (as today),
  with no duplicate service.

## 5. Prototype in the handoff

`remote.js` in the handoff zip is a click-through mock: random IDs, fake device lists, timers that pretend to
connect. None of it is used. Only the visual language is taken: indigo `#2f3169`, lavender, and the card layout,
in the scoped `.r2` styles of `desktop/src/features/access/access.css`. The two logos were checked against the brief's
SHA-256 values (remote-logo `af3d93c3…`, corporate-logo `d42b928e…`) and both match. They are kept for the
whole-shell re-theme in stage 2 and are not committed in this stage.
