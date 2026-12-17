<?php

declare(strict_types=1);

namespace Tests\Network;

use Aicountly\Ice\Topology;
use App\Domain\Audit\EventType;
use CodeIgniter\Test\FeatureTestTrait;
use Config\Remote as RemoteConfig;
use Tests\Support\DeviceApiRequests;
use Tests\Support\RemoteTestCase;

/**
 * Connection check (Remote 2.3.0) over HTTP.
 *
 * What these pin: every servable relay region comes back on its own, with all of its transports and a
 * short-lived credential bound to `check-<person>`; a disabled node and the shared secret never do;
 * results are an allow-list (nothing else is kept, a node that does not exist is refused); each person
 * sees only their own checks; and a check is audited without an address.
 *
 * @internal
 */
final class ConnectionCheckApiTest extends RemoteTestCase
{
    use FeatureTestTrait;
    use DeviceApiRequests;

    private const SECRET = 'coturn-shared-secret-for-tests';

    protected function setUp(): void
    {
        parent::setUp();

        $env = [
            'WEBRTC_TURN_NODES'              => 'mum,ncr,old',
            'WEBRTC_TURN_STATIC_AUTH_SECRET' => self::SECRET,
            'WEBRTC_TURN_NODE_MUM_HOST'      => 'turn-mum.aicountly.com',
            'WEBRTC_TURN_NODE_MUM_STATUS'    => 'active',
            'WEBRTC_TURN_NODE_MUM_REGION'    => 'in-west',
            'WEBRTC_TURN_NODE_MUM_LABEL'     => 'Mumbai',
            'WEBRTC_TURN_NODE_MUM_TLS_PORT'  => '443',
            'WEBRTC_TURN_NODE_NCR_HOST'      => 'turn-ncr.aicountly.com',
            'WEBRTC_TURN_NODE_NCR_STATUS'    => 'active',
            'WEBRTC_TURN_NODE_NCR_REGION'    => 'in-north',
            'WEBRTC_TURN_NODE_NCR_LABEL'     => 'Greater Noida',
            'WEBRTC_TURN_NODE_NCR_TLS_PORT'  => '443',
            'WEBRTC_TURN_NODE_OLD_HOST'      => 'turn-old.aicountly.com',
            'WEBRTC_TURN_NODE_OLD_STATUS'    => 'disabled',
        ];

        $this->configureRemote(static function (RemoteConfig $config) use ($env): void {
            $config->turnTopology   = Topology::fromEnvironment(static fn (string $k): ?string => $env[$k] ?? null, ['stunUrls' => []]);
            $config->turnHealthFile = WRITEPATH . 'ice/test-' . bin2hex(random_bytes(4)) . '.json';
        });
    }

    /** @return array<string, mixed> */
    private function checkResult(string $grade = 'GOOD'): array
    {
        return [
            'platform'      => 'desktop-windows',
            'appVersion'    => '2.3.0',
            'grade'         => $grade,
            'preferredNode' => 'mum',
            'nodes'         => [
                ['id' => 'mum', 'reachable' => true, 'transport' => 'udp', 'grade' => 'EXCELLENT', 'setupMs' => 420, 'rttMs' => 18, 'jitterMs' => 3, 'lossPct' => 0.0, 'downKbps' => 9200, 'upKbps' => 8800],
                ['id' => 'ncr', 'reachable' => true, 'transport' => 'tls', 'grade' => 'FAIR', 'setupMs' => 910, 'rttMs' => 61, 'jitterMs' => 12, 'lossPct' => 1.5, 'downKbps' => 3100, 'upKbps' => 2900],
            ],
        ];
    }

    public function testEveryServableRegionComesBackOnItsOwnWithAShortLivedCredential(): void
    {
        $meera = $this->makeIdentity('Meera');
        $grant = $this->dataOf($this->postJson($this->asPerson($meera), 'connection-check/ice', []));

        $this->assertSame('aicountly.connection-check/1', $grant['contract']);
        $this->assertSame(300, $grant['expiresIn']);
        $this->assertEqualsCanonicalizing(['mum', 'ncr'], array_column($grant['nodes'], 'id'), 'the disabled node is never offered');

        foreach ($grant['nodes'] as $node) {
            $server = $node['iceServers'][0];
            $this->assertCount(3, $server['urls'], 'UDP, TCP and TLS, so each can be measured');
            $this->assertStringContainsString(':check-' . $meera->uuid, $server['username']);
            $this->assertNotSame('', $server['credential']);
        }
        $this->assertSame(1, count(array_filter($grant['nodes'], static fn (array $n): bool => $n['preferred'])));
        $this->assertStringNotContainsString(self::SECRET, json_encode($grant));
    }

    public function testResultsAreKeptForTheirOwnerOnlyAndAudited(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');

        $kept = $this->dataOf($this->postJson($this->asPerson($meera), 'connection-check/results', $this->checkResult() + [
            'candidate' => 'candidate:1 1 udp 2122260223 192.168.1.4 54321 typ host',
            'ip'        => '203.0.113.7',
        ]), 201);

        $this->assertSame('GOOD', $kept['grade']);
        $this->assertSame(18, $kept['nodes'][0]['rttMs']);
        $this->assertSame(1.5, $kept['nodes'][1]['lossPct']);
        $stored = json_encode($this->db->table('remote_connection_checks')->get()->getResultArray());
        $this->assertStringNotContainsString('192.168.1.4', (string) $stored, 'nothing outside the allow-list is kept');
        $this->assertStringNotContainsString('203.0.113.7', (string) $stored);

        $this->assertCount(1, $this->dataOf($this->getJson($this->asPerson($meera), 'connection-check/history'))['checks']);
        $this->assertCount(0, $this->dataOf($this->getJson($this->asPerson($arjun), 'connection-check/history'))['checks']);

        $this->assertSame(1, $this->db->table('remote_audit_logs')->where('event', EventType::CONNECTION_CHECK_RECORDED)->countAllResults());
    }

    public function testAMalformedResultIsRefused(): void
    {
        $meera = $this->makeIdentity('Meera');

        $unknownNode = $this->checkResult();
        $unknownNode['nodes'][0]['id'] = 'xyz';
        $this->errorOf($this->postJson($this->asPerson($meera), 'connection-check/results', $unknownNode), 400);

        $badGrade = $this->checkResult('SUPERB');
        $this->errorOf($this->postJson($this->asPerson($meera), 'connection-check/results', $badGrade), 400);

        $badTransport = $this->checkResult();
        $badTransport['nodes'][0]['transport'] = 'carrier-pigeon';
        $this->errorOf($this->postJson($this->asPerson($meera), 'connection-check/results', $badTransport), 400);

        $this->assertSame(0, $this->db->table('remote_connection_checks')->countAllResults());
    }

    public function testFiguresAreClamped(): void
    {
        $meera  = $this->makeIdentity('Meera');
        $result = $this->checkResult();
        $result['nodes'][0]['rttMs']   = 999999;
        $result['nodes'][0]['lossPct'] = 400;

        $kept = $this->dataOf($this->postJson($this->asPerson($meera), 'connection-check/results', $result), 201);

        $this->assertSame(10000, $kept['nodes'][0]['rttMs']);
        $this->assertEquals(100, $kept['nodes'][0]['lossPct']);
    }
}
