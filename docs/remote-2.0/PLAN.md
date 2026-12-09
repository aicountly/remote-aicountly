# Remote 2.0 — architecture, security assessment and staged release

Companion documents: [AUDIT.md](AUDIT.md) (what existed and the root cause of the extra share step) and
[CONTRACTS.md](CONTRACTS.md) (the exact API).

## 1. What stage 1 (this branch) delivers

| Brief item | Stage 1 | Where |
| --- | --- | --- |
| Register this computer in the app, no website | Already true since PR #135. Unchanged. | desktop sign-in |
| Permanent Remote ID + custom name | **Done.** ID allocated at registration and backfilled. Rename from web and from the computer with version checks. | migration, `RemoteIds`, `DeviceService`, `ReceiveCard`, `DevicesPage` |
| One backend for desktop and web | **Done.** Both read the same rows. Favourites are per account and shown in the web and the portal. | `FavouriteService`, `/connect` page |
| Unlink with full revocation | **Done.** Revoke also kills the temporary password and every live session. | `DeviceService::revokeDevice` |
| Mode A: ID + manual accept | **Done.** | `RemoteAccessService`, `IncomingRequestDialog` |
| Mode B: ID + temporary password | **Done.** Single use, 15 min, hashed, lockout. Optional auto-accept, **off by default**. | `TemporaryPasswords`, `ReceiveCard` |
| Mode C: unattended with dedicated password / trusted grants | **Not in stage 1.** The existing owner-only unattended access (2-step verified) is unchanged. | stage 3 |
| No second Share step | **Done for Modes A and B.** The session is hosted natively; capture starts on connect. | runtime host loop |
| Dedicated viewer (multi-monitor, quality, annotations, whiteboard …) | **Not in stage 1.** The existing web room is the viewer. | stage 4 |
| Connect for chat and files only | **Partly.** `calling: false` in the embed. The scoped adapter needs connect-aicountly. | stage 5 |
| Unattended security (profiles, trusted accounts, expiry, revocation, host indicators, emergency stop) | **Partly.** Expiry, revocation, the attended banner for REQUEST sessions and **Stop all incoming access** are done. Permission profiles and trusted accounts are stage 3. | |
| Central auth, licensing, existing WebRTC/TURN | **Kept.** No change to auth, licensing, signalling or TURN. | |
| Real bindings, no mocks | **Kept.** Every screen reads the API. The prototype's `remote.js` is not used. | |
| Full 2.0 visual revamp | **Not in stage 1.** Only the new cards use the 2.0 indigo/lavender styles (scoped `.r2`). The whole-shell re-theme is stage 2. | |

## 2. Native architecture (Modes A and B)

```
 Requester (web / portal)                 API (CI4 + Postgres)                    Computer (Tauri app, native)
 ───────────────────────                 ────────────────────                    ─────────────────────────────
 POST /connect {remoteId,mode,pw?} ──▶  find by remote_id; flat checks
                                        redeem pw (atomic) if given
                                        session: access_mode=REQUEST,
                                          host_decision=PENDING, +60 s
                                        requester = participant REQUESTED
 ◀── 201 {session, deviceInvite}
 nudge device-<uuid> room (best effort) ───────────────────────────────────▶  wakes the poll loop
 open /room/{uuid}: "Waiting for the                                          GET /devices/me → incomingRequests[]
 host to admit you"                                                           IncomingRequestDialog (native window,
                                                                               no autofocus, Esc = decline, countdown)
                                        ◀── POST /devices/me/requests/{s}/accept {allowControl}
                                        guarded PENDING→ACCEPTED,
                                        requester APPROVED, control GRANTED
                                        only if asked + ticked + policy
 room sees APPROVED, joins signalling                                          next poll: pendingSessions[] has the
                                                                               session (accessMode REQUEST)
                                                                               host_session(unattended=false):
                                                                               join room, peer Connected →
                                                                               CapturePump starts WGC capture
 ◀═════════════════ WebRTC (existing signalling + TURN) ═════════════════════▶ H.264, input behind ControlGate
```

Key changes in the desktop app:

* `crates/remote-core`:
  * `DeviceSelf` gains `incoming_requests` and `access`.
  * `PendingSession::is_unattended()`.
  * New client calls: `accept_request`, `decline_request`, `rotate_temporary_password`, `update_access`,
    `stop_all_incoming`, `rename_self`.
  * `IssuedPassword` has a redacting `Debug`.
* `src-tauri/src/runtime.rs`:
  * The host loop passes `pending.is_unattended()`, so a REQUEST session is shown as attended.
  * It keeps a live temporary password issued while passwords are enabled, and emits `AccessChanged`.
  * An access nudge wakes the loop.
* `src-tauri/src/commands/access.rs`:
  * Commands: `reveal_temporary_password`, `regenerate_temporary_password`, `update_access`, `stop_all_incoming`,
    `answer_request`, `rename_this_computer`.
  * The password is held only in process memory, returned only for an explicit Reveal or Copy, and never written to
    disk or logs.
  * `stop_all_incoming` ends the local session **before** calling the API.
* React:
  * `features/access/ReceiveCard.tsx` on **This computer**.
  * `features/access/IncomingRequestDialog.tsx` over every screen. A pending request hides the portal webview, as
    other decisions do.
  * A **Connect to a computer** card on the Connect screen, which opens the portal's `/connect?remoteId=`.

**Compatibility.**

* An app from before 2.0 never receives a REQUEST session. `pendingSessions` only lists REQUEST sessions once they
  are accepted, and an old app can't accept one.
* An old app also ignores the new `/devices/me` fields.
* A request to a computer still running an old app fails closed: nobody answers it, and it expires after 60 seconds.

## 3. Security assessment

### 3.1 Threat model and mitigations

| Threat | Mitigation in stage 1 | Residual risk |
| --- | --- | --- |
| **Remote ID enumeration.** Guessing IDs to find live computers. | 9 random digits (900 M space). One flat `COMPUTER_UNAVAILABLE` for unknown, removed, offline, paused or flooded. 20 requests/min per person; 6/min per computer. Favourites show presence only for your own computers. | A valid, online ID with requests on shows a request on screen. That is the product. |
| **Request spam / social engineering.** A stranger asks repeatedly, hoping for a reflexive Accept. | The dialog shows the **verified account name** (from the identity service, not typed), the method and the requested scope. No autofocus; Esc declines; 60 s expiry; control unticked by default. The warning says AICountly staff never ask for passwords. Requests can be paused, and **Stop all** ends everything. | Any signed-in AICountly account may ask. Stage 3 adds an organisation policy ("only from my company / trusted accounts") and a per-computer block list. |
| **Temporary password brute force.** | About 59 bits, single use, 15 min, revoked after 5 failures, plus the per-computer flood limit. A failure is the same `INVALID_CREDENTIAL` as "passwords off". Every failure is audited as `security`. | Negligible. |
| **Password theft at rest.** | HMAC-SHA256 with an HKDF key from the signalling secret, bound to the device uuid. No plaintext in the DB, logs or the app's disk. Revealed on screen for 30 s; Copy asks first. | Database plus secret together would allow an offline search of a 59-bit space for one 15-minute value. Acceptable. With an empty secret (dev only) the hash is unkeyed. Production must keep the secret set, as it already must for signalling. |
| **Password replay / race.** | Atomic `UPDATE … WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() RETURNING id`. One live password per computer via a partial unique index. Covered by tests. | — |
| **Auto-accept turns a password into unattended access.** | Off by default. Can only be changed **by the computer itself** (device credential), never from the web. The control part is a separate switch. The copy warning names it. | Somebody who switches it on accepts the risk for at most one connection within 15 minutes. |
| **Double answer / answer after expiry.** | Guarded `PENDING →` update; expiry checked on read and on answer; `409 REQUEST_NOT_PENDING`. | — |
| **Control without consent.** | Control is granted only if requested **and** ticked at the computer **and** allowed by the owner's policy and the device's capabilities. Input still goes through `ControlGate`. The emergency shortcut and banner apply as for any attended session. | — |
| **Capture without consent.** | Capture starts only for a session in `pendingSessions`. For REQUEST sessions that means `ACCEPTED`, which only the device credential can set. | — |
| **Unlinked computer keeps access.** | Revoke kills the device credential, the temporary password and every live session in one go. | — |
| **`deviceInvite` exposure.** The requester gets a 2-minute token for the computer's presence room, so the app notices a request immediately instead of at its next poll, which can be 15 s or more. | The token only lets the requester join the presence room and send a "look now" ping. The app then reads the API, and only the device credential can accept. Every device route still needs the device credential, and person routes check ownership. | Before acceptance the requester learns an opaque device uuid. For two minutes they can also re-send the ping, causing extra reads that the poll interval already caps, and see who else joins that room. Low. Stage 3 replaces this with a per-request room. |
| **Connect embed rings over a shared screen.** | `calling: false`. | — |

### 3.2 Permission matrix (stage 1)

| Action | Who | Credential | Extra conditions |
| --- | --- | --- | --- |
| Ask a computer by Remote ID | Any signed-in AICountly account | ses_key | Rate limits; computer online, active, requests on |
| Accept / decline | The computer (the person at it) | device `device.self` | Request still PENDING |
| Grant control on accept | The computer | device | Requested + ticked + policy `allowRemoteControl` + capability `remote_control` |
| Issue / reveal temporary password | The computer | device | Passwords enabled |
| Change access settings, Stop all | The computer | device | — |
| Rename | Owner or manager (web); the computer itself | ses_key / device | `expectedNameVersion` if given |
| Revoke (unlink) | Owner or manager (web) | ses_key | Existing permission checks |
| Favourites | The account itself | ses_key | Presence only for own computers |
| Unattended (existing) | Owner, from the web | ses_key + 2-step | Unchanged |

## 4. Test results (local, 2026-12-08)

Recorded in the PR description with the commands used. GitHub CI runs are cancelled to save Actions minutes, by the
owner's standing rule.

## 5. Blockers and open questions

1. **Connect adapter**. It needs a change in `aicountly/connect-aicountly`: capability-scoped tokens, a
   `remote_session` conversation type, expiry and an AV scan. It cannot be done from this repository.
2. **macOS**. Capture is `CGDisplayCreateImage`, which is deprecated. ScreenCaptureKit is needed before macOS 2.0
   can be a release target. It also needs a Mac to build and test on.
3. **Signing**. A signed Windows build needs the owner's separate approval, as before. Stage 1 is tested with an
   unsigned build.
4. **Who may ask to connect: decided 2026-12-09.** Anyone signed in to AICountly may ask by Remote ID; the person at
   the computer always decides, and the flood limit and flat "unavailable" answer still apply. Licensing (which
   plans may connect, and how many) is a later stage: it will gate `App\Domain\Access\RemoteAccessService::request()` before a
   request is created, without changing this flow. A company-only or trusted-accounts restriction is not planned
   for now.
5. **Old apps**. Requests to computers on pre-2.0 apps expire unanswered after 60 seconds. The release order below
   avoids advertising the feature before the 2.0 app is out.

## 6. Staged release plan

Every production step needs the owner's separate approval, and the release route check
(`AICOUNTLY_RELEASE_ROUTE` = `github`) must pass before every PR, merge and deploy.

| Stage | Contents | Release |
| --- | --- | --- |
| **1a. Backend** | This migration and the new routes. They are additive, so the current web and apps are unaffected. | Deploy to S01 (`run_ci_gate=false` by standing order). Run the migration. Check that `/devices/me` still serves old apps. |
| **1b. Desktop 2.0 beta** | Receive card, request dialog, Stop all, rename, Connect by ID card. | Unsigned build for the owner's test machines. Then a signed beta after approval, through the existing updater channel. |
| **1c. Web** | `/connect` page, saved computers, Remote ID and rename on Computers, `calling: false`. | Deploy the web **after** 1b is in testers' hands, so the "Connect by ID" link does not point at computers that cannot answer yet. |
| **2. Visual revamp** | The whole desktop shell and web portal in the 2.0 indigo/lavender identity, light and dark, with the original logos. Built from the handoff's CSS, without its mock logic. | Desktop and web together. **No toggle (decided 2026-12-09):** the owner tested stage 1 and found the old and new models side by side confusing, so 2.0 replaces the old shell outright. The desktop window has its own sidebar (Home, My devices, Favourites, Session history, Unattended access, Support, Settings) with native pages read with the device credential (`GET /devices/me/computers`, `/devices/me/favourites`, `/devices/me/history`); portal pages open inside it without the portal's own menus. Session codes (Get a code, Join with a code) moved under Support on both. |
| **3. Unattended 2.0** | Dedicated unattended password (Argon2id, device-held), trusted accounts and grants, permission profiles (view / control / files / reboot), the organisation request policy and block list, and per-request signalling rooms. | Backend first, then desktop, then web, as in stage 1. |
| **4. Native viewer** | A dedicated viewer window: multi-monitor switcher, quality presets, fullscreen, clipboard, marker, laser, annotations, whiteboard, reconnect. | Desktop beta. |
| **5. Connect integration** | The scoped Connect adapter (connect-aicountly), then Remote's in-session chat and files moved onto it. | Connect first, then Remote. |
| **6. macOS** | ScreenCaptureKit capture, then a notarised build. | Separate approval. |

**Rollback.** Stage 1 is additive.

* Backend: the previous release can be redeployed, and the new columns are ignored.
* Data: `down()` reverses the migration if it ever has to be removed, but that is not needed for a rollback.
* Desktop: rolling back means reinstalling the previous build.
* Web: redeploy the previous bundle.
