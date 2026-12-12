<?php

declare(strict_types=1);

namespace Tests\Access;

use App\Domain\Auth\AccountCard;
use App\Domain\Auth\PortalClient;
use CodeIgniter\Test\FeatureTestTrait;
use Config\Services;
use Tests\Support\DeviceApiRequests;
use Tests\Support\RemoteTestCase;

/**
 * The desktop app's account menu: `GET /devices/me/owner`, and the snapshot behind it.
 *
 * @internal
 */
final class AccountCardTest extends RemoteTestCase
{
    use FeatureTestTrait;
    use DeviceApiRequests;

    public function testAComputerIsToldWhoItBelongsToAndNobodyElse(): void
    {
        $meera    = $this->makeIdentity('Meera Shah', 'meera@example.test');
        $stranger = $this->makeIdentity('Stranger', 'stranger@example.test');
        $device   = $this->enrolDevice($meera, null, ['deviceName' => 'Office PC']);
        $theirs   = $this->enrolDevice($stranger, null, ['deviceName' => 'Their PC']);

        $this->card($this->portalAnswering(200, 'image/png', 'PNGBYTES'))->remember($meera->id, 'ses', '+919876543210');

        $owner = $this->dataOf($this->getJson($this->asDevice($device), 'devices/me/owner'))['owner'];
        $this->assertSame('Meera Shah', $owner['name']);
        $this->assertSame('meera@example.test', $owner['email']);
        $this->assertSame($meera->uuid, $owner['custId']);
        $this->assertSame('+91••••••••10', $owner['mobileMasked']);
        $this->assertSame('image/png', $owner['photo']['contentType']);
        $this->assertSame('PNGBYTES', base64_decode($owner['photo']['base64'], true));

        // The other computer hears about its own owner only: no mobile, no photo of Meera's.
        $other = $this->dataOf($this->getJson($this->asDevice($theirs), 'devices/me/owner'))['owner'];
        $this->assertSame('Stranger', $other['name']);
        $this->assertNull($other['mobileMasked']);
        $this->assertNull($other['photo']);
    }

    public function testTheNumberItselfIsNeverKept(): void
    {
        $meera = $this->makeIdentity('Meera Shah');
        $this->card($this->portalAnswering(404, 'application/json', ''))->remember($meera->id, 'ses', '98765 43210');

        $stored = $this->db->query('SELECT mobile_masked FROM remote_identities WHERE id = ?', [$meera->id])->getRowArray();
        $this->assertSame('••••••••10', $stored['mobile_masked']);
    }

    public function testAPhotoIsReplacedRemovedOrLeftAloneAsThePortalSays(): void
    {
        $meera = $this->makeIdentity('Meera Shah');
        $photo = fn (): ?array => Services::accountCard()->for($meera->id)['photo'];

        $this->card($this->portalAnswering(200, 'image/jpeg; charset=binary', 'ONE'))->remember($meera->id, 'ses', null);
        $this->assertSame('ONE', base64_decode($photo()['base64'], true));

        // A page from something in front of the portal, an outage, or an oversized image: keep what there is.
        $this->card($this->portalAnswering(200, 'text/html', '<html>checking your browser</html>'))->remember($meera->id, 'ses', null);
        $this->card($this->portalAnswering(504, 'application/json', ''))->remember($meera->id, 'ses', null);
        $this->card($this->portalAnswering(200, 'image/png', str_repeat('x', AccountCard::MAX_PHOTO_BYTES + 1)))->remember($meera->id, 'ses', null);
        $this->assertSame('ONE', base64_decode($photo()['base64'], true));

        $this->card($this->portalAnswering(200, 'image/webp', 'TWO'))->remember($meera->id, 'ses', null);
        $this->assertSame('image/webp', $photo()['contentType']);
        $this->assertSame('TWO', base64_decode($photo()['base64'], true));

        // The portal says there is none: the copy goes too.
        $this->card($this->portalAnswering(404, 'application/json', '{}'))->remember($meera->id, 'ses', null);
        $this->assertNull($photo());
    }

    /** @dataProvider mobiles */
    public function testMasking(?string $mobile, ?string $masked): void
    {
        $this->assertSame($masked, AccountCard::maskMobile($mobile));
    }

    /** @return iterable<string, array{0: ?string, 1: ?string}> */
    public static function mobiles(): iterable
    {
        yield 'with country code' => ['+919876543210', '+91••••••••10'];
        yield 'spaced'            => ['+91 98765 43210', '+91••••••••10'];
        yield 'ten digits'        => ['9876543210', '••••••••10'];
        yield 'too short'         => ['12345', null];
        yield 'empty'             => ['', null];
        yield 'none'              => [null, null];
    }

    private function card(PortalClient $portal): AccountCard
    {
        return new AccountCard($portal, $this->db);
    }

    private function portalAnswering(int $status, string $contentType, string $body): PortalClient
    {
        return new class (Services::remoteConfig(), $status, $contentType, $body) extends PortalClient {
            public function __construct($config, private int $status, private string $contentType, private string $body)
            {
                parent::__construct($config);
            }

            public function forward(string $method, string $path, array $headers, string $body): array
            {
                return ['status' => $this->status, 'body' => $this->body, 'contentType' => $this->contentType, 'retryAfter' => ''];
            }
        };
    }
}
