<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * Contacts in AICOUNTLY Remote: the computers a person took off their own list
 * of a contact's computers.
 *
 * "Connect" on a contact lists that contact's computers. Somebody who has
 * reinstalled a few times leaves a row behind each time, so the list fills with
 * old ones that will never come online. They are the *other* person's
 * computers: the person looking cannot delete them, and must not be able to.
 * What they can do is stop seeing them.
 *
 *   * `user_id`    whose list (the person looking);
 *   * `device_id`  the computer they took off it.
 *
 * Nothing else changes: the computer stays registered, stays its owner's and
 * stays on everybody else's list. Deleting the row puts it back. Both rows go
 * with the person or the computer they name.
 */
class CreateRemoteContactHiddenComputers extends Migration
{
    public function up(): void
    {
        $this->db->query(<<<'SQL'
            CREATE TABLE IF NOT EXISTS remote_contact_hidden_computers (
                user_id    BIGINT      NOT NULL REFERENCES remote_identities (id) ON DELETE CASCADE,
                device_id  BIGINT      NOT NULL REFERENCES remote_devices (id) ON DELETE CASCADE,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT remote_contact_hidden_computers_pk PRIMARY KEY (user_id, device_id)
            )
            SQL);
        $this->db->query(<<<'SQL'
            CREATE INDEX IF NOT EXISTS remote_contact_hidden_computers_device_idx
                ON remote_contact_hidden_computers (device_id)
            SQL);
    }

    public function down(): void
    {
        $this->db->query('DROP TABLE IF EXISTS remote_contact_hidden_computers');
    }
}
