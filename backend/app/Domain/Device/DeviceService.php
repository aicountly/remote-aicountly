<?php

declare(strict_types=1);

namespace App\Domain\Device;

use App\Domain\Access\UnattendedPasswords;
use App\Domain\Audit\AuditService;
use App\Domain\Audit\EventType;
use App\Domain\Auth\RemoteIdentity;
use App\Domain\Policy\EffectivePolicy;
use App\Domain\Policy\EffectivePolicyResolver;
use App\Domain\Policy\PermissionCatalog;
use App\Domain\Policy\PlanEntitlements;
use App\Domain\Support\ApiException;
use App\Domain\Support\Clock;
use App\Domain\Support\Ids;
use App\Domain\Support\Presenter;
use App\Domain\TwoStep\TwoStepService;
use CodeIgniter\Database\BaseBuilder;
use CodeIgniter\Database\BaseConnection;
use Config\Remote as RemoteConfig;

/**
 * Devices: enrolling one, listing them, revoking one, and the separate,
 * deliberate act of turning unattended access on.
 *
 * `remote_devices` existed before any of this did, which is the point — the
 * desktop agent is a participant with different capabilities, not a second
 * product with a second identity system.
 *
 * Three properties this class exists to hold:
 *
 *   * **A device belongs to exactly one company.** Enrolment resolves the
 *     enroller's policy *for the company being enrolled into* before it writes
 *     anything, so holding `remote.device.enrol` at one organisation enrols
 *     nothing at another.
 *   * **A public key identifies one device, platform-wide.** Two devices
 *     sharing a key would both pass the same signature check. The database
 *     refuses it; this class turns the refusal into a sentence.
 *   * **Unattended access is its own workflow.** Its own entitlement, its own
 *     company switch, its own permission, its own audit event, its own
 *     timestamp, and its own revocation. It is never a side effect of an
 *     attended session, and it is switched off the moment the device is
 *     revoked or suspended.
 */
class DeviceService
{
    public const STATUS_PENDING   = 'PENDING';
    public const STATUS_ACTIVE    = 'ACTIVE';
    public const STATUS_SUSPENDED = 'SUSPENDED';
    public const STATUS_REVOKED   = 'REVOKED';

    /** How many devices one company may enrol. A ceiling, not a licence model. */
    private const MAX_DEVICES_PER_COMPANY = 500;

    public function __construct(
        private readonly BaseConnection $db,
        private readonly EffectivePolicyResolver $policies,
        private readonly AuditService $audit,
        private readonly RemoteConfig $config,
        private readonly TwoStepService $twoStep,
    ) {
    }

    // ------------------------------------------------------------- enrolment

    /**
     * Enrol this machine, for the signed-in user who is sitting at it.
     *
     * The agent generates its keypair locally and sends only the public half;
     * the private key never leaves the machine and never appears in any request
     * this method could see. What arrives here is a public key, a name and some
     * inventory — all of it useless to anyone who steals it.
     *
     * Re-enrolling the *same* public key is idempotent: an agent that lost its
     * enrolment record but still holds its key gets its row back rather than a
     * duplicate. Re-enrolling a *different* key against a name that already
     * exists creates a second device, because it is one — a reinstalled machine
     * with a new key is not the machine that was enrolled before.
     *
     * @param  array{deviceName: string, publicKey: string, operatingSystem?: ?string,
     *               osVersion?: ?string, architecture?: ?string, hostname?: ?string,
     *               agentVersion?: ?string, deviceType?: ?string,
     *               capabilities?: array<string, mixed>} $input
     * @return array<string, mixed> the device row
     */
    public function enrol(RemoteIdentity $identity, ?int $companyId, array $input): array
    {
        // Null is a personal device: one that belongs to the person who
        // enrolled it and to no organisation. It is not a lesser device — the
        // same key, the same credential, the same consent gate — it simply has
        // no tenant whose policy also has to agree.
        $policy = $this->policies->resolve(
            $identity,
            $companyId === null ? 'PERSONAL' : 'COMPANY',
            $companyId,
        );

        if (! $policy->remoteEnabled) {
            throw ApiException::forbidden(
                'COMPANY_REMOTE_DISABLED',
                $companyId === null
                    ? 'Remote is turned off for this account.'
                    : 'Remote is turned off for this organisation.',
            );
        }

        if (! $policy->can(PermissionCatalog::DEVICE_ENROL)) {
            throw ApiException::forbidden(
                'DEVICE_ENROL_DENIED',
                $companyId === null
                    ? 'Your licence does not include registering a computer.'
                    : 'You do not have permission to register a device for this organisation.',
                ['permission' => PermissionCatalog::DEVICE_ENROL],
            );
        }

        $publicKey = DeviceSignature::normalisePublicKey((string) ($input['publicKey'] ?? ''));
        if ($publicKey === null) {
            throw ApiException::badRequest(
                'DEVICE_KEY_INVALID',
                'That is not a valid Ed25519 public key.',
            );
        }

        $fingerprint = DeviceSignature::fingerprint($publicKey);
        $machineId   = self::machineId($input['machineId'] ?? null);

        // Same key, already enrolled? Then this is the same machine, and the
        // honest answer is its existing row — but only to somebody who may see
        // it. Reporting "already enrolled elsewhere" to a stranger would leak
        // that a key is in use at another organisation.
        $existing = $this->db->table('remote_devices')
            ->where('public_key_fingerprint', $fingerprint)
            ->get()
            ->getRowArray();

        if ($existing !== null) {
            $existingCompany = $existing['company_id'] === null ? null : (int) $existing['company_id'];
            $sameOwner       = $companyId === null
                ? $existingCompany === null && (int) $existing['user_id'] === $identity->id
                : $existingCompany === $companyId;

            // Somebody else signing in at a personal computer, with that computer's own credential to
            // show for it: the computer is theirs now. Without the credential a public key is only a
            // string anybody may have copied, and the answer stays "in use".
            $takesOver = ! $sameOwner && $this->provesPossession($existing, $companyId, $input['deviceProof'] ?? null);

            if (! $sameOwner && ! $takesOver) {
                throw ApiException::conflict(
                    'DEVICE_KEY_IN_USE',
                    'That device key is already registered. Reinstall the agent to generate a new one.',
                );
            }

            if ((string) $existing['status'] === self::STATUS_REVOKED) {
                throw ApiException::conflict(
                    'DEVICE_REVOKED',
                    'This device was revoked by an administrator. Reinstall the agent to register it again.',
                );
            }

            if ($takesOver) {
                $this->changeOwner($this->castRow($existing), $identity);
                $existing = $this->findByUuidOrFail((string) $existing['uuid']);
            }

            return $this->refreshEnrolment($this->castRow($existing), $identity, $input);
        }

        // A new key from a computer this person enrolled before: AICountly Remote was removed and
        // installed again, which makes a new key. The same computer keeps its row and its Remote ID.
        $earlier = $this->earlierEnrolment($identity, $companyId, $machineId, $input['hostname'] ?? null);
        if ($earlier !== null) {
            return $this->rebind($earlier, $identity, $input, $publicKey, $fingerprint);
        }

        $live = [self::STATUS_PENDING, self::STATUS_ACTIVE, self::STATUS_SUSPENDED];

        // The company's Manage plan (remote.max_devices, CONTRACTS §3.6): 402 PLAN_LIMIT_REACHED. Absent =
        // unlimited; the hard ceiling below still applies. Re-enrolling a known machine (above) never counts.
        // A personal device has no company plan to be counted against, so it is counted against its owner.
        if ($companyId !== null) {
            PlanEntitlements::assertRoom(
                $this->db,
                $companyId,
                PlanEntitlements::MAX_DEVICES,
                fn (): int => $this->db->table('remote_devices')
                    ->where('company_id', $companyId)
                    ->whereIn('status', $live)
                    ->countAllResults(),
                'registered computer',
                'registered computers',
            );
        }

        $countQuery = $this->db->table('remote_devices')->whereIn('status', $live);

        if ($companyId === null) {
            $countQuery->where('company_id', null)->where('user_id', $identity->id);
        } else {
            $countQuery->where('company_id', $companyId);
        }

        if ($countQuery->countAllResults() >= self::MAX_DEVICES_PER_COMPANY) {
            throw ApiException::conflict(
                'DEVICE_LIMIT_REACHED',
                $companyId === null
                    ? 'You have reached your registered computer limit. Remove one you no longer use.'
                    : 'This organisation has reached its registered device limit. Revoke a device you no longer use.',
            );
        }

        $uuid = Ids::uuid4();

        // The device's *declared* capabilities are stored as they arrived, as
        // an upper bound on what the software can do. They are intersected with
        // the organisation's policy every time a session is created — a device
        // cannot widen anything by editing this JSON.
        $declared = DeviceCapabilities::normaliseDeclaration($input['capabilities'] ?? []);

        $this->db->transException(true)->transStart();

        $this->db->table('remote_devices')->insert([
            'uuid'                   => $uuid,
            // The computer's permanent address (Remote 2.0). Allocated once, kept through re-enrolment of the
            // same key, never reused — see \App\Domain\Access\RemoteIds.
            'remote_id'              => \App\Domain\Access\RemoteIds::allocate($this->db),
            'company_id'             => $companyId,
            'user_id'                => $identity->id,
            'enrolled_by_user_id'    => $identity->id,
            'device_name'            => $this->cleanName($input['deviceName'] ?? ''),
            'device_type'            => $this->deviceType($input['deviceType'] ?? null),
            'operating_system'       => $this->clean($input['operatingSystem'] ?? null, 60),
            'os_version'             => $this->clean($input['osVersion'] ?? null, 60),
            'architecture'           => $this->clean($input['architecture'] ?? null, 16),
            'hostname'               => $this->clean($input['hostname'] ?? null, 160),
            'agent_version'          => $this->clean($input['agentVersion'] ?? null, 32),
            'key_algorithm'          => DeviceSignature::ALGORITHM,
            'public_key'             => $publicKey,
            'public_key_fingerprint' => $fingerprint,
            'machine_id'             => $machineId,
            'capabilities'           => json_encode($declared, JSON_UNESCAPED_SLASHES),
            // ACTIVE straight away: the person doing this is signed in, holds
            // the permission, and is physically at the machine. A pending queue
            // would be an approval step with nobody meaningful to approve it —
            // and unattended access, which is the part that needs deliberation,
            // has its own separate act below.
            'status'                 => self::STATUS_ACTIVE,
            'presence_state'         => 'OFFLINE',
            'unattended_access_enabled' => false,
        ]);

        $device = $this->findByUuidOrFail($uuid);

        $this->audit->recordMaterial(
            EventType::DEVICE_ENROLLED,
            $identity->id,
            'USER',
            $companyId,
            null,
            null,
            null,
            [
                'deviceUuid'      => $uuid,
                'deviceName'      => $device['device_name'],
                'operatingSystem' => $device['operating_system'],
                'agentVersion'    => $device['agent_version'],
                // The fingerprint, not the key: enough for an administrator to
                // compare with what the agent displays, and not a credential.
                'keyFingerprint'  => DeviceSignature::displayFingerprint($fingerprint),
            ],
            ['type' => 'device', 'id' => $uuid, 'label' => (string) $device['device_name']],
            'Enrolled device ' . $device['device_name'],
        );
        $this->db->transComplete();

        return $device;
    }

    /**
     * The same machine, same key, enrolling again — an agent upgrade, a
     * reinstall that kept its key, or a rename.
     *
     * @param  array<string, mixed> $device
     * @param  array<string, mixed> $input
     * @return array<string, mixed>
     */
    private function refreshEnrolment(array $device, RemoteIdentity $identity, array $input): array
    {
        $update = [
            'device_name'      => $this->cleanName($input['deviceName'] ?? (string) $device['device_name']),
            'operating_system' => $this->clean($input['operatingSystem'] ?? null, 60) ?? $device['operating_system'],
            'os_version'       => $this->clean($input['osVersion'] ?? null, 60) ?? $device['os_version'],
            'architecture'     => $this->clean($input['architecture'] ?? null, 16) ?? $device['architecture'],
            'hostname'         => $this->clean($input['hostname'] ?? null, 160) ?? $device['hostname'],
            'agent_version'    => $this->clean($input['agentVersion'] ?? null, 32) ?? $device['agent_version'],
            'capabilities'     => json_encode(
                DeviceCapabilities::normaliseDeclaration($input['capabilities'] ?? []),
                JSON_UNESCAPED_SLASHES,
            ),
            'updated_at'       => Clock::now(),
        ];

        // Learned the first time an agent new enough to send it enrols again; kept after that.
        $machineId = self::machineId($input['machineId'] ?? null);
        if ($machineId !== null) {
            $update['machine_id'] = $machineId;
        }

        // A suspended device that re-enrols with the right key becomes active
        // again; a revoked one never does — that decision was an administrator's
        // and is not undone by reinstalling software.
        if ((string) $device['status'] === self::STATUS_SUSPENDED) {
            $update['status'] = self::STATUS_ACTIVE;
        }

        $this->db->table('remote_devices')->where('id', $device['id'])->update($update);

        $this->audit->recordAudit(
            EventType::DEVICE_UPDATED,
            $identity->id,
            'USER',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            ['deviceUuid' => (string) $device['uuid'], 'reason' => 'RE_ENROLMENT'],
        );

        return $this->findByUuidOrFail((string) $device['uuid']);
    }

    /**
     * What the agent sends to say which machine it is: 64 hex characters, a SHA-256 of an identifier
     * the operating system keeps. Anything else is treated as not sent.
     */
    private static function machineId(mixed $value): ?string
    {
        $value = is_string($value) ? strtolower(trim($value)) : '';

        return preg_match('/^[0-9a-f]{64}$/', $value) === 1 ? $value : null;
    }

    /**
     * Is `$proof` this very device's own credential (`device.<token>`, as it sends on every request
     * of its own)? Only the machine holding the enrolled private key can have been issued one.
     *
     * Personal computers only: a company's device belongs to the company, whoever is signed in.
     *
     * @param array<string, mixed> $existing
     */
    private function provesPossession(array $existing, ?int $companyId, mixed $proof): bool
    {
        if ($companyId !== null || $existing['company_id'] !== null || ! is_string($proof)) {
            return false;
        }

        $prefix = \App\Filters\DeviceAuthFilter::PREFIX;
        if (! str_starts_with($proof, $prefix)) {
            return false;
        }

        $principal = DevicePrincipal::verify($this->config, substr($proof, strlen($prefix)));

        return $principal !== null && hash_equals((string) $existing['uuid'], $principal->deviceUuid);
    }

    /**
     * A personal computer changes hands: the person now signed in at it becomes its owner.
     *
     * Unattended access is turned off with it. It was the previous owner's standing permission to
     * connect with nobody there, and it is not theirs to keep on somebody else's computer.
     *
     * @param array<string, mixed> $device
     */
    private function changeOwner(array $device, RemoteIdentity $identity): void
    {
        $this->db->transException(true)->transStart();

        $this->db->table('remote_devices')->where('id', $device['id'])->update([
            'user_id'             => $identity->id,
            'enrolled_by_user_id' => $identity->id,
            'updated_at'          => Clock::now(),
        ]);
        $this->clearUnattended((int) $device['id']);

        $this->audit->recordMaterial(
            EventType::DEVICE_UPDATED,
            $identity->id,
            'USER',
            null,
            null,
            null,
            null,
            [
                'deviceUuid'      => (string) $device['uuid'],
                'reason'          => 'OWNER_CHANGED',
                'previousOwnerId' => $device['user_id'] !== null ? (int) $device['user_id'] : null,
            ],
            ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => (string) $device['device_name']],
            'Computer ' . $device['device_name'] . ' now belongs to the person signed in at it',
        );

        $this->db->transComplete();
    }

    /**
     * The row this person already has for the machine now enrolling with a key nobody has seen.
     *
     * Matched on the machine identifier and the computer's name together, among this owner's
     * computers only, and never a computer that is online at this moment: two PCs made from one
     * disk image share the identifier, and the one that is running is plainly not the one asking.
     *
     * @return array<string, mixed>|null
     */
    private function earlierEnrolment(RemoteIdentity $identity, ?int $companyId, ?string $machineId, mixed $hostname): ?array
    {
        $hostname = $this->clean($hostname, 160);
        if ($machineId === null || $hostname === null) {
            return null;
        }

        $builder = $this->db->table('remote_devices')
            ->where('machine_id', $machineId)
            ->where('LOWER(hostname)', strtolower($hostname))
            ->where('status !=', self::STATUS_REVOKED);

        if ($companyId === null) {
            $builder->where('company_id', null)->where('user_id', $identity->id);
        } else {
            $builder->where('company_id', $companyId);
        }

        foreach ($builder->orderBy('id', 'DESC')->get()->getResultArray() as $row) {
            $row = $this->castRow($row);
            if (! $this->isOnline($row)) {
                return $row;
            }
        }

        return null;
    }

    /**
     * Give an earlier row the key the reinstalled agent made. The Remote ID, the name the owner gave
     * it, its favourites and its history stay; the old key stops working, and unattended access is
     * off until the owner turns it on again for the new key.
     *
     * @param array<string, mixed> $device
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    private function rebind(array $device, RemoteIdentity $identity, array $input, string $publicKey, string $fingerprint): array
    {
        $this->db->transException(true)->transStart();

        $this->db->table('remote_devices')->where('id', $device['id'])->update([
            'key_algorithm'          => DeviceSignature::ALGORITHM,
            'public_key'             => $publicKey,
            'public_key_fingerprint' => $fingerprint,
            'presence_state'         => 'OFFLINE',
            'updated_at'             => Clock::now(),
        ]);
        $this->clearUnattended((int) $device['id']);

        $this->audit->recordMaterial(
            EventType::DEVICE_UPDATED,
            $identity->id,
            'USER',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            [
                'deviceUuid'     => (string) $device['uuid'],
                'reason'         => 'REINSTALLED',
                'keyFingerprint' => DeviceSignature::displayFingerprint($fingerprint),
            ],
            ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => (string) $device['device_name']],
            'Computer ' . $device['device_name'] . ' was set up again and kept its Remote ID',
        );

        // The owner's own name for the computer stays: only a first enrolment takes it from the machine.
        $input['deviceName'] = (string) $device['device_name'];
        $device              = $this->refreshEnrolment($this->findByUuidOrFail((string) $device['uuid']), $identity, $input);

        $this->db->transComplete();

        return $device;
    }

    // ------------------------------------------------------------ management

    /**
     * Every device in a company the caller may see.
     *
     * `remote.device.manage` shows the organisation's devices; without it a
     * person sees only the ones they enrolled themselves. There is no third
     * case — a device nobody can see is a device nobody can revoke.
     *
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function forCompany(RemoteIdentity $identity, int $companyId, int $limit = 50, int $offset = 0, ?string $search = null, bool $includeRevoked = true): array
    {
        $policy = $this->policies->resolve($identity, 'COMPANY', $companyId);

        $builder = $this->db->table('remote_devices d')
            ->select('d.*, i.display_name AS owner_name, e.display_name AS enrolled_by_name')
            ->join('remote_identities i', 'i.id = d.user_id', 'left')
            ->join('remote_identities e', 'e.id = d.enrolled_by_user_id', 'left')
            ->where('d.company_id', $companyId);

        if (! $policy->can(PermissionCatalog::DEVICE_MANAGE)) {
            $builder->where('d.user_id', $identity->id);
        }

        $this->narrow($builder, $search, $includeRevoked);

        return $this->page($builder, $limit, $offset);
    }

    /**
     * A person's own computers — the ones registered with no organisation.
     *
     * The ordinary case: somebody installs the agent and registers the
     * computer in front of them. Nobody else can see these, so there is no
     * permission to consult; whoever owns the row is whoever may list it.
     *
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function forPerson(RemoteIdentity $identity, int $limit = 50, int $offset = 0, ?string $search = null, bool $includeRevoked = true): array
    {
        $builder = $this->db->table('remote_devices d')
            ->select('d.*, i.display_name AS owner_name, e.display_name AS enrolled_by_name')
            ->join('remote_identities i', 'i.id = d.user_id', 'left')
            ->join('remote_identities e', 'e.id = d.enrolled_by_user_id', 'left')
            ->where('d.company_id', null)
            ->where('d.user_id', $identity->id);

        $this->narrow($builder, $search, $includeRevoked);

        return $this->page($builder, $limit, $offset);
    }

    /**
     * The computers the calling device's owner has, as the desktop app's own
     * "Your computers" list shows them.
     *
     * Asked with the device's credential, not a person's, so it is answered
     * from the device row alone: its owner, and its scope. A personal
     * computer's list is its owner's other personal computers (`company_id IS
     * NULL`) — never their organisation's machines, and never anybody else's,
     * because nothing in the request names a person or a company for it to be
     * pointed at. A company device would list its owner's devices in that same
     * company and nothing wider, which is the same rule written for the other
     * scope.
     *
     * Revoked computers are left out: they cannot be connected to, they cannot
     * come back (re-enrolling a revoked key is refused), and a list that keeps
     * every computer somebody ever signed out of fills up with machines that
     * no longer exist. The rest are listed whatever their state, because a
     * suspended computer is still one of theirs and the status says why it
     * cannot be reached.
     *
     * This computer comes first, then the rest by name, so the app can mark it
     * without searching — and a device whose owner has gone (`user_id` null,
     * the identity deleted) lists only itself, since there is nobody whose
     * other computers it could mean.
     *
     * @return array{device: array<string, mixed>, items: list<array<string, mixed>>}
     */
    public function computersFor(DevicePrincipal $principal): array
    {
        $device = $this->findByUuidOrFail($principal->deviceUuid);

        if ($device['user_id'] === null) {
            return ['device' => $device, 'items' => [$device]];
        }

        $builder = $this->db->table('remote_devices')
            ->where('user_id', (int) $device['user_id'])
            ->where('status !=', self::STATUS_REVOKED);

        if ($device['company_id'] === null) {
            $builder->where('company_id', null);
        } else {
            $builder->where('company_id', (int) $device['company_id']);
        }

        $rows = $builder
            ->orderBy('LOWER(device_name)', 'ASC', false)
            ->orderBy('created_at', 'ASC')
            ->orderBy('id', 'ASC')
            ->get()
            ->getResultArray();

        $first  = [];
        $others = [];
        foreach ($rows as $row) {
            if ((int) $row['id'] === (int) $device['id']) {
                $first[] = $this->castRow($row);
            } else {
                $others[] = $this->castRow($row);
            }
        }

        return ['device' => $device, 'items' => array_merge($first, $others)];
    }

    /**
     * One page of a device listing, in the order every listing uses.
     *
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    /**
     * Search by name or Remote ID (spaces and dashes in an ID ignored), and leave unlinked computers out when
     * asked — the Remote 2.0 "My devices" list shows only computers that are still linked.
     */
    private function narrow(BaseBuilder $builder, ?string $search, bool $includeRevoked): void
    {
        if (! $includeRevoked) {
            $builder->where('d.status !=', self::STATUS_REVOKED);
        }

        $search = trim((string) $search);
        if ($search === '') {
            return;
        }

        $search = mb_substr($search, 0, 80);
        $digits = preg_replace('/[\s\-]+/', '', $search) ?? '';

        $builder->groupStart()->like('d.device_name', $search, 'both', null, true);
        if ($digits !== '' && ctype_digit($digits)) {
            $builder->orLike('d.remote_id', $digits, 'after');
        }
        $builder->groupEnd();
    }

    private function page(BaseBuilder $builder, int $limit, int $offset): array
    {
        $total = (clone $builder)->countAllResults(false);

        $rows = $builder
            ->orderBy('d.status', 'ASC')
            ->orderBy('d.device_name', 'ASC')
            ->limit(max(1, min(200, $limit)), max(0, $offset))
            ->get()
            ->getResultArray();

        return [
            'items' => array_map(fn (array $row) => $this->castRow($row), $rows),
            'total' => $total,
        ];
    }

    /**
     * One device, if this caller may see it.
     *
     * 404 rather than 403 for a device in another tenant, exactly as sessions
     * do: an id must not be probeable for existence.
     *
     * @return array<string, mixed>
     */
    public function findForUser(RemoteIdentity $identity, string $uuid): array
    {
        $device = $this->findByUuidOrFail($uuid);

        // A personal device answers to its owner and to nobody else, whatever
        // anybody holds. `remote.device.manage` means "an organisation's
        // devices", and a personal computer is in no organisation — but the
        // check below would read it from the *caller's* personal policy, where
        // a platform-wide role or user rule could switch it on, and so let one
        // person rename, revoke or open the history of another's computer.
        // There is no administrator of somebody else's own computer.
        if ($device['company_id'] === null) {
            if ($device['user_id'] !== null && (int) $device['user_id'] === $identity->id) {
                return $device;
            }

            throw ApiException::notFound('That device could not be found.');
        }

        try {
            $policy = $this->policyForDevice($identity, $device);
        } catch (ApiException) {
            throw ApiException::notFound('That device could not be found.');
        }

        if ($policy->can(PermissionCatalog::DEVICE_MANAGE)) {
            return $device;
        }

        if ($device['user_id'] !== null && (int) $device['user_id'] === $identity->id) {
            return $device;
        }

        throw ApiException::notFound('That device could not be found.');
    }

    /**
     * Rename a device, or suspend/resume it.
     *
     * @param  array{deviceName?: string, status?: string} $input
     * @return array<string, mixed>
     */
    public function update(RemoteIdentity $identity, string $uuid, array $input): array
    {
        $device = $this->findForUser($identity, $uuid);
        $this->assertManageable($identity, $device);

        if ((string) $device['status'] === self::STATUS_REVOKED) {
            throw ApiException::conflict('DEVICE_REVOKED', 'That device has been revoked.');
        }

        $update = [];

        if (isset($input['deviceName']) && is_string($input['deviceName'])) {
            // A rename made from a page that had read an older name is refused rather than silently
            // overwriting the newer one (the desktop app and the web can both rename).
            if (isset($input['expectedNameVersion'])
                && (int) $input['expectedNameVersion'] !== (int) ($device['name_version'] ?? 1)
            ) {
                throw ApiException::conflict(
                    'DEVICE_NAME_CHANGED',
                    'This computer was renamed somewhere else a moment ago. Reload to see its current name.',
                    ['deviceName' => $device['device_name'], 'nameVersion' => (int) ($device['name_version'] ?? 1)],
                );
            }

            $name = $this->cleanName($input['deviceName']);
            if ($name !== (string) $device['device_name']) {
                $update['device_name']  = $name;
                $update['name_version'] = (int) ($device['name_version'] ?? 1) + 1;
            }
        }

        if (isset($input['status']) && is_string($input['status'])) {
            $status = strtoupper($input['status']);
            if (! in_array($status, [self::STATUS_ACTIVE, self::STATUS_SUSPENDED], true)) {
                throw ApiException::badRequest(
                    'DEVICE_STATUS_INVALID',
                    'A device can be made active or suspended here. Revoking is a separate action.',
                );
            }

            $update['status'] = $status;

            // The database refuses unattended access on a non-ACTIVE device, so
            // suspending has to withdraw it in the same statement. That is the
            // intended behaviour, not a workaround: a suspended machine must
            // not remain reachable without anybody at it.
            if ($status === self::STATUS_SUSPENDED) {
                $update['unattended_access_enabled'] = false;
                $update['unattended_enabled_at']     = null;
                $update += UnattendedPasswords::CLEARED;
            }
        }

        if ($update === []) {
            return $device;
        }

        $update['updated_at'] = Clock::now();

        $this->db->transException(true)->transStart();
        $write = $this->db->table('remote_devices')->where('id', $device['id']);
        if (isset($update['name_version'])) {
            // Two renames that read the same version (desktop and web at once): only the first one lands.
            $write->where('name_version', (int) ($device['name_version'] ?? 1));
        }
        $write->update($update);

        if (isset($update['name_version']) && $this->db->affectedRows() === 0) {
            $this->db->transRollback();

            throw $this->nameChanged($uuid);
        }

        $touched = array_diff_key(
            $update,
            ['updated_at' => 1, 'unattended_enabled_at' => 1, 'name_version' => 1],
            UnattendedPasswords::CLEARED,
        );
        $changes = AuditService::diff($device, $touched, ['device_name' => 'Device name']);
        $this->audit->recordMaterial(
            EventType::DEVICE_UPDATED,
            $identity->id,
            'USER',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            ['deviceUuid' => $uuid, 'changes' => $changes],
            ['type' => 'device', 'id' => $uuid, 'label' => (string) ($update['device_name'] ?? $device['device_name'])],
            'Updated device ' . ($update['device_name'] ?? $device['device_name']),
        );
        $this->db->transComplete();

        return $this->findByUuidOrFail($uuid);
    }

    /**
     * The person at the computer renaming it in the desktop app. The same name rules and version as
     * {@see update()}; only the name can change this way.
     *
     * @return array<string, mixed>
     */
    public function renameByDevice(DevicePrincipal $principal, string $name, ?int $expectedNameVersion): array
    {
        $device = $this->findByUuidOrFail($principal->deviceUuid);

        if ($expectedNameVersion !== null && $expectedNameVersion !== (int) ($device['name_version'] ?? 1)) {
            throw ApiException::conflict(
                'DEVICE_NAME_CHANGED',
                'This computer was renamed somewhere else a moment ago. Reload to see its current name.',
                ['deviceName' => $device['device_name'], 'nameVersion' => (int) ($device['name_version'] ?? 1)],
            );
        }

        $clean = $this->cleanName($name);
        if ($clean === (string) $device['device_name']) {
            return $device;
        }

        $this->db->table('remote_devices')
            ->where('id', $device['id'])
            ->where('name_version', (int) ($device['name_version'] ?? 1))
            ->update([
                'device_name'  => $clean,
                'name_version' => (int) ($device['name_version'] ?? 1) + 1,
                'updated_at'   => Clock::now(),
            ]);

        // Renamed on the web between the read above and this write: that rename stands.
        if ($this->db->affectedRows() === 0) {
            throw $this->nameChanged($principal->deviceUuid);
        }

        $this->audit->recordMaterial(
            EventType::DEVICE_UPDATED,
            $device['user_id'] !== null ? (int) $device['user_id'] : null,
            'DEVICE',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            ['deviceUuid' => (string) $device['uuid'], 'changes' => AuditService::diff($device, ['device_name' => $clean], ['device_name' => 'Device name'])],
            ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => $clean],
            'Renamed device to ' . $clean,
        );

        return $this->findByUuidOrFail($principal->deviceUuid);
    }

    /** The 409 for a rename that lost to another one, with the name that won. */
    private function nameChanged(string $uuid): ApiException
    {
        $current = $this->findByUuidOrFail($uuid);

        return ApiException::conflict(
            'DEVICE_NAME_CHANGED',
            'This computer was renamed somewhere else a moment ago. Reload to see its current name.',
            ['deviceName' => $current['device_name'], 'nameVersion' => (int) ($current['name_version'] ?? 1)],
        );
    }

    /**
     * Revoke a device, server-side and for good.
     *
     * The key stays in the row so an administrator can still see *which* key
     * was revoked, but the status makes it unusable: `authenticate()` refuses
     * anything that is not ACTIVE, so the agent's next call fails whether or
     * not it still holds an unexpired token.
     *
     * @return array<string, mixed>
     */
    public function revoke(RemoteIdentity $identity, string $uuid, ?string $reason = null): array
    {
        $device = $this->findForUser($identity, $uuid);
        $this->assertManageable($identity, $device);

        return $this->revokeDevice($device, $identity->id, 'USER', $reason);
    }

    /**
     * The machine revoking itself: "Sign this computer out" in the desktop app,
     * made with the device's own credential because that is the only one the
     * app holds.
     *
     * Not a second way of revoking. It is {@see revokeDevice()}, the same
     * revocation an owner's revoke from the console makes, so it takes away
     * exactly what that takes away and leaves the same audit entry — with the
     * machine as its actor, recorded against the person it belongs to, as
     * every other decision a device reports is. Without it, signing a computer
     * out deleted its key and left its row ACTIVE, on its owner's Computers
     * page for good.
     *
     * No permission is consulted, for the reason switching unattended access
     * off needs none: a machine taking itself away is not the act that needed
     * authorising. And it can reach no other device, because the only device
     * it is told about is the one its signed credential names.
     *
     * @return array<string, mixed>
     */
    public function revokeByDevice(DevicePrincipal $principal): array
    {
        $device = $this->findByUuidOrFail($principal->deviceUuid);

        return $this->revokeDevice(
            $device,
            $device['user_id'] !== null ? (int) $device['user_id'] : null,
            'DEVICE',
            'Signed out from the desktop app',
            ['by' => 'DEVICE'],
        );
    }

    /**
     * The one revocation, whoever asked for it.
     *
     * Idempotent. A device already revoked comes back as it is, and the UPDATE
     * is guarded on the status as well, so two revocations racing — the person
     * signing the computer out while an administrator removes it, or one
     * request retried — change the row once and record it once.
     *
     * @param  array<string, mixed> $device
     * @param  array<string, mixed> $metadata added to the audit entry
     * @return array<string, mixed>
     */
    private function revokeDevice(
        array $device,
        ?int $actorUserId,
        string $actorType,
        ?string $reason,
        array $metadata = [],
    ): array {
        $uuid = (string) $device['uuid'];

        if ((string) $device['status'] === self::STATUS_REVOKED) {
            return $device;
        }

        $this->db->transException(true)->transStart();

        $this->db->table('remote_devices')
            ->where('id', $device['id'])
            ->where('status !=', self::STATUS_REVOKED)
            ->update([
                'status'                    => self::STATUS_REVOKED,
                'unattended_access_enabled' => false,
                'unattended_enabled_at'     => null,
                'presence_state'            => 'OFFLINE',
                'revoked_at'                => Clock::now(),
                'revoked_by_user_id'        => $actorUserId,
                'updated_at'                => Clock::now(),
            ] + UnattendedPasswords::CLEARED);

        if ($this->db->affectedRows() === 0) {
            // Revoked by somebody else between the read and this statement.
            // Theirs is the change, and theirs is the record of it.
            $this->db->transComplete();

            return $this->findByUuidOrFail($uuid);
        }

        $this->audit->recordMaterial(
            EventType::DEVICE_REVOKED,
            $actorUserId,
            $actorType,
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            array_merge([
                'deviceUuid' => $uuid,
                'reason'     => $this->clean($reason, 120),
                'changes'    => AuditService::diff($device, ['status' => self::STATUS_REVOKED, 'unattended_access_enabled' => false]),
            ], $metadata),
            ['type' => 'device', 'id' => $uuid, 'label' => (string) $device['device_name']],
            'Revoked device ' . $device['device_name'],
        );

        // Unlinking takes everything with it (Remote 2.0): its temporary password, and every session it hosts
        // or was asked to host — waiting, accepted or running. Its signalling and relay credentials are
        // short-lived and refused at the next renewal; the agent's own next call fails on the REVOKED status.
        \Config\Services::temporaryPasswords()->revokeLive((int) $device['id'], 'DEVICE_REVOKED');
        $this->db->transComplete();

        \Config\Services::remoteAccess()->closeAllFor(
            $this->findByUuidOrFail($uuid),
            'DEVICE_REVOKED',
            $actorUserId,
            $actorType,
            EventType::SESSION_ENDED_DEVICE_REVOKED,
        );

        return $this->findByUuidOrFail($uuid);
    }

    // ----------------------------------------------------- unattended access

    /**
     * Turn unattended access on for one device.
     *
     * This is deliberately not a flag inside an attended session. It is a
     * distinct call, requiring a distinct permission
     * (`remote.unattended.access`), gated by a distinct policy switch
     * (`allow_unattended_access` — an organisation's, or for a personal
     * computer the platform's personal policy, which permits it) and a
     * distinct entitlement (`remote_entitlements.unattended_access`, which
     * Basic includes), recorded with who enabled it and when, and visible in
     * both the desktop agent and the web console. For a personal computer
     * `findForUser()` has already established that the caller is its owner:
     * nobody else can switch it on, as nobody else can connect to it.
     *
     * The caller must also acknowledge what it means. `confirm` is not
     * ceremony: the agent and the web console both show the same warning, and a
     * request without it is a request that skipped the screen carrying it.
     *
     * And the caller must have passed Remote's own two-step verification
     * **within the last few minutes** (`remote.twoStepStepUpSeconds`, ten by
     * default) — not merely some time today. This is the act that turns a
     * stolen portal session into a way onto somebody's computer, and the portal
     * sign-in is the one thing Remote cannot vouch for, so it is asked for a
     * fresh code rather than trusted. Somebody without two-step verification is
     * told to turn it on (`TWO_STEP_SETUP_REQUIRED`); somebody whose
     * verification is older is asked for a code (`TWO_STEP_REQUIRED`). The check
     * comes after "is this yours" and "may you", so a stranger still learns only
     * that the device could not be found. Switching unattended access *off*
     * never asks: stopping a computer being reachable must never be harder.
     *
     * @return array<string, mixed>
     */
    public function enableUnattended(RemoteIdentity $identity, string $uuid, bool $confirmed): array
    {
        $device = $this->findForUser($identity, $uuid);
        $personal = $device['company_id'] === null;

        $this->assertMayOpenUnattended($identity, $device, TwoStepService::PURPOSE_UNATTENDED_ENABLE);

        // The warning says who could connect, because that is what is being
        // agreed to: on a personal computer, its owner and nobody else.
        if (! $confirmed) {
            throw ApiException::badRequest(
                'UNATTENDED_CONFIRMATION_REQUIRED',
                $personal
                    ? 'Unattended access lets you connect to this computer from your own account when nobody is at it. Confirm to continue.'
                    : 'Unattended access lets an authorised colleague connect to this machine when nobody is at it. Confirm to continue.',
            );
        }

        if ($device['unattended_access_enabled'] === true) {
            return $device;
        }

        $this->db->transException(true)->transStart();

        $this->db->table('remote_devices')->where('id', $device['id'])->update([
            'unattended_access_enabled'     => true,
            'unattended_enabled_at'         => Clock::now(),
            'unattended_enabled_by_user_id' => $identity->id,
            'updated_at'                    => Clock::now(),
            // Switched on means open to its owner. Letting anybody else in is a separate act.
        ] + UnattendedPasswords::CLEARED);

        $this->audit->recordMaterial(
            EventType::UNATTENDED_ACCESS_ENABLED,
            $identity->id,
            'USER',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            [
                'deviceUuid' => $uuid,
                'deviceName' => $device['device_name'],
                'changes'    => AuditService::diff($device, ['unattended_access_enabled' => true], ['unattended_access_enabled' => 'Unattended access']),
            ],
            ['type' => 'device', 'id' => $uuid, 'label' => (string) $device['device_name']],
            'Enabled unattended access on ' . $device['device_name'],
        );
        $this->db->transComplete();

        return $this->findByUuidOrFail($uuid);
    }

    /**
     * Whether this person may make this computer reachable with nobody at it: the policy, the permission, an
     * active computer, and a fresh two-step code — in that order, so a stranger learns nothing new.
     *
     * A person's own computer has no organisation and no colleagues, so the sentences it is refused with must
     * not invent either. The checks are the same; only who they talk about differs.
     *
     * @param array<string, mixed> $device
     */
    private function assertMayOpenUnattended(RemoteIdentity $identity, array $device, string $purpose): void
    {
        $policy   = $this->policies->resolveForDevice($identity, $device);
        $personal = $device['company_id'] === null;

        if (! $policy->allowUnattendedAccess) {
            throw ApiException::forbidden(
                'UNATTENDED_ACCESS_NOT_ALLOWED',
                $personal
                    ? 'Unattended access is not available for this account.'
                    : 'Unattended access is not enabled for this organisation.',
                ['restrictions' => $policy->restrictions],
            );
        }

        if (! $policy->can(PermissionCatalog::UNATTENDED_ACCESS)) {
            throw ApiException::forbidden(
                'UNATTENDED_ACCESS_DENIED',
                'You do not have permission to enable unattended access.',
                ['permission' => PermissionCatalog::UNATTENDED_ACCESS],
            );
        }

        if ((string) $device['status'] !== self::STATUS_ACTIVE) {
            throw ApiException::conflict(
                'DEVICE_NOT_ACTIVE',
                'Only an active device can be reached without somebody at it.',
            );
        }

        $this->twoStep->requireVerified($identity, $this->config->twoStepStepUpSeconds, $purpose);
    }

    /**
     * Turn unattended access off.
     *
     * Two people can do this and both must be able to: the person at the
     * machine (through the agent, using its own device credential — see
     * {@see disableUnattendedByDevice()}) and a company administrator from the
     * web console. Neither route needs the other's cooperation, because
     * "I want my machine to stop being reachable" must never require a ticket.
     *
     * @return array<string, mixed>
     */
    public function disableUnattended(RemoteIdentity $identity, string $uuid): array
    {
        $device = $this->findForUser($identity, $uuid);

        // Deliberately *not* gated on `remote.unattended.access`: taking a
        // capability away is not the same act as granting it, and a person
        // whose permission was withdrawn must still be able to switch off what
        // they turned on while they had it.
        $this->assertOwnerOrManager($identity, $device);

        if ($device['unattended_access_enabled'] !== true) {
            return $device;
        }

        $this->db->transException(true)->transStart();
        $this->clearUnattended((int) $device['id']);

        $this->audit->recordMaterial(
            EventType::UNATTENDED_ACCESS_DISABLED,
            $identity->id,
            'USER',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            [
                'deviceUuid' => $uuid,
                'deviceName' => $device['device_name'],
                'by'         => 'USER',
                'changes'    => AuditService::diff($device, ['unattended_access_enabled' => false], ['unattended_access_enabled' => 'Unattended access']),
            ],
            ['type' => 'device', 'id' => $uuid, 'label' => (string) $device['device_name']],
            'Disabled unattended access on ' . $device['device_name'],
        );
        $this->db->transComplete();

        return $this->findByUuidOrFail($uuid);
    }

    /**
     * The agent switching its own unattended access off, locally.
     *
     * Somebody at the keyboard must be able to stop their machine being
     * reachable without signing in to a web console first.
     *
     * @return array<string, mixed>
     */
    public function disableUnattendedByDevice(DevicePrincipal $principal): array
    {
        $device = $this->findByUuidOrFail($principal->deviceUuid);

        if ($device['unattended_access_enabled'] === true) {
            $this->clearUnattended((int) $device['id']);

            $this->audit->recordAudit(
                EventType::UNATTENDED_ACCESS_DISABLED,
                null,
                'SYSTEM',
                $device['company_id'] !== null ? (int) $device['company_id'] : null,
                null,
                null,
                null,
                ['deviceUuid' => $principal->deviceUuid, 'by' => 'DEVICE'],
            );
        }

        return $this->findByUuidOrFail($principal->deviceUuid);
    }

    private function clearUnattended(int $deviceId): void
    {
        $this->db->table('remote_devices')->where('id', $deviceId)->update([
            'unattended_access_enabled'     => false,
            'unattended_enabled_at'         => null,
            'unattended_enabled_by_user_id' => null,
            'updated_at'                    => Clock::now(),
        ] + UnattendedPasswords::CLEARED);
    }

    /**
     * Set the password that lets somebody else in with nobody at the computer, or replace it.
     *
     * Held to everything switching unattended access on is held to — the policy, the permission, a fresh
     * two-step code, an explicit confirmation — because it opens the same door to more people. Only where
     * unattended access is already on, and only by somebody who manages the computer.
     *
     * @return array<string, mixed>
     */
    public function setUnattendedPassword(RemoteIdentity $identity, string $uuid, string $password, bool $confirmed): array
    {
        $device = $this->findForUser($identity, $uuid);
        $this->assertOwnerOrManager($identity, $device);
        $this->assertMayOpenUnattended($identity, $device, TwoStepService::PURPOSE_UNATTENDED_PASSWORD);

        if ($device['unattended_access_enabled'] !== true) {
            throw ApiException::conflict(
                'UNATTENDED_NOT_ENABLED',
                'Turn on unattended access for this computer first, then set a password.',
            );
        }

        if (! $confirmed) {
            throw ApiException::badRequest(
                'UNATTENDED_CONFIRMATION_REQUIRED',
                'Anybody you give this password to can connect to this computer when nobody is at it. Confirm to continue.',
            );
        }

        UnattendedPasswords::assertAcceptable($device, $password);

        $this->db->transException(true)->transStart();

        $this->db->table('remote_devices')
            ->where('id', $device['id'])
            ->where('unattended_access_enabled', true)
            ->update([
                'unattended_password_hash'   => UnattendedPasswords::hash($device, $password),
                'unattended_password_set_at' => Clock::now(),
                'updated_at'                 => Clock::now(),
            ] + UnattendedPasswords::CLEARED);

        if ($this->db->affectedRows() === 0) {
            $this->db->transRollback();

            throw ApiException::conflict(
                'UNATTENDED_NOT_ENABLED',
                'Unattended access was switched off a moment ago, so no password was set.',
            );
        }

        $this->recordUnattendedPassword(
            EventType::UNATTENDED_PASSWORD_SET,
            $identity,
            $device,
            ($device['unattended_password_set_at'] ?? null) === null ? 'Set' : 'Changed',
        );
        $this->db->transComplete();

        return $this->findByUuidOrFail($uuid);
    }

    /**
     * Take the unattended password away. Like switching unattended access off, it asks for nothing but
     * standing: closing a way in must never be harder than opening it.
     *
     * @return array<string, mixed>
     */
    public function removeUnattendedPassword(RemoteIdentity $identity, string $uuid): array
    {
        $device = $this->findForUser($identity, $uuid);
        $this->assertOwnerOrManager($identity, $device);

        if (($device['unattended_password_set_at'] ?? null) === null) {
            return $device;
        }

        $this->db->transException(true)->transStart();
        $this->db->table('remote_devices')->where('id', $device['id'])
            ->update(UnattendedPasswords::CLEARED + ['updated_at' => Clock::now()]);
        $this->recordUnattendedPassword(EventType::UNATTENDED_PASSWORD_REMOVED, $identity, $device, 'Removed');
        $this->db->transComplete();

        return $this->findByUuidOrFail($uuid);
    }

    /** @param array<string, mixed> $device */
    private function recordUnattendedPassword(string $event, RemoteIdentity $identity, array $device, string $did): void
    {
        $this->audit->recordMaterial(
            $event,
            $identity->id,
            'USER',
            $device['company_id'] !== null ? (int) $device['company_id'] : null,
            null,
            null,
            null,
            ['deviceUuid' => (string) $device['uuid'], 'deviceName' => $device['device_name']],
            ['type' => 'device', 'id' => (string) $device['uuid'], 'label' => (string) $device['device_name']],
            $did . ' the unattended password of ' . $device['device_name'],
        );
    }

    // --------------------------------------------------------------- presence

    /**
     * The device says it is still there.
     *
     * Presence is advisory and is never a permission: a device reporting itself
     * online grants nothing, and a stale ONLINE simply means the connection
     * attempt fails a moment later. What it buys is an honest list — an
     * administrator looking at a device that has not been seen for three days
     * should be told that rather than shown a connect button that will hang.
     *
     * @return array<string, mixed>
     */
    public function recordPresence(DevicePrincipal $principal, string $state, ?string $ip, ?string $agentVersion): array
    {
        $device = $this->findByUuidOrFail($principal->deviceUuid);

        $update = [
            'presence_state' => $state === 'ONLINE' ? 'ONLINE' : 'OFFLINE',
            'last_seen_at'   => Clock::now(),
            'updated_at'     => Clock::now(),
        ];

        if ($ip !== null && filter_var($ip, FILTER_VALIDATE_IP) !== false) {
            $update['last_ip'] = $ip;
        }

        $version = $this->clean($agentVersion, 32);
        if ($version !== null) {
            $update['agent_version'] = $version;
        }

        $this->db->table('remote_devices')->where('id', $device['id'])->update($update);

        return $this->findByUuidOrFail($principal->deviceUuid);
    }

    /**
     * Whether a device counts as reachable right now.
     *
     * A device that stopped reporting is offline whatever its stored state
     * says — a crashed agent has no opportunity to write OFFLINE on its way
     * out, so the timestamp is what decides.
     *
     * @param array<string, mixed> $device
     */
    public function isOnline(array $device): bool
    {
        if ((string) ($device['presence_state'] ?? 'OFFLINE') !== 'ONLINE') {
            return false;
        }

        $lastSeen = $device['last_seen_at'] ?? null;
        if ($lastSeen === null) {
            return false;
        }

        return (strtotime((string) $lastSeen) + $this->config->devicePresenceStaleSeconds) > time();
    }

    // -------------------------------------------------------------- lookups

    /** @return array<string, mixed>|null */
    public function findByUuid(string $uuid): ?array
    {
        if (! Ids::isUuid($uuid)) {
            return null;
        }

        $row = $this->db->table('remote_devices')->where('uuid', $uuid)->get()->getRowArray();

        return $row === null ? null : $this->castRow($row);
    }

    /**
     * The device a key fingerprint belongs to, platform-wide — the same
     * lookup {@see enrol()} uses to recognise a key that is already enrolled.
     *
     * @return array<string, mixed>|null
     */
    public function findByFingerprint(string $fingerprint): ?array
    {
        $row = $this->db->table('remote_devices')
            ->where('public_key_fingerprint', $fingerprint)
            ->get()
            ->getRowArray();

        return $row === null ? null : $this->castRow($row);
    }

    /**
     * The computer a Remote ID belongs to, whatever its status — callers decide what a revoked one means.
     *
     * @return array<string, mixed>|null
     */
    public function findByRemoteId(string $remoteId): ?array
    {
        if (! \App\Domain\Access\RemoteIds::isValid($remoteId)) {
            return null;
        }

        $row = $this->db->table('remote_devices')->where('remote_id', $remoteId)->get()->getRowArray();

        return $row === null ? null : $this->castRow($row);
    }

    /** @return array<string, mixed>|null */
    public function findById(int $id): ?array
    {
        $row = $this->db->table('remote_devices')->where('id', $id)->get()->getRowArray();

        return $row === null ? null : $this->castRow($row);
    }

    /** @return array<string, mixed> */
    public function findByUuidOrFail(string $uuid): array
    {
        $device = $this->findByUuid($uuid);
        if ($device === null) {
            throw ApiException::notFound('That device could not be found.');
        }

        return $device;
    }

    /**
     * Postgres hands booleans back as `'t'`/`'f'`, and `(bool) 'f'` is true.
     * Normalising once here is what stops a revoked device reading as enabled.
     *
     * @param  array<string, mixed> $row
     * @return array<string, mixed>
     */
    public function castRow(array $row): array
    {
        $row['unattended_access_enabled'] = Presenter::bool($row['unattended_access_enabled'] ?? false);

        // Only UnattendedPasswords reads it, from the table: a device row travels too far to carry it.
        unset($row['unattended_password_hash']);

        // Remote 2.0 access switches (2026-12-08 migration). Defaults match the column defaults for a row
        // read before the migration ran.
        $row['incoming_requests_enabled']        = Presenter::bool($row['incoming_requests_enabled'] ?? true);
        $row['temporary_password_enabled']       = Presenter::bool($row['temporary_password_enabled'] ?? true);
        $row['temporary_password_auto_accept']   = Presenter::bool($row['temporary_password_auto_accept'] ?? false);
        $row['temporary_password_allow_control'] = Presenter::bool($row['temporary_password_allow_control'] ?? true);

        $capabilities = $row['capabilities'] ?? '{}';
        if (is_string($capabilities)) {
            $capabilities = json_decode($capabilities, true) ?: [];
        }
        $row['capabilities'] = DeviceCapabilities::normaliseDeclaration($capabilities);

        return $row;
    }

    /**
     * The capability set a session with this device would actually get.
     *
     * The device's declaration ∧ the organisation's policy. Both halves are
     * needed and neither is sufficient: the agent cannot claim a capability the
     * organisation forbids, and the organisation cannot conjure one the agent
     * does not have.
     *
     * @param  array<string, mixed> $device
     * @return array<string, bool>
     */
    public function effectiveCapabilities(array $device, EffectivePolicy $policy): array
    {
        return DeviceCapabilities::intersect(
            $device['capabilities'] ?? [],
            $policy->desktopCapabilityCeiling(),
        );
    }

    // ------------------------------------------------------------- internals

    /**
     * The policy that governs a device row.
     *
     * A personal device has no company, and `(int) null` is 0 — a company
     * nobody has, resolved as though it were real. So the scope is chosen from
     * the row rather than assumed.
     *
     * @param array<string, mixed> $device
     */
    private function policyForDevice(RemoteIdentity $identity, array $device): EffectivePolicy
    {
        return $this->policies->resolveForDevice($identity, $device);
    }

    /** @param array<string, mixed> $device */
    private function assertManageable(RemoteIdentity $identity, array $device): void
    {
        $policy = $this->policyForDevice($identity, $device);

        if ($policy->can(PermissionCatalog::DEVICE_MANAGE)) {
            return;
        }

        // Somebody must always be able to revoke their own machine, even
        // without the organisation-wide permission — otherwise a lost laptop
        // waits for an administrator.
        if ($device['user_id'] !== null && (int) $device['user_id'] === $identity->id) {
            return;
        }

        throw ApiException::forbidden(
            'DEVICE_MANAGE_DENIED',
            'You do not have permission to manage this organisation’s devices.',
            ['permission' => PermissionCatalog::DEVICE_MANAGE],
        );
    }

    /** @param array<string, mixed> $device */
    private function assertOwnerOrManager(RemoteIdentity $identity, array $device): void
    {
        $this->assertManageable($identity, $device);
    }

    private function cleanName(string $value): string
    {
        $name = $this->clean($value, 160);

        if ($name === null) {
            throw ApiException::badRequest('DEVICE_NAME_REQUIRED', 'Give this device a name.');
        }

        return $name;
    }

    /**
     * Strip control characters before storing anything a machine reported.
     *
     * A hostname is attacker-controlled input wherever it came from, and it is
     * rendered in a device list an administrator reads.
     */
    private function clean(mixed $value, int $maxLength): ?string
    {
        if (! is_string($value)) {
            return null;
        }

        $clean = trim(preg_replace('/[\x00-\x1F\x7F]+/u', ' ', $value) ?? '');

        return $clean === '' ? null : mb_substr($clean, 0, $maxLength);
    }

    private function deviceType(mixed $value): string
    {
        $type = is_string($value) ? strtoupper($value) : '';

        return in_array($type, ['DESKTOP', 'LAPTOP', 'SERVER', 'MOBILE'], true) ? $type : 'DESKTOP';
    }
}
