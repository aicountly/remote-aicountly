<?php

declare(strict_types=1);

namespace App\Domain\Access;

use CodeIgniter\Database\BaseConnection;

/**
 * The permanent Remote ID of a registered computer: `482 719 603`.
 *
 * An **address**, not a secret. Knowing it lets somebody *ask* — it never lets
 * them in; every route behind it still needs the computer's answer, a temporary
 * password the computer issued, or unattended access the computer's owner
 * switched on at the machine.
 *
 * Nine digits, the first never zero (9 × 10^8 values), drawn from `random_int`
 * so one ID says nothing about the next. Never recycled: the unique index covers
 * revoked rows too, and a revoked computer keeps its ID for ever.
 */
final class RemoteIds
{
    private const ATTEMPTS = 12;

    public static function isValid(string $id): bool
    {
        return preg_match('/^[1-9][0-9]{8}$/', $id) === 1;
    }

    /** Accepts `482 719 603`, `482-719-603`, `482719603`; returns '' for anything that is not nine digits. */
    public static function normalise(string $input): string
    {
        $digits = preg_replace('/[\s\-\.]+/', '', trim($input)) ?? '';

        return self::isValid($digits) ? $digits : '';
    }

    public static function format(?string $id): ?string
    {
        if ($id === null || $id === '') {
            return null;
        }

        return trim(chunk_split($id, 3, ' '));
    }

    public static function generate(): string
    {
        return (string) random_int(100000000, 999999999);
    }

    /** An ID no computer has ever had. Collisions are rare; the loop makes them invisible. */
    public static function allocate(BaseConnection $db): string
    {
        for ($i = 0; $i < self::ATTEMPTS; $i++) {
            $candidate = self::generate();
            $taken     = $db->table('remote_devices')->where('remote_id', $candidate)->countAllResults() > 0;

            if (! $taken) {
                return $candidate;
            }
        }

        throw new \RuntimeException('Could not allocate a Remote ID.');
    }
}
