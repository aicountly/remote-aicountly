# Remote 2.0 — API contracts (stage 1)

These contracts are what the code in this branch actually serves. They are the source for
`backend/app/Config/Routes.php`, `web/src/services/api/remote.ts`, `crates/remote-core/src/api.rs` and the tests in
`backend/tests/Access/RemoteAccessTest.php`.

All routes are under `/v1/remote`. Responses use the existing envelope `{ "data": … }`, and errors use
`{ "error": { "code", "message" } }`. Field names are camelCase.

## Authentication

| Caller | Credential | Used for |
| --- | --- | --- |
| A person (web, or the portal inside the desktop app) | Portal `ses_key` Bearer, validated through my.aicountly.com | Connect by ID, cancel, favourites, the Computers list, rename from the web |
| The computer itself (the desktop app's native side) | `device.` token from Ed25519 proof of possession (900 s), scope `device.self` | Answering requests, the temporary password, access settings, stop all, rename from the computer |

The device credential never authorises a person-side call, and a person's ses_key never authorises a device call.
The desktop app does not need the person's token for anything the computer does on its own behalf.

## Remote ID

* Nine digits. The first is not zero (`^[1-9][0-9]{8}$`). It is shown in groups as `482 719 603`.
* It is allocated when the computer is registered (`RemoteIds::allocate`, random, checked unique). Every existing
  computer got one in the migration.
* It is **permanent** for that registration and unique across all rows, revoked ones included. A removed computer's
  ID is never handed to another computer.
* Input is normalised: spaces, dashes and dots are removed. Anything else is `400 INVALID_REMOTE_ID`.

## Person routes

### `POST /connect` — ask a computer by its Remote ID

Filters: `api-auth`, `rate-limit:remote-connect,20,60` (per person). The service also allows at most 6 requests per
minute to one computer, from anyone.

Request:

```json
{ "remoteId": "482 719 603", "mode": "CONTROL", "temporaryPassword": "ABCD-EFGH-JKMN" }
```

* `mode`: `VIEW` (default) or `CONTROL`. `CONTROL` only *asks* for control. The person at the computer grants it,
  or doesn't.
* `temporaryPassword`: optional. Dashes and spaces are ignored; it is compared case-insensitively.

`201 Created`:

```json
{
  "session": { "uuid": "…", "status": "…", "accessMode": "REQUEST", "hostDecision": "PENDING",
               "requestMethod": "APPROVAL", "requestExpiresAt": "2026-12-08T12:01:00+00:00", "…": "…" },
  "participant": { "uuid": "…", "status": "REQUESTED", "role": "VIEWER", "…": "…" },
  "controlAvailable": true,
  "deviceInvite": { "token": "…", "url": "wss://…/signal", "room": "device-<uuid>", "expiresAt": "…", "sessionUuid": "…" }
}
```

* The caller opens `/room/{session.uuid}` and waits there. The room already handles `REQUESTED` → `APPROVED` and
  `DENIED`.
* `deviceInvite` is optional. It lets the browser tell the computer to look now instead of at its next poll. It
  authorises nothing.
* The **same** caller asking the **same** computer again while a request is pending gets the same pending request
  back, so a double click does not create two.
* With a temporary password whose computer has *auto-accept* on, the request is accepted at once. In that case
  `hostDecision` is `ACCEPTED` and the participant is `APPROVED`.

Errors:

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_REMOTE_ID` | Not nine digits after normalising. |
| 409 | `COMPUTER_UNAVAILABLE` | **One answer for all of these:** no such ID, removed, suspended, offline, requests paused, policy forbids sharing the whole screen, or more than 6 requests a minute to that computer. |
| 403 | `INVALID_CREDENTIAL` | **One answer for all of these:** wrong, expired, used, revoked or locked password, and passwords switched off on that computer. |
| 429 | `RATE_LIMITED` | The per-person route limit. |

### `POST /connect/{sessionUuid}/cancel`

Only a participant of that request may call it. It sets `hostDecision = CANCELLED` and ends the session with
`REQUEST_CANCELLED`. Returns `200 { "session": … }`. Errors: `404` if the caller is not a participant, `409
REQUEST_NOT_PENDING` if the request has already been answered.

### Favourites (saved Remote IDs)

| Route | Body | Returns |
| --- | --- | --- |
| `GET /favourites` | — | `200 { "favourites": Favourite[] }`, pinned first, at most 200 |
| `POST /favourites` | `{ "remoteId", "label"? }` | `201 { "favourite" }`. Saving an ID already saved updates and pins it. |
| `PATCH /favourites/{uuid}` | `{ "label"?, "pinned"? }` | `200 { "favourite" }` |
| `DELETE /favourites/{uuid}` | — | `204` |

```json
{ "uuid": "…", "remoteId": "482 719 603", "label": "Office PC", "pinned": true,
  "ownComputer": true, "presence": "ONLINE", "deviceName": "WS-01", "operatingSystem": "Windows",
  "unattendedAccessEnabled": false, "deviceUuid": "…", "createdAt": "…", "updatedAt": "…" }
```

**Privacy rule:** `presence`, `deviceName`, `operatingSystem` and `deviceUuid` are filled in **only** when the saved
ID is one of the caller's own active computers. For anyone else's ID, `presence` is `UNKNOWN` and the rest are
`null`, so saving an ID never reveals whether that computer exists or is online.

Errors: `400 INVALID_REMOTE_ID`, `400 FAVOURITE_LABEL_REQUIRED`, `400 INVALID_PINNED`, `404`,
`409 FAVOURITE_LIMIT_REACHED`.

### Computers list and rename (existing routes, extended)

* `GET /devices?q=…&linked=1`. `q` matches the name (case-insensitive) or, when it is all digits, the start of the
  Remote ID. `linked=1` hides removed computers.
* Every device in a response now carries `remoteId` (grouped) and `nameVersion`.
* `PATCH /devices/{uuid}` accepts `{ "deviceName", "expectedNameVersion"? }`. When `expectedNameVersion` is not the
  current version, it returns `409 DEVICE_NAME_CHANGED` with the current `deviceName` and `nameVersion`, and does not
  overwrite. Every rename increments `nameVersion`.

## Device routes (the computer, `device-auth:device.self`)

### `GET /devices/me` (extended)

```json
{
  "pendingSessions": [ { "uuid": "…", "accessMode": "REQUEST", "…": "…" } ],
  "incomingRequests": [
    { "sessionUuid": "…", "participantUuid": "…", "requesterName": "Asha Rao", "requesterVerified": true,
      "companyName": "Northwind", "method": "APPROVAL", "requestedControl": true,
      "expiresAt": "…", "createdAt": "…" }
  ],
  "access": {
    "incomingRequestsEnabled": true, "incomingStoppedAt": null,
    "temporaryPassword": { "enabled": true, "autoAccept": false, "allowControl": true, "live": true, "expiresAt": "…" }
  },
  "device": { "remoteId": "482 719 603", "nameVersion": 1, "…": "…" }
}
```

* `pendingSessions` now also contains **accepted** REQUEST sessions, alongside unattended ones. The app hosts them
  natively, with `unattended = false`, so the attended banner and stop controls show.
* `incomingRequests` contains only requests that are still `PENDING` and not expired. Overdue requests are marked
  `EXPIRED` as this is read.
* `requesterName` is the name on the requester's AICountly account, as the identity service vouched for it. It is
  not text the requester typed.

### Answering

| Route | Body | Effect |
| --- | --- | --- |
| `POST /devices/me/requests/{sessionUuid}/accept` | `{ "allowControl": bool }` | `PENDING → ACCEPTED`. Requester `APPROVED`. Control `GRANTED` only if it was requested **and** `allowControl` **and** policy allows it. |
| `POST /devices/me/requests/{sessionUuid}/decline` | — | `PENDING → DECLINED`. Requester `DENIED`. Session closed. |

Both accept/decline routes return `200 { "session" }`, have a rate limit of 30/60 s, and return
`409 REQUEST_NOT_PENDING` once the request has been answered, expired or cancelled. The state change is a guarded
`UPDATE … WHERE host_decision = 'PENDING'`, so two answers cannot both succeed.

### Temporary password

`POST /devices/me/temporary-password` returns `200 { "temporaryPassword": { "password", "formatted", "expiresAt" } }`.

* 12 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, which is about 59 bits of entropy. It is shown as
  `XXXX-XXXX-XXXX`.
* Valid for 15 minutes and **single use**: redeeming it is an atomic `UPDATE … SET used_at = NOW() … RETURNING id`.
* Only one can be live per computer (partial unique index). Issuing a new one revokes the old one in the same
  transaction.
* Stored as HMAC-SHA256 keyed with `HKDF(signallingSecret, "aicountly-remote/temporary-password/v1")` and bound to
  the device uuid. The plaintext is returned **once**, to the device, and is never stored or logged.
* After 5 wrong attempts it is revoked (`TOO_MANY_ATTEMPTS`), and the computer issues a new one.
* Returns `409 TEMPORARY_PASSWORD_DISABLED` when passwords are switched off. Rate limit 20/60 s.

### Access settings

`PATCH /devices/me/access` with any of these booleans:

```json
{ "incomingRequestsEnabled": true, "temporaryPasswordEnabled": true,
  "temporaryPasswordAutoAccept": false, "temporaryPasswordAllowControl": true }
```

Any non-boolean value returns `400 INVALID_ACCESS_SETTING`. Switching passwords off revokes the live one. The
response is `200 { "access" }`, and each change is audited (`DEVICE_ACCESS_SETTINGS_CHANGED`).

### Stop all incoming access

`POST /devices/me/stop-all` returns `200 { "endedSessions": n, "access": … }`. It:

* ends every live session hosted by this computer;
* declines every pending request;
* turns off incoming requests and unattended access;
* revokes the temporary password; and
* records `INCOMING_ACCESS_STOPPED` with severity `security`.

The app stops capture and input locally **before** calling this, so stopping does not depend on the network.

### Rename from the computer

`PATCH /devices/me` with `{ "deviceName", "expectedNameVersion"? }` returns `200 { "device" }`. It follows the same
`409 DEVICE_NAME_CHANGED` rule as the web.

## Revocation (`POST /devices/{uuid}/revoke`, existing; extended)

In one transaction, revoking a computer now also revokes its live temporary password. After commit it closes every
live session and pending request for that computer (`SESSION_ENDED_DEVICE_REVOKED`). The device credential stops
working immediately, as before.

## Audit events added

`REMOTE_ACCESS_REQUESTED`, `REMOTE_ACCESS_ACCEPTED`, `REMOTE_ACCESS_DECLINED`, `REMOTE_ACCESS_EXPIRED`,
`REMOTE_ACCESS_CANCELLED`, `TEMPORARY_PASSWORD_ROTATED`, `TEMPORARY_PASSWORD_REJECTED` (severity `security`),
`DEVICE_ACCESS_SETTINGS_CHANGED`, `INCOMING_ACCESS_STOPPED` (severity `security`), `SESSION_ENDED_DEVICE_REVOKED`.

## Database (migration `2026-12-08-000100_AddRemoteAccessDirectory`)

* `remote_devices` gets these columns:
  * `remote_id CHAR(9)`: CHECK, unique index, backfilled.
  * `incoming_requests_enabled` (default TRUE), `temporary_password_enabled` (TRUE),
    `temporary_password_auto_accept` (FALSE), `temporary_password_allow_control` (TRUE).
  * `incoming_stopped_at`, `name_version` (default 1).
* `remote_sessions` changes:
  * `access_mode` now allows `REQUEST`.
  * New columns: `host_decision`, `host_decided_at`, `request_expires_at`, `request_method`, `requested_control`.
  * CHECK `request_shape`: a REQUEST row must have a device, a decision and a method.
  * New partial index on `(device_id, host_decision)`.
* New table `remote_device_access_credentials`: hashed temporary passwords, attempt counter, expiry, use and
  revocation. Partial unique index allows one live password per computer.
* New table `remote_favourites`: `(user_id, remote_id)` unique, `label` up to 80 characters, `pinned`.
* `down()` reverses all of it. It converts any `REQUEST` sessions to `ATTENDED` first, so the old CHECK can be
  restored.

The migration only adds columns, tables and indexes. It drops nothing, rewrites no existing data beyond the
`remote_id` backfill, and needs no downtime.

## Added 12 Dec 2026

### Contacts (`api-auth`, signed-in people only)

Remote keeps no contacts. These routes ask AICOUNTLY Contacts with the caller's own session; when Contacts
cannot answer they return `503 CONTACTS_UNAVAILABLE`, never 401.

* `GET /contacts?q=&page=&perPage=` returns `contacts[] {id, displayName, organisationName, emails[], phones[],
  remoteUser}` with paging in `meta`.
* `GET /contacts/{id}/computers` returns `computers[] {remoteId, name, operatingSystem, online,
  acceptingRequests, available}` and `reason` (`null`, `NO_SHARED_SESSION` or `YOURSELF`). A contact's computers
  are listed only after a session together. "Not a Remote user" and "no session yet" give the same reason.
* `POST /contacts/sync` adds the people from the caller's sessions of the last 30 days to the caller's Contacts,
  at most 10 per call, and returns `{added, linked, skipped, remaining}`. Support sessions are left out.
* Migration `2026-12-12-000100_CreateRemoteContactLinks`: `remote_contact_links(user_id, peer_user_id,
  contact_id)`. It holds no names, e-mail addresses or phone numbers.
* Setting `remote.contactsBase` (defaults to production Contacts; the sandbox must set its own).

### One Remote ID per computer

* `POST /devices/enrol` and `POST /desktop-signin/start` accept `machineId` (64 lowercase hex: a hash of the
  operating system's machine identifier, never the identifier itself). A new key from the same owner, the same
  `machineId` and the same host name takes over the earlier row and its Remote ID (audit `DEVICE_UPDATED`,
  reason `REINSTALLED`). Unattended access is switched off by it. A computer that is online now, or revoked,
  is never taken over.
* `POST /devices/enrol` accepts `deviceProof`, the computer's own device credential. With it, a personal
  computer moves to the person who signs in on it (reason `OWNER_CHANGED`); unattended access is switched off.
* Migration `2026-12-12-000090_BindADeviceToItsMachine`: `remote_devices.machine_id`.

### History

* `GET /devices/me/history` also returns `outgoing[]`: sessions the computer's owner joined on other computers
  (`role: CONNECTED`).
