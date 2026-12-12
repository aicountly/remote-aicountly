<?php

declare(strict_types=1);

namespace App\Domain\Auth;

use CodeIgniter\Database\BaseConnection;

/**
 * The few things an account menu shows about a person: name, e-mail, Cust ID, a masked mobile
 * and a photo.
 *
 * The web menu gets the last two from the portal with the person's own session. The desktop
 * app has no such session, only its device credential, so the mobile (masked) and the photo
 * are snapshotted here whenever the person's name and e-mail are (see
 * {@see IdentityResolver::enrichFromProfile()}), and read back for the computer they own.
 *
 * Nothing here can fail a sign-in: {@see remember()} is called inside a catch-all.
 */
class AccountCard
{
    /** A photo larger than this is not kept; the menu falls back to initials. */
    public const MAX_PHOTO_BYTES = 524288;

    private const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

    public function __construct(
        private readonly PortalClient $portal,
        private readonly BaseConnection $db,
    ) {
    }

    /**
     * Refresh the snapshot with the person's own portal session.
     *
     * A mobile the portal did not send leaves the stored one alone. A photo is replaced when
     * the portal sends one, removed when the portal says there is none, and left alone when
     * the portal could not say.
     */
    public function remember(int $identityId, string $sesKey, ?string $mobile): void
    {
        $masked = self::maskMobile($mobile);
        if ($masked !== null) {
            $this->db->query('UPDATE remote_identities SET mobile_masked = ? WHERE id = ?', [$masked, $identityId]);
        }

        $answer = $this->portal->forward('GET', 'user/logo', [
            'Authorization: Bearer ' . $sesKey,
            'Accept: image/*',
        ], '');

        $status = (int) $answer['status'];
        if ($status === 404 || $status === 204) {
            $this->db->query('DELETE FROM remote_identity_photos WHERE identity_id = ?', [$identityId]);

            return;
        }

        $type = strtolower(trim(explode(';', (string) $answer['contentType'])[0]));
        $body = (string) $answer['body'];
        if ($status !== 200 || ! in_array($type, self::PHOTO_TYPES, true) || $body === '' || strlen($body) > self::MAX_PHOTO_BYTES) {
            return;
        }

        // Hex through decode(): a bound string would be read as text, not bytes.
        $this->db->query(<<<'SQL'
            INSERT INTO remote_identity_photos (identity_id, content_type, body, fetched_at)
            VALUES (?, ?, decode(?, 'hex'), NOW())
            ON CONFLICT (identity_id) DO UPDATE
                SET content_type = EXCLUDED.content_type, body = EXCLUDED.body, fetched_at = NOW()
            SQL, [$identityId, $type, bin2hex($body)]);
    }

    /**
     * The card for one person, or null when there is no such person.
     *
     * @return array{name: string, email: ?string, custId: string, mobileMasked: ?string, photo: ?array{contentType: string, base64: string}}|null
     */
    public function for(int $identityId): ?array
    {
        $row = $this->db->query(<<<'SQL'
            SELECT i.platform_uuid, i.display_name, i.email, i.mobile_masked,
                   p.content_type, encode(p.body, 'base64') AS photo
              FROM remote_identities i
              LEFT JOIN remote_identity_photos p ON p.identity_id = i.id
             WHERE i.id = ?
            SQL, [$identityId])->getRowArray();

        if ($row === null) {
            return null;
        }

        $name  = trim((string) $row['display_name']);
        $photo = $row['photo'] !== null && $row['content_type'] !== null
            ? ['contentType' => (string) $row['content_type'], 'base64' => str_replace(["\n", "\r"], '', (string) $row['photo'])]
            : null;

        return [
            'name'         => $name !== '' && $name !== IdentityResolver::FALLBACK_NAME ? $name : '',
            'email'        => $row['email'] !== null ? (string) $row['email'] : null,
            'custId'       => (string) $row['platform_uuid'],
            'mobileMasked' => $row['mobile_masked'] !== null ? (string) $row['mobile_masked'] : null,
            'photo'        => $photo,
        ];
    }

    /**
     * `+919876543210` → `+91••••••••10`, the portal's own form. Null when there is too little
     * to mask (so a short or empty value is never stored in clear).
     */
    public static function maskMobile(?string $mobile): ?string
    {
        $mobile = trim((string) $mobile);
        $digits = preg_replace('/\D+/', '', $mobile) ?? '';
        if (strlen($digits) < 6) {
            return null;
        }

        $prefix = '';
        if (str_starts_with($mobile, '+') && strlen($digits) > 10) {
            $prefix = '+' . substr($digits, 0, strlen($digits) - 10);
            $digits = substr($digits, -10);
        }

        return $prefix . str_repeat('•', strlen($digits) - 2) . substr($digits, -2);
    }
}
