<?php

declare(strict_types=1);

namespace Tests\Access;

use App\Domain\Access\UnattendedPasswords;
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
 * The unattended password: the owner sets one for a computer, and somebody
 * else who knows it connects with nobody there — and everything that stands
 * between it and anybody who does not.
 *
 * @internal
 */
final class UnattendedPasswordTest extends RemoteTestCase
{
    use FeatureTestTrait;
    use DeviceApiRequests;

    private const PASSWORD = 'Monsoon-lamp 42';

    public function testSomebodyElseConnectsWithNobodyThereAndTheComputerIsToldItIsUnattended(): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $friend = $this->verified('Arjun');

        $asked = $this->dataOf($this->connect($friend, $remoteId, self::PASSWORD), 201);

        $this->assertSame('ACCEPTED', $asked['session']['hostDecision'], 'nobody has to accept');
        $this->assertSame('UNATTENDED_PASSWORD', $asked['session']['requestMethod']);
        $this->assertSame('APPROVED', $asked['participant']['status']);

        $participant = Services::participantService()->findByUuidOrFail((string) $asked['participant']['uuid']);
        $this->assertSame(ControlService::STATE_GRANTED, $participant['control_state']);

        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertSame([$asked['session']['uuid']], array_column($me['pendingSessions'], 'uuid'));
        $this->assertSame('UNATTENDED', $me['pendingSessions'][0]['accessMode'], 'its screen says it is unattended');

        // The record says what happened: a connection with nobody there, not somebody accepting.
        $session = Services::sessionService()->findByUuidOrFail((string) $asked['session']['uuid']);
        $this->assertHasEvent($session, EventType::UNATTENDED_SESSION_STARTED);
        $this->assertSame(0, $this->db->table('remote_session_events')
            ->where('session_id', $session['id'])->where('event_type', EventType::REMOTE_ACCESS_ACCEPTED)->countAllResults());

        // It works more than once, unlike a temporary password.
        $this->assertSame('ACCEPTED', $this->dataOf($this->connect($friend, $remoteId, self::PASSWORD), 201)['session']['hostDecision']);

        $row = $this->dataOf($this->getJson($this->asPerson($owner), 'devices'))['devices'][0];
        $this->assertNotNull($row['unattendedPasswordSetAt']);
        $this->assertNotNull($row['unattendedLastUsedAt']);
    }

    public function testThePasswordIsNeverReadableAndOnlyAHashIsKept(): void
    {
        [$owner, $device] = $this->openComputer();
        $uuid = (string) $device['device']['uuid'];

        $stored = (string) $this->db->table('remote_devices')->select('unattended_password_hash')->where('uuid', $uuid)->get()->getRowArray()['unattended_password_hash'];
        $this->assertStringStartsWith('$2y$', $stored);

        $this->assertArrayNotHasKey('unattended_password_hash', Services::deviceService()->findByUuidOrFail($uuid));
        foreach (['devices', "devices/{$uuid}"] as $path) {
            $body = (string) $this->getJson($this->asPerson($owner), $path)->getJSON();
            $this->assertStringNotContainsString($stored, $body);
            $this->assertStringNotContainsString('password_hash', $body);
        }
        $trail = json_encode($this->db->table('remote_audit_logs')->get()->getResultArray());
        $this->assertStringNotContainsString(self::PASSWORD, (string) $trail);
        $this->assertStringNotContainsString('$2y$', (string) $trail);
    }

    public function testSettingItNeedsUnattendedAccessOnAFreshCodeAndAConfirmation(): void
    {
        $owner  = $this->makeIdentity('Meera');
        $device = $this->enrolDevice($owner, null, ['deviceName' => 'Home PC']);
        $uuid   = (string) $device['device']['uuid'];
        $path   = "devices/{$uuid}/unattended/password";
        $body   = ['password' => self::PASSWORD, 'confirm' => true];

        $this->assertSame('TWO_STEP_SETUP_REQUIRED', $this->errorOf($this->postJson($this->asPerson($owner), $path, $body), 403));

        $this->turnOnTwoStep($owner);
        $this->assertSame('UNATTENDED_NOT_ENABLED', $this->errorOf($this->postJson($this->asPerson($owner), $path, $body), 409));

        $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/enable", ['confirm' => true]));
        $this->assertSame('UNATTENDED_CONFIRMATION_REQUIRED', $this->errorOf($this->postJson($this->asPerson($owner), $path, ['password' => self::PASSWORD]), 400));

        foreach (['short1' => 'UNATTENDED_PASSWORD_LENGTH', 'aaaaaaaaaaaa' => 'UNATTENDED_PASSWORD_WEAK',
            'pass ' . $device['device']['remote_id'] => 'UNATTENDED_PASSWORD_WEAK'] as $bad => $code) {
            $this->assertSame($code, $this->errorOf($this->postJson($this->asPerson($owner), $path, ['password' => $bad, 'confirm' => true]), 400));
        }

        $set = $this->dataOf($this->postJson($this->asPerson($owner), $path, $body));
        $this->assertNotNull($set['device']['unattendedPasswordSetAt']);
        $this->assertHasAudit(EventType::UNATTENDED_PASSWORD_SET);
    }

    public function testAStrangerCannotSetOrRemoveIt(): void
    {
        [, $device] = $this->openComputer();
        $uuid     = (string) $device['device']['uuid'];
        $stranger = $this->verified('Stranger');

        $this->errorOf($this->postJson($this->asPerson($stranger), "devices/{$uuid}/unattended/password", ['password' => 'another-one-9', 'confirm' => true]), 404);
        $this->errorOf($this->delete($stranger, $uuid), 404);
        $this->assertTrue($this->passwordStands($uuid));
    }

    public function testThePersonConnectingNeedsTwoStepWhateverTheIdIs(): void
    {
        [, , $remoteId] = $this->openComputer();
        $friend  = $this->makeIdentity('Arjun');
        $unknown = $remoteId === '999999999' ? '999999998' : '999999999';

        foreach ([$remoteId, $unknown] as $id) {
            $this->assertSame('TWO_STEP_SETUP_REQUIRED', $this->errorOf($this->connect($friend, $id, self::PASSWORD), 403));
        }
    }

    public function testAWrongPasswordLocksTheComputerForAWhileEvenForTheRightOne(): void
    {
        [, $device, $remoteId] = $this->openComputer();
        $uuid   = (string) $device['device']['uuid'];
        $friend = $this->verified('Arjun');

        // A right one in between starts the count again.
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($friend, $remoteId, 'not-the-password'), 403));
        $this->dataOf($this->connect($friend, $remoteId, self::PASSWORD), 201);

        for ($i = 0; $i < UnattendedPasswords::MAX_FAILURES; $i++) {
            $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($friend, $remoteId, "wrong-guess-{$i}"), 403));
        }
        $this->assertHasAudit(EventType::UNATTENDED_PASSWORD_REJECTED);

        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($friend, $remoteId, self::PASSWORD), 403), 'locked');

        $this->db->table('remote_devices')->where('uuid', $uuid)->update(['unattended_password_locked_until' => gmdate('Y-m-d H:i:sP', time() - 5)]);
        $this->dataOf($this->connect($friend, $remoteId, self::PASSWORD), 201);
    }

    /** @return iterable<string, array{0: string}> */
    public static function waysToCloseIt(): iterable
    {
        yield 'the owner turns unattended access off' => ['disable'];
        yield 'somebody at the computer turns it off' => ['device-disable'];
        yield 'stop all incoming access' => ['stop-all'];
        yield 'the owner removes the password' => ['remove'];
        yield 'the computer is suspended' => ['suspend'];
        yield 'the computer is removed' => ['revoke'];
    }

    /** @dataProvider waysToCloseIt */
    public function testClosingTheComputerTakesThePasswordWithIt(string $way): void
    {
        [$owner, $device, $remoteId] = $this->openComputer();
        $uuid   = (string) $device['device']['uuid'];
        $friend = $this->verified('Arjun');

        match ($way) {
            'disable'        => $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/disable")),
            'device-disable' => $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/unattended/disable')),
            'stop-all'       => $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/stop-all')),
            'remove'         => $this->dataOf($this->delete($owner, $uuid)),
            'suspend'        => Services::deviceService()->update($owner, $uuid, ['status' => 'SUSPENDED']),
            'revoke'         => $this->postJson($this->asPerson($owner), "devices/{$uuid}/revoke"),
        };

        $this->assertFalse($this->passwordStands($uuid));
        $this->connect($friend, $remoteId, self::PASSWORD)->assertStatus(in_array($way, ['stop-all', 'suspend', 'revoke'], true) ? 409 : 403);

        // Switched on again, it is open to its owner only: the old password does not come back.
        if ($way === 'disable') {
            $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/enable", ['confirm' => true]));
            $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($friend, $remoteId, self::PASSWORD), 403));
        }
    }

    /** Saved as unattended, but the owner never allowed it: refused, and a normal request still goes through. */
    public function testWhereTheOwnerNeverAllowedItThePersonThereCanStillBeAsked(): void
    {
        $owner  = $this->makeIdentity('Meera');
        $device = $this->enrolDevice($owner, null, ['deviceName' => 'Shop PC']);
        $this->markDeviceOnline((string) $device['device']['uuid']);
        $remoteId = (string) $device['device']['remote_id'];
        $friend   = $this->verified('Arjun');

        for ($i = 0; $i <= UnattendedPasswords::MAX_FAILURES; $i++) {
            $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($friend, $remoteId, self::PASSWORD), 403));
        }

        $asked = $this->dataOf($this->postJson($this->asPerson($friend), 'connect', ['remoteId' => $remoteId, 'mode' => 'CONTROL']), 201);
        $this->assertSame('PENDING', $asked['session']['hostDecision']);
        $this->assertSame('APPROVAL', $asked['session']['requestMethod']);
    }

    public function testPausedRequestsAreRefusedHereToo(): void
    {
        [, $device, $remoteId] = $this->openComputer();
        $this->db->table('remote_devices')->where('uuid', $device['device']['uuid'])->update(['incoming_requests_enabled' => false]);

        $this->assertSame('COMPUTER_UNAVAILABLE', $this->errorOf($this->connect($this->verified('Arjun'), $remoteId, self::PASSWORD), 409));
    }

    public function testAnOrganisationsComputerOpensOnlyToAColleagueAllowedToConnectUnattended(): void
    {
        $companyId = 1000;
        ['owner' => $owner, 'device' => $device] = $this->companyComputer($companyId);
        $remoteId  = (string) $device['remote_id'];

        $outsider = $this->verified('Outsider');
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($outsider, $remoteId, self::PASSWORD), 403));

        $this->setUserPermission($owner, $companyId, PermissionCatalog::UNATTENDED_ACCESS, 'DENY');
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($owner, $remoteId, self::PASSWORD), 403));

        $this->setUserPermission($owner, $companyId, PermissionCatalog::UNATTENDED_ACCESS, 'ALLOW');
        $this->dataOf($this->connect($owner, $remoteId, self::PASSWORD), 201);
    }

    public function testBothPasswordsAtOnceAreRefused(): void
    {
        [, , $remoteId] = $this->openComputer();
        $response = $this->postJson($this->asPerson($this->verified('Arjun')), 'connect', [
            'remoteId' => $remoteId, 'mode' => 'VIEW', 'temporaryPassword' => 'ABCDEFGHJKMN', 'unattendedPassword' => self::PASSWORD,
        ]);
        $this->assertSame('ONE_PASSWORD_ONLY', $this->errorOf($response, 400));
    }

    public function testAFavouriteRemembersThatNobodyIsThereAndNeverAPassword(): void
    {
        [, , $remoteId] = $this->openComputer();
        $friend = $this->makeIdentity('Arjun');

        $saved = $this->dataOf($this->postJson($this->asPerson($friend), 'favourites', [
            'remoteId' => $remoteId, 'label' => 'Shop PC', 'unattended' => true, 'unattendedPassword' => self::PASSWORD,
        ]), 201)['favourite'];
        $this->assertTrue($saved['unattended']);
        $this->assertSame('UNKNOWN', $saved['presence'], 'the mark tells them nothing about the computer');
        $this->assertStringNotContainsString(self::PASSWORD, (string) json_encode($this->db->table('remote_favourites')->get()->getResultArray()));

        // Saving the name again, as an older app does, leaves the mark alone.
        $again = $this->dataOf($this->postJson($this->asPerson($friend), 'favourites', ['remoteId' => $remoteId, 'label' => 'Shop']), 201)['favourite'];
        $this->assertTrue($again['unattended']);

        $path    = 'v1/remote/favourites/' . $saved['uuid'];
        $changed = $this->dataOf($this->withHeaders($this->asPerson($friend))->withBodyFormat('json')->patch($path, ['unattended' => false]));
        $this->assertFalse($changed['favourite']['unattended']);
        $this->assertSame('INVALID_UNATTENDED', $this->errorOf($this->withHeaders($this->asPerson($friend))->withBodyFormat('json')->patch($path, ['unattended' => 'yes']), 400));
    }

    // ------------------------------------------------------------- helpers

    /**
     * A personal computer, online, with unattended access on and a password set through the API.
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

    /** @return array{owner: RemoteIdentity, device: array<string, mixed>} */
    private function companyComputer(int $companyId): array
    {
        $owner = $this->makeIdentity('Machine Owner');
        $this->makeDesktopCompany($companyId, 'Unattended Co', ['allow_entire_monitor' => true]);
        $this->grantCompanyAccess($owner, $companyId, 'MEMBER', true);
        $this->setUserPermission($owner, $companyId, PermissionCatalog::UNATTENDED_ACCESS, 'ALLOW');
        $device = $this->enrolDevice($owner, $companyId)['device'];
        $this->turnOnTwoStep($owner);
        $this->open($owner, (string) $device['uuid']);

        return ['owner' => $owner, 'device' => $device];
    }

    private function open(RemoteIdentity $owner, string $uuid): void
    {
        $this->markDeviceOnline($uuid);
        $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/enable", ['confirm' => true]));
        $this->dataOf($this->postJson($this->asPerson($owner), "devices/{$uuid}/unattended/password", ['password' => self::PASSWORD, 'confirm' => true]));
    }

    private function verified(string $name): RemoteIdentity
    {
        $identity = $this->makeIdentity($name);
        $this->turnOnTwoStep($identity);

        return $identity;
    }

    private function connect(RemoteIdentity $caller, string $remoteId, string $password): TestResponse
    {
        return $this->postJson($this->asPerson($caller), 'connect', ['remoteId' => $remoteId, 'mode' => 'CONTROL', 'unattendedPassword' => $password]);
    }

    private function delete(RemoteIdentity $caller, string $uuid): TestResponse
    {
        return $this->withHeaders($this->asPerson($caller))->call('delete', "v1/remote/devices/{$uuid}/unattended/password");
    }

    private function passwordStands(string $uuid): bool
    {
        return $this->db->table('remote_devices')->where('uuid', $uuid)->where('unattended_password_hash IS NOT NULL')->countAllResults() === 1;
    }
}
