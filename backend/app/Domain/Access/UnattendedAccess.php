<?php

declare(strict_types=1);

namespace App\Domain\Access;

use App\Domain\Audit\AuditService;
use App\Domain\Audit\EventType;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Device\DeviceService;
use App\Domain\Device\DeviceSessionService;
use App\Domain\Policy\EffectivePolicyResolver;
use App\Domain\Policy\PermissionCatalog;
use App\Domain\Support\ApiException;
use App\Domain\Support\Clock;
use App\Domain\Support\Ids;
use App\Domain\TwoStep\TwoStepService;
use CodeIgniter\Database\BaseConnection;

/**
 * Letting somebody else reach a computer with nobody at it
 * (docs/remote-2.0/CONTRACTS.md, "Unattended access for somebody else").
 *
 * Nobody chooses, tells or types a password. One person asks, from the computer
 * they will connect from; the owner of the other one accepts; and for
 * {@see DAYS} days that person can connect from that computer. Asking makes a
 * long random key, which stays on the asking computer and is kept here only as
 * a hash, so what the owner accepted is one person on one computer rather than
 * anybody who has heard a word.
 *
 * Three things must hold each time it is used: the key, the AICOUNTLY account it
 * was given to, and that account's own two-step verification. Accepting asks of
 * the owner all that switching unattended access on does. Either side can end it
 * whenever they like, and neither is asked for anything first.
 *
 * It depends on the computer's own switch. While unattended access is off no key
 * opens anything, and switching it on again ends every key from before
 * ({@see endAll()}), so there is one place where that is made sure of whichever
 * way it was switched off.
 */
final class UnattendedAccess
{
    /** How long one acceptance lasts. Renewing is asking again. */
    public const DAYS = 90;
    /** How long a request waits for an answer. */
    public const WAIT_DAYS = 7;
    /** More than this waiting at one computer is somebody making a nuisance of themselves. */
    public const MAX_WAITING = 10;
    /** How long the person who was given access still sees that it was ended or ran out. */
    private const KEEP_SHOWING_DAYS = 90;

    private const WAITING = "(g.ended_at IS NULL AND g.requested_at > NOW() - INTERVAL '" . self::WAIT_DAYS . " days')";
    private const ACTIVE  = '(g.ended_at IS NULL AND g.expires_at > NOW())';

    public function __construct(
        private readonly BaseConnection $db,
        private readonly DeviceService $devices,
        private readonly DeviceSessionService $deviceSessions,
        private readonly EffectivePolicyResolver $policies,
        private readonly AuditService $audit,
        private readonly TwoStepService $twoStep,
    ) {
    }

    // ------------------------------------------------- the person connecting

    /**
     * Ask for unattended access to a computer, or for it to be renewed.
     *
     * With the key of access that has run out, or soon will, the same access is asked for again and the key
     * stays. Without one a new key is made, and this answer is the only time it is ever told.
     *
     * Every reason the computer might have for not taking the request gets one answer, so it does not say
     * which Remote IDs exist or which computers are left open.
     *
     * @return array{access: array<string, mixed>, key: string}
     */
    public function ask(RemoteIdentity $caller, string $remoteIdInput, ?string $key = null): array
    {
        $remoteId = RemoteIds::normalise($remoteIdInput);
        if ($remoteId === '') {
            throw ApiException::badRequest('INVALID_REMOTE_ID', 'A Remote ID is nine digits, like 482 719 603.');
        }

        // Asked of them now rather than after the owner has accepted: without it the access could not be used.
        $this->twoStep->requireVerified($caller, null, TwoStepService::PURPOSE_UNATTENDED_CONNECT);

        $device = $this->devices->findByRemoteId($remoteId);
        $owner  = $device === null ? null : $this->deviceSessions->ownerIdentity($device);

        if ($device === null
            || $owner === null
            || (string) $device['status'] !== DeviceService::STATUS_ACTIVE
            || $device['incoming_requests_enabled'] !== true
            || $device['unattended_access_enabled'] !== true
            || ! $this->allowed($caller, $owner, $device)
        ) {
            throw self::notTaken();
        }

        if ($owner->id === $caller->id) {
            throw ApiException::conflict(
                'UNATTENDED_OWN_COMPUTER',
                'This computer is yours, so you need nobody’s permission. Open Computers and press Connect.',
            );
        }

        $this->db->transException(true)->transStart();

        try {
            // One at a time for each computer, so two requests at once cannot both be the last one allowed.
            $this->db->query('SELECT id FROM remote_devices WHERE id = ? FOR UPDATE', [(int) $device['id']]);

            $held = $key !== null && $key !== '' ? $this->byKey((int) $device['id'], $caller->id, $key) : null;
            if ($held !== null && $held['ended_at'] === null) {
                if (! self::isTrue($held['waiting'])) {
                    $this->assertRoom((int) $device['id']);
                    $this->db->table('remote_unattended_grants')->where('id', $held['id'])
                        ->update(['requested_at' => Clock::now(), 'updated_at' => Clock::now()]);
                    $this->record(EventType::UNATTENDED_ACCESS_REQUESTED, $caller, $device, $caller->displayName, 'Asked to renew unattended access to ');
                }
                $id = (int) $held['id'];
            } else {
                // A newer request from the same person takes the place of one nobody has answered.
                $this->db->query(
                    'UPDATE remote_unattended_grants g SET ended_at = NOW(), ended_reason = ?, updated_at = NOW()
                      WHERE g.device_id = ? AND g.user_id = ? AND g.accepted_at IS NULL AND g.ended_at IS NULL',
                    ['REPLACED', (int) $device['id'], $caller->id],
                );
                $this->assertRoom((int) $device['id']);

                $key = rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '=');
                $this->db->table('remote_unattended_grants')->insert([
                    'uuid'         => Ids::uuid4(),
                    'device_id'    => (int) $device['id'],
                    'user_id'      => $caller->id,
                    'key_hash'     => self::hash($key),
                    'requested_at' => Clock::now(),
                    'created_at'   => Clock::now(),
                    'updated_at'   => Clock::now(),
                ]);
                $id = (int) $this->db->insertID();
                $this->record(EventType::UNATTENDED_ACCESS_REQUESTED, $caller, $device, $caller->displayName, 'Asked for unattended access to ');
            }

            $this->db->transComplete();
        } catch (\Throwable $e) {
            $this->db->transRollback();

            throw $e;
        }

        return ['access' => self::forHolder($this->rows('g.id = ?', [$id])[0]), 'key' => (string) $key];
    }

    /**
     * What this person has asked for and been given, newest first; what has ended is listed for a while, so
     * the computer that asked can say what became of it.
     *
     * @return list<array<string, mixed>>
     */
    public function mine(RemoteIdentity $caller): array
    {
        $rows = $this->rows(
            "g.user_id = ? AND COALESCE(g.ended_reason, '') <> 'REPLACED'
                AND GREATEST(g.ended_at, g.expires_at, g.requested_at) > NOW() - INTERVAL '" . self::KEEP_SHOWING_DAYS . " days'",
            [$caller->id],
        );

        return array_map(self::forHolder(...), $rows);
    }

    /** The person who was given it giving it up, or taking back a request. */
    public function giveUp(RemoteIdentity $caller, string $uuid): void
    {
        $row = Ids::isUuid($uuid) ? ($this->rows('g.uuid = ? AND g.user_id = ?', [$uuid, $caller->id])[0] ?? null) : null;
        if ($row === null) {
            throw ApiException::notFound('That access could not be found.');
        }

        if ($this->end((int) $row['id'], 'GIVEN_UP', $caller->id)) {
            $this->record(EventType::UNATTENDED_ACCESS_ENDED, $caller, $this->devices->findById((int) $row['device_id']) ?? [], $caller->displayName, 'Gave up unattended access to ');
        }
    }

    /**
     * Whether this key opens this computer for this person now. Returns what to check again with
     * {@see stillStands()} under the computer's row lock.
     *
     * Somebody holding a real key is told that it ran out, because the answer to that is to ask again.
     * Everything else is refused in one way.
     *
     * @param array<string, mixed> $device
     */
    public function verify(RemoteIdentity $caller, RemoteIdentity $owner, array $device, string $key): int
    {
        $row = $this->byKey((int) $device['id'], $caller->id, $key);

        $usable = $row !== null
            && $row['accepted_at'] !== null
            && $row['ended_at'] === null
            && $device['unattended_access_enabled'] === true
            && $this->allowed($caller, $owner, $device);

        if ($usable && self::isTrue($row['active'])) {
            return (int) $row['id'];
        }

        $this->record(EventType::UNATTENDED_ACCESS_REFUSED, $caller, $device, $caller->displayName, 'Was refused unattended access to ');

        throw $usable
            ? ApiException::forbidden(
                'UNATTENDED_EXPIRED',
                sprintf('Your %d days of unattended access to that computer are over. Ask its owner to renew them.', self::DAYS),
            )
            : self::refused();
    }

    /** Whether what {@see verify()} found still holds, read under the computer's row lock. */
    public function stillStands(int $grantId): bool
    {
        return $this->rows('g.id = ? AND d.unattended_access_enabled AND ' . self::ACTIVE, [$grantId]) !== [];
    }

    public function used(int $grantId, int $deviceId): void
    {
        $this->db->table('remote_unattended_grants')->where('id', $grantId)->update(['last_used_at' => Clock::now(), 'updated_at' => Clock::now()]);
        $this->db->table('remote_devices')->where('id', $deviceId)->update(['unattended_last_used_at' => Clock::now(), 'updated_at' => Clock::now()]);
    }

    public static function refused(): ApiException
    {
        return ApiException::forbidden(
            'INVALID_CREDENTIAL',
            'You do not have unattended access to that computer from here, or it has been ended. Ask its owner for it again.',
        );
    }

    // ------------------------------------------------------------- the owner

    /**
     * Who is waiting for an answer, and who can connect now.
     *
     * @return list<array<string, mixed>>
     */
    public function people(RemoteIdentity $identity, string $deviceUuid): array
    {
        $device = $this->devices->findToManage($identity, $deviceUuid);

        return array_map(
            self::forOwner(...),
            $this->rows('g.device_id = ? AND d.unattended_access_enabled AND (' . self::WAITING . ' OR ' . self::ACTIVE . ')', [(int) $device['id']]),
        );
    }

    /**
     * Accept a request: {@see DAYS} days from now, whether it is the first time or a renewal.
     *
     * @return list<array<string, mixed>> everybody at that computer, as {@see people()}
     */
    public function accept(RemoteIdentity $identity, string $deviceUuid, string $uuid, bool $confirmed): array
    {
        $device = $this->devices->findToManage($identity, $deviceUuid);
        $this->devices->assertMayOpenUnattended($identity, $device, TwoStepService::PURPOSE_UNATTENDED_GRANT);
        $row = $this->atDevice($device, $uuid);

        if (! $confirmed) {
            throw ApiException::badRequest(
                'UNATTENDED_CONFIRMATION_REQUIRED',
                'They will be able to connect to this computer when nobody is at it. Confirm to continue.',
            );
        }

        $this->db->transException(true)->transStart();
        // The conditions are in the statement: switched off, withdrawn or run out meanwhile, nothing is given.
        $this->db->query(
            'UPDATE remote_unattended_grants g
                SET accepted_at = NOW(), accepted_by_user_id = ?, expires_at = NOW() + ? * INTERVAL \'1 day\',
                    requested_at = NULL, updated_at = NOW()
               FROM remote_devices d
              WHERE g.id = ? AND d.id = g.device_id AND d.unattended_access_enabled AND ' . self::WAITING,
            [$identity->id, self::DAYS, (int) $row['id']],
        );
        if ($this->db->affectedRows() === 0) {
            $this->db->transRollback();

            throw ApiException::conflict('UNATTENDED_REQUEST_GONE', 'That request is no longer waiting. It was answered, taken back or ran out.');
        }
        $this->record(EventType::UNATTENDED_ACCESS_GRANTED, $identity, $device, (string) $row['person_name'], sprintf('Gave %s %d days of unattended access to ', $row['person_name'], self::DAYS));
        $this->db->transComplete();

        return $this->people($identity, $deviceUuid);
    }

    /**
     * Say no. To a renewal, that leaves what was already accepted to run its course.
     *
     * @return list<array<string, mixed>>
     */
    public function decline(RemoteIdentity $identity, string $deviceUuid, string $uuid): array
    {
        $device = $this->devices->findToManage($identity, $deviceUuid);
        $row    = $this->atDevice($device, $uuid);

        if (self::isTrue($row['waiting'])) {
            if (self::isTrue($row['active'])) {
                $this->db->table('remote_unattended_grants')->where('id', $row['id'])->update(['requested_at' => null, 'updated_at' => Clock::now()]);
            } else {
                $this->end((int) $row['id'], 'DECLINED', $identity->id);
            }
            $this->record(EventType::UNATTENDED_ACCESS_DECLINED, $identity, $device, (string) $row['person_name'], sprintf('Declined %s unattended access to ', $row['person_name']));
        }

        return $this->people($identity, $deviceUuid);
    }

    /**
     * Take it away. Like switching unattended access off it asks for nothing but standing: closing a way in
     * must never be harder than opening it.
     *
     * @return list<array<string, mixed>>
     */
    public function remove(RemoteIdentity $identity, string $deviceUuid, string $uuid): array
    {
        $device = $this->devices->findToManage($identity, $deviceUuid);
        $row    = $this->atDevice($device, $uuid);

        if ($this->end((int) $row['id'], 'REMOVED', $identity->id)) {
            $this->record(EventType::UNATTENDED_ACCESS_ENDED, $identity, $device, (string) $row['person_name'], sprintf('Ended %s’s unattended access to ', $row['person_name']));
        }

        return $this->people($identity, $deviceUuid);
    }

    /**
     * How many wait and how many can connect, for each of these computers.
     *
     * @param list<int> $deviceIds
     *
     * @return array<int, array{unattendedWaiting: int, unattendedPeople: int}>
     */
    public function counts(array $deviceIds): array
    {
        $counts = array_fill_keys($deviceIds, ['unattendedWaiting' => 0, 'unattendedPeople' => 0]);
        if ($deviceIds === []) {
            return $counts;
        }

        $rows = $this->db->query(
            'SELECT g.device_id, COUNT(*) FILTER (WHERE ' . self::WAITING . ') AS waiting, COUNT(*) FILTER (WHERE ' . self::ACTIVE . ') AS active
               FROM remote_unattended_grants g JOIN remote_devices d ON d.id = g.device_id
              WHERE g.ended_at IS NULL AND d.unattended_access_enabled AND g.device_id IN (' . implode(',', array_map('intval', $deviceIds)) . ')
              GROUP BY g.device_id',
        )->getResultArray();

        foreach ($rows as $row) {
            $counts[(int) $row['device_id']] = ['unattendedWaiting' => (int) $row['waiting'], 'unattendedPeople' => (int) $row['active']];
        }

        return $counts;
    }

    /** End everything at a computer. Run as unattended access is switched on, so nothing from before comes back. */
    public static function endAll(BaseConnection $db, int $deviceId): void
    {
        $db->table('remote_unattended_grants')
            ->where('device_id', $deviceId)
            ->where('ended_at IS NULL')
            ->update(['ended_at' => Clock::now(), 'ended_reason' => 'SWITCHED_OFF', 'updated_at' => Clock::now()]);
    }

    // --------------------------------------------------------------- helpers

    /**
     * Whether this person may be given it here at all, as things stand now: the owner's policy still allows
     * unattended access, and an organisation's computer is opened only to somebody the organisation lets
     * connect unattended.
     *
     * @param array<string, mixed> $device
     */
    private function allowed(RemoteIdentity $caller, RemoteIdentity $owner, array $device): bool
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

    /**
     * Whether this person may have the mouse and keyboard as well. Nobody is there to hand control over, so
     * it comes with the connection; on an organisation's computer that needs the organisation to let this
     * person control computers, as asking for control in any other session does. Where it does not, they
     * only see the screen.
     *
     * @param array<string, mixed> $device
     */
    public function mayControl(RemoteIdentity $caller, array $device): bool
    {
        if ($device['company_id'] === null) {
            return true;
        }

        $theirs = $this->policies->resolve($caller, 'COMPANY', (int) $device['company_id']);

        return $theirs->allowRemoteControl && $theirs->can(PermissionCatalog::CONTROL_REQUEST);
    }

    private function assertRoom(int $deviceId): void
    {
        if ($this->counts([$deviceId])[$deviceId]['unattendedWaiting'] >= self::MAX_WAITING) {
            throw self::notTaken();
        }
    }

    /** @return array<string, mixed>|null */
    private function byKey(int $deviceId, int $userId, string $key): ?array
    {
        return $this->rows('g.key_hash = ? AND g.device_id = ? AND g.user_id = ?', [self::hash($key), $deviceId, $userId])[0] ?? null;
    }

    /**
     * @param array<string, mixed> $device
     *
     * @return array<string, mixed>
     */
    private function atDevice(array $device, string $uuid): array
    {
        $row = Ids::isUuid($uuid) ? ($this->rows('g.uuid = ? AND g.device_id = ?', [$uuid, (int) $device['id']])[0] ?? null) : null;

        return $row ?? throw ApiException::notFound('That access could not be found.');
    }

    /**
     * @param list<mixed> $values
     *
     * @return list<array<string, mixed>>
     */
    private function rows(string $where, array $values): array
    {
        return $this->db->query(
            'SELECT g.*, d.remote_id, d.unattended_access_enabled AS open, i.display_name AS person_name, i.email AS person_email,
                    COALESCE(' . self::WAITING . ', FALSE) AS waiting, COALESCE(' . self::ACTIVE . ', FALSE) AS active
               FROM remote_unattended_grants g
               JOIN remote_devices d ON d.id = g.device_id
               JOIN remote_identities i ON i.id = g.user_id
              WHERE ' . $where . ' ORDER BY g.id DESC LIMIT 200',
            $values,
        )->getResultArray();
    }

    /** Whether this call is the one that ended it. */
    private function end(int $id, string $reason, int $byUserId): bool
    {
        $this->db->table('remote_unattended_grants')->where('id', $id)->where('ended_at IS NULL')
            ->update(['ended_at' => Clock::now(), 'ended_reason' => $reason, 'ended_by_user_id' => $byUserId, 'updated_at' => Clock::now()]);

        return $this->db->affectedRows() > 0;
    }

    /** @param array<string, mixed> $device */
    private function record(string $event, RemoteIdentity $by, array $device, string $person, string $did): void
    {
        if ($device === []) {
            return;
        }

        $this->audit->recordMaterial(
            $event,
            $by->id,
            'USER',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            ['deviceUuid' => (string) $device['uuid'], 'deviceName' => $device['device_name'], 'person' => $person],
            ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => (string) $device['device_name']],
            $did . $device['device_name'],
            'security',
        );
    }

    /**
     * @param array<string, mixed> $row
     *
     * @return array<string, mixed>
     */
    private static function forHolder(array $row): array
    {
        $waiting = self::isTrue($row['waiting']);
        $open    = self::isTrue($row['open']);

        return [
            'uuid'        => (string) $row['uuid'],
            'remoteId'    => RemoteIds::format($row['remote_id'] ?? null),
            'state'       => match (true) {
                $row['ended_reason'] === 'DECLINED'         => 'DECLINED',
                $row['ended_at'] !== null, ! $open          => 'ENDED',
                self::isTrue($row['active'])                => 'ACTIVE',
                $waiting                                    => 'WAITING',
                // Nobody answered in time, or it was accepted once and has run its course.
                default                                     => 'EXPIRED',
            },
            // Waiting for an answer: to the first request, or to a renewal of access that still works.
            'waiting'     => $waiting && $open,
            'everAccepted' => $row['accepted_at'] !== null,
            'requestedAt' => Clock::iso($row['requested_at']),
            'expiresAt'   => Clock::iso($row['expires_at']),
            'lastUsedAt'  => Clock::iso($row['last_used_at']),
        ];
    }

    /**
     * @param array<string, mixed> $row
     *
     * @return array<string, mixed>
     */
    private static function forOwner(array $row): array
    {
        return [
            'uuid'        => (string) $row['uuid'],
            // As their AICOUNTLY account has it, so the owner can tell who is really asking.
            'name'        => (string) $row['person_name'],
            'email'       => $row['person_email'] ?? null,
            'active'      => self::isTrue($row['active']),
            'waiting'     => self::isTrue($row['waiting']),
            'requestedAt' => Clock::iso($row['requested_at']),
            'acceptedAt'  => Clock::iso($row['accepted_at']),
            'expiresAt'   => Clock::iso($row['expires_at']),
            'lastUsedAt'  => Clock::iso($row['last_used_at']),
        ];
    }

    /** 256 random bits need no slow hash: there is nothing to guess. */
    private static function hash(string $key): string
    {
        return hash('sha256', $key);
    }

    private static function isTrue(mixed $value): bool
    {
        return $value === true || $value === 't';
    }

    private static function notTaken(): ApiException
    {
        return ApiException::conflict(
            'UNATTENDED_NOT_AVAILABLE',
            'That computer is not taking requests for unattended access. Check the Remote ID, and ask its owner to turn unattended access on there.',
        );
    }
}
