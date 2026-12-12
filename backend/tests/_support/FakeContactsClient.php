<?php

declare(strict_types=1);

namespace Tests\Support;

use App\Domain\Contacts\ContactsClient;
use App\Domain\Contacts\ContactsUnavailable;

/**
 * Stands in for AICOUNTLY Contacts during feature tests.
 *
 * One address book per `ses_key`, as Contacts keeps one per person. `down()`
 * makes every question go unanswered, `refuseSession()` answers 401 and
 * `refuseCreates()` answers 400 to a create — which is how a test asserts that
 * none of them signs anybody out or is mistaken for "no contacts". An edit or a
 * merge changes the book as Contacts would, and `refuseWritesTo()` makes it
 * refuse one the way Contacts does. What the
 * real HTTP answers mean is pinned one layer down, in ContactsClientContractTest.
 */
final class FakeContactsClient extends ContactsClient
{
    /** @var array<string, list<array<string, mixed>>> ses_key => contacts */
    private array $books = [];

    private bool $down           = false;
    private bool $refuseSession  = false;
    private bool $refuseCreates  = false;

    /** @var list<string> every call, as `method:detail` */
    public array $asked = [];

    /** @var list<array{sesKey: string, contact: array<string, mixed>, idempotencyKey: string}> */
    public array $created = [];

    /** @var list<array{sesKey: string, id: string, patch: array<string, mixed>, expectedVersion: ?int}> */
    public array $updated = [];

    /** @var list<array{sesKey: string, into: string, from: string}> */
    public array $merged = [];

    /** @var array<string, array{0: int, 1: string, 2?: array<string, mixed>}> contact id => the refusal */
    private array $refusals = [];

    public function __construct()
    {
    }

    /**
     * Put a contact in somebody's book, as if they had added it in Contacts.
     *
     * @param  array<string, mixed> $contact
     * @return string the contact's id
     */
    public function add(string $sesKey, array $contact): string
    {
        $contact += [
            'id'               => self::uuid(),
            'displayName'      => 'Somebody',
            'organizationName' => '',
            'emails'           => [],
            'phones'           => [],
            'tags'             => [],
            'source'           => 'aicountly',
            'note'             => null,
            'version'          => 1,
        ];
        $this->books[$sesKey][] = $contact;

        return (string) $contact['id'];
    }

    /** @return list<array<string, mixed>> */
    public function book(string $sesKey): array
    {
        return $this->books[$sesKey] ?? [];
    }

    public function down(bool $down = true): void
    {
        $this->down = $down;
    }

    public function refuseSession(bool $refuse = true): void
    {
        $this->refuseSession = $refuse;
    }

    public function refuseCreates(bool $refuse = true): void
    {
        $this->refuseCreates = $refuse;
    }

    public function listContacts(string $sesKey, string $search, int $page, int $perPage): array
    {
        $this->answerOrFail('list:' . $search . ':' . $page . ':' . $perPage);

        $needle = mb_strtolower($search);
        $all    = array_values(array_filter(
            $this->book($sesKey),
            static fn (array $c) => $needle === '' || str_contains(mb_strtolower(json_encode($c) ?: ''), $needle),
        ));

        return [
            'contacts' => array_slice($all, ($page - 1) * $perPage, $perPage),
            'meta'     => [
                'page'        => $page,
                'per_page'    => $perPage,
                'total'       => count($all),
                'total_pages' => max(1, (int) ceil(count($all) / $perPage)),
            ],
        ];
    }

    public function getContact(string $sesKey, string $contactId): ?array
    {
        $this->answerOrFail('get:' . $contactId);

        foreach ($this->book($sesKey) as $contact) {
            if ($contact['id'] === $contactId) {
                return $contact;
            }
        }

        return null;
    }

    public function lookupByEmail(string $sesKey, string $email): array
    {
        $this->answerOrFail('lookup:' . $email);

        $matches = array_values(array_filter(
            $this->book($sesKey),
            static fn (array $c) => in_array(strtolower($email), array_map(
                static fn ($e) => strtolower((string) ($e['value'] ?? '')),
                $c['emails'],
            ), true),
        ));

        return ['contact' => $matches[0] ?? null, 'matchCount' => count($matches)];
    }

    public function createContact(string $sesKey, array $contact, string $idempotencyKey): array
    {
        $this->answerOrFail('create:' . ($contact['displayName'] ?? ''));
        if ($this->refuseCreates) {
            throw new ContactsUnavailable('validation_failed', 400);
        }

        // The same key is the same create (Contacts replays the first answer).
        foreach ($this->created as $earlier) {
            if ($earlier['sesKey'] === $sesKey && $earlier['idempotencyKey'] === $idempotencyKey) {
                return $earlier['contact'];
            }
        }

        $id     = $this->add($sesKey, $contact);
        $stored = $this->getStored($sesKey, $id);

        $this->created[] = ['sesKey' => $sesKey, 'contact' => $stored, 'idempotencyKey' => $idempotencyKey];

        return $stored;
    }

    /**
     * Refuse the next writes to one contact the way Contacts would: an HTTP
     * status, its error code and its details. Null takes the refusal away.
     *
     * @param array{0: int, 1: string, 2?: array<string, mixed>}|null $answer
     */
    public function refuseWritesTo(string $contactId, ?array $answer): void
    {
        if ($answer === null) {
            unset($this->refusals[$contactId]);

            return;
        }
        $this->refusals[$contactId] = $answer;
    }

    public function updateContact(string $sesKey, string $contactId, array $patch, ?int $expectedVersion): array
    {
        $this->answerOrFail('update:' . $contactId);
        $this->refuseIfTold($contactId);

        foreach ($this->books[$sesKey] ?? [] as $index => $contact) {
            if ($contact['id'] !== $contactId) {
                continue;
            }
            // If-Match, as Contacts checks it.
            if ($expectedVersion !== null && $expectedVersion !== ($contact['version'] ?? 1)) {
                throw new ContactsUnavailable('precondition_failed', 412, ['currentVersion' => $contact['version'] ?? 1]);
            }
            if (array_key_exists('displayName', $patch) && preg_match('/[<>=]/', (string) $patch['displayName']) === 1) {
                throw new ContactsUnavailable('validation_failed', 400, ['fields' => ['displayName' => 'invalid']]);
            }

            $contact            = array_merge($contact, $patch);
            $contact['version'] = ($contact['version'] ?? 1) + 1;

            $this->books[$sesKey][$index] = $contact;
            $this->updated[]              = ['sesKey' => $sesKey, 'id' => $contactId, 'patch' => $patch, 'expectedVersion' => $expectedVersion];

            return $contact;
        }

        // Somebody else's contact is, to Contacts, no contact at all.
        throw new ContactsUnavailable('not_found', 404);
    }

    public function mergeContacts(string $sesKey, string $intoId, string $fromId): array
    {
        $this->answerOrFail('merge:' . $intoId . ':' . $fromId);
        $this->refuseIfTold($intoId);
        $this->refuseIfTold($fromId);

        $into = $this->getStored($sesKey, $intoId);
        $from = $this->getStored($sesKey, $fromId);
        if ($into === [] || $from === []) {
            throw new ContactsUnavailable('not_found', 404);
        }

        // What Contacts does: the survivor gains what the other had; the other leaves the book.
        foreach (['emails', 'phones'] as $key) {
            $seen = array_map(static fn (array $e) => strtolower((string) $e['value']), $into[$key]);
            foreach ($from[$key] as $entry) {
                if (! in_array(strtolower((string) $entry['value']), $seen, true)) {
                    $into[$key][] = $entry;
                }
            }
        }
        $into['version'] = ($into['version'] ?? 1) + 1;

        $this->books[$sesKey] = array_values(array_filter(
            array_map(static fn (array $c) => $c['id'] === $intoId ? $into : $c, $this->books[$sesKey]),
            static fn (array $c) => $c['id'] !== $fromId,
        ));
        $this->merged[] = ['sesKey' => $sesKey, 'into' => $intoId, 'from' => $fromId];

        return $into;
    }

    private function refuseIfTold(string $contactId): void
    {
        if (isset($this->refusals[$contactId])) {
            [$status, $code] = $this->refusals[$contactId];

            throw new ContactsUnavailable($code, $status, $this->refusals[$contactId][2] ?? []);
        }
    }

    /** @return list<string> the calls of one kind, e.g. `create` */
    public function askedFor(string $kind): array
    {
        return array_values(array_filter($this->asked, static fn (string $call) => str_starts_with($call, $kind . ':')));
    }

    private function answerOrFail(string $call): void
    {
        $this->asked[] = $call;

        if ($this->down) {
            throw new ContactsUnavailable('service_unavailable', 503);
        }
        if ($this->refuseSession) {
            throw new ContactsUnavailable('unauthorized', 401);
        }
    }

    /** @return array<string, mixed> */
    private function getStored(string $sesKey, string $id): array
    {
        foreach ($this->book($sesKey) as $contact) {
            if ($contact['id'] === $id) {
                return $contact;
            }
        }

        return [];
    }

    private static function uuid(): string
    {
        $b    = random_bytes(16);
        $b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
        $b[8] = chr((ord($b[8]) & 0x3f) | 0x80);

        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }
}
