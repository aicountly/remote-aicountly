<?php

declare(strict_types=1);

namespace App\Domain\Session;

use App\Domain\Audit\AuditService;
use App\Domain\Audit\EventType;
use App\Domain\Auth\GuestPrincipal;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Auth\SourceContext;
use App\Domain\Policy\EffectivePolicy;
use App\Domain\Policy\EffectivePolicyResolver;
use App\Domain\Policy\PermissionCatalog;
use App\Domain\Policy\PlanEntitlements;
use App\Domain\Support\ApiException;
use App\Domain\Support\Clock;
use App\Domain\Support\Ids;
use App\Domain\Support\Presenter;
use CodeIgniter\Database\BaseConnection;
use Config\Remote as RemoteConfig;

/**
 * Session lifecycle (§21, §26).
 *
 * Everything that changes a session's state goes through here so that the
 * state machine, the policy snapshot and the audit trail cannot drift apart.
 * Controllers validate input and format output; they do not decide anything.
 */
class SessionService
{
    public function __construct(
        private readonly BaseConnection $db,
        private readonly EffectivePolicyResolver $policies,
        private readonly AuditService $audit,
        private readonly RemoteConfig $config,
        private readonly ParticipantService $participants,
    ) {
    }

    /**
     * Create a session and its host participant, atomically.
     *
     * The policy in force at this moment is *snapshotted* onto the row. A
     * session that started when chat was permitted keeps chat for its lifetime;
     * an administrator turning chat off stops the next session, not this one.
     * Without the snapshot, a mid-session policy edit would silently change the
     * rules under two people who are already talking.
     *
     * @param  array{scopeType: string, companyId?: int|null, branchId?: int|null,
     *               financialYearId?: int|null, sessionType?: string,
     *               requestedShareMode?: string, allowAudio?: bool,
     *               supportTicketId?: string|null} $input
     * @return array<string, mixed> the created session row
     */
    public function create(
        RemoteIdentity $identity,
        array $input,
        EffectivePolicy $policy,
        ?SourceContext $context = null,
    ): array {
        $scopeType = $input['scopeType'];
        $companyId = $scopeType === 'PERSONAL' ? null : ($input['companyId'] ?? null);

        // §13 — a company-scoped workflow must never be escapable into a
        // personal session. When a verified context token names a company, that
        // company is the session's, and PERSONAL is refused outright rather
        // than quietly downgraded.
        if ($context !== null && $context->companyId !== null && $scopeType === 'PERSONAL') {
            throw ApiException::forbidden(
                'PERSONAL_SCOPE_NOT_ALLOWED',
                'This session was started from an organisation’s AICOUNTLY workspace, so it cannot be a personal session.',
            );
        }

        if (! $policy->remoteEnabled) {
            throw ApiException::forbidden(
                'COMPANY_REMOTE_DISABLED',
                'Remote assistance is turned off for this organisation.',
            );
        }

        if (! $policy->can(PermissionCatalog::SESSION_CREATE)) {
            throw ApiException::forbidden(
                'SESSION_CREATE_DENIED',
                'You do not have permission to start a Remote session.',
            );
        }

        $sessionType = $input['sessionType'] ?? 'ASSISTANCE';

        if ($sessionType === 'SUPPORT' && ! $policy->allowAicountlySupport) {
            throw ApiException::forbidden(
                'SUPPORT_SESSIONS_DISABLED',
                'This organisation has turned off AICOUNTLY Support sessions.',
            );
        }

        if ($sessionType === 'INTERNAL' && ! $policy->allowInternalSessions) {
            throw ApiException::forbidden(
                'INTERNAL_SESSIONS_DISABLED',
                'This organisation does not allow Remote sessions between its own users.',
            );
        }

        $shareMode = $input['requestedShareMode'] ?? 'SAFE_SHARE';
        if (! $policy->allowsShareMode($shareMode)) {
            throw ApiException::forbidden(
                'SHARE_MODE_NOT_ALLOWED',
                'That way of sharing is not available to you in this organisation.',
                ['shareMode' => $shareMode, 'allowed' => $policy->allowedShareModes()],
            );
        }

        $this->enforceMonthlySessionQuota($companyId);

        $durationMinutes = $policy->maxSessionDurationMinutes;

        $this->db->transException(true)->transStart();

        try {
            $uuid      = Ids::uuid4();
            $displayId = $this->nextDisplayId();
            $code      = $this->allocateJoinCode();

            $row = [
                'uuid'                   => $uuid,
                'display_id'             => $displayId,
                'session_code'           => $code,
                'session_code_expires_at' => $this->timestampIn($durationMinutes),
                'scope_type'             => $scopeType,
                'company_id'             => $companyId,
                'branch_id'              => $scopeType === 'PERSONAL' ? null : ($input['branchId'] ?? null),
                'financial_year_id'      => $scopeType === 'PERSONAL' ? null : ($input['financialYearId'] ?? null),
                'initiator_user_id'      => $identity->id,
                'owner_user_id'          => $identity->id,
                'source_product'         => $context?->product,
                'source_route'           => $context?->route,
                'source_reference'       => $context?->sourceReference,
                'source_agent'           => $context?->sourceAgent,
                'source_conversation_id' => $context?->sourceConversationId,
                'issue_summary'          => $input['issueSummary'] ?? $context?->issueSummary,
                'support_ticket_id'      => $input['supportTicketId'] ?? $context?->supportTicketId,
                'session_type'           => $sessionType,
                'status'                 => SessionStatus::WAITING,
                'requested_share_mode'   => $shareMode,
                // The session's own capability snapshot. Each is the policy
                // value AND what the creator actually asked for.
                'allow_audio'            => $policy->allowMicrophone && ($input['allowAudio'] ?? false),
                'allow_system_audio'     => $policy->allowSystemAudio && ($input['allowSystemAudio'] ?? false),
                'allow_chat'             => $policy->allowTextChat,
                'allow_annotation'       => $policy->allowAnnotation,
                'allow_file_transfer'    => $policy->allowFileTransfer,
                'allow_recording'        => $policy->allowRecording,
                'allow_external_guest'   => $policy->allowExternalGuest,
                'max_duration_minutes'   => $durationMinutes,
                'expires_at'             => $this->timestampIn($durationMinutes),
                'created_ip'             => $input['ip'] ?? null,
                'created_user_agent'     => $input['userAgent'] ?? null,
            ];

            $this->db->table('remote_sessions')->insert($row);
            $session = $this->findByUuidOrFail($uuid);

            // The creator is the host and, in V1, the sharer.
            $this->participants->createHost($session, $identity, $input['userAgent'] ?? null, $input['ip'] ?? null);

            $this->audit->record($session, EventType::SESSION_CREATED, $identity->id, 'USER', null, null, [
                'scopeType'   => $scopeType,
                'sessionType' => $sessionType,
                'shareMode'   => $shareMode,
                'sourceProduct' => $context?->product,
                'sourceRoute'   => $context?->route,
            ]);

            $this->db->transComplete();

            return $this->findByUuidOrFail($uuid);
        } catch (\Throwable $e) {
            // Every failure path rolls back, not only the ones we anticipated:
            // a database error here would otherwise leave a session row with no
            // host participant, which nothing downstream can make sense of.
            $this->db->transRollback();

            throw $e;
        }
    }

    /** Everything about the session: transcript, files, people, company. */
    public const ACCESS_FULL = 'FULL';

    /**
     * In the waiting room: may see that their request is pending, and nothing
     * else (G28#2).
     */
    public const ACCESS_PREVIEW = 'PREVIEW';

    /** Was declined, or removed: told so, and shown nothing. */
    public const ACCESS_REFUSED = 'REFUSED';

    public const ACCESS_NONE = 'NONE';

    /** Participant statuses that have been admitted at some point. */
    private const ADMITTED_STATUSES = ['APPROVED', 'JOINED', 'LEFT'];

    /**
     * Load a session the caller is entitled to see, or 404.
     *
     * "Entitled" is deliberately narrow (§77, §78): being a member of the
     * company is not enough — you must be an *admitted* participant, own the
     * session, or hold `remote.session.history.company` for that exact company.
     * A caller who fails every test gets 404, not 403, so session ids cannot be
     * probed.
     *
     * Being a participant row is not being admitted (G28#2): someone still in the
     * waiting room, declined, or removed has a row too, and used to read the
     * transcript, the people and the company's details through it. Such a caller
     * is refused here. The one exception is the waiting room itself
     * (`$allowPreview`: its status poll and the participant's own actions), which
     * a person *awaiting* admission may call and which projects only what they
     * need; a declined or removed person is told so and gets nothing.
     *
     * @return array<string, mixed>
     */
    public function findForUser(string $uuid, RemoteIdentity $identity, bool $allowPreview = false): array
    {
        if (! Ids::isUuid($uuid)) {
            throw ApiException::notFound('That Remote session could not be found.');
        }

        $session = $this->findByUuid($uuid);
        if ($session === null) {
            throw ApiException::notFound('That Remote session could not be found.');
        }

        return $this->admit($session, $this->accessLevel($session, $identity), $allowPreview, $this->participants->findByUser((int) $session['id'], $identity->id));
    }

    /**
     * The same gate for someone holding a guest token, which names one session
     * and one participant row and nothing more.
     *
     * @return array<string, mixed>
     */
    public function findForGuest(GuestPrincipal $guest, string $uuid, bool $allowPreview = false): array
    {
        $guest->assertSession($uuid);

        $session     = $this->findByUuidOrFail($uuid);
        $participant = $this->participants->findByUuid($guest->participantUuid);

        if ($participant === null || (int) $participant['session_id'] !== (int) $session['id']) {
            throw ApiException::notFound('That Remote session could not be found.');
        }

        return $this->admit($session, $this->levelForParticipant($participant), $allowPreview, $participant);
    }

    /**
     * @param  array<string, mixed>      $session
     * @param  array<string, mixed>|null $participant
     * @return array<string, mixed>
     */
    private function admit(array $session, string $level, bool $allowPreview, ?array $participant): array
    {
        if ($level === self::ACCESS_FULL || ($level === self::ACCESS_PREVIEW && $allowPreview)) {
            return $session;
        }

        if ($level === self::ACCESS_PREVIEW) {
            throw ApiException::forbidden('AWAITING_APPROVAL', 'The host has not admitted you to this session yet.');
        }

        if ($level === self::ACCESS_REFUSED) {
            throw (string) ($participant['status'] ?? '') === 'DENIED'
                ? ApiException::forbidden('JOIN_DENIED', 'The host declined your request to join this session.')
                : ApiException::forbidden('NOT_ADMITTED', 'You are no longer part of this Remote session.');
        }

        throw ApiException::notFound('That Remote session could not be found.');
    }

    /**
     * How much of the session this signed-in person may see.
     *
     * @param  array<string, mixed> $session
     * @return self::ACCESS_*
     */
    public function accessLevel(array $session, RemoteIdentity $identity): string
    {
        if ((int) $session['owner_user_id'] === $identity->id
            || (int) $session['initiator_user_id'] === $identity->id) {
            return self::ACCESS_FULL;
        }

        $participant = $this->participants->findByUser((int) $session['id'], $identity->id);
        if ($participant !== null && $this->levelForParticipant($participant) === self::ACCESS_FULL) {
            return self::ACCESS_FULL;
        }

        $companyId = $session['company_id'] !== null ? (int) $session['company_id'] : null;
        if ($companyId !== null) {
            // Company-wide visibility is a permission, resolved for that company —
            // never for whichever company the caller happens to be looking at.
            try {
                if ($this->policies->resolve($identity, 'COMPANY', $companyId)->can(PermissionCatalog::SESSION_HISTORY_COMPANY)) {
                    return self::ACCESS_FULL;
                }
            } catch (ApiException) {
                // Not a member (any longer): the permission cannot apply.
            }
        }

        return $participant !== null ? $this->levelForParticipant($participant) : self::ACCESS_NONE;
    }

    /**
     * @param  array<string, mixed> $participant
     * @return self::ACCESS_*
     */
    public function levelForParticipant(array $participant): string
    {
        $status = (string) $participant['status'];

        if (in_array($status, self::ADMITTED_STATUSES, true)) {
            return self::ACCESS_FULL;
        }

        return $status === 'REQUESTED' ? self::ACCESS_PREVIEW : self::ACCESS_REFUSED;
    }

    /** @param array<string, mixed> $session */
    public function canAccess(array $session, RemoteIdentity $identity): bool
    {
        return $this->accessLevel($session, $identity) === self::ACCESS_FULL;
    }

    /** @return array<string, mixed>|null */
    public function findByUuid(string $uuid): ?array
    {
        $row = $this->db->table('remote_sessions')->where('uuid', $uuid)->get()->getRowArray();

        return $row === null ? null : $this->castRow($this->expireIfDue($row));
    }

    /** @return array<string, mixed> */
    public function findByUuidOrFail(string $uuid): array
    {
        $row = $this->findByUuid($uuid);
        if ($row === null) {
            throw ApiException::notFound('That Remote session could not be found.');
        }

        return $row;
    }

    /** @return array<string, mixed>|null */
    public function findById(int $id): ?array
    {
        $row = $this->db->table('remote_sessions')->where('id', $id)->get()->getRowArray();

        return $row === null ? null : $this->castRow($this->expireIfDue($row));
    }

    /**
     * Normalise a session row's booleans, once, on the way out of the database.
     *
     * PostgreSQL hands booleans back as the strings `'t'` and `'f'`, and
     * `(bool) 'f'` is **true** in PHP. Casting at each call site is how a
     * session with chat switched off ends up allowing chat, so it is done here
     * instead and every consumer receives real booleans.
     *
     * @param  array<string, mixed> $row
     * @return array<string, mixed>
     */
    public function castRow(array $row): array
    {
        foreach ([
            'allow_audio', 'allow_system_audio', 'allow_chat', 'allow_annotation',
            'allow_file_transfer', 'allow_recording', 'allow_external_guest', 'requested_control',
        ] as $column) {
            if (array_key_exists($column, $row)) {
                $row[$column] = Presenter::bool($row[$column]);
            }
        }

        return $row;
    }

    /**
     * A session past `expires_at` is expired the moment anyone looks at it.
     *
     * Doing it on read rather than on a cron means an abandoned session cannot
     * sit joinable indefinitely on a host with no scheduler — which is the
     * normal cPanel case.
     *
     * @param  array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function expireIfDue(array $row): array
    {
        if (SessionStatus::isTerminal((string) $row['status'])) {
            return $row;
        }

        if (strtotime((string) $row['expires_at']) > time()) {
            return $row;
        }

        // Before anything is closed: whether a connection in it had already dropped (SessionEndCause).
        $ending = SessionEndCause::forExpiry($this->db, $row);

        // whereNotIn, not a hand-written NOT IN: Postgres reads double quotes
        // as identifiers, so `status NOT IN ("ENDED")` asks for a column named
        // ENDED and errors instead of matching anything.
        $this->db->table('remote_sessions')
            ->where('id', $row['id'])
            ->whereNotIn('status', [
                SessionStatus::ENDED,
                SessionStatus::EXPIRED,
                SessionStatus::FAILED,
                SessionStatus::DECLINED,
            ])
            ->update([
                'status'       => SessionStatus::EXPIRED,
                'ended_at'     => $endedAt = Clock::now(),
                'end_reason'   => 'EXPIRED',
                'end_cause'    => $ending['cause'],
                'end_detail'   => $ending['detail'],
                'session_code' => null,
                'updated_at'   => Clock::now(),
            ]);

        $this->audit->recordEvent((int) $row['id'], EventType::SESSION_EXPIRED, null, 'SYSTEM', null, ['cause' => $ending['cause']]);
        $this->releaseRelay($row);

        $row['status']       = SessionStatus::EXPIRED;
        $row['session_code'] = null;
        $row['end_reason']   = 'EXPIRED';
        $row['end_cause']    = $ending['cause'];
        $row['end_detail']   = $ending['detail'];
        // What was just written, so the read that expired it shows how long it ran — the summary said "Duration —".
        $row['ended_at']     = $endedAt;

        // Over exactly as an ended session is. Without this everybody stayed JOINED in an expired session and its
        // invitations stayed open, so the host's room still counted them as admitted.
        $this->closeOut($row);

        return $row;
    }

    /**
     * Close every session whose time ran out and that nobody has read since — the read that expires a
     * session, made for the ones nobody is going to open again (`spark remote:sessions-sweep`).
     *
     * Each is closed by reading it, so it takes exactly the path a person opening it would have taken:
     * marked expired, recorded on its timeline, its relay released, everybody in it and its control
     * companion closed out. Oldest first, at most `$limit` a run. The lookup is over the live sessions
     * only, which is what `remote_sessions_status_idx` holds.
     *
     * @return int how many it closed
     */
    public function sweepExpired(int $limit = 500): int
    {
        $overdue = $this->db->table('remote_sessions')
            ->select('id')
            ->whereNotIn('status', [
                SessionStatus::ENDED,
                SessionStatus::EXPIRED,
                SessionStatus::FAILED,
                SessionStatus::DECLINED,
            ])
            ->where('expires_at <', Clock::now())
            ->orderBy('expires_at', 'ASC')
            ->limit(max(1, $limit))
            ->get()
            ->getResultArray();

        $closed = 0;

        foreach ($overdue as $row) {
            $session = $this->findById((int) $row['id']);

            if ($session !== null && SessionStatus::isTerminal((string) $session['status'])) {
                $closed++;
            }
        }

        return $closed;
    }

    /**
     * Close a session for a reason nobody in it chose by pressing End: a request the computer declined or let
     * expire, a request its sender withdrew, a computer stopping all incoming access or being unlinked.
     *
     * The same close as {@see end()} — status, code cleared, everybody closed out, relay released — with the
     * reason and actor recorded. Idempotent on a finished session.
     *
     * @param  array<string, mixed> $session
     * @return array<string, mixed>
     */
    public function closeAs(
        array $session,
        string $status,
        string $reason,
        ?int $actorUserId,
        string $actorType,
        string $eventType = EventType::SESSION_ENDED,
    ): array {
        if (SessionStatus::isTerminal((string) $session['status'])) {
            return $session;
        }

        if (! SessionStatus::canTransition((string) $session['status'], $status)) {
            $status = SessionStatus::ENDED;
        }

        $updated = $this->transition($session, $status, [
            'ended_at'         => Clock::now(),
            'ended_by_user_id' => $actorUserId,
            'end_reason'       => substr($reason, 0, 40),
            // Every reason passed here is its own cause (declined, withdrawn, stop-all, computer removed).
            'end_cause'        => SessionEndCause::ofReason($reason),
            'session_code'     => null,
        ]);

        $this->closeOut($updated);
        $this->audit->record($updated, $eventType, $actorUserId, $actorType, null, null, [
            'reason' => $reason,
            'cause'  => SessionEndCause::ofReason($reason),
        ]);

        return $updated;
    }

    /**
     * What ending a session — by End or by expiry — closes with it: everybody still in it or waiting to be, its
     * control-companion link (recorded as ending), and every invitation that could still be redeemed.
     *
     * @param array<string, mixed> $session the session, already in its terminal status
     */
    private function closeOut(array $session): void
    {
        $this->participants->closeAll((int) $session['id']);
        \Config\Services::companionLinks()->sweep($session);
        $this->db->table('remote_invitations')
            ->where('session_id', $session['id'])
            ->where('revoked_at', null)
            ->update(['revoked_at' => Clock::now(), 'updated_at' => Clock::now()]);
    }

    /**
     * Move a session to a new status, validating the transition first.
     *
     * @param  array<string, mixed> $session
     * @param  array<string, mixed> $extra   additional columns to write
     * @return array<string, mixed>
     */
    public function transition(array $session, string $to, array $extra = []): array
    {
        SessionStatus::assertTransition((string) $session['status'], $to);

        if ((string) $session['status'] === $to && $extra === []) {
            return $session;
        }

        $update = array_merge($extra, [
            'status'           => $to,
            'last_activity_at' => Clock::now(),
            'updated_at'       => Clock::now(),
        ]);

        // Guard the update with the status we validated against, so two
        // concurrent transitions cannot both apply (§59).
        $this->db->table('remote_sessions')
            ->where('id', $session['id'])
            ->where('status', $session['status'])
            ->update($update);

        if ($this->db->affectedRows() === 0) {
            $current = $this->findById((int) $session['id']);
            if ($current !== null && (string) $current['status'] === $to) {
                return $current; // Someone else already made the same move.
            }

            throw ApiException::conflict(
                'SESSION_STATE_CHANGED',
                'This session changed while you were working on it. Refresh to see where it is now.',
            );
        }

        $current = $this->findById((int) $session['id']) ?? $session;
        if (SessionStatus::isTerminal($to)) {
            $this->releaseRelay($current);
        }

        return $current;
    }

    /**
     * A finished session holds no relay capacity: free what its participants reserved on the TURN
     * nodes so the next client is admitted into it, instead of waiting for the credentials to expire.
     *
     * @param array<string, mixed> $session
     */
    private function releaseRelay(array $session): void
    {
        if (isset($session['uuid'])) {
            \Config\Services::iceConfigService()->releaseSession((string) $session['uuid']);
        }
    }

    /** @param array<string, mixed> $session */
    public function markActive(array $session): array
    {
        $extra = $session['started_at'] === null ? ['started_at' => Clock::now()] : [];

        return $this->transition($session, SessionStatus::ACTIVE, $extra);
    }

    /** @param array<string, mixed> $session */
    public function pause(array $session, RemoteIdentity $identity): array
    {
        $this->assertHost($session, $identity, 'Only the person who started this session can pause it.');
        $updated = $this->transition($session, SessionStatus::PAUSED);
        $this->audit->record($updated, EventType::SESSION_PAUSED, $identity->id);

        return $updated;
    }

    /** @param array<string, mixed> $session */
    public function resume(array $session, RemoteIdentity $identity): array
    {
        $this->assertHost($session, $identity, 'Only the person who started this session can resume it.');
        $updated = $this->transition($session, SessionStatus::ACTIVE);
        $this->audit->record($updated, EventType::SESSION_RESUMED, $identity->id);

        return $updated;
    }

    /**
     * End a session and release its join code.
     *
     * Any participant may end a session they are in — being unable to leave a
     * screen-sharing session you are in would be a worse failure than an
     * over-permissive one.
     *
     * How it ended is recorded with it (`end_cause`, `end_detail` — {@see SessionEndCause}): a client may say the
     * end is a fault and give a `$detail`, and an End pressed while a connection in the session was down is
     * recorded as the connection having been lost. Who pressed End is recorded either way.
     *
     * @param array<string, mixed> $session
     */
    public function end(array $session, RemoteIdentity $identity, string $reason = 'ENDED_BY_USER', ?string $detail = null): array
    {
        if (SessionStatus::isTerminal((string) $session['status'])) {
            return $session; // Idempotent: ending an ended session is fine.
        }

        $isParticipant = $this->participants->findByUser((int) $session['id'], $identity->id) !== null;
        if (! $isParticipant && (int) $session['owner_user_id'] !== $identity->id) {
            throw ApiException::forbidden('SESSION_END_DENIED', 'You are not part of this Remote session.');
        }

        // Read before the session is closed: closing marks everybody in it as having left.
        $ending = SessionEndCause::forEnd($this->db, $session, $reason, $detail);

        $updated = $this->transition($session, SessionStatus::ENDED, [
            'ended_at'         => Clock::now(),
            'ended_by_user_id' => $identity->id,
            'end_reason'       => $reason,
            'end_cause'        => $ending['cause'],
            'end_detail'       => $ending['detail'],
            // The code must stop working the instant the session does (§6E).
            'session_code'     => null,
        ]);

        $this->closeOut($updated);

        $this->audit->record($updated, EventType::SESSION_ENDED, $identity->id, 'USER', null, null, [
            'reason'          => $reason,
            'cause'           => $ending['cause'],
            'durationSeconds' => $this->durationSeconds($updated),
        ]);

        return $updated;
    }

    /**
     * Record that sharing actually began, and enforce the surface the browser
     * reported against the policy that is in force (§16).
     *
     * The frontend stops the track locally the moment it sees a disallowed
     * surface; this is the server-side half, and it is the one that counts —
     * a client that skipped its own check still cannot get the session marked
     * as sharing.
     *
     * @param array<string, mixed> $session
     */
    public function recordShareStarted(
        array $session,
        RemoteIdentity $identity,
        string $displaySurface,
        EffectivePolicy $policy,
        ?int $surfaceWidth = null,
        ?int $surfaceHeight = null,
    ): array {
        // The host is the sharer. Anyone else who can read the session — an admitted viewer, an administrator with
        // the organisation's history — could otherwise mark it as sharing and write that into the audit trail.
        $this->assertHost($session, $identity, 'Only the person who started this session can share a screen in it.');

        $surface = in_array($displaySurface, ['browser', 'window', 'monitor'], true) ? $displaySurface : 'unknown';

        // track.getSettings() of the shared video track. A size the database would refuse is no size at all,
        // and a half-reported one is not one either.
        $surfaceWidth  = $surfaceWidth !== null && $surfaceWidth >= 1 && $surfaceWidth <= 16384 ? $surfaceWidth : null;
        $surfaceHeight = $surfaceHeight !== null && $surfaceHeight >= 1 && $surfaceHeight <= 16384 ? $surfaceHeight : null;
        if ($surfaceWidth === null || $surfaceHeight === null) {
            $surfaceWidth = $surfaceHeight = null;
        }

        // 'unknown' means the browser did not report `displaySurface` at all.
        // Firefox and Safari are in that position today, so refusing outright
        // would make Remote unusable there. Instead the session falls back to
        // the mode the user asked for and which policy already authorised, and
        // the gap is recorded honestly rather than presented as verified.
        if ($surface !== 'unknown' && ! $policy->allowsDisplaySurface($surface)) {
            $this->audit->record($session, EventType::POLICY_REJECTED, $identity->id, 'USER', null, null, [
                'displaySurface' => $surface,
                'reason'         => 'SURFACE_NOT_PERMITTED',
            ]);

            throw ApiException::forbidden(
                'SURFACE_NOT_ALLOWED',
                $this->surfaceRefusalMessage($surface),
                ['displaySurface' => $surface, 'allowed' => $policy->allowedShareModes()],
            );
        }

        $previous = $this->db->table('remote_sessions')
            ->select('actual_display_surface, actual_surface_width, actual_surface_height')
            ->where('id', $session['id'])
            ->get()
            ->getRowArray() ?? [];

        $updated = $this->transition($session, SessionStatus::ACTIVE, [
            'actual_display_surface' => $surface,
            'actual_surface_width'   => $surfaceWidth,
            'actual_surface_height'  => $surfaceHeight,
            'started_at'             => $session['started_at'] ?? Clock::now(),
        ]);

        $this->participants->setSharing((int) $session['id'], $identity->id, true);

        // A control companion maps input onto the monitor it matched to *this* picture. A different picture
        // (another surface, another size) needs matching again, and control it carried stops now.
        \Config\Services::companionService()->onShareStarted($updated, $identity, [
            'displaySurface' => $previous['actual_display_surface'] ?? null,
            'width'          => isset($previous['actual_surface_width']) ? (int) $previous['actual_surface_width'] : null,
            'height'         => isset($previous['actual_surface_height']) ? (int) $previous['actual_surface_height'] : null,
        ], ['displaySurface' => $surface, 'width' => $surfaceWidth, 'height' => $surfaceHeight]);

        // The surface-specific event only exists when the browser actually told
        // us which surface it was. Emitting it for 'unknown' would add a second
        // SCREEN_SHARE_STARTED to the timeline saying nothing.
        if ($surface !== 'unknown') {
            $this->audit->record($updated, EventType::forSurface($surface), $identity->id, 'USER', null, null, [
                'displaySurface' => $surface,
            ]);
        }

        $this->audit->record($updated, EventType::SCREEN_SHARE_STARTED, $identity->id, 'USER', null, null, [
            'displaySurface' => $surface,
            'surfaceWidth'   => $surfaceWidth,
            'surfaceHeight'  => $surfaceHeight,
            'shareMode'      => $session['requested_share_mode'],
            // False when the browser does not implement `displaySurface`
            // (Firefox, Safari). The audit trail says so rather than implying
            // the surface was checked.
            'verified'       => $surface !== 'unknown',
        ]);

        return $updated;
    }

    /**
     * Sharing stopped — by the Stop Sharing button, or by the browser's own
     * sharing bar. The session stays open so chat can continue and the user can
     * share again (§86).
     *
     * @param array<string, mixed> $session
     */
    public function recordShareStopped(array $session, RemoteIdentity $identity, string $reason = 'USER_STOPPED'): array
    {
        // Stopping the share also stops any control a companion carried; that is the sharer's to do.
        $this->assertHost($session, $identity, 'Only the person sharing in this session can stop the share.');

        $this->participants->setSharing((int) $session['id'], $identity->id, false);

        $update = ['actual_display_surface' => null, 'actual_surface_width' => null, 'actual_surface_height' => null];
        $updated = SessionStatus::isTerminal((string) $session['status'])
            ? $session
            : $this->transition($session, (string) $session['status'], $update);

        \Config\Services::companionService()->onShareStopped($updated, $identity);

        $this->audit->record($updated, EventType::SCREEN_SHARE_STOPPED, $identity->id, 'USER', null, null, [
            'reason' => $reason,
        ]);

        return $updated;
    }

    /**
     * A cooperating AICOUNTLY tab reported a company that is not this session's
     * (§12). Sharing is stopped, the session is paused, and the mismatch is
     * recorded — a viewer must never be shown another tenant's screen because
     * the user switched company in a different tab.
     *
     * @param array<string, mixed> $session
     */
    public function recordContextMismatch(
        array $session,
        RemoteIdentity $identity,
        ?int $observedCompanyId,
        ?string $observedProduct,
    ): array {
        // Only the sharer's own browser can observe the tab it shares; from anyone else this pauses a session
        // that is not theirs to pause, which /pause already refuses.
        $this->assertHost($session, $identity, 'Only the person sharing in this session can report its organisation.');

        $this->participants->setSharing((int) $session['id'], $identity->id, false);

        $updated = SessionStatus::isTerminal((string) $session['status'])
            ? $session
            : $this->transition($session, SessionStatus::PAUSED, [
                'actual_display_surface' => null,
                'actual_surface_width'   => null,
                'actual_surface_height'  => null,
            ]);

        \Config\Services::companionService()->onShareStopped($updated, $identity);

        $this->audit->record($updated, EventType::COMPANY_CONTEXT_MISMATCH, $identity->id, 'USER', null, null, [
            'sessionCompanyId'  => $session['company_id'],
            'observedCompanyId' => $observedCompanyId,
            'observedProduct'   => $observedProduct,
        ]);

        return $updated;
    }

    /**
     * Sessions the caller may see, newest first (§42).
     *
     * @param  array{scopeType?: string|null, companyId?: int|null, status?: string|null,
     *               sourceProduct?: string|null, from?: string|null, to?: string|null,
     *               sessionType?: string|null, limit?: int, offset?: int} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function history(RemoteIdentity $identity, array $filters): array
    {
        $limit  = min(max((int) ($filters['limit'] ?? 25), 1), 100);
        $offset = max((int) ($filters['offset'] ?? 0), 0);

        // Which companies may this person see organisation-wide history for?
        // Resolved per company, so holding the permission in one company grants
        // nothing in another (§77).
        $companyWide = [];
        foreach ($this->companiesFor($identity->id) as $companyId) {
            try {
                if ($this->policies->resolve($identity, 'COMPANY', $companyId)->can(PermissionCatalog::SESSION_HISTORY_COMPANY)) {
                    $companyWide[] = $companyId;
                }
            } catch (ApiException) {
                // Membership disappeared between the two reads; skip it.
            }
        }

        $builder = $this->db->table('remote_sessions s')
            ->select('s.*, d.name AS company_name, i.display_name AS owner_name')
            ->join('remote_company_directory d', 'd.company_id = s.company_id', 'left')
            ->join('remote_identities i', 'i.id = s.owner_user_id', 'left');

        $builder->groupStart()
            ->where('s.owner_user_id', $identity->id)
            ->orWhere('s.initiator_user_id', $identity->id)
            ->orWhere("s.id IN (SELECT session_id FROM remote_participants WHERE user_id = " . (int) $identity->id . " AND status IN ('APPROVED', 'JOINED', 'LEFT'))", null, false);

        if ($companyWide !== []) {
            $builder->orWhereIn('s.company_id', $companyWide);
        }
        $builder->groupEnd();

        if (! empty($filters['scopeType'])) {
            $builder->where('s.scope_type', $filters['scopeType']);
        }
        if (! empty($filters['companyId'])) {
            $builder->where('s.company_id', (int) $filters['companyId']);
        }
        if (! empty($filters['status'])) {
            $builder->where('s.status', $filters['status']);
        }
        if (! empty($filters['sessionType'])) {
            $builder->where('s.session_type', $filters['sessionType']);
        }
        if (! empty($filters['sourceProduct'])) {
            $builder->where('s.source_product', strtoupper((string) $filters['sourceProduct']));
        }
        if (! empty($filters['from'])) {
            $builder->where('s.created_at >=', $this->historyMoment((string) $filters['from'], 'from'));
        }
        if (! empty($filters['to'])) {
            $builder->where('s.created_at <=', $this->historyMoment((string) $filters['to'], 'to'));
        }

        $total = (clone $builder)->countAllResults(false);

        $items = $builder->orderBy('s.created_at', 'DESC')->limit($limit, $offset)->get()->getResultArray();

        return ['items' => $items, 'total' => $total];
    }

    /**
     * A history date filter as a timestamp PostgreSQL accepts, or a 400 naming the field.
     *
     * Passed through as typed, a value PostgreSQL could not read ("garbage") was a 500 and a critical log line,
     * and one only PostgreSQL could ("yesterday") filtered silently. Read the way the audit trail reads its own.
     */
    private function historyMoment(string $value, string $field): string
    {
        $value     = trim($value);
        $timestamp = strtotime($value . (preg_match('/^\d{4}-\d{2}-\d{2}$/', $value) === 1 ? ' 00:00:00 UTC' : ''));
        if ($timestamp === false) {
            throw ApiException::badRequest('VALIDATION_FAILED', 'Some of the details sent were not valid.', [
                'fields' => [$field => 'Use a date such as 2026-10-16.'],
            ]);
        }

        return gmdate('Y-m-d H:i:sP', $timestamp);
    }

    /** @return list<array<string, mixed>> */
    public function events(int $sessionId, int $limit = 200): array
    {
        return $this->db->table('remote_session_events e')
            ->select('e.event_type, e.actor_type, e.metadata, e.occurred_at, i.display_name AS actor_name')
            ->join('remote_identities i', 'i.id = e.actor_user_id', 'left')
            ->where('e.session_id', $sessionId)
            ->orderBy('e.occurred_at', 'ASC')
            ->limit($limit)
            ->get()
            ->getResultArray();
    }

    /**
     * Counters for the dashboard (§68). One query per number, all of them
     * scoped to what this person may actually see.
     *
     * @param  list<int> $companyWideIds
     * @return array<string, int|float|null>
     */
    public function dashboardMetrics(RemoteIdentity $identity, array $companyWideIds): array
    {
        $visible = function () use ($identity, $companyWideIds) {
            $builder = $this->db->table('remote_sessions s');
            $builder->groupStart()
                ->where('s.owner_user_id', $identity->id)
                ->orWhere("s.id IN (SELECT session_id FROM remote_participants WHERE user_id = " . (int) $identity->id . " AND status IN ('APPROVED', 'JOINED', 'LEFT'))", null, false);
            if ($companyWideIds !== []) {
                $builder->orWhereIn('s.company_id', $companyWideIds);
            }

            return $builder->groupEnd();
        };

        $active = $visible()
            ->whereIn('s.status', [SessionStatus::WAITING, SessionStatus::JOIN_REQUESTED, SessionStatus::CONNECTING, SessionStatus::ACTIVE, SessionStatus::PAUSED, SessionStatus::RECONNECTING])
            ->countAllResults();

        $thisMonth = $visible()
            ->where('s.created_at >=', gmdate('Y-m-01 00:00:00') . '+00')
            ->countAllResults();

        $avgRow = $visible()
            ->select('AVG(EXTRACT(EPOCH FROM (s.ended_at - s.started_at))) AS avg_seconds', false)
            ->where('s.started_at IS NOT NULL', null, false)
            ->where('s.ended_at IS NOT NULL', null, false)
            ->where('s.created_at >=', gmdate('Y-m-01 00:00:00') . '+00')
            ->get()
            ->getRowArray();

        return [
            'activeSessions'        => $active,
            'sessionsThisMonth'     => $thisMonth,
            'averageDurationSeconds' => $avgRow !== null && $avgRow['avg_seconds'] !== null ? (int) round((float) $avgRow['avg_seconds']) : null,
        ];
    }

    /** @return list<int> */
    public function companiesFor(int $userId): array
    {
        $rows = $this->db->table('remote_user_company_access')
            ->select('company_id')
            ->where('user_id', $userId)
            ->get()
            ->getResultArray();

        return array_map(static fn (array $r) => (int) $r['company_id'], $rows);
    }

    /** @param array<string, mixed> $session */
    public function durationSeconds(array $session): ?int
    {
        if ($session['started_at'] === null || $session['ended_at'] === null) {
            return null;
        }

        return max(0, strtotime((string) $session['ended_at']) - strtotime((string) $session['started_at']));
    }

    /**
     * The session's host — its owner, who in a browser session is also the person sharing.
     *
     * @param array<string, mixed> $session
     */
    public function assertHost(array $session, RemoteIdentity $identity, string $message): void
    {
        if ((int) $session['owner_user_id'] !== $identity->id) {
            throw ApiException::forbidden('SESSION_NOT_HOST', $message);
        }
    }

    /**
     * `AR-10282`. A sequence, not a random value, because it is a label people
     * read to each other — and it grants nothing on its own.
     */
    private function nextDisplayId(): string
    {
        $row = $this->db->query("SELECT nextval('remote_session_display_seq') AS n")->getRowArray();

        return 'AR-' . (string) ($row['n'] ?? random_int(10000, 99999));
    }

    /**
     * A join code nobody else is using.
     *
     * The retry loop exists because the code space is shared with every live
     * session; a collision is rare but must not become an error the user sees.
     * After the retries, the session is created without a code and can still be
     * joined by link.
     */
    private function allocateJoinCode(): ?string
    {
        for ($attempt = 0; $attempt < 8; $attempt++) {
            $code = Ids::joinCode($this->config->joinCodeLength);

            $taken = $this->db->table('remote_sessions')
                ->where('session_code', $code)
                ->countAllResults();

            if ($taken === 0) {
                return $code;
            }
        }

        log_message('error', 'Remote: could not allocate a unique join code after 8 attempts');

        return null;
    }

    /**
     * Refuse a new session once the plan's monthly allowance is spent (§79).
     * A null allowance means unlimited, which is the default.
     */
    private function enforceMonthlySessionQuota(?int $companyId): void
    {
        // The company's Manage plan first (remote.max_sessions_per_month, CONTRACTS §3.6): 402
        // PLAN_LIMIT_REACHED. Absent = unlimited; Remote's own entitlement row below still applies.
        if ($companyId !== null) {
            PlanEntitlements::assertRoom(
                $this->db,
                $companyId,
                PlanEntitlements::MAX_SESSIONS_PER_MONTH,
                fn (): int => $this->countingTowardsQuota(
                    $this->db->table('remote_sessions')
                        ->where('created_at >=', gmdate('Y-m-01 00:00:00') . '+00')
                        ->where('company_id', $companyId),
                )->countAllResults(),
                'session a month',
                'sessions a month',
            );
        }

        $entitlement = $this->policies->entitlement($companyId);
        $allowance   = $entitlement['max_monthly_sessions'];

        if ($allowance === null) {
            return;
        }

        $builder = $this->db->table('remote_sessions')->where('created_at >=', gmdate('Y-m-01 00:00:00') . '+00');
        $companyId === null ? $builder->where('company_id', null) : $builder->where('company_id', $companyId);

        if ($this->countingTowardsQuota($builder)->countAllResults() >= (int) $allowance) {
            throw ApiException::forbidden(
                'SESSION_QUOTA_REACHED',
                'This organisation has used all its Remote sessions for the month.',
                ['plan' => $entitlement['plan_code'], 'allowance' => (int) $allowance],
            );
        }
    }

    /**
     * A Remote ID request counts towards the month's sessions only once the computer accepts it. Anybody who
     * knows an online computer's Remote ID can ask; requests nobody accepted (waiting, declined, withdrawn,
     * expired) must not use up the organisation's allowance.
     */
    private function countingTowardsQuota(\CodeIgniter\Database\BaseBuilder $builder): \CodeIgniter\Database\BaseBuilder
    {
        return $builder
            ->groupStart()
                ->where('access_mode', null)
                ->orWhere('access_mode !=', 'REQUEST')
                ->orWhere('host_decision', 'ACCEPTED')
            ->groupEnd();
    }

    private function surfaceRefusalMessage(string $surface): string
    {
        return match ($surface) {
            'monitor' => 'Entire-screen sharing is not permitted for your organisation.',
            'window'  => 'Application-window sharing is not permitted for your organisation.',
            default   => 'That way of sharing is not permitted for your organisation.',
        };
    }

    private function timestampIn(int $minutes): string
    {
        return Clock::inMinutes($minutes);
    }
}
