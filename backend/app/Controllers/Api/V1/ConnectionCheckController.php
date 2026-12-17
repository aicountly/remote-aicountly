<?php

declare(strict_types=1);

namespace App\Controllers\Api\V1;

use App\Controllers\BaseApiController;
use CodeIgniter\HTTP\ResponseInterface;
use Config\Services;

/**
 * `v1/remote/connection-check` — the signed-in person's connection check (Remote 2.3.0).
 *
 * Thin: what is issued and what is kept is decided in
 * {@see \App\Domain\Network\ConnectionCheckService}. Each route acts on the caller alone.
 */
class ConnectionCheckController extends BaseApiController
{
    /** `POST connection-check/ice` `{region?}` → short-lived credentials for every relay region, each on its own. */
    public function ice(): ResponseInterface
    {
        return $this->ok(Services::connectionChecks()->grant(
            $this->identity(),
            $this->body(),
            fn (string $name): string => $this->request->getHeaderLine($name),
        ));
    }

    /** `POST connection-check/results` → the check as kept. */
    public function results(): ResponseInterface
    {
        return $this->created(Services::connectionChecks()->record($this->identity(), $this->body()));
    }

    /** `GET connection-check/history?limit=` → the caller's own checks, newest first. */
    public function history(): ResponseInterface
    {
        $limit = (int) ($this->request->getGet('limit') ?? 10);

        return $this->ok(['checks' => Services::connectionChecks()->history($this->identity(), $limit)]);
    }
}
