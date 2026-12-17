<?php

declare(strict_types=1);

namespace Config;

use Aicountly\Ice\Topology;
use CodeIgniter\Config\BaseConfig;

/**
 * AICOUNTLY Remote — product configuration.
 *
 * Everything here is read from the server `.env` at runtime. Nothing in this
 * file is a secret by itself; the secrets it names (`remote.contextSecret`,
 * `remote.signallingSecret`, the TURN credential) live only in that `.env`,
 * which is created by hand on the server and never committed or deployed.
 */
class Remote extends BaseConfig
{
    // -----------------------------------------------------------------------
    // Identity of this deployment
    // -----------------------------------------------------------------------

    /** Public origin of the Remote app, used to build invitation links. */
    public string $appUrl = 'https://remote.aicountly.com';

    /** Public WebSocket URL of the signalling service. Handed to the browser. */
    public string $signalUrl = 'wss://remote.aicountly.com/signal';

    // -----------------------------------------------------------------------
    // Source-context tokens (§6C — launching Remote from another AICOUNTLY SaaS)
    // -----------------------------------------------------------------------

    /**
     * Shared secret the issuing AICOUNTLY product signs its context token with.
     *
     * Empty disables context-token acceptance entirely, which is the correct
     * failure mode: an unconfigured deployment must not accept unverifiable
     * company context. Never trust `?company_id=` — see §6.
     */
    public string $contextSecret = '';

    /** Expected `iss` claim. */
    public string $contextIssuer = 'https://my.aicountly.com';

    /** Expected `aud` claim — this product. */
    public string $contextAudience = 'aicountly-remote';

    /** Hard ceiling on context-token age, whatever the token itself claims. */
    public int $contextMaxAgeSeconds = 300;

    /**
     * Products allowed to launch Remote with signed context (§6C allowlist).
     * A token naming anything else is rejected even when its signature is good.
     */
    public array $sourceProductAllowlist = [
        'BOOKS',
        'HRMS',
        'AUDITOR',
        'INVENTORY',
        'ADVISOR',
        'MANAGE',
        'PULSE',
        'CONNECT',
    ];

    // -----------------------------------------------------------------------
    // Signalling tokens (§19)
    // -----------------------------------------------------------------------

    /**
     * HMAC secret shared with the Node signalling service. The signalling
     * service verifies, it never issues: authorisation originates here.
     */
    public string $signallingSecret = '';

    /** Signalling tokens are deliberately short-lived; the client re-mints. */
    public int $signallingTokenTtlSeconds = 120;

    // -----------------------------------------------------------------------
    // Desktop agents (docs/desktop/*)
    // -----------------------------------------------------------------------

    /**
     * How long a device authentication challenge stays redeemable.
     *
     * Short on purpose: it is a nonce the agent signs immediately. Anything
     * longer only widens the window in which a captured signature would still
     * be worth replaying — and it is single-use anyway, so a legitimate agent
     * never needs the extra time.
     */
    public int $deviceChallengeTtlSeconds = 120;

    /**
     * How long a device access credential lasts. The agent re-authenticates
     * with its key; a machine credential that never expires is one that leaks.
     */
    public int $deviceTokenTtlSeconds = 900;

    /**
     * Lifetime of a device's presence signalling token.
     *
     * Longer than a session token because the agent holds one connection open
     * for hours rather than minutes, and shorter than the signalling service's
     * own hard ceiling so a token that outlives its authorisation is refused by
     * the relay as well as by this API.
     */
    public int $devicePresenceTokenTtlSeconds = 540;

    /**
     * After how long without a heartbeat a device counts as offline.
     *
     * A crashed agent gets no chance to write OFFLINE on its way out, so the
     * timestamp decides rather than the stored state.
     */
    public int $devicePresenceStaleSeconds = 180;

    /** Ceiling on one clipboard payload, in bytes (§14 — text only in V1). */
    public int $clipboardMaxBytes = 64 * 1024;

    /**
     * The desktop agent build this deployment expects.
     *
     * Advisory: it is what the web console shows beside an out-of-date agent,
     * and what the update endpoint compares against. It never blocks a session
     * — refusing to help somebody because their agent is a version behind is
     * not a security control, it is an outage.
     */
    public string $desktopMinimumAgentVersion = '1.0.0';

    /**
     * An update feed to hand the agent in its presence answer (`updateFeedUrl`).
     * Empty disables it. The desktop application does not follow it: it checks
     * the downloads host's own manifest (`remote_core::update::UPDATE_MANIFEST_URL`),
     * which is not signed — see docs/audit/PUBLIC_READINESS_AUDIT.md, P0-1.
     */
    public string $desktopUpdateFeedUrl = '';

    /**
     * How long a device-code sign-in stays open (docs/desktop/DEVICE_ENROLMENT.md).
     *
     * Long enough for someone to notice the agent's window, open a browser and
     * sign in — this is a person acting, not a machine retrying — but short
     * enough that a code shown on a screen and never acted on is not usable
     * much later by whoever next reads that screen.
     */
    public int $desktopSignInCodeTtlSeconds = 600;

    /** Advisory: how often the agent should poll. Server-controlled so it can be tuned without a release. */
    public int $desktopSignInPollIntervalSeconds = 2;

    // -----------------------------------------------------------------------
    // Two-step verification (docs/SECURITY.md, "Two-step verification")
    // -----------------------------------------------------------------------

    /**
     * Key material for the authenticator secrets Remote keeps, encrypted, for
     * people who turned two-step verification on.
     *
     * Empty is the normal production arrangement: the key is then derived, by
     * HKDF with its own label, from `remote.signallingSecret`, which every
     * working deployment already has (no live session connects without it),
     * which never leaves this server except to the signalling service on the
     * same host and the same account, and which is long and random. Deriving
     * it means a hand-edited `api/.env` needs no new line on the day this
     * ships — and the label keeps the two keys unrelated, so the derived key
     * reveals nothing about the signalling secret and the other way round.
     *
     * Setting this (at least 32 characters, `openssl rand -base64 48`)
     * decouples the two: do it before rotating the signalling secret, with the
     * old signalling secret in {@see $twoStepPreviousKeys}, or every stored
     * authenticator secret becomes unreadable at once.
     */
    public string $twoStepKey = '';

    /**
     * Earlier values of whichever secret the key was derived from, so stored
     * secrets sealed under them can still be read after a rotation (and are
     * re-sealed under the current key the next time they are used, or by
     * `php spark remote:two-step rekey`). Comma separated.
     *
     * @var list<string>
     */
    public array $twoStepPreviousKeys = [];

    /** What an authenticator app lists the entry under. A sandbox can say so. */
    public string $twoStepIssuer = 'AICOUNTLY Remote';

    /**
     * How long one successful verification keeps a browser verified.
     *
     * A working day: long enough that somebody is asked once a morning rather
     * than once a page, short enough that a browser left signed in overnight
     * has to prove itself again. It never outlives the portal sign-in either —
     * a request with no valid `ses_key` is refused before this is looked at.
     */
    public int $twoStepSessionLifetimeSeconds = 43200;

    /**
     * Step-up: how recent a verification must be for the few acts that make a
     * stolen session worth most — turning unattended access on for a computer,
     * and issuing new recovery codes. Connecting to a computer with nobody at
     * it needs a verification that is still within its lifetime.
     */
    public int $twoStepStepUpSeconds = 600;

    /**
     * Whether two-step verification locks the whole account until it is
     * passed (every signed-in page and call), or only guards unattended
     * access — asking for it, accepting it, switching it on and connecting
     * with it. Off by default: the owner's rule (15 Dec 2026) is that signing
     * in, contacts, devices, support and ordinary requests never ask for the
     * code. Env `remote.twoStepWholeAccount`.
     */
    public bool $twoStepWholeAccount = false;

    /**
     * Whether unattended access needs two-step verification switched ON.
     *
     * Off by default: the owner's rule (17 Dec 2026, Remote 2.3.0) is that
     * two-step verification is optional everywhere, unattended access included.
     * The apps recommend it but never force it. A person who turned it on is
     * still asked for a code for unattended access (asking, accepting,
     * switching on, connecting), through `TwoStepService::requireVerified`;
     * a person who left it off is not asked. True brings back the 2.2 rule:
     * unattended access refused with `TWO_STEP_SETUP_REQUIRED` until it is on.
     * Env `remote.twoStepRequiredForUnattended`.
     */
    public bool $twoStepRequiredForUnattended = false;

    /** Wrong codes in a row before verification is locked, and for how long. */
    public int $twoStepMaxFailures = 5;
    public int $twoStepLockoutSeconds = 900;

    // -----------------------------------------------------------------------
    // ICE (§20). Never hardcode a credential — these come from .env.
    // -----------------------------------------------------------------------

    /** @var list<string> */
    public array $stunUrls = ['stun:stun.l.google.com:19302'];

    /** @var list<string> */
    public array $turnUrls = [];

    public string $turnUsername = '';
    public string $turnCredential = '';

    /**
     * Static-auth-secret TURN (coturn `use-auth-secret`). When set, the API
     * mints an ephemeral username/credential pair per session instead of
     * handing out a long-lived one. Preferred in production.
     */
    public string $turnStaticAuthSecret = '';
    public int $turnCredentialTtlSeconds = 3600;

    /**
     * Named, prioritised TURN nodes (lib/ice-kit), read from the WEBRTC_TURN_* keys every AICOUNTLY
     * product shares — so Remote and Connect are pointed at the same relays by one set of lines.
     *
     * Null when WEBRTC_TURN_NODES is not set, and then the single-pool `remote.turn*` keys above
     * apply exactly as before. When it is set it wins, and those keys are ignored.
     */
    public ?Topology $turnTopology = null;

    /**
     * Single-pool mode only (node mode reads WEBRTC_TURN_RESTART_ON_RENEWAL / _SESSION_TTL_MAX itself):
     * whether a relayed connection restarts onto renewed credentials, and the longest credential a
     * client that cannot renew (the desktop agent) may be given.
     */
    public bool $turnRestartOnRenewal = true;
    public int $turnSessionTtlMax = 28800;

    /**
     * LEGACY / COMPATIBILITY ONLY. Who is paid is decided by the central licensing backend (docs/LICENCE_ENTITLEMENT_CONTRACT.md):
     * its signed entitlement says the plan class and the state, and the common adapter (lib/ice-kit, Licence\LicenceResolver)
     * reads it. Until that backend exists, and only while WEBRTC_LICENCE_COMPAT is not `deny`, a company's own
     * `remote_entitlements.plan_code` on this list is accepted as PAID with evidence `compat` — enough to label the books in
     * `observe` mode, never enough to enforce (the readiness gate refuses enforcement while compat is on). Plan codes are
     * expected to become the central catalogue's codes. Upper-case, comma separated.
     *
     * @var list<string>
     */
    public array $turnPaidPlanCodes = [];

    /**
     * Compat only: a legacy entitlement row not updated for this many hours is not accepted as paid. The central path has its
     * own, stricter limit (the same WEBRTC_TURN_ENTITLEMENT_MAX_AGE_HOURS bounds the age of a signed central document). 0 = no limit.
     */
    public int $turnEntitlementMaxAgeHours = 0;

    /** Where the scheduled TURN probe records node health (lib/ice-kit/bin/probe.php --write-health). */
    public string $turnHealthFile = '';

    // -----------------------------------------------------------------------
    // Session and invitation lifetimes
    // -----------------------------------------------------------------------

    public int $sessionDefaultMinutes = 60;
    public int $inviteDefaultMinutes = 10;

    /** How long an unanswered support request stays in the queue. */
    public int $supportRequestExpiryMinutes = 30;

    /** Join codes are 9 digits, displayed in three groups (§6E). */
    public int $joinCodeLength = 9;

    // -----------------------------------------------------------------------
    // Feature flags (§67). A flag can only ever *remove* capability: policy is
    // still evaluated after the flag, never instead of it.
    // -----------------------------------------------------------------------

    public bool $featureFileTransfer = true;
    public bool $featureRecording = false;
    public bool $featureExternalGuest = true;
    public bool $featureSafeShare = true;
    public bool $featureMicrophone = true;
    public bool $featureMultiViewer = false;

    /**
     * Desktop agents, as a global flag.
     *
     * Like every other feature flag it can only ever *remove* capability: with
     * it off, no device can enrol and no device capability resolves true, even
     * for an organisation whose policy and plan both permit it (§67).
     *
     * On by default: AICOUNTLY Remote for Windows is released, and offered at
     * https://aicountly.com/remote. `remote.allowDesktopAgent = false` still
     * hides every desktop feature — Computers, remote control, unattended
     * access — and the web then says the Windows app is coming soon. Bootstrap
     * reports it as `features.desktopAgent`, which is how the web knows which
     * of the two to say.
     */
    public bool $featureDesktopAgent = true;

    /** Conservative V1 ceiling for browser-to-browser file transfer (§36). */
    public int $fileTransferMaxBytes = 25 * 1024 * 1024;

    // -----------------------------------------------------------------------
    // Platform integration
    // -----------------------------------------------------------------------

    /** AICOUNTLY portal auth API. Serves production *and* sandbox. */
    public string $portalAuthBase = 'https://my.aicountly.com';

    /**
     * Optional platform directory API (company masters + membership). When
     * unset, Remote relies on its local projection, which is populated from
     * verified context tokens and by an administrator.
     */
    public string $directoryBase = '';
    public string $directoryToken = '';

    /** Seconds a directory answer stays cached in the local projection. */
    public int $directoryCacheSeconds = 900;

    /**
     * Aicountly Manage — the authority on who belongs to a company (G28#4).
     *
     * Remote's own `remote_user_company_access` rows are a projection, and a
     * projection that is only ever added to keeps a person who has left a
     * company inside its sessions for ever. With this on, the caller's own
     * `ses_key` is used to ask Manage whether the company is still theirs, and
     * a "no" removes the row. It cannot be turned off in production.
     */
    public string $manageBase = 'https://manage.aicountly.com';
    public bool $membershipEnforcement = true;

    /**
     * AICOUNTLY Contacts — the single store of a person's contacts.
     *
     * Remote shows a person their contacts and adds the people they have had a
     * session with, always by asking Contacts with that person's own `ses_key`
     * (there is no service credential, and the browser cannot ask directly).
     * The origin only; `/api` is added by the client.
     */
    public string $contactsBase = 'https://contacts.aicountly.com';

    /** Seconds a positive Manage answer is trusted before the caller is asked about again. */
    public int $membershipVerifySeconds = 300;

    /**
     * How old the last confirmation may be and still be honoured when Manage
     * cannot be asked (an outage) or no session of the person's is in hand (a
     * device acting for its owner). Past it the answer is "not confirmed".
     */
    public int $membershipGraceSeconds = 86400;

    /**
     * User ids allowed to act as AICOUNTLY support technicians. Empty means
     * support acceptance is driven purely by the `remote.support.accept`
     * permission, which is the normal production arrangement.
     */
    public array $supportTechnicianUserIds = [];

    /**
     * AICOUNTLY customer care, from flow.aicountly.org (owner's rule, 15 Dec 2026).
     *
     * A code from Remote's Support menu is for customer care only, and customer care connects to it from
     * Flow — anybody with access to Flow, and nobody else. Flow's server proves each request with this key
     * (`X-Flow-Service-Key`, `POST /flow/join` and `/flow/share`); it never reaches a browser. Empty: those
     * routes refuse every request, and codes cannot be joined at all except one customer care opened.
     */
    public string $flowServiceKey = '';

    /**
     * Whether a session code may be joined from Remote (the app, or the web's "Join with a code") only when
     * AICOUNTLY customer care opened it from Flow ("Help someone"). On: every other code — a Support code a
     * customer reads out — is for customer care, who connect to it from Flow. People connect to each other
     * by Remote ID, Contacts and Favourites. Off restores joining any code, as before 15 Dec 2026.
     */
    public bool $codesForCustomerCareOnly = true;

    /** Origins allowed to call this API cross-origin (§29). */
    public array $corsAllowedOrigins = [];

    public function __construct()
    {
        parent::__construct();

        $this->appUrl    = rtrim($this->envString('remote.appUrl', $this->appUrl), '/');
        $this->flowServiceKey = $this->envString('remote.flowServiceKey', '');
        $this->codesForCustomerCareOnly = $this->envBool('remote.codesForCustomerCareOnly', $this->codesForCustomerCareOnly);
        $this->signalUrl = rtrim($this->envString('remote.signalUrl', $this->signalUrl), '/');

        $this->contextSecret        = $this->envString('remote.contextSecret', '');
        $this->contextIssuer        = $this->envString('remote.contextIssuer', $this->contextIssuer);
        $this->contextAudience      = $this->envString('remote.contextAudience', $this->contextAudience);
        $this->contextMaxAgeSeconds = $this->envInt('remote.contextMaxAgeSeconds', $this->contextMaxAgeSeconds);

        $allowlist = $this->envList('remote.sourceProductAllowlist');
        if ($allowlist !== []) {
            $this->sourceProductAllowlist = array_map('strtoupper', $allowlist);
        }

        $this->signallingSecret          = $this->envString('remote.signallingSecret', '');
        $this->signallingTokenTtlSeconds = $this->envInt('remote.signallingTokenTtl', $this->signallingTokenTtlSeconds);

        $this->deviceChallengeTtlSeconds = $this->envInt('remote.deviceChallengeTtl', $this->deviceChallengeTtlSeconds);
        $this->deviceTokenTtlSeconds     = $this->envInt('remote.deviceTokenTtl', $this->deviceTokenTtlSeconds);
        $this->devicePresenceTokenTtlSeconds = $this->envInt('remote.devicePresenceTokenTtl', $this->devicePresenceTokenTtlSeconds);
        $this->devicePresenceStaleSeconds    = $this->envInt('remote.devicePresenceStaleSeconds', $this->devicePresenceStaleSeconds);
        $this->clipboardMaxBytes             = $this->envInt('remote.clipboardMaxBytes', $this->clipboardMaxBytes);
        $this->desktopMinimumAgentVersion    = $this->envString('remote.desktopMinimumAgentVersion', $this->desktopMinimumAgentVersion);
        $this->desktopUpdateFeedUrl          = rtrim($this->envString('remote.desktopUpdateFeedUrl', ''), '/');
        $this->desktopSignInCodeTtlSeconds   = $this->envInt('remote.desktopSignInCodeTtl', $this->desktopSignInCodeTtlSeconds);
        $this->desktopSignInPollIntervalSeconds = $this->envInt('remote.desktopSignInPollInterval', $this->desktopSignInPollIntervalSeconds);

        $this->twoStepKey          = $this->envString('remote.twoStepKey', '');
        $this->twoStepPreviousKeys = $this->envList('remote.twoStepPreviousKeys');
        $this->twoStepIssuer       = $this->envString('remote.twoStepIssuer', $this->twoStepIssuer);
        // Floors as well as defaults: a lifetime of a few seconds would ask for a
        // code on every page, and a lockout of none would make the counter pointless.
        $this->twoStepSessionLifetimeSeconds = max(300, $this->envInt('remote.twoStepSessionLifetime', $this->twoStepSessionLifetimeSeconds));
        $this->twoStepStepUpSeconds          = max(60, min($this->twoStepSessionLifetimeSeconds, $this->envInt('remote.twoStepStepUpSeconds', $this->twoStepStepUpSeconds)));
        $this->twoStepMaxFailures            = max(1, $this->envInt('remote.twoStepMaxFailures', $this->twoStepMaxFailures));
        $this->twoStepLockoutSeconds         = max(60, $this->envInt('remote.twoStepLockoutSeconds', $this->twoStepLockoutSeconds));
        $this->twoStepWholeAccount           = $this->envBool('remote.twoStepWholeAccount', $this->twoStepWholeAccount);
        $this->twoStepRequiredForUnattended  = $this->envBool('remote.twoStepRequiredForUnattended', $this->twoStepRequiredForUnattended);

        $stun = $this->envList('remote.stunUrls');
        if ($stun !== []) {
            $this->stunUrls = $stun;
        }
        $this->turnUrls             = $this->envList('remote.turnUrls');
        $this->turnUsername         = $this->envString('remote.turnUsername', '');
        $this->turnCredential       = $this->envString('remote.turnCredential', '');
        $this->turnStaticAuthSecret = $this->envString('remote.turnStaticAuthSecret', '');
        $this->turnCredentialTtlSeconds = $this->envInt('remote.turnCredentialTtl', $this->turnCredentialTtlSeconds);

        if ($this->envString('WEBRTC_TURN_NODES', '') !== '') {
            $this->turnTopology = Topology::fromEnvironment(
                static fn (string $key): ?string => is_scalar($v = env($key)) ? (string) $v : null,
                ['stunUrls' => $this->stunUrls],
            );
        }
        $this->turnHealthFile = $this->envString('WEBRTC_TURN_HEALTH_FILE', WRITEPATH . 'ice/turn-health.json');
        $this->turnPaidPlanCodes    = array_map('strtoupper', $this->envList('WEBRTC_TURN_PAID_PLAN_CODES'));
        $this->turnEntitlementMaxAgeHours = max(0, $this->envInt('WEBRTC_TURN_ENTITLEMENT_MAX_AGE_HOURS', 0));
        $this->turnRestartOnRenewal = $this->envBool('WEBRTC_TURN_RESTART_ON_RENEWAL', $this->turnRestartOnRenewal);
        $this->turnSessionTtlMax    = max(60, min(86400, $this->envInt('WEBRTC_TURN_SESSION_TTL_MAX', $this->turnSessionTtlMax)));

        $this->sessionDefaultMinutes       = $this->envInt('remote.sessionDefaultMinutes', $this->sessionDefaultMinutes);
        $this->inviteDefaultMinutes        = $this->envInt('remote.inviteDefaultMinutes', $this->inviteDefaultMinutes);
        $this->supportRequestExpiryMinutes = $this->envInt('remote.supportRequestExpiryMinutes', $this->supportRequestExpiryMinutes);

        $this->featureFileTransfer = $this->envBool('remote.allowFileTransfer', $this->featureFileTransfer);
        $this->featureRecording    = $this->envBool('remote.allowRecording', $this->featureRecording);
        $this->featureExternalGuest = $this->envBool('remote.allowExternalGuest', $this->featureExternalGuest);
        $this->featureSafeShare    = $this->envBool('remote.allowSafeShare', $this->featureSafeShare);
        $this->featureMicrophone   = $this->envBool('remote.allowMicrophone', $this->featureMicrophone);
        $this->featureMultiViewer  = $this->envBool('remote.allowMultiViewer', $this->featureMultiViewer);
        $this->featureDesktopAgent = $this->envBool('remote.allowDesktopAgent', $this->featureDesktopAgent);
        $this->fileTransferMaxBytes = $this->envInt('remote.fileTransferMaxBytes', $this->fileTransferMaxBytes);

        $this->portalAuthBase  = rtrim($this->envString('remote.portalAuthBase', $this->portalAuthBase), '/');
        $this->directoryBase   = rtrim($this->envString('remote.directoryBase', ''), '/');
        $this->directoryToken  = $this->envString('remote.directoryToken', '');
        $this->directoryCacheSeconds = $this->envInt('remote.directoryCacheSeconds', $this->directoryCacheSeconds);

        $this->manageBase              = rtrim($this->envString('remote.manageBase', $this->manageBase), '/');
        $this->contactsBase            = rtrim($this->envString('remote.contactsBase', $this->contactsBase), '/');
        $this->membershipVerifySeconds = $this->envInt('remote.membershipVerifySeconds', $this->membershipVerifySeconds);
        $this->membershipGraceSeconds  = $this->envInt('remote.membershipGraceSeconds', $this->membershipGraceSeconds);
        // Production honesty: the switch exists for a development machine with no Manage
        // to ask, and is ignored where it matters.
        $this->membershipEnforcement = (defined('ENVIRONMENT') && ENVIRONMENT === 'production')
            || $this->envBool('remote.membershipEnforcement', $this->membershipEnforcement);

        $this->supportTechnicianUserIds = array_values(array_filter(
            array_map('intval', $this->envList('remote.supportTechnicianUserIds')),
        ));

        $this->corsAllowedOrigins = $this->envList('remote.corsAllowedOrigins');
    }

    private function envString(string $key, string $default): string
    {
        $value = env($key);

        return is_string($value) && $value !== '' ? $value : $default;
    }

    private function envInt(string $key, int $default): int
    {
        $value = env($key);

        return is_numeric($value) ? (int) $value : $default;
    }

    private function envBool(string $key, bool $default): bool
    {
        $value = env($key);
        if ($value === null || $value === '') {
            return $default;
        }
        if (is_bool($value)) {
            return $value;
        }

        return in_array(strtolower((string) $value), ['1', 'true', 'yes', 'on'], true);
    }

    /** @return list<string> */
    private function envList(string $key): array
    {
        $value = env($key);
        if (! is_string($value) || $value === '') {
            return [];
        }

        return array_values(array_filter(array_map('trim', explode(',', $value)), static fn ($v) => $v !== ''));
    }
}
