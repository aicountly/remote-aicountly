/**
 * Formatting (§97).
 *
 * Timestamps arrive as ISO-8601 UTC and are rendered in the viewer's own
 * timezone by `Intl` — never by string surgery, and never with a hardcoded
 * offset. The default locale is `en-IN` because that is AICOUNTLY's, but the
 * browser's own locale wins when it has one.
 */

const LOCALE = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-IN'

/** `31 Aug 2026, 2:42 PM` */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'

  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'

  return new Intl.DateTimeFormat(LOCALE, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}

/** `31 Aug 2026` */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—'

  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'

  return new Intl.DateTimeFormat(LOCALE, { day: '2-digit', month: 'short', year: 'numeric' }).format(date)
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—'

  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'

  return new Intl.DateTimeFormat(LOCALE, { hour: 'numeric', minute: '2-digit' }).format(date)
}

/** `18 min 22 sec` — the shape §97 asks for. */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return '—'
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))} sec`

  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const remaining = Math.round(seconds % 60)

  if (hours > 0) {
    return minutes > 0 ? `${hours} hr ${minutes} min` : `${hours} hr`
  }

  return remaining > 0 ? `${minutes} min ${remaining} sec` : `${minutes} min`
}

/** `00:18:32` — the running clock in the session header. */
/**
 * A session code in the groups it is read out in: `123456789` and `123 456 789` both become
 * `123 456 789`. Anything that is not nine digits is left as it came.
 */
export function formatSessionCode(code: string): string {
  const digits = code.replace(/\D/g, '')

  return digits.length === 9 ? digits.replace(/(\d{3})(?=\d)/g, '$1 ') : code
}

export function formatClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const hours = String(Math.floor(safe / 3600)).padStart(2, '0')
  const minutes = String(Math.floor((safe % 3600) / 60)).padStart(2, '0')
  const secs = String(safe % 60).padStart(2, '0')

  return `${hours}:${minutes}:${secs}`
}

/** `2 minutes ago`, `in 8 minutes` — for queue waits and expiry countdowns. */
export function formatRelative(iso: string | null | undefined): string {
  if (!iso) return '—'

  const target = new Date(iso).getTime()
  if (Number.isNaN(target)) return '—'

  const deltaSeconds = Math.round((target - Date.now()) / 1000)
  const absolute = Math.abs(deltaSeconds)

  const formatter = new Intl.RelativeTimeFormat(LOCALE, { numeric: 'auto' })

  if (absolute < 60) return formatter.format(deltaSeconds, 'second')
  if (absolute < 3600) return formatter.format(Math.round(deltaSeconds / 60), 'minute')
  if (absolute < 86_400) return formatter.format(Math.round(deltaSeconds / 3600), 'hour')

  return formatter.format(Math.round(deltaSeconds / 86_400), 'day')
}

/** How long a queued item has been waiting, as `mm:ss`. */
export function formatWaiting(iso: string | null | undefined): string {
  if (!iso) return '00:00'

  const started = new Date(iso).getTime()
  if (Number.isNaN(started)) return '00:00'

  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000))
  const minutes = String(Math.floor(seconds / 60)).padStart(2, '0')

  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** The scope, in words rather than an enum value. */
export function describeScope(scopeType: string, companyName: string | null): string {
  switch (scopeType) {
    case 'PERSONAL':
      return 'Personal'
    case 'AICOUNTLY_SUPPORT':
      return companyName ? `AICOUNTLY Support · ${companyName}` : 'AICOUNTLY Support'
    default:
      return companyName ?? 'Company'
  }
}

const SESSION_TYPE_LABELS: Record<string, string> = {
  ASSISTANCE: 'Assistance',
  SUPPORT: 'AICOUNTLY Support',
  INTERNAL: 'Internal (company users)',
  GUEST_VIEW: 'Guest view',
}

export function describeSessionType(sessionType: string): string {
  return SESSION_TYPE_LABELS[sessionType] ?? plainWords(sessionType)
}

const ROLE_LABELS: Record<string, string> = {
  SHARER: 'Sharer',
  VIEWER: 'Viewer',
  SUPPORT_TECHNICIAN: 'AICOUNTLY Support',
  OBSERVER: 'Observer',
  GUEST: 'External guest',
  CONTROL_COMPANION: 'Remote app (control only)',
}

/** A participant's role, as a person would say it. */
export function describeRole(role: string): string {
  return ROLE_LABELS[role] ?? plainWords(role)
}

/**
 * Why a session ended, worded to follow "Ended because". `endedBy` is the name
 * on the SESSION_ENDED event, when there is one.
 */
export function describeEndReason(reason: string | null | undefined, endedBy?: string | null): string {
  if (!reason) return '—'

  switch (reason) {
    case 'ENDED_BY_USER':
      return endedBy ? `${endedBy} ended it` : 'Someone in the session ended it'
    case 'EXPIRED':
      return 'It reached its time limit'
    case 'SUPPORT_CANCELLED':
      return 'The support request was cancelled'
    default:
      return plainWords(reason)
  }
}

/** `CLIENT_CLOSED` → `Client closed`, for a code no table above knows yet. */
function plainWords(code: string): string {
  const words = code.replace(/_/g, ' ').toLowerCase()

  return words.charAt(0).toUpperCase() + words.slice(1)
}

const SHARE_MODE_LABELS: Record<string, string> = {
  SAFE_SHARE: 'AICOUNTLY Safe Share',
  BROWSER_TAB: 'Browser tab',
  APPLICATION_WINDOW: 'Application window',
  ENTIRE_MONITOR: 'Entire screen',
}

export function describeShareMode(mode: string | null | undefined): string {
  if (!mode) return '—'

  return SHARE_MODE_LABELS[mode] ?? mode
}

const SURFACE_LABELS: Record<string, string> = {
  browser: 'Browser tab',
  window: 'Application window',
  monitor: 'Entire screen',
  unknown: 'Not reported by this browser',
}

export function describeSurface(surface: string | null | undefined): string {
  if (!surface) return '—'

  return SURFACE_LABELS[surface] ?? surface
}

/**
 * Event names as sentences (§60, §42).
 *
 * An audit trail an administrator can read is worth more than one that is
 * faithful to the enum, so every event the product records has wording here.
 */
const EVENT_LABELS: Record<string, string> = {
  SESSION_CREATED: 'Session created',
  INVITATION_CREATED: 'Invitation created',
  INVITATION_REVOKED: 'Invitation withdrawn',
  INVITATION_REDEEMED: 'Invitation used',
  PARTICIPANT_JOIN_REQUESTED: 'Asked to join',
  PARTICIPANT_APPROVED: 'Admitted to the session',
  PARTICIPANT_DENIED: 'Declined',
  PARTICIPANT_JOINED: 'Joined',
  PARTICIPANT_LEFT: 'Left',
  SCREEN_SHARE_REQUESTED: 'Asked to share a screen',
  SCREEN_SHARE_PERMISSION_GRANTED: 'Screen sharing allowed by the browser',
  SCREEN_SHARE_PERMISSION_DENIED: 'Screen sharing refused by the browser',
  SCREEN_SHARE_STARTED: 'Screen sharing started',
  SCREEN_SHARE_STOPPED: 'Screen sharing stopped',
  SURFACE_BROWSER_SELECTED: 'Shared a browser tab',
  SURFACE_WINDOW_SELECTED: 'Shared an application window',
  SURFACE_MONITOR_SELECTED: 'Shared an entire screen',
  POLICY_REJECTED: 'Blocked by organisation policy',
  MICROPHONE_STARTED: 'Microphone on',
  MICROPHONE_STOPPED: 'Microphone off',
  CHAT_STARTED: 'Chat started',
  FILE_TRANSFER_STARTED: 'File transfer started',
  FILE_TRANSFER_COMPLETED: 'File transfer completed',
  FILE_TRANSFER_FAILED: 'File transfer failed',
  CONNECTION_INTERRUPTED: 'Connection interrupted',
  CONNECTION_RESTORED: 'Connection restored',
  SESSION_PAUSED: 'Session paused',
  SESSION_RESUMED: 'Session resumed',
  SESSION_ENDED: 'Session ended',
  SESSION_EXPIRED: 'Session expired',
  RECORDING_STARTED: 'Recording started',
  RECORDING_STOPPED: 'Recording stopped',
  COMPANY_CONTEXT_MISMATCH: 'Organisation mismatch detected',
  SUPPORT_REQUESTED: 'AICOUNTLY Support requested',
  SUPPORT_ACCEPTED: 'AICOUNTLY Support accepted',
  SUPPORT_DECLINED: 'AICOUNTLY Support declined',
  SUPPORT_CANCELLED: 'Support request cancelled',
  POLICY_UPDATED: 'Remote policy changed',
  PERMISSION_UPDATED: 'Remote permissions changed',
  SIGNALLING_TOKEN_ISSUED: 'Secure connection authorised',
  FILE_TRANSFER_OFFERED: 'File offered',
  FILE_TRANSFER_DECLINED: 'File declined',
  // Remote control. These are the lines somebody reads a session's timeline for, and they were
  // the ones with no wording: "control granted" in lower case, as the server names it.
  CONTROL_REQUESTED: 'Asked to control the computer',
  CONTROL_GRANTED: 'Control of the computer allowed',
  CONTROL_DENIED: 'Control of the computer declined',
  CONTROL_REVOKED: 'Control of the computer stopped',
  CLIPBOARD_SYNCED: 'Clipboard text sent to the computer',
  CONTROL_COMPANION_REQUESTED: 'Asked a computer to allow control while its screen is shared',
  CONTROL_COMPANION_JOINED: 'The computer agreed to be controlled while its screen is shared',
  CONTROL_COMPANION_DECLINED: 'The computer declined to be controlled',
  CONTROL_COMPANION_READY: 'The computer is ready to be controlled',
  CONTROL_COMPANION_ENDED: 'The computer stopped allowing control',
  DEVICE_AUTH_FAILED: 'A computer failed to prove who it is',
  DEVICE_AUTHENTICATED: 'A computer signed in',
  UNATTENDED_SESSION_STARTED: 'Connected with nobody at the computer',
  DEVICE_SESSION_STARTED: 'Help session started from the computer',
  DEVICE_REBOOT_REQUESTED: 'Restart of the computer requested',
  DESKTOP_SIGNIN_CONFIRMED: 'A computer was signed in to AICOUNTLY Remote',
  DESKTOP_SIGNIN_DENIED: 'Signing a computer in was declined',
  DEVICE_ENROLLED: 'Device enrolled',
  DEVICE_UPDATED: 'Device changed',
  DEVICE_REVOKED: 'Device revoked',
  UNATTENDED_ACCESS_ENABLED: 'Unattended access turned on',
  UNATTENDED_ACCESS_DISABLED: 'Unattended access turned off',
  UNATTENDED_ACCESS_REQUESTED: 'Somebody asked for unattended access',
  UNATTENDED_ACCESS_GRANTED: 'Unattended access given for 90 days',
  UNATTENDED_ACCESS_DECLINED: 'A request for unattended access was declined',
  UNATTENDED_ACCESS_ENDED: 'Somebody’s unattended access ended',
  UNATTENDED_ACCESS_REFUSED: 'An unattended connection was refused',
  UNATTENDED_PASSWORD_SET: 'Unattended password set',
  UNATTENDED_PASSWORD_REMOVED: 'Unattended password removed',
  UNATTENDED_PASSWORD_REJECTED: 'An unattended password was refused',
  SESSION_FEEDBACK_RECORDED: 'Session feedback left',
  AUDIT_EXPORTED: 'Audit trail exported',
  CONNECTION_CHECK_RECORDED: 'Connection check run',
  TWO_STEP_ENROLMENT_STARTED: 'Started turning on two-step verification',
  TWO_STEP_ENABLED: 'Two-step verification turned on',
  TWO_STEP_VERIFIED: 'Passed two-step verification',
  TWO_STEP_VERIFY_FAILED: 'Wrong two-step code',
  TWO_STEP_LOCKED: 'Two-step verification locked',
  TWO_STEP_RECOVERY_CODE_USED: 'Two-step recovery code used',
  TWO_STEP_RECOVERY_CODES_REGENERATED: 'New two-step recovery codes',
  TWO_STEP_DISABLED: 'Two-step verification turned off',
  TWO_STEP_RESET: 'Two-step verification reset by support',
  // Remote 2.0: connect by Remote ID.
  REMOTE_ACCESS_REQUESTED: 'Asked to connect by Remote ID',
  REMOTE_ACCESS_ACCEPTED: 'The person at the computer accepted',
  REMOTE_ACCESS_DECLINED: 'The person at the computer declined',
  REMOTE_ACCESS_EXPIRED: 'The request was not answered in time',
  REMOTE_ACCESS_CANCELLED: 'The request was withdrawn',
  TEMPORARY_PASSWORD_ROTATED: 'A new temporary password was made',
  TEMPORARY_PASSWORD_REJECTED: 'A wrong temporary password was entered',
  DEVICE_ACCESS_SETTINGS_CHANGED: 'Incoming access settings changed',
  INCOMING_ACCESS_STOPPED: 'All incoming access was stopped at the computer',
  SESSION_ENDED_DEVICE_REVOKED: 'Session ended because the computer was removed',
  // AICOUNTLY customer care, from flow.aicountly.org.
  CUSTOMER_CARE_JOIN_REQUESTED: 'AICOUNTLY customer care asked to join, from flow.aicountly.org',
  CUSTOMER_CARE_SCREEN_OPENED: 'AICOUNTLY customer care opened their screen to you',
  SUPPORT_CODE_REFUSED: 'Somebody who is not AICOUNTLY customer care tried this code, and was refused',
}

export function describeEvent(eventType: string): string {
  return EVENT_LABELS[eventType] ?? eventType.replace(/_/g, ' ').toLowerCase()
}

/**
 * Permission names as sentences, for the administration matrix.
 *
 * `desktopAgent`: the AICOUNTLY Remote desktop app is offered (remote.allowDesktopAgent).
 * The desktop permissions only mean something with it, so they say they need it —
 * and, while it is switched off, that it is coming soon rather than offering a
 * capability nobody can use.
 */
export function describePermission(permission: string, desktopAgent = false): string {
  const desktopApp = desktopAgent ? '(needs the desktop app)' : '(desktop app, coming soon)'
  const labels: Record<string, string> = {
    'remote.access': 'Use AICOUNTLY Remote',
    'remote.session.create': 'Start a session',
    'remote.session.join': 'Join a session',
    'remote.session.end': 'End a session',
    'remote.screen.share': 'Share a screen',
    'remote.screen.view': 'View a shared screen',
    'remote.safe_share': 'AICOUNTLY Safe Share',
    'remote.browser_tab.share': 'Share a browser tab',
    'remote.window.share': 'Share an application window',
    'remote.monitor.share': 'Share an entire screen',
    'remote.microphone.share': 'Use a microphone',
    'remote.system_audio.share': 'Share system audio',
    'remote.chat.use': 'Use chat',
    'remote.annotation.use': 'Use annotations',
    'remote.file.send': 'Send files',
    'remote.file.receive': 'Receive files',
    'remote.support.request': 'Request AICOUNTLY Support',
    'remote.support.accept': 'Answer AICOUNTLY Support requests',
    'remote.external.invite': 'Invite external guests',
    'remote.recording.start': 'Start a recording',
    'remote.recording.view': 'View recordings',
    'remote.session.history.own': 'See own session history',
    'remote.session.history.company': 'See organisation session history',
    'remote.audit.view': 'View the audit trail',
    'remote.policy.view': 'View Remote policy',
    'remote.policy.manage': 'Manage Remote policy',
    'remote.control.request': `Request control of a computer ${desktopApp}`,
    'remote.control.accept': `Let someone control your computer ${desktopApp}`,
    'remote.device.enrol': `Register a computer ${desktopApp}`,
    'remote.device.manage': `Manage registered computers ${desktopApp}`,
    'remote.unattended.access': `Connect to a computer with nobody at it ${desktopApp}`,
  }

  return labels[permission] ?? permission
}
