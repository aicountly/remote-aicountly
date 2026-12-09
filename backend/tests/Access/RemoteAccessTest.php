<?php

declare(strict_types=1);

namespace Tests\Access;

use App\Domain\Access\RemoteAccessService;
use App\Domain\Access\RemoteIds;
use App\Domain\Access\TemporaryPasswords;
use App\Domain\Audit\EventType;
use App\Domain\Session\ControlService;
use CodeIgniter\Test\FeatureTestTrait;
use CodeIgniter\Test\TestResponse;
use Config\Services;
use Tests\Support\DeviceApiRequests;
use Tests\Support\RemoteTestCase;

/**
 * Remote 2.0: a permanent Remote ID, and the two ways in by it — the computer's
 * Accept, and a temporary password it issued — plus stop-all and unlinking.
 *
 * @internal
 */
final class RemoteAccessTest extends RemoteTestCase
{
    use FeatureTestTrait;
    use DeviceApiRequests;

    // ------------------------------------------------------------------ IDs

    public function testEveryRegisteredComputerGetsAPermanentNineDigitRemoteId(): void
    {
        $owner = $this->makeIdentity('Meera');
        $a     = $this->enrolDevice($owner, null, ['deviceName' => 'Office PC']);
        $b     = $this->enrolDevice($owner, null, ['deviceName' => 'Laptop']);

        $idA = (string) $a['device']['remote_id'];
        $idB = (string) $b['device']['remote_id'];
        $this->assertTrue(RemoteIds::isValid($idA));
        $this->assertTrue(RemoteIds::isValid($idB));
        $this->assertNotSame($idA, $idB);

        // Re-enrolling the same key (an upgrade or reinstall that kept its key) keeps the ID.
        $again = Services::deviceService()->enrol($owner, null, ['deviceName' => 'Office PC', 'publicKey' => $a['publicKey']]);
        $this->assertSame($idA, (string) $again['remote_id']);

        $listing = $this->dataOf($this->getJson($this->asPerson($owner), 'devices'));
        $this->assertContains(RemoteIds::format($idA), array_column($listing['devices'], 'remoteId'));

        $me = $this->dataOf($this->getJson($this->asDevice($a), 'devices/me'));
        $this->assertSame(RemoteIds::format($idA), $me['device']['remoteId']);
        $this->assertTrue($me['access']['incomingRequestsEnabled']);
        $this->assertSame([], $me['incomingRequests']);
    }

    public function testTheIdNormalisesSpacesAndDashesAndRejectsAnythingElse(): void
    {
        $this->assertSame('482719603', RemoteIds::normalise(' 482 719-603 '));
        $this->assertSame('', RemoteIds::normalise('082719603'), 'never starts with zero');
        $this->assertSame('', RemoteIds::normalise('48271960'));
        $this->assertSame('', RemoteIds::normalise('48271960a'));
        $this->assertSame('482 719 603', RemoteIds::format('482719603'));
    }

    public function testSearchFindsAComputerByNameOrById(): void
    {
        $owner = $this->makeIdentity('Meera');
        $a     = $this->enrolDevice($owner, null, ['deviceName' => 'Accounts workstation']);
        $this->enrolDevice($owner, null, ['deviceName' => 'Home laptop']);
        $id = (string) $a['device']['remote_id'];

        $byName = $this->dataOf($this->getJson($this->asPerson($owner), 'devices?q=accounts'));
        $this->assertSame(['Accounts workstation'], array_column($byName['devices'], 'deviceName'));

        $byId = $this->dataOf($this->getJson($this->asPerson($owner), 'devices?q=' . urlencode(substr($id, 0, 3) . ' ' . substr($id, 3, 3))));
        $this->assertContains('Accounts workstation', array_column($byId['devices'], 'deviceName'));
    }

    // ------------------------------------------------------- A: approval

    public function testAcceptingARequestAdmitsTheRequesterAndHandsTheSessionToTheComputer(): void
    {
        [$host, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $helper = $this->makeIdentity('Arjun');

        $asked = $this->dataOf($this->connect($helper, $this->spaced($remoteId), 'CONTROL'), 201);
        $this->assertSame('REQUEST', $asked['session']['accessMode']);
        $this->assertSame('PENDING', $asked['session']['hostDecision']);
        $this->assertNull($asked['session']['sessionCode'], 'a request is never joined by code');
        $this->assertSame('REQUESTED', $asked['participant']['status']);
        $this->assertTrue($asked['controlAvailable']);
        $this->assertNotEmpty($asked['deviceInvite']['token']);

        // A double click is the same request, not a second one.
        $again = $this->dataOf($this->connect($helper, $remoteId, 'CONTROL'), 201);
        $this->assertSame($asked['session']['uuid'], $again['session']['uuid']);

        // The computer sees who is asking — the verified account name — and nothing is hostable yet.
        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertCount(1, $me['incomingRequests']);
        $this->assertSame('Arjun', $me['incomingRequests'][0]['requesterName']);
        $this->assertTrue($me['incomingRequests'][0]['requesterVerified']);
        $this->assertTrue($me['incomingRequests'][0]['requestedControl']);
        $this->assertSame('APPROVAL', $me['incomingRequests'][0]['method']);
        $this->assertSame([], $me['pendingSessions'], 'nothing is hosted before Accept');

        $uuid     = (string) $asked['session']['uuid'];
        $accepted = $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$uuid}/accept", ['allowControl' => true]));
        $this->assertSame('ACCEPTED', $accepted['session']['hostDecision']);

        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertSame([$uuid], array_column($me['pendingSessions'], 'uuid'), 'the computer now hosts it');
        $this->assertSame('REQUEST', $me['pendingSessions'][0]['accessMode']);
        $this->assertSame([], $me['incomingRequests']);

        $participant = Services::participantService()->findByUuidOrFail((string) $asked['participant']['uuid']);
        $this->assertSame('APPROVED', $participant['status']);
        $this->assertSame(ControlService::STATE_GRANTED, $participant['control_state']);

        $session = Services::sessionService()->findByUuidOrFail($uuid);
        $this->assertHasEvent($session, EventType::REMOTE_ACCESS_REQUESTED);
        $this->assertHasEvent($session, EventType::REMOTE_ACCESS_ACCEPTED);

        // Answering twice is refused.
        $this->assertSame('REQUEST_NOT_PENDING', $this->errorOf($this->postJson($this->asDevice($device), "devices/me/requests/{$uuid}/accept"), 409));
    }

    public function testAViewOnlyRequestNeverBecomesControlAndTheComputerCanKeepItViewOnly(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $helper = $this->makeIdentity('Arjun');

        $view = $this->dataOf($this->connect($helper, $remoteId, 'VIEW'), 201);
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$view['session']['uuid']}/accept", ['allowControl' => true]));
        $p = Services::participantService()->findByUuidOrFail((string) $view['participant']['uuid']);
        $this->assertSame('APPROVED', $p['status']);
        $this->assertSame(ControlService::STATE_NONE, $p['control_state'], 'view-only stays view-only');

        $other   = $this->makeIdentity('Kiran');
        $control = $this->dataOf($this->connect($other, $remoteId, 'CONTROL'), 201);
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$control['session']['uuid']}/accept", ['allowControl' => false]));
        $p = Services::participantService()->findByUuidOrFail((string) $control['participant']['uuid']);
        $this->assertSame(ControlService::STATE_NONE, $p['control_state'], 'the computer chose view only');
    }

    public function testDecliningOrExpiringARequestEndsItWithNothingToHost(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');

        $declined = $this->dataOf($this->connect($this->makeIdentity('Arjun'), $remoteId), 201);
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$declined['session']['uuid']}/decline"));
        $session = Services::sessionService()->findByUuidOrFail((string) $declined['session']['uuid']);
        $this->assertSame('DECLINED', $session['status']);
        $this->assertSame('DECLINED', $session['host_decision']);
        $this->assertSame('DENIED', Services::participantService()->findByUuidOrFail((string) $declined['participant']['uuid'])['status']);

        $expiring = $this->dataOf($this->connect($this->makeIdentity('Kiran'), $remoteId), 201);
        $this->db->table('remote_sessions')->where('uuid', $expiring['session']['uuid'])
            ->update(['request_expires_at' => gmdate('Y-m-d H:i:sP', time() - 5)]);

        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertSame([], $me['incomingRequests']);
        $this->assertSame([], $me['pendingSessions']);
        $session = Services::sessionService()->findByUuidOrFail((string) $expiring['session']['uuid']);
        $this->assertSame('EXPIRED', $session['host_decision']);
        $this->assertSame('EXPIRED', $session['status']);
        $this->assertSame('REQUEST_NOT_PENDING', $this->errorOf($this->postJson($this->asDevice($device), "devices/me/requests/{$expiring['session']['uuid']}/accept"), 409));
    }

    public function testTheRequesterCanWithdrawAndNobodyElseCan(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $helper = $this->makeIdentity('Arjun');
        $asked  = $this->dataOf($this->connect($helper, $remoteId), 201);
        $uuid   = (string) $asked['session']['uuid'];

        $this->errorOf($this->postJson($this->asPerson($this->makeIdentity('Stranger')), "connect/{$uuid}/cancel"), 404);

        $cancelled = $this->dataOf($this->postJson($this->asPerson($helper), "connect/{$uuid}/cancel"));
        $this->assertSame('CANCELLED', $cancelled['session']['hostDecision']);
        $this->assertSame('ENDED', $cancelled['session']['status']);

        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertSame([], $me['incomingRequests']);
    }

    /** Anybody who knows a Remote ID can ask: requests nobody accepted must not use up the month's sessions. */
    public function testRequestsNobodyAcceptedDoNotUseUpTheMonthsSessions(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $this->setEntitlement(null, ['max_monthly_sessions' => 1]);
        $stranger = $this->makeIdentity('Stranger');

        // Asked and declined, asked and withdrawn, and one still waiting: none of them counts.
        $first = $this->dataOf($this->connect($stranger, $remoteId), 201);
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$first['session']['uuid']}/decline"));
        $second = $this->dataOf($this->connect($stranger, $remoteId), 201);
        $this->dataOf($this->postJson($this->asPerson($stranger), "connect/{$second['session']['uuid']}/cancel"));
        $waiting = $this->dataOf($this->connect($stranger, $remoteId), 201);

        // The owner's one session of the month is still there to use; accepting the waiting request uses it.
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$waiting['session']['uuid']}/accept"));
        $this->assertSame('SESSION_QUOTA_REACHED', $this->errorOf($this->connect($this->makeIdentity('Arjun'), $remoteId), 403));
    }

    /** Unknown, offline, paused and unlinked computers all read the same to a caller. */
    public function testAnUnreachableComputerSaysNothingAboutWhy(): void
    {
        [$host, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $caller = $this->makeIdentity('Arjun');

        $this->assertSame('INVALID_REMOTE_ID', $this->errorOf($this->connect($caller, '12345'), 400));
        $this->assertSame('COMPUTER_UNAVAILABLE', $this->errorOf($this->connect($caller, $this->unusedId($remoteId)), 409));

        $this->db->table('remote_devices')->where('uuid', $device['device']['uuid'])->update(['last_seen_at' => '2020-01-01 00:00:00+00']);
        $this->assertSame('COMPUTER_UNAVAILABLE', $this->errorOf($this->connect($caller, $remoteId), 409));
        $this->markDeviceOnline((string) $device['device']['uuid']);

        $this->dataOf($this->patchJson($this->asDevice($device), 'devices/me/access', ['incomingRequestsEnabled' => false]));
        $this->assertSame('COMPUTER_UNAVAILABLE', $this->errorOf($this->connect($caller, $remoteId), 409));

        $this->assertSame(0, $this->db->table('remote_sessions')->countAllResults(), 'no session was created for any of them');
    }

    public function testFloodingOneComputerWithRequestsIsCut(): void
    {
        [, , $remoteId] = $this->onlineComputer('Meera', 'Office PC');

        for ($i = 0; $i < RemoteAccessService::MAX_REQUESTS_PER_MINUTE; $i++) {
            $this->dataOf($this->connect($this->makeIdentity('Caller ' . $i), $remoteId), 201);
        }

        $this->assertSame('COMPUTER_UNAVAILABLE', $this->errorOf($this->connect($this->makeIdentity('One too many'), $remoteId), 409));
    }

    // ------------------------------------------------- B: temporary password

    public function testATemporaryPasswordIsStrongSingleUseAndStoredOnlyAsAHash(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');

        $issued   = $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/temporary-password'))['temporaryPassword'];
        $password = (string) $issued['password'];
        $this->assertSame(TemporaryPasswords::LENGTH, strlen($password));
        $this->assertSame(TemporaryPasswords::LENGTH, strspn($password, TemporaryPasswords::ALPHABET));
        $this->assertMatchesRegularExpression('/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/', (string) $issued['formatted']);

        $stored = $this->db->table('remote_device_access_credentials')->get()->getResultArray();
        $this->assertCount(1, $stored);
        $this->assertStringNotContainsString($password, json_encode($stored));
        $this->assertStringNotContainsString($password, json_encode($this->db->table('remote_audit_logs')->get()->getResultArray()));

        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertTrue($me['access']['temporaryPassword']['live']);
        $this->assertArrayNotHasKey('password', $me['access']['temporaryPassword'], 'never echoed back');

        // Wrong: refused, flatly.
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($this->makeIdentity('Guess'), $remoteId, 'CONTROL', 'AAAA-BBBB-CCCC'), 403));
        $this->assertHasAudit(EventType::TEMPORARY_PASSWORD_REJECTED);

        // Right (lower case and spaces are fine): a request that still waits for Accept by default.
        $helper = $this->makeIdentity('Arjun');
        $asked  = $this->dataOf($this->connect($helper, $remoteId, 'CONTROL', strtolower(chunk_split($password, 4, ' '))), 201);
        $this->assertSame('TEMPORARY_PASSWORD', $asked['session']['requestMethod']);
        $this->assertSame('PENDING', $asked['session']['hostDecision']);

        // Spent: the same password does not work twice.
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($this->makeIdentity('Second'), $remoteId, 'CONTROL', $password), 403));
        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertFalse($me['access']['temporaryPassword']['live'], 'the app knows to show a new one');
    }

    public function testAutoAcceptConnectsAtOnceWithinTheProfileTheComputerChose(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $this->dataOf($this->patchJson($this->asDevice($device), 'devices/me/access', [
            'temporaryPasswordAutoAccept'  => true,
            'temporaryPasswordAllowControl' => false,
        ]));
        $this->assertHasAudit(EventType::DEVICE_ACCESS_SETTINGS_CHANGED);

        $password = $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/temporary-password'))['temporaryPassword']['password'];
        $asked    = $this->dataOf($this->connect($this->makeIdentity('Arjun'), $remoteId, 'CONTROL', (string) $password), 201);

        $this->assertSame('ACCEPTED', $asked['session']['hostDecision'], 'no second prompt');
        $this->assertSame('APPROVED', $asked['participant']['status']);
        $this->assertSame(ControlService::STATE_NONE, $asked['participant']['controlState'], 'the profile allowed viewing only');

        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertSame([(string) $asked['session']['uuid']], array_column($me['pendingSessions'], 'uuid'));
    }

    public function testRotatingInvalidatesTheOldPasswordAndTwoRedemptionsProduceOneSession(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $old = (string) $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/temporary-password'))['temporaryPassword']['password'];
        $new = (string) $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/temporary-password'))['temporaryPassword']['password'];

        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($this->makeIdentity('A'), $remoteId, 'VIEW', $old), 403));

        $row       = Services::deviceService()->findByUuidOrFail((string) $device['device']['uuid']);
        $passwords = Services::temporaryPasswords();
        $first     = $passwords->redeem($row, $new);
        $second    = $passwords->redeem($row, $new);
        $this->assertNotNull($first);
        $this->assertNull($second, 'the guarded UPDATE lets exactly one through');
    }

    public function testRepeatedWrongGuessesRevokeTheLivePassword(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $password = (string) $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/temporary-password'))['temporaryPassword']['password'];

        for ($i = 0; $i < TemporaryPasswords::MAX_FAILURES; $i++) {
            $this->errorOf($this->connect($this->makeIdentity('Guess ' . $i), $remoteId, 'VIEW', 'AAAA-BBBB-CCC' . $i), $i < 9 ? 403 : 409);
        }

        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($this->makeIdentity('Real'), $remoteId, 'VIEW', $password), 403));
        $this->assertSame(
            'TOO_MANY_ATTEMPTS',
            $this->db->table('remote_device_access_credentials')->get()->getRowArray()['revoked_reason'],
        );
    }

    public function testDisablingTemporaryPasswordsRevokesTheLiveOne(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $password = (string) $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/temporary-password'))['temporaryPassword']['password'];

        $this->dataOf($this->patchJson($this->asDevice($device), 'devices/me/access', ['temporaryPasswordEnabled' => false]));
        $this->assertSame('INVALID_CREDENTIAL', $this->errorOf($this->connect($this->makeIdentity('A'), $remoteId, 'VIEW', $password), 403));
        $this->assertSame('TEMPORARY_PASSWORD_DISABLED', $this->errorOf($this->postJson($this->asDevice($device), 'devices/me/temporary-password'), 409));
        $this->assertSame('INVALID_ACCESS_SETTING', $this->errorOf($this->patchJson($this->asDevice($device), 'devices/me/access', ['incomingRequestsEnabled' => 'yes']), 400));
    }

    // ------------------------------------------------ stop-all and unlinking

    public function testStopAllEndsEverythingAndTurnsEveryWayInOff(): void
    {
        [$host, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $this->db->table('remote_devices')->where('uuid', $device['device']['uuid'])
            ->update(['unattended_access_enabled' => true, 'unattended_enabled_at' => \App\Domain\Support\Clock::now()]);
        $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/temporary-password'));

        $running = $this->dataOf($this->connect($this->makeIdentity('Arjun'), $remoteId, 'CONTROL'), 201);
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$running['session']['uuid']}/accept", ['allowControl' => true]));
        $waiting = $this->dataOf($this->connect($this->makeIdentity('Kiran'), $remoteId), 201);

        $stopped = $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/stop-all'));
        $this->assertSame(2, $stopped['endedSessions']);
        $this->assertFalse($stopped['access']['incomingRequestsEnabled']);
        $this->assertFalse($stopped['access']['temporaryPassword']['live']);
        $this->assertNotNull($stopped['access']['incomingStoppedAt']);
        $this->assertHasAudit(EventType::INCOMING_ACCESS_STOPPED);

        foreach ([$running, $waiting] as $asked) {
            $this->assertTrue(\App\Domain\Session\SessionStatus::isTerminal(
                (string) Services::sessionService()->findByUuidOrFail((string) $asked['session']['uuid'])['status'],
            ));
        }

        $row = Services::deviceService()->findByUuidOrFail((string) $device['device']['uuid']);
        $this->assertFalse($row['unattended_access_enabled']);
        $this->assertSame('COMPUTER_UNAVAILABLE', $this->errorOf($this->connect($this->makeIdentity('After'), $remoteId), 409));

        // Requests come back with one switch; unattended access does not come back with it.
        $this->dataOf($this->patchJson($this->asDevice($device), 'devices/me/access', ['incomingRequestsEnabled' => true]));
        $this->dataOf($this->connect($this->makeIdentity('Later'), $remoteId), 201);
        $this->assertFalse(Services::deviceService()->findByUuidOrFail((string) $device['device']['uuid'])['unattended_access_enabled']);
    }

    public function testUnlinkingFromTheWebEndsItsSessionsRevokesItsPasswordAndRetiresItsId(): void
    {
        [$host, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $password = (string) $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/temporary-password'))['temporaryPassword']['password'];
        $running  = $this->dataOf($this->connect($this->makeIdentity('Arjun'), $remoteId, 'CONTROL'), 201);
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$running['session']['uuid']}/accept", ['allowControl' => true]));
        $deviceHeaders = $this->asDevice($device);

        $uuid = (string) $device['device']['uuid'];
        $this->dataOf($this->postJson($this->asPerson($host), "devices/{$uuid}/revoke", ['reason' => 'Sold the PC']));

        $session = Services::sessionService()->findByUuidOrFail((string) $running['session']['uuid']);
        $this->assertSame('ENDED', $session['status']);
        $this->assertSame('DEVICE_REVOKED', $session['end_reason']);
        $this->assertHasEvent($session, EventType::SESSION_ENDED_DEVICE_REVOKED);

        $this->assertSame('COMPUTER_UNAVAILABLE', $this->errorOf($this->connect($this->makeIdentity('After'), $remoteId, 'VIEW', $password), 409));
        $this->assertNotNull($this->db->table('remote_device_access_credentials')->get()->getRowArray()['revoked_at']);
        $this->errorOf($this->getJson($deviceHeaders, 'devices/me'), 401);

        $linked = $this->dataOf($this->getJson($this->asPerson($host), 'devices?linked=1'));
        $this->assertSame([], $linked['devices'], 'gone from My devices');

        // The ID is never handed to another computer.
        $this->assertSame($remoteId, (string) $this->db->table('remote_devices')->where('uuid', $uuid)->get()->getRowArray()['remote_id']);
        $other = $this->enrolDevice($host, null, ['deviceName' => 'Office PC']);
        $this->assertNotSame($remoteId, (string) $other['device']['remote_id']);
    }

    // ------------------------------------------------------------- renaming

    public function testRenamingFromTheComputerAndFromTheWebShareOneVersion(): void
    {
        [$host, $device] = $this->onlineComputer('Meera', 'Office PC');
        $uuid = (string) $device['device']['uuid'];

        $renamed = $this->dataOf($this->patchJson($this->asDevice($device), 'devices/me', ['deviceName' => 'Front desk', 'expectedNameVersion' => 1]));
        $this->assertSame('Front desk', $renamed['device']['deviceName']);
        $this->assertSame(2, $renamed['device']['nameVersion']);

        // A web page that read version 1 is told, rather than overwriting the newer name.
        $this->assertSame('DEVICE_NAME_CHANGED', $this->errorOf(
            $this->patchJson($this->asPerson($host), "devices/{$uuid}", ['deviceName' => 'Reception', 'expectedNameVersion' => 1]),
            409,
        ));

        $web = $this->dataOf($this->patchJson($this->asPerson($host), "devices/{$uuid}", ['deviceName' => 'Reception', 'expectedNameVersion' => 2]));
        $this->assertSame('Reception', $web['device']['deviceName']);
        $this->assertSame(3, $web['device']['nameVersion']);

        $me = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));
        $this->assertSame('Reception', $me['device']['deviceName']);
    }

    // ----------------------------------------------------------- favourites

    public function testFavouritesAreLabelsThatRevealNothingAboutStrangersComputers(): void
    {
        [$host, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        [, , $strangerId]           = $this->onlineComputer('Stranger', 'Their PC');

        $own = $this->dataOf($this->postJson($this->asPerson($host), 'favourites', ['remoteId' => $this->spaced($remoteId), 'label' => 'My office']), 201)['favourite'];
        $this->assertTrue($own['ownComputer']);
        $this->assertSame('ONLINE', $own['presence']);
        $this->assertSame('Office PC', $own['deviceName']);

        $theirs = $this->dataOf($this->postJson($this->asPerson($host), 'favourites', ['remoteId' => $strangerId, 'label' => 'Client']), 201)['favourite'];
        $this->assertFalse($theirs['ownComputer']);
        $this->assertSame('UNKNOWN', $theirs['presence'], 'an address book is not a way to watch somebody');
        $this->assertNull($theirs['deviceName']);
        $this->assertNull($theirs['deviceUuid']);

        // Saving the same ID again updates the label instead of duplicating it.
        $this->dataOf($this->postJson($this->asPerson($host), 'favourites', ['remoteId' => $strangerId, 'label' => 'Client — accounts']), 201);
        $list = $this->dataOf($this->getJson($this->asPerson($host), 'favourites'))['favourites'];
        $this->assertCount(2, $list);
        $this->assertContains('Client — accounts', array_column($list, 'label'));

        $unpinned = $this->dataOf($this->patchJson($this->asPerson($host), "favourites/{$own['uuid']}", ['pinned' => false]))['favourite'];
        $this->assertFalse($unpinned['pinned']);

        // Somebody else cannot see, change or remove them.
        $other = $this->makeIdentity('Other');
        $this->assertSame([], $this->dataOf($this->getJson($this->asPerson($other), 'favourites'))['favourites']);
        $this->errorOf($this->deleteJson($this->asPerson($other), "favourites/{$own['uuid']}"), 404);

        // Removing a favourite removes the label and nothing else.
        $this->assertSame(204, $this->deleteJson($this->asPerson($host), "favourites/{$own['uuid']}")->response()->getStatusCode());
        $this->assertSame('ACTIVE', Services::deviceService()->findByUuidOrFail((string) $device['device']['uuid'])['status']);
        $this->assertSame('INVALID_REMOTE_ID', $this->errorOf($this->postJson($this->asPerson($host), 'favourites', ['remoteId' => '12']), 400));
    }

    public function testTheDesktopAppReadsItsOwnersFavouritesAndNobodyElses(): void
    {
        [$host, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        [, $strangerDevice, $strangerId] = $this->onlineComputer('Stranger', 'Their PC');

        $this->dataOf($this->postJson($this->asPerson($host), 'favourites', ['remoteId' => $remoteId, 'label' => 'My office']), 201);
        $this->dataOf($this->postJson($this->asPerson($host), 'favourites', ['remoteId' => $strangerId, 'label' => 'Client']), 201);

        $mine = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me/favourites'))['favourites'];
        $byLabel = array_column($mine, null, 'label');
        $this->assertEqualsCanonicalizing(['My office', 'Client'], array_keys($byLabel));
        $this->assertSame('ONLINE', $byLabel['My office']['presence'], 'their own computer shows whether it is there');
        $this->assertSame('UNKNOWN', $byLabel['Client']['presence'], 'somebody else\'s never does');

        $this->assertSame([], $this->dataOf($this->getJson($this->asDevice($strangerDevice), 'devices/me/favourites'))['favourites']);
    }

    // ------------------------------------------------------------- helpers

    /** @return array{0: \App\Domain\Auth\RemoteIdentity, 1: array<string, mixed>, 2: string} */
    private function onlineComputer(string $owner, string $name): array
    {
        $identity = $this->makeIdentity($owner);
        $device   = $this->enrolDevice($identity, null, ['deviceName' => $name]);
        $this->markDeviceOnline((string) $device['device']['uuid']);

        return [$identity, $device, (string) $device['device']['remote_id']];
    }

    private function connect(\App\Domain\Auth\RemoteIdentity $caller, string $remoteId, string $mode = 'VIEW', ?string $password = null): TestResponse
    {
        $body = ['remoteId' => $remoteId, 'mode' => $mode];
        if ($password !== null) {
            $body['temporaryPassword'] = $password;
        }

        return $this->postJson($this->asPerson($caller), 'connect', $body);
    }

    private function spaced(string $id): string
    {
        return (string) RemoteIds::format($id);
    }

    private function unusedId(string $taken): string
    {
        do {
            $id = RemoteIds::generate();
        } while ($id === $taken || $this->db->table('remote_devices')->where('remote_id', $id)->countAllResults() > 0);

        return $id;
    }

    /** @param array<string, string> $headers */
    private function patchJson(array $headers, string $path, array $body = []): TestResponse
    {
        return $this->withHeaders($headers)->withBodyFormat('json')->patch('v1/remote/' . $path, $body);
    }

    /** @param array<string, string> $headers */
    private function deleteJson(array $headers, string $path): TestResponse
    {
        return $this->withHeaders($headers)->delete('v1/remote/' . $path);
    }
}
