<?php

declare(strict_types=1);

namespace App\Domain\Contacts;

use AicountlyContacts\ContactsApiClient;
use Config\Remote as RemoteConfig;

// The canonical client published by contacts-react-app (clients/php), vendored
// verbatim; its first line names the commit it was copied from and
// contacts-react-app/clients/drift-check.sh verifies the copy. Several classes
// in one file, so it is required rather than autoloaded.
require_once __DIR__ . '/vendor-contacts-client/ContactsApiClient.php';

/**
 * The one adapter through which Remote talks to AICOUNTLY Contacts.
 *
 * Contacts is the single store of a person's contacts; Remote keeps none. Every
 * call here is a *question put to Contacts on a person's behalf*
 * (contacts-react-app docs/api/openapi.yaml, contract v1):
 *
 *   * always the CALLER's own `ses_key` as Bearer. Remote holds no credential of
 *     its own for Contacts and never acts for anyone else, so Contacts answers
 *     exactly as it would in its own app;
 *   * only the parameters the contract allows (the vendored client refuses the
 *     rest before sending);
 *   * `Idempotency-Key` on every create;
 *   * one failure, {@see ContactsUnavailable}: a Contacts 401 or 503 is
 *     "Contacts could not answer", never the caller's own sign-out.
 *
 * Not final: tests stand a fake in for it through `Services::injectMock()`.
 */
class ContactsClient
{
    /** Somebody is waiting on a list, but not for ever. */
    public const READ_TIMEOUT_SECONDS = 10;

    /** A create follows something that already happened (a session); it must not hold the page. */
    public const WRITE_TIMEOUT_SECONDS = 5;

    private const CONNECT_TIMEOUT_SECONDS = 3;

    public function __construct(private readonly RemoteConfig $config)
    {
    }

    /**
     * A page of the caller's own contacts.
     *
     * @return array{contacts: list<array<string, mixed>>, meta: array<string, mixed>}
     */
    public function listContacts(string $sesKey, string $search, int $page, int $perPage): array
    {
        $query = ['page' => $page, 'per_page' => $perPage];
        if ($search !== '') {
            $query['q'] = $search;
        }

        $answer = $this->ask($sesKey, self::READ_TIMEOUT_SECONDS, static fn (ContactsApiClient $c) => $c->listContacts($query));

        return ['contacts' => $answer['data'], 'meta' => $answer['meta']];
    }

    /**
     * One of the caller's contacts, or null when Contacts has none by that id.
     *
     * @return array<string, mixed>|null
     */
    public function getContact(string $sesKey, string $contactId): ?array
    {
        return $this->ask($sesKey, self::READ_TIMEOUT_SECONDS, static fn (ContactsApiClient $c) => $c->getContact($contactId));
    }

    /**
     * Exact lookup by e-mail. The contact is the caller's to use as "that
     * person" only when `matchCount` is exactly 1.
     *
     * @return array{contact: array<string, mixed>|null, matchCount: int}
     */
    public function lookupByEmail(string $sesKey, string $email): array
    {
        $answer = $this->ask($sesKey, self::READ_TIMEOUT_SECONDS, static fn (ContactsApiClient $c) => $c->lookup(['email' => $email]));

        return ['contact' => $answer['contact'], 'matchCount' => (int) $answer['matchCount']];
    }

    /**
     * Add a contact to the caller's own book. Contacts does not de-duplicate a
     * plain create, so the caller looks up first; the idempotency key makes a
     * retry of the same create answer with the first contact.
     *
     * @param  array<string, mixed> $contact `displayName` and whatever else the contract allows
     * @return array<string, mixed> the contact as Contacts stored it
     */
    public function createContact(string $sesKey, array $contact, string $idempotencyKey): array
    {
        $answer = $this->ask(
            $sesKey,
            self::WRITE_TIMEOUT_SECONDS,
            static fn (ContactsApiClient $c) => $c->createContact($contact, $idempotencyKey),
        );

        return $answer['data'];
    }

    /**
     * Change one of the caller's own contacts: `PATCH /contacts/{id}`. Only the
     * keys in `$patch` change; `$expectedVersion` is sent as `If-Match`, so a
     * card somebody changed meanwhile is refused (412) and not overwritten.
     *
     * @param  array<string, mixed> $patch
     * @return array<string, mixed> the contact as Contacts now holds it
     */
    public function updateContact(string $sesKey, string $contactId, array $patch, ?int $expectedVersion): array
    {
        return $this->ask(
            $sesKey,
            self::READ_TIMEOUT_SECONDS,
            static fn (ContactsApiClient $c) => $c->updateContact($contactId, $patch, $expectedVersion),
        );
    }

    /**
     * Merge one of the caller's contacts into another: `POST /contacts/merge
     * {into, from}` (contacts-react-app server-php ContactsController::merge).
     * `from` stays in Contacts as a tombstone pointing at `into`.
     *
     * The canonical client (1.3.0) publishes no method for this route, although
     * the contract (openapi.yaml `/contacts/merge`) and the server have it.
     * Until it does, the request goes through the client's own sender, so the
     * session header, the envelope and every failure are handled exactly as for
     * the calls it does publish. Replace with the client's own method when the
     * vendored copy is next refreshed.
     *
     * @return array<string, mixed> the surviving contact, or an empty array when Contacts did not send it
     */
    public function mergeContacts(string $sesKey, string $intoId, string $fromId): array
    {
        $answer = $this->ask(
            $sesKey,
            self::READ_TIMEOUT_SECONDS,
            static function (ContactsApiClient $c) use ($intoId, $fromId): array {
                $send = function () use ($intoId, $fromId): array {
                    /** @var ContactsApiClient $this */
                    return $this->request('POST', '/contacts/merge', [], ['into' => $intoId, 'from' => $fromId]);
                };

                return \Closure::bind($send, $c, ContactsApiClient::class)();
            },
        );

        $survivor = $answer['body']['data']['survivor'] ?? null;

        return is_array($survivor) ? $survivor : [];
    }

    /**
     * Run one call as the caller; anything that is not an answer is {@see ContactsUnavailable}.
     *
     * @template T
     * @param  callable(ContactsApiClient): T $call
     * @return T
     */
    private function ask(string $sesKey, int $timeout, callable $call): mixed
    {
        $sesKey = trim($sesKey);
        if ($sesKey === '') {
            // Nobody to ask on behalf of. Never "no contacts".
            throw new ContactsUnavailable('no_session');
        }

        try {
            return $call($this->client($timeout)->withSession($sesKey));
        } catch (\AicountlyContacts\ContactsApiException $e) {
            throw new ContactsUnavailable($e->errorCode !== '' ? $e->errorCode : 'http_' . $e->httpStatus, $e->httpStatus, $e->details);
        } catch (\InvalidArgumentException | \LogicException | \JsonException $e) {
            // The client refused to send it, or could not encode it. A fault of ours, reported the same way:
            // the person's contacts are not "none" because Remote asked badly.
            log_message('error', 'Contacts request was not sent: {message}', ['message' => $e->getMessage()]);

            throw new ContactsUnavailable('request_not_sent');
        }
    }

    /** Overridden in the contract test to answer from a stand-in transport. */
    protected function client(int $timeout): ContactsApiClient
    {
        return new ContactsApiClient(rtrim($this->config->contactsBase, '/') . '/api', [
            'timeout'        => $timeout,
            'connectTimeout' => self::CONNECT_TIMEOUT_SECONDS,
            'userAgent'      => 'aicountly-remote/contacts-client-' . ContactsApiClient::VERSION,
        ]);
    }
}
