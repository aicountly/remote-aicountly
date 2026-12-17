<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * Connection checks (Remote 2.3.0): what a person's app measured to each relay region (Mumbai,
 * Greater Noida) when they pressed "Run the check", so they and support can compare before and after.
 *
 * Only allow-listed numbers and words are kept (ConnectionCheckService::clean): no address, no
 * candidate, no SDP, no credential. A person keeps their last 50; older ones are removed as new ones
 * arrive. Additive: nothing else reads or writes this table, so rolling back drops it and loses only
 * the history it held.
 */
final class CreateConnectionChecks extends Migration
{
    public function up(): void
    {
        $this->db->query(<<<'SQL'
            CREATE TABLE remote_connection_checks (
                id             BIGSERIAL    PRIMARY KEY,
                uuid           UUID         NOT NULL UNIQUE,
                user_id        BIGINT       NOT NULL REFERENCES remote_identities (id) ON DELETE CASCADE,
                platform       VARCHAR(24)  NOT NULL,
                app_version    VARCHAR(32)  NULL,
                grade          VARCHAR(12)  NOT NULL,
                preferred_node VARCHAR(32)  NULL,
                results        JSONB        NOT NULL,
                created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
                CONSTRAINT remote_connection_checks_grade_chk CHECK (grade IN ('EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'FAILED'))
            )
            SQL);
        $this->db->query('CREATE INDEX remote_connection_checks_user_idx ON remote_connection_checks (user_id, created_at DESC)');
    }

    public function down(): void
    {
        $this->db->query('DROP TABLE IF EXISTS remote_connection_checks');
    }
}
