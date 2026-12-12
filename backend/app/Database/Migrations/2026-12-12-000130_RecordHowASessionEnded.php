<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * Record how a session ended, so the history can say whether it finished
 * normally or dropped because of a fault.
 *
 * `end_reason` already says what closed the session (ENDED_BY_USER, EXPIRED,
 * REQUEST_DECLINED, ...), but it cannot tell a deliberate End from one pressed
 * because the connection had gone, and it carries no detail a person could
 * read. Two columns, written at the moment the session ends
 * ({@see \App\Domain\Session\SessionEndCause}):
 *
 *   `end_cause`  a short machine code (ENDED_BY_USER, CONNECTION_LOST, ERROR,
 *                TIME_LIMIT, REQUEST_DECLINED, ...);
 *   `end_detail` an optional sentence for a person: what failed, and when.
 *
 * Both stay NULL on rows that ended before this migration. Nothing is
 * back-filled: what was not recorded at the time is not guessed afterwards,
 * and the history reads such a row from `end_reason` alone.
 */
final class RecordHowASessionEnded extends Migration
{
    public function up(): void
    {
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_sessions
                ADD COLUMN IF NOT EXISTS end_cause  VARCHAR(40)  NULL,
                ADD COLUMN IF NOT EXISTS end_detail VARCHAR(500) NULL
            SQL);
    }

    public function down(): void
    {
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_sessions
                DROP COLUMN IF EXISTS end_detail,
                DROP COLUMN IF EXISTS end_cause
            SQL);
    }
}
