<?php

declare(strict_types=1);

namespace App\Filters;

use CodeIgniter\Filters\FilterInterface;
use CodeIgniter\HTTP\RequestInterface;
use CodeIgniter\HTTP\ResponseInterface;
use Config\Services;

/**
 * Only flow.aicountly.org's server: `X-Flow-Service-Key` must equal `remote.flowServiceKey`.
 *
 * This key is the whole proof that a request comes from AICOUNTLY customer care: whoever Flow lets in may
 * connect to a customer's Support code, and nobody else may. So it is compared in constant time, a
 * deployment without one refuses everything rather than accepting anything, and the answer to a wrong key
 * says nothing about why.
 */
final class FlowServiceKeyFilter implements FilterInterface
{
    public function before(RequestInterface $request, $arguments = null)
    {
        $expected = Services::remoteConfig()->flowServiceKey;
        $given    = trim($request->getHeaderLine('X-Flow-Service-Key'));

        if ($expected === '') {
            return $this->refuse(503, 'FLOW_NOT_CONFIGURED', 'Connecting from AICOUNTLY customer care is not set up on this server.');
        }

        if ($given === '' || ! hash_equals($expected, $given)) {
            return $this->refuse(401, 'FLOW_KEY_INVALID', 'This request is not from AICOUNTLY customer care.');
        }

        return null;
    }

    public function after(RequestInterface $request, ResponseInterface $response, $arguments = null)
    {
        return null;
    }

    private function refuse(int $status, string $code, string $message): ResponseInterface
    {
        return SecurityHeadersFilter::apply(
            service('response')
                ->setStatusCode($status)
                ->setJSON(['error' => ['code' => $code, 'message' => $message]]),
        );
    }
}
