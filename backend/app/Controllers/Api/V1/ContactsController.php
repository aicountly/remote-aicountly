<?php

declare(strict_types=1);

namespace App\Controllers\Api\V1;

use App\Controllers\BaseApiController;
use App\Domain\Contacts\RemoteContactService;
use CodeIgniter\HTTP\ResponseInterface;
use Config\Services;

/**
 * Contacts in AICOUNTLY Remote, for a signed-in person.
 *
 * The contacts are AICOUNTLY Contacts' own, read and changed with the caller's
 * session; Remote stores none. Guests and devices have no such session, so every route
 * here is `api-auth`. Every decision is in {@see RemoteContactService}.
 */
class ContactsController extends BaseApiController
{
    /** `GET /v1/remote/contacts?q=&page=&perPage=` */
    public function index(): ResponseInterface
    {
        $search  = $this->request->getGet('q');
        $page    = $this->request->getGet('page');
        $perPage = $this->request->getGet('perPage');

        $result = Services::remoteContacts()->listFor(
            $this->identity(),
            $this->context()->sesKey(),
            is_string($search) ? $search : '',
            is_numeric($page) ? (int) $page : 1,
            is_numeric($perPage) ? (int) $perPage : RemoteContactService::DEFAULT_PAGE_SIZE,
        );

        return $this->ok(['contacts' => $result['contacts']], $result['meta']);
    }

    /**
     * `GET /v1/remote/contacts/{contactId}/computers`
     *
     * The contact's computers the caller may ask, or an empty list with a
     * `reason` — connecting is then by the Remote ID they tell you.
     */
    public function computers(string $contactId): ResponseInterface
    {
        return $this->ok(Services::remoteContacts()->computersFor($this->identity(), $this->context()->sesKey(), $contactId));
    }

    /**
     * `POST /v1/remote/contacts/{contactId}/computers/remove` `{remoteIds: []}`
     *
     * Takes those computers off the caller's own list for this contact. They are the other person's
     * computers: nothing about them changes, and nobody else's list does.
     */
    public function removeComputers(string $contactId): ResponseInterface
    {
        return $this->setComputersRemoved($contactId, true);
    }

    /** `POST /v1/remote/contacts/{contactId}/computers/restore` `{remoteIds: []}` — puts them back on the caller's list. */
    public function restoreComputers(string $contactId): ResponseInterface
    {
        return $this->setComputersRemoved($contactId, false);
    }

    /** `GET /v1/remote/contacts/{contactId}` — the contact's card, read from Contacts now. */
    public function show(string $contactId): ResponseInterface
    {
        return $this->ok(Services::remoteContacts()->cardFor($this->identity(), $this->context()->sesKey(), $contactId));
    }

    /**
     * `PATCH /v1/remote/contacts/{contactId}` `{displayName?, organisationName?, emails?, phones?, note?, expectedVersion?}`
     *
     * The change is made in AICOUNTLY Contacts, as the caller. Remote has no copy to change.
     */
    public function update(string $contactId): ResponseInterface
    {
        return $this->ok(Services::remoteContacts()->update($this->identity(), $this->context()->sesKey(), $contactId, $this->body()));
    }

    /** `POST /v1/remote/contacts/merge` `{into, from}` — `from` is merged into `into`, in AICOUNTLY Contacts. */
    public function merge(): ResponseInterface
    {
        $body = $this->body();

        return $this->ok(Services::remoteContacts()->merge(
            $this->identity(),
            $this->context()->sesKey(),
            $body['into'] ?? null,
            $body['from'] ?? null,
        ));
    }

    /** `POST /v1/remote/contacts/sync` — add the people from recent sessions to the caller's Contacts, once each. */
    public function sync(): ResponseInterface
    {
        return $this->ok(Services::remoteContacts()->sync($this->identity(), $this->context()->sesKey()));
    }

    private function setComputersRemoved(string $contactId, bool $removed): ResponseInterface
    {
        $remoteIds = $this->body()['remoteIds'] ?? null;

        return $this->ok(Services::remoteContacts()->setComputersRemoved(
            $this->identity(),
            $this->context()->sesKey(),
            $contactId,
            is_array($remoteIds) ? array_values($remoteIds) : [],
            $removed,
        ));
    }}
