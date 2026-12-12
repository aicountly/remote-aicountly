<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * Recognise a computer that enrols again with a new key.
 *
 * A device was known only by its public key. Removing AICountly Remote from a
 * computer removes that key, so installing it again produced a second row with
 * a second Remote ID for the same machine: one owner's list reached fourteen
 * entries, thirteen of them one PC.
 *
 * `machine_id` is a SHA-256 the agent derives from an identifier the operating
 * system keeps for the installation (Windows `MachineGuid`, macOS
 * `IOPlatformUUID`, Linux `/etc/machine-id`). The raw identifier never leaves
 * the computer. It is a hint for finding the owner's earlier row, never a
 * credential: it is matched only among the computers of the person enrolling,
 * so knowing somebody else's value obtains nothing.
 *
 * Not unique: rows enrolled before the agent sent it are NULL, and two owners
 * may each have enrolled the same machine at different times.
 */
final class BindADeviceToItsMachine extends Migration
{
    public function up(): void
    {
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_devices
                ADD COLUMN IF NOT EXISTS machine_id CHAR(64) NULL
            SQL);
        $this->db->query(<<<'SQL'
            CREATE INDEX IF NOT EXISTS remote_devices_machine_idx
                ON remote_devices (machine_id) WHERE machine_id IS NOT NULL
            SQL);
    }

    public function down(): void
    {
        $this->db->query('DROP INDEX IF EXISTS remote_devices_machine_idx');
        $this->db->query(<<<'SQL'
            ALTER TABLE remote_devices
                DROP COLUMN IF EXISTS machine_id
            SQL);
    }
}
