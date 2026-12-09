<?php

declare(strict_types=1);

namespace App\Domain\Access;

use App\Domain\Support\Clock;
use CodeIgniter\Database\BaseConnection;
use Config\Remote as RemoteConfig;

/**
 * A computer's temporary password: the UltraViewer-style "tell me your ID and
 * password" route in.
 *
 *   * **Strength.** Twelve characters from a 31-symbol alphabet with nothing that
 *     reads two ways (no I, L, O, 0 or 1): about 59 bits from `random_int`, shown
 *     as `K7QX-M2RD-9PZT`.
 *   * **Lifetime.** Fifteen minutes by default, and **single use**: redemption is
 *     one guarded UPDATE, so two simultaneous attempts produce one session.
 *   * **Storage.** Only a keyed hash (HMAC-SHA256 with a key derived from the
 *     signalling secret, bound to the computer), never the password. The password
 *     itself exists in exactly one response, to the computer's own credential.
 *   * **Guessing.** Five wrong attempts against a computer's live password revoke
 *     it; the person at the computer sees a new one is needed. Route rate limits
 *     sit in front of that, and every refusal reads the same to the caller.
 *   * **One live at a time.** Rotating revokes the old one in the same
 *     transaction; a partial unique index makes a second live row impossible.
 */
final class TemporaryPasswords
{
    public const ALPHABET       = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    public const LENGTH         = 12;
    public const MAX_FAILURES   = 5;
    public const DEFAULT_TTL    = 900;

    public function __construct(
        private readonly BaseConnection $db,
        private readonly RemoteConfig $config,
    ) {
    }

    public static function generate(): string
    {
        $alphabet = self::ALPHABET;
        $max      = strlen($alphabet) - 1;
        $out      = '';
        for ($i = 0; $i < self::LENGTH; $i++) {
            $out .= $alphabet[random_int(0, $max)];
        }

        return $out;
    }

    public static function format(string $password): string
    {
        return implode('-', str_split($password, 4));
    }

    /** Upper-cases and drops spaces and dashes; '' for anything outside the alphabet or the wrong length. */
    public static function normalise(string $input): string
    {
        $value = strtoupper(preg_replace('/[\s\-]+/', '', $input) ?? '');

        if (strlen($value) !== self::LENGTH || strspn($value, self::ALPHABET) !== self::LENGTH) {
            return '';
        }

        return $value;
    }

    public function hash(string $deviceUuid, string $normalised): string
    {
        $secret = $this->config->signallingSecret;
        $key    = $secret !== ''
            ? hash_hkdf('sha256', $secret, 32, 'aicountly-remote/temporary-password/v1')
            : 'aicountly-remote/temporary-password/unkeyed';

        return hash_hmac('sha256', $deviceUuid . "\n" . $normalised, $key);
    }

    /**
     * Replace this computer's temporary password.
     *
     * @param  array<string, mixed> $device
     * @return array{password: string, expiresAt: string}
     */
    public function rotate(array $device, int $ttlSeconds = self::DEFAULT_TTL): array
    {
        $password  = self::generate();
        $expiresAt = gmdate('Y-m-d H:i:sP', time() + max(60, $ttlSeconds));

        $this->db->transException(true)->transStart();
        $this->revokeLive((int) $device['id'], 'ROTATED');
        $this->db->table('remote_device_access_credentials')->insert([
            'device_id'   => (int) $device['id'],
            'kind'        => 'TEMPORARY',
            'secret_hash' => $this->hash((string) $device['uuid'], $password),
            'expires_at'  => $expiresAt,
        ]);
        $this->db->transComplete();

        return ['password' => $password, 'expiresAt' => $expiresAt];
    }

    public function revokeLive(int $deviceId, string $reason): void
    {
        $this->db->table('remote_device_access_credentials')
            ->where('device_id', $deviceId)
            ->where('used_at', null)
            ->where('revoked_at', null)
            ->update(['revoked_at' => Clock::now(), 'revoked_reason' => substr($reason, 0, 32)]);
    }

    /**
     * The live password's expiry, or null when the computer has none that works.
     *
     * @return array{expiresAt: string}|null
     */
    public function liveFor(int $deviceId): ?array
    {
        $row = $this->db->table('remote_device_access_credentials')
            ->select('expires_at')
            ->where('device_id', $deviceId)
            ->where('used_at', null)
            ->where('revoked_at', null)
            ->where('expires_at >', Clock::now())
            ->get()->getRowArray();

        return $row === null ? null : ['expiresAt' => (string) $row['expires_at']];
    }

    /**
     * Spend the password, once. The credential's id only for the single caller
     * that consumed a live, unexpired password matching this computer, else null;
     * a wrong guess counts against the live one and revokes it at {@see MAX_FAILURES}.
     *
     * @param array<string, mixed> $device
     */
    public function redeem(array $device, string $input): ?int
    {
        $normalised = self::normalise($input);
        $deviceId   = (int) $device['id'];

        if ($normalised !== '') {
            $hash = $this->hash((string) $device['uuid'], $normalised);
            $row  = $this->db->query(
                'UPDATE remote_device_access_credentials SET used_at = NOW()
                  WHERE device_id = ? AND secret_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()
                  RETURNING id',
                [$deviceId, $hash],
            )->getRowArray();

            if ($row !== null) {
                return (int) $row['id'];
            }
        }

        $this->db->query(
            "UPDATE remote_device_access_credentials
                SET failed_attempts = failed_attempts + 1,
                    revoked_at = CASE WHEN failed_attempts + 1 >= ? THEN NOW() ELSE revoked_at END,
                    revoked_reason = CASE WHEN failed_attempts + 1 >= ? THEN 'TOO_MANY_ATTEMPTS' ELSE revoked_reason END
              WHERE device_id = ? AND used_at IS NULL AND revoked_at IS NULL",
            [self::MAX_FAILURES, self::MAX_FAILURES, $deviceId],
        );

        return null;
    }

    /** Link the spent password to the session it opened, for the audit trail. */
    public function attachSession(int $credentialId, int $sessionId): void
    {
        $this->db->table('remote_device_access_credentials')
            ->where('id', $credentialId)
            ->update(['used_session_id' => $sessionId]);
    }
}
