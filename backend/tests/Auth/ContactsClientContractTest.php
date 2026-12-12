<?php

declare(strict_types=1);

namespace Tests\Auth;

use AicountlyContacts\ContactsApiClient;
use App\Domain\Contacts\ContactsClient;
use App\Domain\Contacts\ContactsUnavailable;
use CodeIgniter\Test\CIUnitTestCase;
use Config\Remote as RemoteConfig;

/**
 * Remote's Contacts adapter over the vendored contacts-react-app client, with
 * the HTTP answers of AICOUNTLY Contacts (contract v1) played by a transport.
 *
 * What is pinned: the request is the caller's own (`Bearer <ses_key>`, the
 * configured origin, only the parameters the contract allows, an
 * `Idempotency-Key` on a create), and every answer that is not an answer —
 * 401, 503, a timeout, a page that is not JSON — is {@see ContactsUnavailable},
 * never "no contacts" and never anything a caller could read as a sign-out.
 *
 * @internal
 */
final class ContactsClientContractTest extends CIUnitTestCase
{
    /** @var list<array{method: string, url: string, headers: list<string>, body: ?string}> */
    private array $sent = [];

    /** @var array{0: int, 1: array<string, string>, 2: string} */
    private array $answer = [200, [], '{"status":1,"data":[]}'];

    public function testTheListIsAskedAsTheCallerWithOnlyTheContractsParameters(): void
    {
        $this->answer = [200, [], json_encode([
            'status' => 1,
            'data'   => [['id' => 'c-1', 'displayName' => 'Arjun', 'emails' => [['value' => 'arjun@example.test']]]],
            'meta'   => ['page' => 2, 'per_page' => 25, 'total' => 26, 'total_pages' => 2],
        ])];

        $page = $this->client()->listContacts('ses-meera', 'arj un', 2, 25);

        $this->assertSame('Arjun', $page['contacts'][0]['displayName']);
        $this->assertSame(26, $page['meta']['total']);

        $request = $this->sent[0];
        $this->assertSame('GET', $request['method']);
        $this->assertSame('https://contacts.example.test/api/contacts?page=2&per_page=25&q=arj%20un', $request['url']);
        $this->assertContains('Authorization: Bearer ses-meera', $request['headers']);
        $this->assertSame([], array_filter($request['headers'], static fn (string $h) => str_starts_with($h, 'X-AIC-Service')), 'Remote has no service credential');

        // No search: `q` is not sent at all.
        $this->client()->listContacts('ses-meera', '', 1, 25);
        $this->assertSame('https://contacts.example.test/api/contacts?page=1&per_page=25', $this->sent[1]['url']);
    }

    public function testLookupReportsHowManyMatched(): void
    {
        $this->answer = [200, [], '{"status":1,"data":{"id":"c-1","displayName":"Arjun"},"meta":{"matchCount":2}}'];
        $found        = $this->client()->lookupByEmail('ses-meera', 'arjun@example.test');
        $this->assertSame(2, $found['matchCount']);
        $this->assertSame('c-1', $found['contact']['id']);
        $this->assertSame('https://contacts.example.test/api/contacts/lookup?email=arjun%40example.test', $this->sent[0]['url']);

        $this->answer = [200, [], '{"status":1,"data":null,"meta":{"matchCount":0}}'];
        $this->assertSame(['contact' => null, 'matchCount' => 0], $this->client()->lookupByEmail('ses-meera', 'nobody@example.test'));
    }

    public function testACreateCarriesTheIdempotencyKeyAndReturnsTheStoredContact(): void
    {
        $this->answer = [201, [], '{"status":1,"data":{"id":"c-9","displayName":"Arjun","source":"aicountly"}}'];

        $stored = $this->client()->createContact('ses-meera', ['displayName' => 'Arjun', 'emails' => [['value' => 'arjun@example.test']], 'tags' => ['remote']], 'remote-contact-abc');

        $this->assertSame('c-9', $stored['id']);
        $request = $this->sent[0];
        $this->assertSame('POST', $request['method']);
        $this->assertSame('https://contacts.example.test/api/contacts', $request['url']);
        $this->assertContains('Idempotency-Key: remote-contact-abc', $request['headers']);
        $this->assertContains('Authorization: Bearer ses-meera', $request['headers']);
        $this->assertSame(
            ['displayName' => 'Arjun', 'emails' => [['value' => 'arjun@example.test']], 'tags' => ['remote']],
            json_decode((string) $request['body'], true),
        );
    }

    public function testAnEditIsAPartialUpdateAsTheCallerThatCarriesTheVersionItWasMadeAgainst(): void
    {
        $id           = '0b5f6b0e-6d0c-4f6e-9f43-0d6a1c1f2a10';
        $this->answer = [200, ['etag' => 'W/"8"'], '{"status":1,"data":{"id":"' . $id . '","displayName":"Arjun S","version":8}}'];

        $saved = $this->client()->updateContact('ses-meera', $id, ['displayName' => 'Arjun S', 'organizationName' => null], 7);

        $this->assertSame(8, $saved['version']);
        $request = $this->sent[0];
        $this->assertSame('PATCH', $request['method']);
        $this->assertSame('https://contacts.example.test/api/contacts/' . $id, $request['url']);
        $this->assertSame('{"displayName":"Arjun S","organizationName":null}', $request['body']);
        $this->assertContains('If-Match: W/"7"', $request['headers']);
        $this->assertContains('Authorization: Bearer ses-meera', $request['headers']);

        // Without a version nothing is claimed about what the card was.
        $this->client()->updateContact('ses-meera', $id, ['displayName' => 'Arjun S'], null);
        $this->assertSame([], array_filter($this->sent[1]['headers'], static fn (string $h) => str_starts_with($h, 'If-Match')));

        // What Contacts refuses comes back with its code and what it said about the fields.
        $this->answer = [400, [], '{"status":0,"error":{"code":"validation_failed","message":"displayName: invalid","details":{"fields":{"displayName":"invalid"}}}}'];
        try {
            $this->client()->updateContact('ses-meera', $id, ['displayName' => '<b>'], null);
            $this->fail('Expected the edit to be refused.');
        } catch (ContactsUnavailable $e) {
            $this->assertSame([400, 'validation_failed', ['fields' => ['displayName' => 'invalid']]], [$e->httpStatus, $e->reason, $e->details]);
        }

        $this->answer = [412, [], '{"status":0,"error":{"code":"precondition_failed","message":"Changed","details":{"currentVersion":9}}}'];
        try {
            $this->client()->updateContact('ses-meera', $id, ['displayName' => 'Arjun'], 7);
            $this->fail('Expected the edit to be refused.');
        } catch (ContactsUnavailable $e) {
            $this->assertSame(412, $e->httpStatus);
        }
    }

    public function testAMergeIsPostedAsTheCallerAndAnswersWithTheSurvivor(): void
    {
        $into         = '0b5f6b0e-6d0c-4f6e-9f43-0d6a1c1f2a10';
        $from         = '1c6a7c1f-7e1d-4a7f-8a54-1e7b2d2a3b21';
        $this->answer = [200, [], '{"status":1,"data":{"survivor":{"id":"' . $into . '","displayName":"Ashish Jalota"},"mergedId":"' . $from . '"}}'];

        $survivor = $this->client()->mergeContacts('ses-meera', $into, $from);

        $this->assertSame($into, $survivor['id']);
        $request = $this->sent[0];
        $this->assertSame('POST', $request['method']);
        $this->assertSame('https://contacts.example.test/api/contacts/merge', $request['url']);
        $this->assertSame('{"into":"' . $into . '","from":"' . $from . '"}', $request['body']);
        $this->assertContains('Authorization: Bearer ses-meera', $request['headers']);
        $this->assertSame([], array_filter($request['headers'], static fn (string $h) => str_starts_with($h, 'X-AIC-Service')));

        foreach ([
            [404, 'not_found', 404],
            [409, 'merge_conflict', 409],
            [409, 'contact_merged', 409],
            [503, 'service_unavailable', 503],
        ] as [$status, $code, $expected]) {
            $this->answer = [$status, [], '{"status":0,"error":{"code":"' . $code . '","message":"No"}}'];
            try {
                $this->client()->mergeContacts('ses-meera', $into, $from);
                $this->fail('Expected the merge to be refused.');
            } catch (ContactsUnavailable $e) {
                $this->assertSame([$expected, $code], [$e->httpStatus, $e->reason]);
            }
        }
    }

    public function testAContactThatDoesNotExistIsNullNotAnOutage(): void
    {
        $this->answer = [404, [], '{"status":0,"error":{"code":"not_found","message":"Contact not found"}}'];

        $this->assertNull($this->client()->getContact('ses-meera', '0b5f6b0e-6d0c-4f6e-9f43-0d6a1c1f2a10'));
    }

    /**
     * @dataProvider notAnAnswer
     *
     * @param array{0: int, 1: array<string, string>, 2: string} $answer
     */
    public function testAnythingThatIsNotAnAnswerIsContactsBeingUnavailable(array $answer, int $status): void
    {
        $this->answer = $answer;

        foreach ([
            fn () => $this->client()->listContacts('ses-meera', '', 1, 25),
            fn () => $this->client()->lookupByEmail('ses-meera', 'arjun@example.test'),
            fn () => $this->client()->createContact('ses-meera', ['displayName' => 'Arjun'], 'key-1'),
        ] as $call) {
            try {
                $call();
                $this->fail('Expected Contacts to be reported as unavailable.');
            } catch (ContactsUnavailable $e) {
                $this->assertSame($status, $e->httpStatus);
            }
        }
    }

    /** @return iterable<string, array{0: array{0: int, 1: array<string, string>, 2: string}, 1: int}> */
    public static function notAnAnswer(): iterable
    {
        yield 'Contacts does not know the session' => [[401, [], '{"status":0,"error":{"code":"unauthorized","message":"Unauthorized"}}'], 401];
        yield 'Contacts is down'                   => [[503, ['retry-after' => '5'], '{"status":0,"error":{"code":"service_unavailable","message":"Try later"}}'], 503];
        yield 'nothing answered'                   => [[0, [], ''], 0];
        yield 'a page that is not JSON'            => [[200, [], '<html>Maintenance</html>'], 502];
        yield 'a refused request'                  => [[400, [], '{"status":0,"error":{"code":"validation_failed","message":"displayName: is required"}}'], 400];
    }

    public function testWithoutASessionNothingIsSent(): void
    {
        try {
            $this->client()->listContacts('  ', '', 1, 25);
            $this->fail('Expected Contacts to be reported as unavailable.');
        } catch (ContactsUnavailable $e) {
            $this->assertSame('no_session', $e->reason);
        }
        $this->assertSame([], $this->sent);
    }

    public function testTheOriginComesFromConfiguration(): void
    {
        $this->assertSame('https://contacts.aicountly.com', (new RemoteConfig())->contactsBase);
    }

    private function client(): ContactsClient
    {
        $config               = new RemoteConfig();
        $config->contactsBase = 'https://contacts.example.test';

        $transport = function (string $method, string $url, array $headers, ?string $body): array {
            $this->sent[] = ['method' => $method, 'url' => $url, 'headers' => $headers, 'body' => $body];

            return $this->answer;
        };

        return new class ($config, $transport) extends ContactsClient {
            /** @param callable(string, string, list<string>, ?string): array{0: int, 1: array<string, string>, 2: string} $transport */
            public function __construct(private readonly RemoteConfig $testConfig, private $transport)
            {
                parent::__construct($testConfig);
            }

            protected function client(int $timeout): ContactsApiClient
            {
                return new ContactsApiClient($this->testConfig->contactsBase . '/api', ['transport' => $this->transport]);
            }
        };
    }
}
