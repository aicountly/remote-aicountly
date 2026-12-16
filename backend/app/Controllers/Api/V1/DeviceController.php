<?php

declare(strict_types=1);

namespace App\Controllers\Api\V1;

use App\Controllers\BaseApiController;
use App\Domain\Device\DeviceHistory;
use App\Domain\Device\DeviceService;
use App\Domain\Policy\PermissionCatalog;
use App\Domain\Support\ApiException;
use App\Domain\Support\Presenter;
use CodeIgniter\HTTP\ResponseInterface;
use Config\Services;

/**
 * Devices, as seen by a signed-in AICOUNTLY user (§52).
 *
 * Thin, like every other controller here: it reads input, calls
 * {@see DeviceService}, and formats the answer. Every decision — whether this
 * person may enrol into this company, whether they may see this device,
 * whether unattended access may be turned on — is made in the service, where
 * it can be tested without HTTP and cannot be forgotten on one route.
 *
 * The device's own endpoints (presence, its pending sessions, switching its own
 * unattended access off) live in {@see DeviceAgentController}, behind a
 * different filter, because a machine is not a person.
 */
class DeviceController extends BaseApiController
{
    /**
     * `POST /devices/enrol`
     *
     * The agent sends its **public** key. The private half is generated on the
     * machine, protected by the operating system's own key store, and never
     * transmitted — so there is nothing in this request body that would be
     * worth intercepting.
     */
    public function enrol(): ResponseInterface
    {
        $body      = $this->body();
        $companyId = $this->optionalInt($body, 'companyId');

        // Absent means a personal device: the person's own computer, belonging
        // to no organisation. A number that is not a company id is still a
        // mistake worth refusing rather than quietly treating as "personal".
        if ($companyId !== null && $companyId <= 0) {
            throw ApiException::badRequest('COMPANY_INVALID', 'That is not an organisation this device can be registered in.');
        }

        $device = Services::deviceService()->enrol($this->identity(), $companyId, [
            'deviceName'      => $this->requiredString($body, 'deviceName', 160),
            'publicKey'       => $this->requiredString($body, 'publicKey', 512),
            'deviceType'      => $this->optionalString($body, 'deviceType', 24),
            'operatingSystem' => $this->optionalString($body, 'operatingSystem', 60),
            'osVersion'       => $this->optionalString($body, 'osVersion', 60),
            'architecture'    => $this->optionalString($body, 'architecture', 16),
            'hostname'        => $this->optionalString($body, 'hostname', 160),
            'agentVersion'    => $this->optionalString($body, 'agentVersion', 32),
            'machineId'       => $this->optionalString($body, 'machineId', 64),
            // This computer's own credential, when it is registered already and somebody signs in at it.
            'deviceProof'     => $this->optionalString($body, 'deviceProof', 4096),
            'capabilities'    => is_array($body['capabilities'] ?? null) ? $body['capabilities'] : [],
        ]);

        return $this->created([
            'device' => Presenter::device($device, Services::deviceService()->isOnline($device)),
        ]);
    }

    /**
     * `GET /devices[?companyId=]`
     *
     * Without `companyId`, the person's own computers — the ones registered
     * with no organisation, which is the ordinary case and needs none chosen.
     * With it, and `remote.device.manage`, the organisation's devices;
     * without that permission, only the ones this person registered there.
     */
    public function index(): ResponseInterface
    {
        $companyId = $this->request->getGet('companyId');
        if ($companyId !== null && $companyId !== '' && ! is_numeric($companyId)) {
            throw ApiException::badRequest('COMPANY_INVALID', 'That is not an organisation.');
        }
        $companyId = is_numeric($companyId) ? (int) $companyId : null;

        $devices = Services::deviceService();
        $policy  = $this->policyFor($companyId === null ? 'PERSONAL' : 'COMPANY', $companyId);
        $limit   = (int) ($this->request->getGet('limit') ?? 50);
        $offset  = (int) ($this->request->getGet('offset') ?? 0);

        // Remote 2.0: `q` searches name or Remote ID; `linked=1` leaves unlinked computers out.
        $search = $this->request->getGet('q');
        $search = is_string($search) ? $search : null;
        $linked = $this->request->getGet('linked') === '1';

        $page = $companyId === null
            ? $devices->forPerson($this->identity(), $limit, $offset, $search, ! $linked)
            : $devices->forCompany($this->identity(), $companyId, $limit, $offset, $search, ! $linked);

        $includeAudit = $policy->can(PermissionCatalog::AUDIT_VIEW);
        $unattended   = Services::unattendedAccess()->counts(array_map(static fn (array $row) => (int) $row['id'], $page['items']));

        return $this->ok([
            'devices' => array_map(
                static fn (array $row) => Presenter::device($row, $devices->isOnline($row), $includeAudit) + $unattended[(int) $row['id']],
                $page['items'],
            ),
            'canEnrol'  => $policy->can(PermissionCatalog::DEVICE_ENROL),
            // What the page shows its buttons from: "Allow unattended", "Turn off unattended", "Remove".
            // A person's own computers are theirs to manage — DeviceService lets an owner do all three
            // whatever permissions they hold, so that a lost laptop never waits for an administrator —
            // and without an organisation chosen this list is exactly those. Only the organisation's
            // list asks for the permission. Answering from the permission alone told every personal
            // account it could manage nothing, the page offered none of the three, and unattended
            // access could not be switched on from the one place it is switched on.
            'canManage' => $companyId === null || $policy->can(PermissionCatalog::DEVICE_MANAGE),
            'canConnectUnattended' => $policy->allowUnattendedAccess
                && $policy->can(PermissionCatalog::UNATTENDED_ACCESS),
            'policy' => [
                'allowRemoteControl'    => $policy->allowRemoteControl,
                'allowUnattendedAccess' => $policy->allowUnattendedAccess,
                'allowClipboardSync'    => $policy->allowClipboardSync,
                'allowDeviceReboot'     => $policy->allowDeviceReboot,
                'restrictions'          => $policy->restrictions,
            ],
        ], ['total' => $page['total']]);
    }

    /** `GET /devices/{uuid}` */
    public function show(string $uuid): ResponseInterface
    {
        $devices = Services::deviceService();
        $device  = $devices->findForUser($this->identity(), $uuid);
        // Personal scope for a personal device, never "company 0".
        $policy  = Services::policyResolver()->resolveForDevice($this->identity(), $device);

        return $this->ok([
            'device' => Presenter::device(
                $device,
                $devices->isOnline($device),
                $policy->can(PermissionCatalog::AUDIT_VIEW),
            ),
            // The declaration ∧ the organisation's ceiling. This is what a
            // session with this device would actually be able to do, which is
            // not the same thing as what the agent says it can do.
            'effectiveCapabilities' => $devices->effectiveCapabilities($device, $policy),
            'sessions' => array_map(
                static fn (array $row) => Presenter::session($row),
                Services::deviceSessionService()->recentFor($device),
            ),
        ]);
    }

    /**
     * `GET /devices/{uuid}/history[?limit=]` — `{sessions, events}`
     *
     * The same history the desktop app reads about itself, for somebody who
     * may manage this computer: its owner, for a personal one, and nobody else
     * (`findForUser()` answers 404 to anybody else, so the history of a
     * computer that is not yours cannot be told apart from one that does not
     * exist).
     */
    public function history(string $uuid): ResponseInterface
    {
        $device = Services::deviceService()->findForUser($this->identity(), $uuid);

        return $this->ok(Presenter::deviceHistory(
            Services::deviceHistory()->for($device, DeviceHistory::limit($this->request->getGet('limit'))),
        ));
    }

    /** `PATCH /devices/{uuid}` — rename, suspend or resume. */
    public function update(string $uuid): ResponseInterface
    {
        $body = $this->body();

        // Only what was sent. A field that is absent is not a field set to
        // nothing: passing `''` for it made the service read a rename as an
        // invalid status ("Revoking is a separate action") and a suspension as
        // a missing name, so the console's Rename and Suspend — each of which
        // sends its one field — were both refused.
        $input = array_filter([
            'deviceName' => $this->optionalString($body, 'deviceName', 160),
            'status'     => $this->optionalString($body, 'status', 16),
        ], static fn (?string $value): bool => $value !== null);

        // Remote 2.0: the name version the page read, so a rename made elsewhere in the meantime is not
        // silently overwritten (DEVICE_NAME_CHANGED).
        $version = $this->optionalInt($body, 'expectedNameVersion');
        if ($version !== null) {
            $input['expectedNameVersion'] = $version;
        }

        $device = Services::deviceService()->update($this->identity(), $uuid, $input);

        return $this->ok(['device' => Presenter::device($device, Services::deviceService()->isOnline($device))]);
    }

    /**
     * `POST /devices/{uuid}/revoke`
     *
     * Server-side and immediate: the device's next call fails whatever
     * unexpired credential it is holding, because every device-authenticated
     * request re-reads this row.
     */
    public function revoke(string $uuid): ResponseInterface
    {
        $device = Services::deviceService()->revoke(
            $this->identity(),
            $uuid,
            $this->optionalString($this->body(), 'reason', 120),
        );

        return $this->ok(['device' => Presenter::device($device)]);
    }

    /**
     * `POST /devices/{uuid}/unattended/enable`
     *
     * Its own endpoint, its own permission, its own audit event, its own
     * confirmation. Unattended access is never a field inside another call.
     */
    public function enableUnattended(string $uuid): ResponseInterface
    {
        $device = Services::deviceService()->enableUnattended(
            $this->identity(),
            $uuid,
            $this->boolean($this->body(), 'confirm'),
        );

        return $this->ok([
            'device'       => Presenter::device($device, Services::deviceService()->isOnline($device)),
            'deviceInvite' => $this->unattendedNudge($device),
        ]);
    }

    /** `POST /devices/{uuid}/unattended/disable` */
    public function disableUnattended(string $uuid): ResponseInterface
    {
        $device = Services::deviceService()->disableUnattended($this->identity(), $uuid);

        return $this->ok([
            'device'       => Presenter::device($device, Services::deviceService()->isOnline($device)),
            'deviceInvite' => $this->unattendedNudge($device),
        ]);
    }

    /**
     * A short-lived token for the computer's own presence room, so the browser can tell the app there to read
     * `GET /devices/me` now. Without it, the app's Unattended access screen kept saying OFF for up to a minute
     * after it was switched on in the portal (its next poll). The invite authorises nothing, and a signalling
     * service that cannot issue one never stops the switch itself: the poll still brings it.
     *
     * @param array<string, mixed> $device
     *
     * @return array<string, mixed>|null
     */
    private function unattendedNudge(array $device): ?array
    {
        try {
            return Services::devicePresenceService()->inviteToken($this->identity(), $device, 'unattended-' . $device['uuid']);
        } catch (\Throwable $e) {
            log_message('warning', 'Unattended access changed, but the computer could not be told at once: {message}', ['message' => $e->getMessage()]);

            return null;
        }
    }

    /** `GET /devices/{uuid}/unattended/people` — who waits for an answer and who can connect. */
    public function unattendedPeople(string $uuid): ResponseInterface
    {
        return $this->ok(['people' => Services::unattendedAccess()->people($this->identity(), $uuid)]);
    }

    /** `POST /devices/{uuid}/unattended/people/{access}/accept` — `confirm`. First time or renewal. */
    public function acceptUnattended(string $uuid, string $access): ResponseInterface
    {
        return $this->ok(['people' => Services::unattendedAccess()->accept(
            $this->identity(),
            $uuid,
            $access,
            $this->boolean($this->body(), 'confirm'),
        )]);
    }

    /** `POST /devices/{uuid}/unattended/people/{access}/decline` */
    public function declineUnattended(string $uuid, string $access): ResponseInterface
    {
        return $this->ok(['people' => Services::unattendedAccess()->decline($this->identity(), $uuid, $access)]);
    }

    /** `DELETE /devices/{uuid}/unattended/people/{access}` */
    public function removeUnattended(string $uuid, string $access): ResponseInterface
    {
        return $this->ok(['people' => Services::unattendedAccess()->remove($this->identity(), $uuid, $access)]);
    }

    /**
     * `POST /devices/{uuid}/connect` — start an unattended session.
     *
     * Everything this needs to refuse is refused in
     * {@see \App\Domain\Device\DeviceSessionService::startUnattended()}; what
     * comes back is an ordinary session resource, because that is what it is.
     */
    public function connect(string $uuid): ResponseInterface
    {
        $result = Services::deviceSessionService()->startUnattended(
            $this->identity(),
            $uuid,
            $this->optionalString($this->body(), 'issueSummary', 500),
        );

        $participant = $result['participant'];

        return $this->created([
            'session'     => Presenter::session($result['session']),
            'device'      => Presenter::device($result['device'], true),
            'participant' => $participant === [] ? null : Presenter::participant($participant),
            'host'        => $result['hostParticipant'] === []
                ? null
                : Presenter::participant($result['hostParticipant']),
            // A short-lived token for the device's presence room, so the
            // browser can tell the agent to join now rather than waiting for
            // its next poll. It names one room and expires in minutes.
            'deviceInvite' => Services::devicePresenceService()->inviteToken(
                $this->identity(),
                $result['device'],
                (string) $result['session']['uuid'],
            ),
        ]);
    }

    /**
     * `POST /devices/{uuid}/reboot`
     *
     * Restarting somebody's computer is a separately authorised action, not a
     * button that comes free with control (§16). It needs the company switch,
     * the permission, and a live session on that device — so there is no way to
     * power-cycle a machine nobody is connected to.
     */
    public function reboot(string $uuid): ResponseInterface
    {
        $result = Services::devicePresenceService()->requestReboot(
            $this->identity(),
            $uuid,
            $this->optionalString($this->body(), 'sessionUuid', 64),
        );

        return $this->ok($result);
    }
}
