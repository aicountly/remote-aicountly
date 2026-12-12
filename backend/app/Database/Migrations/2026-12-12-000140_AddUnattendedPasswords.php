<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * A password somebody else can use to reach a computer with nobody at it, and
 * the mark on a saved computer that says "ask me for it".
 *
 * The password belongs to the computer. It lives on `remote_devices`, beside
 * the switch it depends on, so that the statement which switches unattended
 * access off removes the password with it. Only a slow hash is kept
 * ({@see \App\Domain\Access\UnattendedPasswords}); there is none until the
 * owner sets one, and nothing is switched on by this migration.
 *
 * `remote_favourites.unattended` is a person's own note about a computer they
 * saved. It opens nothing: no password is stored with it, and it is not
 * checked against the computer.
 */
final class AddUnattendedPasswords extends Migration
{
    public function up(): void
    {
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_devices
                ADD COLUMN IF NOT EXISTS unattended_password_hash            VARCHAR(255) NULL,
                ADD COLUMN IF NOT EXISTS unattended_password_set_at          TIMESTAMPTZ  NULL,
                ADD COLUMN IF NOT EXISTS unattended_password_failed_attempts INTEGER      NOT NULL DEFAULT 0,
                ADD COLUMN IF NOT EXISTS unattended_password_locked_until    TIMESTAMPTZ  NULL
            SQL);

        $this->db->query(<<<'SQL'
            ALTER TABLE remote_favourites
                ADD COLUMN IF NOT EXISTS unattended BOOLEAN NOT NULL DEFAULT FALSE
            SQL);

        $this->db->query('ALTER TABLE remote_sessions DROP CONSTRAINT IF EXISTS remote_sessions_request_method_chk');
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_sessions
                ADD CONSTRAINT remote_sessions_request_method_chk
                    CHECK (request_method IS NULL OR request_method IN ('APPROVAL', 'TEMPORARY_PASSWORD', 'UNATTENDED_PASSWORD'))
            SQL);
    }

    public function down(): void
    {
        // The older constraint has no word for these; they were connections by password, and stay that.
        $this->db->query("UPDATE remote_sessions SET request_method = 'TEMPORARY_PASSWORD' WHERE request_method = 'UNATTENDED_PASSWORD'");
        $this->db->query('ALTER TABLE remote_sessions DROP CONSTRAINT IF EXISTS remote_sessions_request_method_chk');
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_sessions
                ADD CONSTRAINT remote_sessions_request_method_chk
                    CHECK (request_method IS NULL OR request_method IN ('APPROVAL', 'TEMPORARY_PASSWORD'))
            SQL);

        $this->db->query('ALTER TABLE remote_favourites DROP COLUMN IF EXISTS unattended');
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_devices
                DROP COLUMN IF EXISTS unattended_password_locked_until,
                DROP COLUMN IF EXISTS unattended_password_failed_attempts,
                DROP COLUMN IF EXISTS unattended_password_set_at,
                DROP COLUMN IF EXISTS unattended_password_hash
            SQL);
    }
}
