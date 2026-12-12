<?php

declare(strict_types=1);

namespace Tests\Access;

use App\Domain\Access\RemoteIds;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Support\Ids;
use CodeIgniter\Test\FeatureTestTrait;
use CodeIgniter\Test\TestResponse;
use Config\Services;
use Tests\Support\DeviceApiRequests;
use Tests\Support\FakeContactsClient;
use Tests\Support\RemoteTestCase;

/**
 * A contact's card in AICOUNTLY Remote: reading it, changing it and merging two
 * are done in AICOUNTLY Contacts as the caller, and a contact's old computers
 * can be taken off the caller's own list without touching the computers.
 *
 * @internal
 */
final class RemoteContactCardTest extends RemoteTestCase
{
    use FeatureTestTrait;
    use DeviceApiRequests;

    private FakeContactsClient $contacts;

    protected function setUp(): void
    {
        parent::setUp();

        $this->contacts = new FakeContactsClient();
        Services::injectMock('contactsClient', $this->contacts);
        Services::injectMock('remoteContacts', null);
    }

    // ------------------------------------------------------------------ card

    public function testTheCardIsReadFromContactsNow(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $this->met($meera, $arjun);

        $id = $this->contacts->add($this->sesKey($meera), [
            'displayName'      => 'Arjun Shah',
            'organizationName' => 'Shah & Co',
            'emails'           => [['value' => 'arjun@example.test', 'label' => 'work'], ['value' => 'arjun.home@example.test']],
            'phones'           => [['value' => '+919820000000']],
            'note'             => 'Auditor',
            'version'          => 4,
        ]);

        $this->assertSame([
            'contact' => [
                'id'               => $id,
                'displayName'      => 'Arjun Shah',
                'organisationName' => 'Shah & Co',
                'emails'           => ['arjun@example.test', 'arjun.home@example.test'],
                'phones'           => ['+919820000000'],
                'remoteUser'       => true,
                'note'             => 'Auditor',
                'version'          => 4,
            ],
        ], $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$id}")));
    }

    public function testSomebodyElsesCardIsNotFound(): void
    {
        $meera = $this->makeIdentity('Meera');
        $kavya = $this->makeIdentity('Kavya');
        $id    = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun']);

        $this->assertSame('NOT_FOUND', $this->errorOf($this->getJson($this->asPerson($kavya), "contacts/{$id}"), 404));
        $this->assertSame('NOT_FOUND', $this->errorOf($this->getJson($this->asPerson($meera), 'contacts/not-an-id'), 404));
        $this->assertSame('NOT_FOUND', $this->errorOf($this->getJson($this->asPerson($meera), 'contacts/' . Ids::uuid4()), 404));
    }

    // ------------------------------------------------------------------ edit

    public function testAnEditGoesToContactsAsTheCallerAndChangesOnlyWhatWasSent(): void
    {
        $meera = $this->makeIdentity('Meera');
        $id    = $this->contacts->add($this->sesKey($meera), [
            'displayName'      => 'Ashish Jalota',
            'organizationName' => 'Old & Co',
            'emails'           => [['value' => 'Ashish@Example.test', 'label' => 'work']],
            'phones'           => [['value' => '+919820000000', 'label' => 'mobile']],
            'note'             => 'Keep me',
            'version'          => 3,
        ]);

        $saved = $this->dataOf($this->patchJson($this->asPerson($meera), "contacts/{$id}", [
            'displayName'      => '  Ashish  Jalota (CA) ',
            'organisationName' => '',
            'emails'           => ['ashish@example.test', 'ashish.new@example.test'],
            'expectedVersion'  => 3,
        ]))['contact'];

        $this->assertSame('Ashish  Jalota (CA)', $saved['displayName']);
        $this->assertNull($saved['organisationName']);
        $this->assertSame(['Ashish@Example.test', 'ashish.new@example.test'], $saved['emails']);
        $this->assertSame(['+919820000000'], $saved['phones']);
        $this->assertSame('Keep me', $saved['note']);
        $this->assertSame(4, $saved['version']);

        // One change, sent to Contacts with her own session; phones and the note were not sent at all,
        // and the address Contacts already held went back as it was, label and all.
        $this->assertCount(1, $this->contacts->updated);
        $sent = $this->contacts->updated[0];
        $this->assertSame([$this->sesKey($meera), $id, 3], [$sent['sesKey'], $sent['id'], $sent['expectedVersion']]);
        $this->assertSame([
            'displayName'      => 'Ashish  Jalota (CA)',
            'organizationName' => null,
            'emails'           => [['value' => 'Ashish@Example.test', 'label' => 'work'], ['value' => 'ashish.new@example.test']],
        ], $sent['patch']);

        // Nothing is kept in Remote.
        $this->assertSame(0, $this->db->table('remote_contact_links')->countAllResults());

        // The same addresses again: nothing to tell Contacts.
        $this->dataOf($this->patchJson($this->asPerson($meera), "contacts/{$id}", ['emails' => ['ashish@example.test', 'ashish.new@example.test']]));
        $this->assertCount(1, $this->contacts->updated);
    }

    public function testSomebodyElseCannotEditAContact(): void
    {
        $meera = $this->makeIdentity('Meera');
        $kavya = $this->makeIdentity('Kavya');
        $pc    = $this->enrolDevice($meera, null);
        $id    = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun']);

        $this->assertSame('NOT_FOUND', $this->errorOf($this->patchJson($this->asPerson($kavya), "contacts/{$id}", ['displayName' => 'Hacked']), 404));
        $this->assertSame(401, $this->patchJson([], "contacts/{$id}", ['displayName' => 'Hacked'])->response()->getStatusCode());
        $this->assertSame(401, $this->patchJson($this->asDevice($pc), "contacts/{$id}", ['displayName' => 'Hacked'])->response()->getStatusCode());
        $this->assertSame(401, $this->getJson($this->asDevice($pc), "contacts/{$id}")->response()->getStatusCode());

        $this->assertSame([], $this->contacts->updated);
        $this->assertSame('Arjun', $this->contacts->book($this->sesKey($meera))[0]['displayName']);
    }

    public function testAnEditThatIsTheWrongShapeIsRefusedBeforeContactsIsAsked(): void
    {
        $meera = $this->makeIdentity('Meera');
        $id    = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun']);

        $response = $this->patchJson($this->asPerson($meera), "contacts/{$id}", [
            'displayName' => '   ',
            'emails'      => ['not-an-address'],
            'phones'      => [str_repeat('9', 41)],
        ]);
        $this->assertSame('VALIDATION_FAILED', $this->errorOf($response, 400));
        $this->assertSame(
            ['displayName', 'emails', 'phones'],
            array_keys(json_decode((string) $response->getJSON(), true)['error']['details']['fields']),
        );

        $this->assertSame('VALIDATION_FAILED', $this->errorOf($this->patchJson($this->asPerson($meera), "contacts/{$id}", []), 400));
        $this->assertSame('VALIDATION_FAILED', $this->errorOf($this->patchJson($this->asPerson($meera), "contacts/{$id}", ['expectedVersion' => 1]), 400));
        $this->assertSame([], $this->contacts->asked);
    }

    public function testWhatContactsRefusesIsSaidPlainlyAndIsNeverASignOut(): void
    {
        $meera = $this->makeIdentity('Meera');
        $id    = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun', 'version' => 5]);
        $as    = $this->asPerson($meera);

        // Contacts' own rules for a name.
        $response = $this->patchJson($as, "contacts/{$id}", ['displayName' => '<script>']);
        $this->assertSame('CONTACT_NOT_ACCEPTED', $this->errorOf($response, 400));
        $this->assertSame(['displayName' => 'invalid'], json_decode((string) $response->getJSON(), true)['error']['details']['fields']);

        // Changed somewhere else since the card was opened.
        $this->assertSame('CONTACT_CHANGED', $this->errorOf($this->patchJson($as, "contacts/{$id}", ['displayName' => 'Arjun S', 'expectedVersion' => 4]), 409));
        $this->assertSame('Arjun', $this->contacts->book($this->sesKey($meera))[0]['displayName']);

        foreach ([
            [[409, 'contact_merged', ['into' => Ids::uuid4()]], 'CONTACT_MERGED', 409],
            [[409, 'company_contact'], 'CONTACT_SHARED', 409],
            [[409, 'something_new'], 'CONTACT_CONFLICT', 409],
            [[403, 'forbidden'], 'CONTACT_NOT_ALLOWED', 403],
            [[401, 'unauthorized'], 'CONTACTS_UNAVAILABLE', 503],
            [[503, 'service_unavailable'], 'CONTACTS_UNAVAILABLE', 503],
        ] as [$refusal, $code, $status]) {
            $this->contacts->refuseWritesTo($id, $refusal);
            $this->assertSame($code, $this->errorOf($this->patchJson($as, "contacts/{$id}", ['displayName' => 'Arjun S']), $status));
        }

        // Still signed in to Remote, and the edit goes through once Contacts takes it.
        $this->contacts->refuseWritesTo($id, null);
        $this->dataOf($this->getJson($as, 'favourites'));
        $this->assertSame('Arjun S', $this->dataOf($this->patchJson($as, "contacts/{$id}", ['displayName' => 'Arjun S', 'expectedVersion' => 5]))['contact']['displayName']);
    }

    // ----------------------------------------------------------------- merge

    public function testAMergeIsMadeInContactsAndThePersonLinkedToTheOldCardFollows(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $pc    = $this->enrolDevice($arjun, null, ['deviceName' => 'Arjun PC']);
        $this->markDeviceOnline((string) $pc['device']['uuid']);
        $this->met($meera, $arjun);

        // Sync adds him; she already had a card for him under a phone number only.
        $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $synced = (string) $this->contacts->created[0]['contact']['id'];
        $older  = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun (old)', 'phones' => [['value' => '+919820000000']]]);

        $result = $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/merge', ['into' => strtoupper($older), 'from' => $synced]));

        $this->assertSame($synced, $result['mergedId']);
        $this->assertSame($older, $result['contact']['id']);
        $this->assertSame(['arjun@example.test'], $result['contact']['emails']);
        $this->assertSame(['+919820000000'], $result['contact']['phones']);
        $this->assertTrue($result['contact']['remoteUser']);

        $this->assertSame([['sesKey' => $this->sesKey($meera), 'into' => $older, 'from' => $synced]], $this->contacts->merged);
        $this->assertSame([$older], array_column($this->contacts->book($this->sesKey($meera)), 'id'));

        // "Connect" on the card that stayed still finds him.
        $this->assertSame($older, $this->db->table('remote_contact_links')->get()->getRowArray()['contact_id']);
        $computers = $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$older}/computers"));
        $this->assertSame(['Arjun PC'], array_column($computers['computers'], 'name'));

        // And sync does not add him a second time.
        $this->assertSame(0, $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'))['added']);
    }

    public function testSomebodyElseCannotMergeContacts(): void
    {
        $meera = $this->makeIdentity('Meera');
        $kavya = $this->makeIdentity('Kavya');
        $pc    = $this->enrolDevice($meera, null);
        $one   = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Ashish Jalota']);
        $two   = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Ashish Jalota']);
        $hers  = $this->contacts->add($this->sesKey($kavya), ['displayName' => 'Kavya\'s own']);
        $body  = ['into' => $one, 'from' => $two];

        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($this->asPerson($kavya), 'contacts/merge', $body), 404));
        // Nor one of her own into one of somebody else's.
        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($this->asPerson($kavya), 'contacts/merge', ['into' => $one, 'from' => $hers]), 404));
        $this->assertSame(401, $this->postJson([], 'contacts/merge', $body)->response()->getStatusCode());
        $this->assertSame(401, $this->postJson($this->asDevice($pc), 'contacts/merge', $body)->response()->getStatusCode());

        $this->assertSame([], $this->contacts->merged);
        $this->assertCount(2, $this->contacts->book($this->sesKey($meera)));
        $this->assertCount(1, $this->contacts->book($this->sesKey($kavya)));
    }

    public function testAMergeThatCannotBeMadeSaysWhy(): void
    {
        $meera = $this->makeIdentity('Meera');
        $one   = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Ashish Jalota']);
        $two   = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Ashish Jalota']);
        $as    = $this->asPerson($meera);

        foreach ([[], ['into' => $one], ['into' => $one, 'from' => $one], ['into' => 'nope', 'from' => $two], ['into' => [$one], 'from' => $two]] as $body) {
            $this->assertSame('VALIDATION_FAILED', $this->errorOf($this->postJson($as, 'contacts/merge', $body), 400));
        }
        $this->assertSame([], $this->contacts->asked);

        foreach ([
            [[409, 'merge_conflict', ['field' => 'platformUserId']], 'CONTACT_MERGE_CONFLICT', 409],
            [[409, 'contact_archived'], 'CONTACT_ARCHIVED', 409],
            [[409, 'contact_merged'], 'CONTACT_MERGED', 409],
            [[503, 'service_unavailable'], 'CONTACTS_UNAVAILABLE', 503],
        ] as [$refusal, $code, $status]) {
            $this->contacts->refuseWritesTo($one, $refusal);
            $this->assertSame($code, $this->errorOf($this->postJson($as, 'contacts/merge', ['into' => $one, 'from' => $two]), $status));
        }
        $this->assertCount(2, $this->contacts->book($this->sesKey($meera)));
    }

    // ------------------------------------------- computers off the list

    public function testOldComputersCanBeTakenOffTheCallersOwnListAndPutBack(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $kavya = $this->makeIdentity('Kavya');
        $this->met($meera, $arjun);
        $this->met($kavya, $arjun);

        $live = $this->enrolDevice($arjun, null, ['deviceName' => 'PC-22']);
        $this->markDeviceOnline((string) $live['device']['uuid']);
        $old = [];
        for ($i = 0; $i < 3; $i++) {
            $old[] = RemoteIds::format((string) $this->enrolDevice($arjun, null, ['deviceName' => 'PC-22'])['device']['remote_id']);
        }
        $liveId = RemoteIds::format((string) $live['device']['remote_id']);

        $card     = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun', 'emails' => [['value' => 'arjun@example.test']]]);
        $kavyas   = $this->contacts->add($this->sesKey($kavya), ['displayName' => 'Arjun', 'emails' => [['value' => 'arjun@example.test']]]);
        $before   = $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$card}/computers"));
        $devices  = $this->db->table('remote_devices')->orderBy('id')->get()->getResultArray();
        $this->assertCount(4, $before['computers']);
        $this->assertSame([], $before['removed']);

        // Two of the old ones, in one go; the Remote ID is taken with or without its spaces.
        $after = $this->dataOf($this->postJson($this->asPerson($meera), "contacts/{$card}/computers/remove", [
            'remoteIds' => [$old[0], str_replace(' ', '', $old[1])],
        ]));
        $this->assertSame([$liveId, $old[2]], array_column($after['computers'], 'remoteId'));
        $this->assertSame([$old[0], $old[1]], array_column($after['removed'], 'remoteId'));
        $this->assertNull($after['reason']);
        $this->assertSame(
            ['remoteId', 'name', 'operatingSystem', 'online', 'acceptingRequests', 'available'],
            array_keys($after['removed'][0]),
        );

        // Again is the same answer, not an error and not a second row.
        $this->dataOf($this->postJson($this->asPerson($meera), "contacts/{$card}/computers/remove", ['remoteIds' => [$old[0]]]));
        $this->assertSame(2, $this->db->table('remote_contact_hidden_computers')->countAllResults());
        $this->assertSame(
            ['user_id', 'device_id', 'created_at'],
            array_keys($this->db->table('remote_contact_hidden_computers')->get()->getRowArray()),
        );

        // The list is hers alone, and the computers are his, untouched.
        $this->assertSame($after, $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$card}/computers")));
        $this->assertCount(4, $this->dataOf($this->getJson($this->asPerson($kavya), "contacts/{$kavyas}/computers"))['computers']);
        $this->assertSame($devices, $this->db->table('remote_devices')->orderBy('id')->get()->getResultArray());

        // Put one back.
        $back = $this->dataOf($this->postJson($this->asPerson($meera), "contacts/{$card}/computers/restore", ['remoteIds' => [$old[0]]]));
        $this->assertSame([$liveId, $old[0], $old[2]], array_column($back['computers'], 'remoteId'));
        $this->assertSame([$old[1]], array_column($back['removed'], 'remoteId'));
    }

    public function testOnlyComputersTheCallerIsShownForThatContactCanBeTakenOffAndOnlyFromTheirOwnList(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $kavya = $this->makeIdentity('Kavya');
        $this->met($meera, $arjun);

        $his    = RemoteIds::format((string) $this->enrolDevice($arjun, null, ['deviceName' => 'Arjun PC'])['device']['remote_id']);
        $hers   = RemoteIds::format((string) $this->enrolDevice($kavya, null, ['deviceName' => 'Kavya PC'])['device']['remote_id']);
        $mine   = $this->enrolDevice($meera, null, ['deviceName' => 'Meera PC']);
        $mineId = RemoteIds::format((string) $mine['device']['remote_id']);

        $card   = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun', 'emails' => [['value' => 'arjun@example.test']]]);
        $noMeet = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Kavya', 'emails' => [['value' => 'kavya@example.test']]]);
        $own    = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Me', 'emails' => [['value' => 'meera@example.test']]]);
        $as     = $this->asPerson($meera);
        $path   = "contacts/{$card}/computers/remove";

        // A computer that is not on that contact's list is "not found", and one such in a batch changes nothing.
        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($as, $path, ['remoteIds' => [$hers]]), 404));
        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($as, $path, ['remoteIds' => [$his, $hers]]), 404));
        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($as, $path, ['remoteIds' => ['999 999 999']]), 404));
        // Somebody she has had no session with has no list to take anything off; nor has her own card.
        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($as, "contacts/{$noMeet}/computers/remove", ['remoteIds' => [$hers]]), 404));
        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($as, "contacts/{$own}/computers/remove", ['remoteIds' => [$mineId]]), 404));

        $this->assertSame('INVALID_REMOTE_ID', $this->errorOf($this->postJson($as, $path, ['remoteIds' => ['12']]), 400));
        $this->assertSame('VALIDATION_FAILED', $this->errorOf($this->postJson($as, $path, ['remoteIds' => []]), 400));
        $this->assertSame('VALIDATION_FAILED', $this->errorOf($this->postJson($as, $path, []), 400));

        // Somebody else cannot use her card, or reach her list.
        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($this->asPerson($kavya), $path, ['remoteIds' => [$his]]), 404));
        $this->assertSame('NOT_FOUND', $this->errorOf($this->postJson($this->asPerson($kavya), "contacts/{$card}/computers/restore", ['remoteIds' => [$his]]), 404));
        foreach (['remove', 'restore'] as $verb) {
            $this->assertSame(401, $this->postJson([], "contacts/{$card}/computers/{$verb}", ['remoteIds' => [$his]])->response()->getStatusCode());
            $this->assertSame(401, $this->postJson($this->asDevice($mine), "contacts/{$card}/computers/{$verb}", ['remoteIds' => [$his]])->response()->getStatusCode());
        }

        $this->assertSame(0, $this->db->table('remote_contact_hidden_computers')->countAllResults());

        // Taken off her list, it is still his computer and can still be asked by its Remote ID.
        $this->dataOf($this->postJson($as, $path, ['remoteIds' => [$his]]));
        $this->assertSame(1, $this->db->table('remote_devices')->where('user_id', $arjun->id)->where('status', \App\Domain\Device\DeviceService::STATUS_ACTIVE)->countAllResults());
    }

    // --------------------------------------------------------------- helpers

    /** @param array<string, mixed> $body */
    private function patchJson(array $headers, string $path, array $body = []): TestResponse
    {
        return $this->withHeaders($headers)->withBodyFormat('json')->patch('v1/remote/' . $path, $body);
    }

    /** The ses_key `asPerson()` signs this person in with — the one Contacts is asked with. */
    private function sesKey(RemoteIdentity $identity): string
    {
        return 'ses-key-' . $identity->id;
    }

    /** A session `$host` started, which `$other` joined, and which actually ran. */
    private function met(RemoteIdentity $host, RemoteIdentity $other): void
    {
        $session = $this->makeSession($host);
        $this->db->table('remote_sessions')->where('id', $session['id'])->update(['started_at' => gmdate('Y-m-d H:i:sP')]);
        $this->db->query(
            "INSERT INTO remote_participants (uuid, session_id, user_id, participant_role, display_name, status, joined_at, requested_at)
             VALUES (?, ?, ?, 'VIEWER', ?, 'JOINED', NOW(), NOW())",
            [Ids::uuid4(), $session['id'], $other->id, $other->displayName],
        );
    }
}
