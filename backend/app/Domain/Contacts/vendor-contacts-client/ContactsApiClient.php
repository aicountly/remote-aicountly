<?php // source: contacts-react-app@04f0a9938bda85a2ae4c939fe92ee4fb124439c3 clients/php/ContactsApiClient.php

// source: contacts-react-app@<sha> clients/php/ContactsApiClient.php
//
// AICOUNTLY Contacts — canonical PHP client for contract v1 (docs/api/openapi.yaml).
// No framework, ext-curl + ext-json only. Consumers VENDOR a copy at
// <consumer>/…/vendor-contacts-client/ContactsApiClient.php, record the contacts-react-app commit
// it was copied from in the header above (two accepted forms, see clients/README.md) and run
// clients/drift-check.sh in CI.
//
// Status: 1.2.0 (2026-10-24). Every method below codes to the v1 contract and is exercised
// against the real server by server-php/tests/Integration/ContractConformanceTest.php:
// list/get/lookup (meta.matchCount)/create/find-or-create/from-chat-invite, PATCH + If-Match
// (412), archive/restore/delete, resolve/resolve-many/changes, 409 contact_merged, counts,
// person <-> organisation links (listPeople/setOrganization/clearOrganization + company
// variants), company list/get/lookup/create/find-or-create/by-reference/references (list, add,
// remove)/archive/counts, strict allow-lists (400 unsupported_parameter / validation_failed), and delegated
// access (issueDelegation / listDelegations / revokeDelegation, withGrant, 401 delegation_invalid
// -> ContactsDelegationInvalidException, 403 -> ContactsForbiddenException). Not covered by this
// client: imports, exports, categories and the provider screens (SPA-only surfaces; see
// docs/api/openapi.yaml).
//
// 1.1.0 adds (nothing removed): the organisation-link and delegation methods, the two exception
// classes above, ALLOWED['people'], and a pre-flight check that a Delegation token is only ever
// sent to /companies/{cmp}/... routes (the company the grant is bound to, never a grant route).
//
// 1.1.1 fixes (nothing removed): a 2xx whose body is not JSON (a maintenance, anti-bot or login
// page served with a 200) is now ContactsUnavailableException('unreadable_response'), not an
// empty success that consumers would read as "no match" or "active". 204/205 may be empty.
//
// 1.2.0 adds (nothing removed): removeReference(cmp, contactId, referenceId) for
// DELETE /companies/{cmp}/contacts/{id}/references/{refId} — true when removed (204), false when
// Contacts has no such reference on that contact (404: already gone); 403 (not its creator and
// not a Contacts admin) is ContactsForbiddenException, outages ContactsUnavailableException.
//
// Rules this client enforces for every consumer (spec §4):
//   * only allowed query parameters are sent — anything else throws before the request;
//   * the {status, data, meta} / {status:0, error:{code,message,details}} envelope is parsed;
//   * 409 contact_merged → ContactMergedException carrying the survivor id (resolve() follows);
//   * 503 / 502 / 504 / timeout / network error → ContactsUnavailableException: "Contacts could
//     not answer" — NEVER "no such contact" and NEVER a logout;
//   * 401 → ContactsUnauthorizedException: re-check the session with the portal first; only the
//     portal's own definitive rejection ends a session;
//   * creates carry an Idempotency-Key (yours, or a generated one returned with the result);
//   * lookup returns matchCount — auto-attribute ONLY when matchCount === 1.

declare(strict_types=1);

namespace AicountlyContacts;

class ContactsApiException extends \RuntimeException
{
    /** @param array<string, mixed> $details */
    public function __construct(
        public readonly int $httpStatus,
        public readonly string $errorCode,
        string $message,
        public readonly array $details = [],
    ) {
        parent::__construct($message, $httpStatus);
    }
}

/** Contacts (or its database / the portal behind it) could not answer. Retry later; not "no contact". */
final class ContactsUnavailableException extends ContactsApiException
{
    public ?int $retryAfterSeconds = null;
}

/** The session is not valid for Contacts. Ask the portal before treating the user as signed out. */
class ContactsUnauthorizedException extends ContactsApiException
{
}

/** 400 validation_failed / unsupported_parameter / empty_update. */
final class ContactsValidationException extends ContactsApiException
{
}

/**
 * 401 delegation_invalid: the Delegation token is expired, revoked, issued for another company,
 * environment or product, or the product credential does not match. The worker must STOP using
 * the token and ask the interactive side to issue a new grant — this is never a user sign-out
 * (it extends ContactsUnauthorizedException only so existing catch blocks still see it).
 */
final class ContactsDelegationInvalidException extends ContactsUnauthorizedException
{
}

/**
 * 403 forbidden / insufficient_role / company_access_denied …: authenticated but not allowed.
 * `reason()` is the server's detail when it gives one: "scope" (the grant lacks the scope this
 * route needs), "not_delegable" (a route no grant may call), "scope_not_allowed_for_product"
 * (issueDelegation asked for a scope the product may not hold).
 */
final class ContactsForbiddenException extends ContactsApiException
{
    public function reason(): ?string
    {
        $r = $this->details['reason'] ?? null;

        return is_string($r) && $r !== '' ? $r : null;
    }
}

/** 409 contact_merged: the id was merged; `survivorId` is the final survivor. */
final class ContactMergedException extends ContactsApiException
{
    public function survivorId(): ?string
    {
        $into = $this->details['into'] ?? null;

        return is_string($into) && $into !== '' ? $into : null;
    }
}

/** 412 precondition_failed: someone else changed the contact; `currentVersion` says to what. */
final class ContactsPreconditionFailedException extends ContactsApiException
{
}

final class ContactsApiClient
{
    public const VERSION = '1.3.0';

    /** Query parameters each endpoint accepts (IMPLEMENTATION_SPEC §3.4). */
    public const ALLOWED = [
        'list'           => ['q', 'email', 'phone', 'type', 'category', 'source', 'tags', 'scope', 'page', 'per_page', 'include_archived', 'product', 'ecosystem_role', 'company_id', 'company', 'ids', 'sort'],
        'facets'         => ['q', 'email', 'phone', 'type', 'category', 'source', 'tags', 'scope', 'page', 'per_page', 'include_archived', 'product', 'ecosystem_role', 'company_id', 'company', 'ids', 'sort'],
        'counts'         => ['q', 'email', 'phone', 'type', 'category', 'source', 'tags', 'scope', 'include_archived', 'product', 'ecosystem_role', 'company_id', 'company', 'ids'],
        'company_counts' => ['q', 'email', 'phone', 'type', 'category', 'source', 'tags', 'scope', 'include_archived', 'product', 'ecosystem_role', 'company_id', 'company', 'ids', 'tax_id'],
        'export'         => ['q', 'email', 'phone', 'type', 'category', 'source', 'tags', 'scope', 'include_archived', 'product', 'ecosystem_role', 'company_id', 'company', 'ids', 'sort'],
        'lookup'         => ['email', 'phone'],
        'company_list'   => ['q', 'email', 'phone', 'type', 'category', 'source', 'tags', 'scope', 'page', 'per_page', 'include_archived', 'product', 'ecosystem_role', 'company_id', 'company', 'ids', 'sort', 'tax_id'],
        'company_lookup' => ['email', 'phone', 'tax_id'],
        'by_reference'   => ['product', 'ref_type', 'ref'],
        'changes'        => ['since', 'limit'],
        'people'         => ['include_archived'],
    ];

    /** Scopes a delegation grant may carry (spec §3.9); which of them a product may hold is the server's call. */
    /**
     * Every scope the server's `DelegationScopeCatalog` defines.
     *
     * `contacts.communication` was missing until 1.3.0, which made this client
     * unusable for the four products that are allowed to hold it and nothing
     * else — `secretarial`, and the `stay`, `library` and `campus` verticals.
     * `issueDelegation()` validates against this list and throws before sending,
     * so asking for the one scope those products CAN have failed locally, in the
     * client every consumer is told to vendor and drift-check. Three of them
     * reported it separately and each coded the two routes by hand against the
     * server contract instead.
     *
     * Keep this in step with `DelegationScopeCatalog::SCOPES`. A scope here that
     * the product's own allow-list does not hold is still refused by the server
     * with `403`; a scope the server knows and this list omits cannot be asked
     * for at all, which is the worse failure because it looks like the product's
     * mistake.
     */
    public const DELEGATION_SCOPES = ['contacts.read', 'contacts.lookup', 'contacts.write', 'contacts.communication'];


    private ?string $sesKey = null;

    private ?string $delegationToken = null;

    private ?string $serviceProduct = null;

    private ?string $serviceKey = null;

    private ?string $delegationCmp = null;

    /** @var callable(string, string, list<string>, ?string): array{0:int,1:array<string,string>,2:string}|null */
    private $transport;

    /**
     * @param string $baseUrl e.g. https://contacts.aicountly.com/api (no trailing slash needed)
     * @param array{timeout?: int, connectTimeout?: int, userAgent?: string, transport?: callable} $options
     *        `transport` replaces curl (tests): fn(method, url, headerLines, ?body) => [status, headers, body]
     */
    public function __construct(private string $baseUrl, private array $options = [])
    {
        $this->baseUrl   = rtrim($baseUrl, '/');
        $this->transport = $options['transport'] ?? null;
    }

    /** Act as the signed-in user (their own my.aicountly ses_key). */
    public function withSession(string $sesKey): self
    {
        $c                  = clone $this;
        $c->sesKey          = $sesKey;
        $c->delegationToken = null;

        return $c;
    }

    /**
     * Act through a delegation grant (worker), with the product's service credential (§3.9).
     * `$cmp`, when given, binds this client to the company the grant was issued for: a call for
     * another company throws before anything is sent. Prefer withGrant().
     */
    public function withDelegation(string $token, string $product, string $serviceKey, int|string|null $cmp = null): self
    {
        $c                  = clone $this;
        $c->delegationToken = $token;
        $c->sesKey          = null;
        $c->serviceProduct  = $product;
        $c->serviceKey      = $serviceKey;
        $c->delegationCmp   = $cmp === null ? null : (string) $cmp;

        return $c;
    }

    /**
     * A worker client for a grant returned by issueDelegation(): the token, the product and the
     * company come from the grant; only the product's own service key is added.
     *
     * @param array<string, mixed> $grant the array issueDelegation() returned (needs `token`, `product`, `cmpId`)
     */
    public function withGrant(array $grant, string $serviceKey): self
    {
        foreach (['token', 'product', 'cmpId'] as $k) {
            if (! isset($grant[$k]) || $grant[$k] === '') {
                throw new \InvalidArgumentException("The grant has no {$k}.");
            }
        }

        return $this->withDelegation((string) $grant['token'], (string) $grant['product'], $serviceKey, $grant['cmpId']);
    }

    /** Add the product's service credential to an interactive call (needed to issue a grant). */
    public function withServiceCredential(string $product, string $serviceKey): self
    {
        $c                 = clone $this;
        $c->serviceProduct = $product;
        $c->serviceKey     = $serviceKey;

        return $c;
    }

    // ── Personal book (the caller's own private contacts) ─────────────────────────────────

    /** @return array{data: list<array<string,mixed>>, meta: array<string,mixed>} */
    public function listContacts(array $params = []): array
    {
        return $this->page($this->request('GET', '/contacts', $this->query('list', $params)));
    }

    /**
     * True totals under the list filters: {total, archived, byCategory, byEcosystemRole, byType, bySource, byTag}.
     *
     * @return array<string,mixed>
     */
    public function contactCounts(array $params = []): array
    {
        return (array) $this->data($this->request('GET', '/contacts/counts', $this->query('counts', $params)));
    }

    /** @return array<string,mixed> */
    public function companyContactCounts(int|string $cmp, array $params = []): array
    {
        return (array) $this->data($this->request('GET', $this->c($cmp, '/contacts/counts'), $this->query('company_counts', $params)));
    }

    /** @return array<string,mixed>|null the contact, or null when it does not exist for this caller */
    public function getContact(string $id): ?array
    {
        return $this->dataOrNull('GET', '/contacts/' . rawurlencode($id));
    }

    /**
     * @param array{email?: string, phone?: string} $params exactly one of email or phone
     *
     * @return array{contact: array<string,mixed>|null, matchCount: int, attributable: bool}
     */
    public function lookup(array $params): array
    {
        return $this->lookupResult($this->request('GET', '/contacts/lookup', $this->query('lookup', $params)));
    }

    /** @return array{data: array<string,mixed>, idempotencyKey: string, replayed: bool} */
    public function createContact(array $contact, ?string $idempotencyKey = null): array
    {
        return $this->create('/contacts', $contact, $idempotencyKey);
    }

    /** @return array{data: array<string,mixed>, created: bool, idempotencyKey: string, replayed: bool} */
    public function findOrCreate(array $body, ?string $idempotencyKey = null): array
    {
        $r = $this->create('/contacts/find-or-create', $body, $idempotencyKey);

        return $r + ['created' => (bool) ($r['body']['created'] ?? false)];
    }

    /**
     * POST /contacts/from-chat-invite — always 200/201 with an explicit outcome.
     *
     * @return array{outcome: string, reason: ?string, data: array<string,mixed>|null}
     */
    public function fromChatInvite(array $body, ?string $idempotencyKey = null): array
    {
        $r = $this->request('POST', '/contacts/from-chat-invite', [], $body, ['Idempotency-Key' => $idempotencyKey ?? self::uuid4()]);

        return [
            'outcome' => (string) ($r['body']['outcome'] ?? ''),
            'reason'  => isset($r['body']['reason']) ? (string) $r['body']['reason'] : null,
            'data'    => is_array($r['body']['data'] ?? null) ? $r['body']['data'] : null,
        ];
    }

    /**
     * Partial update: only the keys present change; explicit null/[] clears (§3.5).
     *
     * @return array<string,mixed>
     */
    public function updateContact(string $id, array $patch, ?int $expectedVersion = null): array
    {
        return $this->patch('/contacts/' . rawurlencode($id), $patch, $expectedVersion);
    }

    public function archiveContact(string $id): void
    {
        $this->request('PATCH', '/contacts/' . rawurlencode($id) . '/archive');
    }

    /** @return array<string,mixed>|null */
    public function restoreContact(string $id): ?array
    {
        return $this->data($this->request('POST', '/contacts/' . rawurlencode($id) . '/restore'));
    }

    public function deleteContact(string $id): void
    {
        $this->request('DELETE', '/contacts/' . rawurlencode($id));
    }

    /**
     * Follow merges: {id, state: active|archived|merged|deleted, survivorId, contact?}.
     *
     * @return array<string,mixed>
     */
    public function resolve(string $id): array
    {
        return (array) $this->data($this->request('GET', '/contacts/' . rawurlencode($id) . '/resolve'));
    }

    /**
     * @param list<string> $ids at most 100
     *
     * @return list<array<string,mixed>>
     */
    public function resolveMany(array $ids): array
    {
        self::assertIds($ids);

        return (array) $this->data($this->request('POST', '/contacts/resolve', [], ['ids' => array_values($ids)]));
    }

    /** @return array{data: list<array<string,mixed>>, nextCursor: ?string} */
    public function changes(?string $since = null, int $limit = 100): array
    {
        return $this->changesFrom('/contacts/changes', $since, $limit);
    }

    // ── Person <-> organisation (one organisation per contact, many people per organisation) ──
    //
    // A link points at a contact whose contactKind is "organization" in the SAME book (the caller's
    // own, or the same company). `organizationContactId` is also accepted by createContact /
    // updateContact (PATCH) and, for company contacts, by createCompanyContact /
    // updateCompanyContact; these methods are the dedicated route with its own validation.
    // 400 validation_failed `details.fields.organizationContactId` says why a link was refused:
    // invalid | self | not_found | not_an_organization | cycle. A target merged into another
    // contact is 409 contact_merged (ContactMergedException::survivorId()).

    /**
     * The contacts linked to an organisation contact (active ones unless asked), oldest name first.
     *
     * @return list<array<string,mixed>>
     */
    public function listPeople(string $organizationId, bool $includeArchived = false): array
    {
        $r = $this->request('GET', '/contacts/' . rawurlencode($organizationId) . '/people', $this->query('people', ['include_archived' => $includeArchived]));

        return is_array($r['body']['data'] ?? null) ? array_values($r['body']['data']) : [];
    }

    /**
     * Link a person to an organisation contact; null clears the link (clearOrganization()).
     *
     * @return array<string,mixed> the updated contact (organizationContactId set)
     */
    public function setOrganization(string $contactId, ?string $organizationContactId, ?int $expectedVersion = null): array
    {
        return $this->putOrganization('/contacts/' . rawurlencode($contactId) . '/organization', $organizationContactId, $expectedVersion);
    }

    /** @return array<string,mixed> */
    public function clearOrganization(string $contactId, ?int $expectedVersion = null): array
    {
        return $this->setOrganization($contactId, null, $expectedVersion);
    }

    // ── Company directory (/api/companies/{cmp}/…) — Manage-verified on every call ─────────

    /** @return array{data: list<array<string,mixed>>, meta: array<string,mixed>} */
    public function listCompanyContacts(int|string $cmp, array $params = []): array
    {
        return $this->page($this->request('GET', $this->c($cmp, '/contacts'), $this->query('company_list', $params)));
    }

    /** @return array<string,mixed>|null */
    public function getCompanyContact(int|string $cmp, string $id): ?array
    {
        return $this->dataOrNull('GET', $this->c($cmp, '/contacts/' . rawurlencode($id)));
    }

    /**
     * @return array{contacts: list<array<string,mixed>>, matchCount: int, attributable: bool}
     */
    public function lookupCompany(int|string $cmp, array $params): array
    {
        $r    = $this->request('GET', $this->c($cmp, '/contacts/lookup'), $this->query('company_lookup', $params));
        $list = is_array($r['body']['data'] ?? null) ? array_values($r['body']['data']) : [];
        $n    = (int) ($r['body']['meta']['matchCount'] ?? count($list));

        return ['contacts' => $list, 'matchCount' => $n, 'attributable' => $n === 1];
    }

    /** @return array{data: array<string,mixed>, idempotencyKey: string, replayed: bool} */
    public function createCompanyContact(int|string $cmp, array $contact, ?string $idempotencyKey = null): array
    {
        return $this->create($this->c($cmp, '/contacts'), $contact, $idempotencyKey);
    }

    /** @return array{data: array<string,mixed>, created: bool, idempotencyKey: string, replayed: bool} */
    public function findOrCreateCompanyContact(int|string $cmp, array $body, ?string $idempotencyKey = null): array
    {
        $r = $this->create($this->c($cmp, '/contacts/find-or-create'), $body, $idempotencyKey);

        return $r + ['created' => (bool) ($r['body']['created'] ?? false)];
    }

    /** @return array<string,mixed> */
    public function updateCompanyContact(int|string $cmp, string $id, array $patch, ?int $expectedVersion = null): array
    {
        return $this->patch($this->c($cmp, '/contacts/' . rawurlencode($id)), $patch, $expectedVersion);
    }

    public function archiveCompanyContact(int|string $cmp, string $id): void
    {
        $this->request('PATCH', $this->c($cmp, '/contacts/' . rawurlencode($id) . '/archive'));
    }

    /** @return array<string,mixed>|null */
    public function restoreCompanyContact(int|string $cmp, string $id): ?array
    {
        return $this->data($this->request('POST', $this->c($cmp, '/contacts/' . rawurlencode($id) . '/restore')));
    }

    /**
     * Always a LIST (an identity reference yields at most one contact; others may yield several).
     *
     * @return list<array<string,mixed>>
     */
    public function findByReference(int|string $cmp, string $product, string $refType, string $ref): array
    {
        $r = $this->request('GET', $this->c($cmp, '/contacts/by-reference'), $this->query('by_reference', ['product' => $product, 'ref_type' => $refType, 'ref' => $ref]));

        return is_array($r['body']['data'] ?? null) ? array_values($r['body']['data']) : [];
    }

    /** @return list<array<string,mixed>> */
    public function listReferences(int|string $cmp, string $contactId): array
    {
        return (array) $this->data($this->request('GET', $this->c($cmp, '/contacts/' . rawurlencode($contactId) . '/references')));
    }

    /** @return array{data: array<string,mixed>, created: bool, idempotencyKey: string, replayed: bool} */
    public function addReference(int|string $cmp, string $contactId, string $product, string $refType, string $ref, ?string $caption = null, ?string $idempotencyKey = null): array
    {
        $body = ['product' => $product, 'ref_type' => $refType, 'ref' => $ref] + ($caption !== null ? ['caption' => $caption] : []);
        $r    = $this->create($this->c($cmp, '/contacts/' . rawurlencode($contactId) . '/references'), $body, $idempotencyKey);

        return $r + ['created' => (bool) ($r['body']['created'] ?? false)];
    }

    /**
     * Remove one reference from a company contact (its creator as an editor, or any reference as a
     * Contacts admin — the server applies that rule). True when it was removed; false when Contacts
     * has no such reference on that contact (404: already removed, or an unknown id), so a retry
     * after a lost answer is safe. 403 → ContactsForbiddenException; outages → ContactsUnavailableException.
     */
    public function removeReference(int|string $cmp, string $contactId, string $referenceId): bool
    {
        if ($referenceId === '') {
            throw new \InvalidArgumentException('removeReference needs the reference id (listReferences / addReference return it).');
        }
        try {
            $this->request('DELETE', $this->c($cmp, '/contacts/' . rawurlencode($contactId) . '/references/' . rawurlencode($referenceId)));
        } catch (ContactsApiException $e) {
            if ($e->httpStatus === 404 && !$e instanceof ContactsUnavailableException) {
                return false;
            }

            throw $e;
        }

        return true;
    }

    /** @return array<string,mixed> */
    public function resolveCompany(int|string $cmp, string $id): array
    {
        return (array) $this->data($this->request('GET', $this->c($cmp, '/contacts/' . rawurlencode($id) . '/resolve')));
    }

    /**
     * @param list<string> $ids at most 100
     *
     * @return list<array<string,mixed>>
     */
    public function resolveManyCompany(int|string $cmp, array $ids): array
    {
        self::assertIds($ids);

        return (array) $this->data($this->request('POST', $this->c($cmp, '/contacts/resolve'), [], ['ids' => array_values($ids)]));
    }

    /**
     * How to reach people you already hold the ids of — and nothing else.
     *
     * `POST companies/{cmp}/contacts/communication-identities`: the current
     * e-mail addresses, phone numbers and display name of up to **50** named
     * contacts. Narrower than `resolveManyCompany()` in both directions: fewer
     * fields, and a lower ceiling.
     *
     * This is the only route `contacts.communication` opens, and it is the route
     * a product uses when it must write to somebody with nobody signed in — a
     * reminder worker, a statutory notice. It cannot search and cannot list, so
     * a grant limited to it cannot enumerate a company's contacts.
     *
     * Each answer is `{id, state, survivorId, displayName, emails: [...],
     * phones: [...]}`. **Only an `active` contact carries values.** `archived`,
     * `merged`, `deleted` and `not_found` come back with the state and EMPTY
     * lists, and a merged contact is never re-pointed for you: `survivorId`
     * names the contact that was kept, and following it is the caller's
     * decision. Writing to a survivor's address because the id you asked about
     * was merged into it is how somebody gets a message that was meant for
     * somebody else.
     *
     * @param list<string> $ids at most 50
     *
     * @return list<array<string,mixed>>
     */
    public function communicationIdentitiesCompany(int|string $cmp, array $ids): array
    {
        if ($ids === [] || ! array_is_list($ids)) {
            throw new \InvalidArgumentException('ids must be a non-empty list of contact ids.');
        }
        if (count($ids) > 50) {
            // Refused here rather than sent: the server answers 400, and 50 is
            // the server's own MAX_COMMUNICATION_IDS.
            throw new \InvalidArgumentException('At most 50 ids per call (contacts.communication).');
        }

        return (array) $this->data($this->request('POST', $this->c($cmp, '/contacts/communication-identities'), [], ['ids' => array_values($ids)]));
    }

    /** @return array{data: list<array<string,mixed>>, nextCursor: ?string} */
    public function companyChanges(int|string $cmp, ?string $since = null, int $limit = 100): array
    {
        return $this->changesFrom($this->c($cmp, '/contacts/changes'), $since, $limit);
    }

    /** @return list<array<string,mixed>> */
    public function listCompanyPeople(int|string $cmp, string $organizationId, bool $includeArchived = false): array
    {
        $r = $this->request('GET', $this->c($cmp, '/contacts/' . rawurlencode($organizationId) . '/people'), $this->query('people', ['include_archived' => $includeArchived]));

        return is_array($r['body']['data'] ?? null) ? array_values($r['body']['data']) : [];
    }

    /** @return array<string,mixed> */
    public function setCompanyOrganization(int|string $cmp, string $contactId, ?string $organizationContactId, ?int $expectedVersion = null): array
    {
        return $this->putOrganization($this->c($cmp, '/contacts/' . rawurlencode($contactId) . '/organization'), $organizationContactId, $expectedVersion);
    }

    /** @return array<string,mixed> */
    public function clearCompanyOrganization(int|string $cmp, string $contactId, ?int $expectedVersion = null): array
    {
        return $this->setCompanyOrganization($cmp, $contactId, null, $expectedVersion);
    }

    // ── Delegated access (spec §3.9): a user issues a short-lived grant, a worker uses it ────────
    //
    //   interactive side   $client->withSession($sesKey)->withServiceCredential('voice', $key)
    //                          ->issueDelegation(101, ['contacts.read'], 'voice campaign 42', 3600)
    //   worker             $worker = $client->withGrant($grant, $key);   // Authorization: Delegation …
    //                      $worker->listCompanyContacts(101); …
    //
    // The token is returned ONCE (only its hash is stored): keep it in the worker's own secret store.
    // A grant works only on /companies/{its cmp}/… within its scopes; the actor in the audit trail is
    // the user who issued it. 401 delegation_invalid (expired, revoked, other company/environment/
    // product) -> ContactsDelegationInvalidException: stop and ask for a new grant, never sign anyone
    // out. 403 -> ContactsForbiddenException::reason() "scope" | "not_delegable".

    /**
     * Issue a grant for company $cmp. Needs the user's session AND the product's service credential
     * (withSession() + withServiceCredential()); a delegated client cannot issue grants.
     *
     * @param list<string> $scopes any of DELEGATION_SCOPES the product's allow-list holds
     * @param int|null     $ttlSeconds 60..86400, default 28800 on the server
     *
     * @return array{grantId: string, token: string, expiresAt: string, scopes: list<string>, cmpId: int, product: string, actor: string, environment: string}
     */
    public function issueDelegation(int|string $cmp, array $scopes, string $purpose, ?int $ttlSeconds = null): array
    {
        $this->assertGrantManagement(true);
        if ($scopes === [] || ! array_is_list($scopes) || array_diff($scopes, self::DELEGATION_SCOPES) !== []) {
            throw new \InvalidArgumentException('scopes must be a non-empty list of: ' . implode(', ', self::DELEGATION_SCOPES));
        }
        $purpose = trim($purpose);
        if ($purpose === '' || mb_strlen($purpose) > 255) {
            throw new \InvalidArgumentException('purpose is required (at most 255 characters).');
        }
        if ($ttlSeconds !== null && ($ttlSeconds < 60 || $ttlSeconds > 86400)) {
            throw new \InvalidArgumentException('ttlSeconds must be between 60 and 86400.');
        }
        $body = ['scopes' => array_values($scopes), 'purpose' => $purpose] + ($ttlSeconds !== null ? ['ttlSeconds' => $ttlSeconds] : []);

        return (array) $this->data($this->request('POST', $this->c($cmp, '/delegations'), [], $body));
    }

    /**
     * The grants the caller may see (their own; an admin sees the company's), newest first. Tokens
     * are never listed. Each: {grantId, cmpId, product, actor, scopes, purpose, environment,
     * state: active|expired|revoked, expiresAt, createdAt, lastUsedAt, revokedAt}.
     *
     * @return list<array<string,mixed>>
     */
    public function listDelegations(int|string $cmp): array
    {
        $this->assertGrantManagement(false);

        return array_values((array) $this->data($this->request('GET', $this->c($cmp, '/delegations'))));
    }

    /**
     * Revoke a grant (its holder, or a company admin). True when revoked; false when no such grant
     * is visible to the caller (unknown id, or someone else's).
     */
    public function revokeDelegation(int|string $cmp, string $grantId): bool
    {
        $this->assertGrantManagement(false);
        try {
            $this->request('DELETE', $this->c($cmp, '/delegations/' . rawurlencode($grantId)));
        } catch (ContactsApiException $e) {
            if ($e->httpStatus === 404) {
                return false;
            }

            throw $e;
        }

        return true;
    }

    /**
     * Read a stored contact id, following a merge to its survivor. Returns null when the
     * contact is deleted or not readable by the caller. Never use the result to rewrite a
     * historical snapshot (invoice, contract, receipt) — only live references.
     *
     * @return array{contact: array<string,mixed>|null, state: string, survivorId: ?string}
     */
    public function readFollowingMerges(string $id, int|string|null $cmp = null): array
    {
        $res = $cmp === null ? $this->resolve($id) : $this->resolveCompany($cmp, $id);

        return [
            'contact'    => is_array($res['contact'] ?? null) ? $res['contact'] : null,
            'state'      => (string) ($res['state'] ?? 'unknown'),
            'survivorId' => isset($res['survivorId']) ? (string) $res['survivorId'] : null,
        ];
    }

    // ── internals ─────────────────────────────────────────────────────────────────────────

    private function c(int|string $cmp, string $path): string
    {
        $cmp = (string) $cmp;
        if (preg_match('/^[1-9][0-9]{0,17}$/', $cmp) !== 1) {
            throw new \InvalidArgumentException('cmp must be a positive integer company id.');
        }

        return '/companies/' . $cmp . $path;
    }

    /**
     * @return array<string, string>
     */
    private function query(string $endpoint, array $params): array
    {
        $allowed = self::ALLOWED[$endpoint];
        $unknown = array_diff(array_keys($params), $allowed);
        if ($unknown !== []) {
            throw new \InvalidArgumentException('Unsupported parameter(s) for ' . $endpoint . ': ' . implode(', ', $unknown) . '. Allowed: ' . implode(', ', $allowed));
        }
        $out = [];
        foreach ($params as $k => $v) {
            if ($v === null || $v === '') {
                continue;
            }
            if ($k === 'ids' && is_array($v)) {
                self::assertIds($v);
                $v = implode(',', $v);
            } elseif (is_bool($v)) {
                $v = $v ? 'true' : 'false';
            } elseif (! is_scalar($v)) {
                throw new \InvalidArgumentException("Parameter {$k} must be a single value.");
            }
            $out[$k] = (string) $v;
        }

        return $out;
    }

    /** @param list<mixed> $ids */
    private static function assertIds(array $ids): void
    {
        if (count($ids) > 100) {
            throw new \InvalidArgumentException('At most 100 ids per call.');
        }
    }

    /** @return array{data: array<string,mixed>, body: array<string,mixed>, idempotencyKey: string, replayed: bool} */
    private function create(string $path, array $body, ?string $key): array
    {
        $key = $key ?? self::uuid4();
        $r   = $this->request('POST', $path, [], $body, ['Idempotency-Key' => $key]);

        return [
            'data'           => is_array($r['body']['data'] ?? null) ? $r['body']['data'] : [],
            'body'           => $r['body'],
            'idempotencyKey' => $key,
            'replayed'       => strtolower($r['headers']['idempotent-replayed'] ?? '') === 'true',
        ];
    }

    /** @return array<string,mixed> */
    private function patch(string $path, array $patch, ?int $expectedVersion): array
    {
        if ($patch === []) {
            throw new \InvalidArgumentException('An update needs at least one field (the server answers 400 empty_update).');
        }
        $headers = $expectedVersion !== null ? ['If-Match' => 'W/"' . $expectedVersion . '"'] : [];

        return (array) $this->data($this->request('PATCH', $path, [], $patch, $headers));
    }

    /** @return array<string,mixed> */
    private function putOrganization(string $path, ?string $organizationContactId, ?int $expectedVersion): array
    {
        $headers = $expectedVersion !== null ? ['If-Match' => 'W/"' . $expectedVersion . '"'] : [];

        return (array) $this->data($this->request('PUT', $path, [], ['organizationContactId' => $organizationContactId], $headers));
    }

    private function assertGrantManagement(bool $needsServiceCredential): void
    {
        if ($this->delegationToken !== null) {
            throw new \LogicException('A delegated client cannot issue, list or revoke grants; use the interactive session client.');
        }
        if ($this->sesKey === null) {
            throw new \LogicException('Managing delegations needs the user\'s session: call withSession() first.');
        }
        if ($needsServiceCredential && ($this->serviceProduct === null || $this->serviceKey === null)) {
            throw new \LogicException('Issuing a delegation needs the product\'s service credential: call withServiceCredential() first.');
        }
    }

    /** @return array{data: list<array<string,mixed>>, nextCursor: ?string} */
    private function changesFrom(string $path, ?string $since, int $limit): array
    {
        $r = $this->request('GET', $path, $this->query('changes', ['since' => $since, 'limit' => max(1, min(500, $limit))]));

        return [
            'data'       => is_array($r['body']['data'] ?? null) ? array_values($r['body']['data']) : [],
            'nextCursor' => isset($r['body']['meta']['nextCursor']) ? (string) $r['body']['meta']['nextCursor'] : null,
        ];
    }

    /** @return array{contact: array<string,mixed>|null, matchCount: int, attributable: bool} */
    private function lookupResult(array $r): array
    {
        $contact = is_array($r['body']['data'] ?? null) ? $r['body']['data'] : null;
        $n       = isset($r['body']['meta']['matchCount']) ? (int) $r['body']['meta']['matchCount'] : ($contact === null ? 0 : 1);

        return ['contact' => $contact, 'matchCount' => $n, 'attributable' => $n === 1 && $contact !== null];
    }

    /** @return array{data: list<array<string,mixed>>, meta: array<string,mixed>} */
    private function page(array $r): array
    {
        return [
            'data' => is_array($r['body']['data'] ?? null) ? array_values($r['body']['data']) : [],
            'meta' => is_array($r['body']['meta'] ?? null) ? $r['body']['meta'] : [],
        ];
    }

    /** @return array<string,mixed>|list<mixed>|null */
    private function data(array $r): ?array
    {
        return is_array($r['body']['data'] ?? null) ? $r['body']['data'] : null;
    }

    /** @return array<string,mixed>|null */
    private function dataOrNull(string $method, string $path): ?array
    {
        try {
            return $this->data($this->request($method, $path));
        } catch (ContactsApiException $e) {
            if ($e->httpStatus === 404 && $e->errorCode === 'not_found') {
                return null;
            }

            throw $e;
        }
    }

    /**
     * @param array<string, string> $query
     * @param array<string, string> $headers
     *
     * @return array{status: int, headers: array<string,string>, body: array<string,mixed>}
     */
    private function request(string $method, string $path, array $query = [], ?array $body = null, array $headers = []): array
    {
        if ($this->delegationToken !== null) {
            // A grant is valid only on its own company's routes and never on grant management; say so
            // here instead of sending the token somewhere it can only be refused.
            if (preg_match('#^/companies/([0-9]+)/(.*)$#', $path, $m) !== 1) {
                throw new \LogicException('A Delegation token is valid only on /companies/{cmp}/… routes, not on ' . $path . '.');
            }
            if ($this->delegationCmp !== null && $m[1] !== $this->delegationCmp) {
                throw new \LogicException('This grant is bound to company ' . $this->delegationCmp . ', not ' . $m[1] . '.');
            }
            if (str_starts_with($m[2], 'delegations')) {
                throw new \LogicException('A delegated client cannot manage grants.');
            }
        }

        $url = $this->baseUrl . $path . ($query !== [] ? '?' . http_build_query($query, '', '&', PHP_QUERY_RFC3986) : '');

        $lines = ['Accept: application/json', 'User-Agent: ' . ($this->options['userAgent'] ?? 'aicountly-contacts-client/' . self::VERSION)];
        if ($this->delegationToken !== null) {
            $lines[] = 'Authorization: Delegation ' . $this->delegationToken;
        } elseif ($this->sesKey !== null) {
            $lines[] = 'Authorization: Bearer ' . $this->sesKey;
        }
        if ($this->serviceProduct !== null && $this->serviceKey !== null) {
            $lines[] = 'X-AIC-Service: ' . $this->serviceProduct;
            $lines[] = 'X-AIC-Service-Key: ' . $this->serviceKey;
        }
        foreach ($headers as $k => $v) {
            $lines[] = $k . ': ' . $v;
        }
        $payload = null;
        if ($body !== null) {
            $lines[] = 'Content-Type: application/json';
            $payload = json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        }

        [$status, $respHeaders, $raw] = $this->send($method, $url, $lines, $payload);

        $decoded = $raw === '' ? null : json_decode($raw, true);
        $json    = is_array($decoded) ? $decoded : [];

        if ($status >= 200 && $status < 300) {
            // A 2xx whose body is not JSON (a maintenance, anti-bot or login page served with a 200)
            // is not an answer from Contacts: report it as unavailable, never as "no matches" or
            // "no contact". Only 204/205 are allowed to be empty.
            if ($status !== 204 && $status !== 205 && ! is_array($decoded)) {
                throw new ContactsUnavailableException(
                    502,
                    'unreadable_response',
                    'Contacts answered with a body that is not JSON.',
                    ['httpStatus' => $status]
                );
            }

            return ['status' => $status, 'headers' => $respHeaders, 'body' => $json];
        }

        throw self::toException($status, $respHeaders, $json);
    }

    /**
     * @param array<string,string> $headers
     * @param array<string,mixed>  $json
     */
    private static function toException(int $status, array $headers, array $json): ContactsApiException
    {
        $err     = is_array($json['error'] ?? null) ? $json['error'] : [];
        $code    = (string) ($err['code'] ?? (is_string($json['error'] ?? null) ? $json['error'] : ''));
        $message = (string) ($err['message'] ?? $json['message'] ?? ('HTTP ' . $status));
        $details = is_array($err['details'] ?? null) ? $err['details'] : [];

        if (in_array($status, [0, 502, 503, 504], true)) {
            $e = new ContactsUnavailableException($status, $code !== '' ? $code : 'service_unavailable', $message !== '' ? $message : 'Contacts is unavailable', $details);
            $ra = $headers['retry-after'] ?? null;
            $e->retryAfterSeconds = $ra !== null && ctype_digit($ra) ? (int) $ra : null;

            return $e;
        }

        return match (true) {
            $status === 401 && $code === 'delegation_invalid' => new ContactsDelegationInvalidException(401, $code, $message, $details),
            $status === 401 => new ContactsUnauthorizedException(401, $code !== '' ? $code : 'unauthorized', $message, $details),
            $status === 403 => new ContactsForbiddenException(403, $code !== '' ? $code : 'forbidden', $message, $details),
            $status === 409 && $code === 'contact_merged' => new ContactMergedException(409, $code, $message, $details),
            $status === 412 => new ContactsPreconditionFailedException(412, $code !== '' ? $code : 'precondition_failed', $message, $details),
            $status === 400 => new ContactsValidationException(400, $code !== '' ? $code : 'validation_failed', $message, $details),
            $status === 404 => new ContactsApiException(404, $code !== '' ? $code : 'not_found', $message, $details),
            default => new ContactsApiException($status, $code !== '' ? $code : 'http_' . $status, $message, $details),
        };
    }

    /**
     * @param list<string> $headerLines
     *
     * @return array{0: int, 1: array<string,string>, 2: string}
     */
    private function send(string $method, string $url, array $headerLines, ?string $payload): array
    {
        if ($this->transport !== null) {
            return ($this->transport)($method, $url, $headerLines, $payload);
        }

        $respHeaders = [];
        $ch          = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST  => $method,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTPHEADER     => $headerLines,
            CURLOPT_TIMEOUT        => (int) ($this->options['timeout'] ?? 15),
            CURLOPT_CONNECTTIMEOUT => (int) ($this->options['connectTimeout'] ?? 5),
            CURLOPT_HEADERFUNCTION => static function ($ch, string $line) use (&$respHeaders): int {
                if (str_contains($line, ':')) {
                    [$k, $v]                            = explode(':', $line, 2);
                    $respHeaders[strtolower(trim($k))] = trim($v);
                }

                return strlen($line);
            },
        ]);
        if ($payload !== null) {
            curl_setopt($ch, CURLOPT_POSTFIELDS, $payload);
        }
        $raw    = curl_exec($ch);
        $status = $raw === false ? 0 : (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);

        return [$status, $respHeaders, $raw === false ? '' : (string) $raw];
    }

    private static function uuid4(): string
    {
        $b    = random_bytes(16);
        $b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
        $b[8] = chr((ord($b[8]) & 0x3f) | 0x80);

        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }
}
