<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * AICOUNTLY customer care in a session (docs/remote-2.0/FIXES-2026-12-15.md, "Support").
 *
 * An agent connecting from flow.aicountly.org has no AICOUNTLY Remote account: Flow vouches for them, server
 * to server, with its own key. They take part as a CUSTOMER_CARE participant — like a guest, no `user_id` —
 * kept apart from GUEST because, unlike an invitation-link guest, customer care may ask the person at the
 * computer for control.
 *
 * No table is added; one role is, and the rule "no account ⇔ guest" becomes "no account ⇔ guest or
 * customer care".
 */
final class AddCustomerCareParticipants extends Migration
{
    public function up(): void
    {
        $this->db->query('ALTER TABLE remote_participants DROP CONSTRAINT IF EXISTS remote_participants_role_chk');
        $this->db->query('ALTER TABLE remote_participants DROP CONSTRAINT IF EXISTS remote_participants_identity_chk');
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_participants
                ADD CONSTRAINT remote_participants_role_chk
                    CHECK (participant_role IN ('SHARER', 'VIEWER', 'SUPPORT_TECHNICIAN', 'OBSERVER', 'GUEST', 'CONTROL_COMPANION', 'CUSTOMER_CARE')),
                ADD CONSTRAINT remote_participants_identity_chk
                    CHECK ((participant_role IN ('GUEST', 'CUSTOMER_CARE')) = (user_id IS NULL))
            SQL);
    }

    public function down(): void
    {
        $this->db->query("DELETE FROM remote_participants WHERE participant_role = 'CUSTOMER_CARE'");
        $this->db->query('ALTER TABLE remote_participants DROP CONSTRAINT IF EXISTS remote_participants_role_chk');
        $this->db->query('ALTER TABLE remote_participants DROP CONSTRAINT IF EXISTS remote_participants_identity_chk');
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_participants
                ADD CONSTRAINT remote_participants_role_chk
                    CHECK (participant_role IN ('SHARER', 'VIEWER', 'SUPPORT_TECHNICIAN', 'OBSERVER', 'GUEST', 'CONTROL_COMPANION')),
                ADD CONSTRAINT remote_participants_identity_chk
                    CHECK ((participant_role = 'GUEST') = (user_id IS NULL))
            SQL);
    }
}
