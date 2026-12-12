<?php

declare(strict_types=1);

namespace App\Domain\Access;

use App\Domain\Auth\RemoteIdentity;
use App\Domain\Device\DeviceService;
use App\Domain\Support\ApiException;
use App\Domain\Support\Clock;
use App\Domain\Support\Ids;
use CodeIgniter\Database\BaseConnection;

/**
 * A person's saved Remote IDs — "Favourites" and "Saved contacts" in the app.
 *
 * A favourite is a label on an address. It never names a device row, never
 * grants anything, and never stores a password of any kind. Connecting from a
 * favourite goes through exactly the same request as typing the ID.
 *
 * Presence and the computer's name are shown **only** for computers the person
 * could already see in "My devices" (their own, or their organisation's where
 * they may manage devices). For anybody else's ID the list says nothing about
 * the computer behind it: an address book must not become a way to watch
 * whether a stranger's PC is on.
 */
final class FavouriteService
{
    public const MAX_PER_PERSON = 200;

    public function __construct(
        private readonly BaseConnection $db,
        private readonly DeviceService $devices,
    ) {
    }

    /** @return list<array<string, mixed>> */
    public function listFor(RemoteIdentity $identity): array
    {
        $rows = $this->db->table('remote_favourites')
            ->where('user_id', $identity->id)
            ->orderBy('pinned', 'DESC')
            ->orderBy('label', 'ASC')
            ->limit(self::MAX_PER_PERSON)
            ->get()->getResultArray();

        $own = $this->ownDevicesByRemoteId($identity, array_column($rows, 'remote_id'));

        return array_map(fn (array $row) => $this->present($row, $own[(string) $row['remote_id']] ?? null), $rows);
    }

    /**
     * @param  array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function save(RemoteIdentity $identity, array $input): array
    {
        $remoteId = RemoteIds::normalise((string) ($input['remoteId'] ?? ''));
        if ($remoteId === '') {
            throw ApiException::badRequest('INVALID_REMOTE_ID', 'A Remote ID is nine digits, like 482 719 603.');
        }

        $label = $this->cleanLabel((string) ($input['label'] ?? ''));
        if ($label === '') {
            $label = 'Computer ' . RemoteIds::format($remoteId);
        }

        $existing = $this->db->table('remote_favourites')
            ->where('user_id', $identity->id)->where('remote_id', $remoteId)
            ->get()->getRowArray();

        if ($existing !== null) {
            return $this->update(
                $identity,
                (string) $existing['uuid'],
                ['label' => $label, 'pinned' => true] + array_intersect_key($input, ['unattended' => 1]),
            );
        }

        $count = $this->db->table('remote_favourites')->where('user_id', $identity->id)->countAllResults();
        if ($count >= self::MAX_PER_PERSON) {
            throw ApiException::conflict('FAVOURITE_LIMIT_REACHED', 'You have saved as many computers as you can. Remove one you no longer use.');
        }

        $uuid = Ids::uuid4();
        $this->db->table('remote_favourites')->insert([
            'uuid'      => $uuid,
            'user_id'   => $identity->id,
            'remote_id' => $remoteId,
            'label'     => $label,
            'pinned'    => ($input['pinned'] ?? true) !== false,
            // "Nobody is there: ask me for its password." A note for this person, and never a password.
            'unattended' => ($input['unattended'] ?? false) === true,
        ]);

        return $this->find($identity, $uuid);
    }

    /**
     * @param  array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function update(RemoteIdentity $identity, string $uuid, array $input): array
    {
        $row    = $this->rowFor($identity, $uuid);
        $update = [];

        if (array_key_exists('label', $input)) {
            $label = $this->cleanLabel((string) $input['label']);
            if ($label === '') {
                throw ApiException::badRequest('FAVOURITE_LABEL_REQUIRED', 'Give the computer a name.');
            }
            $update['label'] = $label;
        }

        if (array_key_exists('pinned', $input)) {
            if (! is_bool($input['pinned'])) {
                throw ApiException::badRequest('INVALID_PINNED', 'pinned must be true or false.');
            }
            $update['pinned'] = $input['pinned'];
        }

        if (array_key_exists('unattended', $input)) {
            if (! is_bool($input['unattended'])) {
                throw ApiException::badRequest('INVALID_UNATTENDED', 'unattended must be true or false.');
            }
            $update['unattended'] = $input['unattended'];
        }

        if ($update !== []) {
            $update['updated_at'] = Clock::now();
            $this->db->table('remote_favourites')->where('id', $row['id'])->update($update);
        }

        return $this->find($identity, $uuid);
    }

    /** Removing a favourite removes the label. It unlinks nothing and revokes nothing. */
    public function remove(RemoteIdentity $identity, string $uuid): void
    {
        $row = $this->rowFor($identity, $uuid);
        $this->db->table('remote_favourites')->where('id', $row['id'])->delete();
    }

    /** @return array<string, mixed> */
    private function find(RemoteIdentity $identity, string $uuid): array
    {
        $row = $this->rowFor($identity, $uuid);
        $own = $this->ownDevicesByRemoteId($identity, [(string) $row['remote_id']]);

        return $this->present($row, $own[(string) $row['remote_id']] ?? null);
    }

    /** @return array<string, mixed> */
    private function rowFor(RemoteIdentity $identity, string $uuid): array
    {
        $row = Ids::isUuid($uuid)
            ? $this->db->table('remote_favourites')->where('uuid', $uuid)->where('user_id', $identity->id)->get()->getRowArray()
            : null;

        if ($row === null) {
            throw ApiException::notFound('That saved computer could not be found.');
        }

        return $row;
    }

    /**
     * The person's own linked computers among these IDs: personal ones they own, and company ones they
     * enrolled or own. Nothing else is looked up.
     *
     * @param  list<string> $remoteIds
     * @return array<string, array<string, mixed>>
     */
    private function ownDevicesByRemoteId(RemoteIdentity $identity, array $remoteIds): array
    {
        if ($remoteIds === []) {
            return [];
        }

        $rows = $this->db->table('remote_devices')
            ->whereIn('remote_id', $remoteIds)
            ->where('user_id', $identity->id)
            ->where('status !=', DeviceService::STATUS_REVOKED)
            ->get()->getResultArray();

        $out = [];
        foreach ($rows as $row) {
            $row                              = $this->devices->castRow($row);
            $out[(string) $row['remote_id']] = $row;
        }

        return $out;
    }

    /**
     * @param  array<string, mixed>      $row
     * @param  array<string, mixed>|null $device
     * @return array<string, mixed>
     */
    private function present(array $row, ?array $device): array
    {
        return [
            'uuid'      => (string) $row['uuid'],
            'remoteId'  => RemoteIds::format((string) $row['remote_id']),
            'label'     => (string) $row['label'],
            'pinned'    => $row['pinned'] === true || $row['pinned'] === 't',
            'unattended' => ($row['unattended'] ?? false) === true || ($row['unattended'] ?? null) === 't',
            // Only for the person's own computers; otherwise "unknown" and nothing else.
            'ownComputer' => $device !== null,
            'presence'    => $device === null ? 'UNKNOWN' : ($this->devices->isOnline($device) ? 'ONLINE' : 'OFFLINE'),
            'deviceName'  => $device['device_name'] ?? null,
            'operatingSystem' => $device['operating_system'] ?? null,
            'unattendedAccessEnabled' => $device !== null && $device['unattended_access_enabled'] === true,
            'deviceUuid'  => $device['uuid'] ?? null,
            'createdAt'   => Clock::iso($row['created_at'] ?? null),
            'updatedAt'   => Clock::iso($row['updated_at'] ?? null),
        ];
    }

    private function cleanLabel(string $value): string
    {
        $clean = trim(preg_replace('/[\x00-\x1F\x7F]+/u', ' ', $value) ?? '');

        return mb_substr($clean, 0, 80);
    }
}
