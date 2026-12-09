<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * Remote 2.0: a computer you can be reached at, and three ways to be reached.
 *
 *   * **A permanent Remote ID per registered computer** (`remote_devices.remote_id`).
 *     Nine digits, the first never zero, drawn from a CSPRNG — an address, not a
 *     secret and not a credential. The unique index covers every row, revoked ones
 *     included, so an ID is never handed to a different computer: a revoked row
 *     keeps its ID for ever. Existing computers are given one here.
 *
 *   * **What the person at the computer allows** (`incoming_requests_enabled`,
 *     `temporary_password_*`). Set only through the computer's own credential
 *     (`devices/me/access`); a browser cannot switch any of it on.
 *
 *   * **A request is a device-hosted session** (`access_mode = 'REQUEST'`) that
 *     waits for the computer's answer (`host_decision`). Nothing is captured,
 *     signalled or joined before that answer is ACCEPTED, and an old agent — which
 *     only hosts UNATTENDED sessions — never hosts one.
 *
 *   * **Temporary passwords** (`remote_device_access_credentials`): single use,
 *     short-lived, stored only as a keyed hash, at most one live per computer.
 *
 *   * **Favourites** (`remote_favourites`): a person's saved Remote IDs with a
 *     label. A favourite never names a device row and grants nothing.
 *
 * Additive: every column has a default or is nullable, and `down()` removes it all.
 */
class AddRemoteAccessDirectory extends Migration
{
    public function up(): void
    {
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_devices
                ADD COLUMN IF NOT EXISTS remote_id CHAR(9) NULL,
                ADD COLUMN IF NOT EXISTS incoming_requests_enabled BOOLEAN NOT NULL DEFAULT TRUE,
                ADD COLUMN IF NOT EXISTS temporary_password_enabled BOOLEAN NOT NULL DEFAULT TRUE,
                ADD COLUMN IF NOT EXISTS temporary_password_auto_accept BOOLEAN NOT NULL DEFAULT FALSE,
                ADD COLUMN IF NOT EXISTS temporary_password_allow_control BOOLEAN NOT NULL DEFAULT TRUE,
                ADD COLUMN IF NOT EXISTS incoming_stopped_at TIMESTAMPTZ NULL,
                ADD COLUMN IF NOT EXISTS name_version INTEGER NOT NULL DEFAULT 1
            SQL);

        $this->db->query(<<<'SQL'
            ALTER TABLE remote_devices
                ADD CONSTRAINT remote_devices_remote_id_chk CHECK (remote_id IS NULL OR remote_id ~ '^[1-9][0-9]{8}$')
            SQL);

        // Give every existing computer its ID before the index makes it unique.
        $rows = $this->db->query('SELECT id FROM remote_devices WHERE remote_id IS NULL ORDER BY id')->getResultArray();
        $used = [];
        foreach ($rows as $row) {
            do {
                $candidate = (string) random_int(100000000, 999999999);
            } while (isset($used[$candidate]));
            $used[$candidate] = true;
            $this->db->query('UPDATE remote_devices SET remote_id = ? WHERE id = ?', [$candidate, (int) $row['id']]);
        }

        $this->db->query('CREATE UNIQUE INDEX IF NOT EXISTS remote_devices_remote_id_uq ON remote_devices (remote_id)');

        // A request is a session waiting for the computer's answer.
        $this->db->query('ALTER TABLE remote_sessions DROP CONSTRAINT IF EXISTS remote_sessions_access_mode_chk');
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_sessions
                ADD CONSTRAINT remote_sessions_access_mode_chk
                    CHECK (access_mode IN ('ATTENDED', 'UNATTENDED', 'REQUEST'))
            SQL);
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_sessions
                ADD COLUMN IF NOT EXISTS host_decision VARCHAR(12) NULL,
                ADD COLUMN IF NOT EXISTS host_decided_at TIMESTAMPTZ NULL,
                ADD COLUMN IF NOT EXISTS request_expires_at TIMESTAMPTZ NULL,
                ADD COLUMN IF NOT EXISTS request_method VARCHAR(20) NULL,
                ADD COLUMN IF NOT EXISTS requested_control BOOLEAN NOT NULL DEFAULT FALSE,
                ADD CONSTRAINT remote_sessions_host_decision_chk
                    CHECK (host_decision IS NULL OR host_decision IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED')),
                ADD CONSTRAINT remote_sessions_request_method_chk
                    CHECK (request_method IS NULL OR request_method IN ('APPROVAL', 'TEMPORARY_PASSWORD')),
                ADD CONSTRAINT remote_sessions_request_shape_chk
                    CHECK (access_mode <> 'REQUEST'
                           OR (device_id IS NOT NULL AND host_decision IS NOT NULL AND request_method IS NOT NULL))
            SQL);
        $this->db->query(<<<'SQL'
            CREATE INDEX IF NOT EXISTS remote_sessions_device_request_idx
                ON remote_sessions (device_id, host_decision)
                WHERE access_mode = 'REQUEST'
            SQL);

        $this->db->query(<<<'SQL'
            CREATE TABLE IF NOT EXISTS remote_device_access_credentials (
                id              BIGSERIAL PRIMARY KEY,
                device_id       BIGINT      NOT NULL REFERENCES remote_devices (id) ON DELETE CASCADE,
                kind            VARCHAR(16) NOT NULL DEFAULT 'TEMPORARY',
                secret_hash     CHAR(64)    NOT NULL,
                failed_attempts INTEGER     NOT NULL DEFAULT 0,
                created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                expires_at      TIMESTAMPTZ NOT NULL,
                used_at         TIMESTAMPTZ NULL,
                used_session_id BIGINT      NULL REFERENCES remote_sessions (id) ON DELETE SET NULL,
                revoked_at      TIMESTAMPTZ NULL,
                revoked_reason  VARCHAR(32) NULL,
                CONSTRAINT remote_device_access_credentials_kind_chk CHECK (kind IN ('TEMPORARY'))
            )
            SQL);
        // At most one live temporary password per computer: rotating is revoke-then-insert in one transaction.
        $this->db->query(<<<'SQL'
            CREATE UNIQUE INDEX IF NOT EXISTS remote_device_access_credentials_live_uq
                ON remote_device_access_credentials (device_id, kind)
                WHERE used_at IS NULL AND revoked_at IS NULL
            SQL);

        $this->db->query(<<<'SQL'
            CREATE TABLE IF NOT EXISTS remote_favourites (
                id         BIGSERIAL PRIMARY KEY,
                uuid       UUID        NOT NULL UNIQUE,
                user_id    BIGINT      NOT NULL REFERENCES remote_identities (id) ON DELETE CASCADE,
                remote_id  CHAR(9)     NOT NULL,
                label      VARCHAR(80) NOT NULL,
                pinned     BOOLEAN     NOT NULL DEFAULT TRUE,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT remote_favourites_remote_id_chk CHECK (remote_id ~ '^[1-9][0-9]{8}$'),
                CONSTRAINT remote_favourites_user_remote_uq UNIQUE (user_id, remote_id)
            )
            SQL);
    }

    public function down(): void
    {
        $this->db->query('DROP TABLE IF EXISTS remote_favourites');
        $this->db->query('DROP TABLE IF EXISTS remote_device_access_credentials');
        $this->db->query('DROP INDEX IF EXISTS remote_sessions_device_request_idx');
        // A REQUEST row cannot satisfy the old constraint; such sessions are ended requests by then.
        $this->db->query("UPDATE remote_sessions SET access_mode = 'ATTENDED' WHERE access_mode = 'REQUEST'");
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_sessions
                DROP CONSTRAINT IF EXISTS remote_sessions_request_shape_chk,
                DROP CONSTRAINT IF EXISTS remote_sessions_request_method_chk,
                DROP CONSTRAINT IF EXISTS remote_sessions_host_decision_chk,
                DROP COLUMN IF EXISTS requested_control,
                DROP COLUMN IF EXISTS request_method,
                DROP COLUMN IF EXISTS request_expires_at,
                DROP COLUMN IF EXISTS host_decided_at,
                DROP COLUMN IF EXISTS host_decision
            SQL);
        $this->db->query('ALTER TABLE remote_sessions DROP CONSTRAINT IF EXISTS remote_sessions_access_mode_chk');
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_sessions
                ADD CONSTRAINT remote_sessions_access_mode_chk CHECK (access_mode IN ('ATTENDED', 'UNATTENDED'))
            SQL);
        $this->db->query('DROP INDEX IF EXISTS remote_devices_remote_id_uq');
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_devices
                DROP CONSTRAINT IF EXISTS remote_devices_remote_id_chk,
                DROP COLUMN IF EXISTS name_version,
                DROP COLUMN IF EXISTS incoming_stopped_at,
                DROP COLUMN IF EXISTS temporary_password_allow_control,
                DROP COLUMN IF EXISTS temporary_password_auto_accept,
                DROP COLUMN IF EXISTS temporary_password_enabled,
                DROP COLUMN IF EXISTS incoming_requests_enabled,
                DROP COLUMN IF EXISTS remote_id
            SQL);
    }
}
