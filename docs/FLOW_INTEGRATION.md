# AICOUNTLY customer care: connecting from flow.aicountly.org

Owner's rule, 15 December 2026:

* A code from AICOUNTLY Remote's **Support** menu ("Get a code") is for **AICOUNTLY customer care only**.
  Customer care connect to it from **flow.aicountly.org**. Anybody with access to Flow may; nobody else
  may, not even another AICOUNTLY Remote user in the Remote app or on remote.aicountly.com.
* **"Join AICOUNTLY customer care"** (formerly "Help someone") is for when customer care want the customer
  to see the agent's own screen. It joins only a code customer care opened from Flow.
* People connect to each other by **Remote ID** (Home), **Contacts** and **Favourites**, as before.

Customer care agents sign in to Flow with Console SSO and need **no AICOUNTLY Remote account**. Flow's
server vouches for them with a key only Flow and Remote hold. Remote never asks who the agent is
beyond what Flow sends.

## Setting it up

1. Generate a key: `openssl rand -base64 48`.
2. Remote: `remote.flowServiceKey = <key>` in `backend/.env` (production and sandbox each have their own).
3. Flow: the same value in Flow's **server** `.env` (for example `REMOTE_FLOW_SERVICE_KEY`). It must never
   reach a browser, a bundle or a log.

Until the key is set, both endpoints answer `503 FLOW_NOT_CONFIGURED`, and no Support code can be joined
by anybody. `remote.codesForCustomerCareOnly = false` restores joining any code, as before.

## 1. Customer care joins a customer's code

The customer opens **Support → Get a code** in the Remote app (or on the web) and reads the nine digits to
the agent, or the agent sees them on the ticket. In Flow the agent presses **Connect with AICOUNTLY Remote**
and types the code. Flow's **server**:

```http
POST https://remote.aicountly.com/api/v1/remote/flow/join
X-Flow-Service-Key: <key>
Content-Type: application/json

{
  "code": "583 194 726",
  "agentName": "Priya",
  "agentEmail": "priya@aicountly.com",
  "agentReference": "ticket-4411",
  "agentIp": "198.51.100.20",
  "agentUserAgent": "Mozilla/5.0 …"
}
```

| Field | Required | Notes |
|---|---|---|
| `code` | yes | Nine digits, spaces allowed. |
| `agentName` | yes | Shown to the customer as "AICOUNTLY customer care · Priya". Up to 80 characters. |
| `agentEmail` | no | The agent's official address, kept on their seat for the record. Never shown to the customer. |
| `agentReference` | no | Flow's own id (ticket, agent), up to 64 characters, kept in the session's audit trail. |
| `agentIp` | no | The agent's browser address as Flow saw it, so the session's IP trail names the agent's address rather than Flow's server. |
| `agentUserAgent` | no | The agent's browser, likewise. |

`201`:

```json
{ "data": {
    "session": { "uuid": "…", "displayId": "RS-10042", "status": "JOIN_REQUESTED", … },
    "participant": { "uuid": "…", "role": "CUSTOMER_CARE", "displayName": "AICOUNTLY customer care · Priya", "status": "REQUESTED", … },
    "guestToken": "guest.…",
    "roomUrl": "https://remote.aicountly.com/room/<uuid>#cc=guest.…" } }
```

Flow opens **`roomUrl`** in the agent's browser (a new tab), straight away, and does not store it. The
credential is in the fragment, which no server or log sees, and Remote takes it out of the address when
the page opens. It lasts as long as the session.

In the room the agent waits until the customer **admits** them on their computer. They can then ask for
control, and the customer **allows or declines** it there. The customer can stop it at any time, and so can
the agent. Every step is in the session's audit trail and its IP addresses, under the agent's name.

Errors: `400 JOIN_CODE_INVALID` (not nine digits), `404 NOT_FOUND` (no such code, or the session has
ended; one answer for both), `400 CUSTOMER_CARE_OWN_SCREEN` (the code is customer care's own screen,
see 2), `401 FLOW_KEY_INVALID`, `503 FLOW_NOT_CONFIGURED`. Rate limit: 60 a minute.

## 2. "Join AICOUNTLY customer care": the agent shows their own screen

The agent opens AICOUNTLY Remote on their own computer, signed in with any AICOUNTLY account, and chooses
**Support → Get a code**. In Flow they press **Show my screen to the customer** and type that code. Flow's
**server**:

```http
POST https://remote.aicountly.com/api/v1/remote/flow/share
X-Flow-Service-Key: <key>
Content-Type: application/json

{ "code": "583 194 726", "agentReference": "ticket-4411" }
```

`200 {session}`. The agent gives the customer the code. The customer types it under **Support → Join
AICOUNTLY customer care**, and the agent admits them on their computer. Until Flow has called this, the
customer is refused with `403 CUSTOMER_CARE_ONLY`, like anybody else.

## What everybody else sees

`POST /join/code` (the Remote app and remote.aicountly.com) answers any code customer care did not open:

```
403 CUSTOMER_CARE_ONLY
This code is for AICOUNTLY customer care, who connect to it from flow.aicountly.org. To connect to
somebody, use their Remote ID, your Contacts or Favourites.
```

and records `SUPPORT_CODE_REFUSED` in that session, so the person whose code it is can see somebody tried.
