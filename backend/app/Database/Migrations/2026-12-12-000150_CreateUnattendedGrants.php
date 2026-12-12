<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * Unattended access for somebody else is asked for and accepted, for 90 days
 * at a time, in place of a password the owner chose
 * ({@see \App\Domain\Access\UnattendedAccess}).
 *
 * One row is one person on one computer of theirs, with the hash of the key
 * that computer keeps. `requested_at` is set while an answer is awaited, for a
 * renewal too; `expires_at` is when what was accepted runs out; `ended_at` is
 * final.
 *
 * The passwords of migration 000140 are wiped, so none is left that anything
 * could check again. Their columns stay: the code running while this is applied
 * still writes them. `UNATTENDED_PASSWORD` stays a valid request method for the
 * sessions that were opened that way.
 */
final class CreateUnattendedGrants extends Migration
{
    public function up(): void
    {
        $this->db->query(<<<'SQL'
            CREATE TABLE IF NOT EXISTS remote_unattended_grants (
                id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                uuid                UUID        NOT NULL UNIQUE,
                device_id           BIGINT      NOT NULL REFERENCES remote_devices (id) ON DELETE CASCADE,
                user_id             BIGINT      NOT NULL REFERENCES remote_identities (id) ON DELETE CASCADE,
                key_hash            CHAR(64)    NOT NULL UNIQUE,
                requested_at        TIMESTAMPTZ NULL,
                accepted_at         TIMESTAMPTZ NULL,
                accepted_by_user_id BIGINT      NULL REFERENCES remote_identities (id) ON DELETE SET NULL,
                expires_at          TIMESTAMPTZ NULL,
                last_used_at        TIMESTAMPTZ NULL,
                ended_at            TIMESTAMPTZ NULL,
                ended_by_user_id    BIGINT      NULL REFERENCES remote_identities (id) ON DELETE SET NULL,
                ended_reason        VARCHAR(20) NULL,
                created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT remote_unattended_grants_accepted_chk CHECK ((accepted_at IS NULL) = (expires_at IS NULL)),
                CONSTRAINT remote_unattended_grants_ended_chk CHECK (
                    (ended_at IS NULL) = (ended_reason IS NULL)
                    AND (ended_reason IS NULL OR ended_reason IN ('DECLINED', 'REMOVED', 'GIVEN_UP', 'REPLACED', 'SWITCHED_OFF')))
            )
            SQL);
        $this->db->query('CREATE INDEX IF NOT EXISTS remote_unattended_grants_device_idx ON remote_unattended_grants (device_id) WHERE ended_at IS NULL');
        $this->db->query('CREATE INDEX IF NOT EXISTS remote_unattended_grants_user_idx ON remote_unattended_grants (user_id)');

        $this->requestMethods("'APPROVAL', 'TEMPORARY_PASSWORD', 'UNATTENDED_PASSWORD', 'UNATTENDED_GRANT'");

        $this->db->query(<<<'SQL'
            UPDATE remote_devices
               SET unattended_password_hash = NULL, unattended_password_set_at = NULL,
                   unattended_password_failed_attempts = 0, unattended_password_locked_until = NULL
             WHERE unattended_password_hash IS NOT NULL OR unattended_password_locked_until IS NOT NULL
            SQL);
    }

    public function down(): void
    {
        // The older constraint has no word for these; they were connections with nobody there, and stay that.
        $this->db->query("UPDATE remote_sessions SET request_method = 'UNATTENDED_PASSWORD' WHERE request_method = 'UNATTENDED_GRANT'");
        $this->requestMethods("'APPROVAL', 'TEMPORARY_PASSWORD', 'UNATTENDED_PASSWORD'");
        $this->db->query('DROP TABLE IF EXISTS remote_unattended_grants');
    }

    private function requestMethods(string $allowed): void
    {
        $this->db->query('ALTER TABLE remote_sessions DROP CONSTRAINT IF EXISTS remote_sessions_request_method_chk');
        $this->db->query(
            "ALTER TABLE remote_sessions ADD CONSTRAINT remote_sessions_request_method_chk
                CHECK (request_method IS NULL OR request_method IN ({$allowed}))",
        );
    }
}
