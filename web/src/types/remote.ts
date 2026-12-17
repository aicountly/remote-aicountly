/**
 * The API contract, as TypeScript.
 *
 * These types mirror `App\Domain\Support\Presenter` on the backend. They are
 * hand-written rather than generated because the surface is small and stable,
 * and because a hand-written type can carry the constraint a generator loses —
 * `ShareMode` and `DisplaySurface` below are unions, not strings, so a typo in
 * a policy check is a compile error rather than a silently-false condition.
 */

export type ScopeType = 'PERSONAL' | 'COMPANY' | 'AICOUNTLY_SUPPORT';

export type SessionType = 'ASSISTANCE' | 'SUPPORT' | 'INTERNAL' | 'GUEST_VIEW';

export type SessionStatus =
  | 'CREATED'
  | 'WAITING'
  | 'JOIN_REQUESTED'
  | 'CONNECTING'
  | 'ACTIVE'
  | 'PAUSED'
  | 'RECONNECTING'
  | 'ENDED'
  | 'DECLINED'
  | 'EXPIRED'
  | 'FAILED';

export type ShareMode = 'SAFE_SHARE' | 'BROWSER_TAB' | 'APPLICATION_WINDOW' | 'ENTIRE_MONITOR';

/** What `MediaTrackSettings.displaySurface` reports, plus our own "not told". */
export type DisplaySurface = 'browser' | 'window' | 'monitor' | 'unknown';

export type ParticipantRole =
  | 'SHARER'
  | 'VIEWER'
  | 'SUPPORT_TECHNICIAN'
  | 'OBSERVER'
  | 'GUEST'
  /** A person's own desktop app, input-only, serving the screen they share from the browser. */
  | 'CONTROL_COMPANION'
  /** AICOUNTLY customer care, connected from flow.aicountly.org: no Remote account, may ask for control. */
  | 'CUSTOMER_CARE';

export type ParticipantStatus = 'REQUESTED' | 'APPROVED' | 'DENIED' | 'JOINED' | 'LEFT' | 'REMOVED';

export type ConnectionState = 'IDLE' | 'CONNECTING' | 'CONNECTED' | 'INTERRUPTED' | 'CLOSED';

export type ClientType = 'BROWSER' | 'DESKTOP_AGENT' | 'MOBILE';

/**
 * Capability negotiation (§51).
 *
 * The UI is built from this, never from `clientType === 'BROWSER'`. When a
 * desktop agent arrives it reports `remoteControl: true` and the same session
 * screen grows the control it was always able to render.
 */
export interface ParticipantCapabilities {
  screen_share?: boolean;
  screen_view?: boolean;
  remote_control?: boolean;
  unattended_access?: boolean;
  file_transfer?: boolean;
  clipboard_sync?: boolean;
  reboot?: boolean;
}

export interface Participant {
  uuid: string;
  displayName: string;
  role: ParticipantRole;
  clientType: ClientType;
  /**
   * The operating system of a participant that is a computer running the
   * desktop app ("Windows", "macOS"); null or absent for a person in a browser.
   * It decides which keyboard the room talks to — see `keyboardPlatformOf`.
   */
  operatingSystem?: string | null;
  status: ParticipantStatus;
  isHost: boolean;
  isSharing: boolean;
  microphoneEnabled: boolean;
  connectionState: ConnectionState;
  capabilities: ParticipantCapabilities;
  /**
   * Set when this participant *is* a registered machine rather than a person.
   *
   * The UI still renders from `capabilities`, never from this — §51's rule
   * holds. What this is for is saying "AICOUNTLY Remote for Windows on WS-01"
   * instead of a person's name in the participant list.
   */
  deviceUuid: string | null;
  controlState: ControlState;
  clipboardEnabled: boolean;
  controlRequestedAt: string | null;
  controlGrantedAt: string | null;
  requestedAt: string | null;
  joinedAt: string | null;
  leftAt: string | null;
  audit?: { ip: string | null; userAgent: string | null; email: string | null };
}

/**
 * Where a control grant stands, for one participant.
 *
 * `NONE` is not "denied" and `REVOKED` is not "denied" either: the three are
 * different things a person will ask about, and collapsing them would make the
 * session screen unable to say which happened.
 */
export type ControlState = 'NONE' | 'REQUESTED' | 'GRANTED' | 'DENIED' | 'REVOKED';

/** What `GET /sessions/{uuid}/control` answers. */
export interface SessionControlState {
  /**
   * The participant whose machine can be controlled, if any.
   *
   * Null for a browser-to-browser session, because a browser reports
   * `remote_control: false` and there is nothing to control.
   */
  controllableHostUuid: string | null;
  controllerUuid: string | null;
  controllerName: string | null;
  clipboardEnabled: boolean;
  pendingRequests: Array<{
    participantUuid: string;
    displayName: string;
    requestedAt: string | null;
  }>;
  allowRemoteControl: boolean;
  allowClipboardSync: boolean;
  allowDeviceReboot: boolean;
  restrictions: string[];
  /** The session's most recent control-companion link (docs/desktop/CONTROL_COMPANION.md), if any. */
  companion?: CompanionLink | null;
  /** What the sharing browser reported it is sharing. */
  sharedSurface?: SharedSurface;
  /** Why nobody can be controlled right now; null when somebody can. */
  controlBlockedReason?: ControlBlockedReason | null;
  /** Opaque name of the current grant, or null. */
  grantId?: string | null;
}

export type ControlBlockedReason = 'NO_COMPANION' | 'COMPANION_NOT_READY' | 'NOT_SHARING' | 'SURFACE_NOT_MONITOR';

export type CompanionStatus = 'PENDING' | 'JOINED' | 'ACTIVE' | 'DECLINED' | 'ENDED' | 'EXPIRED';

/** A person's own desktop app linked to the screen they share from the browser. */
export interface CompanionLink {
  uuid: string;
  status: CompanionStatus;
  deviceUuid: string | null;
  deviceName: string | null;
  /** The browser participant it serves. */
  linkedParticipantUuid: string | null;
  /** Its own (input-only) participant, once it has joined. */
  participantUuid: string | null;
  monitor: { id: number; name: string; x: number; y: number; width: number; height: number; scale: number } | null;
  monitorMatch: 'AUTO_SINGLE' | 'AUTO_ASPECT' | 'USER' | null;
  /** ACTIVE, and the person it serves is sharing an entire screen right now. */
  ready: boolean;
  endReason: string | null;
  requestedAt: string | null;
  expiresAt: string | null;
  joinedAt: string | null;
  endedAt: string | null;
}

export interface SharedSurface {
  displaySurface: 'browser' | 'window' | 'monitor' | 'unknown' | null;
  width: number | null;
  height: number | null;
  /** False when the browser does not report what it shares (Firefox, Safari). */
  verified: boolean;
}

export interface SessionCapabilities {
  audio: boolean;
  systemAudio: boolean;
  chat: boolean;
  annotation: boolean;
  fileTransfer: boolean;
  recording: boolean;
  externalGuest: boolean;
}

export interface RemoteSession {
  uuid: string;
  displayId: string;
  /** Grouped for reading aloud — `583 194 726`. Null once the session ends. */
  sessionCode: string | null;
  scopeType: ScopeType;
  companyId: number | null;
  companyName: string | null;
  branchId: number | null;
  financialYearId: number | null;
  sessionType: SessionType;
  status: SessionStatus;
  requestedShareMode: ShareMode;
  actualDisplaySurface: DisplaySurface | null;
  sourceProduct: string | null;
  sourceProductLabel: string | null;
  sourceRoute: string | null;
  supportTicketId: string | null;
  issueSummary: string | null;
  ownerName: string | null;
  capabilities: SessionCapabilities;
  maxDurationMinutes: number;
  startedAt: string | null;
  endedAt: string | null;
  expiresAt: string | null;
  createdAt: string | null;
  durationSeconds: number | null;
  endReason: string | null;
  /** How it ended, in plain language. Absent from an API older than this field. */
  outcome?: SessionOutcome;
}

/**
 * How a session ended (docs/remote-2.0/CONTRACTS.md, "How a session ended"). `label` is the wording to show;
 * `code` is for styling. `fault` is true when it dropped or failed, and then `detail` says what is known.
 */
export interface SessionOutcome {
  code:
    | 'IN_PROGRESS'
    | 'ENDED_BY_YOU'
    | 'ENDED_BY_OTHER'
    | 'ENDED_BY_USER'
    | 'CONNECTION_LOST'
    | 'ERROR'
    | 'TIME_LIMIT'
    | 'REQUEST_DECLINED'
    | 'REQUEST_EXPIRED'
    | 'REQUEST_CANCELLED'
    | 'STOPPED_BY_OWNER'
    | 'COMPUTER_REMOVED'
    | 'SUPPORT_CANCELLED'
    | 'NOT_RECORDED';
  label: string;
  fault: boolean;
  detail: string | null;
  /** When it ended. */
  at: string | null;
}

/** What "Connect again" needs: the same computer, asked again through the ordinary connect screens. */
export type SessionReconnect =
  | { kind: 'REMOTE_ID'; remoteId: string; mode: RemoteAccessMode; computerName: string }
  | { kind: 'OWN_COMPUTER'; deviceUuid: string; computerName: string };

/** One address involved in a session, and whose it is (`GET /sessions/{uuid}/addresses`). */
export interface SessionAddress {
  kind: 'PERSON' | 'GUEST' | 'COMPUTER' | 'CONTROL_APP' | 'CUSTOMER_CARE';
  name: string;
  /** For a computer: the person it is registered to. */
  ownerName: string | null;
  isYou: boolean;
  /** A computer registered to the person reading. */
  isYours: boolean;
  /** False for somebody who asked to join and was never in the session. */
  tookPart: boolean;
  /** Null when no address was recorded. */
  ip: string | null;
  /** JOIN: kept when they joined. ACTIVITY: read from the session's security record. */
  source: 'JOIN' | 'ACTIVITY' | null;
}

export interface SessionAddresses {
  sessionUuid: string;
  addresses: SessionAddress[];
  notRecorded: number;
  note: string | null;
}

/** What `GET /sessions/{uuid}` adds on top of the row. */
export interface SessionDetail extends RemoteSession {
  participants: Participant[];
  isHost: boolean;
  me: Participant | null;
  /** Set for the person who connected to a computer, when it can be asked again. */
  reconnect?: SessionReconnect | null;
  waiting?: Participant[];
  invitations?: Invitation[];
  audit?: { createdIp: string | null; createdUserAgent: string | null };
}

export interface Invitation {
  uuid: string;
  invitationType: 'INTERNAL' | 'EXTERNAL_GUEST' | 'SUPPORT';
  inviteeEmail: string | null;
  usedCount: number;
  maxUses: number;
  redeemedAt: string | null;
  revokedAt: string | null;
  expiresAt: string | null;
  createdAt: string | null;
}

/** The one and only time the secret link exists. It is never returned again. */
export interface CreatedInvitation {
  invitation: Invitation;
  url: string;
}

export type PermissionName = string;

/**
 * The resolved answer for one user in one scope. Produced entirely by the
 * backend (§9); the frontend only reads it.
 */
export interface EffectivePolicy {
  remoteEnabled: boolean;
  scopeType: ScopeType;
  companyId: number | null;
  companyName: string | null;
  policyPreset: 'RESTRICTED' | 'SAFE' | 'STANDARD' | 'OPEN' | 'CUSTOM';
  allowSafeShare: boolean;
  allowBrowserTab: boolean;
  allowApplicationWindow: boolean;
  allowEntireMonitor: boolean;
  allowMicrophone: boolean;
  allowSystemAudio: boolean;
  allowTextChat: boolean;
  allowAnnotation: boolean;
  allowFileTransfer: boolean;
  allowExternalGuest: boolean;
  allowInternalSessions: boolean;
  allowAicountlySupport: boolean;
  allowRecording: boolean;
  recordingRequiresConsent: boolean;
  /**
   * Desktop agent capabilities (docs/DESKTOP_AGENT.md).
   *
   * All four are already the intersection of the company switch, the plan
   * entitlement and remote control itself, and all four are false for a
   * browser-only organisation and in PERSONAL scope.
   */
  allowRemoteControl: boolean;
  allowUnattendedAccess: boolean;
  allowClipboardSync: boolean;
  allowDeviceReboot: boolean;
  maxSessionDurationMinutes: number;
  guestLinkExpiryMinutes: number;
  allowedShareModes: ShareMode[];
  permissions: Record<PermissionName, boolean>;
  restrictions: string[];
}

export interface CompanySummary {
  companyId: number;
  name: string;
  isCompanyAdmin: boolean;
  roleKey: string;
  branchId: number | null;
  financialYearId: number | null;
}

export interface LaunchContext {
  companyId: number | null;
  branchId: number | null;
  financialYearId: number | null;
  product: string;
  route: string | null;
  supportTicketId: string | null;
  sourceAgent: string | null;
  issueSummary: string | null;
}

export interface DashboardMetrics {
  activeSessions: number;
  sessionsThisMonth: number;
  averageDurationSeconds: number | null;
  pendingSupportRequests: number;
}

export interface FeatureFlags {
  fileTransfer: boolean;
  recording: boolean;
  externalGuest: boolean;
  safeShare: boolean;
  microphone: boolean;
  multiViewer: boolean;
  /**
   * AICOUNTLY Remote for Windows is offered (`remote.allowDesktopAgent`): where
   * the web needs the app it links to the download rather than saying it is
   * coming soon. Absent from an older API, which counts as off.
   */
  desktopAgent?: boolean;
  fileTransferMaxBytes: number;
}

export interface Bootstrap {
  user: {
    uuid: string;
    displayName: string;
    email: string | null;
    isSupportAgent: boolean;
  };
  companies: CompanySummary[];
  activeScope: { scopeType: ScopeType; companyId: number | null };
  launchContext: LaunchContext | null;
  policy: EffectivePolicy;
  metrics: DashboardMetrics;
  recentSessions: RemoteSession[];
  features: FeatureFlags;
  realtime: { signallingConfigured: boolean; relayAvailable: boolean };
  /**
   * Remote's own two-step verification, as it stands for this browser. With it
   * on and this browser not yet verified, the rest of this bootstrap is
   * deliberately empty of the person's data, and the web asks for a code.
   */
  twoStep?: TwoStepSummary;
}

export interface TwoStepSummary {
  enabled: boolean;
  sessionVerified: boolean;
  verifiedUntil: string | null;
  /** True when the whole account waits for the code; otherwise only unattended access asks for it. */
  wholeAccount?: boolean;
  /**
   * True only on a deployment that refuses unattended access until two-step
   * verification is on. False (the default since 2.3.0): it is optional and
   * only recommended; somebody who turned it on is still asked for the code.
   */
  requiredForUnattended?: boolean;
}

// --- Connection check (Remote 2.3.0) -------------------------------------------

export type ConnectionGrade = 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR' | 'FAILED'
export type RelayTransport = 'udp' | 'tcp' | 'tls'

/** One relay region in `POST /connection-check/ice`. */
export interface ConnectionCheckNode {
  id: string
  label: string
  region: string
  status: string
  /** The server's own probe of the node: up, degraded, failing, down, stale or unknown. */
  health: string
  /** The node a session from here would be offered first. */
  preferred: boolean
  stunUrls: string[]
  iceServers: Array<{ urls: string[]; username: string; credential: string }>
}

export interface ConnectionCheckGrant {
  contract: string
  issuedAt: string
  expiresAt: string
  expiresIn: number
  nodes: ConnectionCheckNode[]
}

/** What the app measured to one relay region. Every figure is null when it could not be measured. */
export interface ConnectionCheckNodeResult {
  id: string
  reachable: boolean
  transport: RelayTransport | null
  grade: ConnectionGrade
  /** Time to connect through the relay. */
  setupMs: number | null
  /** Round trip between this computer and the relay. */
  rttMs: number | null
  jitterMs: number | null
  lossPct: number | null
  /** Speed through the relay, received and sent. */
  downKbps: number | null
  upKbps: number | null
}

export interface ConnectionCheckSubmission {
  platform: 'web' | 'desktop-windows' | 'desktop-mac' | 'desktop'
  appVersion: string | null
  grade: ConnectionGrade
  preferredNode: string | null
  nodes: ConnectionCheckNodeResult[]
}

export interface ConnectionCheckRecord extends ConnectionCheckSubmission {
  uuid: string
  createdAt: string | null
}

/** `GET /me/two-step`. */
export interface TwoStepStatus extends TwoStepSummary {
  /** Started, and waiting for a first code to confirm it. */
  pending: boolean;
  /** False only on a server with no key to protect a secret with. */
  available: boolean;
  confirmedAt: string | null;
  recoveryCodesLeft: number;
  verifiedAt: string | null;
  lockedUntil: string | null;
}

/** `POST /me/two-step/enrol` — shown once, while turning it on. */
export interface TwoStepEnrolment {
  secret: string;
  otpauthUri: string;
}

export interface TwoStepVerification {
  verificationToken: string;
  verifiedAt: string;
  verifiedUntil: string;
}

export interface TwoStepConfirmation extends TwoStepVerification {
  /** Ten one-time codes, shown once. */
  recoveryCodes: string[];
}

export type TwoStepProof = { code: string } | { recoveryCode: string };

export interface SessionEvent {
  eventType: string;
  actorType: 'USER' | 'GUEST' | 'SUPPORT' | 'SYSTEM';
  actorName: string | null;
  metadata: Record<string, unknown>;
  occurredAt: string | null;
}

export interface AuditEntry {
  uuid: string;
  event: string;
  actorType: string;
  actorName: string | null;
  actorUuid: string | null;
  companyId: number | null;
  severity: 'info' | 'material' | 'security';
  summary: string;
  entityType: string | null;
  entityId: string | null;
  entityLabel: string | null;
  requestId: string | null;
  sessionUuid: string | null;
  sourceProduct: string | null;
  ip: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown>;
  createdAt: string | null;
}

/** One field of an audited update: what it was and what it became. */
export interface AuditChange {
  field: string;
  label: string;
  old: unknown;
  new: unknown;
}

export interface AuditFilters {
  event?: string;
  severity?: string;
  entityType?: string;
  entityId?: string;
  entityLabel?: string;
  actorUuid?: string;
  q?: string;
  from?: string;
  to?: string;
  sessionUuid?: string;
  limit?: number;
  offset?: number;
}

export interface ChatMessage {
  uuid: string;
  authorName: string;
  messageType: 'USER' | 'SYSTEM';
  body: string;
  createdAt: string | null;
}

/**
 * The ledger row for one file (§36).
 *
 * Note what is *not* here: the file. These endpoints record who offered what to
 * whom and how it ended; the bytes go peer-to-peer over the data channel and
 * never reach the server.
 */
export type FileTransferStatus =
  | 'OFFERED'
  | 'ACCEPTED'
  | 'DECLINED'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface FileTransferParty {
  uuid: string | null;
  name: string | null;
}

export interface FileTransfer {
  uuid: string;
  fileName: string;
  fileSize: number;
  mimeType: string | null;
  status: FileTransferStatus;
  bytesTransferred: number;
  /** 0–100, computed by the server so every screen shows the same number. */
  progress: number;
  errorCode: string | null;
  from: FileTransferParty;
  to: FileTransferParty;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string | null;
}

/**
 * A registered device (§52).
 *
 * What is deliberately absent: the public key. An administrator comparing a
 * device with what its agent shows needs the fingerprint, not the key.
 */
export interface RemoteDevice {
  uuid: string;
  /** Remote 2.0: the computer's permanent Remote ID, grouped "482 719 603". Absent from older APIs. */
  remoteId?: string | null;
  /** Bumped by every rename; sent back so a rename never overwrites a newer one. */
  nameVersion?: number;
  deviceName: string;
  deviceType: 'DESKTOP' | 'LAPTOP' | 'SERVER' | 'MOBILE';
  companyId: number | null;
  operatingSystem: string | null;
  osVersion: string | null;
  architecture: string | null;
  hostname: string | null;
  agentVersion: string | null;
  status: 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  /** Reachable right now — the stored state *and* a recent heartbeat. */
  online: boolean;
  presenceState: 'ONLINE' | 'OFFLINE';
  capabilities: ParticipantCapabilities;
  keyAlgorithm: string;
  /** Grouped for a person to compare with what the agent displays. */
  keyFingerprint: string | null;
  ownerName: string | null;
  enrolledByName: string | null;
  unattendedAccessEnabled: boolean;
  unattendedEnabledAt: string | null;
  unattendedLastUsedAt: string | null;
  /** How many people wait for unattended access, and how many others have it. In lists only. */
  unattendedWaiting?: number;
  unattendedPeople?: number;
  lastSeenAt: string | null;
  lastAuthenticatedAt: string | null;
  revokedAt: string | null;
  createdAt: string | null;
  audit?: { lastIp: string | null };
}

/** Unattended access to somebody else's computer, as the person who asked for it sees it. */
export interface UnattendedAccessHeld {
  uuid: string;
  remoteId: string | null;
  state: 'WAITING' | 'ACTIVE' | 'EXPIRED' | 'DECLINED' | 'ENDED';
  /** An answer is awaited: to the first request, or to a renewal while the access still works. */
  waiting: boolean;
  everAccepted: boolean;
  requestedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

/** Somebody who asked for unattended access to a computer, or has it, as its owner sees them. */
export interface UnattendedPerson {
  uuid: string;
  name: string;
  email: string | null;
  active: boolean;
  waiting: boolean;
  requestedAt: string | null;
  acceptedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

/** One session a computer took part in, for its history. */
export interface DeviceHistorySession {
  uuid: string;
  displayId: string;
  accessMode: 'ATTENDED' | 'UNATTENDED';
  /** How the computer took part: as the screen being shared, or as a control companion. */
  role: 'HOST' | 'COMPANION';
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  /** The other people in it, by display name. */
  peers: string[];
  /** Whether anybody controlled it at any point. */
  controlled: boolean;
}

/** Something that happened to a computer: registered, signed out, unattended access on or off. */
export interface DeviceHistoryEvent {
  event: string;
  at: string | null;
  summary: string;
  actorName: string | null;
}

/** `GET /devices/{uuid}/history`. */
export interface DeviceHistory {
  sessions: DeviceHistorySession[];
  events: DeviceHistoryEvent[];
}

/** What `GET /devices` answers, and what the caller may do with it. */
export interface DeviceListing {
  devices: RemoteDevice[];
  canEnrol: boolean;
  canManage: boolean;
  canConnectUnattended: boolean;
  policy: {
    allowRemoteControl: boolean;
    allowUnattendedAccess: boolean;
    allowClipboardSync: boolean;
    allowDeviceReboot: boolean;
    restrictions: string[];
  };
}

export type SupportRequestStatus =
  | 'PENDING'
  | 'ACCEPTED'
  | 'DECLINED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'COMPLETED';

export interface SupportRequest {
  uuid: string;
  status: SupportRequestStatus;
  priority: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
  requesterName: string;
  companyId: number | null;
  companyName: string | null;
  sourceProduct: string | null;
  sourceProductLabel: string | null;
  sourceRoute: string | null;
  supportTicketId: string | null;
  issueSummary: string | null;
  requestedShareMode: ShareMode;
  sessionUuid: string | null;
  sessionDisplayId: string | null;
  sessionStatus: SessionStatus | null;
  acceptedAt: string | null;
  expiresAt: string | null;
  createdAt: string | null;
}

export interface CompanyPolicy {
  companyId: number;
  policyPreset: EffectivePolicy['policyPreset'];
  remoteEnabled: boolean;
  allowSafeShare: boolean;
  allowBrowserTab: boolean;
  allowApplicationWindow: boolean;
  allowEntireMonitor: boolean;
  allowMicrophone: boolean;
  allowSystemAudio: boolean;
  allowTextChat: boolean;
  allowAnnotation: boolean;
  allowFileTransfer: boolean;
  allowExternalGuest: boolean;
  allowInternalSessions: boolean;
  allowAicountlySupport: boolean;
  allowRecording: boolean;
  recordingRequiresConsent: boolean;
  maxSessionDurationMinutes: number;
  guestLinkExpiryMinutes: number;
  updatedAt: string | null;
}

export interface Entitlement {
  planCode: string;
  maxMonthlySessions: number | null;
  maxSessionDurationMinutes: number | null;
  externalGuests: boolean;
  recording: boolean;
  fileTransfer: boolean;
  advancedAudit: boolean;
  desktopDevices: boolean;
  unattendedAccess: boolean;
}

export interface PermissionMatrixUser {
  userUuid: string;
  displayName: string;
  email: string | null;
  roleKey: string;
  isCompanyAdmin: boolean;
  permissions: Record<PermissionName, boolean>;
  overrides: Record<PermissionName, 'ALLOW' | 'DENY'>;
}

export interface SignallingCredentials {
  token: string;
  url: string;
  room: string;
  expiresAt: string;
  participantUuid: string;
  role: ParticipantRole;
  /** The relay credentials to connect with. Absent from the answer to a renewal, which is the token alone. */
  iceServers?: RTCIceServer[];
  /** False when no TURN is configured — the UI says so instead of hanging. Absent from a renewal. */
  relayAvailable?: boolean;
  /** The whole aicountly.ice/1 grant: expiry, refresh time, relay nodes. Absent from older APIs. */
  ice?: unknown;
}

/** The permission names the frontend actually gates on. */
export const PERMISSIONS = {
  ACCESS: 'remote.access',
  SESSION_CREATE: 'remote.session.create',
  SESSION_JOIN: 'remote.session.join',
  SESSION_END: 'remote.session.end',
  SCREEN_SHARE: 'remote.screen.share',
  SCREEN_VIEW: 'remote.screen.view',
  SAFE_SHARE: 'remote.safe_share',
  BROWSER_TAB_SHARE: 'remote.browser_tab.share',
  WINDOW_SHARE: 'remote.window.share',
  MONITOR_SHARE: 'remote.monitor.share',
  MICROPHONE_SHARE: 'remote.microphone.share',
  SYSTEM_AUDIO_SHARE: 'remote.system_audio.share',
  CHAT_USE: 'remote.chat.use',
  ANNOTATION_USE: 'remote.annotation.use',
  FILE_SEND: 'remote.file.send',
  FILE_RECEIVE: 'remote.file.receive',
  SUPPORT_REQUEST: 'remote.support.request',
  SUPPORT_ACCEPT: 'remote.support.accept',
  EXTERNAL_INVITE: 'remote.external.invite',
  RECORDING_START: 'remote.recording.start',
  RECORDING_VIEW: 'remote.recording.view',
  SESSION_HISTORY_OWN: 'remote.session.history.own',
  SESSION_HISTORY_COMPANY: 'remote.session.history.company',
  AUDIT_VIEW: 'remote.audit.view',
  POLICY_VIEW: 'remote.policy.view',
  POLICY_MANAGE: 'remote.policy.manage',
  // Desktop agents. Every one defaults off, and the capability mask is applied
  // after every role and user grant — see EffectivePolicyResolver.
  CONTROL_REQUEST: 'remote.control.request',
  CONTROL_ACCEPT: 'remote.control.accept',
  DEVICE_ENROL: 'remote.device.enrol',
  DEVICE_MANAGE: 'remote.device.manage',
  UNATTENDED_ACCESS: 'remote.unattended.access',
} as const;

export type PermissionKey = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

// --- Remote 2.0: connect by Remote ID, favourites (docs/remote-2.0/CONTRACTS.md) ---

export type RemoteAccessMode = 'VIEW' | 'CONTROL';

/** `POST /v1/remote/connect`: a request the computer's owner answers on its screen. */
export interface RemoteAccessRequest {
  session: RemoteSession & {
    accessMode?: 'ATTENDED' | 'UNATTENDED' | 'REQUEST';
    hostDecision?: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED' | null;
    requestMethod?: 'APPROVAL' | 'TEMPORARY_PASSWORD' | 'UNATTENDED_PASSWORD' | 'UNATTENDED_GRANT' | null;
    requestExpiresAt?: string | null;
  };
  participant: Participant | null;
  /** Whether control can be granted at all; the person at the computer still decides. */
  controlAvailable: boolean;
  deviceInvite: { token: string; url: string; room: string; expiresAt: string; sessionUuid: string } | null;
}

/** A Remote ID saved by this account. Presence is shown only for the account's own computers. */
export interface RemoteFavourite {
  uuid: string;
  remoteId: string;
  label: string | null;
  pinned: boolean;
  /** The person's own note that nobody is at that computer, so Connect puts unattended access first. */
  unattended?: boolean;
  ownComputer: boolean;
  presence: 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
  deviceName: string | null;
  operatingSystem: string | null;
  unattendedAccessEnabled: boolean;
  deviceUuid: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/**
 * One of the person's AICOUNTLY Contacts, as Remote shows it. The contacts are the Contacts app's own;
 * Remote stores none. `remoteUser`: somebody on AICOUNTLY Remote this person has had a session with.
 */
export interface RemoteContact {
  id: string;
  displayName: string;
  organisationName: string | null;
  emails: string[];
  phones: string[];
  remoteUser: boolean;
}

/**
 * A contact's card: the list's fields, the note, and the `version` an edit sends back so that a
 * change made somewhere else meanwhile is refused and not overwritten.
 */
export interface RemoteContactCard extends RemoteContact {
  note: string | null;
  version: number | null;
}

/** What an edit may change. Only the keys present change; an empty organisation or note clears it. */
export interface RemoteContactChange {
  displayName?: string;
  organisationName?: string | null;
  emails?: string[];
  phones?: string[];
  note?: string | null;
  expectedVersion?: number;
}

export interface RemoteContactPage {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
}

/** A contact's computer that can be asked. `available`: switched on and taking requests. */
export interface RemoteContactComputer {
  remoteId: string;
  name: string;
  operatingSystem: string | null;
  online: boolean;
  acceptingRequests: boolean;
  available: boolean;
}

/**
 * A contact's computers. Empty with `NO_SHARED_SESSION` until the two people have had a session
 * together (ask them for their Remote ID); `YOURSELF` for the person's own card.
 */
export interface RemoteContactComputers {
  computers: RemoteContactComputer[];
  reason: 'NO_SHARED_SESSION' | 'YOURSELF' | null;
  /** The ones this person took off their own list. Still the contact's computers; they can be put back. */
  removed: RemoteContactComputer[];
}
