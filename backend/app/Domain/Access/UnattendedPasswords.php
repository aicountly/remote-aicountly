<?php

declare(strict_types=1);

namespace App\Domain\Access;

use App\Domain\Support\ApiException;
use App\Domain\Support\Clock;
use CodeIgniter\Database\BaseConnection;

/**
 * The password that opens a computer with nobody at it (docs/remote-2.0/CONTRACTS.md).
 *
 * Unlike a temporary password ({@see TemporaryPasswords}) a person chooses it,
 * it works more than once and it does not expire, so it is treated as the
 * stronger secret it is: kept only as a slow hash bound to the computer, never
 * shown again, and locked for a while after a few wrong tries.
 *
 * It lives on the computer's own row and works only while unattended access is
 * on. Every statement that switches unattended access off also writes
 * {@see CLEARED}, so there is no moment at which a computer is closed and its
 * password still stands.
 */
final class UnattendedPasswords
{
    public const MIN_LENGTH   = 10;
    public const MAX_LENGTH   = 128;
    public const MAX_FAILURES = 5;
    /** How long the computer refuses every unattended password, right or wrong, after {@see MAX_FAILURES}. */
    public const LOCK_MINUTES = 15;

    /** What "no password" looks like on `remote_devices`. */
    public const CLEARED = [
        'unattended_password_hash'            => null,
        'unattended_password_set_at'          => null,
        'unattended_password_failed_attempts' => 0,
        'unattended_password_locked_until'    => null,
    ];

    private const BCRYPT = ['cost' => 12];

    public function __construct(private readonly BaseConnection $db)
    {
    }

    /**
     * Refuse a password too easily guessed to leave a computer open behind.
     *
     * @param array<string, mixed> $device
     */
    public static function assertAcceptable(array $device, string $password): void
    {
        $length = mb_strlen($password);
        if ($length < self::MIN_LENGTH || $length > self::MAX_LENGTH || preg_match('/[\x00-\x1F\x7F]/', $password) === 1) {
            throw ApiException::badRequest(
                'UNATTENDED_PASSWORD_LENGTH',
                sprintf('Choose a password of %d to %d characters.', self::MIN_LENGTH, self::MAX_LENGTH),
            );
        }

        $plain    = mb_strtolower($password);
        $digits   = preg_replace('/\D/', '', $password) ?? '';
        $remoteId = (string) ($device['remote_id'] ?? '');
        $name     = mb_strtolower(trim((string) ($device['device_name'] ?? '')));

        if (count(array_unique(mb_str_split($plain))) < 5
            || ($remoteId !== '' && str_contains($digits, $remoteId))
            || $plain === $name
        ) {
            throw ApiException::badRequest(
                'UNATTENDED_PASSWORD_WEAK',
                'That password is too easy to guess. Do not use the Remote ID, the computer’s name or the same few characters repeated.',
            );
        }
    }

    /** @param array<string, mixed> $device */
    public static function hash(array $device, string $password): string
    {
        return password_hash(self::material($device, $password), PASSWORD_BCRYPT, self::BCRYPT);
    }

    /**
     * Whether this password opens this computer. Returns the hash it matched, to be checked again with
     * {@see stillStands()} under the computer's row lock, or null.
     *
     * A try is counted before the password is looked at, in one statement, so that many sent at once cannot
     * get more than {@see MAX_FAILURES} looked at; the right password then clears the count. The work done is
     * the same whether or not there is a password to compare with, so the time taken says nothing either.
     *
     * @param array<string, mixed> $device
     */
    public function verify(array $device, string $password): ?string
    {
        $row = $this->db->query(
            'UPDATE remote_devices
                SET unattended_password_failed_attempts =
                        CASE WHEN unattended_password_locked_until IS NOT NULL THEN 1
                             ELSE unattended_password_failed_attempts + 1 END,
                    unattended_password_locked_until =
                        CASE WHEN unattended_password_locked_until IS NULL AND unattended_password_failed_attempts + 1 >= ?
                             THEN NOW() + ? * INTERVAL \'1 minute\' ELSE NULL END
              WHERE id = ? AND unattended_access_enabled AND unattended_password_hash IS NOT NULL
                AND (unattended_password_locked_until IS NULL OR unattended_password_locked_until <= NOW())
              RETURNING unattended_password_hash',
            [self::MAX_FAILURES, self::LOCK_MINUTES, (int) $device['id']],
        )->getRowArray();

        $hash    = $row !== null ? (string) $row['unattended_password_hash'] : self::decoy();
        $matches = password_verify(self::material($device, $password), $hash);

        if ($row === null || ! $matches) {
            return null;
        }

        $this->db->table('remote_devices')
            ->where('id', (int) $device['id'])
            ->where('unattended_password_hash', $hash)
            ->update(['unattended_password_failed_attempts' => 0, 'unattended_password_locked_until' => null]);

        return $hash;
    }

    /** Whether the password just matched is still the computer's, read under its row lock. */
    public function stillStands(int $deviceId, string $hash): bool
    {
        return $this->db->table('remote_devices')
            ->where('id', $deviceId)
            ->where('unattended_access_enabled', true)
            ->where('unattended_password_hash', $hash)
            ->countAllResults() === 1;
    }

    public function used(int $deviceId): void
    {
        $this->db->table('remote_devices')->where('id', $deviceId)
            ->update(['unattended_last_used_at' => Clock::now(), 'updated_at' => Clock::now()]);
    }

    /**
     * What is hashed: the password bound to its computer, at a fixed length (bcrypt reads only 72 bytes).
     *
     * @param array<string, mixed> $device
     */
    private static function material(array $device, string $password): string
    {
        return base64_encode(hash('sha256', (string) $device['uuid'] . "\n" . $password, true));
    }

    /** A hash of nothing anybody knows, at the same cost as the real ones. */
    private static function decoy(): string
    {
        static $decoy = null;

        return $decoy ??= password_hash(bin2hex(random_bytes(16)), PASSWORD_BCRYPT, self::BCRYPT);
    }
}
