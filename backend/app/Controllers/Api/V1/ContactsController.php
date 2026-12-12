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
 * The contacts are AICOUNTLY Contacts' own, read with the caller's session;
 * Remote stores none. Guests and devices have no such session, so every route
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

    /** `POST /v1/remote/contacts/sync` — add the people from recent sessions to the caller's Contacts, once each. */
    public function sync(): ResponseInterface
    {
        return $this->ok(Services::remoteContacts()->sync($this->identity(), $this->context()->sesKey()));
    }
}
