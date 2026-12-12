<?php

declare(strict_types=1);

namespace App\Controllers\Api\V1;

use App\Controllers\BaseApiController;
use App\Domain\Audit\EventType;
use App\Domain\Policy\PermissionCatalog;
use App\Domain\Support\ApiException;
use App\Domain\Support\Presenter;
use App\Domain\Session\SessionAddresses;
use App\Domain\Session\SessionService;
use CodeIgniter\HTTP\ResponseInterface;
use Config\Services;

/**
 * Sessions: create, read, share, pause, end, history (§28).
 *
 * Every method resolves the policy for the session's *own* scope before acting.
 * That is what stops a user who may share their entire monitor at one company
 * from doing it in a session belonging to another (§77).
 */
class SessionController extends BaseApiController
{
    /** `POST /sessions` */
    public function create(): ResponseInterface
    {
        $body     = $this->body();
        $identity = $this->identity();
        $context  = $this->context()->sourceContext();

        $scopeType = $this->enum($body, 'scopeType', ['PERSONAL', 'COMPANY', 'AICOUNTLY_SUPPORT'], 'PERSONAL');

        // A verified launch context outranks whatever the body asked for: the
        // company comes from the signature, never from the client (§6C, §12).
        $companyId = $context?->companyId ?? $this->optionalInt($body, 'companyId');
        if ($scopeType === 'PERSONAL') {
            $companyId = null;
        }

        $policy = $this->policyFor($scopeType, $companyId);

        $session = Services::sessionService()->create($identity, [
            'scopeType'          => $scopeType,
            'companyId'          => $companyId,
            'branchId'           => $context?->branchId ?? $this->optionalInt($body, 'branchId'),
            'financialYearId'    => $context?->financialYearId ?? $this->optionalInt($body, 'financialYearId'),
            'sessionType'        => $this->enum($body, 'sessionType', ['ASSISTANCE', 'SUPPORT', 'INTERNAL', 'GUEST_VIEW'], 'ASSISTANCE'),
            'requestedShareMode' => $this->enum($body, 'requestedShareMode', ['SAFE_SHARE', 'BROWSER_TAB', 'APPLICATION_WINDOW', 'ENTIRE_MONITOR'], 'SAFE_SHARE'),
            'allowAudio'         => $this->boolean($body, 'allowAudio'),
            'allowSystemAudio'   => $this->boolean($body, 'allowSystemAudio'),
            'issueSummary'       => $this->optionalString($body, 'issueSummary', 2000),
            'supportTicketId'    => $this->optionalString($body, 'supportTicketId', 64),
            'ip'                 => $this->clientIp(),
            'userAgent'          => $this->userAgent(),
        ], $policy, $context);

        // Estate analytics: Remote's activation and recurring outcome.
        //
        // EVERY SUBJECT IS A CUSTOMER HERE, AND NO COMPANY IS RECORDED. Remote is still used as a
        // support tool, but for estate analytics the business has settled that there is no
        // staff/customer distinction left to draw — every end user, and every user, counts as a
        // customer — so the old staff rule is gone: no isSupportAgent, no isPlatformAdmin, no
        // AICOUNTLY_SUPPORT scope test. The identity's flags are not consulted for analytics at
        // all, and nothing is excluded from adoption reporting any more.
        //
        // user_kind is stated rather than omitted. The vendored SDK does default an absent
        // user_kind to 'customer' (ThirdParty/AicountlyAnalytics/AicountlyAnalytics.php::track),
        // so omitting it would record the same value, but stating it keeps the decision readable
        // at the call site and independent of a re-vendor that changed that default.
        //
        // No company_id: organisations have been wiped from Remote, so attribution is always
        // user-wise. The $companyId resolved above belongs to the session, not to this event.
        \App\Services\EstateAnalytics::track('remote_session.started', [
            'user_uuid'  => $identity->uuid,
            'user_kind'  => 'customer',
            'properties' => ['scope_type' => $scopeType],
        ]);

        return $this->created($this->detail($session));
    }

    /** `GET /sessions/{uuid}` */
    public function show(string $uuid): ResponseInterface
    {
        // The waiting room polls this to learn whether it has been admitted, so a
        // person awaiting admission may call it — and is shown the preview, not the
        // session: no transcript, no people, no company (G28#2).
        $session = $this->sessionForCaller($uuid, true);

        $guest = $this->context()->guest();
        $level = $guest !== null
            ? Services::sessionService()->levelForParticipant(Services::participantService()->findByUuidOrFail($guest->participantUuid))
            : Services::sessionService()->accessLevel($session, $this->identity());

        return $this->ok($level === SessionService::ACCESS_FULL ? $this->detail($session) : $this->preview($session));
    }

    /**
     * `POST /sessions/{uuid}/share-intent`
     *
     * Called *before* the browser picker opens. The server authorises the
     * intent; only then does the frontend call `getDisplayMedia`. Doing it in
     * this order means a user is never shown an operating-system dialog for
     * something their organisation was going to refuse anyway (§16, §30).
     */
    public function shareIntent(string $uuid): ResponseInterface
    {
        $session  = $this->resolveSession($uuid);
        $identity = $this->identity();

        // Before the policy is read, so somebody who may only read the session leaves no POLICY_REJECTED in it.
        Services::sessionService()->assertHost($session, $identity, 'Only the person who started this session can share a screen in it.');

        $policy = $this->policyForSession($session);

        $shareMode = $this->enum(
            $this->body(),
            'shareMode',
            ['SAFE_SHARE', 'BROWSER_TAB', 'APPLICATION_WINDOW', 'ENTIRE_MONITOR'],
            (string) $session['requested_share_mode'],
        );

        if (! $policy->can(PermissionCatalog::SCREEN_SHARE) || ! $policy->allowsShareMode($shareMode)) {
            Services::auditService()->record($session, EventType::POLICY_REJECTED, $identity->id, 'USER', null, null, [
                'shareMode' => $shareMode,
                'reason'    => 'SHARE_MODE_NOT_ALLOWED',
            ]);

            throw ApiException::forbidden(
                'SHARE_MODE_NOT_ALLOWED',
                'That way of sharing is not available to you in this organisation.',
                ['shareMode' => $shareMode, 'allowed' => $policy->allowedShareModes()],
            );
        }

        Services::sessionService()->transition($session, (string) $session['status'], [
            'requested_share_mode' => $shareMode,
        ]);

        Services::auditService()->record($session, EventType::SCREEN_SHARE_REQUESTED, $identity->id, 'USER', null, null, [
            'shareMode' => $shareMode,
        ]);

        return $this->ok([
            'approved'  => true,
            'shareMode' => $shareMode,
            'allowedShareModes' => $policy->allowedShareModes(),
            'allowSystemAudio'  => $policy->allowSystemAudio && Presenter::bool($session['allow_system_audio']),
        ]);
    }

    /**
     * `POST /sessions/{uuid}/share-started`
     *
     * The browser reports which surface the user actually picked. This is the
     * server-side half of surface enforcement, and the half that counts: a
     * client that skipped its own check still cannot get the session marked as
     * sharing a monitor its organisation forbids (§16).
     */
    public function shareStarted(string $uuid): ResponseInterface
    {
        $session = $this->resolveSession($uuid);
        $body    = $this->body();

        $surface = strtolower((string) ($body['displaySurface'] ?? 'unknown'));

        $updated = Services::sessionService()->recordShareStarted(
            $session,
            $this->identity(),
            $surface,
            $this->policyForSession($session),
            // The captured surface's size (track.getSettings()), which a control companion matches its
            // monitors against. Optional: an older client sends none.
            self::dimension($body['surfaceWidth'] ?? null),
            self::dimension($body['surfaceHeight'] ?? null),
        );

        return $this->ok($this->detail($updated));
    }

    /** A whole number of pixels from a JSON number, or null. */
    private static function dimension(mixed $value): ?int
    {
        if (is_int($value)) {
            return $value;
        }

        if (is_float($value) && is_finite($value)) {
            return (int) round($value);
        }

        return null;
    }

    /** `POST /sessions/{uuid}/share-stopped` */
    public function shareStopped(string $uuid): ResponseInterface
    {
        $session = $this->resolveSession($uuid);

        $reason = $this->optionalString($this->body(), 'reason', 40) ?? 'USER_STOPPED';

        $updated = Services::sessionService()->recordShareStopped($session, $this->identity(), $reason);

        return $this->ok($this->detail($updated));
    }

    /**
     * `POST /sessions/{uuid}/context-mismatch`
     *
     * A cooperating AICOUNTLY tab reported a company that is not this session's
     * (§12). Sharing stops, the session pauses, and the mismatch is recorded.
     */
    public function contextMismatch(string $uuid): ResponseInterface
    {
        $session = $this->resolveSession($uuid);
        $body    = $this->body();

        $updated = Services::sessionService()->recordContextMismatch(
            $session,
            $this->identity(),
            $this->optionalInt($body, 'observedCompanyId'),
            $this->optionalString($body, 'observedProduct', 40),
        );

        return $this->ok($this->detail($updated));
    }

    /** `POST /sessions/{uuid}/pause` */
    public function pause(string $uuid): ResponseInterface
    {
        $session = $this->resolveSession($uuid);

        return $this->ok($this->detail(Services::sessionService()->pause($session, $this->identity())));
    }

    /** `POST /sessions/{uuid}/resume` */
    public function resume(string $uuid): ResponseInterface
    {
        $session = $this->resolveSession($uuid);

        return $this->ok($this->detail(Services::sessionService()->resume($session, $this->identity())));
    }

    /** `POST /sessions/{uuid}/end` */
    public function end(string $uuid): ResponseInterface
    {
        $session = $this->resolveSession($uuid);

        $updated = Services::sessionService()->end(
            $session,
            $this->identity(),
            $this->optionalString($this->body(), 'reason', 40) ?? 'ENDED_BY_USER',
            // With `reason` CONNECTION_LOST or ERROR: what failed, for the history (SessionEndCause).
            $this->optionalString($this->body(), 'detail', 500),
        );

        return $this->ok($this->detail($updated));
    }

    /** `GET /sessions/history` */
    public function history(): ResponseInterface
    {
        $result = Services::sessionService()->history($this->identity(), [
            'scopeType'     => $this->request->getGet('scopeType'),
            'companyId'     => $this->request->getGet('companyId'),
            'status'        => $this->request->getGet('status'),
            'sessionType'   => $this->request->getGet('sessionType'),
            'sourceProduct' => $this->request->getGet('sourceProduct'),
            'from'          => $this->request->getGet('from'),
            'to'            => $this->request->getGet('to'),
            'limit'         => (int) ($this->request->getGet('limit') ?? 25),
            'offset'        => (int) ($this->request->getGet('offset') ?? 0),
        ]);

        $viewer = $this->identity()->id;

        return $this->ok(
            array_map(static fn (array $row) => Presenter::session($row, false, $viewer), $result['items']),
            ['total' => $result['total']],
        );
    }

    /**
     * `GET /sessions/{uuid}/addresses` — the network addresses involved in a session, and whose each is.
     *
     * Only for somebody who took part in it or owns the computer it was with; anybody else gets the same 404
     * as for a session that does not exist ({@see SessionAddresses}).
     */
    public function addresses(string $uuid): ResponseInterface
    {
        $identity  = $this->identity();
        $session   = Services::sessionService()->findForUser($uuid, $identity);
        $addresses = new SessionAddresses(db_connect());

        if (! $addresses->mayRead($session, $identity->id)) {
            throw ApiException::notFound('That Remote session could not be found.');
        }

        return $this->ok(['sessionUuid' => (string) $session['uuid']] + $addresses->for($session, $identity->id));
    }

    /** `GET /sessions/{uuid}/events` */
    public function events(string $uuid): ResponseInterface
    {
        $session = $this->resolveSession($uuid);

        $events = Services::sessionService()->events((int) $session['id']);

        return $this->ok(array_map(static fn (array $row) => Presenter::event($row), $events));
    }

    /**
     * `POST /sessions/{uuid}/feedback` — "was your issue resolved?" (§72)
     */
    public function feedback(string $uuid): ResponseInterface
    {
        $session  = $this->resolveSession($uuid);
        $identity = $this->identity();
        $body     = $this->body();

        $resolution = $this->enum($body, 'resolution', ['YES', 'PARTIALLY', 'NO'], 'YES');
        $rating     = $this->optionalInt($body, 'rating');
        $comments   = $this->optionalString($body, 'comments', 2000);

        db_connect()->query(
            <<<'SQL'
                INSERT INTO remote_session_feedback (session_id, user_id, resolution, rating, comments, created_at)
                VALUES (?, ?, ?, ?, ?, NOW())
                ON CONFLICT (session_id, user_id) DO UPDATE
                    SET resolution = EXCLUDED.resolution,
                        rating     = EXCLUDED.rating,
                        comments   = EXCLUDED.comments
                SQL,
            [
                $session['id'],
                $identity->id,
                $resolution,
                $rating !== null ? max(1, min(5, $rating)) : null,
                $comments,
            ],
        );

        // That feedback was left, not what was said: the comment stays in its own table.
        Services::auditService()->recordAudit(
            EventType::SESSION_FEEDBACK_RECORDED,
            $identity->id,
            'USER',
            isset($session['company_id']) ? (int) $session['company_id'] : null,
            (string) $session['uuid'],
            null,
            $session['source_product'] ?? null,
            ['resolution' => $resolution, 'rating' => $rating, 'hasComment' => $comments !== null && $comments !== ''],
        );

        return $this->ok(['recorded' => true]);
    }

    /**
     * What someone still waiting to be admitted is shown: that the session
     * exists, who is hosting it, and where their own request stands. The shape
     * is the full session's so the room renders, with everything that belongs
     * to the people inside left empty.
     *
     * @param  array<string, mixed> $session
     * @return array<string, mixed>
     */
    private function preview(array $session): array
    {
        $participants = Services::participantService();
        $guest        = $this->context()->guest();

        $me = $guest !== null
            ? $participants->findByUuid($guest->participantUuid)
            : $participants->findByUser((int) $session['id'], $this->identity()->id);

        $resource                 = Presenter::sessionPreview($session);
        $resource['participants'] = [];
        $resource['isHost']       = false;
        $resource['me']           = $me !== null ? Presenter::participant($me) : null;

        return $resource;
    }

    /**
     * The session as the app renders it: the row, who is in it, what is
     * pending, and the invitations the host issued.
     *
     * @param  array<string, mixed> $session
     * @return array<string, mixed>
     */
    private function detail(array $session): array
    {
        $identity     = $this->context()->identityOrNull();
        $participants = Services::participantService();

        $includeAudit = false;
        if ($identity !== null && $session['company_id'] !== null) {
            try {
                $includeAudit = Services::policyResolver()
                    ->resolve($identity, 'COMPANY', (int) $session['company_id'])
                    ->can(PermissionCatalog::AUDIT_VIEW);
            } catch (ApiException) {
                $includeAudit = false;
            }
        }

        $isHost = $identity !== null && (int) $session['owner_user_id'] === $identity->id;

        $resource = Presenter::session($session, $includeAudit, $identity?->id);
        $resource['companyName'] ??= $session['company_id'] !== null
            ? Services::policyResolver()->companyName((int) $session['company_id'])
            : null;
        // The single-session read does not join the owner the way history does, which left every detail page at "Host —".
        $resource['ownerName'] ??= Services::identityResolver()->findById((int) $session['owner_user_id'])?->displayName;

        $resource['participants'] = array_map(
            static fn (array $row) => Presenter::participant($row, $includeAudit),
            $participants->forSession((int) $session['id']),
        );

        $resource['isHost'] = $isHost;

        $me = $identity !== null ? $participants->findByUser((int) $session['id'], $identity->id) : null;
        if ($me === null && ($guest = $this->context()->guest()) !== null) {
            $me = $participants->findByUuid($guest->participantUuid);
        }
        $resource['me'] = $me !== null ? Presenter::participant($me) : null;

        // What "Connect again" needs to ask the same computer again, for the person who connected to it.
        $resource['reconnect'] = $identity !== null ? $this->reconnectFor($session, $me, $identity->id) : null;

        // Only the host needs the pending queue and the invitation list — they
        // are the only person who can act on either (§71).
        if ($isHost) {
            $resource['waiting'] = array_map(
                static fn (array $row) => Presenter::participant($row),
                $participants->waitingFor((int) $session['id']),
            );
            $resource['invitations'] = array_map(
                static fn (array $row) => Presenter::invitation($row),
                Services::invitationService()->forSession((int) $session['id']),
            );
        }

        return $resource;
    }

    /**
     * How the caller can connect to the same computer again, or null when there is no computer to ask.
     *
     * Nothing is connected by this: it names what the ordinary connect screens need — the computer's Remote ID
     * and the mode asked for (`POST /remote/connect`, where the computer is asked again), or, for a session
     * the caller started on their own computer with nobody at it, that computer (`POST /devices/{uuid}/connect`,
     * with its two-step check). A session joined by a code has neither: its code died with it.
     *
     * @param  array<string, mixed>      $session
     * @param  array<string, mixed>|null $me
     * @return array<string, mixed>|null
     */
    private function reconnectFor(array $session, ?array $me, int $userId): ?array
    {
        if (($session['device_id'] ?? null) === null || $me === null
            || ($me['device_id'] ?? null) !== null || Presenter::bool($me['is_host'] ?? false)) {
            return null;
        }

        $device = Services::deviceService()->findById((int) $session['device_id']);
        if ($device === null || (string) $device['status'] !== \App\Domain\Device\DeviceService::STATUS_ACTIVE) {
            return null;
        }

        $accessMode = (string) ($session['access_mode'] ?? 'ATTENDED');

        if ($accessMode === 'REQUEST' && ! empty($device['remote_id'])) {
            return [
                'kind'         => 'REMOTE_ID',
                'remoteId'     => \App\Domain\Access\RemoteIds::format((string) $device['remote_id']),
                'mode'         => Presenter::bool($session['requested_control'] ?? false) ? 'CONTROL' : 'VIEW',
                'computerName' => (string) $device['device_name'],
            ];
        }

        if ($accessMode === 'UNATTENDED' && (int) $session['initiator_user_id'] === $userId) {
            return [
                'kind'         => 'OWN_COMPUTER',
                'deviceUuid'   => (string) $device['uuid'],
                'computerName' => (string) $device['device_name'],
            ];
        }

        return null;
    }

    /**
     * Load a session this caller may act in — signed-in user or guest. The gate
     * is the base controller's: admitted participants only (G28#2).
     *
     * @return array<string, mixed>
     */
    private function resolveSession(string $uuid): array
    {
        return $this->sessionForCaller($uuid);
    }

    /**
     * The policy for the session's own scope — not for whatever the user has
     * selected in the header.
     *
     * @param array<string, mixed> $session
     */
    private function policyForSession(array $session)
    {
        return Services::policyResolver()->resolve(
            $this->identity(),
            (string) $session['scope_type'],
            $session['company_id'] !== null ? (int) $session['company_id'] : null,
        );
    }
}
