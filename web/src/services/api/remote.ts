/**
 * Every Remote API endpoint, as a typed function.
 *
 * Screens call these; nothing else builds a URL. Keeping the paths in one file
 * is what makes the API versioning in `apiFetch` (`/v1/remote`) a single edit
 * rather than a search-and-replace across the feature folders.
 */

import { apiFetch, apiFetchText, apiFetchWithMeta, setGuestToken } from './client'
import { getAuthToken, setTwoStepToken } from '../../auth/tokens'
import type { ConnectivityReport } from '../../ice-kit/index.js'
import { latencyBody } from './iceLatency'
import { nudgeDevice, type DeviceInvite } from '../signalling/deviceNudge'
import type {
  AuditEntry,
  AuditFilters,
  Bootstrap,
  ChatMessage,
  CompanyPolicy,
  ConnectionCheckGrant,
  ConnectionCheckRecord,
  ConnectionCheckSubmission,
  ConnectionState,
  CreatedInvitation,
  EffectivePolicy,
  Entitlement,
  FileTransfer,
  Invitation,
  Participant,
  PermissionMatrixUser,
  RemoteSession,
  ScopeType,
  SessionDetail,
  SessionAddresses,
  SessionEvent,
  ShareMode,
  SignallingCredentials,
  SupportRequest,
  DeviceListing,
  RemoteAccessMode,
  RemoteAccessRequest,
  RemoteDevice,
  RemoteContact,
  RemoteContactCard,
  RemoteContactChange,
  RemoteContactComputers,
  RemoteContactPage,
  RemoteFavourite,
  SessionControlState,
  CompanionLink,
  DeviceHistory,
  TwoStepConfirmation,
  TwoStepEnrolment,
  TwoStepProof,
  TwoStepStatus,
  TwoStepVerification,
  UnattendedAccessHeld,
  UnattendedPerson,
} from '../../types/remote'

// --- Bootstrap and policy ---------------------------------------------------

export function fetchBootstrap(): Promise<Bootstrap> {
  // The one request that spends the launch-context token, because it is the
  // first thing the app does after arriving from another AICOUNTLY product.
  return apiFetch<Bootstrap>('/bootstrap', { withLaunchContext: true })
}

export function fetchEffectivePolicy(scopeType: ScopeType, companyId: number | null): Promise<EffectivePolicy> {
  const params = new URLSearchParams({ scopeType })
  if (companyId !== null) params.set('companyId', String(companyId))

  return apiFetch<EffectivePolicy>(`/policy/effective?${params.toString()}`)
}

// --- Two-step verification (Remote's own, docs/SECURITY.md) ------------------
//
// The calls that issue a verification keep its token (auth/tokens.ts), which the
// client then sends on every signed-in request; switching it off drops it.

export function fetchTwoStepStatus(): Promise<TwoStepStatus> {
  return apiFetch<TwoStepStatus>('/me/two-step')
}

export function startTwoStepEnrolment(): Promise<TwoStepEnrolment> {
  return apiFetch<TwoStepEnrolment>('/me/two-step/enrol', { method: 'POST', body: {} })
}

export async function confirmTwoStep(code: string): Promise<TwoStepConfirmation> {
  const result = await apiFetch<TwoStepConfirmation>('/me/two-step/confirm', { method: 'POST', body: { code } })
  setTwoStepToken(result.verificationToken)

  return result
}

export async function verifyTwoStep(
  proof: TwoStepProof,
): Promise<TwoStepVerification & { method: 'TOTP' | 'RECOVERY_CODE'; recoveryCodesLeft: number }> {
  const result = await apiFetch<TwoStepVerification & { method: 'TOTP' | 'RECOVERY_CODE'; recoveryCodesLeft: number }>(
    '/me/two-step/verify',
    { method: 'POST', body: proof },
  )
  setTwoStepToken(result.verificationToken)

  return result
}

export function regenerateRecoveryCodes(): Promise<{ recoveryCodes: string[] }> {
  return apiFetch<{ recoveryCodes: string[] }>('/me/two-step/recovery-codes', { method: 'POST', body: {} })
}

export async function disableTwoStep(proof: TwoStepProof): Promise<TwoStepStatus> {
  const status = await apiFetch<TwoStepStatus>('/me/two-step/disable', { method: 'POST', body: proof })
  setTwoStepToken(null)

  return status
}

// --- Sessions ---------------------------------------------------------------

export interface CreateSessionInput {
  scopeType: ScopeType
  companyId?: number | null
  branchId?: number | null
  financialYearId?: number | null
  sessionType?: 'ASSISTANCE' | 'SUPPORT' | 'INTERNAL'
  requestedShareMode?: ShareMode
  allowAudio?: boolean
  allowSystemAudio?: boolean
  issueSummary?: string | null
}

export function createSession(input: CreateSessionInput): Promise<SessionDetail> {
  return apiFetch<SessionDetail>('/sessions', {
    method: 'POST',
    body: input,
    withLaunchContext: true,
  })
}

export function fetchSession(uuid: string, signal?: AbortSignal): Promise<SessionDetail> {
  return apiFetch<SessionDetail>(`/sessions/${uuid}`, { signal })
}

/**
 * Ask the server whether this sharing mode is permitted, **before** the browser
 * picker opens (§16, §30).
 *
 * Doing it in this order means a user is never shown an operating-system dialog
 * for something their organisation was always going to refuse.
 */
export function declareShareIntent(uuid: string, shareMode: ShareMode): Promise<{
  approved: boolean
  shareMode: ShareMode
  allowedShareModes: ShareMode[]
  allowSystemAudio: boolean
}> {
  return apiFetch(`/sessions/${uuid}/share-intent`, { method: 'POST', body: { shareMode } })
}

/** Report the surface the user actually picked. The server enforces it again. */
export function reportShareStarted(
  uuid: string,
  displaySurface: string,
  size?: { width: number; height: number } | null,
): Promise<SessionDetail> {
  return apiFetch<SessionDetail>(`/sessions/${uuid}/share-started`, {
    method: 'POST',
    // The size lets a control companion match the shared monitor; an older server ignores it.
    body: size ? { displaySurface, surfaceWidth: size.width, surfaceHeight: size.height } : { displaySurface },
  })
}

export function reportShareStopped(uuid: string, reason: string): Promise<SessionDetail> {
  return apiFetch<SessionDetail>(`/sessions/${uuid}/share-stopped`, { method: 'POST', body: { reason } })
}

/** A cooperating AICOUNTLY tab reported a different company (§12). */
export function reportContextMismatch(
  uuid: string,
  observedCompanyId: number | null,
  observedProduct: string | null,
): Promise<SessionDetail> {
  return apiFetch<SessionDetail>(`/sessions/${uuid}/context-mismatch`, {
    method: 'POST',
    body: { observedCompanyId, observedProduct },
  })
}

export function pauseSession(uuid: string): Promise<SessionDetail> {
  return apiFetch<SessionDetail>(`/sessions/${uuid}/pause`, { method: 'POST' })
}

export function resumeSession(uuid: string): Promise<SessionDetail> {
  return apiFetch<SessionDetail>(`/sessions/${uuid}/resume`, { method: 'POST' })
}

export function endSession(uuid: string, reason = 'ENDED_BY_USER'): Promise<SessionDetail> {
  return apiFetch<SessionDetail>(`/sessions/${uuid}/end`, { method: 'POST', body: { reason } })
}

export interface SessionHistoryFilters {
  scopeType?: ScopeType | ''
  companyId?: number | ''
  status?: string
  sessionType?: string
  sourceProduct?: string
  from?: string
  to?: string
  limit?: number
  offset?: number
}

export function fetchSessionHistory(
  filters: SessionHistoryFilters = {},
): Promise<{ data: RemoteSession[]; meta: Record<string, unknown> }> {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }

  return apiFetchWithMeta<RemoteSession[]>(`/sessions/history?${params.toString()}`)
}

export function fetchSessionEvents(uuid: string): Promise<SessionEvent[]> {
  return apiFetch<SessionEvent[]>(`/sessions/${uuid}/events`)
}

/** The addresses involved in a session, for somebody who was in it or owns its computer (404 otherwise). */
export function fetchSessionAddresses(uuid: string): Promise<SessionAddresses> {
  return apiFetch<SessionAddresses>(`/sessions/${uuid}/addresses`)
}

export function submitFeedback(
  uuid: string,
  resolution: 'YES' | 'PARTIALLY' | 'NO',
  comments?: string,
): Promise<{ recorded: boolean }> {
  return apiFetch(`/sessions/${uuid}/feedback`, { method: 'POST', body: { resolution, comments } })
}

// --- Participants -----------------------------------------------------------

export function requestJoin(uuid: string): Promise<{ session: RemoteSession; participant: Participant }> {
  return apiFetch(`/sessions/${uuid}/join-request`, { method: 'POST' })
}

export function approveParticipant(sessionUuid: string, participantUuid: string): Promise<Participant> {
  return apiFetch<Participant>(`/sessions/${sessionUuid}/participants/${participantUuid}/approve`, {
    method: 'POST',
  })
}

export function denyParticipant(sessionUuid: string, participantUuid: string): Promise<Participant> {
  return apiFetch<Participant>(`/sessions/${sessionUuid}/participants/${participantUuid}/deny`, {
    method: 'POST',
  })
}

export function markParticipantJoined(sessionUuid: string, participantUuid: string): Promise<Participant> {
  return apiFetch<Participant>(`/sessions/${sessionUuid}/participants/${participantUuid}/joined`, {
    method: 'POST',
  })
}

/**
 * Leave a session.
 *
 * `keepalive` is for the page going away — a tab closed, a navigation — where the browser cancels
 * an ordinary request with the page that made it. Without it, closing the tab told the server
 * nothing: the person stayed "joined" until the session expired.
 */
export function leaveSession(
  sessionUuid: string,
  participantUuid: string,
  options: { keepalive?: boolean } = {},
): Promise<void> {
  return apiFetch<void>(`/sessions/${sessionUuid}/participants/${participantUuid}/leave`, {
    method: 'POST',
    keepalive: options.keepalive,
  })
}

export function reportPresence(
  sessionUuid: string,
  participantUuid: string,
  connectionState: ConnectionState,
  microphoneEnabled?: boolean,
): Promise<Participant> {
  return apiFetch<Participant>(`/sessions/${sessionUuid}/participants/${participantUuid}/presence`, {
    method: 'POST',
    body: microphoneEnabled === undefined ? { connectionState } : { connectionState, microphoneEnabled },
  })
}

// --- Signalling -------------------------------------------------------------

/**
 * A token for the session's room and, on entering it, the relay credentials to connect with.
 *
 * `renewal` is for replacing a token on a connection that is already up: the API then answers with
 * the token alone — no relay credentials minted, no relay capacity booked.
 */
export function fetchSignallingCredentials(
  sessionUuid: string,
  options: { renewal?: boolean } = {},
): Promise<SignallingCredentials> {
  return apiFetch<SignallingCredentials>(`/sessions/${sessionUuid}/signalling-token`, {
    method: 'POST',
    body: options.renewal ? { ...latencyBody(), renewal: true } : latencyBody(),
  })
}

/**
 * Fresh TURN credentials, without reconnecting to the room (docs/ICE_CONTRACT.md).
 *
 * A relay refuses a new allocation on an expired credential, so anything a long session must set up
 * again (an ICE restart, a reconnect) needs a valid one: the engine asks again before expiry and, by
 * default, restarts relayed connections onto it. The answer is the aicountly.ice/1 grant, which the
 * ice-kit normalises.
 */
export function fetchIceServers(sessionUuid: string): Promise<unknown> {
  return apiFetch<unknown>(`/sessions/${sessionUuid}/ice-servers`, { method: 'POST', body: latencyBody() })
}

/**
 * How this participant's connection went — path, relay node, ICE failure categories.
 *
 * Best-effort diagnostics: the server keeps only an allow-listed summary in its log, and a report
 * that fails to send changes nothing for the person in the session.
 */
export function reportConnectivity(sessionUuid: string, report: ConnectivityReport): Promise<unknown> {
  return apiFetch<unknown>(`/sessions/${sessionUuid}/connectivity-report`, { method: 'POST', body: report })
}

// --- Connection check (Remote 2.3.0) -------------------------------------------

/**
 * Short-lived relay credentials for a connection check: every relay region (Mumbai, Greater Noida)
 * on its own, with all of its transports. Books no relay capacity; rate limited per address.
 */
export function fetchConnectionCheckGrant(): Promise<ConnectionCheckGrant> {
  return apiFetch<ConnectionCheckGrant>('/connection-check/ice', { method: 'POST', body: latencyBody() })
}

/** Keep one check's results (an allow-list of figures; the server drops anything else). */
export function saveConnectionCheck(result: ConnectionCheckSubmission): Promise<ConnectionCheckRecord> {
  return apiFetch<ConnectionCheckRecord>('/connection-check/results', { method: 'POST', body: result })
}

/** The signed-in person's own checks, newest first. */
export async function fetchConnectionCheckHistory(limit = 10): Promise<ConnectionCheckRecord[]> {
  const data = await apiFetch<{ checks: ConnectionCheckRecord[] }>(`/connection-check/history?limit=${limit}`)

  return data.checks
}

// --- Chat -------------------------------------------------------------------

export function fetchMessages(sessionUuid: string, after?: string): Promise<ChatMessage[]> {
  const query = after ? `?after=${encodeURIComponent(after)}` : ''

  return apiFetch<ChatMessage[]>(`/sessions/${sessionUuid}/messages${query}`)
}

export function postMessage(
  sessionUuid: string,
  body: string,
  deliveredVia: 'DATA_CHANNEL' | 'RELAY' = 'RELAY',
): Promise<ChatMessage> {
  return apiFetch<ChatMessage>(`/sessions/${sessionUuid}/messages`, {
    method: 'POST',
    body: { body, deliveredVia },
  })
}

// --- File transfer (§36) ----------------------------------------------------
//
// None of these carry file content. They are the ledger: the offer, the
// recipient's decision, how far it got and how it ended. The bytes travel
// peer-to-peer over the data channel, which is why there is no upload here to
// find.

export function fetchTransfers(sessionUuid: string): Promise<FileTransfer[]> {
  return apiFetch<FileTransfer[]>(`/sessions/${sessionUuid}/transfers`)
}

export interface FileOfferInput {
  /** Optional only when there is exactly one other person in the session. */
  toParticipantUuid?: string | null
  fileName: string
  fileSize: number
  mimeType?: string | null
}

/**
 * Register the offer **before** any chunk goes on the wire.
 *
 * The server is what enforces the size ceiling, the organisation's file-transfer
 * switch and this user's permission to send, so a client that skipped its own
 * checks still gets no further than this call.
 */
export function offerFileTransfer(sessionUuid: string, input: FileOfferInput): Promise<FileTransfer> {
  return apiFetch<FileTransfer>(`/sessions/${sessionUuid}/transfers`, { method: 'POST', body: input })
}

/** The gate the sender waits on. Nothing is sent until this succeeds. */
export function acceptFileTransfer(sessionUuid: string, transferUuid: string): Promise<FileTransfer> {
  return apiFetch<FileTransfer>(`/sessions/${sessionUuid}/transfers/${transferUuid}/accept`, { method: 'POST' })
}

export function declineFileTransfer(sessionUuid: string, transferUuid: string): Promise<FileTransfer> {
  return apiFetch<FileTransfer>(`/sessions/${sessionUuid}/transfers/${transferUuid}/decline`, { method: 'POST' })
}

/** Throttled by the caller: the ledger shows movement, it does not mirror chunks. */
export function reportTransferProgress(
  sessionUuid: string,
  transferUuid: string,
  bytesTransferred: number,
): Promise<FileTransfer> {
  return apiFetch<FileTransfer>(`/sessions/${sessionUuid}/transfers/${transferUuid}/progress`, {
    method: 'POST',
    body: { bytesTransferred },
  })
}

/** Reported by the recipient — the only side that knows every byte arrived. */
export function completeFileTransfer(sessionUuid: string, transferUuid: string): Promise<FileTransfer> {
  return apiFetch<FileTransfer>(`/sessions/${sessionUuid}/transfers/${transferUuid}/complete`, { method: 'POST' })
}

export function abortFileTransfer(
  sessionUuid: string,
  transferUuid: string,
  status: 'CANCELLED' | 'FAILED' = 'CANCELLED',
  errorCode?: string | null,
): Promise<FileTransfer> {
  return apiFetch<FileTransfer>(`/sessions/${sessionUuid}/transfers/${transferUuid}/abort`, {
    method: 'POST',
    body: { status, errorCode },
  })
}

// --- Control companions (docs/desktop/CONTROL_COMPANION.md) -----------------
//
// The person sharing an entire screen from Chrome or Edge links their own
// AICOUNTLY Remote app, which joins input-only. Every rule is the server's;
// these only ask.

export interface CompanionDeviceInvite {
  token: string
  url: string
  room: string
  expiresAt: string
  sessionUuid: string
  companionUuid: string
}

/** This person's own devices that could serve this session, and what stops them if nothing can. */
export function fetchCompanionDevices(
  sessionUuid: string,
): Promise<{ devices: RemoteDevice[]; restrictions: string[] }> {
  return apiFetch(`/sessions/${sessionUuid}/companion/devices`)
}

/** Link one of them. The machine still has to confirm it there. */
export function linkCompanion(
  sessionUuid: string,
  deviceUuid: string,
): Promise<{ companion: CompanionLink; control: SessionControlState; deviceInvite: CompanionDeviceInvite }> {
  return apiFetch(`/sessions/${sessionUuid}/companion`, { method: 'POST', body: { deviceUuid } })
}

/** End the link, and any control that ran through it. */
export function unlinkCompanion(
  sessionUuid: string,
): Promise<{ companion: CompanionLink | null; control: SessionControlState }> {
  return apiFetch(`/sessions/${sessionUuid}/companion`, { method: 'DELETE' })
}

// --- Remote control (docs/DESKTOP_AGENT.md) ---------------------------------
//
// Every one of these is refused by the API unless the organisation permits
// remote control, this person holds the permission, and — for a grant — the
// caller is the host. The browser gates its buttons on the same answer so a
// disabled control is never a surprise, but the API is what enforces it.

export function fetchControlState(sessionUuid: string): Promise<SessionControlState> {
  return apiFetch<SessionControlState>(`/sessions/${sessionUuid}/control`)
}

/** Ask the person at the machine for control of it. */
export function requestControl(sessionUuid: string): Promise<{
  participant: Participant
  control: SessionControlState
}> {
  return apiFetch(`/sessions/${sessionUuid}/control/request`, { method: 'POST' })
}

/**
 * The host granting control.
 *
 * `allowClipboard` is separate on purpose: control and clipboard are different
 * exposures, and starting to control a machine must not silently start copying
 * whatever is on its clipboard.
 */
export function grantControl(
  sessionUuid: string,
  participantUuid: string,
  allowClipboard = false,
): Promise<{ participant: Participant; control: SessionControlState }> {
  return apiFetch(`/sessions/${sessionUuid}/control/grant`, {
    method: 'POST',
    body: { participantUuid, allowClipboard },
  })
}

export function denyControl(
  sessionUuid: string,
  participantUuid: string,
): Promise<{ participant: Participant; control: SessionControlState }> {
  return apiFetch(`/sessions/${sessionUuid}/control/deny`, {
    method: 'POST',
    body: { participantUuid },
  })
}

/**
 * Stop control. Either side, no permission required.
 *
 * The agent's own gate is what actually stops input reaching the machine, and
 * it does so locally and immediately; this is how the *server* and the other
 * participant find out.
 */
export function revokeControl(
  sessionUuid: string,
  participantUuid?: string,
): Promise<{ participant: Participant; control: SessionControlState }> {
  return apiFetch(`/sessions/${sessionUuid}/control/revoke`, {
    method: 'POST',
    body: participantUuid ? { participantUuid } : {},
  })
}

export function setClipboardSharing(
  sessionUuid: string,
  participantUuid: string,
  enabled: boolean,
): Promise<{ participant: Participant; control: SessionControlState }> {
  return apiFetch(`/sessions/${sessionUuid}/control/clipboard`, {
    method: 'POST',
    body: { participantUuid, enabled },
  })
}

// --- Devices (§52) ----------------------------------------------------------

/** A company's computers, or — with no company — the person's own. */
export function fetchDevices(companyId: number | null, search?: string): Promise<DeviceListing> {
  const query = new URLSearchParams()
  if (companyId !== null) query.set('companyId', String(companyId))
  // A name, or the first digits of a Remote ID.
  if (search && search.trim() !== '') query.set('q', search.trim())
  const tail = query.toString()

  return apiFetch<DeviceListing>(tail === '' ? '/devices' : `/devices?${tail}`)
}

export function fetchDevice(uuid: string): Promise<{
  device: RemoteDevice
  effectiveCapabilities: Record<string, boolean>
  sessions: RemoteSession[]
}> {
  return apiFetch(`/devices/${uuid}`)
}

/**
 * Rename a computer. With `expectedNameVersion` the API refuses (409
 * `DEVICE_NAME_CHANGED`) when the name was changed elsewhere meanwhile — on
 * the computer itself, say — instead of silently overwriting it.
 */
export function renameDevice(
  uuid: string,
  deviceName: string,
  expectedNameVersion?: number,
): Promise<{ device: RemoteDevice }> {
  return apiFetch(`/devices/${uuid}`, {
    method: 'PATCH',
    body: expectedNameVersion === undefined ? { deviceName } : { deviceName, expectedNameVersion },
  })
}

export function setDeviceStatus(
  uuid: string,
  status: 'ACTIVE' | 'SUSPENDED',
): Promise<{ device: RemoteDevice }> {
  return apiFetch(`/devices/${uuid}`, { method: 'PATCH', body: { status } })
}

/** Revoke a device. Server-side, immediate, and not undone by reinstalling. */
export function revokeDevice(uuid: string, reason?: string): Promise<{ device: RemoteDevice }> {
  return apiFetch(`/devices/${uuid}/revoke`, { method: 'POST', body: { reason } })
}

/**
 * Turn unattended access on for a device.
 *
 * `confirm` is not ceremony: the API refuses without it, because a request
 * without it is a request that skipped the screen carrying the warning.
 */
export async function enableUnattendedAccess(uuid: string): Promise<{ device: RemoteDevice }> {
  const result = await apiFetch<UnattendedSwitched>(`/devices/${uuid}/unattended/enable`, {
    method: 'POST',
    body: { confirm: true },
  })
  tellTheComputer(result)

  return result
}

export async function disableUnattendedAccess(uuid: string): Promise<{ device: RemoteDevice }> {
  const result = await apiFetch<UnattendedSwitched>(`/devices/${uuid}/unattended/disable`, { method: 'POST' })
  tellTheComputer(result)

  return result
}

/** The switch, and an invite for that computer's own presence room (absent from an older API). */
type UnattendedSwitched = { device: RemoteDevice; deviceInvite?: DeviceInvite | null }

/**
 * Tell the app on that computer to read its state now. Its Unattended access screen otherwise kept saying OFF
 * until its next poll, up to a minute later. Best effort and never awaited: the switch is already made.
 */
function tellTheComputer(result: UnattendedSwitched): void {
  if (result.deviceInvite) void nudgeDevice(result.deviceInvite)
}

/** Who waits for unattended access to a computer, and who has it. Accepting gives 90 days. */
export function fetchUnattendedPeople(uuid: string): Promise<{ people: UnattendedPerson[] }> {
  return apiFetch(`/devices/${uuid}/unattended/people`)
}

export function acceptUnattendedRequest(uuid: string, access: string): Promise<{ people: UnattendedPerson[] }> {
  return apiFetch(`/devices/${uuid}/unattended/people/${access}/accept`, { method: 'POST', body: { confirm: true } })
}

export function declineUnattendedRequest(uuid: string, access: string): Promise<{ people: UnattendedPerson[] }> {
  return apiFetch(`/devices/${uuid}/unattended/people/${access}/decline`, { method: 'POST' })
}

export function removeUnattendedPerson(uuid: string, access: string): Promise<{ people: UnattendedPerson[] }> {
  return apiFetch(`/devices/${uuid}/unattended/people/${access}`, { method: 'DELETE' })
}

/** The unattended access this person asked for at other people's computers. */
export function fetchUnattendedAccess(): Promise<{ access: UnattendedAccessHeld[] }> {
  return apiFetch('/unattended-access')
}

/** Ask for it, or with the key held already, for its renewal. The key is told only here. */
export function askUnattendedAccess(
  remoteId: string,
  key: string | null,
): Promise<{ access: UnattendedAccessHeld; key: string }> {
  return apiFetch('/unattended-access', { method: 'POST', body: key === null ? { remoteId } : { remoteId, key } })
}

export function giveUpUnattendedAccess(access: string): Promise<{ ended: boolean }> {
  return apiFetch(`/unattended-access/${access}`, { method: 'DELETE' })
}

/**
 * Connect to a device with nobody at it.
 *
 * Creates an ordinary Remote session — same policy snapshot, same expiry, same
 * participants, same audit trail — plus a `UNATTENDED_SESSION_STARTED` event
 * and a short-lived token the browser uses to tell the agent to join now
 * rather than waiting for its next poll.
 */
export function connectToDevice(
  uuid: string,
  issueSummary?: string,
): Promise<{
  session: SessionDetail
  device: RemoteDevice
  participant: Participant | null
  host: Participant | null
  deviceInvite: { token: string; url: string; room: string; expiresAt: string; sessionUuid: string }
}> {
  return apiFetch(`/devices/${uuid}/connect`, {
    method: 'POST',
    body: issueSummary ? { issueSummary } : {},
  })
}

/** A computer's sessions and what happened to it, newest first. */
export function fetchDeviceHistory(uuid: string, limit = 20): Promise<DeviceHistory> {
  return apiFetch(`/devices/${uuid}/history?limit=${limit}`)
}

/** Ask a device to restart. Separately authorised — see the API. */
export function rebootDevice(
  uuid: string,
  sessionUuid: string,
): Promise<{ accepted: boolean; command: { type: string; sessionUuid: string } }> {
  return apiFetch(`/devices/${uuid}/reboot`, { method: 'POST', body: { sessionUuid } })
}

// --- Remote 2.0: connect by Remote ID (docs/remote-2.0/CONTRACTS.md) -------

/**
 * Ask to connect to a computer by its Remote ID.
 *
 * Nothing is shared until the person at that computer accepts on its screen —
 * or, with a temporary password, unless they set that password to connect
 * without asking. Every reason the computer cannot be asked (no such ID,
 * offline, paused, too many requests) is the same `COMPUTER_UNAVAILABLE`, and
 * every wrong password is the same `INVALID_CREDENTIAL`, so neither says which
 * IDs exist.
 */
export function connectByRemoteId(input: {
  remoteId: string
  mode: RemoteAccessMode
  temporaryPassword?: string
  /** From `askUnattendedAccess`, once the owner has accepted. */
  unattendedKey?: string
}): Promise<RemoteAccessRequest> {
  const body: Record<string, string> = { remoteId: input.remoteId, mode: input.mode }
  if (input.temporaryPassword && input.temporaryPassword.trim() !== '') body.temporaryPassword = input.temporaryPassword
  if (input.unattendedKey) body.unattendedKey = input.unattendedKey
  return apiFetch<RemoteAccessRequest>('/connect', { method: 'POST', body })
}

/** Withdraw a request that has not been answered yet. */
export function cancelRemoteRequest(sessionUuid: string): Promise<{ session: RemoteSession }> {
  return apiFetch(`/connect/${encodeURIComponent(sessionUuid)}/cancel`, { method: 'POST' })
}

export function fetchFavourites(): Promise<{ favourites: RemoteFavourite[] }> {
  return apiFetch('/favourites')
}

/** `unattended` left out leaves the mark of a computer saved before as it was. */
export function saveFavourite(
  remoteId: string,
  label?: string | null,
  unattended?: boolean,
): Promise<{ favourite: RemoteFavourite }> {
  return apiFetch('/favourites', {
    method: 'POST',
    body: { remoteId, label: label ?? null, ...(unattended === undefined ? {} : { unattended }) },
  })
}

export function updateFavourite(
  uuid: string,
  change: { label?: string | null; pinned?: boolean; unattended?: boolean },
): Promise<{ favourite: RemoteFavourite }> {
  return apiFetch(`/favourites/${encodeURIComponent(uuid)}`, { method: 'PATCH', body: change })
}

export function removeFavourite(uuid: string): Promise<void> {
  return apiFetch<void>(`/favourites/${encodeURIComponent(uuid)}`, { method: 'DELETE' })
}

// --- Contacts (AICOUNTLY Contacts, read through Remote's API with the person's own session) ---

/** A page of the person's contacts. `CONTACTS_UNAVAILABLE` (503) when Contacts could not answer; never a sign-out. */
export async function fetchContacts(
  query: { q?: string; page?: number; perPage?: number } = {},
  signal?: AbortSignal,
): Promise<{ contacts: RemoteContact[]; page: RemoteContactPage }> {
  const params = new URLSearchParams()
  if (query.q && query.q.trim() !== '') params.set('q', query.q.trim())
  if (query.page && query.page > 1) params.set('page', String(query.page))
  if (query.perPage) params.set('perPage', String(query.perPage))
  const suffix = params.toString()

  const { data, meta } = await apiFetchWithMeta<{ contacts: RemoteContact[] }>(`/contacts${suffix ? `?${suffix}` : ''}`, {
    signal,
  })
  const contacts = data?.contacts ?? []

  return {
    contacts,
    page: {
      page: Number(meta.page ?? query.page ?? 1),
      perPage: Number(meta.perPage ?? query.perPage ?? contacts.length),
      total: Number(meta.total ?? contacts.length),
      totalPages: Number(meta.totalPages ?? 1),
    },
  }
}

/** The computers of a contact that may be asked: only after a session together, otherwise empty with a reason. */
export function fetchContactComputers(contactId: string): Promise<RemoteContactComputers> {
  return apiFetch(`/contacts/${encodeURIComponent(contactId)}/computers`)
}

/**
 * Take computers off this person's own list of a contact's computers. They are the contact's
 * computers: nothing about them changes, and nobody else's list does.
 */
export function removeContactComputers(contactId: string, remoteIds: string[]): Promise<RemoteContactComputers> {
  return apiFetch(`/contacts/${encodeURIComponent(contactId)}/computers/remove`, { method: 'POST', body: { remoteIds } })
}

/** Put computers back on this person's list of a contact's computers. */
export function restoreContactComputers(contactId: string, remoteIds: string[]): Promise<RemoteContactComputers> {
  return apiFetch(`/contacts/${encodeURIComponent(contactId)}/computers/restore`, { method: 'POST', body: { remoteIds } })
}

/** A contact's card, read from AICountly Contacts now. */
export function fetchContactCard(contactId: string): Promise<{ contact: RemoteContactCard }> {
  return apiFetch(`/contacts/${encodeURIComponent(contactId)}`)
}

/** Change a contact. The change is made in AICountly Contacts; Remote keeps no copy. */
export function updateContact(contactId: string, change: RemoteContactChange): Promise<{ contact: RemoteContactCard }> {
  return apiFetch(`/contacts/${encodeURIComponent(contactId)}`, { method: 'PATCH', body: change })
}

/** Merge `from` into `into`, in AICountly Contacts. `into` is the contact that stays. */
export function mergeContacts(into: string, from: string): Promise<{ contact: RemoteContactCard | null; mergedId: string }> {
  return apiFetch('/contacts/merge', { method: 'POST', body: { into, from } })
}

/** Add the people from recent sessions to the person's own AICOUNTLY Contacts, once each. */
export function syncRemoteContacts(): Promise<{ added: number; linked: number; skipped: number; remaining: number }> {
  return apiFetch('/contacts/sync', { method: 'POST' })
}

// --- Invitations ------------------------------------------------------------

export function fetchInvitations(sessionUuid: string): Promise<Invitation[]> {
  return apiFetch<Invitation[]>(`/sessions/${sessionUuid}/invitations`)
}

export function createInvitation(
  sessionUuid: string,
  invitationType: 'INTERNAL' | 'EXTERNAL_GUEST' | 'SUPPORT',
  inviteeEmail?: string | null,
  expiryMinutes?: number,
): Promise<CreatedInvitation> {
  return apiFetch<CreatedInvitation>(`/sessions/${sessionUuid}/invitations`, {
    method: 'POST',
    body: { invitationType, inviteeEmail, expiryMinutes },
  })
}

export function revokeInvitation(sessionUuid: string, invitationUuid: string): Promise<void> {
  return apiFetch<void>(`/sessions/${sessionUuid}/invitations/${invitationUuid}`, { method: 'DELETE' })
}

// --- Joining ----------------------------------------------------------------

export function joinByCode(code: string): Promise<{ session: RemoteSession; participant: Participant }> {
  return apiFetch(`/join/code`, { method: 'POST', body: { code } })
}

/**
 * Redeem an invitation link.
 *
 * Anonymous only for somebody who is not signed in: an external guest has no
 * AICOUNTLY account, which is the purpose of a guest invitation. Somebody who
 * is signed in redeems as themselves, because an "AICOUNTLY colleague"
 * invitation names an AICOUNTLY person and the API refuses it to an anonymous
 * caller — sent anonymously every time, it told a signed-in colleague to sign
 * in, and that kind of link never worked. When the response carries a guest
 * token it is stored immediately, since every later call in the session needs
 * it.
 */
export async function redeemInvitation(
  token: string,
  displayName?: string,
  email?: string,
): Promise<{ session: RemoteSession; participant: Participant; guestToken?: string }> {
  const result = await apiFetch<{ session: RemoteSession; participant: Participant; guestToken?: string }>(
    '/join/redeem',
    { method: 'POST', body: { token, displayName, email }, anonymous: getAuthToken() === null },
  )

  if (result.guestToken) {
    setGuestToken(result.guestToken)
  }

  return result
}

// --- AICOUNTLY Support ------------------------------------------------------

export interface SupportRequestInput {
  companyId?: number | null
  branchId?: number | null
  financialYearId?: number | null
  requestedShareMode?: ShareMode
  allowAudio?: boolean
  issueSummary?: string | null
  supportTicketId?: string | null
  priority?: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT'
}

export function createSupportRequest(
  input: SupportRequestInput,
): Promise<{ request: SupportRequest; session: RemoteSession }> {
  return apiFetch('/support/requests', { method: 'POST', body: input, withLaunchContext: true })
}

export function fetchSupportRequests(
  filters: { status?: string; mine?: boolean; limit?: number; offset?: number } = {},
): Promise<{ data: SupportRequest[]; meta: Record<string, unknown> }> {
  const params = new URLSearchParams()
  if (filters.status) params.set('status', filters.status)
  if (filters.mine) params.set('mine', '1')
  if (filters.limit) params.set('limit', String(filters.limit))
  if (filters.offset) params.set('offset', String(filters.offset))

  return apiFetchWithMeta<SupportRequest[]>(`/support/requests?${params.toString()}`)
}

export function acceptSupportRequest(
  uuid: string,
): Promise<{ request: SupportRequest; session: RemoteSession }> {
  return apiFetch(`/support/requests/${uuid}/accept`, { method: 'POST' })
}

export function declineSupportRequest(uuid: string, reason?: string): Promise<SupportRequest> {
  return apiFetch<SupportRequest>(`/support/requests/${uuid}/decline`, { method: 'POST', body: { reason } })
}

export function cancelSupportRequest(uuid: string): Promise<SupportRequest> {
  return apiFetch<SupportRequest>(`/support/requests/${uuid}/cancel`, { method: 'POST' })
}

// --- Company administration -------------------------------------------------

export function fetchCompanyPolicy(companyId: number): Promise<{
  policy: CompanyPolicy
  presets: string[]
  entitlement: Entitlement
  companyName: string | null
}> {
  return apiFetch(`/company/${companyId}/policy`)
}

export function updateCompanyPolicy(
  companyId: number,
  changes: Partial<CompanyPolicy> & { preset?: string },
): Promise<{ policy: CompanyPolicy }> {
  return apiFetch(`/company/${companyId}/policy`, { method: 'PUT', body: changes })
}

export function fetchPermissionMatrix(
  companyId: number,
  filters: { search?: string; limit?: number; offset?: number } = {},
): Promise<{
  data: { users: PermissionMatrixUser[]; catalog: Record<string, string[]> }
  meta: Record<string, unknown>
}> {
  const params = new URLSearchParams()
  if (filters.search) params.set('search', filters.search)
  if (filters.limit) params.set('limit', String(filters.limit))
  if (filters.offset) params.set('offset', String(filters.offset))

  return apiFetchWithMeta(`/company/${companyId}/permissions?${params.toString()}`)
}

export function updateUserPermissions(
  companyId: number,
  userUuid: string,
  permissions: Record<string, 'ALLOW' | 'DENY' | 'INHERIT'>,
): Promise<{ userUuid: string; overrides: Record<string, string>; permissions: Record<string, boolean> }> {
  return apiFetch(`/company/${companyId}/permissions/${userUuid}`, { method: 'PUT', body: { permissions } })
}

export function fetchRolePermissions(companyId: number): Promise<{
  roles: Record<string, Record<string, { effect: string; inheritedFromPlatform: boolean }>>
  catalog: Record<string, string[]>
}> {
  return apiFetch(`/company/${companyId}/role-permissions`)
}

export function updateRolePermissions(
  companyId: number,
  roleKey: string,
  permissions: Record<string, 'ALLOW' | 'DENY' | 'INHERIT'>,
): Promise<{ roleKey: string; overrides: Record<string, string> }> {
  return apiFetch(`/company/${companyId}/role-permissions/${roleKey}`, {
    method: 'PUT',
    body: { permissions },
  })
}

function auditQuery(filters: AuditFilters): string {
  const names: Record<string, string> = {
    entityType: 'entity_type',
    entityId: 'entity_id',
    entityLabel: 'entity_label',
    actorUuid: 'actor_uuid',
  }
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && value !== '') params.set(names[key] ?? key, String(value))
  }

  return params.toString()
}

export function fetchAuditTrail(
  companyId: number,
  filters: AuditFilters = {},
): Promise<{ data: AuditEntry[]; meta: Record<string, unknown> }> {
  return apiFetchWithMeta<AuditEntry[]>(`/company/${companyId}/audit?${auditQuery(filters)}`)
}

/** Everything one record (a session, a device, a person's permissions) has been through. */
export function fetchAuditHistory(
  companyId: number,
  entityType: string,
  entityId: string,
  filters: { limit?: number; offset?: number } = {},
): Promise<{ data: AuditEntry[]; meta: Record<string, unknown> }> {
  return apiFetchWithMeta<AuditEntry[]>(
    `/company/${companyId}/audit/entity/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}?${auditQuery(filters)}`,
  )
}

/** The filtered trail as CSV text, ready to hand to the browser as a download. */
export function exportAuditTrail(
  companyId: number,
  filters: AuditFilters = {},
): Promise<{ text: string; partial: boolean }> {
  return apiFetchText(`/company/${companyId}/audit/export?${auditQuery({ ...filters, limit: undefined, offset: undefined })}`)
}

// --- Desktop-agent sign-in (docs/desktop/DEVICE_ENROLMENT.md) --------------
//
// The browser half of device-code sign-in: confirming or declining the code a
// desktop agent is showing, on this person's own already-authenticated
// session. `start` and `poll` are the agent's own calls, made straight from
// the desktop app without a portal credential — this window never makes them.

/**
 * Confirm a computer's sign-in.
 *
 * `companyId` is optional and usually absent: a computer belongs to the
 * person who registered it. Passing one registers it into that organisation
 * as well, which the API still accepts for callers that have a reason to.
 */
export function confirmDesktopSignIn(
  userCode: string,
  options: {
    companyId?: number
    /**
     * This page's AICOUNTLY `auth_token`, handed to the desktop application's
     * embedded portal through a one-time code so it is signed in too
     * (docs/desktop/PORTAL.md). Omitted when there is none.
     */
    portalToken?: string | null
  } = {},
): Promise<{ status: 'confirmed'; deviceLabel: string | null }> {
  const body: Record<string, unknown> = { userCode }
  if (options.companyId !== undefined) body.companyId = options.companyId
  if (options.portalToken) body.portalToken = options.portalToken

  return apiFetch('/desktop-signin/confirm', { method: 'POST', body })
}

/** What a pending desktop sign-in request says about itself, for the person deciding. */
export type PendingDesktopSignIn = {
  deviceLabel: string | null
  operatingSystem: string | null
  architecture: string | null
  requestedIp: string | null
  requestedAt: string | null
  expiresAt: string | null
}

/**
 * Read a pending request before approving it.
 *
 * The flow rests on one human check — "is this request mine?" — and a code that arrives
 * pre-filled in the link cannot answer it, because whoever called `start` chose it. These
 * are the agent's own self-reported details plus the address the request came from, which
 * is the signal that differs when the request is somebody else's.
 */
export function fetchPendingDesktopSignIn(userCode: string): Promise<PendingDesktopSignIn> {
  return apiFetch(`/desktop-signin/pending?userCode=${encodeURIComponent(userCode)}`)
}

export function denyDesktopSignIn(userCode: string): Promise<{ status: 'denied' }> {
  return apiFetch('/desktop-signin/deny', { method: 'POST', body: { userCode } })
}
