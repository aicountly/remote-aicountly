<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * What the desktop app's account menu shows about the person a computer belongs to.
 *
 * The app holds a device credential, not the person's portal session, so it cannot ask the
 * portal for a mobile number or a photo the way the web menu does. Both are therefore kept
 * here as a snapshot, refreshed whenever that person uses Remote on the web (the same moment
 * their name and e-mail are refreshed).
 *
 * `mobile_masked` is stored already masked (`+91••••••••10`): a menu never needs the number
 * itself, so the number itself is never kept. The photo is a small copy of the portal's own
 * (capped in {@see \App\Domain\Auth\AccountCard}); it goes when the identity goes.
 */
final class KeepAnAccountCard extends Migration
{
    public function up(): void
    {
        $this->db->query('ALTER TABLE remote_identities ADD COLUMN IF NOT EXISTS mobile_masked VARCHAR(32) NULL');
        $this->db->query(<<<'SQL'
            CREATE TABLE IF NOT EXISTS remote_identity_photos (
                identity_id  BIGINT       PRIMARY KEY REFERENCES remote_identities (id) ON DELETE CASCADE,
                content_type VARCHAR(40)  NOT NULL,
                body         BYTEA        NOT NULL,
                fetched_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
            )
            SQL);
    }

    public function down(): void
    {
        $this->db->query('DROP TABLE IF EXISTS remote_identity_photos');
        $this->db->query('ALTER TABLE remote_identities DROP COLUMN IF EXISTS mobile_masked');
    }
}
