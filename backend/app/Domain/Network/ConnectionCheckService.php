<?php

declare(strict_types=1);

namespace App\Domain\Network;

use App\Domain\Audit\AuditService;
use App\Domain\Audit\EventType;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Signalling\IceConfigService;
use App\Domain\Support\ApiException;
use App\Domain\Support\Clock;
use App\Domain\Support\Ids;
use CodeIgniter\Database\BaseConnection;

/**
 * Connection check (Remote 2.3.0): how well a person's computer reaches each relay region.
 *
 * The app does the measuring, because only it is on the person's network: for each relay node
 * (Mumbai, Greater Noida) it connects two relay-only peers through that node alone and measures the
 * round trip, jitter, packet loss and speed between them (web/src/features/connectionCheck). This
 * service gives it the short-lived credentials to do that ({@see IceConfigService::checkGrant()}) and
 * keeps what it found, so the person and AICOUNTLY support can compare one check with the next.
 *
 * What is kept is allow-listed here, field by field, and clamped: numbers, a transport word, a grade.
 * No address, candidate, SDP or credential is accepted, so none can be stored or logged. A person sees
 * only their own checks, and keeps their last {@see KEEP}.
 */
final class ConnectionCheckService
{
    public const KEEP = 50;

    public const GRADES     = ['EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'FAILED'];
    public const PLATFORMS  = ['web', 'desktop-windows', 'desktop-mac', 'desktop'];
    public const TRANSPORTS = ['udp', 'tcp', 'tls'];

    private const MAX_NODES = 8;

    public function __construct(
        private readonly BaseConnection $db,
        private readonly AuditService $audit,
        private readonly IceConfigService $ice,
    ) {
    }

    /**
     * Credentials for one check, every region on its own.
     *
     * @param array<string, mixed>            $body
     * @param callable(string): (string|null) $header
     * @return array<string, mixed>
     */
    public function grant(RemoteIdentity $identity, array $body, callable $header): array
    {
        $grant = $this->ice->checkGrant($identity->uuid, $body, $header);
        if ($grant['nodes'] === []) {
            throw ApiException::unavailable(
                'RELAY_NOT_CONFIGURED',
                'The connection check needs AICOUNTLY Remote’s relays, and none is available just now. Please try again later.',
            );
        }

        return $grant;
    }

    /**
     * Keep one check's results.
     *
     * @param array<string, mixed> $body
     * @return array<string, mixed> the check, as {@see present()} shows it
     */
    public function record(RemoteIdentity $identity, array $body): array
    {
        $clean = $this->clean($body);
        $uuid  = Ids::uuid4();

        $this->db->table('remote_connection_checks')->insert([
            'uuid'           => $uuid,
            'user_id'        => $identity->id,
            'platform'       => $clean['platform'],
            'app_version'    => $clean['appVersion'],
            'grade'          => $clean['grade'],
            'preferred_node' => $clean['preferredNode'],
            'results'        => json_encode(['nodes' => $clean['nodes']], JSON_UNESCAPED_SLASHES),
            'created_at'     => Clock::now(),
        ]);

        // Only the newest KEEP of a person's checks are kept.
        $this->db->query(
            'DELETE FROM remote_connection_checks WHERE user_id = ? AND id NOT IN '
            . '(SELECT id FROM remote_connection_checks WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ' . self::KEEP . ')',
            [$identity->id, $identity->id],
        );

        $this->audit->recordAudit(
            EventType::CONNECTION_CHECK_RECORDED,
            $identity->id,
            'USER',
            metadata: [
                'grade'    => $clean['grade'],
                'platform' => $clean['platform'],
                'nodes'    => array_map(static fn (array $n): array => [
                    'id'     => $n['id'],
                    'grade'  => $n['grade'],
                    'rttMs'  => $n['rttMs'],
                    'lossPct' => $n['lossPct'],
                ], $clean['nodes']),
            ],
            entity: ['type' => 'account', 'id' => $identity->uuid, 'label' => $identity->displayName],
            summary: 'Ran a connection check: ' . strtolower($clean['grade']),
        );

        return $this->present($this->db->table('remote_connection_checks')->where('uuid', $uuid)->get()->getRowArray() ?? []);
    }

    /**
     * The person's own checks, newest first.
     *
     * @return list<array<string, mixed>>
     */
    public function history(RemoteIdentity $identity, int $limit = 10): array
    {
        $rows = $this->db->table('remote_connection_checks')
            ->where('user_id', $identity->id)
            ->orderBy('created_at', 'DESC')
            ->orderBy('id', 'DESC')
            ->limit(max(1, min(self::KEEP, $limit)))
            ->get()
            ->getResultArray();

        return array_map(fn (array $row): array => $this->present($row), $rows);
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    public function present(array $row): array
    {
        $results = json_decode((string) ($row['results'] ?? '{}'), true);

        return [
            'uuid'          => (string) ($row['uuid'] ?? ''),
            'platform'      => (string) ($row['platform'] ?? ''),
            'appVersion'    => $row['app_version'] ?? null,
            'grade'         => (string) ($row['grade'] ?? ''),
            'preferredNode' => $row['preferred_node'] ?? null,
            'nodes'         => is_array($results['nodes'] ?? null) ? $results['nodes'] : [],
            'createdAt'     => Clock::iso($row['created_at'] ?? null),
        ];
    }

    /**
     * The allow-list. Anything not named here is dropped; anything named but malformed is refused.
     *
     * @param array<string, mixed> $body
     * @return array{platform: string, appVersion: ?string, grade: string, preferredNode: ?string, nodes: list<array<string, mixed>>}
     */
    public function clean(array $body): array
    {
        $platform = is_string($body['platform'] ?? null) ? $body['platform'] : '';
        if (! in_array($platform, self::PLATFORMS, true)) {
            throw self::invalid('platform', 'One of: ' . implode(', ', self::PLATFORMS) . '.');
        }

        $grade = is_string($body['grade'] ?? null) ? strtoupper($body['grade']) : '';
        if (! in_array($grade, self::GRADES, true)) {
            throw self::invalid('grade', 'One of: ' . implode(', ', self::GRADES) . '.');
        }

        $version = $body['appVersion'] ?? null;
        if ($version !== null && (! is_string($version) || preg_match('/^[0-9A-Za-z.+-]{1,32}$/', $version) !== 1)) {
            throw self::invalid('appVersion', 'A version such as 2.3.0.');
        }

        $known = [];
        foreach ($this->ice->topology()->nodes() as $node) {
            $known[] = $node->id;
        }

        $preferred = $body['preferredNode'] ?? null;
        if ($preferred !== null && (! is_string($preferred) || ! in_array($preferred, $known, true))) {
            throw self::invalid('preferredNode', 'A relay node id.');
        }

        $rawNodes = $body['nodes'] ?? null;
        if (! is_array($rawNodes) || $rawNodes === [] || ! array_is_list($rawNodes) || count($rawNodes) > self::MAX_NODES) {
            throw self::invalid('nodes', 'One result for each relay node checked.');
        }

        $nodes = [];
        $seen  = [];
        foreach ($rawNodes as $i => $raw) {
            if (! is_array($raw) || ! is_string($raw['id'] ?? null) || ! in_array($raw['id'], $known, true) || isset($seen[$raw['id']])) {
                throw self::invalid("nodes.{$i}.id", 'A relay node id, once.');
            }
            $seen[$raw['id']] = true;

            $nodeGrade = is_string($raw['grade'] ?? null) ? strtoupper($raw['grade']) : '';
            if (! in_array($nodeGrade, self::GRADES, true)) {
                throw self::invalid("nodes.{$i}.grade", 'One of: ' . implode(', ', self::GRADES) . '.');
            }

            $transport = $raw['transport'] ?? null;
            if ($transport !== null && (! is_string($transport) || ! in_array($transport, self::TRANSPORTS, true))) {
                throw self::invalid("nodes.{$i}.transport", 'udp, tcp or tls.');
            }

            $nodes[] = [
                'id'          => $raw['id'],
                'reachable'   => ($raw['reachable'] ?? false) === true,
                'transport'   => $transport,
                'grade'       => $nodeGrade,
                'setupMs'     => self::number($raw['setupMs'] ?? null, 0, 60000),
                'rttMs'       => self::number($raw['rttMs'] ?? null, 0, 10000),
                'jitterMs'    => self::number($raw['jitterMs'] ?? null, 0, 10000),
                'lossPct'     => self::number($raw['lossPct'] ?? null, 0, 100, 1),
                'downKbps'    => self::number($raw['downKbps'] ?? null, 0, 10_000_000),
                'upKbps'      => self::number($raw['upKbps'] ?? null, 0, 10_000_000),
            ];
        }

        return [
            'platform'      => $platform,
            'appVersion'    => $version,
            'grade'         => $grade,
            'preferredNode' => $preferred,
            'nodes'         => $nodes,
        ];
    }

    /** A finite number clamped to a range, or null; `$decimals` places kept. */
    private static function number(mixed $value, float $min, float $max, int $decimals = 0): int|float|null
    {
        if (! is_int($value) && ! is_float($value)) {
            return null;
        }
        if (! is_finite((float) $value)) {
            return null;
        }
        $clamped = max($min, min($max, (float) $value));

        return $decimals === 0 ? (int) round($clamped) : round($clamped, $decimals);
    }

    private static function invalid(string $field, string $hint): ApiException
    {
        return ApiException::badRequest('VALIDATION_FAILED', 'The connection check result could not be read.', [
            'fields' => [$field => $hint],
        ]);
    }
}
