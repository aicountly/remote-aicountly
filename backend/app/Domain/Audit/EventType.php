<?php

declare(strict_types=1);

namespace App\Domain\Audit;

/**
 * Every event Remote records (§27).
 *
 * Two rules govern what may be written alongside one of these:
 *   * never screen content, a password, a token or a TURN secret (§60);
 *   * never the body of a chat message — chat has its own storage with its own
 *     retention, and copying it into the audit trail would quietly turn the
 *     security log into a transcript.
 */
final class EventType
{
    public const SESSION_CREATED = 'SESSION_CREATED';

    public const INVITATION_CREATED = 'INVITATION_CREATED';
    public const INVITATION_REVOKED = 'INVITATION_REVOKED';
    public const INVITATION_REDEEMED = 'INVITATION_REDEEMED';

    public const PARTICIPANT_JOIN_REQUESTED = 'PARTICIPANT_JOIN_REQUESTED';
    public const PARTICIPANT_APPROVED       = 'PARTICIPANT_APPROVED';
    public const PARTICIPANT_DENIED         = 'PARTICIPANT_DENIED';
    public const PARTICIPANT_JOINED         = 'PARTICIPANT_JOINED';
    public const PARTICIPANT_LEFT           = 'PARTICIPANT_LEFT';

    public const SCREEN_SHARE_REQUESTED           = 'SCREEN_SHARE_REQUESTED';
    public const SCREEN_SHARE_PERMISSION_GRANTED  = 'SCREEN_SHARE_PERMISSION_GRANTED';
    public const SCREEN_SHARE_PERMISSION_DENIED   = 'SCREEN_SHARE_PERMISSION_DENIED';
    public const SCREEN_SHARE_STARTED             = 'SCREEN_SHARE_STARTED';
    public const SCREEN_SHARE_STOPPED             = 'SCREEN_SHARE_STOPPED';

    public const SURFACE_BROWSER_SELECTED = 'SURFACE_BROWSER_SELECTED';
    public const SURFACE_WINDOW_SELECTED  = 'SURFACE_WINDOW_SELECTED';
    public const SURFACE_MONITOR_SELECTED = 'SURFACE_MONITOR_SELECTED';

    public const POLICY_REJECTED = 'POLICY_REJECTED';

    public const MICROPHONE_STARTED = 'MICROPHONE_STARTED';
    public const MICROPHONE_STOPPED = 'MICROPHONE_STOPPED';

    public const CHAT_STARTED = 'CHAT_STARTED';

    // §27 names STARTED, COMPLETED and FAILED. OFFERED and DECLINED are added
    // because a declined transfer is not a failure, and an administrator asking
    // "what was offered from this machine?" needs the offer itself recorded —
    // a transfer nobody accepted would otherwise leave no trace at all.
    public const FILE_TRANSFER_OFFERED   = 'FILE_TRANSFER_OFFERED';
    public const FILE_TRANSFER_DECLINED  = 'FILE_TRANSFER_DECLINED';
    public const FILE_TRANSFER_STARTED   = 'FILE_TRANSFER_STARTED';
    public const FILE_TRANSFER_COMPLETED = 'FILE_TRANSFER_COMPLETED';
    public const FILE_TRANSFER_FAILED    = 'FILE_TRANSFER_FAILED';

    public const CONNECTION_INTERRUPTED = 'CONNECTION_INTERRUPTED';
    public const CONNECTION_RESTORED    = 'CONNECTION_RESTORED';

    public const SESSION_PAUSED  = 'SESSION_PAUSED';
    public const SESSION_RESUMED = 'SESSION_RESUMED';
    public const SESSION_ENDED   = 'SESSION_ENDED';
    public const SESSION_EXPIRED = 'SESSION_EXPIRED';

    public const RECORDING_STARTED = 'RECORDING_STARTED';
    public const RECORDING_STOPPED = 'RECORDING_STOPPED';

    public const COMPANY_CONTEXT_MISMATCH = 'COMPANY_CONTEXT_MISMATCH';

    public const SUPPORT_REQUESTED = 'SUPPORT_REQUESTED';
    public const SUPPORT_ACCEPTED  = 'SUPPORT_ACCEPTED';
    public const SUPPORT_DECLINED  = 'SUPPORT_DECLINED';
    public const SUPPORT_CANCELLED = 'SUPPORT_CANCELLED';

    public const POLICY_UPDATED     = 'POLICY_UPDATED';
    public const PERMISSION_UPDATED = 'PERMISSION_UPDATED';

    public const SIGNALLING_TOKEN_ISSUED = 'SIGNALLING_TOKEN_ISSUED';

    // --- Desktop agents (docs/DESKTOP_AGENT.md) ----------------------------
    //
    // The same two rules apply as everywhere else, and they bite harder here:
    // a clipboard event records *that* the clipboard was synchronised and its
    // byte count, never its contents; an input event is not recorded at all,
    // because a keystroke log is a password log.
    public const CONTROL_REQUESTED = 'CONTROL_REQUESTED';
    public const CONTROL_GRANTED   = 'CONTROL_GRANTED';
    public const CONTROL_DENIED    = 'CONTROL_DENIED';
    public const CONTROL_REVOKED   = 'CONTROL_REVOKED';

    public const CLIPBOARD_SYNCED = 'CLIPBOARD_SYNCED';

    // --- Control companions (docs/desktop/CONTROL_COMPANION.md) ------------
    //
    // A person's own desktop app joining a session they share from the browser, input-only. Every step of
    // the link is recorded: who asked for it, that the machine confirmed (or declined) it, which monitor it
    // maps input onto, and when and why it ended.
    public const CONTROL_COMPANION_REQUESTED = 'CONTROL_COMPANION_REQUESTED';
    public const CONTROL_COMPANION_JOINED    = 'CONTROL_COMPANION_JOINED';
    public const CONTROL_COMPANION_DECLINED  = 'CONTROL_COMPANION_DECLINED';
    public const CONTROL_COMPANION_READY     = 'CONTROL_COMPANION_READY';
    public const CONTROL_COMPANION_ENDED     = 'CONTROL_COMPANION_ENDED';

    public const DEVICE_ENROLLED = 'DEVICE_ENROLLED';
    public const DEVICE_REVOKED  = 'DEVICE_REVOKED';
    public const DEVICE_UPDATED  = 'DEVICE_UPDATED';

    /** A signature, a nonce or a revoked device that did not check out (§60). */
    public const DEVICE_AUTH_FAILED     = 'DEVICE_AUTH_FAILED';
    public const DEVICE_AUTHENTICATED   = 'DEVICE_AUTHENTICATED';

    public const UNATTENDED_ACCESS_ENABLED  = 'UNATTENDED_ACCESS_ENABLED';
    public const UNATTENDED_ACCESS_DISABLED = 'UNATTENDED_ACCESS_DISABLED';
    public const UNATTENDED_SESSION_STARTED = 'UNATTENDED_SESSION_STARTED';
    /** Somebody else's unattended access: asked for, given for 90 days, said no to, ended by either side, refused. */
    public const UNATTENDED_ACCESS_REQUESTED = 'UNATTENDED_ACCESS_REQUESTED';
    public const UNATTENDED_ACCESS_GRANTED   = 'UNATTENDED_ACCESS_GRANTED';
    public const UNATTENDED_ACCESS_DECLINED  = 'UNATTENDED_ACCESS_DECLINED';
    public const UNATTENDED_ACCESS_ENDED     = 'UNATTENDED_ACCESS_ENDED';
    public const UNATTENDED_ACCESS_REFUSED   = 'UNATTENDED_ACCESS_REFUSED';
    /** Written for a few hours on 12 December 2026, when it was a password; kept so those rows can be read. */
    public const UNATTENDED_PASSWORD_SET      = 'UNATTENDED_PASSWORD_SET';
    public const UNATTENDED_PASSWORD_REMOVED  = 'UNATTENDED_PASSWORD_REMOVED';
    public const UNATTENDED_PASSWORD_REJECTED = 'UNATTENDED_PASSWORD_REJECTED';

    /**
     * Somebody at a computer started a session from the desktop app for a
     * helper to join by its code ("give your code"). The attended counterpart
     * of UNATTENDED_SESSION_STARTED: SESSION_CREATED says a session exists and
     * whose it is, this says it was the machine that asked, and which machine.
     */
    public const DEVICE_SESSION_STARTED = 'DEVICE_SESSION_STARTED';

    public const DEVICE_REBOOT_REQUESTED = 'DEVICE_REBOOT_REQUESTED';

    /**
     * Remote 2.0 access by Remote ID (docs/remote-2.0/CONTRACTS.md). A request is made, then the computer
     * accepts it, declines it or lets it expire, or the sender withdraws it. A temporary password that does
     * not match is recorded against the computer — never the password.
     */
    public const REMOTE_ACCESS_REQUESTED  = 'REMOTE_ACCESS_REQUESTED';
    public const REMOTE_ACCESS_ACCEPTED   = 'REMOTE_ACCESS_ACCEPTED';
    public const REMOTE_ACCESS_DECLINED   = 'REMOTE_ACCESS_DECLINED';
    public const REMOTE_ACCESS_EXPIRED    = 'REMOTE_ACCESS_EXPIRED';
    public const REMOTE_ACCESS_CANCELLED  = 'REMOTE_ACCESS_CANCELLED';
    public const TEMPORARY_PASSWORD_ROTATED  = 'TEMPORARY_PASSWORD_ROTATED';
    public const TEMPORARY_PASSWORD_REJECTED = 'TEMPORARY_PASSWORD_REJECTED';
    public const DEVICE_ACCESS_SETTINGS_CHANGED = 'DEVICE_ACCESS_SETTINGS_CHANGED';
    /** "Stop all incoming access" at the computer: requests off, password revoked, unattended off, sessions ended. */
    public const INCOMING_ACCESS_STOPPED  = 'INCOMING_ACCESS_STOPPED';
    /** A session closed because its computer was unlinked. */
    public const SESSION_ENDED_DEVICE_REVOKED = 'SESSION_ENDED_DEVICE_REVOKED';

    /** A person, in their browser, confirming or declining a desktop agent's sign-in code. */
    public const DESKTOP_SIGNIN_CONFIRMED = 'DESKTOP_SIGNIN_CONFIRMED';
    public const DESKTOP_SIGNIN_DENIED    = 'DESKTOP_SIGNIN_DENIED';

    // --- Two-step verification (docs/SECURITY.md) --------------------------
    //
    // Remote's own second step, on top of the portal sign-in it cannot see into.
    // Each records *that* something happened and how (an authenticator code or
    // a recovery code), never a code, the secret or a verification token.
    public const TWO_STEP_ENROLMENT_STARTED          = 'TWO_STEP_ENROLMENT_STARTED';
    public const TWO_STEP_ENABLED                    = 'TWO_STEP_ENABLED';
    public const TWO_STEP_VERIFIED                   = 'TWO_STEP_VERIFIED';
    public const TWO_STEP_VERIFY_FAILED              = 'TWO_STEP_VERIFY_FAILED';
    public const TWO_STEP_LOCKED                     = 'TWO_STEP_LOCKED';
    public const TWO_STEP_RECOVERY_CODE_USED         = 'TWO_STEP_RECOVERY_CODE_USED';
    public const TWO_STEP_RECOVERY_CODES_REGENERATED = 'TWO_STEP_RECOVERY_CODES_REGENERATED';
    public const TWO_STEP_DISABLED                   = 'TWO_STEP_DISABLED';
    /** AICOUNTLY support removing it for somebody who lost both their phone and their recovery codes. */
    public const TWO_STEP_RESET                      = 'TWO_STEP_RESET';

    // --- AICOUNTLY customer care, from flow.aicountly.org (15 Dec 2026) ----------
    /** An agent asked, from Flow, to join a customer's Support code. */
    public const CUSTOMER_CARE_JOIN_REQUESTED = 'CUSTOMER_CARE_JOIN_REQUESTED';
    /** Flow opened an agent's own code to customers ("Help someone": the agent shows their screen). */
    public const CUSTOMER_CARE_SCREEN_OPENED  = 'CUSTOMER_CARE_SCREEN_OPENED';
    /** Somebody tried to join a Support code from Remote itself, which only customer care may do. */
    public const SUPPORT_CODE_REFUSED         = 'SUPPORT_CODE_REFUSED';

    // --- Connection check (Remote 2.3.0) -------------------------------------
    /** A person's app measured its connection to each relay region (grade and figures, never an address). */
    public const CONNECTION_CHECK_RECORDED    = 'CONNECTION_CHECK_RECORDED';

    /** Someone downloading the audit trail itself, and the feedback left on a session. */
    public const AUDIT_EXPORTED             = 'AUDIT_EXPORTED';
    public const SESSION_FEEDBACK_RECORDED  = 'SESSION_FEEDBACK_RECORDED';

    /**
     * How much a reader of the trail should care about an event: `security`
     * for access, policy and credential-adjacent changes, `material` for the
     * records people act on, `info` for the rest of a session's life.
     */
    public static function severity(string $event): string
    {
        return match ($event) {
            self::POLICY_UPDATED, self::PERMISSION_UPDATED,
            self::DEVICE_ENROLLED, self::DEVICE_REVOKED, self::DEVICE_AUTH_FAILED,
            self::UNATTENDED_ACCESS_ENABLED, self::UNATTENDED_ACCESS_DISABLED,
            self::UNATTENDED_ACCESS_REQUESTED, self::UNATTENDED_ACCESS_GRANTED, self::UNATTENDED_ACCESS_DECLINED,
            self::UNATTENDED_ACCESS_ENDED, self::UNATTENDED_ACCESS_REFUSED,
            self::UNATTENDED_PASSWORD_SET, self::UNATTENDED_PASSWORD_REMOVED, self::UNATTENDED_PASSWORD_REJECTED,
            self::COMPANY_CONTEXT_MISMATCH, self::POLICY_REJECTED, self::CONTROL_GRANTED,
            self::CONTROL_COMPANION_REQUESTED, self::CONTROL_COMPANION_JOINED,
            self::DESKTOP_SIGNIN_CONFIRMED, self::DESKTOP_SIGNIN_DENIED,
            self::TWO_STEP_ENABLED, self::TWO_STEP_DISABLED, self::TWO_STEP_VERIFIED,
            self::TWO_STEP_VERIFY_FAILED, self::TWO_STEP_LOCKED, self::TWO_STEP_RECOVERY_CODE_USED,
            self::TWO_STEP_RECOVERY_CODES_REGENERATED, self::TWO_STEP_RESET,
            self::CUSTOMER_CARE_JOIN_REQUESTED, self::CUSTOMER_CARE_SCREEN_OPENED, self::SUPPORT_CODE_REFUSED,
            self::AUDIT_EXPORTED => 'security',

            self::SESSION_CREATED, self::SESSION_ENDED, self::INVITATION_CREATED, self::INVITATION_REVOKED,
            self::PARTICIPANT_APPROVED, self::PARTICIPANT_DENIED, self::DEVICE_UPDATED,
            self::DEVICE_REBOOT_REQUESTED, self::UNATTENDED_SESSION_STARTED, self::DEVICE_SESSION_STARTED,
            self::FILE_TRANSFER_STARTED, self::FILE_TRANSFER_COMPLETED,
            self::RECORDING_STARTED, self::RECORDING_STOPPED,
            self::CONTROL_COMPANION_DECLINED, self::CONTROL_COMPANION_READY,
            self::CONTROL_COMPANION_ENDED => 'material',

            default => 'info',
        };
    }

    /** The event as a sentence fragment, for the one-line summary of a row. */
    public static function describe(string $event): string
    {
        return ucfirst(strtolower(str_replace('_', ' ', $event)));
    }

    /**
     * Which sharing surface the browser reported, as an event name (§27).
     */
    public static function forSurface(string $displaySurface): string
    {
        return match ($displaySurface) {
            'browser' => self::SURFACE_BROWSER_SELECTED,
            'window'  => self::SURFACE_WINDOW_SELECTED,
            'monitor' => self::SURFACE_MONITOR_SELECTED,
            default   => self::SCREEN_SHARE_STARTED,
        };
    }
}
