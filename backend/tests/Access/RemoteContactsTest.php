<?php

declare(strict_types=1);

namespace Tests\Access;

use App\Domain\Access\RemoteIds;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Support\Ids;
use CodeIgniter\Test\FeatureTestTrait;
use Config\Services;
use Tests\Support\DeviceApiRequests;
use Tests\Support\FakeContactsClient;
use Tests\Support\RemoteTestCase;

/**
 * Contacts in AICOUNTLY Remote: the list is AICOUNTLY Contacts' own, the people
 * from a session are added to it once, and a contact's computers are shown only
 * after a session together.
 *
 * @internal
 */
final class RemoteContactsTest extends RemoteTestCase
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

    // ------------------------------------------------------------------ list

    public function testTheListIsTheCallersOwnContactsAndMarksThePeopleMetInASession(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $kavya = $this->makeIdentity('Kavya');
        $this->met($meera, $arjun);

        $this->contacts->add($this->sesKey($meera), [
            'displayName'      => 'Arjun Shah',
            'organizationName' => 'Shah & Co',
            'emails'           => [['value' => 'Arjun@Example.test']],
            'phones'           => [['value' => '+91 98200 00000']],
        ]);
        $this->contacts->add($this->sesKey($meera), ['displayName' => 'Kavya', 'emails' => [['value' => 'kavya@example.test']]]);
        $this->contacts->add($this->sesKey($meera), ['displayName' => 'Plumber', 'phones' => [['value' => '022 5550 1234']]]);
        // Somebody else's book is never read.
        $this->contacts->add($this->sesKey($kavya), ['displayName' => 'Not Meera\'s']);

        $response = $this->getJson($this->asPerson($meera), 'contacts');
        $data     = $this->dataOf($response);
        $meta     = json_decode((string) $response->getJSON(), true)['meta'];

        $this->assertSame(['Arjun Shah', 'Kavya', 'Plumber'], array_column($data['contacts'], 'displayName'));
        $this->assertSame(['page' => 1, 'perPage' => 25, 'total' => 3, 'totalPages' => 1], $meta);

        [$first, $second, $third] = $data['contacts'];
        $this->assertSame('Shah & Co', $first['organisationName']);
        $this->assertSame(['Arjun@Example.test'], $first['emails']);
        $this->assertSame(['+91 98200 00000'], $first['phones']);
        $this->assertTrue($first['remoteUser'], 'met in a session, matched by e-mail whatever its case');

        $this->assertNull($second['organisationName']);
        $this->assertFalse($second['remoteUser'], 'a Remote user, but no session together');
        $this->assertFalse($third['remoteUser']);

        // Nothing of a contact is kept: no name, address or number is stored by Remote.
        $this->assertSame(0, $this->db->table('remote_contact_links')->countAllResults());
    }

    public function testSearchAndPagingAreAskedOfContacts(): void
    {
        $meera = $this->makeIdentity('Meera');
        foreach (['Asha', 'Ashok', 'Bela'] as $name) {
            $this->contacts->add($this->sesKey($meera), ['displayName' => $name]);
        }

        $found = $this->dataOf($this->getJson($this->asPerson($meera), 'contacts?q=ash&page=1&perPage=1'));
        $this->assertSame(['Asha'], array_column($found['contacts'], 'displayName'));

        $next = $this->getJson($this->asPerson($meera), 'contacts?q=ash&page=2&perPage=1');
        $this->assertSame(['Ashok'], array_column($this->dataOf($next)['contacts'], 'displayName'));
        $this->assertSame(
            ['page' => 2, 'perPage' => 1, 'total' => 2, 'totalPages' => 2],
            json_decode((string) $next->getJSON(), true)['meta'],
        );

        // The page size is capped, whatever is asked for.
        $this->dataOf($this->getJson($this->asPerson($meera), 'contacts?perPage=5000'));
        $this->assertSame('list::1:100', $this->contacts->asked[array_key_last($this->contacts->asked)]);
    }

    public function testContactsNotAnsweringIsAPlainErrorAndNeverASignOut(): void
    {
        $meera = $this->makeIdentity('Meera');
        $id    = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun']);

        $this->contacts->down();
        $this->assertSame('CONTACTS_UNAVAILABLE', $this->errorOf($this->getJson($this->asPerson($meera), 'contacts'), 503));
        $this->assertSame('CONTACTS_UNAVAILABLE', $this->errorOf($this->getJson($this->asPerson($meera), "contacts/{$id}/computers"), 503));

        // A Contacts that does not know the session has said nothing about Remote's: 503, not 401.
        $this->contacts->down(false);
        $this->contacts->refuseSession();
        $this->assertSame('CONTACTS_UNAVAILABLE', $this->errorOf($this->getJson($this->asPerson($meera), 'contacts'), 503));

        // Still signed in to Remote.
        $this->dataOf($this->getJson($this->asPerson($meera), 'favourites'));

        $this->contacts->refuseSession(false);
        $this->assertCount(1, $this->dataOf($this->getJson($this->asPerson($meera), 'contacts'))['contacts']);
    }

    public function testOnlyASignedInPersonHasContacts(): void
    {
        $meera  = $this->makeIdentity('Meera');
        $device = $this->enrolDevice($meera, null);

        // A device credential is not a person's session, and there is nothing to ask Contacts with.
        foreach (['contacts', 'contacts/' . Ids::uuid4() . '/computers'] as $path) {
            $this->assertSame(401, $this->getJson($this->asDevice($device), $path)->response()->getStatusCode());
            $this->assertSame(401, $this->getJson([], $path)->response()->getStatusCode());
        }
        $this->assertSame(401, $this->postJson($this->asDevice($device), 'contacts/sync')->response()->getStatusCode());
        $this->assertSame(401, $this->postJson([], 'contacts/sync')->response()->getStatusCode());
        $this->assertSame([], $this->contacts->asked);
    }

    // ------------------------------------------------------------------ sync

    public function testSyncAddsThePersonFromASessionOnceAndRecordsWhoTheyAre(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun Shah');
        $this->met($meera, $arjun);

        $result = $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertSame(['added' => 1, 'linked' => 0, 'skipped' => 0, 'remaining' => 0], $result);

        $this->assertCount(1, $this->contacts->created);
        $created = $this->contacts->created[0];
        $this->assertSame($this->sesKey($meera), $created['sesKey'], 'into the caller\'s own book, with the caller\'s own session');
        $this->assertSame('Arjun Shah', $created['contact']['displayName']);
        $this->assertSame([['value' => 'arjun.shah@example.test']], $created['contact']['emails']);
        $this->assertSame($arjun->uuid, $created['contact']['platformUserId']);
        $this->assertSame(['remote'], $created['contact']['tags']);
        $this->assertSame(['lookup:arjun.shah@example.test'], $this->contacts->askedFor('lookup'), 'looked up before creating');

        // The bookkeeping row: who, whom, which card. No name, address or number.
        $link = $this->db->table('remote_contact_links')->get()->getResultArray();
        $this->assertCount(1, $link);
        $this->assertSame([$meera->id, $arjun->id, $created['contact']['id']], [(int) $link[0]['user_id'], (int) $link[0]['peer_user_id'], $link[0]['contact_id']]);
        $this->assertSame(
            ['id', 'user_id', 'peer_user_id', 'contact_id', 'created_at'],
            array_keys($link[0]),
        );

        // Again — and after another session with him — nothing is sent to Contacts at all.
        $this->met($arjun, $meera);
        $before = count($this->contacts->asked);
        $again  = $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertSame(['added' => 0, 'linked' => 0, 'skipped' => 0, 'remaining' => 0], $again);
        $this->assertCount($before, $this->contacts->asked);
        $this->assertCount(1, $this->contacts->book($this->sesKey($meera)));

        // The list now knows that card is a Remote user she has met.
        $listed = $this->dataOf($this->getJson($this->asPerson($meera), 'contacts'))['contacts'];
        $this->assertTrue($listed[0]['remoteUser']);
    }

    public function testEachSideGetsTheOtherWhenTheirOwnAppSyncs(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $this->met($meera, $arjun);

        $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertSame([], $this->contacts->book($this->sesKey($arjun)), 'nobody writes to another person\'s book');

        $this->assertSame(1, $this->dataOf($this->postJson($this->asPerson($arjun), 'contacts/sync'))['added']);
        $this->assertSame(['Meera'], array_column($this->contacts->book($this->sesKey($arjun)), 'displayName'));
        $this->assertSame(2, $this->db->table('remote_contact_links')->countAllResults());
    }

    public function testSomebodyAlreadyInContactsIsLinkedNotAddedAgain(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $kavya = $this->makeIdentity('Kavya');
        $this->met($meera, $arjun);
        $this->met($meera, $kavya);

        $existing = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun (CA)', 'emails' => [['value' => 'ARJUN@example.test']]]);
        // Two cards with Kavya's address: she is not added a third time, and neither card is singled out.
        $this->contacts->add($this->sesKey($meera), ['displayName' => 'Kavya', 'emails' => [['value' => 'kavya@example.test']]]);
        $this->contacts->add($this->sesKey($meera), ['displayName' => 'Kavya work', 'emails' => [['value' => 'kavya@example.test']]]);

        $result = $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertSame(['added' => 0, 'linked' => 2, 'skipped' => 0, 'remaining' => 0], $result);
        $this->assertSame([], $this->contacts->created);
        $this->assertCount(3, $this->contacts->book($this->sesKey($meera)));

        $links = array_column($this->db->table('remote_contact_links')->get()->getResultArray(), 'contact_id', 'peer_user_id');
        $this->assertSame($existing, $links[$arjun->id]);
        $this->assertNull($links[$kavya->id]);
    }

    public function testSyncNeverAddsTheCallerAGuestOrSomebodyFromASessionThatDoesNotCount(): void
    {
        $meera = $this->makeIdentity('Meera');

        // Her own computer hosted a session of her own: she is on both sides, and is nobody's new contact.
        $alone = $this->makeSession($meera);
        $this->started($alone);

        // A guest joined: no account, so nothing to add.
        $withGuest = $this->makeSession($meera);
        $this->started($withGuest);
        $this->db->query(
            "INSERT INTO remote_participants (uuid, session_id, user_id, participant_role, display_name, email, status, joined_at, requested_at)
             VALUES (?, ?, NULL, 'GUEST', 'Walk-in Guest', 'guest@example.test', 'JOINED', NOW(), NOW())",
            [Ids::uuid4(), $withGuest['id']],
        );

        // Asked to join, never let in.
        $refused  = $this->makeIdentity('Refused');
        $knocking = $this->makeSession($meera);
        $this->started($knocking);
        $this->seat($knocking, $refused, joined: false);

        // Joined a session that never started.
        $early   = $this->makeIdentity('Early');
        $waiting = $this->makeSession($meera);
        $this->seat($waiting, $early);

        // More than thirty days ago.
        $old = $this->makeIdentity('Old Friend');
        $this->met($meera, $old, gmdate('Y-m-d H:i:sP', time() - 31 * 86400));

        // An AICOUNTLY Support session: the desk and its callers do not fill each other's books.
        $agent = $this->makeIdentity('Support Agent');
        $this->met($meera, $agent, null, 'AICOUNTLY_SUPPORT');

        // Two strangers' session is not hers.
        $this->met($this->makeIdentity('Stranger One'), $this->makeIdentity('Stranger Two'));

        $result = $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertSame(['added' => 0, 'linked' => 0, 'skipped' => 0, 'remaining' => 0], $result);
        $this->assertSame([], $this->contacts->asked);
        $this->assertSame(0, $this->db->table('remote_contact_links')->countAllResults());

        // Twenty-nine days ago still counts.
        $recent = $this->makeIdentity('Recent');
        $this->met($recent, $meera, gmdate('Y-m-d H:i:sP', time() - 29 * 86400));
        $this->assertSame(1, $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'))['added']);
        $this->assertSame(['Recent'], array_column($this->contacts->book($this->sesKey($meera)), 'displayName'));
    }

    public function testTheOwnerOfTheComputerThatWasConnectedToIsThePersonMet(): void
    {
        // Connect by Remote ID: the session belongs to the computer's owner, whose only seat is the computer.
        $meera  = $this->makeIdentity('Meera');
        $device = $this->enrolDevice($meera, null, ['deviceName' => 'Office PC']);
        $this->markDeviceOnline((string) $device['device']['uuid']);
        $arjun = $this->makeIdentity('Arjun');

        $asked = $this->dataOf($this->postJson($this->asPerson($arjun), 'connect', [
            'remoteId' => (string) $device['device']['remote_id'],
            'mode'     => 'VIEW',
        ]), 201);
        $uuid = (string) $asked['session']['uuid'];

        // Asked, not answered: nobody has met anybody.
        $this->assertSame(0, $this->dataOf($this->postJson($this->asPerson($arjun), 'contacts/sync'))['added']);

        $this->dataOf($this->postJson($this->asDevice($device), "devices/me/requests/{$uuid}/accept", ['allowControl' => false]));
        $session = Services::sessionService()->findByUuidOrFail($uuid);
        $this->started($session);
        $this->db->table('remote_participants')->where('uuid', (string) $asked['participant']['uuid'])
            ->update(['status' => 'JOINED', 'joined_at' => gmdate('Y-m-d H:i:sP')]);

        $this->assertSame(1, $this->dataOf($this->postJson($this->asPerson($arjun), 'contacts/sync'))['added']);
        $this->assertSame(['Meera'], array_column($this->contacts->book($this->sesKey($arjun)), 'displayName'));

        $this->assertSame(1, $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'))['added']);
        $this->assertSame(['Arjun'], array_column($this->contacts->book($this->sesKey($meera)), 'displayName'));
    }

    public function testAnOutageDuringSyncLosesNothingAndRepeatsNothing(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $this->met($meera, $arjun);

        $this->contacts->down();
        $this->assertSame('CONTACTS_UNAVAILABLE', $this->errorOf($this->postJson($this->asPerson($meera), 'contacts/sync'), 503));
        $this->assertSame(0, $this->db->table('remote_contact_links')->countAllResults());

        $this->contacts->down(false);
        $this->assertSame(1, $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'))['added']);
        $this->assertSame(0, $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'))['added']);
        $this->assertCount(1, $this->contacts->book($this->sesKey($meera)));
    }

    public function testACardContactsWillNotTakeIsNotOfferedAgain(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $this->met($meera, $arjun);

        $this->contacts->refuseCreates();
        $result = $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertSame(['added' => 0, 'linked' => 0, 'skipped' => 1, 'remaining' => 0], $result);

        $this->contacts->refuseCreates(false);
        $before = count($this->contacts->asked);
        $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertCount($before, $this->contacts->asked);
    }

    public function testSomebodyWithNoAddressIsLeftForLaterNotAddedBlind(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $this->db->table('remote_identities')->where('id', $arjun->id)->update(['email' => null]);
        $this->met($meera, $arjun);

        $result = $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertSame(['added' => 0, 'linked' => 0, 'skipped' => 1, 'remaining' => 0], $result);
        $this->assertSame([], $this->contacts->asked);
        $this->assertSame(0, $this->db->table('remote_contact_links')->countAllResults());
    }

    public function testSyncWorksThroughManyPeopleAFewAtATime(): void
    {
        $meera = $this->makeIdentity('Meera');
        for ($i = 1; $i <= 12; $i++) {
            $this->met($meera, $this->makeIdentity('Person ' . $i));
        }

        $first = $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertSame(['added' => 10, 'linked' => 0, 'skipped' => 0, 'remaining' => 2], $first);

        $second = $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $this->assertSame(['added' => 2, 'linked' => 0, 'skipped' => 0, 'remaining' => 0], $second);
        $this->assertCount(12, $this->contacts->book($this->sesKey($meera)));
    }

    // ------------------------------------------------------------- computers

    public function testAContactsComputersAreNotShownWithoutASessionTogether(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $pc    = $this->enrolDevice($arjun, null, ['deviceName' => 'Arjun PC']);
        $this->markDeviceOnline((string) $pc['device']['uuid']);

        // His address is in her book, and he is a Remote user with a computer switched on. That is not enough.
        $his     = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun', 'emails' => [['value' => 'arjun@example.test']]]);
        $nobody  = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Nobody', 'emails' => [['value' => 'nobody@example.test']]]);
        $noEmail = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Plumber']);

        $expected = ['computers' => [], 'reason' => 'NO_SHARED_SESSION', 'removed' => []];
        foreach ([$his, $nobody, $noEmail] as $id) {
            // The same answer whether or not the address belongs to a Remote user.
            $this->assertSame($expected, $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$id}/computers")));
        }

        // A session he had with somebody else changes nothing for her.
        $this->met($arjun, $this->makeIdentity('Kavya'));
        $this->assertSame($expected, $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$his}/computers")));

        // Nor does a card that merely names his platform id.
        $named = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun again', 'platformUserId' => $arjun->uuid]);
        $this->assertSame($expected, $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$named}/computers")));
    }

    public function testAfterASessionTogetherTheContactsComputersAreListedAvailableOnesFirst(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $this->met($meera, $arjun);

        $off      = $this->enrolDevice($arjun, null, ['deviceName' => 'A switched-off laptop', 'operatingSystem' => 'macOS']);
        $online   = $this->enrolDevice($arjun, null, ['deviceName' => 'Office PC']);
        $stopped  = $this->enrolDevice($arjun, null, ['deviceName' => 'B not taking requests']);
        $revoked  = $this->enrolDevice($arjun, null, ['deviceName' => 'Sold']);
        $this->markDeviceOnline((string) $online['device']['uuid']);
        $this->markDeviceOnline((string) $stopped['device']['uuid']);
        $this->db->table('remote_devices')->where('uuid', $stopped['device']['uuid'])->update(['incoming_requests_enabled' => false]);
        Services::deviceService()->revoke($arjun, (string) $revoked['device']['uuid']);

        // An organisation's computer he registered: shown only to somebody who belongs to that organisation too.
        $this->makeDesktopCompany(501, 'Shah & Co');
        $this->grantCompanyAccess($arjun, 501, 'MEMBER', true);
        $company = $this->enrolDevice($arjun, 501, ['deviceName' => 'Company server']);
        $this->markDeviceOnline((string) $company['device']['uuid']);

        $id   = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Arjun', 'emails' => [['value' => 'arjun@example.test']]]);
        $data = $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$id}/computers"));

        $this->assertNull($data['reason']);
        $this->assertSame(
            ['Office PC', 'A switched-off laptop', 'B not taking requests'],
            array_column($data['computers'], 'name'),
        );
        $this->assertSame([
            'remoteId'          => RemoteIds::format((string) $online['device']['remote_id']),
            'name'              => 'Office PC',
            'operatingSystem'   => 'Windows',
            'online'            => true,
            'acceptingRequests' => true,
            'available'         => true,
        ], $data['computers'][0]);
        $this->assertSame([false, true, false], [$data['computers'][1]['online'], $data['computers'][1]['acceptingRequests'], $data['computers'][1]['available']]);
        $this->assertSame('macOS', $data['computers'][1]['operatingSystem']);
        $this->assertSame([true, false, false], [$data['computers'][2]['online'], $data['computers'][2]['acceptingRequests'], $data['computers'][2]['available']]);
        $this->assertSame(RemoteIds::format((string) $off['device']['remote_id']), $data['computers'][1]['remoteId']);

        // A member of the same organisation sees its computer as well.
        $this->grantCompanyAccess($meera, 501);
        $withCompany = $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$id}/computers"));
        $this->assertContains('Company server', array_column($withCompany['computers'], 'name'));

        // What comes back is an address: connecting is still the ordinary request, and he is asked.
        $asked = $this->dataOf($this->postJson($this->asPerson($meera), 'connect', ['remoteId' => $data['computers'][0]['remoteId'], 'mode' => 'VIEW']), 201);
        $this->assertSame('PENDING', $asked['session']['hostDecision']);
    }

    public function testACardSyncAddedFindsItsPersonWithoutAskingContactsAgain(): void
    {
        $meera = $this->makeIdentity('Meera');
        $arjun = $this->makeIdentity('Arjun');
        $pc    = $this->enrolDevice($arjun, null, ['deviceName' => 'Arjun PC']);
        $this->markDeviceOnline((string) $pc['device']['uuid']);
        $this->met($arjun, $meera);

        $this->dataOf($this->postJson($this->asPerson($meera), 'contacts/sync'));
        $id = (string) $this->contacts->created[0]['contact']['id'];

        // Even after she edits the card's address in Contacts, it is still him.
        $data = $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$id}/computers"));
        $this->assertSame(['Arjun PC'], array_column($data['computers'], 'name'));
        $this->assertSame([], $this->contacts->askedFor('get'));

        // The link is hers alone: the same card id asked for by somebody else finds nothing.
        $kavya = $this->makeIdentity('Kavya');
        $this->assertSame('NOT_FOUND', $this->errorOf($this->getJson($this->asPerson($kavya), "contacts/{$id}/computers"), 404));
    }

    public function testAnAddressSharedByTwoRemoteUsersIsNobodyInParticular(): void
    {
        $meera = $this->makeIdentity('Meera');
        $one   = $this->makeIdentity('Shared One', 'shared@example.test');
        $two   = $this->makeIdentity('Shared Two', 'shared@example.test');
        $this->enrolDevice($one, null, ['deviceName' => 'One PC']);
        $this->met($meera, $one);

        $id = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Shared inbox', 'emails' => [['value' => 'shared@example.test']]]);

        $this->assertSame(
            ['computers' => [], 'reason' => 'NO_SHARED_SESSION', 'removed' => []],
            $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$id}/computers")),
        );
        $this->assertFalse($this->dataOf($this->getJson($this->asPerson($meera), 'contacts'))['contacts'][0]['remoteUser']);
        $this->assertNotSame($one->id, $two->id);
    }

    public function testAnUnknownContactIsNotFoundAndTheCallersOwnCardSaysSo(): void
    {
        $meera = $this->makeIdentity('Meera');
        $this->enrolDevice($meera, null, ['deviceName' => 'My PC']);

        $this->assertSame('NOT_FOUND', $this->errorOf($this->getJson($this->asPerson($meera), 'contacts/' . Ids::uuid4() . '/computers'), 404));
        $this->assertSame('NOT_FOUND', $this->errorOf($this->getJson($this->asPerson($meera), 'contacts/not-an-id/computers'), 404));

        $own = $this->contacts->add($this->sesKey($meera), ['displayName' => 'Me', 'emails' => [['value' => 'meera@example.test']]]);
        $this->assertSame(
            ['computers' => [], 'reason' => 'YOURSELF', 'removed' => []],
            $this->dataOf($this->getJson($this->asPerson($meera), "contacts/{$own}/computers")),
        );
    }

    // --------------------------------------------------------------- helpers

    /** The ses_key `asPerson()` signs this person in with — the one Contacts is asked with. */
    private function sesKey(RemoteIdentity $identity): string
    {
        return 'ses-key-' . $identity->id;
    }

    /**
     * A session `$host` started, which `$other` joined, and which actually ran.
     *
     * @return array<string, mixed>
     */
    private function met(RemoteIdentity $host, RemoteIdentity $other, ?string $startedAt = null, string $scopeType = 'PERSONAL'): array
    {
        $session = $this->makeSession($host);
        $this->started($session, $startedAt);
        if ($scopeType !== 'PERSONAL') {
            $this->db->table('remote_sessions')->where('id', $session['id'])->update(['scope_type' => $scopeType]);
        }
        $this->seat($session, $other);

        return $session;
    }

    /** @param array<string, mixed> $session */
    private function started(array $session, ?string $at = null): void
    {
        $this->db->table('remote_sessions')->where('id', $session['id'])->update(['started_at' => $at ?? gmdate('Y-m-d H:i:sP')]);
    }

    /** @param array<string, mixed> $session */
    private function seat(array $session, RemoteIdentity $person, bool $joined = true): void
    {
        $this->db->query(
            "INSERT INTO remote_participants (uuid, session_id, user_id, participant_role, display_name, status, joined_at, requested_at)
             VALUES (?, ?, ?, 'VIEWER', ?, ?, " . ($joined ? 'NOW()' : 'NULL') . ', NOW())',
            [Ids::uuid4(), $session['id'], $person->id, $person->displayName, $joined ? 'JOINED' : 'DENIED'],
        );
    }
}
