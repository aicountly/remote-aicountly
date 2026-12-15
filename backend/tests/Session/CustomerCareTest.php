<?php

declare(strict_types=1);

namespace Tests\Session;

use App\Domain\Audit\EventType;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Session\ControlService;
use CodeIgniter\Test\FeatureTestTrait;
use Config\Remote as RemoteConfig;
use Config\Services;
use Tests\Support\DeviceApiRequests;
use Tests\Support\RemoteTestCase;

/**
 * AICOUNTLY customer care, from flow.aicountly.org (owner's rule, 15 Dec 2026).
 *
 * A code from the Support menu is for customer care only: they connect to it from Flow, whose server proves
 * it with its key, and no other AICOUNTLY Remote user may join it. "Help someone" — customer care showing
 * their own screen — is the one kind of code a person may join from Remote, once Flow has opened it.
 *
 * @internal
 */
final class CustomerCareTest extends RemoteTestCase
{
    use FeatureTestTrait;
    use DeviceApiRequests;

    private const KEY = 'flow-test-key-0123456789abcdefghijklmnop';

    private RemoteIdentity $customer;

    /** @var array{device: array<string, mixed>, publicKey: string, secretKey: string} */
    private array $computer;

    protected function setUp(): void
    {
        parent::setUp();

        $this->configure(static function (RemoteConfig $config): void {
        });

        $this->customer = $this->makeIdentity('Meera at home');
        $this->computer = $this->enrolDevice($this->customer, null, ['deviceName' => 'Meera laptop']);
        $this->markDeviceOnline((string) $this->computer['device']['uuid']);
    }

    /**
     * The suite's base settings and Flow's key, then the test's own change.
     *
     * @param callable(RemoteConfig): void $mutate
     */
    private function configure(callable $mutate): void
    {
        $this->configureRemote(static function (RemoteConfig $config) use ($mutate): void {
            $config->contextSecret    = 'test-context-secret';
            $config->signallingSecret = 'test-signalling-secret';
            $config->appUrl           = 'https://remote.aicountly.test';
            $config->signalUrl        = 'wss://remote.aicountly.test/signal';
            $config->flowServiceKey   = self::KEY;
            $mutate($config);
        });
    }

    /** @return array<string, string> */
    private function asFlow(?string $key = self::KEY): array
    {
        return $key === null ? [] : ['X-Flow-Service-Key' => $key];
    }

    /** @return array<string, string> */
    private function asGuest(string $token): array
    {
        return ['Authorization' => 'Bearer ' . $token];
    }

    /** "Get a code" at the computer: its uuid and code. @return array{0: string, 1: string} */
    private function codeAtTheComputer(): array
    {
        $session = $this->dataOf($this->postJson($this->asDevice($this->computer), 'devices/me/sessions', ['issueSummary' => 'GST return will not file']), 201)['session'];
        $uuid    = (string) $session['uuid'];

        return [$uuid, (string) $this->db->table('remote_sessions')->where('uuid', $uuid)->get()->getRow()->session_code];
    }

    public function testCustomerCareConnectsFromFlowAndIsGivenControlAtTheComputer(): void
    {
        [$uuid, $code] = $this->codeAtTheComputer();
        $device        = $this->asDevice($this->computer);
        $host          = $this->dataOf($this->postJson($device, "devices/me/sessions/{$uuid}/join"))['participant'];

        // Flow joins on the agent's behalf, with the address and browser it saw.
        $joined = $this->dataOf($this->postJson($this->asFlow(), 'flow/join', [
            'code'           => substr($code, 0, 3) . ' ' . substr($code, 3, 3) . ' ' . substr($code, 6),
            'agentName'      => 'Priya',
            'agentEmail'     => 'priya@aicountly.example',
            'agentReference' => 'ticket-4411',
            'agentIp'        => '198.51.100.20',
            'agentUserAgent' => 'Mozilla/5.0 Flow',
        ]), 201);

        $agent = $joined['participant'];
        $this->assertSame('AICOUNTLY customer care · Priya', $agent['displayName']);
        $this->assertSame('CUSTOMER_CARE', $agent['role']);
        $this->assertSame('REQUESTED', $agent['status']);
        $this->assertSame($uuid, $joined['session']['uuid']);
        $this->assertStringStartsWith('https://', $joined['roomUrl']);
        $this->assertStringContainsString("/room/{$uuid}#cc=", $joined['roomUrl']);
        $this->assertStringStartsWith('guest.', (string) $joined['guestToken']);
        $guest = $this->asGuest((string) $joined['guestToken']);

        $row = $this->db->table('remote_participants')->where('uuid', $agent['uuid'])->get()->getRowArray();
        $this->assertNull($row['user_id'], 'no Remote account');
        $this->assertSame('198.51.100.20', $row['ip']);
        $this->assertHasEvent(Services::sessionService()->findByUuidOrFail($uuid), EventType::CUSTOMER_CARE_JOIN_REQUESTED);

        // The person at the computer sees them waiting, and admits them.
        $waiting = $this->dataOf($this->getJson($device, "devices/me/sessions/{$uuid}/participants"))['waiting'];
        $this->assertSame(['AICOUNTLY customer care · Priya'], array_column($waiting, 'displayName'));
        $this->errorOf($this->postJson($guest, "sessions/{$uuid}/control/request"), 403);
        $this->dataOf($this->postJson($device, "devices/me/sessions/{$uuid}/participants/{$agent['uuid']}/admit"));

        // Customer care asks for control; the computer allows it.
        $asked = $this->dataOf($this->postJson($guest, "sessions/{$uuid}/control/request"));
        $this->assertSame(ControlService::STATE_REQUESTED, $asked['participant']['controlState']);
        $this->assertSame((string) $host['uuid'], $asked['control']['controllableHostUuid']);

        $this->dataOf($this->postJson($device, "devices/me/sessions/{$uuid}/control", [
            'participantUuid' => (string) $agent['uuid'],
            'decision'        => 'GRANT',
        ]));
        $seen = $this->dataOf($this->getJson($guest, "sessions/{$uuid}/control"));
        $this->assertSame((string) $agent['uuid'], $seen['controllerUuid']);
        $this->assertTrue($seen['allowRemoteControl']);

        // And stops it themselves.
        $stopped = $this->dataOf($this->postJson($guest, "sessions/{$uuid}/control/revoke"));
        $this->assertSame(ControlService::STATE_REVOKED, $stopped['participant']['controlState']);
        $this->assertNull($stopped['control']['controllerUuid']);

        // The session's IP trail names them as customer care, with Flow's address for the agent.
        $record = $this->dataOf($this->getJson($device, "devices/me/sessions/{$uuid}/record"));
        $care   = array_values(array_filter($record['addresses'], static fn (array $a): bool => $a['kind'] === 'CUSTOMER_CARE'));
        $this->assertCount(1, $care);
        $this->assertSame('198.51.100.20', $care[0]['ip']);
    }

    public function testNoOtherRemoteUserCanJoinASupportCode(): void
    {
        [$uuid, $code] = $this->codeAtTheComputer();
        $stranger = $this->makeIdentity('Kiran');

        $refused = $this->postJson($this->asPerson($stranger), 'join/code', ['code' => $code]);
        $this->assertSame('CUSTOMER_CARE_ONLY', $this->errorOf($refused, 403));

        $session = Services::sessionService()->findByUuidOrFail($uuid);
        $this->assertHasEvent($session, EventType::SUPPORT_CODE_REFUSED);
        $this->assertSame(0, $this->db->table('remote_participants')->where('session_id', $session['id'])->where('user_id', $stranger->id)->countAllResults());
    }

    public function testOnlyFlowsKeyOpensTheFlowRoutes(): void
    {
        [, $code] = $this->codeAtTheComputer();

        $this->assertSame('FLOW_KEY_INVALID', $this->errorOf($this->postJson($this->asFlow(null), 'flow/join', ['code' => $code, 'agentName' => 'X']), 401));
        $this->assertSame('FLOW_KEY_INVALID', $this->errorOf($this->postJson($this->asFlow('wrong'), 'flow/join', ['code' => $code, 'agentName' => 'X']), 401));
        // A signed-in person's credential is not Flow's key.
        $this->assertSame('FLOW_KEY_INVALID', $this->errorOf($this->postJson($this->asPerson($this->customer), 'flow/share', ['code' => $code]), 401));

        // A server with no key refuses everything rather than accepting anything.
        $this->configure(static function (RemoteConfig $config): void {
            $config->flowServiceKey = '';
        });
        $this->assertSame('FLOW_NOT_CONFIGURED', $this->errorOf($this->postJson($this->asFlow(), 'flow/join', ['code' => $code, 'agentName' => 'X']), 503));
    }

    public function testAGuestFromAnInvitationLinkCannotAskForControl(): void
    {
        [$uuid] = $this->codeAtTheComputer();
        $session = Services::sessionService()->findByUuidOrFail($uuid);

        $guest = Services::participantService()->requestJoin($session, null, 'Link guest', 'GUEST');
        $token = 'guest.' . \App\Domain\Auth\GuestPrincipal::issue(Services::remoteConfig(), (string) $guest['uuid'], $uuid, 'Link guest', time() + 600);
        $this->db->table('remote_participants')->where('id', $guest['id'])->update(['status' => 'APPROVED']);

        $this->assertSame('CONTROL_REQUEST_DENIED', $this->errorOf($this->postJson($this->asGuest($token), "sessions/{$uuid}/control/request"), 403));
    }

    public function testHelpSomeoneACustomerJoinsCustomerCaresOwnCodeOnceFlowOpensIt(): void
    {
        // The agent gets a code on their own computer, signed in to Remote with any account.
        $agentAccount = $this->makeIdentity('Priya (AICOUNTLY)');
        $agentPc      = $this->enrolDevice($agentAccount, null, ['deviceName' => 'Care desk 4']);
        $this->markDeviceOnline((string) $agentPc['device']['uuid']);
        $session = $this->dataOf($this->postJson($this->asDevice($agentPc), 'devices/me/sessions', []), 201)['session'];
        $uuid    = (string) $session['uuid'];
        $code    = (string) $this->db->table('remote_sessions')->where('uuid', $uuid)->get()->getRow()->session_code;

        // Not yet: until Flow says it is customer care's, it is a code like any other.
        $this->assertSame('CUSTOMER_CARE_ONLY', $this->errorOf($this->postJson($this->asPerson($this->customer), 'join/code', ['code' => $code]), 403));

        $shared = $this->dataOf($this->postJson($this->asFlow(), 'flow/share', ['code' => $code, 'agentReference' => 'ticket-4411']));
        $this->assertSame($uuid, $shared['session']['uuid']);
        $this->assertHasEvent(Services::sessionService()->findByUuidOrFail($uuid), EventType::CUSTOMER_CARE_SCREEN_OPENED);

        // Now the customer joins it from "Help someone" and waits to be admitted.
        $joined = $this->dataOf($this->postJson($this->asPerson($this->customer), 'join/code', ['code' => $code]), 201);
        $this->assertSame('REQUESTED', $joined['participant']['status']);

        // Customer care cannot join their own screen as if it were a customer's.
        $this->assertSame('CUSTOMER_CARE_OWN_SCREEN', $this->errorOf($this->postJson($this->asFlow(), 'flow/join', ['code' => $code, 'agentName' => 'Priya']), 400));
    }

    public function testTheRuleCanBeSwitchedOffAsBefore(): void
    {
        $this->configure(static function (RemoteConfig $config): void {
            $config->codesForCustomerCareOnly = false;
        });

        [, $code] = $this->codeAtTheComputer();
        $this->dataOf($this->postJson($this->asPerson($this->makeIdentity('Kiran')), 'join/code', ['code' => $code]), 201);
    }

    public function testAnUnknownOrFinishedCodeIsTheSameAnswerForFlow(): void
    {
        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($this->asFlow(), 'flow/join', ['code' => '123456789', 'agentName' => 'Priya']), 404));
        $this->assertSame('JOIN_CODE_INVALID', $this->errorOf($this->postJson($this->asFlow(), 'flow/join', ['code' => '12', 'agentName' => 'Priya']), 400));
    }
}
