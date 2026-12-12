<?php

declare(strict_types=1);

namespace App\Domain\Contacts;

use App\Domain\Access\RemoteIds;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Device\DeviceService;
use App\Domain\Support\ApiException;
use App\Domain\Support\Ids;
use CodeIgniter\Database\BaseConnection;

/**
 * A person's AICOUNTLY Contacts, shown in Remote, and connecting from one.
 *
 * Remote keeps no contacts. The list is read from AICOUNTLY Contacts with the
 * caller's own session ({@see ContactsClient}); the only thing stored here is
 * `remote_contact_links`, which says "this contact is that Remote user" and
 * never holds a name, an e-mail address or a phone number.
 *
 * Three rules, each enforced here and nowhere else:
 *
 *   * **People you have had a session with become contacts.** {@see sync()}
 *     adds each signed-in person from the caller's sessions of the last thirty
 *     days to the caller's own book — looked up by e-mail first, created only
 *     when Contacts holds nobody by that address. Never the caller themself,
 *     never a guest (a guest has no account), never twice.
 *
 *   * **A contact's computers are shown only after a session together.** An
 *     e-mail address in somebody's address book is not a reason to tell them
 *     which computers its owner has, or whether they are switched on. Without a
 *     session together the answer is an empty list, the same whether or not the
 *     address belongs to a Remote user at all.
 *
 *   * **Connecting is still asking.** What is returned is a Remote ID; the
 *     request goes through `POST /v1/remote/connect` like any other, so the
 *     person at that computer is asked first.
 */
class RemoteContactService
{
    /** How far back {@see sync()} looks for sessions. */
    public const SYNC_WINDOW_DAYS = 30;

    /** People handled per sync call: each costs up to two calls to Contacts. */
    public const SYNC_BATCH = 10;

    public const DEFAULT_PAGE_SIZE = 25;
    public const MAX_PAGE_SIZE     = 100;

    /** Computers listed for one contact. */
    private const MAX_COMPUTERS = 50;

    /** Shown when a contact's computers may not be listed, whatever the reason. */
    public const REASON_NO_SHARED_SESSION = 'NO_SHARED_SESSION';

    /** The contact is the caller's own card. */
    public const REASON_YOURSELF = 'YOURSELF';

    public function __construct(
        private readonly BaseConnection $db,
        private readonly ContactsClient $contacts,
        private readonly DeviceService $devices,
    ) {
    }

    // ------------------------------------------------------------------ list

    /**
     * A page of the caller's contacts, each marked with whether it is somebody
     * the caller has had a Remote session with.
     *
     * @return array{contacts: list<array<string, mixed>>, meta: array{page: int, perPage: int, total: int, totalPages: int}}
     */
    public function listFor(RemoteIdentity $caller, ?string $sesKey, string $search, int $page, int $perPage): array
    {
        $page    = max(1, $page);
        $perPage = min(self::MAX_PAGE_SIZE, max(1, $perPage));
        $search  = mb_substr(trim(preg_replace('/[\x00-\x1F\x7F]+/u', ' ', $search) ?? ''), 0, 100);

        $answer = $this->asking(fn () => $this->contacts->listContacts((string) $sesKey, $search, $page, $perPage));
        $rows   = array_values(array_filter($answer['contacts'], 'is_array'));

        $people = $this->identitiesBehind($caller, $rows);
        $known  = $this->sharedPeers($caller->id, null, array_values(array_unique(array_filter($people))));

        $contacts = [];
        foreach ($rows as $index => $row) {
            $peer       = $people[$index];
            $contacts[] = self::presentContact($row) + [
                'remoteUser' => $peer !== null && $peer !== $caller->id && isset($known[$peer]),
            ];
        }

        $meta  = $answer['meta'];
        $total = (int) ($meta['total'] ?? count($contacts));

        return [
            'contacts' => $contacts,
            'meta'     => [
                'page'       => (int) ($meta['page'] ?? $page),
                'perPage'    => (int) ($meta['per_page'] ?? $perPage),
                'total'      => $total,
                'totalPages' => (int) ($meta['total_pages'] ?? max(1, (int) ceil($total / $perPage))),
            ],
        ];
    }

    // ------------------------------------------------------------- computers

    /**
     * The computers of one contact the caller may ask to connect to.
     *
     * Empty, with a reason, unless the contact is a Remote user the caller has
     * had a session with. Online computers that take requests come first.
     *
     * @return array{computers: list<array<string, mixed>>, reason: ?string}
     */
    public function computersFor(RemoteIdentity $caller, ?string $sesKey, string $contactId): array
    {
        $contactId = strtolower(trim($contactId));
        if (! Ids::isUuid($contactId)) {
            throw ApiException::notFound('That contact could not be found.');
        }

        $peer = $this->linkedPeer($caller->id, $contactId);
        if ($peer === null) {
            // Not somebody sync put there: ask Contacts whose card it is. Asked with the caller's own
            // session, so a contact id from somebody else's book is simply "not found".
            $contact = $this->asking(fn () => $this->contacts->getContact((string) $sesKey, $contactId));
            if ($contact === null) {
                throw ApiException::notFound('That contact could not be found.');
            }
            $peer = $this->identitiesBehind($caller, [$contact])[0];
        }

        if ($peer === $caller->id) {
            return ['computers' => [], 'reason' => self::REASON_YOURSELF];
        }
        if ($peer === null || ! isset($this->sharedPeers($caller->id, null, [$peer])[$peer])) {
            // One answer for "not a Remote user" and "no session together yet": which of the two it is
            // would say whether an e-mail address has a Remote account.
            return ['computers' => [], 'reason' => self::REASON_NO_SHARED_SESSION];
        }

        // Their own computers, and an organisation's only where the caller belongs to it too: a session
        // with somebody is not a reason to be shown the PCs of a company you are not part of.
        $rows = $this->db->query(
            'SELECT d.* FROM remote_devices d
              WHERE d.user_id = ? AND d.status = ? AND d.remote_id IS NOT NULL
                AND (d.company_id IS NULL
                     OR d.company_id IN (SELECT a.company_id FROM remote_user_company_access a WHERE a.user_id = ?))
              ORDER BY d.device_name ASC, d.id ASC
              LIMIT ' . self::MAX_COMPUTERS,
            [$peer, DeviceService::STATUS_ACTIVE, $caller->id],
        )->getResultArray();

        $computers = [];
        foreach ($rows as $row) {
            $row       = $this->devices->castRow($row);
            $online    = $this->devices->isOnline($row);
            $accepting = $row['incoming_requests_enabled'] === true;

            $computers[] = [
                'remoteId'          => RemoteIds::format((string) $row['remote_id']),
                'name'              => (string) $row['device_name'],
                'operatingSystem'   => $row['operating_system'] !== null ? (string) $row['operating_system'] : null,
                'online'            => $online,
                'acceptingRequests' => $accepting,
                // What "Connect" needs: switched on, and taking requests.
                'available'         => $online && $accepting,
            ];
        }

        // Stable: available ones first, the name order within each group kept.
        usort($computers, static fn (array $a, array $b) => ($b['available'] <=> $a['available']));

        return ['computers' => $computers, 'reason' => null];
    }

    // ------------------------------------------------------------------ sync

    /**
     * Add the people from the caller's recent sessions to the caller's own
     * Contacts, once each.
     *
     * Best effort and resumable: at most {@see SYNC_BATCH} people per call,
     * each recorded as soon as Contacts has answered about them, so an outage
     * half way loses nothing and repeats nothing.
     *
     * @return array{added: int, linked: int, skipped: int, remaining: int}
     */
    public function sync(RemoteIdentity $caller, ?string $sesKey): array
    {
        $since = gmdate('Y-m-d H:i:sP', time() - self::SYNC_WINDOW_DAYS * 86400);
        $peers = array_keys($this->sharedPeers($caller->id, $since, null));

        $result = ['added' => 0, 'linked' => 0, 'skipped' => 0, 'remaining' => 0];
        if ($peers === []) {
            return $result;
        }

        $done = array_map('intval', array_column(
            $this->db->table('remote_contact_links')->select('peer_user_id')
                ->where('user_id', $caller->id)->whereIn('peer_user_id', $peers)
                ->get()->getResultArray(),
            'peer_user_id',
        ));
        $todo = array_values(array_diff($peers, $done));
        if ($todo === []) {
            return $result;
        }

        $people = [];
        foreach ($this->db->table('remote_identities')
            ->select('id, platform_uuid, display_name, email')
            ->whereIn('id', $todo)->get()->getResultArray() as $row) {
            $people[(int) $row['id']] = $row;
        }

        $handled = 0;
        foreach ($todo as $index => $peerId) {
            $person = $people[$peerId] ?? null;
            $email  = strtolower(trim((string) ($person['email'] ?? '')));

            // Without an address there is nothing to look them up by, and a create with no lookup is how
            // an address book fills with duplicates. Left for a later sync, when the portal has told us.
            if ($person === null || filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
                $result['skipped']++;

                continue;
            }

            if ($handled >= self::SYNC_BATCH) {
                $result['remaining'] = count($todo) - $index;
                break;
            }
            $handled++;

            $found = $this->asking(fn () => $this->contacts->lookupByEmail((string) $sesKey, $email));

            if ($found['matchCount'] >= 1) {
                // Already in their book. With exactly one card that card is them; with several, none is
                // singled out — but nothing is added either way.
                $contactId = $found['matchCount'] === 1 ? self::contactIdOf($found['contact']) : null;
                $this->recordLink($caller->id, $peerId, $contactId);
                $result['linked']++;

                continue;
            }

            try {
                $created = $this->contacts->createContact((string) $sesKey, self::newContact($person, $email), self::idempotencyKey($caller, $person));
            } catch (ContactsUnavailable $e) {
                if ($e->httpStatus === 400) {
                    // Contacts will not take this card (a name it does not accept, say). Asking again on
                    // every sync would not change its mind.
                    $this->recordLink($caller->id, $peerId, null);
                    $result['skipped']++;

                    continue;
                }

                throw self::couldNotAnswer();
            }

            $this->recordLink($caller->id, $peerId, self::contactIdOf($created));
            $result['added']++;
        }

        return $result;
    }

    // ------------------------------------------------------------- internals

    /**
     * The Remote user behind each contact, by position: the link sync recorded,
     * else the platform user the card names, else the one Remote user who has
     * one of the card's e-mail addresses. Null when there is none, or more than
     * one.
     *
     * @param  list<array<string, mixed>> $contacts
     * @return list<int|null>
     */
    private function identitiesBehind(RemoteIdentity $caller, array $contacts): array
    {
        $ids = $platformIds = $emails = [];
        foreach ($contacts as $contact) {
            $id = self::contactIdOf($contact);
            if ($id !== null) {
                $ids[] = $id;
            }
            $platform = self::platformUserIdOf($contact);
            if ($platform !== null) {
                $platformIds[] = $platform;
            }
            array_push($emails, ...self::emailsOf($contact));
        }

        $byContact = [];
        if ($ids !== []) {
            foreach ($this->db->table('remote_contact_links')->select('contact_id, peer_user_id')
                ->where('user_id', $caller->id)->whereIn('contact_id', array_values(array_unique($ids)))
                ->get()->getResultArray() as $row) {
                $byContact[strtolower((string) $row['contact_id'])] = (int) $row['peer_user_id'];
            }
        }

        $byPlatform = [];
        if ($platformIds !== []) {
            foreach ($this->db->table('remote_identities')->select('id, platform_uuid')
                ->whereIn('platform_uuid', array_values(array_unique($platformIds)))
                ->get()->getResultArray() as $row) {
                $byPlatform[(string) $row['platform_uuid']] = (int) $row['id'];
            }
        }

        /** @var array<string, list<int>> $byEmail */
        $byEmail = [];
        $emails  = array_values(array_unique($emails));
        if ($emails !== []) {
            $marks = implode(', ', array_fill(0, count($emails), '?'));
            foreach ($this->db->query(
                'SELECT id, LOWER(email) AS email FROM remote_identities WHERE LOWER(email) IN (' . $marks . ')',
                $emails,
            )->getResultArray() as $row) {
                $byEmail[(string) $row['email']][] = (int) $row['id'];
            }
        }

        $out = [];
        foreach ($contacts as $contact) {
            $id = self::contactIdOf($contact);
            if ($id !== null && isset($byContact[$id])) {
                $out[] = $byContact[$id];

                continue;
            }

            $platform = self::platformUserIdOf($contact);
            if ($platform !== null && isset($byPlatform[$platform])) {
                $out[] = $byPlatform[$platform];

                continue;
            }

            $matches = [];
            foreach (self::emailsOf($contact) as $email) {
                foreach ($byEmail[$email] ?? [] as $identityId) {
                    $matches[$identityId] = true;
                }
            }
            // Two Remote users behind one card is nobody in particular.
            $out[] = count($matches) === 1 ? (int) array_key_first($matches) : null;
        }

        return $out;
    }

    private function linkedPeer(int $userId, string $contactId): ?int
    {
        $row = $this->db->table('remote_contact_links')->select('peer_user_id')
            ->where('user_id', $userId)->where('contact_id', $contactId)
            ->orderBy('id', 'ASC')->get()->getRowArray();

        return $row === null ? null : (int) $row['peer_user_id'];
    }

    private function recordLink(int $userId, int $peerId, ?string $contactId): void
    {
        $this->db->query(
            'INSERT INTO remote_contact_links (user_id, peer_user_id, contact_id, created_at)
             VALUES (?, ?, ?, NOW())
             ON CONFLICT (user_id, peer_user_id) DO NOTHING',
            [$userId, $peerId, $contactId],
        );
    }

    /**
     * The signed-in people this person has been in a session with: a session
     * that actually started, in which each of the two either joined, was its
     * owner, or was the owner of the computer that hosted it. Guests have no
     * account and are never here; AICOUNTLY Support sessions are left out, so
     * a support desk and its callers do not fill each other's address books.
     *
     * @param  string|null    $since only sessions started at or after this (timestamptz text)
     * @param  list<int>|null $among only these people (null: everybody); an empty list answers nobody
     * @return array<int, string> person id => when the latest such session started, most recent first
     */
    private function sharedPeers(int $userId, ?string $since, ?array $among): array
    {
        if ($among === []) {
            return [];
        }

        $session = "s.started_at IS NOT NULL AND s.scope_type <> 'AICOUNTLY_SUPPORT'";
        $took    = '(p.joined_at IS NOT NULL OR p.device_id IS NOT NULL)';
        $mine    = '(s.owner_user_id = ? OR EXISTS (
                        SELECT 1 FROM remote_participants p
                         WHERE p.session_id = s.id AND p.user_id = ? AND ' . $took . '))';

        $sinceSql  = $since !== null ? ' AND s.started_at >= ?' : '';
        $sinceBind = $since !== null ? [$since] : [];

        $amongSql  = '';
        $amongBind = [];
        if ($among !== null) {
            $amongSql  = ' WHERE x.peer IN (' . implode(', ', array_fill(0, count($among), '?')) . ')';
            $amongBind = array_map('intval', $among);
        }

        $rows = $this->db->query(
            'SELECT x.peer, MAX(x.seen_at) AS last_at FROM (
                 SELECT s.owner_user_id AS peer, s.started_at AS seen_at
                   FROM remote_sessions s
                  WHERE ' . $session . $sinceSql . ' AND s.owner_user_id <> ? AND ' . $mine . '
                 UNION ALL
                 SELECT p2.user_id AS peer, s.started_at AS seen_at
                   FROM remote_sessions s
                   JOIN remote_participants p2 ON p2.session_id = s.id
                  WHERE ' . $session . $sinceSql . '
                    AND p2.user_id IS NOT NULL AND p2.user_id <> ?
                    AND (p2.joined_at IS NOT NULL OR p2.device_id IS NOT NULL)
                    AND ' . $mine . '
             ) x' . $amongSql . '
             GROUP BY x.peer
             ORDER BY last_at DESC, x.peer ASC
             LIMIT 500',
            [
                ...$sinceBind, $userId, $userId, $userId,
                ...$sinceBind, $userId, $userId, $userId,
                ...$amongBind,
            ],
        )->getResultArray();

        $out = [];
        foreach ($rows as $row) {
            $out[(int) $row['peer']] = (string) $row['last_at'];
        }

        return $out;
    }

    /**
     * Run a call to Contacts; its failure becomes one plain, non-fatal answer.
     *
     * @template T
     * @param  callable(): T $call
     * @return T
     */
    private function asking(callable $call): mixed
    {
        try {
            return $call();
        } catch (ContactsUnavailable) {
            throw self::couldNotAnswer();
        }
    }

    /** 503, never 401: the person is still signed in to Remote; it is Contacts that did not answer. */
    private static function couldNotAnswer(): ApiException
    {
        return ApiException::unavailable(
            'CONTACTS_UNAVAILABLE',
            'Contacts could not answer just now. You are still signed in. Try again in a moment.',
        );
    }

    /**
     * The card to add for somebody the caller had a session with.
     *
     * @param  array<string, mixed> $person a `remote_identities` row
     * @return array<string, mixed>
     */
    private static function newContact(array $person, string $email): array
    {
        $name = trim(preg_replace('/[\x00-\x1F\x7F]+/u', ' ', (string) ($person['display_name'] ?? '')) ?? '');
        if ($name === '') {
            $name = (string) strstr($email, '@', true);
        }

        $contact = [
            'displayName' => mb_substr($name, 0, 160),
            'emails'      => [['value' => $email]],
            // Says where the card came from. Contacts sets `source` itself on a plain create.
            'tags'        => ['remote'],
        ];

        // The portal's id for them, the same value Contacts knows its users by. Opaque; sent only in the
        // shape Contacts accepts.
        $platform = trim((string) ($person['platform_uuid'] ?? ''));
        if (preg_match('/^[A-Za-z0-9_-]{1,64}$/', $platform) === 1) {
            $contact['platformUserId'] = $platform;
        }

        return $contact;
    }

    /**
     * The same create, retried, is the same create: one key per (book owner, person).
     *
     * @param array<string, mixed> $person
     */
    private static function idempotencyKey(RemoteIdentity $caller, array $person): string
    {
        return 'remote-contact-' . substr(hash('sha256', $caller->uuid . '|' . (string) ($person['platform_uuid'] ?? $person['id'])), 0, 40);
    }

    /** @param array<string, mixed>|null $contact */
    private static function contactIdOf(?array $contact): ?string
    {
        $id = strtolower(trim((string) ($contact['id'] ?? '')));

        return $id !== '' && strlen($id) <= 64 ? $id : null;
    }

    /** @param array<string, mixed> $contact */
    private static function platformUserIdOf(array $contact): ?string
    {
        $value = $contact['platformUserId'] ?? null;
        $value = is_int($value) ? (string) $value : (is_string($value) ? trim($value) : '');

        return $value !== '' ? $value : null;
    }

    /**
     * @param  array<string, mixed> $contact
     * @return list<string> lower-cased, valid addresses only
     */
    private static function emailsOf(array $contact): array
    {
        return array_values(array_filter(
            array_map('strtolower', self::valuesOf($contact['emails'] ?? null)),
            static fn (string $email) => filter_var($email, FILTER_VALIDATE_EMAIL) !== false,
        ));
    }

    /** @return list<string> the `value` of each `{value}` entry */
    private static function valuesOf(mixed $entries): array
    {
        $out = [];
        foreach (is_array($entries) ? $entries : [] as $entry) {
            $value = is_array($entry) ? ($entry['value'] ?? null) : $entry;
            if (is_string($value) && trim($value) !== '') {
                $out[] = trim($value);
            }
        }

        return array_values(array_unique($out));
    }

    /**
     * What Remote shows of a contact: who they are and how the caller knows
     * them. Nothing is kept.
     *
     * @param  array<string, mixed> $contact
     * @return array<string, mixed>
     */
    private static function presentContact(array $contact): array
    {
        $organisation = trim((string) ($contact['organizationName'] ?? ''));

        return [
            'id'               => (string) ($contact['id'] ?? ''),
            'displayName'      => trim((string) ($contact['displayName'] ?? '')),
            'organisationName' => $organisation !== '' ? $organisation : null,
            'emails'           => self::valuesOf($contact['emails'] ?? null),
            'phones'           => self::valuesOf($contact['phones'] ?? null),
        ];
    }
}
