<?php

declare(strict_types=1);

use CodeIgniter\Router\RouteCollection;

/**
 * AICOUNTLY Remote API routes.
 *
 * Auto-routing is off (see Config\Routing), so a controller method is reachable
 * only if it is named here — which means an endpoint cannot be exposed by
 * accident, and the filter attached to it cannot be skipped by reaching the
 * method another way.
 *
 * Two groups exist:
 *   * the legacy auth surface (`/health`, `/global/*`, `/session`), kept
 *     byte-compatible with the API this replaces so sign-in keeps working,
 *     and the Manage company-registry relay (`/manage/v1/*`);
 *   * the product API under `/v1/remote`.
 *
 * Filters, per route:
 *   `api-auth`         a signed-in AICOUNTLY user
 *   `api-auth:guest`   …or a guest holding a one-time session token
 *   `api-auth:optional` anonymous permitted
 *   `api-auth:allow-unverified` a signed-in user whose browser has not yet
 *                      passed two-step verification. Every other signed-in
 *                      route refuses such a caller with TWO_STEP_REQUIRED
 *                      (ApiAuthFilter), so this is the whole list of
 *                      exemptions: the two-step routes, bootstrap, the
 *                      legacy sign-in check, and switching unattended access
 *                      off
 *   `device-auth`      an enrolled device holding a short-lived credential it
 *                      obtained by proving possession of its private key; the
 *                      argument names the scope the route needs
 *   `remote-context`   verify and consume a launch context, when present
 *   `rate-limit:name,capacity,seconds`
 *
 * @var RouteCollection $routes
 */

// ---------------------------------------------------------------------------
// Health and portal auth relay (unchanged from the previous API)
// ---------------------------------------------------------------------------

$routes->get('/', 'HealthController::index');
$routes->get('health', 'HealthController::index');

// The relay is an allowlist inside the controller; the wildcard here only
// routes, it does not authorise. See PortalRelayController.
$routes->match(['get', 'post'], 'global/(:segment)', 'PortalRelayController::relay/$1', [
    'filter' => 'rate-limit:portal-relay,30,60',
]);
$routes->match(['get', 'post'], 'global/(:segment)/(:segment)', 'PortalRelayController::relay/$1/$2', [
    'filter' => 'rate-limit:portal-relay,30,60',
]);

// The legacy "am I signed in" check (docs/auth/AICOUNTLY_AUTH_WORKFLOW.md): it answers with nothing
// but the name and uuid the portal session already reveals, and it is how a sign-in is verified end to
// end, so it does not wait for two-step verification.
$routes->get('session', 'PortalRelayController::whoami', ['filter' => 'api-auth:allow-unverified']);

// Manage's company registry for the shared company-access screens, relayed so the browser never
// calls manage.aicountly.com (production hosting can answer that with a challenge page carrying no
// CORS headers). The allow-list — exactly the shared client's calls, method by method — is inside
// ManageRegistryRelay; the wildcard here only routes. No `api-auth`: Manage checks the person's own
// ses_key on every call, and the relay grants nothing.
$routes->match(['get', 'post', 'put', 'patch', 'delete'], 'manage/v1/(:any)', 'ManageRegistryController::relay/$1');

// ---------------------------------------------------------------------------
// Manage's company lifecycle (lib/company-lifecycle, docs/COMPANY_LIFECYCLE.md)
//
// A machine route with no filter: no session, no company context, no rate limit — the HMAC over the
// raw body (LIFECYCLE_WEBHOOK_SECRET) is its only credential.
// ---------------------------------------------------------------------------

$routes->post('internal/manage/company-lifecycle', 'Api\CompanyLifecycleController::receive');
// --- estate maintenance endpoint: Console switches this site into or out of maintenance (estate kit).
// Written relative to the default controller namespace (App\Controllers), like every other handler here.
// Its only credential is CONSOLE_CONTROL_KEY, checked inside the handler itself — no
// session and no capability, because it has to answer while the site is in maintenance.
$routes->post('internal/maintenance', 'Internal\MaintenanceController::index');
$routes->get('internal/maintenance', 'Internal\MaintenanceController::index');

// ---------------------------------------------------------------------------
// Remote API v1
// ---------------------------------------------------------------------------

$routes->group('v1/remote', ['namespace' => 'App\Controllers\Api\V1'], static function (RouteCollection $routes): void {
    // --- Bootstrap and policy ---------------------------------------------
    // Allowed before two-step verification so the web can learn it has to ask —
    // and it then answers with who the person is and nothing of their data
    // (BootstrapController).
    $routes->get('bootstrap', 'BootstrapController::index', [
        'filter' => ['api-auth:allow-unverified', 'remote-context'],
    ]);
    $routes->get('policy/effective', 'BootstrapController::effectivePolicy', ['filter' => 'api-auth']);

    // --- estate analytics: the browser's only destination (analytics-aicountly sdk/php).
    // `api-auth` alone. `remote-context` used to be here so the controller could read a company
    // from the verified launch context, and no company is recorded any more — organisations have
    // been wiped from Remote, so estate analytics is always user-wise — which leaves the filter
    // nothing to contribute here. It would also be the only thing on this route able to answer
    // something other than 204: a malformed or replayed X-Remote-Context fails the request in
    // SourceContextFilter, and a beacon must never see that. The controller's events are all
    // 'customer': Remote is still a support tool, but analytics draws no staff/customer line.
    // Answers 204 on every path by design, so nothing about its status says whether a session
    // was real.
    $routes->post('analytics/collect', 'AnalyticsCollectController::collect', [
        'filter' => ['api-auth'],
    ]);

    // --- Two-step verification (docs/SECURITY.md) ---------------------------
    //
    // Remote's own second step, on top of the portal sign-in. Each route acts on
    // the caller's own account and nothing in a path or a body names a person,
    // so there is nobody else's to reach. All of them are reachable before this
    // browser has passed the step — they are how it passes — and each guards
    // itself: verifying and switching off need a code, new recovery codes need a
    // recent verification. Codes are guessed against a per-person lockout as
    // well as these per-address limits.
    $routes->get('me/two-step', 'TwoStepController::show', ['filter' => 'api-auth:allow-unverified']);
    $routes->post('me/two-step/enrol', 'TwoStepController::enrol', [
        'filter' => ['api-auth:allow-unverified', 'rate-limit:two-step-enrol,10,60'],
    ]);
    $routes->post('me/two-step/confirm', 'TwoStepController::confirm', [
        'filter' => ['api-auth:allow-unverified', 'rate-limit:two-step-verify,10,60'],
    ]);
    $routes->post('me/two-step/verify', 'TwoStepController::verify', [
        'filter' => ['api-auth:allow-unverified', 'rate-limit:two-step-verify,10,60'],
    ]);
    $routes->post('me/two-step/recovery-codes', 'TwoStepController::recoveryCodes', [
        'filter' => ['api-auth:allow-unverified', 'rate-limit:two-step-recovery-codes,5,60'],
    ]);
    $routes->post('me/two-step/disable', 'TwoStepController::disable', [
        'filter' => ['api-auth:allow-unverified', 'rate-limit:two-step-verify,10,60'],
    ]);

    // --- Connection check (Remote 2.3.0) ------------------------------------
    //
    // The signed-in person's own check of how well their computer reaches each
    // relay region (Mumbai, Greater Noida). The credentials are short-lived and
    // book no capacity, so they are rate limited per address; results are an
    // allow-list of figures, kept per person (ConnectionCheckService).
    $routes->post('connection-check/ice', 'ConnectionCheckController::ice', [
        'filter' => ['api-auth', 'rate-limit:connection-check-ice,6,60'],
    ]);
    $routes->post('connection-check/results', 'ConnectionCheckController::results', [
        'filter' => ['api-auth', 'rate-limit:connection-check-results,10,60'],
    ]);
    $routes->get('connection-check/history', 'ConnectionCheckController::history', ['filter' => 'api-auth']);

    // --- Sessions ----------------------------------------------------------
    $routes->post('sessions', 'SessionController::create', [
        'filter' => ['api-auth', 'remote-context', 'rate-limit:session-create,20,60'],
    ]);
    $routes->get('sessions/history', 'SessionController::history', ['filter' => 'api-auth']);

    $routes->get('sessions/(:segment)', 'SessionController::show/$1', ['filter' => 'api-auth:guest']);
    $routes->get('sessions/(:segment)/events', 'SessionController::events/$1', ['filter' => 'api-auth']);
    $routes->get('sessions/(:segment)/addresses', 'SessionController::addresses/$1', ['filter' => 'api-auth']);

    $routes->post('sessions/(:segment)/share-intent', 'SessionController::shareIntent/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/share-started', 'SessionController::shareStarted/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/share-stopped', 'SessionController::shareStopped/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/context-mismatch', 'SessionController::contextMismatch/$1', ['filter' => 'api-auth']);

    $routes->post('sessions/(:segment)/pause', 'SessionController::pause/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/resume', 'SessionController::resume/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/end', 'SessionController::end/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/feedback', 'SessionController::feedback/$1', ['filter' => 'api-auth']);

    // --- Participants ------------------------------------------------------
    $routes->post('sessions/(:segment)/join-request', 'ParticipantController::requestJoin/$1', [
        'filter' => ['api-auth', 'remote-context', 'rate-limit:join,20,60'],
    ]);
    $routes->post('sessions/(:segment)/participants/(:segment)/approve', 'ParticipantController::approve/$1/$2', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/participants/(:segment)/deny', 'ParticipantController::deny/$1/$2', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/participants/(:segment)/joined', 'ParticipantController::markJoined/$1/$2', ['filter' => 'api-auth:guest']);
    $routes->post('sessions/(:segment)/participants/(:segment)/leave', 'ParticipantController::leave/$1/$2', ['filter' => 'api-auth:guest']);
    $routes->post('sessions/(:segment)/participants/(:segment)/presence', 'ParticipantController::presence/$1/$2', ['filter' => 'api-auth:guest']);

    // --- Signalling --------------------------------------------------------
    // Tight limit: a token is short-lived, but minting them in a loop is the
    // one way to put load on the signalling service from outside.
    $routes->post('sessions/(:segment)/signalling-token', 'SignallingController::token/$1', [
        'filter' => ['api-auth:guest', 'rate-limit:signalling-token,60,60'],
    ]);

    // Fresh TURN credentials for a connection whose own is about to expire (lib/ice-kit). Once
    // at 80% of a credential's life per peer, plus recovery after an ICE failure — 30 a minute is
    // far above either, and far below a loop.
    $routes->post('sessions/(:segment)/ice-servers', 'SignallingController::iceServers/$1', [
        'filter' => ['api-auth:guest', 'rate-limit:ice-servers,30,60'],
    ]);
    // How a connection went: path, relay node, ICE failure categories. Logged, never stored.
    $routes->post('sessions/(:segment)/connectivity-report', 'SignallingController::connectivityReport/$1', [
        'filter' => ['api-auth:guest', 'rate-limit:connectivity-report,20,60'],
    ]);

    // --- Chat --------------------------------------------------------------
    $routes->get('sessions/(:segment)/messages', 'ChatController::index/$1', ['filter' => 'api-auth:guest']);
    $routes->post('sessions/(:segment)/messages', 'ChatController::create/$1', [
        'filter' => ['api-auth:guest', 'rate-limit:chat,120,60'],
    ]);

    // --- File transfer (§36) -----------------------------------------------
    // No file content passes through these — only the offer, the recipient's
    // decision and the outcome. The bytes go peer-to-peer over the data
    // channel, so there is nothing here to upload to.
    $routes->get('sessions/(:segment)/transfers', 'FileTransferController::index/$1', ['filter' => 'api-auth:guest']);
    $routes->post('sessions/(:segment)/transfers', 'FileTransferController::create/$1', [
        'filter' => ['api-auth:guest', 'rate-limit:file-offer,20,60'],
    ]);
    $routes->post('sessions/(:segment)/transfers/(:segment)/accept', 'FileTransferController::accept/$1/$2', ['filter' => 'api-auth:guest']);
    $routes->post('sessions/(:segment)/transfers/(:segment)/decline', 'FileTransferController::decline/$1/$2', ['filter' => 'api-auth:guest']);
    // Progress is throttled client-side; the limit is the backstop.
    $routes->post('sessions/(:segment)/transfers/(:segment)/progress', 'FileTransferController::progress/$1/$2', [
        'filter' => ['api-auth:guest', 'rate-limit:file-progress,120,60'],
    ]);
    $routes->post('sessions/(:segment)/transfers/(:segment)/complete', 'FileTransferController::complete/$1/$2', ['filter' => 'api-auth:guest']);
    $routes->post('sessions/(:segment)/transfers/(:segment)/abort', 'FileTransferController::abort/$1/$2', ['filter' => 'api-auth:guest']);

    // --- Remote control (docs/desktop/*) ------------------------------------
    // Attended control of a desktop agent. Every one of these resolves the
    // caller's policy for the *session's own* scope, so holding
    // `remote.control.request` at one organisation grants nothing in another's
    // session. Revoking needs no permission at all: stopping someone
    // controlling your computer must never depend on a grant.
    // A guest here is AICOUNTLY customer care (ControlService::requestAsCustomerCare refuses any other guest).
    $routes->get('sessions/(:segment)/control', 'ControlController::show/$1', ['filter' => 'api-auth:guest']);
    $routes->post('sessions/(:segment)/control/request', 'ControlController::request/$1', [
        'filter' => ['api-auth:guest', 'rate-limit:control-request,20,60'],
    ]);
    $routes->post('sessions/(:segment)/control/grant', 'ControlController::grant/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/control/deny', 'ControlController::deny/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/control/revoke', 'ControlController::revoke/$1', ['filter' => 'api-auth:guest']);
    $routes->post('sessions/(:segment)/control/clipboard', 'ControlController::clipboard/$1', ['filter' => 'api-auth']);

    // Control companions (docs/desktop/CONTROL_COMPANION.md): the person sharing from a browser links their
    // own desktop app, input-only. Signed-in people only — never a guest — and the policy is always the
    // session's own company's.
    $routes->get('sessions/(:segment)/companion/devices', 'CompanionController::devices/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/companion', 'CompanionController::link/$1', [
        'filter' => ['api-auth', 'rate-limit:companion-link,10,60'],
    ]);
    $routes->delete('sessions/(:segment)/companion', 'CompanionController::unlink/$1', ['filter' => 'api-auth']);

    // --- Devices ------------------------------------------------------------
    //
    // Two audiences, two filters, and the split is deliberate: `api-auth` is a
    // person, `device-auth` is a machine holding a credential it obtained by
    // proving possession of its enrolled private key. Nothing under
    // `devices/me` can reach a session, a company or another device.
    $routes->post('devices/enrol', 'DeviceController::enrol', [
        'filter' => ['api-auth', 'rate-limit:device-enrol,10,60'],
    ]);
    $routes->get('devices', 'DeviceController::index', ['filter' => 'api-auth']);

    // The agent's own routes come *before* `devices/(:segment)`, or `me` would
    // be routed as a device uuid and 404 on every call.
    $routes->get('devices/me', 'DeviceAgentController::me', ['filter' => 'device-auth']);
    $routes->post('devices/me/presence', 'DeviceAgentController::presence', [
        'filter' => ['device-auth:device.presence', 'rate-limit:device-presence,120,60'],
    ]);
    $routes->post('devices/me/presence-token', 'DeviceAgentController::presenceToken', [
        'filter' => ['device-auth:device.presence', 'rate-limit:device-presence-token,30,60'],
    ]);
    $routes->post('devices/me/sessions/(:segment)/join', 'DeviceAgentController::joinSession/$1', [
        'filter' => ['device-auth:device.session', 'rate-limit:device-join,30,60'],
    ]);
    // The machine reporting what the person at it decided about control. The
    // agent's own gate already applied it locally; this is how the server and
    // the browser find out.
    $routes->get('devices/me/sessions/(:segment)/control', 'DeviceAgentController::controlState/$1', [
        'filter' => ['device-auth:device.session', 'rate-limit:device-control-state,120,60'],
    ]);
    $routes->post('devices/me/sessions/(:segment)/control', 'DeviceAgentController::control/$1', [
        'filter' => ['device-auth:device.session', 'rate-limit:device-control,60,60'],
    ]);
    // A control companion: the machine confirming, declining, describing its monitor and leaving.
    // Like everything under devices/me these come before `devices/(:segment)`.
    $routes->post('devices/me/companions/(:segment)/join', 'DeviceAgentController::companionJoin/$1', [
        'filter' => ['device-auth:device.session', 'rate-limit:device-companion-join,30,60'],
    ]);
    $routes->post('devices/me/companions/(:segment)/decline', 'DeviceAgentController::companionDecline/$1', [
        'filter' => ['device-auth:device.session', 'rate-limit:device-companion,30,60'],
    ]);
    $routes->post('devices/me/companions/(:segment)/monitor', 'DeviceAgentController::companionMonitor/$1', [
        'filter' => ['device-auth:device.session', 'rate-limit:device-companion,30,60'],
    ]);
    $routes->post('devices/me/companions/(:segment)/leave', 'DeviceAgentController::companionLeave/$1', [
        'filter' => ['device-auth:device.session', 'rate-limit:device-companion,30,60'],
    ]);
    $routes->post('devices/me/unattended/disable', 'DeviceAgentController::disableUnattended', [
        'filter' => 'device-auth:device.self',
    ]);
    // For the person at the machine: their own computers, and this computer's history. Both answer from the
    // device row the credential names — nothing in the request names a person, a company or another device.
    $routes->get('devices/me/computers', 'DeviceAgentController::computers', ['filter' => 'device-auth:device.self']);
    $routes->get('devices/me/history', 'DeviceAgentController::history', ['filter' => 'device-auth:device.self']);
    // Remote 2.0: the owner's saved Remote IDs, for the desktop app's Home and Favourites (read-only here; they are
    // added, renamed and removed on the web, where the person is signed in).
    $routes->get('devices/me/favourites', 'DeviceAgentController::favourites', ['filter' => 'device-auth:device.self']);
    // Who this computer belongs to, for the desktop app's account menu (name, e-mail, Cust ID, masked mobile, photo).
    $routes->get('devices/me/owner', 'DeviceAgentController::owner', ['filter' => 'device-auth:device.self']);
    // "Give your code": a session started at this computer, for a helper to join by its code and the person at
    // the machine to admit. The agent joins it as its host through devices/me/sessions/{uuid}/join above, and
    // answers control through devices/me/sessions/{uuid}/control, as for any session it shares. Each of these
    // acts only on a session that names this device (404 otherwise), and as the device's owner.
    $routes->post('devices/me/sessions', 'DeviceAgentController::startSession', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-session-start,10,60'],
    ]);
    $routes->get('devices/me/sessions/(:segment)/participants', 'DeviceAgentController::sessionParticipants/$1', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-session-participants,120,60'],
    ]);
    // The security record of one session in this computer's history: every address involved and its timeline.
    $routes->get('devices/me/sessions/(:segment)/record', 'DeviceAgentController::sessionRecord/$1', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-session-record,60,60'],
    ]);
    $routes->post('devices/me/sessions/(:segment)/participants/(:segment)/admit', 'DeviceAgentController::admitParticipant/$1/$2', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-session-admit,30,60'],
    ]);
    $routes->post('devices/me/sessions/(:segment)/participants/(:segment)/decline', 'DeviceAgentController::declineParticipant/$1/$2', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-session-admit,30,60'],
    ]);
    $routes->post('devices/me/sessions/(:segment)/end', 'DeviceAgentController::endSession/$1', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-session-end,30,60'],
    ]);
    // Remote 2.0 (docs/remote-2.0/CONTRACTS.md): the person at this computer answering requests made by its
    // Remote ID, issuing its temporary password, choosing what it allows, stopping everything, renaming it.
    $routes->post('devices/me/requests/(:segment)/accept', 'DeviceAgentController::acceptRequest/$1', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-request-answer,30,60'],
    ]);
    $routes->post('devices/me/requests/(:segment)/decline', 'DeviceAgentController::declineRequest/$1', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-request-answer,30,60'],
    ]);
    $routes->post('devices/me/temporary-password', 'DeviceAgentController::rotateTemporaryPassword', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-temporary-password,20,60'],
    ]);
    $routes->patch('devices/me/access', 'DeviceAgentController::updateAccess', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-access,30,60'],
    ]);
    $routes->post('devices/me/stop-all', 'DeviceAgentController::stopAll', ['filter' => 'device-auth:device.self']);
    $routes->patch('devices/me', 'DeviceAgentController::rename', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-rename,20,60'],
    ]);

    // "Sign this computer out": the machine revoking its own row with its own
    // credential, through the same revocation as `devices/(:segment)/revoke`.
    // It takes no device uuid — the credential names the device — so it can
    // reach no other machine.
    $routes->post('devices/me/revoke', 'DeviceAgentController::revoke', [
        'filter' => ['device-auth:device.self', 'rate-limit:device-revoke,10,60'],
    ]);

    // Unauthenticated by design — a nonce is worthless without the private key,
    // and the signature *is* the authentication. Both are rate-limited because
    // running them in a loop is the only load they can put on anything.
    //
    // Nobody is authenticated yet, so these two are counted against the address
    // (RateLimitFilter) — and an office is one address. Each computer asks twice
    // when it starts, once for the application and once for its background
    // service, so twenty a minute was ten computers switched on together: the
    // eleventh was refused and left to retry. 120 is sixty computers starting in
    // the same minute, and still a ceiling on one source hammering.
    $routes->post('devices/auth/challenge', 'DeviceAgentController::challenge', [
        'filter' => 'rate-limit:device-challenge,120,60',
    ]);
    $routes->post('devices/auth/verify', 'DeviceAgentController::verify', [
        'filter' => 'rate-limit:device-verify,120,60',
    ]);

    // --- Desktop-agent sign-in (docs/desktop/DEVICE_ENROLMENT.md) ----------
    //
    // `start` and `poll` are the agent, with no credential of any kind yet —
    // unauthenticated by design, proven instead by the long `deviceCode` each
    // returns, exactly like devices/auth/challenge below. `confirm` and `deny`
    // are the browser, already signed in, so they are ordinary api-auth.
    $routes->post('desktop-signin/start', 'DesktopSignInController::start', [
        'filter' => 'rate-limit:desktop-signin-start,10,60',
    ]);
    $routes->post('desktop-signin/poll', 'DesktopSignInController::poll', [
        'filter' => 'rate-limit:desktop-signin-poll,90,60',
    ]);
    // Read before approving. The flow's one human check is "is this request mine?", and
    // until this route existed the screen could not answer it: the agent's details were
    // stored by `start` and shown only AFTER confirming, while verificationUriComplete
    // arrived with the code pre-filled. The only thing on screen before the decision was
    // a code the link itself supplied — which whoever called `start` could supply too.
    $routes->get('desktop-signin/pending', 'DesktopSignInController::pending', [
        'filter' => ['api-auth', 'rate-limit:desktop-signin-confirm,20,60'],
    ]);
    $routes->post('desktop-signin/confirm', 'DesktopSignInController::confirm', [
        'filter' => ['api-auth', 'rate-limit:desktop-signin-confirm,20,60'],
    ]);
    $routes->post('desktop-signin/deny', 'DesktopSignInController::deny', [
        'filter' => ['api-auth', 'rate-limit:desktop-signin-confirm,20,60'],
    ]);
    // The desktop's embedded portal redeeming its one-time sign-in hand-off.
    // Unauthenticated: the 64-hex code is the proof, like a poll's deviceCode.
    $routes->post('desktop-signin/handoff', 'DesktopSignInController::handoff', [
        'filter' => [
            // Optional only until DesktopSignInService::HANDOFF_UNAUTHENTICATED_SUNSET,
            // for agents in the field that redeem with the code alone. The
            // service refuses an unauthenticated redemption after that date.
            'device-auth-optional:device.self',
            'rate-limit:desktop-signin-handoff,20,60',
        ],
    ]);

    $routes->get('devices/(:segment)', 'DeviceController::show/$1', ['filter' => 'api-auth']);
    $routes->get('devices/(:segment)/history', 'DeviceController::history/$1', ['filter' => 'api-auth']);
    $routes->patch('devices/(:segment)', 'DeviceController::update/$1', ['filter' => 'api-auth']);
    $routes->post('devices/(:segment)/revoke', 'DeviceController::revoke/$1', ['filter' => 'api-auth']);
    $routes->post('devices/(:segment)/unattended/enable', 'DeviceController::enableUnattended/$1', ['filter' => 'api-auth']);
    // Switching unattended access OFF never waits for two-step verification — not the step-up, and not the
    // browser's own verification either: stopping a computer being reachable must never be harder than
    // making it reachable, and somebody who has lost their phone may need to do exactly this. It still
    // needs the portal session, and still answers 404 for a computer that is not the caller's.
    $routes->post('devices/(:segment)/unattended/disable', 'DeviceController::disableUnattended/$1', ['filter' => 'api-auth:allow-unverified']);
    // Somebody else asking to connect with nobody there. Accepting is held to what switching unattended access
    // on is; declining and ending, like switching off, wait for nothing.
    $routes->get('devices/(:segment)/unattended/people', 'DeviceController::unattendedPeople/$1', ['filter' => 'api-auth']);
    $routes->post('devices/(:segment)/unattended/people/(:segment)/accept', 'DeviceController::acceptUnattended/$1/$2', ['filter' => 'api-auth']);
    $routes->post('devices/(:segment)/unattended/people/(:segment)/decline', 'DeviceController::declineUnattended/$1/$2', ['filter' => 'api-auth:allow-unverified']);
    $routes->delete('devices/(:segment)/unattended/people/(:segment)', 'DeviceController::removeUnattended/$1/$2', ['filter' => 'api-auth:allow-unverified']);
    $routes->get('unattended-access', 'AccessController::unattendedAccess', ['filter' => 'api-auth']);
    $routes->post('unattended-access', 'AccessController::askUnattendedAccess', [
        'filter' => ['api-auth', 'rate-limit:unattended-ask,10,60'],
    ]);
    $routes->delete('unattended-access/(:segment)', 'AccessController::giveUpUnattendedAccess/$1', ['filter' => 'api-auth:allow-unverified']);
    $routes->post('devices/(:segment)/connect', 'DeviceController::connect/$1', [
        'filter' => ['api-auth', 'rate-limit:device-connect,20,60'],
    ]);
    $routes->post('devices/(:segment)/reboot', 'DeviceController::reboot/$1', [
        'filter' => ['api-auth', 'rate-limit:device-reboot,5,60'],
    ]);

    // --- Remote 2.0: connect by Remote ID, favourites (docs/remote-2.0/CONTRACTS.md) ---
    //
    // A Remote ID is an address. Asking is rate-limited per person here and per computer in the service; what
    // an unauthorised caller learns is the same flat COMPUTER_UNAVAILABLE / INVALID_CREDENTIAL either way.
    $routes->post('connect', 'AccessController::connect', [
        'filter' => ['api-auth', 'rate-limit:remote-connect,20,60'],
    ]);
    $routes->post('connect/(:segment)/cancel', 'AccessController::cancel/$1', [
        'filter' => ['api-auth', 'rate-limit:remote-connect-cancel,30,60'],
    ]);
    $routes->get('favourites', 'AccessController::favourites', ['filter' => 'api-auth']);
    $routes->post('favourites', 'AccessController::saveFavourite', [
        'filter' => ['api-auth', 'rate-limit:favourites,60,60'],
    ]);
    $routes->patch('favourites/(:segment)', 'AccessController::updateFavourite/$1', [
        'filter' => ['api-auth', 'rate-limit:favourites,60,60'],
    ]);
    $routes->delete('favourites/(:segment)', 'AccessController::removeFavourite/$1', [
        'filter' => ['api-auth', 'rate-limit:favourites,60,60'],
    ]);

    // --- Contacts (AICOUNTLY Contacts, read with the caller's own session; Remote stores none) ---
    //
    // Signed-in people only: a guest or a device has no session to ask Contacts with. A contact's computers
    // are listed only after a session together, and connecting is still `POST connect` above.
    $routes->get('contacts', 'ContactsController::index', [
        'filter' => ['api-auth', 'rate-limit:contacts,120,60'],
    ]);
    $routes->post('contacts/sync', 'ContactsController::sync', [
        'filter' => ['api-auth', 'rate-limit:contacts-sync,12,60'],
    ]);
    $routes->get('contacts/(:segment)/computers', 'ContactsController::computers/$1', [
        'filter' => ['api-auth', 'rate-limit:contacts-computers,60,60'],
    ]);
    // A contact's card, and changing or merging contacts: done in AICOUNTLY Contacts, as the caller.
    $routes->post('contacts/merge', 'ContactsController::merge', [
        'filter' => ['api-auth', 'rate-limit:contacts-write,30,60'],
    ]);
    $routes->get('contacts/(:segment)', 'ContactsController::show/$1', [
        'filter' => ['api-auth', 'rate-limit:contacts,120,60'],
    ]);
    $routes->patch('contacts/(:segment)', 'ContactsController::update/$1', [
        'filter' => ['api-auth', 'rate-limit:contacts-write,30,60'],
    ]);
    // Taking a contact's old computers off the caller's own list (and putting them back). Theirs are untouched.
    $routes->post('contacts/(:segment)/computers/remove', 'ContactsController::removeComputers/$1', [
        'filter' => ['api-auth', 'rate-limit:contacts-computers-hide,60,60'],
    ]);
    $routes->post('contacts/(:segment)/computers/restore', 'ContactsController::restoreComputers/$1', [
        'filter' => ['api-auth', 'rate-limit:contacts-computers-hide,60,60'],
    ]);

    // --- Invitations -------------------------------------------------------
    $routes->get('sessions/(:segment)/invitations', 'InvitationController::index/$1', ['filter' => 'api-auth']);
    $routes->post('sessions/(:segment)/invitations', 'InvitationController::create/$1', [
        'filter' => ['api-auth', 'rate-limit:invitation,20,60'],
    ]);
    $routes->delete('sessions/(:segment)/invitations/(:segment)', 'InvitationController::revoke/$1/$2', ['filter' => 'api-auth']);

    // --- Joining -----------------------------------------------------------
    // Nine digits is a small space, so this is the tightest limit in the API.
    // AICOUNTLY customer care, from flow.aicountly.org's server only (its key, never a browser): join a
    // customer's Support code, or open an agent's own code to customers ("Help someone").
    $routes->post('flow/join', 'FlowController::join', ['filter' => ['flow-key', 'rate-limit:flow-join,60,60']]);
    $routes->post('flow/share', 'FlowController::share', ['filter' => ['flow-key', 'rate-limit:flow-share,60,60']]);
    $routes->post('join/code', 'JoinController::byCode', [
        'filter' => ['api-auth', 'rate-limit:join-code,10,60'],
    ]);
    // Anonymous is permitted here and only here: an external guest has no
    // AICOUNTLY account, which is the point of a guest invitation.
    $routes->post('join/redeem', 'JoinController::redeem', [
        'filter' => ['api-auth:optional', 'rate-limit:join-redeem,10,60'],
    ]);

    // --- AICOUNTLY Support -------------------------------------------------
    $routes->post('support/requests', 'SupportController::create', [
        'filter' => ['api-auth', 'remote-context', 'rate-limit:support-request,10,60'],
    ]);
    $routes->get('support/requests', 'SupportController::index', ['filter' => 'api-auth']);
    $routes->get('support/requests/(:segment)', 'SupportController::show/$1', ['filter' => 'api-auth']);
    $routes->post('support/requests/(:segment)/accept', 'SupportController::accept/$1', ['filter' => 'api-auth']);
    $routes->post('support/requests/(:segment)/decline', 'SupportController::decline/$1', ['filter' => 'api-auth']);
    $routes->post('support/requests/(:segment)/cancel', 'SupportController::cancel/$1', ['filter' => 'api-auth']);

    // --- Company administration --------------------------------------------
    $routes->get('company/(:num)/policy', 'AdminController::showPolicy/$1', ['filter' => 'api-auth']);
    $routes->put('company/(:num)/policy', 'AdminController::updatePolicy/$1', ['filter' => 'api-auth']);
    $routes->get('company/(:num)/permissions', 'AdminController::listPermissions/$1', ['filter' => 'api-auth']);
    $routes->put('company/(:num)/permissions/(:segment)', 'AdminController::updateUserPermissions/$1/$2', ['filter' => 'api-auth']);
    $routes->get('company/(:num)/role-permissions', 'AdminController::listRolePermissions/$1', ['filter' => 'api-auth']);
    $routes->put('company/(:num)/role-permissions/(:segment)', 'AdminController::updateRolePermissions/$1/$2', ['filter' => 'api-auth']);
    $routes->get('company/(:num)/audit', 'AdminController::audit/$1', ['filter' => 'api-auth']);
    $routes->get('company/(:num)/audit/export', 'AdminController::auditExport/$1', ['filter' => 'api-auth']);
    $routes->get('company/(:num)/audit/entity/(:segment)/(:segment)', 'AdminController::auditEntity/$1/$2/$3', ['filter' => 'api-auth']);
});
