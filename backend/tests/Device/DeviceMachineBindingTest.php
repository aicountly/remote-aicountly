<?php

declare(strict_types=1);

namespace Tests\Device;

use App\Domain\Audit\EventType;
use App\Domain\Device\DevicePrincipal;
use App\Domain\Support\ApiException;
use Config\Services;
use Tests\Support\RemoteTestCase;

/**
 * One computer, one row, one Remote ID — through a reinstall, and through a
 * change of the person signed in at it.
 *
 * Reported 12 Dec 2026: an owner's list held fourteen computers, thirteen of
 * them the same PC enrolled again after each reinstall, and a colleague's PC
 * that had since been signed in to with the colleague's own account.
 */
final class DeviceMachineBindingTest extends RemoteTestCase
{
    private const MACHINE = 'a3f1c0de' . 'a3f1c0de' . 'a3f1c0de' . 'a3f1c0de' . 'a3f1c0de' . 'a3f1c0de' . 'a3f1c0de' . 'a3f1c0de';
    private const OTHER   = 'b4e2d1ef' . 'b4e2d1ef' . 'b4e2d1ef' . 'b4e2d1ef' . 'b4e2d1ef' . 'b4e2d1ef' . 'b4e2d1ef' . 'b4e2d1ef';

    public function testAReinstalledComputerKeepsItsRowAndItsRemoteId(): void
    {
        $owner = $this->makeIdentity('Rahul');

        $first  = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);
        // Removed and installed again: a key nobody has seen, the same machine.
        $second = $this->enrolDevice($owner, null, ['machineId' => strtoupper(self::MACHINE), 'hostname' => 'pc-25']);

        $this->assertSame($first['device']['uuid'], $second['device']['uuid']);
        $this->assertSame($first['device']['remote_id'], $second['device']['remote_id']);
        $this->assertNotSame($first['publicKey'], $second['publicKey']);
        $this->assertSame(
            \App\Domain\Device\DeviceSignature::fingerprint(
                (string) \App\Domain\Device\DeviceSignature::normalisePublicKey($second['publicKey']),
            ),
            $second['device']['public_key_fingerprint'],
            'the row answers to the new key',
        );
        $this->assertSame(1, Services::deviceService()->forPerson($owner)['total']);
        $this->assertHasAudit(EventType::DEVICE_UPDATED);
    }

    public function testTheOwnersNameForTheComputerSurvivesAReinstall(): void
    {
        $owner = $this->makeIdentity('Rahul');

        $first = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25', 'deviceName' => 'PC-25']);
        $this->db->table('remote_devices')->where('uuid', $first['device']['uuid'])->update(['device_name' => 'Front desk']);

        $second = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25', 'deviceName' => 'PC-25']);

        $this->assertSame('Front desk', $second['device']['device_name']);
    }

    public function testUnattendedAccessIsOffAfterAReinstall(): void
    {
        $owner = $this->makeIdentity('Rahul');

        $first = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);
        $this->db->table('remote_devices')->where('uuid', $first['device']['uuid'])->update(['unattended_access_enabled' => true]);

        $second = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);

        $this->assertFalse($second['device']['unattended_access_enabled']);
    }

    /** Two PCs made from one disk image share the identifier; their names differ. */
    public function testAnotherComputerWithTheSameIdentifierIsItsOwnComputer(): void
    {
        $owner = $this->makeIdentity('Rahul');

        $first  = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);
        $second = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-26']);

        $this->assertNotSame($first['device']['uuid'], $second['device']['uuid']);
        $this->assertNotSame($first['device']['remote_id'], $second['device']['remote_id']);
    }

    /** A computer that is running right now is not the one asking with a new key. */
    public function testAComputerThatIsOnlineIsNeverTakenOver(): void
    {
        $owner = $this->makeIdentity('Rahul');

        $first = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);
        $this->markDeviceOnline($first['device']['uuid']);

        $second = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);

        $this->assertNotSame($first['device']['uuid'], $second['device']['uuid']);
    }

    /** The identifier finds the owner's own row and nobody else's. */
    public function testTheIdentifierObtainsNothingOfSomebodyElses(): void
    {
        $owner    = $this->makeIdentity('Rahul');
        $stranger = $this->makeIdentity('Stranger');

        $first  = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);
        $second = $this->enrolDevice($stranger, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);

        $this->assertNotSame($first['device']['uuid'], $second['device']['uuid']);
        $this->assertSame($owner->id, (int) Services::deviceService()->findByUuidOrFail($first['device']['uuid'])['user_id']);
    }

    public function testARevokedComputerIsNotBroughtBackByAReinstall(): void
    {
        $owner = $this->makeIdentity('Rahul');

        $first = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);
        Services::deviceService()->revoke($owner, $first['device']['uuid']);

        $second = $this->enrolDevice($owner, null, ['machineId' => self::MACHINE, 'hostname' => 'PC-25']);

        $this->assertNotSame($first['device']['uuid'], $second['device']['uuid']);
    }

    public function testAnAgentThatSendsNoIdentifierEnrolsAsBefore(): void
    {
        $owner = $this->makeIdentity('Rahul');

        $first  = $this->enrolDevice($owner, null, ['hostname' => 'PC-25']);
        $second = $this->enrolDevice($owner, null, ['hostname' => 'PC-25', 'machineId' => 'not-an-identifier']);

        $this->assertNotSame($first['device']['uuid'], $second['device']['uuid']);
        $this->assertNull($second['device']['machine_id'] ?? null);
    }

    /** An older row learns its identifier the next time the same key enrols. */
    public function testAnEarlierRowLearnsItsIdentifier(): void
    {
        $owner = $this->makeIdentity('Rahul');
        $keys  = $this->makeDeviceKeypair();

        $this->enrolDevice($owner, null, ['publicKey' => $keys['publicKey'], 'hostname' => 'PC-25']);
        $again = $this->enrolDevice($owner, null, ['publicKey' => $keys['publicKey'], 'hostname' => 'PC-25', 'machineId' => self::OTHER]);

        $this->assertSame(self::OTHER, $again['device']['machine_id']);
    }

    // ------------------------------------------------- a change of owner

    public function testAComputerBelongsToThePersonWhoSignsInAtIt(): void
    {
        $rahul = $this->makeIdentity('Rahul');
        $raman = $this->makeIdentity('Raman');
        $keys  = $this->makeDeviceKeypair();

        $device = $this->enrolDevice($rahul, null, ['publicKey' => $keys['publicKey'], 'hostname' => 'RAMAN'])['device'];
        $this->db->table('remote_devices')->where('uuid', $device['uuid'])->update(['unattended_access_enabled' => true]);

        $moved = $this->enrolDevice($raman, null, [
            'publicKey'   => $keys['publicKey'],
            'hostname'    => 'RAMAN',
            'deviceProof' => $this->credentialFor($device['uuid']),
        ])['device'];

        $this->assertSame($device['uuid'], $moved['uuid']);
        $this->assertSame($device['remote_id'], $moved['remote_id'], 'the computer keeps its Remote ID');
        $this->assertSame($raman->id, (int) $moved['user_id']);
        $this->assertFalse($moved['unattended_access_enabled'], "the previous owner's standing access goes with them");

        $this->assertSame(0, Services::deviceService()->forPerson($rahul)['total']);
        $this->assertSame(1, Services::deviceService()->forPerson($raman)['total']);
    }

    /** A credential for a different computer proves nothing about this one. */
    public function testAnotherComputersCredentialDoesNotMoveThisOne(): void
    {
        $rahul = $this->makeIdentity('Rahul');
        $raman = $this->makeIdentity('Raman');
        $keys  = $this->makeDeviceKeypair();

        $this->enrolDevice($rahul, null, ['publicKey' => $keys['publicKey']]);
        $ramans = $this->enrolDevice($raman, null)['device'];

        $this->expectException(ApiException::class);
        $this->expectExceptionMessage('That device key is already registered');

        $this->enrolDevice($raman, null, [
            'publicKey'   => $keys['publicKey'],
            'deviceProof' => $this->credentialFor($ramans['uuid']),
        ]);
    }

    public function testAForgedCredentialDoesNotMoveAComputer(): void
    {
        $rahul = $this->makeIdentity('Rahul');
        $raman = $this->makeIdentity('Raman');
        $keys  = $this->makeDeviceKeypair();

        $this->enrolDevice($rahul, null, ['publicKey' => $keys['publicKey']]);

        $this->expectException(ApiException::class);
        $this->expectExceptionMessage('That device key is already registered');

        $this->enrolDevice($raman, null, ['publicKey' => $keys['publicKey'], 'deviceProof' => 'device.e30.AAAA']);
    }

    private function credentialFor(string $deviceUuid): string
    {
        return 'device.' . DevicePrincipal::issue(
            Services::remoteConfig(),
            $deviceUuid,
            null,
            DevicePrincipal::agentScopes(),
            time() + 600,
        );
    }
}
