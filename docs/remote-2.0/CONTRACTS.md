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
* With `unattendedKey` instead of `temporaryPassword`, the request is accepted at once and `requestMethod` is
  `UNATTENDED_GRANT`. See *Unattended access for somebody else* below. Sending both is refused.
* With a temporary password whose computer has *auto-accept* on, the request is accepted at once. In that case
  `hostDecision` is `ACCEPTED` and the participant is `APPROVED`.

Errors:

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_REMOTE_ID` | Not nine digits after normalising. |
| 400 | `ONE_PASSWORD_ONLY` | Both passwords were sent. |
| 403 | `UNATTENDED_EXPIRED` | The key is real and its 90 days are over: ask to renew. |
| 403 | `TWO_STEP_SETUP_REQUIRED`, `TWO_STEP_REQUIRED` | Unattended key only: the caller has not passed two-step verification. Checked before the ID is looked at. |
| 409 | `COMPUTER_UNAVAILABLE` | **One answer for all of these:** no such ID, removed, suspended, offline, requests paused, policy forbids sharing the whole screen, or more than 6 requests a minute to that computer. |
| 403 | `INVALID_CREDENTIAL` | **One answer for all of these:** wrong, expired, used, revoked or locked password, and passwords switched off on that computer. For an unattended key also: another person's or computer's, not accepted yet, ended, unattended access off or no longer allowed, and a company computer whose caller the company does not let connect unattended. |
| 429 | `RATE_LIMITED` | The per-person route limit. |

### `POST /connect/{sessionUuid}/cancel`

Only a participant of that request may call it. It sets `hostDecision = CANCELLED` and ends the session with
`REQUEST_CANCELLED`. Returns `200 { "session": … }`. Errors: `404` if the caller is not a participant, `409
REQUEST_NOT_PENDING` if the request has already been answered.

### Favourites (saved Remote IDs)

| Route | Body | Returns |
| --- | --- | --- |
| `GET /favourites` | — | `200 { "favourites": Favourite[] }`, pinned first, at most 200 |
| `POST /favourites` | `{ "remoteId", "label"?, "unattended"? }` | `201 { "favourite" }`. Saving an ID already saved updates and pins it. |
| `PATCH /favourites/{uuid}` | `{ "label"?, "pinned"?, "unattended"? }` | `200 { "favourite" }` |
| `DELETE /favourites/{uuid}` | — | `204` |

```json
{ "uuid": "…", "remoteId": "482 719 603", "label": "Office PC", "pinned": true,
  "ownComputer": true, "presence": "ONLINE", "deviceName": "WS-01", "operatingSystem": "Windows",
  "unattended": false,
  "unattendedAccessEnabled": false, "deviceUuid": "…", "createdAt": "…", "updatedAt": "…" }
```

`unattended` is the person's own note that nobody sits at that computer, so Connect puts unattended access
first. It opens nothing, and is not checked against the computer.

**Privacy rule:** `presence`, `deviceName`, `operatingSystem` and `deviceUuid` are filled in **only** when the saved
ID is one of the caller's own active computers. For anyone else's ID, `presence` is `UNKNOWN` and the rest are
`null`, so saving an ID never reveals whether that computer exists or is online.

Errors: `400 INVALID_REMOTE_ID`, `400 FAVOURITE_LABEL_REQUIRED`, `400 INVALID_PINNED`, `400 INVALID_UNATTENDED`, `404`,
`409 FAVOURITE_LIMIT_REACHED`.

### Computers list and rename (existing routes, extended)

* `GET /devices?q=…&linked=1`. `q` matches the name (case-insensitive) or, when it is all digits, the start of the
  Remote ID. `linked=1` hides removed computers.
* Every device in a response now carries `remoteId` (grouped) and `nameVersion`.
* `PATCH /devices/{uuid}` accepts `{ "deviceName", "expectedNameVersion"? }`. When `expectedNameVersion` is not the
  current version, it returns `409 DEVICE_NAME_CHANGED` with the current `deviceName` and `nameVersion`, and does not
  overwrite. Every rename increments `nameVersion`.

### Unattended access for somebody else

Somebody asks, the computer's owner accepts, and for 90 days that person can connect with nobody there. No password is
chosen or told. (A password set by the owner did this for a few hours on 12 December 2026; its routes are gone.)

| Route | Body | Returns |
| --- | --- | --- |
| `POST /unattended-access` | `{ "remoteId", "key"? }` | `201 { "access", "key" }`. Asks; with the `key` held already, asks to renew that access. Rate limit 10/60 s. |
| `GET /unattended-access` | — | `200 { "access": [...] }`: what the caller asked for. `state` is `WAITING`, `ACTIVE`, `EXPIRED`, `DECLINED` or `ENDED`; `waiting` is also true while a renewal of active access waits. |
| `DELETE /unattended-access/{uuid}` | — | `200`; the caller gives it up, or takes the request back. Never waits for two-step. |
| `GET /devices/{uuid}/unattended/people` | — | `200 { "people": [...] }`: who waits and who can connect, with `name` and `email` of their AICOUNTLY account. |
| `POST /devices/{uuid}/unattended/people/{access}/accept` | `{ "confirm": true }` | `200 { "people" }`; 90 days from now, first time or renewal. |
| `POST /devices/{uuid}/unattended/people/{access}/decline` | — | `200 { "people" }`. Declining a renewal leaves what was accepted to run its course. |
| `DELETE /devices/{uuid}/unattended/people/{access}` | — | `200 { "people" }`; ends it. Never waits for two-step. |

* The server makes the `key` (256 random bits), tells it once in the answer to asking, and keeps only its SHA-256. The
  client keeps it in that browser or app, so access is one person on one computer. A key needs the account it was given
  to, with two-step verification passed, every time it is used.
* Asking needs unattended access to be on at that computer. Off, paused, unknown Remote ID, a company that does not
  allow the caller, or ten requests waiting already: all `409 UNATTENDED_NOT_AVAILABLE`. The owner's own computer:
  `409 UNATTENDED_OWN_COMPUTER`.
* Accepting needs what switching unattended access on needs: standing over the computer, the policy, the permission, a
  fresh two-step code and `confirm`. A request waits 7 days (`409 UNATTENDED_REQUEST_GONE` after that).
* Switching unattended access off by any route (owner, computer, stop-all, suspending, removing, re-enrolling under a
  new key or owner) closes the computer to everybody at once. Switching it on again ends all earlier access.
* Connecting grants control if it was asked for and policy allows it (on an organisation's computer, also for the
  caller: without `remote.control.request` they only see the screen), and records `UNATTENDED_SESSION_STARTED` rather
  than `REMOTE_ACCESS_ACCEPTED`. In `GET /devices/me` the session's `accessMode` is `UNATTENDED`, so the app shows the
  unattended banner and applies that computer's unattended setting for administrator prompts and the lock screen.
* Ending access stops new connections; it does not close a session that is open.
* Devices in `GET /devices` and `GET /devices/me` carry `unattendedWaiting` and `unattendedPeople`, two counts.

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
`DEVICE_ACCESS_SETTINGS_CHANGED`, `INCOMING_ACCESS_STOPPED` (severity `security`), `SESSION_ENDED_DEVICE_REVOKED`,
`UNATTENDED_ACCESS_REQUESTED`, `UNATTENDED_ACCESS_GRANTED`, `UNATTENDED_ACCESS_DECLINED`, `UNATTENDED_ACCESS_ENDED`,
`UNATTENDED_ACCESS_REFUSED` (all five `security`).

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

#### Contact card, edit, merge and removing old computers (same day, `api-auth`)

An edit or a merge is made in AICountly Contacts, live, with the caller's own session. Remote keeps no copy.
Contacts decides whose contact it is: somebody else's contact id is `404 NOT_FOUND`.

* `GET /contacts/{id}` returns `contact {id, displayName, organisationName, emails[], phones[], remoteUser, note,
  version}`. Calls Contacts `GET /contacts/{id}`.
* `PATCH /contacts/{id}` takes any of `displayName`, `organisationName`, `emails[]`, `phones[]`, `note`, and
  `expectedVersion`. Only the keys sent change; an empty `organisationName` or `note` clears it. Returns
  `contact` as above. Calls Contacts `PATCH /contacts/{id}` with `{displayName, organizationName, emails
  [{value, label}], phones [{value, label}], note}` and `If-Match: W/"<expectedVersion>"`. An address or number
  Contacts already holds is sent back with its label; a list that did not change is not sent.
* `POST /contacts/merge` takes `{into, from}` and returns `{contact, mergedId}`. `into` stays; `from` is merged
  into it. Calls Contacts `POST /contacts/merge {into, from}`. A `remote_contact_links` row that named `from`
  is repointed to `into`. Merging several is one call per contact that goes.
* Errors of the three above: `400 VALIDATION_FAILED` (Remote's own shape check, `details.fields`),
  `400 CONTACT_NOT_ACCEPTED` (Contacts refused the values, `details.fields` as Contacts named them),
  `409 CONTACT_CHANGED` (Contacts 412: changed since `expectedVersion`), `409 CONTACT_MERGED`,
  `409 CONTACT_SHARED` (shared with an organisation), `409 CONTACT_ARCHIVED`, `409 CONTACT_MERGE_CONFLICT`
  (two different AICountly users), `409 CONTACT_CONFLICT` (any other 409), `403 CONTACT_NOT_ALLOWED`,
  `404 NOT_FOUND`, `503 CONTACTS_UNAVAILABLE` (everything else, a Contacts 401 included).
* `GET /contacts/{id}/computers` also returns `removed[]`, the computers the caller took off their own list
  (same fields as `computers[]`). They are no longer in `computers[]`.
* `POST /contacts/{id}/computers/remove` and `POST /contacts/{id}/computers/restore` take `{remoteIds: []}`
  (1 to 200) and return the same body as `GET /contacts/{id}/computers`. They change only the caller's own
  list. The computers stay registered to their owner and stay on everybody else's list. A Remote ID that is
  not on that contact's list for the caller is `404 NOT_FOUND` and changes nothing, so the routes cannot be
  used to ask whether a Remote ID exists. The caller's own card has no list (`YOURSELF`), so it is 404 too.
* Migration `2026-12-12-000120_CreateRemoteContactHiddenComputers`: `remote_contact_hidden_computers(user_id,
  device_id, created_at)`, primary key `(user_id, device_id)`.
* Rate limits: `contacts-write` 30 a minute (edit, merge), `contacts-computers-hide` 60 a minute.
* The Contacts PHP client vendored here (1.3.0) has no merge method. `ContactsClient::mergeContacts()` sends
  the request through that client's own sender until the client publishes one.
* Saving a contact's computer as a favourite uses the existing `POST /favourites {remoteId, label}`. No new
  route or storage.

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

### How a session ended, Connect again, and session addresses (12 Dec 2026)

#### What is recorded when a session ends

Migration `2026-12-12-000130_RecordHowASessionEnded` adds two nullable columns to `remote_sessions`
(`ADD COLUMN IF NOT EXISTS`, nothing back-filled):

* `end_cause VARCHAR(40)`: a short machine code, written at the moment the session ends.
* `end_detail VARCHAR(500)`: an optional sentence for a person, saying what failed and when.

`end_reason` and `ended_by_user_id` are unchanged. `end_reason` says what closed the session; `end_cause` says
whether that was a normal finish or a fault. The cause is also in the metadata of the `SESSION_ENDED` /
`SESSION_EXPIRED` event (`cause`).

| `end_cause` | Written when |
|---|---|
| `ENDED_BY_USER` | Somebody pressed End (`POST /sessions/{uuid}/end`, `POST /devices/me/sessions/{uuid}/end`). |
| `CONNECTION_LOST` | End was pressed, or the time limit was reached, while a connection in the session was down: a browser in it had reported `INTERRUPTED` and not `CONNECTED` since, or a joined browser had sent no presence for 120 seconds without leaving. Also when a client ends with `reason: "CONNECTION_LOST"`. Only for a session that had started. |
| `ERROR` | A client ends with `reason: "ERROR"` and a `detail`. Also shown for any session in status `FAILED`. |
| `TIME_LIMIT` | The session reached `expires_at` with no connection down. |
| `REQUEST_DECLINED` | The computer declined a request by Remote ID. |
| `REQUEST_EXPIRED` | Nobody at the computer answered the request before it expired. |
| `REQUEST_CANCELLED` | The person who asked withdrew the request. |
| `STOPPED_BY_OWNER` | `POST /devices/me/stop-all` (`end_reason` `INCOMING_ACCESS_STOPPED`). |
| `COMPUTER_REMOVED` | The computer was removed or signed out (`end_reason` `DEVICE_REVOKED`). |
| `SUPPORT_CANCELLED` | The support request was cancelled. |

`POST /sessions/{uuid}/end` takes an optional `detail` (up to 500 characters, stored as one line) beside the
existing `reason`. Who pressed End is recorded whatever the cause.

A session that ended before this migration has no `end_cause`. It is read from its `end_reason`, which is a
fact. Whether its connection had dropped was never recorded and is not guessed: such a row reads as ended by a
person or by its time limit, and a row with no known reason reads as `NOT_RECORDED`.

#### `outcome` on every session

`GET /sessions/history`, `GET /sessions/{uuid}` and every other response that carries a session now include:

```json
"outcome": { "code": "CONNECTION_LOST", "label": "Connection dropped", "fault": true,
             "detail": "The connection was interrupted (reported by Arjun at 12 Dec 2026, 10:41 UTC) and had not come back when the session ended.",
             "at": "2026-12-12T10:42:00+00:00" }
```

`label` is the wording to show. `fault` is true only for `CONNECTION_LOST` and `ERROR`, and only then is
`detail` set. `at` is when the session ended.

| `outcome.code` | `label` |
|---|---|
| `IN_PROGRESS` | In progress |
| `ENDED_BY_YOU` | Ended by you (`end_cause` `ENDED_BY_USER`, ended by the person reading) |
| `ENDED_BY_OTHER` | Ended by the other person (`ENDED_BY_USER`, ended by somebody else) |
| `ENDED_BY_USER` | Ended by a participant (no reader is known, as in `POST /remote/connect`) |
| `CONNECTION_LOST` | Connection dropped |
| `ERROR` | Ended by an error |
| `TIME_LIMIT` | Reached its time limit |
| `REQUEST_DECLINED` | Declined |
| `REQUEST_EXPIRED` | Not answered (request expired) |
| `REQUEST_CANCELLED` | Request withdrawn |
| `STOPPED_BY_OWNER` | Stopped by the computer's owner |
| `COMPUTER_REMOVED` | Ended because the computer was removed |
| `SUPPORT_CANCELLED` | Support request cancelled |
| `NOT_RECORDED` | Ended (cause not recorded) |

`GET /devices/me/history` and `GET /devices/{uuid}/history` add the same `outcome` to each entry of `sessions[]`
and `outgoing[]`; "you" there is the computer's owner. Every earlier field is unchanged.

#### Connect again

`GET /sessions/{uuid}` adds `reconnect`, for the signed-in person who connected to a computer in that session,
while that computer is still registered. Otherwise it is `null` (a session joined by a code, a guest, the host).

* `{ "kind": "REMOTE_ID", "remoteId": "482 719 603", "mode": "CONTROL" | "VIEW", "computerName" }` for a session
  made by Remote ID. The web opens `/connect?remoteId=…&mode=…&go=1`, which calls `POST /remote/connect`.
* `{ "kind": "OWN_COMPUTER", "deviceUuid", "computerName" }` for a session the caller started on their own
  computer with nobody at it. The web opens `/connect/{deviceUuid}`, which calls `POST /devices/{uuid}/connect`.

`reconnect` connects nothing. Both are the ordinary connect calls: the computer is asked again, or its
unattended rules and two-step check apply again, exactly as for a first connection. A temporary password is not
kept, so a session first made with one is asked for by approval.

#### `GET /sessions/{uuid}/addresses` (`api-auth`)

The network addresses involved in one session, and whose each is.

```json
{ "sessionUuid": "…",
  "addresses": [
    { "kind": "COMPUTER", "name": "Office PC", "ownerName": "Meera", "isYou": false, "isYours": false,
      "tookPart": true, "ip": "203.0.113.9", "source": "JOIN" },
    { "kind": "PERSON", "name": "Arjun", "ownerName": null, "isYou": true, "isYours": false,
      "tookPart": true, "ip": "198.51.100.7", "source": "JOIN" } ],
  "notRecorded": 0, "note": null }
```

* Allowed for the session's owner, the person who started it, anybody admitted to it, and the owner of the
  computer it was with. Anybody else gets `404 NOT_FOUND`, the same as for a session that does not exist.
  Organisation-wide history (`remote.session.history.company`) does not open it. Guests and device credentials
  cannot call it.
* `kind` is `PERSON`, `GUEST`, `COMPUTER` or `CONTROL_APP`. `name` is never an e-mail address.
* `source` `JOIN` is `remote_participants.ip`. It is now also kept for the person asking by Remote ID
  (`POST /remote/connect`), for the person connecting to their own computer, and for the computer when its app
  joins (`POST /devices/me/sessions/{uuid}/join`).
* `source` `ACTIVITY` is used for a person whose seat has no address: the address on the first entry that person
  made about their own seat in the session's security record. A computer's address is never taken from there.
* `ip` is `null`, and counted in `notRecorded`, when nothing was stored. That is the case for the computer in
  every session from before this change, for a control companion app, and for anybody who never connected.
  `note` then says so.
* The session list itself still carries no addresses.

#### `GET /devices/me/sessions/{uuid}/record` (`device-auth:device.self`, manage scope) — 15 Dec 2026

The same as `GET /sessions/{uuid}/addresses`, for the desktop app's Session history, plus the session's
timeline: `{sessionUuid, addresses, notRecorded, note, events}`. `events[]` is what
`GET /sessions/{uuid}/events` returns (`eventType`, `actorType`, `actorName`, `metadata`, `occurredAt`),
oldest first.

* Read as the calling computer's owner: allowed for a session that person started, owns, was admitted to,
  or one with a computer of theirs. Anything else, a computer with no owner included, is `404 NOT_FOUND`,
  the same as for a session that does not exist.
* `isYou` and `isYours` are about the computer's owner. Rate-limited to 60 a minute per computer.

### AICOUNTLY customer care from flow.aicountly.org (15 Dec 2026)

`POST /flow/join` and `POST /flow/share` (Flow's server only, `X-Flow-Service-Key`), the `CUSTOMER_CARE`
participant role, `#cc=` on `/room/{uuid}`, and `POST /join/code` answering `403 CUSTOMER_CARE_ONLY` for any
code customer care did not open: see `docs/FLOW_INTEGRATION.md`. `GET /sessions/{uuid}/addresses` and
`/devices/me/sessions/{uuid}/record` add the address kind `CUSTOMER_CARE`. `GET /sessions/{uuid}/control`,
`POST …/control/request` and `…/control/revoke` accept a customer care guest credential.

### The desktop app's account menu (12 Dec 2026)

`GET /v1/remote/devices/me/owner` (`device-auth:device.self`) answers `{owner}`: the person the
calling computer is registered to, or `null` for a computer with no owner.

```
owner: { name, email, custId, mobileMasked, photo: { contentType, base64 } | null }
```

- `custId` is the person's AICountly id, the same value the web account menu shows.
- `mobileMasked` is stored and sent already masked (`+91••••••••10`); the number itself is never
  kept by Remote. `photo` is a copy of the portal's profile photo, at most 512 KB, of type
  `image/png`, `image/jpeg`, `image/webp` or `image/gif`.
- Both are a snapshot (`remote_identities.mobile_masked`, `remote_identity_photos`; migration
  `2026-12-12-000110_KeepAnAccountCard`), refreshed with the person's own portal session at the
  moment their name and e-mail are refreshed (at most every six hours while they use Remote on the
  web). A failure there never fails a sign-in. Until the first refresh both are `null`.
- Nothing in the request names a person: the computer can only ask about its own owner.
