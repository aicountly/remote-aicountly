<?php

declare(strict_types=1);

namespace App\Database\Migrations;

use CodeIgniter\Database\Migration;

/**
 * Contacts in AICOUNTLY Remote: which of a person's contacts is which Remote user.
 *
 * AICOUNTLY Contacts is the single store of contacts; Remote keeps none. This
 * table is bookkeeping only — it never holds a name, an e-mail address or a
 * phone number:
 *
 *   * `user_id`       whose contact book (the person who was in the session);
 *   * `peer_user_id`  the other signed-in person in that session;
 *   * `contact_id`    the id AICOUNTLY Contacts gave that person in `user_id`'s
 *                     book. Null when Contacts already held them more than once
 *                     (nothing was added, and no single contact is "them"), or
 *                     when Contacts refused the card.
 *
 * It exists for two reasons: so that the same person is not sent to Contacts
 * again every time the app opens (a contact the owner deleted stays deleted),
 * and so that "Connect" on a contact can find the Remote user behind it.
 *
 * One row per pair and direction: A's book and B's book are two rows, each
 * written when that person's own signed-in app next syncs.
 */
class CreateRemoteContactLinks extends Migration
{
    public function up(): void
    {
        $this->db->query(<<<'SQL'
            CREATE TABLE IF NOT EXISTS remote_contact_links (
                id           BIGSERIAL   PRIMARY KEY,
                user_id      BIGINT      NOT NULL REFERENCES remote_identities (id) ON DELETE CASCADE,
                peer_user_id BIGINT      NOT NULL REFERENCES remote_identities (id) ON DELETE CASCADE,
                contact_id   VARCHAR(64) NULL,
                created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT remote_contact_links_pair_uq UNIQUE (user_id, peer_user_id),
                CONSTRAINT remote_contact_links_not_self_chk CHECK (user_id <> peer_user_id)
            )
            SQL);
        $this->db->query(<<<'SQL'
            CREATE INDEX IF NOT EXISTS remote_contact_links_contact_idx
                ON remote_contact_links (user_id, contact_id)
                WHERE contact_id IS NOT NULL
            SQL);
    }

    public function down(): void
    {
        $this->db->query('DROP TABLE IF EXISTS remote_contact_links');
    }
}
