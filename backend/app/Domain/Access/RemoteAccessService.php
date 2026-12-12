<?php

declare(strict_types=1);

namespace App\Domain\Access;

use App\Domain\Audit\AuditService;
use App\Domain\Audit\EventType;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Device\DevicePrincipal;
use App\Domain\Device\DeviceService;
use App\Domain\Device\DeviceSessionService;
use App\Domain\Policy\EffectivePolicyResolver;
use App\Domain\Policy\PermissionCatalog;
use App\Domain\Session\ControlService;
use App\Domain\Session\ParticipantService;
use App\Domain\Session\SessionService;
use App\Domain\Session\SessionStatus;
use App\Domain\Support\ApiException;
use App\Domain\Support\Clock;
use App\Domain\Support\Ids;
use App\Domain\TwoStep\TwoStepService;
use CodeIgniter\Database\BaseConnection;

/**
 * Connecting to a computer by its Remote ID (Remote 2.0, docs/remote-2.0/CONTRACTS.md).
 *
 * A person reaching their own computer with nobody at it is
 * {@see DeviceSessionService::startUnattended()}, and is not here.
 *
 *   A. **Request approval.** Somebody signed in to AICountly types the ID. A
 *      session is created for the computer, in its owner's scope, with the
 *      requester waiting (REQUESTED) and the computer's answer PENDING for
 *      {@see REQUEST_TTL} seconds. The computer shows who is asking and what for;
 *      Accept admits them, and the computer starts hosting — its native capture
 *      starts when the viewer's connection is up, with no Share step anywhere.
 *   B. **Temporary password.** As A, with the password the computer is showing.
 *      A matching password is spent atomically. If the person at the computer
 *      chose "connect without asking when the password is right", the request is
 *      accepted at once within the profile they chose; otherwise it waits for
 *      Accept exactly like A.
 *   C. **Unattended password.** The one the computer's owner set for it
 *      ({@see UnattendedPasswords}), for when nobody is there. A matching one is
 *      accepted at once, and the computer shows an unattended connection. It
 *      needs what the owner's own unattended connection needs — two-step
 *      verification on the person connecting, and unattended access still
 *      allowed and on — and for an organisation's computer, a colleague whom it
 *      permits to connect unattended. A password does not make a stranger one.
 *
 * What a caller who is not entitled learns is deliberately flat: an unknown ID,
 * a revoked computer, one that is offline, paused or busy all read
 * COMPUTER_UNAVAILABLE, and a wrong, expired, spent or disabled password all
 * read INVALID_CREDENTIAL. The ID is an address; it confirms nothing.
 */
final class RemoteAccessService
{
    public const REQUEST_TTL            = 60;
    /** More requests than this to one computer inside a minute and it reads as busy (abuse and quota guard). */
    public const MAX_REQUESTS_PER_MINUTE = 6;

    public const METHOD_APPROVAL = 'APPROVAL';
    public const METHOD_PASSWORD = 'TEMPORARY_PASSWORD';
    public const METHOD_UNATTENDED = 'UNATTENDED_PASSWORD';

    public function __construct(
        private readonly BaseConnection $db,
        private readonly DeviceService $devices,
        private readonly DeviceSessionService $deviceSessions,
        private readonly SessionService $sessions,
        private readonly ParticipantService $participants,
        private readonly EffectivePolicyResolver $policies,
        private readonly AuditService $audit,
        private readonly TemporaryPasswords $passwords,
        private readonly UnattendedPasswords $unattended,
        private readonly TwoStepService $twoStep,
    ) {
    }

    // ------------------------------------------------------------- controller

    /**
     * Ask a computer for access.
     *
     * @return array{session: array<string, mixed>, participant: array<string, mixed>, controlAvailable: bool}
     */
    public function request(RemoteIdentity $caller, string $remoteIdInput, bool $wantsControl, ?string $temporaryPassword, ?string $unattendedPassword = null): array
    {
        $remoteId = RemoteIds::normalise($remoteIdInput);
        if ($remoteId === '') {
            throw ApiException::badRequest('INVALID_REMOTE_ID', 'A Remote ID is nine digits, like 482 719 603.');
        }

        $method = ($temporaryPassword !== null && trim($temporaryPassword) !== '') ? self::METHOD_PASSWORD : self::METHOD_APPROVAL;
        if ($unattendedPassword !== null && $unattendedPassword !== '') {
            if ($method === self::METHOD_PASSWORD) {
                throw ApiException::badRequest('ONE_PASSWORD_ONLY', 'Use the temporary password or the unattended password, not both.');
            }
            $method = self::METHOD_UNATTENDED;

            // About the person asking, and before the ID is looked at, so it says nothing about the computer.
            $this->twoStep->requireVerified($caller, null, TwoStepService::PURPOSE_UNATTENDED_CONNECT);
        }

        $device = $this->devices->findByRemoteId($remoteId);

        if ($device === null
            || (string) $device['status'] !== DeviceService::STATUS_ACTIVE
            || $device['incoming_requests_enabled'] !== true
            || ! $this->devices->isOnline($device)
        ) {
            throw self::unavailable();
        }

        $owner = $this->deviceSessions->ownerIdentity($device);
        if ($owner === null) {
            throw self::unavailable();
        }

        // The same person asking the same computer again (a double click, a retry after a lost response)
        // gets the request already waiting, not a second one.
        $existing = $this->pendingFrom($caller, (int) $device['id']);
        if ($existing !== null && $method === self::METHOD_APPROVAL) {
            $participant = $this->participants->findByUser((int) $existing['id'], $caller->id);

            return [
                'session'          => $existing,
                'participant'      => $participant ?? [],
                'controlAvailable' => (bool) $existing['requested_control'],
            ];
        }

        $recent = $this->db->table('remote_sessions')
            ->where('device_id', (int) $device['id'])
            ->where('access_mode', 'REQUEST')
            ->where('created_at >', gmdate('Y-m-d H:i:sP', time() - 60))
            ->countAllResults();
        if ($recent >= self::MAX_REQUESTS_PER_MINUTE) {
            throw self::unavailable();
        }

        $credentialId = null;
        if ($method === self::METHOD_PASSWORD) {
            $credentialId = $device['temporary_password_enabled'] === true
                ? $this->passwords->redeem($device, (string) $temporaryPassword)
                : null;

            if ($credentialId === null) {
                $this->audit->recordMaterial(
                    EventType::TEMPORARY_PASSWORD_REJECTED,
                    $caller->id,
                    'USER',
                    $device['company_id'] !== null ? (int) $device['company_id'] : null,
                    null,
                    null,
                    null,
                    ['deviceUuid' => (string) $device['uuid']],
                    ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => (string) $device['device_name']],
                    'A temporary password did not match',
                    'security',
                );

                throw ApiException::forbidden(
                    'INVALID_CREDENTIAL',
                    'That Remote ID and password did not match, or the password is no longer valid. Ask for the current one.',
                );
            }
        }

        $unattendedHash = null;
        if ($method === self::METHOD_UNATTENDED) {
            $unattendedHash = $this->unattended->verify($device, (string) $unattendedPassword);

            if ($unattendedHash === null || ! $this->mayUseUnattendedPassword($caller, $owner, $device)) {
                $this->audit->recordMaterial(
                    EventType::UNATTENDED_PASSWORD_REJECTED,
                    $caller->id,
                    'USER',
                    $device['company_id'] !== null ? (int) $device['company_id'] : null,
                    null,
                    null,
                    null,
                    ['deviceUuid' => (string) $device['uuid'], 'matched' => $unattendedHash !== null],
                    ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => (string) $device['device_name']],
                    'An unattended password was refused',
                    'security',
                );

                throw self::wrongUnattendedPassword();
            }
        }

        $companyId    = $device['company_id'] !== null ? (int) $device['company_id'] : null;
        $policy       = $this->policies->resolveForDevice($owner, $device);
        $capabilities = $this->devices->effectiveCapabilities($device, $policy);
        $allowedModes = $policy->allowedShareModes();

        if (! in_array('ENTIRE_MONITOR', $allowedModes, true) || ($capabilities['screen_share'] ?? false) !== true) {
            throw self::unavailable();
        }

        $controlAvailable = ($capabilities['remote_control'] ?? false) === true && $policy->allowRemoteControl;
        $requestedControl = $wantsControl && $controlAvailable;

        $this->db->transException(true)->transStart();

        try {
            // Serialised with stop-all (and any other change to the computer's settings): a request that
            // arrives while "Stop all incoming access" runs either finishes first, and is then ended by it,
            // or waits and sees requests switched off. Nothing admitted here uses settings read earlier.
            $device = $this->lockDevice((int) $device['id']);
            if ((string) $device['status'] !== DeviceService::STATUS_ACTIVE || $device['incoming_requests_enabled'] !== true) {
                throw self::unavailable();
            }
            if ($unattendedHash !== null && ! $this->unattended->stillStands((int) $device['id'], $unattendedHash)) {
                throw self::wrongUnattendedPassword();
            }

            $session = $this->sessions->create($owner, [
                'scopeType'          => $companyId === null ? 'PERSONAL' : 'COMPANY',
                'companyId'          => $companyId,
                'sessionType'        => $companyId === null ? 'ASSISTANCE' : 'INTERNAL',
                'requestedShareMode' => 'ENTIRE_MONITOR',
            ], $policy);

            $this->db->table('remote_sessions')->where('id', $session['id'])->update([
                'access_mode'        => 'REQUEST',
                'device_id'          => $device['id'],
                'host_decision'      => 'PENDING',
                'request_expires_at' => gmdate('Y-m-d H:i:sP', time() + self::REQUEST_TTL),
                'request_method'     => $method,
                'requested_control'  => $requestedControl,
                // A request is joined by being accepted, never by a code.
                'session_code'       => null,
                'updated_at'         => Clock::now(),
            ]);

            // The owner's own seat, made by create(), is not somebody watching — unless the owner is the one asking.
            $seat = $this->participants->findByUser((int) $session['id'], $owner->id);
            if ($seat !== null) {
                $this->db->table('remote_participants')->where('id', $seat['id'])->update([
                    'participant_role' => ParticipantService::ROLE_VIEWER,
                    'is_host'          => false,
                    'is_sharing'       => false,
                    'status'           => 'LEFT',
                    'joined_at'        => null,
                    'left_at'          => Clock::now(),
                    'connection_state' => 'CLOSED',
                    'updated_at'       => Clock::now(),
                ]);
            }

            $session = $this->sessions->findByUuidOrFail((string) $session['uuid']);
            $this->deviceSessions->attachDeviceParticipant($session, $device, $capabilities, true);
            $participant = $this->participants->requestJoin(
                $session,
                $caller,
                $caller->displayName,
                ParticipantService::ROLE_VIEWER,
                null,
                null,
                null,
                // Kept on the seat, so the session's address list can say where the request came from.
                \App\Domain\Session\SessionAddresses::requestIp(),
            );

            if ($credentialId !== null) {
                $this->passwords->attachSession($credentialId, (int) $session['id']);
            }

            $this->audit->record(
                $session,
                EventType::REMOTE_ACCESS_REQUESTED,
                $caller->id,
                'USER',
                (int) $participant['id'],
                (string) $participant['uuid'],
                [
                    'method'           => $method,
                    'requestedControl' => $requestedControl,
                    'deviceUuid'       => (string) $device['uuid'],
                ],
            );

            if ($method === self::METHOD_PASSWORD && $device['temporary_password_auto_accept'] === true) {
                $this->decide(
                    $session,
                    $device,
                    true,
                    $requestedControl && $device['temporary_password_allow_control'] === true,
                    'TEMPORARY_PASSWORD_PROFILE',
                );
            }

            if ($unattendedHash !== null) {
                $this->decide($session, $device, true, $requestedControl, self::METHOD_UNATTENDED);
                $this->unattended->used((int) $device['id']);
            }

            $this->db->transComplete();
        } catch (\Throwable $e) {
            $this->db->transRollback();

            throw $e;
        }

        return [
            'session'          => $this->sessions->findByUuidOrFail((string) $session['uuid']),
            'participant'      => $this->participants->findByIdOrFail((int) $participant['id']),
            'controlAvailable' => $controlAvailable,
        ];
    }

    /**
     * The sender withdrawing a request that has not been answered. An accepted one is ended through the
     * ordinary session End instead.
     *
     * @return array<string, mixed> the session
     */
    public function cancel(RemoteIdentity $caller, string $sessionUuid): array
    {
        $session = Ids::isUuid($sessionUuid) ? $this->sessions->findByUuid($sessionUuid) : null;
        $mine    = $session !== null ? $this->participants->findByUser((int) $session['id'], $caller->id) : null;

        if ($session === null || (string) $session['access_mode'] !== 'REQUEST' || $mine === null) {
            throw ApiException::notFound('That request could not be found.');
        }

        if ((string) $session['host_decision'] !== 'PENDING') {
            return $session;
        }

        $this->db->transException(true)->transStart();

        try {
            $this->db->table('remote_sessions')
                ->where('id', $session['id'])->where('host_decision', 'PENDING')
                ->update(['host_decision' => 'CANCELLED', 'host_decided_at' => Clock::now(), 'updated_at' => Clock::now()]);

            // The computer answered first (accepted, declined) or the request expired: that answer stands, and
            // an accepted session is ended through the ordinary End, never by a withdrawal that lost the race.
            if ($this->db->affectedRows() === 0) {
                $this->db->transComplete();

                return $this->sessions->findByUuidOrFail((string) $session['uuid']);
            }

            $closed = $this->sessions->closeAs(
                $this->sessions->findByUuidOrFail((string) $session['uuid']),
                SessionStatus::ENDED,
                'REQUEST_CANCELLED',
                $caller->id,
                'USER',
                EventType::REMOTE_ACCESS_CANCELLED,
            );

            $this->db->transComplete();
        } catch (\Throwable $e) {
            $this->db->transRollback();

            throw $e;
        }

        return $closed;
    }

    // ------------------------------------------------------------- computer

    /**
     * Requests waiting for this computer's answer, oldest first. Overdue ones are expired on the way.
     *
     * @return list<array<string, mixed>>
     */
    public function incomingFor(DevicePrincipal $principal): array
    {
        $device = $this->devices->findByUuidOrFail($principal->deviceUuid);
        $this->expireOverdue((int) $device['id']);

        $rows = $this->db->table('remote_sessions s')
            ->select('s.uuid, s.request_method, s.requested_control, s.request_expires_at, s.created_at,
                      p.uuid AS participant_uuid, i.display_name AS requester_name, c.name AS company_name')
            ->join('remote_participants p', "p.session_id = s.id AND p.device_id IS NULL AND p.status = 'REQUESTED'")
            ->join('remote_identities i', 'i.id = p.user_id')
            ->join('remote_company_directory c', 'c.company_id = s.company_id', 'left')
            ->where('s.device_id', (int) $device['id'])
            ->where('s.access_mode', 'REQUEST')
            ->where('s.host_decision', 'PENDING')
            ->orderBy('s.created_at', 'ASC')
            ->limit(5)
            ->get()->getResultArray();

        return array_map(static fn (array $row) => [
            'sessionUuid'      => (string) $row['uuid'],
            'participantUuid'  => (string) $row['participant_uuid'],
            // Verified: the name on the AICountly account the request was made from, as the portal vouched for it.
            'requesterName'    => (string) $row['requester_name'],
            'requesterVerified' => true,
            'companyName'      => $row['company_name'] ?? null,
            'method'           => (string) $row['request_method'],
            'requestedControl' => $row['requested_control'] === true || $row['requested_control'] === 't',
            'expiresAt'        => Clock::iso($row['request_expires_at']),
            'createdAt'        => Clock::iso($row['created_at']),
        ], $rows);
    }

    /**
     * The person at the computer answers a request.
     *
     * @return array<string, mixed> the session
     */
    public function answer(DevicePrincipal $principal, string $sessionUuid, bool $accept, bool $allowControl): array
    {
        $device  = $this->devices->findByUuidOrFail($principal->deviceUuid);
        $session = Ids::isUuid($sessionUuid) ? $this->sessions->findByUuid($sessionUuid) : null;

        if ($session === null
            || (string) $session['access_mode'] !== 'REQUEST'
            || (int) $session['device_id'] !== (int) $device['id']
        ) {
            throw ApiException::notFound('That request could not be found.');
        }

        $this->expireOverdue((int) $device['id']);
        $session = $this->sessions->findByUuidOrFail($sessionUuid);

        if ((string) $session['host_decision'] !== 'PENDING') {
            throw ApiException::conflict(
                'REQUEST_NOT_PENDING',
                'That request has already been answered, withdrawn or has expired.',
                ['hostDecision' => $session['host_decision']],
            );
        }

        $this->db->transException(true)->transStart();
        try {
            $result = $this->decide($session, $device, $accept, $accept && $allowControl && $session['requested_control'] === true, 'HOST_DECISION');
            $this->db->transComplete();
        } catch (\Throwable $e) {
            $this->db->transRollback();

            throw $e;
        }

        return $result;
    }

    /**
     * Accepted requests this computer should now host, for the agent's ordinary hosting loop.
     *
     * @return list<array<string, mixed>>
     */
    public function hostableFor(int $deviceId): array
    {
        $rows = $this->db->table('remote_sessions')
            ->where('device_id', $deviceId)
            ->where('access_mode', 'REQUEST')
            ->where('host_decision', 'ACCEPTED')
            ->whereNotIn('status', [SessionStatus::ENDED, SessionStatus::EXPIRED, SessionStatus::FAILED, SessionStatus::DECLINED])
            ->where('expires_at >', Clock::now())
            ->orderBy('host_decided_at', 'DESC')
            ->limit(5)
            ->get()->getResultArray();

        return array_map(fn (array $row) => $this->sessions->castRow($row), $rows);
    }

    /**
     * What the person at this computer allows, and whether a temporary password is live.
     *
     * @param  array<string, mixed> $device
     * @return array<string, mixed>
     */
    public function accessState(array $device): array
    {
        $live = $this->passwords->liveFor((int) $device['id']);

        return [
            'incomingRequestsEnabled' => $device['incoming_requests_enabled'] === true,
            'incomingStoppedAt'       => Clock::iso($device['incoming_stopped_at'] ?? null),
            'temporaryPassword'       => [
                'enabled'      => $device['temporary_password_enabled'] === true,
                'autoAccept'   => $device['temporary_password_auto_accept'] === true,
                'allowControl' => $device['temporary_password_allow_control'] === true,
                'live'         => $live !== null,
                'expiresAt'    => $live !== null ? Clock::iso($live['expiresAt']) : null,
            ],
        ];
    }

    /**
     * Change what this computer allows. Only from the computer's own credential.
     *
     * @param  array<string, mixed> $input
     * @return array<string, mixed> the new access state
     */
    public function updateAccess(DevicePrincipal $principal, array $input): array
    {
        $device = $this->devices->findByUuidOrFail($principal->deviceUuid);
        $map    = [
            'incomingRequestsEnabled'      => 'incoming_requests_enabled',
            'temporaryPasswordEnabled'     => 'temporary_password_enabled',
            'temporaryPasswordAutoAccept'  => 'temporary_password_auto_accept',
            'temporaryPasswordAllowControl' => 'temporary_password_allow_control',
        ];

        $update = [];
        foreach ($map as $key => $column) {
            if (array_key_exists($key, $input)) {
                if (! is_bool($input[$key])) {
                    throw ApiException::badRequest('INVALID_ACCESS_SETTING', "{$key} must be true or false.");
                }
                $update[$column] = $input[$key];
            }
        }

        if ($update === []) {
            return $this->accessState($device);
        }

        if (($update['incoming_requests_enabled'] ?? null) === true) {
            $update['incoming_stopped_at'] = null;
        }
        $update['updated_at'] = Clock::now();

        $this->db->table('remote_devices')->where('id', $device['id'])->update($update);

        if (($update['temporary_password_enabled'] ?? null) === false) {
            $this->passwords->revokeLive((int) $device['id'], 'DISABLED');
        }

        $this->audit->recordMaterial(
            EventType::DEVICE_ACCESS_SETTINGS_CHANGED,
            (int) $device['user_id'],
            'DEVICE',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            ['deviceUuid' => (string) $device['uuid'], 'changes' => array_diff_key($update, ['updated_at' => 1])],
            ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => (string) $device['device_name']],
            'Changed incoming access on ' . $device['device_name'],
        );

        return $this->accessState($this->devices->findByUuidOrFail($principal->deviceUuid));
    }

    /**
     * A new temporary password for this computer. The only place the password exists in clear.
     *
     * @return array{password: string, formatted: string, expiresAt: string}
     */
    public function rotatePassword(DevicePrincipal $principal): array
    {
        $device = $this->devices->findByUuidOrFail($principal->deviceUuid);

        if ($device['temporary_password_enabled'] !== true) {
            throw ApiException::conflict('TEMPORARY_PASSWORD_DISABLED', 'Temporary passwords are switched off on this computer.');
        }

        $issued = $this->passwords->rotate($device);

        $this->audit->recordMaterial(
            EventType::TEMPORARY_PASSWORD_ROTATED,
            (int) $device['user_id'],
            'DEVICE',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            ['deviceUuid' => (string) $device['uuid']],
            ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => (string) $device['device_name']],
            'Issued a new temporary password on ' . $device['device_name'],
        );

        return [
            'password'  => $issued['password'],
            'formatted' => TemporaryPasswords::format($issued['password']),
            'expiresAt' => (string) Clock::iso($issued['expiresAt']),
        ];
    }

    /**
     * "Stop all incoming access": requests off, the temporary password revoked, unattended access off, and
     * every session this computer hosts or is asked to host ended. Turning requests back on is one switch;
     * unattended access has to be set up again deliberately.
     *
     * @return array{endedSessions: int, access: array<string, mixed>}
     */
    public function stopAll(DevicePrincipal $principal): array
    {
        $device = $this->devices->findByUuidOrFail($principal->deviceUuid);

        // Under the computer's row lock, as request() takes it: requests are switched off and the password
        // revoked before the sessions are gathered, so a request admitted a moment earlier is among the
        // sessions ended, and one arriving now waits for this and then finds requests off.
        $this->db->transException(true)->transStart();

        try {
            $device = $this->lockDevice((int) $device['id']);

            $this->db->table('remote_devices')->where('id', $device['id'])->update([
                'incoming_requests_enabled' => false,
                'incoming_stopped_at'       => Clock::now(),
                'unattended_access_enabled' => false,
                'unattended_enabled_at'     => null,
                'updated_at'                => Clock::now(),
            ] + UnattendedPasswords::CLEARED);
            $this->passwords->revokeLive((int) $device['id'], 'STOP_ALL');

            $ended = $this->closeAllFor($device, 'INCOMING_ACCESS_STOPPED', null, 'DEVICE', EventType::SESSION_ENDED);

            $this->db->transComplete();
        } catch (\Throwable $e) {
            $this->db->transRollback();

            throw $e;
        }

        $this->audit->recordMaterial(
            EventType::INCOMING_ACCESS_STOPPED,
            (int) $device['user_id'],
            'DEVICE',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            ['deviceUuid' => (string) $device['uuid'], 'endedSessions' => $ended],
            ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => (string) $device['device_name']],
            'Stopped all incoming access on ' . $device['device_name'],
            'security',
        );

        return [
            'endedSessions' => $ended,
            'access'        => $this->accessState($this->devices->findByUuidOrFail($principal->deviceUuid)),
        ];
    }

    /**
     * End every live session that names this computer — hosted, requested or unattended. Used by stop-all and
     * by unlinking.
     *
     * @param array<string, mixed> $device
     */
    public function closeAllFor(array $device, string $reason, ?int $actorUserId, string $actorType, string $eventType): int
    {
        $rows = $this->db->table('remote_sessions')
            ->select('uuid')
            ->where('device_id', (int) $device['id'])
            ->whereNotIn('status', [SessionStatus::ENDED, SessionStatus::EXPIRED, SessionStatus::FAILED, SessionStatus::DECLINED])
            ->get()->getResultArray();

        $closed = 0;
        foreach ($rows as $row) {
            $session = $this->sessions->findByUuid((string) $row['uuid']);
            if ($session === null || SessionStatus::isTerminal((string) $session['status'])) {
                continue;
            }

            if ((string) ($session['host_decision'] ?? '') === 'PENDING') {
                $this->db->table('remote_sessions')->where('id', $session['id'])
                    ->update(['host_decision' => 'DECLINED', 'host_decided_at' => Clock::now()]);
            }

            $this->sessions->closeAs($session, SessionStatus::ENDED, $reason, $actorUserId, $actorType, $eventType);
            $closed++;
        }

        return $closed;
    }

    // ------------------------------------------------------------- internals

    /**
     * Take the computer's row lock for the rest of the caller's transaction, then read the row as it is now.
     *
     * @return array<string, mixed>
     */
    private function lockDevice(int $deviceId): array
    {
        $this->db->query('SELECT id FROM remote_devices WHERE id = ? FOR UPDATE', [$deviceId]);

        $row = $this->db->table('remote_devices')->select('uuid')->where('id', $deviceId)->get()->getRowArray();
        if ($row === null) {
            throw self::unavailable();
        }

        return $this->devices->findByUuidOrFail((string) $row['uuid']);
    }

    /**
     * Record the computer's answer. Accept admits the requester (and grants control only if it was asked for
     * and allowed); decline closes the request. Callers hold the transaction.
     *
     * @param  array<string, mixed> $session
     * @param  array<string, mixed> $device
     * @return array<string, mixed> the session
     */
    private function decide(array $session, array $device, bool $accept, bool $grantControl, string $reason): array
    {
        $this->db->table('remote_sessions')
            ->where('id', $session['id'])
            ->where('host_decision', 'PENDING')
            ->update([
                'host_decision'   => $accept ? 'ACCEPTED' : 'DECLINED',
                'host_decided_at' => Clock::now(),
                'updated_at'      => Clock::now(),
            ]);

        if ($this->db->affectedRows() === 0) {
            throw ApiException::conflict('REQUEST_NOT_PENDING', 'That request has already been answered, withdrawn or has expired.');
        }

        $requester = $this->db->table('remote_participants')
            ->where('session_id', $session['id'])
            ->where('device_id', null)
            ->where('status', 'REQUESTED')
            ->get()->getRowArray();

        $owner = $this->deviceSessions->ownerIdentity($device);

        if (! $accept) {
            if ($requester !== null) {
                $this->db->table('remote_participants')->where('id', $requester['id'])
                    ->update(['status' => 'DENIED', 'updated_at' => Clock::now()]);
            }

            return $this->sessions->closeAs(
                $this->sessions->findByUuidOrFail((string) $session['uuid']),
                SessionStatus::DECLINED,
                'REQUEST_DECLINED',
                $owner?->id,
                'DEVICE',
                EventType::REMOTE_ACCESS_DECLINED,
            );
        }

        if ($requester !== null) {
            $update = [
                'status'              => 'APPROVED',
                'approved_by_user_id' => $owner?->id,
                'updated_at'          => Clock::now(),
            ];

            if ($grantControl) {
                $update += [
                    'control_state'        => ControlService::STATE_GRANTED,
                    'control_requested_at' => Clock::now(),
                    'control_granted_at'   => Clock::now(),
                ];
            }

            $this->db->table('remote_participants')->where('id', $requester['id'])->update($update);
        }

        $fresh = $this->sessions->findByUuidOrFail((string) $session['uuid']);
        $this->audit->record(
            $fresh,
            // Nobody accepted an unattended connection, so the record does not say somebody did.
            $reason === self::METHOD_UNATTENDED ? EventType::UNATTENDED_SESSION_STARTED : EventType::REMOTE_ACCESS_ACCEPTED,
            $owner?->id,
            'DEVICE',
            $requester !== null ? (int) $requester['id'] : null,
            $requester !== null ? (string) $requester['uuid'] : null,
            ['reason' => $reason, 'controlGranted' => $grantControl],
        );

        if ($grantControl && $requester !== null) {
            $this->audit->record($fresh, EventType::CONTROL_GRANTED, $owner?->id, 'DEVICE', (int) $requester['id'], (string) $requester['uuid'], ['reason' => $reason]);
        }

        return $fresh;
    }

    private function expireOverdue(int $deviceId): void
    {
        $rows = $this->db->table('remote_sessions')
            ->select('uuid')
            ->where('device_id', $deviceId)
            ->where('access_mode', 'REQUEST')
            ->where('host_decision', 'PENDING')
            ->where('request_expires_at <', Clock::now())
            ->get()->getResultArray();

        foreach ($rows as $row) {
            $session = $this->sessions->findByUuid((string) $row['uuid']);
            if ($session === null) {
                continue;
            }

            $this->db->table('remote_sessions')->where('id', $session['id'])->where('host_decision', 'PENDING')
                ->update(['host_decision' => 'EXPIRED', 'host_decided_at' => Clock::now()]);

            if ($this->db->affectedRows() > 0) {
                $this->sessions->closeAs($session, SessionStatus::EXPIRED, 'REQUEST_EXPIRED', null, 'SYSTEM', EventType::REMOTE_ACCESS_EXPIRED);
            }
        }
    }

    /** @return array<string, mixed>|null */
    private function pendingFrom(RemoteIdentity $caller, int $deviceId): ?array
    {
        $this->expireOverdue($deviceId);

        $row = $this->db->table('remote_sessions s')
            ->select('s.uuid')
            ->join('remote_participants p', 'p.session_id = s.id AND p.device_id IS NULL')
            ->where('s.device_id', $deviceId)
            ->where('s.access_mode', 'REQUEST')
            ->where('s.host_decision', 'PENDING')
            ->where('p.user_id', $caller->id)
            ->where('p.status', 'REQUESTED')
            ->get()->getRowArray();

        return $row === null ? null : $this->sessions->findByUuid((string) $row['uuid']);
    }

    /**
     * Whether an unattended password may be used here at all, by this person, as things stand now: the owner's
     * policy still allows unattended access, and an organisation's computer is opened only to somebody the
     * organisation lets connect unattended.
     *
     * @param array<string, mixed> $device
     */
    private function mayUseUnattendedPassword(RemoteIdentity $caller, RemoteIdentity $owner, array $device): bool
    {
        try {
            if (! $this->policies->resolveForDevice($owner, $device)->allowUnattendedAccess) {
                return false;
            }
            if ($device['company_id'] === null) {
                return true;
            }

            $theirs = $this->policies->resolve($caller, 'COMPANY', (int) $device['company_id']);

            return $theirs->allowUnattendedAccess && $theirs->can(PermissionCatalog::UNATTENDED_ACCESS);
        } catch (ApiException) {
            return false;
        }
    }

    private static function wrongUnattendedPassword(): ApiException
    {
        return ApiException::forbidden(
            'INVALID_CREDENTIAL',
            'That Remote ID and unattended password did not match, or this computer does not allow it. After a few wrong tries it refuses every password for a while. Check with its owner.',
        );
    }

    private static function unavailable(): ApiException
    {
        return ApiException::conflict(
            'COMPUTER_UNAVAILABLE',
            'That computer cannot be reached right now. Check the Remote ID, or ask the person at it to open AICountly Remote.',
        );
    }
}
