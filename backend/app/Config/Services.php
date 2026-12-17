<?php

declare(strict_types=1);

namespace Config;

use App\Domain\Audit\AuditService;
use App\Domain\Auth\AccountCard;
use App\Domain\Auth\IdentityResolver;
use App\Domain\Auth\PortalClient;
use App\Domain\Auth\SourceContextVerifier;
use App\Domain\Device\CompanionService;
use App\Domain\Device\DeviceAuthenticationService;
use App\Domain\Device\DeviceHistory;
use App\Domain\Device\DevicePresenceService;
use App\Domain\Device\DeviceService;
use App\Domain\Device\DeviceSessionService;
use App\Domain\Device\DesktopSignInService;
use App\Domain\Directory\ManageClient;
use App\Domain\Directory\ManageRegistryRelay;
use App\Domain\Directory\MembershipVerifier;
use App\Domain\Directory\PlatformDirectory;
use App\Domain\Policy\EffectivePolicyResolver;
use App\Domain\Session\ChatService;
use App\Domain\Session\CompanionLinks;
use App\Domain\Session\ControlService;
use App\Domain\Session\FileTransferService;
use App\Domain\Session\InvitationService;
use App\Domain\Session\JoinService;
use App\Domain\Session\ParticipantService;
use App\Domain\Session\SessionService;
use App\Domain\Signalling\IceConfigService;
use App\Domain\Signalling\SignallingTokenService;
use App\Domain\Support\RequestContext;
use App\Domain\Support\SupportRequestService;
use App\Domain\TwoStep\SecretCipher;
use App\Domain\TwoStep\TwoStepService;
use CodeIgniter\Config\BaseService;

/**
 * The wiring.
 *
 * Every domain service is constructed here, once, so a controller never reaches
 * for `new` and a test can swap any of them by calling `Services::injectMock()`.
 * Keeping the graph in one file is also what makes the layering visible: a
 * controller depends on services, services depend on the connection and on each
 * other, and nothing depends on a controller.
 */
class Services extends BaseService
{
    public static function remoteConfig(bool $getShared = true): Remote
    {
        if ($getShared) {
            return static::getSharedInstance('remoteConfig');
        }

        return config(Remote::class);
    }

    public static function portalClient(bool $getShared = true): PortalClient
    {
        if ($getShared) {
            return static::getSharedInstance('portalClient');
        }

        return new PortalClient(static::remoteConfig());
    }

    public static function identityResolver(bool $getShared = true): IdentityResolver
    {
        if ($getShared) {
            return static::getSharedInstance('identityResolver');
        }

        return new IdentityResolver(static::portalClient(), db_connect(), cache(), static::accountCard());
    }

    public static function accountCard(bool $getShared = true): AccountCard
    {
        if ($getShared) {
            return static::getSharedInstance('accountCard');
        }

        return new AccountCard(static::portalClient(), db_connect());
    }

    public static function sourceContextVerifier(bool $getShared = true): SourceContextVerifier
    {
        if ($getShared) {
            return static::getSharedInstance('sourceContextVerifier');
        }

        return new SourceContextVerifier(static::remoteConfig(), db_connect());
    }

    public static function auditService(bool $getShared = true): AuditService
    {
        if ($getShared) {
            return static::getSharedInstance('auditService');
        }

        // The request is optional so the service still works from a CLI task,
        // where there is no IP and no user agent to record.
        $request = is_cli() ? null : service('request');

        return new AuditService(db_connect(), $request instanceof \CodeIgniter\HTTP\IncomingRequest ? $request : null);
    }

    public static function policyResolver(bool $getShared = true): EffectivePolicyResolver
    {
        if ($getShared) {
            return static::getSharedInstance('policyResolver');
        }

        return new EffectivePolicyResolver(db_connect(), static::remoteConfig(), static::membershipVerifier());
    }

    public static function participantService(bool $getShared = true): ParticipantService
    {
        if ($getShared) {
            return static::getSharedInstance('participantService');
        }

        return new ParticipantService(db_connect(), static::auditService());
    }

    public static function sessionService(bool $getShared = true): SessionService
    {
        if ($getShared) {
            return static::getSharedInstance('sessionService');
        }

        return new SessionService(
            db_connect(),
            static::policyResolver(),
            static::auditService(),
            static::remoteConfig(),
            static::participantService(),
        );
    }

    public static function invitationService(bool $getShared = true): InvitationService
    {
        if ($getShared) {
            return static::getSharedInstance('invitationService');
        }

        return new InvitationService(db_connect(), static::auditService(), static::remoteConfig());
    }

    public static function joinService(bool $getShared = true): JoinService
    {
        if ($getShared) {
            return static::getSharedInstance('joinService');
        }

        return new JoinService(
            db_connect(),
            static::sessionService(),
            static::participantService(),
            static::invitationService(),
            static::policyResolver(),
            static::auditService(),
            static::remoteConfig(),
        );
    }

    public static function customerCareService(bool $getShared = true): \App\Domain\Session\CustomerCareService
    {
        if ($getShared) {
            return static::getSharedInstance('customerCareService');
        }

        return new \App\Domain\Session\CustomerCareService(
            db_connect(),
            static::sessionService(),
            static::participantService(),
            static::auditService(),
            static::remoteConfig(),
        );
    }

    public static function supportRequestService(bool $getShared = true): SupportRequestService
    {
        if ($getShared) {
            return static::getSharedInstance('supportRequestService');
        }

        return new SupportRequestService(
            db_connect(),
            static::sessionService(),
            static::participantService(),
            static::policyResolver(),
            static::auditService(),
            static::remoteConfig(),
        );
    }

    public static function chatService(bool $getShared = true): ChatService
    {
        if ($getShared) {
            return static::getSharedInstance('chatService');
        }

        return new ChatService(db_connect(), static::auditService());
    }

    public static function fileTransferService(bool $getShared = true): FileTransferService
    {
        if ($getShared) {
            return static::getSharedInstance('fileTransferService');
        }

        return new FileTransferService(
            db_connect(),
            static::auditService(),
            static::participantService(),
            static::remoteConfig(),
        );
    }

    public static function controlService(bool $getShared = true): ControlService
    {
        if ($getShared) {
            return static::getSharedInstance('controlService');
        }

        return new ControlService(
            db_connect(),
            static::participantService(),
            static::auditService(),
            static::companionLinks(),
        );
    }

    /** Control-companion links, read and presented one way (docs/desktop/CONTROL_COMPANION.md). */
    public static function companionLinks(bool $getShared = true): CompanionLinks
    {
        if ($getShared) {
            return static::getSharedInstance('companionLinks');
        }

        return new CompanionLinks(db_connect(), static::auditService());
    }

    /** Linking a person's own desktop app to the screen they share from a browser. */
    public static function companionService(bool $getShared = true): CompanionService
    {
        if ($getShared) {
            return static::getSharedInstance('companionService');
        }

        return new CompanionService(
            db_connect(),
            static::deviceService(),
            static::sessionService(),
            static::participantService(),
            static::controlService(),
            static::companionLinks(),
            static::policyResolver(),
            static::auditService(),
        );
    }

    // -------------------------------------------------- two-step verification

    /**
     * Remote's own second step (TOTP and recovery codes). It reads the request
     * context for the verification token the browser presented, so it is
     * shared per request, like the context itself.
     */
    public static function twoStep(bool $getShared = true): TwoStepService
    {
        if ($getShared) {
            return static::getSharedInstance('twoStep');
        }

        return new TwoStepService(
            db_connect(),
            static::auditService(),
            static::remoteConfig(),
            static::requestContext(),
            new SecretCipher(static::remoteConfig()),
        );
    }

    // ----------------------------------------------------------------- devices

    public static function deviceService(bool $getShared = true): DeviceService
    {
        if ($getShared) {
            return static::getSharedInstance('deviceService');
        }

        return new DeviceService(
            db_connect(),
            static::policyResolver(),
            static::auditService(),
            static::remoteConfig(),
            static::twoStep(),
        );
    }

    public static function deviceAuthenticationService(bool $getShared = true): DeviceAuthenticationService
    {
        if ($getShared) {
            return static::getSharedInstance('deviceAuthenticationService');
        }

        return new DeviceAuthenticationService(
            db_connect(),
            static::deviceService(),
            static::auditService(),
            static::remoteConfig(),
        );
    }

    public static function desktopSignInService(bool $getShared = true): DesktopSignInService
    {
        if ($getShared) {
            return static::getSharedInstance('desktopSignInService');
        }

        return new DesktopSignInService(
            db_connect(),
            static::deviceService(),
            static::policyResolver(),
            static::auditService(),
            static::remoteConfig(),
        );
    }

    public static function deviceSessionService(bool $getShared = true): DeviceSessionService
    {
        if ($getShared) {
            return static::getSharedInstance('deviceSessionService');
        }

        return new DeviceSessionService(
            db_connect(),
            static::deviceService(),
            static::sessionService(),
            static::participantService(),
            static::controlService(),
            static::policyResolver(),
            static::auditService(),
            static::remoteConfig(),
            static::twoStep(),
        );
    }

    /** Remote 2.0: temporary passwords a computer issues (docs/remote-2.0/CONTRACTS.md). */
    public static function temporaryPasswords(bool $getShared = true): \App\Domain\Access\TemporaryPasswords
    {
        if ($getShared) {
            return static::getSharedInstance('temporaryPasswords');
        }

        return new \App\Domain\Access\TemporaryPasswords(db_connect(), static::remoteConfig());
    }

    /** Unattended access for somebody else: asked for, accepted for 90 days, ended by either side. */
    public static function unattendedAccess(bool $getShared = true): \App\Domain\Access\UnattendedAccess
    {
        if ($getShared) {
            return static::getSharedInstance('unattendedAccess');
        }

        return new \App\Domain\Access\UnattendedAccess(
            db_connect(),
            static::deviceService(),
            static::deviceSessionService(),
            static::policyResolver(),
            static::auditService(),
            static::twoStep(),
        );
    }

    /** Remote 2.0: connecting by Remote ID, the computer's answer, stop-all. */
    public static function remoteAccess(bool $getShared = true): \App\Domain\Access\RemoteAccessService
    {
        if ($getShared) {
            return static::getSharedInstance('remoteAccess');
        }

        return new \App\Domain\Access\RemoteAccessService(
            db_connect(),
            static::deviceService(),
            static::deviceSessionService(),
            static::sessionService(),
            static::participantService(),
            static::policyResolver(),
            static::auditService(),
            static::temporaryPasswords(),
            static::unattendedAccess(),
            static::twoStep(),
        );
    }

    /** Remote 2.0: a person's saved Remote IDs. */
    public static function favourites(bool $getShared = true): \App\Domain\Access\FavouriteService
    {
        if ($getShared) {
            return static::getSharedInstance('favourites');
        }

        return new \App\Domain\Access\FavouriteService(db_connect(), static::deviceService());
    }

    /** AICOUNTLY Contacts, asked with the caller's own session. Remote keeps no contacts of its own. */
    public static function contactsClient(bool $getShared = true): \App\Domain\Contacts\ContactsClient
    {
        if ($getShared) {
            return static::getSharedInstance('contactsClient');
        }

        return new \App\Domain\Contacts\ContactsClient(static::remoteConfig());
    }

    /** Contacts in Remote: the list, the people from recent sessions, and connecting from a contact. */
    public static function remoteContacts(bool $getShared = true): \App\Domain\Contacts\RemoteContactService
    {
        if ($getShared) {
            return static::getSharedInstance('remoteContacts');
        }

        return new \App\Domain\Contacts\RemoteContactService(db_connect(), static::contactsClient(), static::deviceService());
    }

    /** A computer's sessions and the things done to it, for the desktop app and the owner's console. */
    public static function deviceHistory(bool $getShared = true): DeviceHistory
    {
        if ($getShared) {
            return static::getSharedInstance('deviceHistory');
        }

        return new DeviceHistory(db_connect(), static::sessionService());
    }

    public static function devicePresenceService(bool $getShared = true): DevicePresenceService
    {
        if ($getShared) {
            return static::getSharedInstance('devicePresenceService');
        }

        return new DevicePresenceService(
            db_connect(),
            static::deviceService(),
            static::sessionService(),
            static::policyResolver(),
            static::signallingTokenService(),
            static::iceConfigService(),
            static::auditService(),
            static::remoteConfig(),
        );
    }

    public static function signallingTokenService(bool $getShared = true): SignallingTokenService
    {
        if ($getShared) {
            return static::getSharedInstance('signallingTokenService');
        }

        return new SignallingTokenService(static::remoteConfig());
    }

    /** Connection check (Remote 2.3.0): credentials for each relay region, and the person's results. */
    public static function connectionChecks(bool $getShared = true): \App\Domain\Network\ConnectionCheckService
    {
        if ($getShared) {
            return static::getSharedInstance('connectionChecks');
        }

        return new \App\Domain\Network\ConnectionCheckService(
            db_connect(),
            static::auditService(),
            static::iceConfigService(),
        );
    }

    public static function iceConfigService(bool $getShared = true): IceConfigService
    {
        if ($getShared) {
            return static::getSharedInstance('iceConfigService');
        }

        return new IceConfigService(static::remoteConfig());
    }

    public static function platformDirectory(bool $getShared = true): PlatformDirectory
    {
        if ($getShared) {
            return static::getSharedInstance('platformDirectory');
        }

        return new PlatformDirectory(db_connect(), static::remoteConfig(), static::membershipVerifier());
    }

    /** Aicountly Manage, asked with the caller's own session who belongs to a company. */
    public static function manageClient(bool $getShared = true): ManageClient
    {
        if ($getShared) {
            return static::getSharedInstance('manageClient');
        }

        return new ManageClient(static::remoteConfig());
    }

    /** Manage's company registry, relayed for the browser with the caller's own session. */
    public static function manageRegistryRelay(bool $getShared = true): ManageRegistryRelay
    {
        if ($getShared) {
            return static::getSharedInstance('manageRegistryRelay');
        }

        return new ManageRegistryRelay(static::remoteConfig());
    }

    /** Keeps Remote's company membership confirmed against Manage (G28#4). */
    public static function membershipVerifier(bool $getShared = true): MembershipVerifier
    {
        if ($getShared) {
            return static::getSharedInstance('membershipVerifier');
        }

        return new MembershipVerifier(db_connect(), static::remoteConfig(), static::manageClient(), static::requestContext());
    }

    /**
     * Who the current request is from. Populated by the auth filter and read by
     * controllers — never set from anywhere else.
     */
    public static function requestContext(bool $getShared = true): RequestContext
    {
        if ($getShared) {
            return static::getSharedInstance('requestContext');
        }

        return new RequestContext();
    }
}
