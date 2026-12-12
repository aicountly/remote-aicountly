<?php

declare(strict_types=1);

namespace App\Controllers\Api\V1;

use App\Controllers\BaseApiController;
use App\Domain\Support\Presenter;
use CodeIgniter\HTTP\ResponseInterface;
use Config\Services;

/**
 * Remote 2.0, for a signed-in person: connect to a computer by its Remote ID,
 * withdraw a request, and keep favourites. docs/remote-2.0/CONTRACTS.md.
 *
 * Every decision is in {@see \App\Domain\Access\RemoteAccessService} and
 * {@see \App\Domain\Access\FavouriteService}.
 */
class AccessController extends BaseApiController
{
    /**
     * `POST /v1/remote/connect`
     *
     * Body: `remoteId` (spaces or dashes fine), `mode` CONTROL|VIEW (default VIEW — asking to watch is not
     * asking to control), optional `temporaryPassword`, or the `unattendedKey` an accepted request left here.
     */
    public function connect(): ResponseInterface
    {
        $body   = $this->body();
        $mode   = $this->enum($body, 'mode', ['CONTROL', 'VIEW'], 'VIEW');
        $result = Services::remoteAccess()->request(
            $this->identity(),
            (string) ($body['remoteId'] ?? ''),
            $mode === 'CONTROL',
            isset($body['temporaryPassword']) && is_string($body['temporaryPassword']) ? $body['temporaryPassword'] : null,
            isset($body['unattendedKey']) && is_string($body['unattendedKey']) ? $body['unattendedKey'] : null,
        );

        $session = $result['session'];
        $device  = Services::deviceService()->findById((int) $session['device_id']);

        return $this->created([
            'session'          => Presenter::session($session),
            'participant'      => $result['participant'] === [] ? null : Presenter::participant($result['participant']),
            'controlAvailable' => $result['controlAvailable'],
            // Tells the computer to look now instead of at its next poll; names one presence room, expires in minutes.
            'deviceInvite'     => $device === null ? null : Services::devicePresenceService()->inviteToken(
                $this->identity(),
                $device,
                (string) $session['uuid'],
            ),
        ]);
    }

    /** `GET /v1/remote/unattended-access` — what the caller has asked for and been given. */
    public function unattendedAccess(): ResponseInterface
    {
        return $this->ok(['access' => Services::unattendedAccess()->mine($this->identity())]);
    }

    /** `POST /v1/remote/unattended-access` — `remoteId`, and the `key` held already when renewing. */
    public function askUnattendedAccess(): ResponseInterface
    {
        $body = $this->body();

        return $this->created(Services::unattendedAccess()->ask(
            $this->identity(),
            (string) ($body['remoteId'] ?? ''),
            isset($body['key']) && is_string($body['key']) ? $body['key'] : null,
        ));
    }

    /** `DELETE /v1/remote/unattended-access/{uuid}` — give it up, or take the request back. */
    public function giveUpUnattendedAccess(string $uuid): ResponseInterface
    {
        Services::unattendedAccess()->giveUp($this->identity(), $uuid);

        return $this->ok(['ended' => true]);
    }

    /** `POST /v1/remote/connect/{sessionUuid}/cancel` */
    public function cancel(string $sessionUuid): ResponseInterface
    {
        $session = Services::remoteAccess()->cancel($this->identity(), $sessionUuid);

        return $this->ok(['session' => Presenter::session($session)]);
    }

    /** `GET /v1/remote/favourites` */
    public function favourites(): ResponseInterface
    {
        return $this->ok(['favourites' => Services::favourites()->listFor($this->identity())]);
    }

    /** `POST /v1/remote/favourites` — `remoteId`, optional `label`, `pinned`, `unattended`. Saving the same ID again updates it. */
    public function saveFavourite(): ResponseInterface
    {
        return $this->created(['favourite' => Services::favourites()->save($this->identity(), $this->body())]);
    }

    /** `PATCH /v1/remote/favourites/{uuid}` — `label` and/or `pinned`. */
    public function updateFavourite(string $uuid): ResponseInterface
    {
        return $this->ok(['favourite' => Services::favourites()->update($this->identity(), $uuid, $this->body())]);
    }

    /** `DELETE /v1/remote/favourites/{uuid}` — removes the label only; nothing is unlinked or revoked. */
    public function removeFavourite(string $uuid): ResponseInterface
    {
        Services::favourites()->remove($this->identity(), $uuid);

        return $this->noContent();
    }
}
