<?php

declare(strict_types=1);

namespace Tests\Session;

use App\Domain\Auth\RemoteIdentity;
use App\Domain\Session\ParticipantService;
use App\Domain\Session\SessionEndCause;
use App\Domain\Session\SessionStatus;
use App\Domain\Support\Clock;
use CodeIgniter\Test\FeatureTestTrait;
use CodeIgniter\Test\TestResponse;
use Config\Services;
use Tests\Support\DeviceApiRequests;
use Tests\Support\RemoteTestCase;

/**
 * How a session ended: what is recorded when it ends (`end_cause`, `end_detail`), the outcome the history
 * shows for it, "Connect again", and who may read the addresses involved.
 *
 * @internal
 */
final class SessionOutcomeTest extends RemoteTestCase
{
    use FeatureTestTrait;
    use DeviceApiRequests;

    // ------------------------------------------------------- ended by a person

    public function testAnEndIsRecordedAndReadsAsYouOrTheOtherPersonDependingOnWhoLooks(): void
    {
        [$host, $helper, $session] = $this->runningSession();

        $ended = $this->dataOf($this->postJson($this->asPerson($helper), "sessions/{$session['uuid']}/end"));
        $this->assertSame('ENDED_BY_YOU', $ended['outcome']['code']);

        $row = $this->reload($session);
        $this->assertSame(SessionEndCause::ENDED_BY_USER, $row['end_cause']);
        $this->assertNull($row['end_detail']);
        $this->assertSame($helper->id, (int) $row['ended_by_user_id']);

        $mine = $this->historyRow($helper, (string) $session['uuid']);
        $this->assertSame(
            ['code' => 'ENDED_BY_YOU', 'label' => 'Ended by you', 'fault' => false, 'detail' => null],
            array_diff_key($mine['outcome'], ['at' => true]),
        );
        $this->assertNotNull($mine['outcome']['at']);

        $theirs = $this->historyRow($host, (string) $session['uuid']);
        $this->assertSame('ENDED_BY_OTHER', $theirs['outcome']['code']);
        $this->assertSame('Ended by the other person', $theirs['outcome']['label']);
        $this->assertFalse($theirs['outcome']['fault']);
    }

    public function testASessionStillRunningIsInProgress(): void
    {
        [$host, , $session] = $this->runningSession();

        $row = $this->historyRow($host, (string) $session['uuid']);
        $this->assertSame('IN_PROGRESS', $row['outcome']['code']);
        $this->assertSame('In progress', $row['outcome']['label']);
        $this->assertNull($row['outcome']['at']);
    }

    // ------------------------------------------------------------------ faults

    public function testAnEndPressedWhileTheConnectionWasInterruptedIsRecordedAsADroppedConnection(): void
    {
        [$host, $helper, $session, $seat] = $this->runningSession();

        // Arjun's browser reports its own connection interrupted, and never reports it restored.
        $this->postJson($this->asPerson($helper), "sessions/{$session['uuid']}/participants/{$seat['uuid']}/presence", [
            'connectionState' => 'INTERRUPTED',
        ])->assertOK();

        $this->dataOf($this->postJson($this->asPerson($host), "sessions/{$session['uuid']}/end"));

        $row = $this->reload($session);
        $this->assertSame('ENDED_BY_USER', $row['end_reason'], 'what closed it is unchanged');
        $this->assertSame(SessionEndCause::CONNECTION_LOST, $row['end_cause']);
        $this->assertStringContainsString('reported by Arjun', (string) $row['end_detail']);
        $this->assertStringContainsString('UTC', (string) $row['end_detail']);
        $this->assertSame($host->id, (int) $row['ended_by_user_id'], 'who pressed End is still recorded');

        $outcome = $this->historyRow($host, (string) $session['uuid'])['outcome'];
        $this->assertSame('CONNECTION_LOST', $outcome['code']);
        $this->assertSame('Connection dropped', $outcome['label']);
        $this->assertTrue($outcome['fault']);
        $this->assertSame($row['end_detail'], $outcome['detail']);
        $this->assertNotNull($outcome['at']);
    }

    public function testAConnectionThatCameBackIsNotAFault(): void
    {
        [$host, $helper, $session, $seat] = $this->runningSession();

        foreach (['INTERRUPTED', 'CONNECTED'] as $state) {
            $this->postJson($this->asPerson($helper), "sessions/{$session['uuid']}/participants/{$seat['uuid']}/presence", [
                'connectionState' => $state,
            ])->assertOK();
        }

        $this->dataOf($this->postJson($this->asPerson($host), "sessions/{$session['uuid']}/end"));

        $this->assertSame(SessionEndCause::ENDED_BY_USER, $this->reload($session)['end_cause']);
    }

    public function testSomebodyWhoWentSilentWithoutLeavingIsADroppedConnection(): void
    {
        [$host, , $session, $seat] = $this->runningSession();

        $this->db->table('remote_participants')->where('uuid', $seat['uuid'])
            ->update(['last_seen_at' => Clock::in(-600)]);

        Services::sessionService()->end($this->reload($session), $host);

        $row = $this->reload($session);
        $this->assertSame(SessionEndCause::CONNECTION_LOST, $row['end_cause']);
        $this->assertStringContainsString('Arjun stopped responding without leaving', (string) $row['end_detail']);
    }

    public function testASessionNobodyEverConnectedToHasNoConnectionToDrop(): void
    {
        $host    = $this->makeIdentity('Meera');
        $session = $this->makeSession($host);

        // The host's own page has been closed for ten minutes, and nobody ever joined.
        $this->db->table('remote_participants')->where('session_id', $session['id'])
            ->update(['last_seen_at' => Clock::in(-600), 'connection_state' => 'INTERRUPTED']);

        Services::sessionService()->end($this->reload($session), $host);

        $this->assertSame(SessionEndCause::ENDED_BY_USER, $this->reload($session)['end_cause']);
    }

    public function testAClientCanSayTheEndWasAnErrorAndWhatFailed(): void
    {
        [$host, , $session] = $this->runningSession();

        $this->dataOf($this->postJson($this->asPerson($host), "sessions/{$session['uuid']}/end", [
            'reason' => 'ERROR',
            'detail' => "The screen capture stopped:\n  the display driver was reset.",
        ]));

        $row = $this->reload($session);
        $this->assertSame(SessionEndCause::ERROR, $row['end_cause']);
        $this->assertSame('The screen capture stopped: the display driver was reset.', $row['end_detail']);

        $outcome = $this->historyRow($host, (string) $session['uuid'])['outcome'];
        $this->assertSame('ERROR', $outcome['code']);
        $this->assertSame('Ended by an error', $outcome['label']);
        $this->assertTrue($outcome['fault']);
        $this->assertSame($row['end_detail'], $outcome['detail']);
    }

    // -------------------------------------------------------------- time limit

    public function testReachingTheTimeLimitIsItsOwnOutcomeUnlessTheConnectionHadAlreadyDropped(): void
    {
        [$host, , $clean] = $this->runningSession();
        $this->db->table('remote_sessions')->where('id', $clean['id'])->update(['expires_at' => Clock::in(-5)]);

        $row = $this->reload($clean);
        $this->assertSame(SessionStatus::EXPIRED, $row['status']);
        $this->assertSame(SessionEndCause::TIME_LIMIT, $row['end_cause']);
        $this->assertSame('Reached its time limit', $this->historyRow($host, (string) $clean['uuid'])['outcome']['label']);

        [$host2, , $dropped, $seat] = $this->runningSession('Kiran', 'Ravi');
        $this->db->table('remote_participants')->where('uuid', $seat['uuid'])->update(['connection_state' => 'INTERRUPTED']);
        $this->db->table('remote_sessions')->where('id', $dropped['id'])->update(['expires_at' => Clock::in(-5)]);

        $row = $this->reload($dropped);
        $this->assertSame(SessionStatus::EXPIRED, $row['status']);
        $this->assertSame(SessionEndCause::CONNECTION_LOST, $row['end_cause']);
        $this->assertStringContainsString('then reached its time limit', (string) $row['end_detail']);
        $this->assertTrue($this->historyRow($host2, (string) $dropped['uuid'])['outcome']['fault']);
    }

    // ------------------------------------------------- requests by Remote ID

    public function testDeclinedUnansweredWithdrawnAndStoppedRequestsEachSayWhatHappened(): void
    {
        [$owner, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');

        $declined = $this->dataOf($this->connect($this->makeIdentity('Arjun'), $remoteId), 201)['session']['uuid'];
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$declined}/decline"));

        $unanswered = $this->dataOf($this->connect($this->makeIdentity('Kiran'), $remoteId), 201)['session']['uuid'];
        $this->db->table('remote_sessions')->where('uuid', $unanswered)
            ->update(['request_expires_at' => gmdate('Y-m-d H:i:sP', time() - 5)]);
        $this->dataOf($this->getJson($this->asDevice($device), 'devices/me'));

        $asker     = $this->makeIdentity('Ravi');
        $withdrawn = $this->dataOf($this->connect($asker, $remoteId), 201)['session']['uuid'];
        $this->dataOf($this->postJson($this->asPerson($asker), "connect/{$withdrawn}/cancel"));

        $stopped = $this->dataOf($this->connect($this->makeIdentity('Divya'), $remoteId), 201)['session']['uuid'];
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$stopped}/accept"));
        $this->dataOf($this->postJson($this->asDevice($device), 'devices/me/stop-all'));

        $expected = [
            $declined   => [SessionEndCause::REQUEST_DECLINED, 'Declined'],
            $unanswered => [SessionEndCause::REQUEST_EXPIRED, 'Not answered (request expired)'],
            $withdrawn  => [SessionEndCause::REQUEST_CANCELLED, 'Request withdrawn'],
            $stopped    => [SessionEndCause::STOPPED_BY_OWNER, 'Stopped by the computer’s owner'],
        ];

        foreach ($expected as $uuid => [$cause, $label]) {
            $this->assertSame($cause, Services::sessionService()->findByUuidOrFail($uuid)['end_cause']);

            // The computer's owner reads all four in their history.
            $outcome = $this->historyRow($owner, $uuid)['outcome'];
            $this->assertSame($cause, $outcome['code']);
            $this->assertSame($label, $outcome['label']);
            $this->assertFalse($outcome['fault']);
        }

        // The desktop app's own history carries the same outcome, beside the fields it already had.
        $own = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me/history'))['sessions'];
        $byUuid = array_column($own, null, 'uuid');
        $this->assertSame('Declined', $byUuid[$declined]['outcome']['label']);
        $this->assertSame('STOPPED_BY_OWNER', $byUuid[$stopped]['outcome']['code']);
        $this->assertArrayHasKey('status', $byUuid[$stopped]);
        $this->assertArrayHasKey('peers', $byUuid[$stopped]);
    }

    // ------------------------------------------------------------- older rows

    public function testARowFromBeforeTheCauseWasRecordedIsReadFromItsReasonAndNeverGuessed(): void
    {
        [$host, $helper, $session] = $this->runningSession();
        Services::sessionService()->end($this->reload($session), $host);

        $as = function (array $columns) use ($session, $helper): array {
            $this->db->table('remote_sessions')->where('id', $session['id'])->update($columns);

            return $this->historyRow($helper, (string) $session['uuid'])['outcome'];
        };

        // The reason is a fact, and is enough for these.
        $this->assertSame('ENDED_BY_OTHER', $as(['end_cause' => null, 'end_reason' => 'ENDED_BY_USER'])['code']);
        $this->assertSame('TIME_LIMIT', $as(['end_cause' => null, 'end_reason' => 'EXPIRED'])['code']);
        $this->assertSame('COMPUTER_REMOVED', $as(['end_cause' => null, 'end_reason' => 'DEVICE_REVOKED'])['code']);

        // Nothing recorded, or something nobody knows the meaning of: say so.
        foreach ([null, 'CLIENT_CLOSED'] as $reason) {
            $outcome = $as(['end_cause' => null, 'end_reason' => $reason]);
            $this->assertSame('NOT_RECORDED', $outcome['code']);
            $this->assertSame('Ended (cause not recorded)', $outcome['label']);
            $this->assertFalse($outcome['fault']);
            $this->assertNull($outcome['detail']);
        }

        // A fault recorded without a detail still says it has none.
        $outcome = $as(['end_cause' => 'CONNECTION_LOST', 'end_detail' => null]);
        $this->assertTrue($outcome['fault']);
        $this->assertSame('The connection was lost. No further detail was recorded.', $outcome['detail']);
    }

    // ----------------------------------------------------------- connect again

    public function testTheEndedSessionTellsWhoConnectedHowToAskTheSameComputerAgain(): void
    {
        [$owner, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $helper = $this->makeIdentity('Arjun');

        $asked = $this->dataOf($this->connect($helper, $remoteId, 'CONTROL'), 201);
        $uuid  = (string) $asked['session']['uuid'];
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$uuid}/accept", ['allowControl' => true]));
        $this->dataOf($this->postJson($this->asPerson($helper), "sessions/{$uuid}/end"));

        $detail = $this->dataOf($this->getJson($this->asPerson($helper), "sessions/{$uuid}"));
        $this->assertSame([
            'kind'         => 'REMOTE_ID',
            'remoteId'     => \App\Domain\Access\RemoteIds::format($remoteId),
            'mode'         => 'CONTROL',
            'computerName' => 'Office PC',
        ], $detail['reconnect']);
        $this->assertSame('ENDED_BY_YOU', $detail['outcome']['code']);

        // Connecting again is a new request the computer is asked about: nothing was left approved.
        $again = $this->dataOf($this->connect($helper, $remoteId, 'CONTROL'), 201);
        $this->assertNotSame($uuid, $again['session']['uuid']);
        $this->assertSame('PENDING', $again['session']['hostDecision']);
        $this->assertSame('REQUESTED', $again['participant']['status']);

        // A session joined by its code has no computer to ask again.
        [$host, , $browser] = $this->runningSession('Kiran', 'Ravi');
        Services::sessionService()->end($this->reload($browser), $host);
        $this->assertNull($this->dataOf($this->getJson($this->asPerson($host), "sessions/{$browser['uuid']}"))['reconnect']);

        // A computer that has since been removed cannot be asked again.
        Services::deviceService()->revoke($owner, (string) $device['device']['uuid']);
        $this->assertNull($this->dataOf($this->getJson($this->asPerson($helper), "sessions/{$uuid}"))['reconnect']);
    }

    // --------------------------------------------------------------- addresses

    public function testTheAddressesOfASessionAreForThoseWhoWereInItOrOwnItsComputerAndNobodyElse(): void
    {
        [$owner, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $helper   = $this->makeIdentity('Arjun');
        $stranger = $this->makeIdentity('Kiran');

        $asked = $this->dataOf($this->connect($helper, $remoteId, 'VIEW'), 201);
        $uuid  = (string) $asked['session']['uuid'];
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$uuid}/accept"));
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/sessions/{$uuid}/join"));

        // What each side was recorded as joining from.
        $session = Services::sessionService()->findByUuidOrFail($uuid);
        $this->db->table('remote_participants')->where('uuid', $asked['participant']['uuid'])->update(['ip' => '198.51.100.7']);
        $this->db->table('remote_participants')->where('session_id', $session['id'])->where('device_id IS NOT NULL', null, false)
            ->update(['ip' => '203.0.113.9']);

        $forHelper = $this->dataOf($this->getJson($this->asPerson($helper), "sessions/{$uuid}/addresses"));
        $this->assertSame($uuid, $forHelper['sessionUuid']);
        $this->assertSame(0, $forHelper['notRecorded']);
        $this->assertNull($forHelper['note']);

        $byKind = array_column($forHelper['addresses'], null, 'kind');
        $this->assertCount(2, $forHelper['addresses'], 'the owner’s unused seat is not somebody who was in the session');
        $this->assertSame(
            ['kind' => 'COMPUTER', 'name' => 'Office PC', 'ownerName' => 'Meera', 'isYou' => false, 'isYours' => false, 'tookPart' => true, 'ip' => '203.0.113.9', 'source' => 'JOIN'],
            $byKind['COMPUTER'],
        );
        $this->assertSame(
            ['kind' => 'PERSON', 'name' => 'Arjun', 'ownerName' => null, 'isYou' => true, 'isYours' => false, 'tookPart' => true, 'ip' => '198.51.100.7', 'source' => 'JOIN'],
            $byKind['PERSON'],
        );

        // The computer's owner, who was never in the room, may read them too.
        $forOwner = array_column($this->dataOf($this->getJson($this->asPerson($owner), "sessions/{$uuid}/addresses"))['addresses'], null, 'kind');
        $this->assertTrue($forOwner['COMPUTER']['isYours']);
        $this->assertFalse($forOwner['PERSON']['isYou']);
        $this->assertSame('198.51.100.7', $forOwner['PERSON']['ip']);

        // Somebody else cannot: the same answer as for a session that does not exist.
        $this->assertSame('NOT_FOUND', $this->errorOf($this->getJson($this->asPerson($stranger), "sessions/{$uuid}/addresses"), 404));
        $this->assertSame('NOT_FOUND', $this->errorOf(
            $this->getJson($this->asPerson($stranger), 'sessions/' . \App\Domain\Support\Ids::uuid4() . '/addresses'),
            404,
        ));

        // Nor a computer, nor anybody not signed in.
        $this->getJson($this->asDevice($device), "sessions/{$uuid}/addresses")->assertStatus(401);
        $this->getJson([], "sessions/{$uuid}/addresses")->assertStatus(401);

        // The history itself still carries no address.
        $this->assertStringNotContainsString('198.51.100.7', json_encode($this->historyRow($helper, $uuid), JSON_THROW_ON_ERROR));
    }

    public function testTheDesktopAppReadsTheSecurityRecordOfASessionInItsHistory(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        [, $strangerPc]        = $this->onlineComputer('Kiran', 'Kiran PC');
        $helper                = $this->makeIdentity('Arjun');

        $asked = $this->dataOf($this->connect($helper, $remoteId, 'VIEW'), 201);
        $uuid  = (string) $asked['session']['uuid'];
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$uuid}/accept"));
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/sessions/{$uuid}/join"));
        $this->db->table('remote_participants')->where('uuid', $asked['participant']['uuid'])->update(['ip' => '198.51.100.7']);

        // The owner's computer: every address, whose each is, and the timeline.
        $record = $this->dataOf($this->getJson($this->asDevice($device), "devices/me/sessions/{$uuid}/record"));
        $this->assertSame($uuid, $record['sessionUuid']);
        $byKind = array_column($record['addresses'], null, 'kind');
        $this->assertSame('198.51.100.7', $byKind['PERSON']['ip']);
        $this->assertSame('Arjun', $byKind['PERSON']['name']);
        $this->assertTrue($byKind['COMPUTER']['isYours']);
        $this->assertContains('REMOTE_ACCESS_REQUESTED', array_column($record['events'], 'eventType'));

        // A computer of somebody who had nothing to do with it: the same 404 as no session at all.
        $this->assertSame('NOT_FOUND', $this->errorOf($this->getJson($this->asDevice($strangerPc), "devices/me/sessions/{$uuid}/record"), 404));
        $this->assertSame('NOT_FOUND', $this->errorOf(
            $this->getJson($this->asDevice($device), 'devices/me/sessions/' . \App\Domain\Support\Ids::uuid4() . '/record'),
            404,
        ));

        // Not for a person's browser, nor anybody not signed in.
        $this->getJson($this->asPerson($helper), "devices/me/sessions/{$uuid}/record")->assertStatus(401);
        $this->getJson([], "devices/me/sessions/{$uuid}/record")->assertStatus(401);
    }

    public function testOrganisationWideHistoryDoesNotOpenTheAddresses(): void
    {
        $host    = $this->makeIdentity('Meera');
        $admin   = $this->makeIdentity('Divya');
        $company = $this->makeCompany(481, 'ABC');
        $this->grantCompanyAccess($host, $company);
        $this->grantCompanyAccess($admin, $company, 'COMPANY_ADMIN', true);

        $session = $this->makeSession($host, 'COMPANY', $company);

        // The administrator can open the session through the organisation's history …
        $this->assertTrue(Services::sessionService()->canAccess($this->reload($session), $admin));
        // … and that alone does not show them who connected from where.
        $this->assertSame('NOT_FOUND', $this->errorOf($this->getJson($this->asPerson($admin), "sessions/{$session['uuid']}/addresses"), 404));
        $this->dataOf($this->getJson($this->asPerson($host), "sessions/{$session['uuid']}/addresses"));
    }

    public function testAnAddressThatWasNotKeptIsSaidToBeNotRecordedAndAnOlderRequestIsReadFromItsRecord(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $helper = $this->makeIdentity('Arjun');

        $asked = $this->dataOf($this->connect($helper, $remoteId, 'VIEW'), 201);
        $uuid  = (string) $asked['session']['uuid'];
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$uuid}/accept"));

        // As a session from before addresses were kept on the seats: neither row has one, and the request is in
        // the security record with the address it came from.
        $session = Services::sessionService()->findByUuidOrFail($uuid);
        $this->db->table('remote_participants')->where('session_id', $session['id'])->update(['ip' => null]);
        // (Under test the security record has no address, there being no web request: the row is written again
        // here as a web request writes it. The trail is append-only, so it is a new row, not a changed one.)
        $entry = $this->db->table('remote_audit_logs')
            ->where('session_uuid', $uuid)
            ->where('participant_uuid', $asked['participant']['uuid'])
            ->where('actor_user_id', $helper->id)
            ->where('event', \App\Domain\Audit\EventType::REMOTE_ACCESS_REQUESTED)
            ->get()->getRowArray();
        $this->assertNotNull($entry, 'the request is in the security record');
        unset($entry['id']);
        $this->db->table('remote_audit_logs')->insert(['uuid' => \App\Domain\Support\Ids::uuid4(), 'ip' => '198.51.100.44'] + $entry);
        // The computer's answer is there too, made by the computer and not by the person: never read as theirs.
        $this->db->table('remote_audit_logs')->insert([
            'uuid' => \App\Domain\Support\Ids::uuid4(), 'ip' => '203.0.113.200', 'actor_type' => 'DEVICE',
            'event' => \App\Domain\Audit\EventType::REMOTE_ACCESS_ACCEPTED,
        ] + $entry);

        $read   = $this->dataOf($this->getJson($this->asPerson($helper), "sessions/{$uuid}/addresses"));
        $byKind = array_column($read['addresses'], null, 'kind');

        $this->assertSame('198.51.100.44', $byKind['PERSON']['ip']);
        $this->assertSame('ACTIVITY', $byKind['PERSON']['source']);
        $this->assertNull($byKind['COMPUTER']['ip'], 'the computer’s address is never taken from anybody else’s request');
        $this->assertNull($byKind['COMPUTER']['source']);
        $this->assertSame(1, $read['notRecorded']);
        $this->assertStringContainsString('not recorded', (string) $read['note']);
    }

    public function testJoiningKeepsTheAddressOfWhoeverIsJoining(): void
    {
        [, $device, $remoteId] = $this->onlineComputer('Meera', 'Office PC');
        $helper = $this->makeIdentity('Arjun');

        $asked = $this->dataOf($this->connect($helper, $remoteId, 'VIEW'), 201);
        $uuid  = (string) $asked['session']['uuid'];
        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$uuid}/accept"));

        $session = Services::sessionService()->findByUuidOrFail($uuid);
        $seat    = fn (): array => $this->db->table('remote_participants')
            ->where('session_id', $session['id'])->where('device_id IS NOT NULL', null, false)->get()->getRowArray();

        $this->assertNotNull(
            Services::participantService()->findByUuidOrFail((string) $asked['participant']['uuid'])['ip'],
            'the request keeps where it came from',
        );
        $this->assertNull($seat()['ip'], 'the computer has not joined yet, and the request’s address is not its own');

        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/sessions/{$uuid}/join"));
        $this->assertNotNull($seat()['ip'], 'kept when the computer itself joins');
    }

    // ----------------------------------------------------------------- helpers

    /**
     * A browser session with its host and one admitted, joined viewer, running.
     *
     * @return array{0: RemoteIdentity, 1: RemoteIdentity, 2: array<string, mixed>, 3: array<string, mixed>}
     */
    private function runningSession(string $hostName = 'Meera', string $helperName = 'Arjun'): array
    {
        $host    = $this->makeIdentity($hostName);
        $helper  = $this->makeIdentity($helperName);
        $session = $this->makeSession($host);
        $people  = Services::participantService();

        $seat = $people->requestJoin($session, $helper, $helper->displayName, ParticipantService::ROLE_VIEWER);
        $people->approve($session, (string) $seat['uuid'], $host);
        $seat = $people->markJoined($session, (string) $seat['uuid']);

        return [$host, $helper, Services::sessionService()->markActive($this->reload($session)), $seat];
    }

    /** @return array<string, mixed> the session's row in this person's `GET /sessions/history` */
    private function historyRow(RemoteIdentity $who, string $uuid): array
    {
        $response = $this->getJson($this->asPerson($who), 'sessions/history?limit=100');
        $this->assertSame(200, $response->response()->getStatusCode(), (string) $response->getJSON());

        $rows = json_decode((string) $response->getJSON(), true, 512, JSON_THROW_ON_ERROR)['data'];
        $row  = array_column($rows, null, 'uuid')[$uuid] ?? null;
        $this->assertNotNull($row, 'the session is in this person’s history');

        return $row;
    }

    /** @return array{0: RemoteIdentity, 1: array<string, mixed>, 2: string} */
    private function onlineComputer(string $owner, string $name): array
    {
        $identity = $this->makeIdentity($owner);
        $device   = $this->enrolDevice($identity, null, ['deviceName' => $name]);
        $this->markDeviceOnline((string) $device['device']['uuid']);

        return [$identity, $device, (string) $device['device']['remote_id']];
    }

    private function connect(RemoteIdentity $caller, string $remoteId, string $mode = 'VIEW'): TestResponse
    {
        return $this->postJson($this->asPerson($caller), 'connect', ['remoteId' => $remoteId, 'mode' => $mode]);
    }
}
