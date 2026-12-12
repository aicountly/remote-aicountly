<?php

declare(strict_types=1);

namespace App\Controllers\Api\V1;

use App\Controllers\BaseApiController;
use App\Domain\Support\ApiException;
use App\Domain\Support\Presenter;
use CodeIgniter\HTTP\ResponseInterface;
use Config\Services;

/**
 * Device-code sign-in (docs/desktop/DEVICE_ENROLMENT.md).
 *
 * `start` and `poll` are called by the desktop agent, which at this point in
 * the flow holds no credential of any kind — that is the problem this exists
 * to solve. They are unauthenticated by design, exactly like
 * {@see DeviceAgentController::challenge()}: the long, unguessable `deviceCode`
 * each returns is the proof, not a header.
 *
 * `confirm` and `deny` are called by the *browser*, from a page the person is
 * already signed in to AICOUNTLY on — ordinary `api-auth`, nothing new.
 */
class DesktopSignInController extends BaseApiController
{
    /** `POST /desktop-signin/start` */
    public function start(): ResponseInterface
    {
        $body = $this->body();

        $input = [
            'deviceName'      => $this->requiredString($body, 'deviceName', 160),
            'publicKey'       => $this->requiredString($body, 'publicKey', 512),
            'deviceType'      => $this->optionalString($body, 'deviceType', 24),
            'operatingSystem' => $this->optionalString($body, 'operatingSystem', 60),
            'osVersion'       => $this->optionalString($body, 'osVersion', 60),
            'architecture'    => $this->optionalString($body, 'architecture', 16),
            'hostname'        => $this->optionalString($body, 'hostname', 160),
            'agentVersion'    => $this->optionalString($body, 'agentVersion', 32),
            'machineId'       => $this->optionalString($body, 'machineId', 64),
            'capabilities'    => is_array($body['capabilities'] ?? null) ? $body['capabilities'] : [],
        ];

        return $this->created(
            Services::desktopSignInService()->start($input, $this->clientIp()),
        );
    }

    /** `POST /desktop-signin/poll` */
    public function poll(): ResponseInterface
    {
        $deviceCode = $this->requiredString($this->body(), 'deviceCode', 64);

        $outcome = Services::desktopSignInService()->poll($deviceCode);

        // The service works in the raw storage shape, like every other
        // domain service; presenting it — camelCase, the fingerprint
        // formatted for a person to read — is the controller's job, exactly
        // as DeviceController::enrol() does for the same device row.
        if (isset($outcome['device'])) {
            $outcome['device'] = Presenter::device($outcome['device']);
        }

        return $this->ok($outcome);
    }

    /** `POST /desktop-signin/confirm` */
    /**
     * `GET /desktop-signin/pending?userCode=XXXX-XXXX`
     *
     * What the confirmation screen must show before it offers a button: which machine is
     * asking, what it runs, and the address it asked from. The agent's own self-reported
     * description plus the request IP — nothing about the account, because nothing is
     * attached to the code until someone confirms it.
     */
    public function pending(): ResponseInterface
    {
        $userCode = $this->request->getGet('userCode');

        return $this->ok(Services::desktopSignInService()->pendingByUserCode(
            $this->identity(),
            is_string($userCode) ? $userCode : '',
        ))->setHeader('Cache-Control', 'no-store');
    }

    public function confirm(): ResponseInterface
    {
        $body      = $this->body();
        $companyId = $this->optionalInt($body, 'companyId');

        // Absent means the person is registering their own computer, which is
        // the ordinary case and needs no organisation at all.
        if ($companyId !== null && $companyId <= 0) {
            throw ApiException::badRequest('COMPANY_INVALID', 'That is not an organisation this device can be registered in.');
        }

        // The page's own AICOUNTLY sign-in, so the desktop application's
        // embedded portal is signed in too (docs/desktop/PORTAL.md). Optional:
        // without it the computer is still registered.
        $portalToken = is_string($body['portalToken'] ?? null) ? $body['portalToken'] : null;

        return $this->ok(Services::desktopSignInService()->confirmByUserCode(
            $this->identity(),
            $this->requiredString($body, 'userCode', 16),
            $companyId,
            $this->clientIp(),
            $portalToken,
        ));
    }

    /**
     * `POST /desktop-signin/handoff`
     *
     * The desktop agent redeeming the one-time code its poll was given, for the
     * sign-in the confirming page handed over. The answer is the confirming
     * person's estate-wide `auth_token`, so it is answered with
     * `Cache-Control: no-store` and the code is not accepted as sufficient
     * proof on its own: the caller presents its device credential and the
     * hand-off is opened only for the machine it was issued to.
     *
     * The credential is optional at the filter, not in the service — an agent
     * installed before this release redeems with the code alone, which
     * {@see \App\Domain\Device\DesktopSignInService::assertMayRedeem()} allows,
     * logs, and stops allowing on a dated sunset.
     */
    public function handoff(): ResponseInterface
    {
        $code = $this->requiredString($this->body(), 'code', 64);

        return $this
            ->ok([
                'authToken' => Services::desktopSignInService()->redeemHandoff(
                    $code,
                    $this->context()->device(),
                ),
            ])
            ->setHeader('Cache-Control', 'no-store');
    }

    /** `POST /desktop-signin/deny` */
    public function deny(): ResponseInterface
    {
        $userCode = $this->requiredString($this->body(), 'userCode', 16);

        return $this->ok(Services::desktopSignInService()->denyByUserCode($this->identity(), $userCode));
    }
}
