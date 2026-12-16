<?php

declare(strict_types=1);

namespace App\Controllers\Api\V1;

use App\Controllers\BaseApiController;
use App\Domain\Support\Presenter;
use CodeIgniter\HTTP\ResponseInterface;
use Config\Services;

/**
 * AICOUNTLY customer care, called by flow.aicountly.org's server (`flow-key`) — see
 * {@see \App\Domain\Session\CustomerCareService}. Nothing here is reachable from a browser: there is no
 * signed-in person, and the key is the whole of the caller's standing.
 *
 * The agent's own address and browser come from Flow, which saw them; this request's own address is
 * Flow's server, which says nothing about who was in the session.
 */
class FlowController extends BaseApiController
{
    /**
     * `POST /flow/join` `{code, agentName, agentEmail?, agentReference?, agentIp?, agentUserAgent?}`
     * → `201 {session, participant, guestToken, roomUrl}`
     *
     * Flow sends the agent's browser to `roomUrl`; the person at the computer admits them.
     */
    public function join(): ResponseInterface
    {
        $body = $this->body();

        $result = Services::customerCareService()->join(
            $this->requiredString($body, 'code', 32),
            [
                'name'      => $this->requiredString($body, 'agentName', 80),
                'email'     => $this->emailOrNull($this->optionalString($body, 'agentEmail', 254)),
                'reference' => $this->optionalString($body, 'agentReference', 64),
                'ip'        => $this->ipOrNull($this->optionalString($body, 'agentIp', 45)),
                'userAgent' => $this->optionalString($body, 'agentUserAgent', 500),
            ],
        );

        return $this->created([
            'session'     => Presenter::session($result['session']),
            'participant' => Presenter::participant($result['participant']),
            'guestToken'  => $result['guestToken'],
            'roomUrl'     => $result['roomUrl'],
        ]);
    }

    /**
     * `POST /flow/share` `{code, agentReference?}` → `{session}`
     *
     * "Help someone": the agent's own code, opened to the customer, who joins it from Remote.
     */
    public function share(): ResponseInterface
    {
        $body = $this->body();

        $session = Services::customerCareService()->share(
            $this->requiredString($body, 'code', 32),
            $this->optionalString($body, 'agentReference', 64),
        );

        return $this->ok(['session' => Presenter::session($session)]);
    }

    private function emailOrNull(?string $email): ?string
    {
        return $email !== null && filter_var($email, FILTER_VALIDATE_EMAIL) !== false ? $email : null;
    }

    private function ipOrNull(?string $ip): ?string
    {
        return $ip !== null && filter_var($ip, FILTER_VALIDATE_IP) !== false ? $ip : null;
    }
}
