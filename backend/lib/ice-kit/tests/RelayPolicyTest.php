<?php

declare(strict_types=1);

namespace Aicountly\Ice\Tests;

use Aicountly\Ice\Topology;

require_once __DIR__ . '/IceKitTestCase.php';

/**
 * WEBRTC_TURN_RELAY_POLICY (1.6.0): `enforce` is a production mode, not a diagnostic. Every connection goes through a
 * relay, so a grant carries no STUN, is always `relay`, and is never downgraded to `all` — not even when there is no
 * relay to offer, because then the right answer is "calls are unavailable", not a direct path.
 */
final class RelayPolicyTest extends IceKitTestCase
{
    public function testTheKitDefaultIsUnchanged(): void
    {
        $topology = $this->topology($this->productionEnv(), ['stunUrls' => ['stun:stun.example:3478']]);
        $grant    = $this->issuer($topology)->issue('p')->toArray();

        $this->assertSame(Topology::RELAY_ALLOW, $topology->relayPolicy);
        $this->assertSame('allow', $grant['relayPolicy']);
        $this->assertSame('all', $grant['iceTransportPolicy']);
        $this->assertSame(['stun:turn-mum.aicountly.com:3478', 'stun:stun.example:3478'], $grant['iceServers'][0]['urls']);
    }

    public function testEnforceIsRelayOnlyAndCarriesNoStun(): void
    {
        $topology = $this->topology($this->productionEnv(['WEBRTC_TURN_RELAY_POLICY' => 'enforce', 'WEBRTC_STUN_URLS' => 'stun:stun.example:3478']));
        $grant    = $this->issuer($topology)->issue('p')->toArray();

        $this->assertTrue($topology->relayOnly());
        $this->assertSame('relay', $grant['iceTransportPolicy']);
        $this->assertSame('enforce', $grant['relayPolicy']);
        $this->assertTrue($grant['relayAvailable']);
        foreach ($grant['iceServers'] as $server) {
            $this->assertArrayHasKey('credential', $server, 'Only TURN servers, each with its credential.');
            foreach ($server['urls'] as $url) {
                $this->assertMatchesRegularExpression('/^turns?:/', $url);
            }
        }
    }

    public function testEnforceWithNoRelayIsNeverDowngradedToDirect(): void
    {
        $grant = $this->issuer($this->topology(
            ['WEBRTC_TURN_RELAY_POLICY' => 'enforce', 'WEBRTC_FORCE_RELAY' => 'false'],
            ['stunUrls' => ['stun:stun.l.google.com:19302']],
        ))->issue('p')->toArray();

        $this->assertFalse($grant['relayAvailable']);
        $this->assertSame('relay', $grant['iceTransportPolicy'], 'Relay-only stays relay-only: the client must refuse, not go direct.');
        $this->assertSame([], $grant['iceServers'], 'No STUN: nothing to connect a call with at all.');
        $this->assertSame('enforce', $grant['relayPolicy']);
    }

    public function testEnforceWhenCapacityDeniesStillOffersNoStun(): void
    {
        $env = $this->activeActiveEnv([
            'WEBRTC_TURN_RELAY_POLICY'                => 'enforce',
            'WEBRTC_TURN_NODE_MUM_MAX_ALLOCATIONS'    => '3',
            'WEBRTC_TURN_NODE_NCR_MAX_ALLOCATIONS'    => '3',
            'WEBRTC_TURN_ADMISSION'                   => 'enforce',
        ]);
        $issuer = $this->bookedIssuer($this->topology($env));

        $last = null;
        for ($i = 0; $i < 6; $i++) {
            $last = $issuer->issue("free-{$i}", ['tier' => 'free', 'sessionRef' => "s{$i}"])->toArray();
        }

        $this->assertSame('denied', $last['admission']['outcome']);
        $this->assertSame([], $last['iceServers']);
        $this->assertSame('relay', $last['iceTransportPolicy']);
    }

    public function testThePolicyCanBeTheProductsDefaultAndTheEnvironmentWins(): void
    {
        $this->assertTrue($this->topology($this->productionEnv(), ['relayPolicy' => 'enforce'])->relayOnly());
        $this->assertFalse($this->topology($this->productionEnv(['WEBRTC_TURN_RELAY_POLICY' => 'allow']), ['relayPolicy' => 'enforce'])->relayOnly());
        $this->assertTrue($this->topology($this->productionEnv(['WEBRTC_TURN_RELAY_POLICY' => ' Enforce ']))->relayOnly());
    }

    public function testATypoFailsClosedAndIsWarned(): void
    {
        $topology = $this->topology($this->productionEnv(['WEBRTC_TURN_RELAY_POLICY' => 'enforced']));

        $this->assertTrue($topology->relayOnly());
        $this->assertStringContainsString("WEBRTC_TURN_RELAY_POLICY 'enforced'", implode(' ', $topology->warnings()));
        $this->assertTrue($topology->withAdmission($topology->admission)->relayOnly(), 'Survives the readiness gate rebuilding the topology.');
    }

    public function testThePerRequestOptionOverridesTheTopology(): void
    {
        $grant = $this->issuer($this->topology($this->productionEnv()))->issue('p', ['relayPolicy' => 'enforce'])->toArray();

        $this->assertSame('relay', $grant['iceTransportPolicy']);
    }

    public function testStatusSaysWhichPolicyIsRunning(): void
    {
        $this->assertSame('enforce', $this->issuer($this->topology($this->productionEnv(['WEBRTC_TURN_RELAY_POLICY' => 'enforce'])))->status()['relayPolicy']);
    }

    public function testLatencyTargetsAreEveryServableNodesStunEndpointOverUdp(): void
    {
        $topology = $this->topology($this->productionEnv([
            'WEBRTC_TURN_NODE_NCR_STATUS'     => 'active',
            'WEBRTC_TURN_NODE_NCR_TRANSPORTS' => 'udp,tcp,tls',
        ]));

        $this->assertSame([
            ['id' => 'mum', 'label' => 'Mumbai', 'region' => 'in-west', 'url' => 'stun:turn-mum.aicountly.com:3478'],
            ['id' => 'ncr', 'label' => 'Greater Noida', 'region' => 'in-north', 'url' => 'stun:turn-ncr.aicountly.com:3478'],
        ], $topology->latencyTargets());

        $this->assertSame(['mum'], array_column($this->topology($this->productionEnv())->latencyTargets(), 'id'), 'A disabled node is never a target.');
        $this->assertStringNotContainsString('shared-coturn-secret', json_encode($topology->latencyTargets(), JSON_THROW_ON_ERROR));
    }
}
