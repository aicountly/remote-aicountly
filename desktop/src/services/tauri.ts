/**
 * The bridge to the Rust side.
 *
 * Every `invoke` in the application goes through this file, so the command
 * names exist in one place and a rename is one edit rather than a search.
 *
 * There is deliberately no generic `call(name, args)` here: a generic bridge
 * is a generic bridge, and the whole point of the command list in
 * `src-tauri/src/commands` is that it is a short, named, reviewable set.
 */

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import type {
  About,
  AccessState,
  AccessUpdate,
  AgentConfig,
  AgentState,
  CodecChoice,
  CodecView,
  DesktopSignInOutcome,
  DesktopSignInStart,
  DeviceHistory,
  SessionRecord,
  EnrolmentConfirmation,
  EnrolmentMaterial,
  HelpSession,
  HostedParticipant,
  HostedParticipants,
  OwnComputers,
  OwnerAccount,
  Favourites,
  PermissionSummary,
  RevealedPassword,
  UpdateInfo,
  UpdateProgress,
  UpdateStarted,
} from '../types/agent'

/**
 * What went wrong, as the sentence to show.
 *
 * A Rust command that fails rejects with **the sentence itself** — a plain
 * string, which is what `Result<_, String>` becomes on this side — and not
 * with an `Error`. Asking only for `Error.message` threw every one of those
 * sentences away: "This computer is offline", "That address is not one
 * AICountly Remote opens" and the rest all reached the person as "Something
 * went wrong." `fallback` is for a failure that carries no words at all.
 */
export function describeError(caught: unknown, fallback: string): string {
  if (typeof caught === 'string' && caught.trim() !== '') return caught
  if (caught instanceof Error && caught.message.trim() !== '') return caught.message

  return fallback
}

export function getState(): Promise<AgentState> {
  return invoke<AgentState>('get_state')
}

export function getPermissions(): Promise<PermissionSummary> {
  return invoke<PermissionSummary>('get_permissions')
}

export function getConfiguration(): Promise<AgentConfig> {
  return invoke<AgentConfig>('get_configuration')
}

export function saveConfiguration(config: AgentConfig): Promise<AgentConfig> {
  return invoke<AgentConfig>('save_configuration', { config })
}

/**
 * Generate this machine's device keypair.
 *
 * What comes back is the **public** half plus the machine's description. The
 * private half went straight into the operating system's key store inside the
 * Rust process and there is no command that returns it.
 */
export function createDeviceKey(): Promise<EnrolmentMaterial> {
  return invoke<EnrolmentMaterial>('enrol_device')
}

/**
 * Tell the Rust side the server accepted this machine's enrolment.
 *
 * Without this call the window keeps showing "Not registered" and the
 * connection loop never attempts to authenticate — even though the server
 * call just before this one succeeded and the key is already in secure
 * storage. See `confirm_enrolment` on the Rust side.
 */
export function confirmEnrolment(confirmation: EnrolmentConfirmation): Promise<AgentState> {
  return invoke<AgentState>('confirm_enrolment', { confirmation })
}

/**
 * What this computer is called, before anybody signs in.
 *
 * The device key's fingerprint, created on first run and kept, so the ID a
 * person reads out does not change when they sign in. It reaches nothing on
 * its own: every connection needs a credential, and a credential needs a
 * person to sign in for it.
 */
export function deviceIdentity(): Promise<string> {
  return invoke<string>('device_identity')
}

/**
 * Start a device-code sign-in, and get back the code to show.
 *
 * Through the Rust side rather than `fetch`, because this window is a web
 * view: a JSON request to another origin sends a preflight first, and the API
 * answers a preflight from an unconfigured origin with no CORS headers at all.
 * The browser blocked it and the window reported a network problem on a
 * machine whose network was fine. `reqwest` has no origin to be refused.
 */
export function startDesktopSignIn(material: EnrolmentMaterial): Promise<DesktopSignInStart> {
  return invoke<DesktopSignInStart>('start_desktop_sign_in', { material })
}

/** Ask what became of it. */
export function pollDesktopSignIn(deviceCode: string): Promise<DesktopSignInOutcome> {
  return invoke<DesktopSignInOutcome>('poll_desktop_sign_in', { deviceCode })
}

export function unregisterDevice(): Promise<AgentState> {
  return invoke<AgentState>('unregister_device')
}

/**
 * Ask the app to read this computer's state from the server now, not at its next poll. Called when a portal
 * page closes and when Unattended access opens, so a switch made in the portal shows straight away.
 */
export function refreshFromServer(): Promise<void> {
  return invoke<void>('refresh_from_server')
}

export function recordUnattendedEnabled(enabledAt: string | null): Promise<AgentState> {
  return invoke<AgentState>('enable_unattended', { enabledAt })
}

/**
 * Switch unattended access off — on the server, with the machine's own device
 * credential, and only then here. Rejects if the server refused, because a
 * window that says unattended access is off while the machine is still
 * reachable is the one outcome this switch exists to prevent.
 */
export function disableUnattended(): Promise<AgentState> {
  return invoke<AgentState>('disable_unattended')
}

export function grantControl(
  participantUuid: string,
  clipboard: boolean,
  secureDesktop: boolean,
): Promise<AgentState> {
  return invoke<AgentState>('grant_control', { participantUuid, clipboard, secureDesktop })
}

export function denyControl(): Promise<AgentState> {
  return invoke<AgentState>('deny_control')
}

/**
 * **Stop control.**
 *
 * Local and immediate: the Rust side's gate stops admitting input on the next
 * message, before this promise resolves and whatever the network is doing. The
 * API is told afterwards, and if that call fails the machine is still not being
 * controlled.
 */
export function stopControl(): Promise<AgentState> {
  return invoke<AgentState>('stop_control')
}

/** Yes: let people in this session control this computer while its owner shares it. */
export function allowCompanion(companionUuid: string): Promise<AgentState> {
  return invoke<AgentState>('allow_companion', { companionUuid })
}

export function declineCompanion(companionUuid: string): Promise<AgentState> {
  return invoke<AgentState>('decline_companion', { companionUuid })
}

/** The person picked which monitor they are sharing from the browser. */
export function chooseCompanionMonitor(companionUuid: string, monitorId: number): Promise<AgentState> {
  return invoke<AgentState>('choose_companion_monitor', { companionUuid, monitorId })
}

/** Stop being this session's control companion. Control stops at once. */
export function leaveCompanion(): Promise<AgentState> {
  return invoke<AgentState>('leave_companion')
}

/** Put each monitor's name on the monitor itself for a few seconds. */
export function identifyMonitors(): Promise<void> {
  return invoke<void>('identify_monitors')
}

/** Ask the operating system to prompt for a permission (macOS Accessibility). */
export function requestPermission(permission: 'input_injection' | 'screen_capture'): Promise<PermissionSummary> {
  return invoke<PermissionSummary>('request_permission', { permission })
}

/** Quit and start the app again, so macOS applies a new Screen Recording grant. */
export function relaunchApp(): Promise<void> {
  return invoke<void>('relaunch_app')
}

/** The signed-in person's computers, this one first, and how many. */
export function listComputers(): Promise<OwnComputers> {
  return invoke<OwnComputers>('list_computers')
}

/** One session's security record from this computer's history: its IP addresses and timeline. */
export function sessionRecord(sessionUuid: string): Promise<SessionRecord> {
  return invoke<SessionRecord>('session_record', { sessionUuid })
}

/** Who this computer belongs to, for the account menu. */
export function ownerAccount(): Promise<OwnerAccount> {
  return invoke<OwnerAccount>('owner_account')
}

/** Open the person's profile in Manage, in their own browser. The address is fixed on the Rust side. */
export function openManageProfile(): Promise<void> {
  return invoke<void>('open_manage_profile')
}

/** Remote 2.0: the signed-in person's saved Remote IDs (read-only here; managed on the web). */
export function listFavourites(): Promise<Favourites> {
  return invoke<Favourites>('list_favourites')
}

/** This computer's sessions and changes, newest first. */
export function computerHistory(limit = 20): Promise<DeviceHistory> {
  return invoke<DeviceHistory>('computer_history', { limit })
}

/** Start a help session on this computer; the agent hosts it at once. */
export function startHelpSession(issueSummary: string | null = null): Promise<HelpSession> {
  return invoke<HelpSession>('start_help_session', { issueSummary })
}

/** Who is waiting to be let in to a help session, and who is in. */
export function helpParticipants(sessionUuid: string): Promise<HostedParticipants> {
  return invoke<HostedParticipants>('help_participants', { sessionUuid })
}

/** Let somebody in to a help session, or turn them away. */
export function answerHelpParticipant(
  sessionUuid: string,
  participantUuid: string,
  admit: boolean,
): Promise<HostedParticipant> {
  return invoke<HostedParticipant>('answer_help_participant', { sessionUuid, participantUuid, admit })
}

/** End a help session this computer hosts. */
export function endHelpSession(sessionUuid: string): Promise<AgentState> {
  return invoke<AgentState>('end_help_session', { sessionUuid })
}

export function endSession(): Promise<AgentState> {
  return invoke<AgentState>('end_session')
}

/** Open a URL in the person's own browser. Allowlisted on the Rust side. */
export function openUrl(url: string): Promise<void> {
  return invoke<void>('open_url', { url })
}

/**
 * Whether a newer version is published for this computer. Never rejects for
 * a check that failed — the Rust side answers null, and so does this if the
 * call itself fails: an update check must never stand between a person and
 * the application.
 */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  try {
    return await invoke<UpdateInfo | null>('check_for_update')
  } catch {
    return null
  }
}

/**
 * Download, verify and open this computer's installer, after which the
 * application closes. What to fetch is decided on the Rust side from the
 * published manifest; nothing is passed from here.
 */
export function installUpdate(): Promise<UpdateStarted> {
  return invoke<UpdateStarted>('install_update')
}

/** How far the download behind `installUpdate` has got, and when setup is about to start. */
export function onUpdateProgress(handler: (progress: UpdateProgress) => void): Promise<() => void> {
  return listen<UpdateProgress>('aicountly-remote://update-progress', (event) => handler(event.payload))
}

/** Where the portal is drawn, in the window's CSS pixels. */
export interface PortalBounds {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Show the web portal over `bounds`, at `path` when given (a path on this
 * deployment's Remote — never a URL; the Rust side refuses anything else).
 */
export function portalShow(path: string | null, bounds: PortalBounds): Promise<void> {
  return invoke<void>('portal_show', { path, bounds })
}


/**
 * Find out, off screen, whether the workspace has somebody signed in
 * (`portal.rs`, `check`). If it has not, `onPortalSignIn` fires and the window
 * shows its sign-in screen straight away, instead of saying "signed in" and
 * stopping for a sign-in when Connect or Contacts is opened. Also hands the
 * workspace a sign-in that is waiting for it.
 */
export function portalCheck(): Promise<void> {
  return invoke<void>('portal_check')
}
/** The space left for the portal moved or changed size. */
export function portalSetBounds(bounds: PortalBounds): Promise<void> {
  return invoke<void>('portal_set_bounds', { bounds })
}

/** Take the portal off the screen. It keeps its page and its sign-in. */
export function portalHide(): Promise<void> {
  return invoke<void>('portal_hide')
}

/**
 * `sign_out` forgets the portal's sign-in — cookies and storage — so the next
 * person to use this computer is not signed in as the last one.
 */
export function portalAction(action: 'back' | 'reload' | 'open_in_browser' | 'sign_out'): Promise<void> {
  return invoke<void>('portal_action', { action })
}

/**
 * Sign out of this app only: the workspace forgets its sign-in and the window
 * shows its welcome screen (`aicountly-remote://portal-sign-in`). The person
 * stays signed in to AICountly in their browser, and this computer stays
 * registered — unattended access and the background service are untouched.
 */
export function portalSignOut(): Promise<void> {
  return invoke<void>('portal_sign_out')
}

export function about(): Promise<About> {
  return invoke<About>('about')
}

/**
 * Show the folder the log is written in, in Explorer or Finder — for the
 * moment somebody is asked to send it. Nothing is read or sent: the person
 * attaches the file themselves.
 */
export function showLogFolder(): Promise<void> {
  return invoke<void>('show_log_folder')
}

/**
 * Cisco's OpenH264 codec on this computer: switched on or off, and whether it
 * is downloaded, downloading, ready or failed (`commands::codec`).
 */
export function codecStatus(): Promise<CodecView> {
  return invoke<CodecView>('codec_status')
}

/**
 * Switch the codec on or off. Saved, and acted on at once: off stops its use
 * and deletes it; on downloads it again from Cisco, in the background.
 */
export function setCodecEnabled(enabled: boolean): Promise<CodecChoice> {
  return invoke<CodecChoice>('set_codec_enabled', { enabled })
}

/** Download it again now — "Download now" and "Retry". Returns at once. */
export function installCodec(): Promise<CodecView> {
  return invoke<CodecView>('install_codec')
}

/** Stop using the codec and delete it, leaving the switch as it is. */
export function removeCodec(): Promise<CodecView> {
  return invoke<CodecView>('remove_codec')
}

/** Every change of the codec's status — a download's progress included. */
export function onCodecChange(handler: (codec: CodecView) => void): Promise<() => void> {
  return listen<CodecView>('aicountly-remote://codec', (event) => handler(event.payload))
}

/** The Rust side pushing a new state — a tray action, a session starting. */
export function onStateChange(handler: (state: AgentState) => void): Promise<() => void> {
  return listen<AgentState>('aicountly-remote://state', (event) => handler(event.payload))
}

/** Where the portal is: one of its own pages, or a sign-in page it went to. */
export interface PortalPage {
  onPortal: boolean
}

/**
 * The portal went to a sign-in page, which this window never shows
 * (`portal.rs`, `PORTAL_SIGN_IN_EVENT`): show the welcome screen instead.
 */
export function onPortalSignIn(handler: () => void): Promise<() => void> {
  return listen<null>('aicountly-remote://portal-sign-in', () => handler())
}

/** Every page the portal loads (`portal.rs`, `PORTAL_PAGE_EVENT`). */
export function onPortalPage(handler: (page: PortalPage) => void): Promise<() => void> {
  return listen<PortalPage>('aicountly-remote://portal-page', (event) => handler(event.payload))
}

/** The tray asking the window to show a particular screen. */
export function onNavigate(handler: (screen: string) => void): Promise<() => void> {
  return listen<string>('aicountly-remote://navigate', (event) => handler(event.payload))
}

/** Whether this window is running inside Tauri at all. */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

// ---------------------------------------------------------------------------
// Browser sign-in (src-tauri/src/browser_sign_in.rs). The attempt's secrets
// never cross this bridge: the window sees only where the attempt stands.

/** Sign in with an existing account, or create one. */
export type BrowserSignInIntent = 'sign_in' | 'register' | 'choose_account' | 'add_account'

/** Where a browser sign-in stands. */
export type BrowserSignInPhase =
  | 'idle'
  | 'waiting'
  | 'processing'
  | 'two_step'
  | 'verifying'
  | 'cancelled'
  | 'launch_failed'
  | 'denied'
  | 'expired'
  | 'unavailable'
  | 'failed'
  | 'done'

export interface BrowserSignInStatus {
  phase: BrowserSignInPhase
  intent: BrowserSignInIntent
  /** A sentence for the person, when the phase alone is not enough. */
  message: string | null
}

export function browserSignInStart(intent: BrowserSignInIntent): Promise<BrowserSignInStatus> {
  return invoke<BrowserSignInStatus>('browser_sign_in_start', { intent })
}

/**
 * The authenticator-app code (or a recovery code) for a sign-in that needs
 * AICountly Remote two-step verification. Sent once to Remote; never stored.
 */
export function browserSignInTwoStep(code: string): Promise<BrowserSignInStatus> {
  return invoke<BrowserSignInStatus>('browser_sign_in_two_step', { code })
}

export function browserSignInReopen(): Promise<BrowserSignInStatus> {
  return invoke<BrowserSignInStatus>('browser_sign_in_reopen')
}

export function browserSignInCancel(): Promise<BrowserSignInStatus> {
  return invoke<BrowserSignInStatus>('browser_sign_in_cancel')
}

export function browserSignInReset(): Promise<BrowserSignInStatus> {
  return invoke<BrowserSignInStatus>('browser_sign_in_reset')
}

export function browserSignInStatus(): Promise<BrowserSignInStatus> {
  return invoke<BrowserSignInStatus>('browser_sign_in_status')
}

export function onBrowserSignIn(handler: (status: BrowserSignInStatus) => void): Promise<() => void> {
  return listen<BrowserSignInStatus>('aicountly-remote://browser-sign-in', (event) => handler(event.payload))
}

/** The public support page — no sign-in, starts nothing. Rejects if no browser opened. */
export function openPublicSupport(): Promise<void> {
  return invoke<void>('open_public_support')
}

/** An email to support@aicountly.com. Rejects if no mail application opened. */
export function emailSupport(): Promise<void> {
  return invoke<void>('email_support')
}

// ------------------------------------------------------------ Remote 2.0 access

/** The temporary password, for an explicit Reveal or Copy; `null` when none is held. */
export function revealTemporaryPassword(): Promise<RevealedPassword | null> {
  return invoke<RevealedPassword | null>('reveal_temporary_password')
}

/** A new temporary password; the old one stops working at once. */
export function regenerateTemporaryPassword(): Promise<RevealedPassword> {
  return invoke<RevealedPassword>('regenerate_temporary_password')
}

export function updateAccess(update: AccessUpdate): Promise<AccessState> {
  return invoke<AccessState>('update_access', { update })
}

/** "Stop all incoming access". */
export function stopAllIncoming(): Promise<AgentState> {
  return invoke<AgentState>('stop_all_incoming')
}

/** Accept or decline a request made by this computer's Remote ID. */
export function answerRequest(sessionUuid: string, accept: boolean, allowControl: boolean): Promise<void> {
  return invoke<void>('answer_request', { sessionUuid, accept, allowControl })
}

export function renameThisComputer(name: string, expectedVersion: number | null): Promise<void> {
  return invoke<void>('rename_this_computer', { name, expectedVersion })
}
