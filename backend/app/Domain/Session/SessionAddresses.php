<?php

declare(strict_types=1);

namespace App\Domain\Session;

use CodeIgniter\Database\BaseConnection;

/**
 * The network addresses involved in one session, and whose each one is
 * (`GET /sessions/{uuid}/addresses`).
 *
 * Read only by somebody who was part of the session — its owner, the person
 * who started it, anybody admitted to it — or who owns the computer it was
 * with. That is narrower than the session itself: organisation-wide history
 * (`remote.session.history.company`) does not open this, because addresses
 * otherwise live behind `remote.audit.view`.
 *
 * Only what was stored is shown, and where each came from is said:
 *
 *   JOIN      `remote_participants.ip`, written when the person asked to join
 *             or the computer's app joined;
 *   ACTIVITY  for a person whose row has none, the address on the first entry
 *             of the session's security record made by that same person about
 *             their own seat (how a request by Remote ID was recorded before
 *             the request kept the address itself).
 *
 * Nothing else is inferred. A computer’s address was not kept per session
 * before this was added, and its current `last_ip` is not that session’s
 * address, so an older session shows the computer as "not recorded".
 */
final class SessionAddresses
{
    public function __construct(private readonly BaseConnection $db)
    {
    }

    /**
     * Whether this person took part in the session or owns the computer it was with.
     *
     * @param array<string, mixed> $session
     */
    public function mayRead(array $session, int $userId): bool
    {
        if ((int) $session['owner_user_id'] === $userId || (int) $session['initiator_user_id'] === $userId) {
            return true;
        }

        // The same statuses the session history lists a person's sessions by.
        $took = $this->db->table('remote_participants')
            ->where('session_id', (int) $session['id'])
            ->where('user_id', $userId)
            ->whereIn('status', ['APPROVED', 'JOINED', 'LEFT'])
            ->countAllResults();
        if ($took > 0) {
            return true;
        }

        if (($session['device_id'] ?? null) === null) {
            return false;
        }

        return $this->db->table('remote_devices')
            ->where('id', (int) $session['device_id'])
            ->where('user_id', $userId)
            ->countAllResults() > 0;
    }

    /**
     * Everybody in the session and the computer, each with the address recorded for it, in the order they
     * arrived.
     *
     * @param  array<string, mixed> $session
     * @return array{addresses: list<array<string, mixed>>, notRecorded: int, note: ?string}
     */
    public function for(array $session, int $viewerUserId): array
    {
        $rows = $this->db->table('remote_participants p')
            ->select('p.id, p.uuid, p.user_id, p.device_id, p.display_name, p.participant_role, p.status')
            ->select('p.joined_at, p.approved_by_user_id, host(p.ip) AS ip_text, i.display_name AS person_name', false)
            ->join('remote_identities i', 'i.id = p.user_id', 'left')
            ->where('p.session_id', (int) $session['id'])
            ->orderBy('p.id', 'ASC')
            ->get()
            ->getResultArray();

        $addresses   = [];
        $notRecorded = 0;

        foreach ($rows as $row) {
            $isDevice = $row['device_id'] !== null;
            $ip       = $row['ip_text'] !== null && $row['ip_text'] !== '' ? (string) $row['ip_text'] : null;
            $source   = $ip !== null ? 'JOIN' : null;

            if ($ip === null && ! $isDevice) {
                $ip     = $this->fromActivity((string) $session['uuid'], $row);
                $source = $ip !== null ? 'ACTIVITY' : null;
            }

            $tookPart = $row['joined_at'] !== null
                || $row['approved_by_user_id'] !== null
                || in_array((string) $row['status'], ['APPROVED', 'JOINED'], true);

            // The seat a session made in its owner's name and nobody ever sat in (a request by Remote ID, a
            // session started from the desktop app) is not somebody who was in the session.
            if (! $isDevice && ! $tookPart && $ip === null
                && $row['user_id'] !== null && (int) $row['user_id'] === (int) $session['owner_user_id']
                && ($session['device_id'] ?? null) !== null) {
                continue;
            }

            $kind = match (true) {
                $isDevice && (string) $row['participant_role'] === ParticipantService::ROLE_COMPANION => 'CONTROL_APP',
                $isDevice                                                                              => 'COMPUTER',
                (string) $row['participant_role'] === ParticipantService::ROLE_CUSTOMER_CARE              => 'CUSTOMER_CARE',
                $row['user_id'] === null                                                               => 'GUEST',
                default                                                                                => 'PERSON',
            };

            if ($ip === null) {
                $notRecorded++;
            }

            $addresses[] = [
                'kind'      => $kind,
                'name'      => self::name((string) $row['display_name'], $row['user_id'] === null),
                // Whose it is: for a computer, the person it is registered to.
                'ownerName' => $isDevice ? self::nameOrNull((string) ($row['person_name'] ?? '')) : null,
                'isYou'     => ! $isDevice && $row['user_id'] !== null && (int) $row['user_id'] === $viewerUserId,
                'isYours'   => $isDevice && $row['user_id'] !== null && (int) $row['user_id'] === $viewerUserId,
                'tookPart'  => $tookPart,
                'ip'        => $ip,
                'source'    => $source,
            ];
        }

        return [
            'addresses'   => $addresses,
            'notRecorded' => $notRecorded,
            'note'        => $notRecorded === 0
                ? null
                : 'An address is kept when somebody asks to join and when the computer’s app joins. It was not kept '
                    . 'for a computer in older sessions, or for anybody who never connected, so those show as not recorded.',
        ];
    }

    /**
     * The caller's address for a row being written now, when it is a real one.
     */
    public static function requestIp(): ?string
    {
        try {
            $ip = \Config\Services::request()->getIPAddress();
        } catch (\Throwable) {
            return null;
        }

        return is_string($ip) && filter_var($ip, FILTER_VALIDATE_IP) !== false ? $ip : null;
    }

    /**
     * @param array<string, mixed> $participant
     */
    private function fromActivity(string $sessionUuid, array $participant): ?string
    {
        $builder = $this->db->table('remote_audit_logs')
            ->select('host(ip) AS ip_text', false)
            ->where('session_uuid', $sessionUuid)
            ->where('participant_uuid', (string) $participant['uuid'])
            ->whereIn('actor_type', ['USER', 'GUEST'])
            ->where('ip IS NOT NULL', null, false);

        if ($participant['user_id'] === null) {
            $builder->where('actor_user_id', null);
        } else {
            $builder->where('actor_user_id', (int) $participant['user_id']);
        }

        $row = $builder->orderBy('id', 'ASC')->limit(1)->get()->getRowArray();

        return $row !== null && $row['ip_text'] !== null && $row['ip_text'] !== '' ? (string) $row['ip_text'] : null;
    }

    /** A name, never an address: somebody who joined under an email is "Guest" or "AICOUNTLY user". */
    private static function name(string $name, bool $guest): string
    {
        return self::nameOrNull($name) ?? ($guest ? 'Guest' : 'AICOUNTLY user');
    }

    private static function nameOrNull(string $name): ?string
    {
        $name = trim($name);

        return $name === '' || filter_var($name, FILTER_VALIDATE_EMAIL) !== false ? null : $name;
    }
}
