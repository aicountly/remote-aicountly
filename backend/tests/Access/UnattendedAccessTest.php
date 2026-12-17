<?php

declare(strict_types=1);

namespace Tests\Access;

use App\Domain\Access\UnattendedAccess;
use App\Domain\Audit\EventType;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Policy\PermissionCatalog;
use App\Domain\Session\ControlService;
use CodeIgniter\Test\FeatureTestTrait;
use CodeIgniter\Test\TestResponse;
use Config\Services;
use Tests\Support\DeviceApiRequests;
use Tests\Support\RemoteTestCase;

/**
 * Unattended access for somebody else: one person asks, the computer's owner
 * accepts, and for 90 days that person can connect with nobody there — from
 * the computer they asked on, and from nowhere else.
 *
 * @internal
 */
final class UnattendedAccessTest extends RemoteTestCase
{
    use FeatureTestTrait;
    use DeviceApiRequests;

    public function testAskedForAcceptedAndUsedWithNobodyThere(): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $uuid   = (string) $device['device']['uuid'];
        $friend = $this->verified('Arjun');

        $asked = $this->dataOf($this->ask($friend, $remoteId), 201);
        $this->assertSame('WAITING', $asked['access']['state']);
        $this->assertGreaterThanOrEqual(43, strlen($asked['key']));
        $this->assertHasAudit(EventType::UNATTENDED_ACCESS_REQUESTED);

        // Asking opens nothing.
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($friend, $remoteId, $asked['key']), 403));

        // The owner sees who it is, on the web and as a number on the computer itself.
        $waiting = $this->people($owner, $uuid);
        $this->assertSame(['Arjun', true, false], [$waiting[0]['name'], $waiting[0]['waiting'], $waiting[0]['active']]);
        $this->assertSame(1, $this->dataOf($this->getJson($this->asPerson($owner), 'devices'))['devices'][0]['unattendedWaiting']);
        $this->assertSame(1, $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'))['device']['unattendedWaiting']);

        $people = $this->dataOf($this->accept($owner, $uuid, $waiting[0]['uuid']))['people'];
        $this->assertTrue($people[0]['active']);
        $this->assertEqualsWithDelta(time() + UnattendedAccess::DAYS * 86400, strtotime($people[0]['expiresAt']), 30);
        $this->assertHasAudit(EventType::UNATTENDED_ACCESS_GRANTED);
        $this->assertSame('ACTIVE', $this->mine($friend)[0]['state']);

        $opened = $this->dataOf($this->connect($friend, $remoteId, $asked['key']), 201);
        $this->assertSame('ACCEPTED', $opened['session']['hostDecision'], 'nobody has to accept again');
        $this->assertSame('UNATTENDED_GRANT', $opened['session']['requestMethod']);
        $participant = Services::participantService()->findByUuidOrFail((string) $opened['participant']['uuid']);
        $this->assertSame(ControlService::STATE_GRANTED, $participant['control_state']);

        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertSame('UNATTENDED', $me['pendingSessions'][0]['accessMode'], 'its screen says it is unattended');
        $this->assertSame([0, 1], [$me['device']['unattendedWaiting'], $me['device']['unattendedPeople']]);
        $this->assertHasEvent(Services::sessionService()->findByUuidOrFail((string) $opened['session']['uuid']), EventType::UNATTENDED_SESSION_STARTED);
        $this->assertNotNull($this->people($owner, $uuid)[0]['lastUsedAt']);

        // The key is told once and kept as a hash; nothing that can be read has it.
        $stored = json_encode([$this->db->table('remote_unattended_grants')->get()->getResultArray(), $this->db->table('remote_audit_logs')->get()->getResultArray()]);
        $this->assertStringNotContainsString($asked['key'], (string) $stored);
        $this->assertStringNotContainsString('key', (string) json_encode([$this->people($owner, $uuid), $this->mine($friend)]));
    }

    public function testTheKeyWorksOnlyForThatPersonAndThatComputer(): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $friend = $this->verified('Arjun');
        $key    = $this->given($owner, $device, $friend);

        $second = $this->enrolDevice($owner, null, ['deviceName' => 'Second PC']);
        $this->open($owner, (string) $second['device']['uuid']);

        foreach ([
            'another person'   => [$this->verified('Somebody else'), $remoteId, $key],
            'another computer' => [$friend, (string) $second['device']['remote_id'], $key],
            'another key'      => [$friend, $remoteId, 'nonsense'],
        ] as $why => [$who, $id, $sent]) {
            $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($who, $id, $sent), 403), $why);
        }
        $this->assertHasAudit(EventType::UNATTENDED_ACCESS_REFUSED);
        $this->dataOf($this->connect($friend, $remoteId, $key), 201);
    }

    public function testTwoStepIsOptionalToAskAndToConnect(): void
    {
        // Since 2.3.0 two-step verification is recommended, never forced: nobody here has it on.
        $owner    = $this->makeIdentity('Meera');
        $device   = $this->enrolDevice($owner, null, ['deviceName' => 'Office PC']);
        $this->open($owner, (string) $device['device']['uuid']);
        $remoteId = (string) $device['device']['remote_id'];
        $unknown  = $remoteId === '999999999' ? '999999998' : '999999999';
        $friend   = $this->makeIdentity('No Two Step');

        // An unknown ID is still answered without saying anything about two-step verification.
        $this->assertStringStartsNotWith('TWO_STEP', $this->codeOfResponse($this->ask($friend, $unknown)));
        $this->assertStringStartsNotWith('TWO_STEP', $this->codeOfResponse($this->connect($friend, $unknown, 'x')));

        $key = $this->given($owner, $device, $friend);
        $this->dataOf($this->connect($friend, $remoteId, $key), 201);
    }

    public function testSomebodyWhoTurnedTwoStepOnIsStillAskedForTheirCode(): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $friend = $this->verified('Arjun');
        $key    = $this->given($owner, $device, $friend);

        // Their verification ran out: the key does not stand in for it.
        $this->db->table('remote_two_step_verifications')->where('user_id', $friend->id)->delete();
        $this->assertSame('TWO_STEP_REQUIRED', $this->errorOf($this->connect($friend, $remoteId, $key), 403));
    }

    public function testADeploymentCanStillInsistOnTwoStepToAskAndToConnect(): void
    {
        $this->configureRemote(static function (\Config\Remote $config): void {
            $config->twoStepRequiredForUnattended = true;
        });
        [, , $remoteId] = $this->openComputer();
        $unknown  = $remoteId === '999999999' ? '999999998' : '999999999';
        $stranger = $this->makeIdentity('No Two Step');

        foreach ([$remoteId, $unknown] as $id) {
            $this->assertSame('TWO_STEP_SETUP_REQUIRED', $this->errorOf($this->ask($stranger, $id), 403));
            $this->assertSame('TWO_STEP_SETUP_REQUIRED', $this->errorOf($this->connect($stranger, $id, 'x'), 403));
        }
    }

    private function codeOfResponse(TestResponse $response): string
    {
        $body = json_decode((string) $response->getJSON(), true);

        return (string) ($body['error']['code'] ?? '');
    }

    public function testEveryComputerThatDoesNotTakeRequestsAnswersTheSame(): void
    {
        $owner  = $this->makeIdentity('Meera');
        $closed = $this->enrolDevice($owner, null, ['deviceName' => 'Closed PC']);
        $this->markDeviceOnline((string) $closed['device']['uuid']);
        [, $device, $remoteId] = $this->openComputer();
        $friend  = $this->verified('Arjun');
        $unknown = $remoteId === '999999999' ? '999999998' : '999999999';

        $answers = [];
        foreach ([(string) $closed['device']['remote_id'], $unknown] as $id) {
            $answers[] = (string) json_encode(json_decode((string) $this->ask($friend, $id)->getJSON(), true)['error'] ?? null);
        }
        $this->db->table('remote_devices')->where('uuid', $device['device']['uuid'])->update(['incoming_requests_enabled' => false]);
        $this->assertSame('UNATTENDED_NOT_AVAILABLE', $this->errorOf($this->ask($friend, $remoteId), 409));

        $this->assertStringContainsString('UNATTENDED_NOT_AVAILABLE', $answers[0]);
        $strip = static fn (string $answer) => preg_replace('/"requestId":"[^"]*"/', '', $answer);
        $this->assertSame($strip($answers[0]), $strip($answers[1]));
        $this->assertSame(0, $this->db->table('remote_unattended_grants')->countAllResults());
    }

    public function testAcceptingIsTheOwnersWithAFreshCodeAndAConfirmation(): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $uuid   = (string) $device['device']['uuid'];
        $friend = $this->verified('Arjun');
        $this->dataOf($this->ask($friend, $remoteId), 201);
        $access = $this->people($owner, $uuid)[0]['uuid'];

        foreach ([$friend, $this->verified('Stranger')] as $who) {
            $this->errorOf($this->getJson($this->asPerson($who), "devices/{$uuid}/unattended/people"), 404);
            $this->errorOf($this->accept($who, $uuid, $access), 404);
            $this->errorOf($this->postJson($this->asPerson($who), "devices/{$uuid}/unattended/people/{$access}/decline"), 404);
            $this->errorOf($this->remove($who, $uuid, $access), 404);
        }

        $this->assertSame('UNATTENDED_CONFIRMATION_REQUIRED', $this->errorOf(
            $this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/people/{$access}/accept", []),
            400,
        ));

        $this->db->table('remote_two_step_verifications')->where('user_id', $owner->id)->update(['verified_at' => gmdate('Y-m-d H:i:sP', time() - 3600)]);
        $this->assertSame('TWO_STEP_REQUIRED', $this->errorOf($this->accept($owner, $uuid, $access), 403));
        $this->assertFalse($this->people($owner, $uuid)[0]['active']);

        // Saying no is never harder than saying yes.
        $this->assertSame([], $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/people/{$access}/decline"))['people']);
        $this->assertSame('DECLINED', $this->mine($friend)[0]['state']);
    }

    public function testEitherSideCanEndItAtAnyTime(): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $uuid   = (string) $device['device']['uuid'];
        $friend = $this->verified('Arjun');

        $key = $this->given($owner, $device, $friend);
        $this->assertSame([], $this->dataOf($this->remove($owner, $uuid, $this->people($owner, $uuid)[0]['uuid']))['people']);
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($friend, $remoteId, $key), 403));
        $this->assertSame('ENDED', $this->mine($friend)[0]['state']);

        $key  = $this->given($owner, $device, $friend);
        $mine = $this->mine($friend)[0];
        $this->errorOf($this->giveUp($this->verified('Stranger'), $mine['uuid']), 404);
        $this->dataOf($this->giveUp($friend, $mine['uuid']));
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($friend, $remoteId, $key), 403));
        $this->assertSame([], $this->people($owner, $uuid));
        $this->assertHasAudit(EventType::UNATTENDED_ACCESS_ENDED);

        // Ended is ended: the old key asks for nothing, and a new request gets a new one.
        $this->assertNotSame($key, $this->dataOf($this->ask($friend, $remoteId, $key), 201)['key']);
    }

    public function testAfterNinetyDaysItIsRenewedTheSameWayAndTheKeyStays(): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $uuid   = (string) $device['device']['uuid'];
        $friend = $this->verified('Arjun');
        $key    = $this->given($owner, $device, $friend);

        $this->db->table('remote_unattended_grants')->where('user_id', $friend->id)->update(['expires_at' => gmdate('Y-m-d H:i:sP', time() - 5)]);
        $this->assertSame('UNATTENDED_EXPIRED', $this->errorOf($this->connect($friend, $remoteId, $key), 403));
        $this->assertSame('EXPIRED', $this->mine($friend)[0]['state']);
        $this->assertSame([], $this->people($owner, $uuid));

        $again = $this->dataOf($this->ask($friend, $remoteId, $key), 201);
        $this->assertSame($key, $again['key']);
        $this->assertSame('WAITING', $again['access']['state']);
        $this->assertSame('UNATTENDED_EXPIRED', $this->errorOf($this->connect($friend, $remoteId, $key), 403), 'asking alone renews nothing');

        $this->dataOf($this->accept($owner, $uuid, $this->people($owner, $uuid)[0]['uuid']));
        $this->dataOf($this->connect($friend, $remoteId, $key), 201);

        // Asked early, it goes on working while it waits, and a no leaves what was accepted alone.
        $early = $this->dataOf($this->ask($friend, $remoteId, $key), 201)['access'];
        $this->assertSame(['ACTIVE', true], [$early['state'], $early['waiting']]);
        $left = $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/people/{$early['uuid']}/decline"))['people'];
        $this->assertSame([true, false], [$left[0]['active'], $left[0]['waiting']]);
        $this->dataOf($this->connect($friend, $remoteId, $key), 201);
    }

    /** @return iterable<string, array{0: string}> */
    public static function waysToCloseIt(): iterable
    {
        yield 'the owner turns unattended access off' => ['disable'];
        yield 'somebody at the computer turns it off' => ['device-disable'];
        yield 'stop all incoming access' => ['stop-all'];
        yield 'the computer is suspended' => ['suspend'];
        yield 'the computer is removed' => ['revoke'];
    }

    /** @dataProvider waysToCloseIt */
    public function testClosingTheComputerClosesItToEverybodyAndItDoesNotComeBack(string $way): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $uuid    = (string) $device['device']['uuid'];
        $friend  = $this->verified('Arjun');
        $key     = $this->given($owner, $device, $friend);
        $waiting = $this->verified('Waiting');
        $this->dataOf($this->ask($waiting, $remoteId), 201);

        match ($way) {
            'disable'        => $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/disable")),
            'device-disable' => $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/unattended/disable')),
            'stop-all'       => $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/stop-all')),
            'suspend'        => Services::deviceService()->update($owner, $uuid, ['status' => 'SUSPENDED']),
            'revoke'         => $this->postJson($this->asPerson($owner), "devices/{$uuid}/revoke"),
        };

        $this->connect($friend, $remoteId, $key)->assertStatus(in_array($way, ['stop-all', 'suspend', 'revoke'], true) ? 409 : 403);
        $this->assertSame('ENDED', $this->mine($friend)[0]['state']);

        if ($way === 'disable' || $way === 'device-disable') {
            $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/enable", ['confirm' => true]));
            $this->assertSame([], $this->people($owner, $uuid), 'switched on again, it is open to its owner only');
            $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($friend, $remoteId, $key), 403));
        }
    }

    public function testAskingTwiceWaitsOnceAndOnlySoManyCanWait(): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $uuid   = (string) $device['device']['uuid'];
        $friend = $this->verified('Arjun');

        $first = $this->dataOf($this->ask($friend, $remoteId), 201);
        $this->assertSame($first['access']['uuid'], $this->dataOf($this->ask($friend, $remoteId, $first['key']), 201)['access']['uuid']);
        $this->dataOf($this->ask($friend, $remoteId), 201);
        $this->assertCount(1, $this->people($owner, $uuid), 'a newer request takes the place of the older');
        $this->assertCount(1, $this->mine($friend));

        for ($i = 1; $i < UnattendedAccess::MAX_WAITING; $i++) {
            $this->dataOf($this->ask($this->verified("Person {$i}"), $remoteId), 201);
        }
        $this->assertSame('UNATTENDED_NOT_AVAILABLE', $this->errorOf($this->ask($this->verified('One too many'), $remoteId), 409));

        // Nobody answered for a week: it no longer waits, and cannot be accepted.
        $access = $this->people($owner, $uuid)[0]['uuid'];
        $this->db->table('remote_unattended_grants')->update(['requested_at' => gmdate('Y-m-d H:i:sP', time() - 8 * 86400)], ['id >' => 0]);
        $this->assertSame([], $this->people($owner, $uuid));
        $this->assertSame('UNATTENDED_REQUEST_GONE', $this->errorOf($this->accept($owner, $uuid, $access), 409));
        $this->assertSame('EXPIRED', $this->mine($friend)[0]['state']);
    }

    public function testTheOwnerNeedsNobodysPermission(): void
    {
        [$owner, , $remoteId] = $this->openComputer();
        $this->assertSame('UNATTENDED_OWN_COMPUTER', $this->errorOf($this->ask($owner, $remoteId), 409));
    }

    public function testAnOrganisationsComputerIsOnlyForAColleagueAllowedToConnectUnattended(): void
    {
        $companyId = 1000;
        $owner = $this->makeIdentity('Machine Owner');
        $this->makeDesktopCompany($companyId, 'Unattended Co', ['allow_entire_monitor' => true]);
        $this->grantCompanyAccess($owner, $companyId, 'MEMBER', true);
        $this->setUserPermission($owner, $companyId, PermissionCatalog::UNATTENDED_ACCESS, 'ALLOW');
        $device = $this->enrolDevice($owner, $companyId);
        $this->turnOnTwoStep($owner);
        $this->open($owner, (string) $device['device']['uuid']);
        $remoteId = (string) $device['device']['remote_id'];

        $this->assertSame('UNATTENDED_NOT_AVAILABLE', $this->errorOf($this->ask($this->verified('Outsider'), $remoteId), 409));

        $colleague = $this->verified('Colleague');
        $this->grantCompanyAccess($colleague, $companyId, 'MEMBER', true);
        $this->setUserPermission($colleague, $companyId, PermissionCatalog::UNATTENDED_ACCESS, 'ALLOW');
        $key = $this->given($owner, $device, $colleague);
        $control = static fn (array $opened): string => (string) Services::participantService()
            ->findByUuidOrFail((string) $opened['participant']['uuid'])['control_state'];

        // Not let by the organisation to control computers, as no member is at first: sees the screen, nothing more.
        $opened = $this->dataOf($this->connect($colleague, $remoteId, $key), 201);
        $this->assertSame('ACCEPTED', $opened['session']['hostDecision']);
        $this->assertFalse($opened['controlAvailable']);
        $this->assertNotSame(ControlService::STATE_GRANTED, $control($opened));

        $this->setUserPermission($colleague, $companyId, PermissionCatalog::CONTROL_REQUEST, 'ALLOW');
        $opened = $this->dataOf($this->connect($colleague, $remoteId, $key), 201);
        $this->assertTrue($opened['controlAvailable']);
        $this->assertSame(ControlService::STATE_GRANTED, $control($opened));

        // Taken away by the organisation, the access the owner gave is not enough.
        $this->setUserPermission($colleague, $companyId, PermissionCatalog::UNATTENDED_ACCESS, 'DENY');
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($colleague, $remoteId, $key), 403));
    }

    public function testATemporaryPasswordAndAKeyTogetherAreRefused(): void
    {
        [, , $remoteId] = $this->openComputer();
        $this->assertSame('ONE_PASSWORD_ONLY', $this->errorOf($this->postJson($this->asPerson($this->verified('Arjun')), 'connect', [
            'remoteId' => $remoteId, 'mode' => 'VIEW', 'temporaryPassword' => 'ABCDEFGHJKMN', 'unattendedKey' => 'x',
        ]), 400));
    }

    public function testAFavouriteRemembersThatNobodyIsThere(): void
    {
        [, , $remoteId] = $this->openComputer();
        $friend = $this->makeIdentity('Arjun');

        $saved = $this->dataOf($this->postJson($this->asPerson($friend), 'favourites', ['remoteId' => $remoteId, 'label' => 'Shop PC', 'unattended' => true]), 201)['favourite'];
        $this->assertTrue($saved['unattended']);
        $this->assertSame('UNKNOWN', $saved['presence'], 'the mark tells them nothing about the computer');

        // Saving the name again, as an older app does, leaves the mark alone.
        $this->assertTrue($this->dataOf($this->postJson($this->asPerson($friend), 'favourites', ['remoteId' => $remoteId, 'label' => 'Shop']), 201)['favourite']['unattended']);

        $path = 'v1/remote/favourites/' . $saved['uuid'];
        $this->assertFalse($this->dataOf($this->withHeaders($this->asPerson($friend))->withBodyFormat('json')->patch($path, ['unattended' => false]))['favourite']['unattended']);
        $this->assertSame('INVALID_UNATTENDED', $this->errorOf($this->withHeaders($this->asPerson($friend))->withBodyFormat('json')->patch($path, ['unattended' => 'yes']), 400));
    }

    // ------------------------------------------------------------- helpers

    /**
     * A personal computer, online, with unattended access on.
     *
     * @return array{0: RemoteIdentity, 1: array<string, mixed>, 2: string}
     */
    private function openComputer(): array
    {
        $owner  = $this->verified('Meera');
        $device = $this->enrolDevice($owner, null, ['deviceName' => 'Office PC']);
        $this->open($owner, (string) $device['device']['uuid']);

        return [$owner, $device, (string) $device['device']['remote_id']];
    }

    private function open(RemoteIdentity $owner, string $uuid): void
    {
        $this->markDeviceOnline($uuid);
        $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/enable", ['confirm' => true]));
    }

    /**
     * Asked for and accepted.
     *
     * @param array<string, mixed> $device
     */
    private function given(RemoteIdentity $owner, array $device, RemoteIdentity $to): string
    {
        $asked = $this->dataOf($this->ask($to, (string) $device['device']['remote_id']), 201);
        $this->dataOf($this->accept($owner, (string) $device['device']['uuid'], $asked['access']['uuid']));

        return $asked['key'];
    }

    private function verified(string $name): RemoteIdentity
    {
        $identity = $this->makeIdentity($name);
        $this->turnOnTwoStep($identity);

        return $identity;
    }

    private function ask(RemoteIdentity $caller, string $remoteId, ?string $key = null): TestResponse
    {
        return $this->postJson($this->asPerson($caller), 'unattended-access', ['remoteId' => $remoteId] + ($key === null ? [] : ['key' => $key]));
    }

    private function accept(RemoteIdentity $caller, string $device, string $access): TestResponse
    {
        return $this->postJson($this->asPerson($caller), "devices/{$device}/unattended/people/{$access}/accept", ['confirm' => true]);
    }

    private function remove(RemoteIdentity $caller, string $device, string $access): TestResponse
    {
        return $this->withHeaders($this->asPerson($caller))->call('delete', "v1/remote/devices/{$device}/unattended/people/{$access}");
    }

    private function giveUp(RemoteIdentity $caller, string $access): TestResponse
    {
        return $this->withHeaders($this->asPerson($caller))->call('delete', "v1/remote/unattended-access/{$access}");
    }

    private function connect(RemoteIdentity $caller, string $remoteId, string $key): TestResponse
    {
        return $this->postJson($this->asPerson($caller), 'connect', ['remoteId' => $remoteId, 'mode' => 'CONTROL', 'unattendedKey' => $key]);
    }

    /** @return list<array<string, mixed>> */
    private function people(RemoteIdentity $owner, string $device): array
    {
        return $this->dataOf($this->getJson($this->asPerson($owner), "devices/{$device}/unattended/people"))['people'];
    }

    /** @return list<array<string, mixed>> */
    private function mine(RemoteIdentity $caller): array
    {
        return $this->dataOf($this->getJson($this->asPerson($caller), 'unattended-access'))['access'];
    }
}
