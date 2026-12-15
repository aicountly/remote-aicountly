import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import {
  ArrowLeft,
  ArrowUpRight,
  Highlighter,
  Info,
  MessageSquare,
  Mic,
  MicOff,
  MonitorUp,
  MousePointer2,
  MousePointerClick,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Shield,
  Square,
  StopCircle,
  UserPlus,
  Users,
} from 'lucide-react'

import { useRemote } from '../../app/RemoteProvider'
import { useRemoteSession } from './useRemoteSession'
import { useContactsSyncAfterSession } from '../contacts/useContactsSyncAfterSession'
import type { AnnotationTool } from './SessionStage'
import SessionStage from './SessionStage'
import SessionSidePanel from './SessionSidePanel'
import ConsentDialog from './ConsentDialog'
import { controlPhase } from './ControlPanel'
import SessionEnded from './SessionEnded'
import ConnectionIndicator from './ConnectionIndicator'
import { proposedShareMode } from './proposedShareMode'
import SessionCodeBadge from './SessionCodeBadge'
import RestrictionNotice from '../../components/ui/RestrictionNotice'
import { RemoteApiError } from '../../services/api/client'
import { RemoteCaptureError } from '../../services/webrtc/screenCapture'
import { PERMISSIONS } from '../../types/remote'
import { describeScope, formatClock } from '../../utils/format'
import { getGuestToken } from '../../services/api/client'

/**
 * The live session workspace (§33).
 *
 * Full screen, dark, with the shared screen as the only thing that matters and
 * every control secondary to it. The toolbar shows exactly the tools this
 * person may use — browser capability ∧ company policy ∧ role ∧ user permission
 * ∧ session capability (§87) — so a disabled button is never a surprise.
 */
/**
 * Used only for a guest, who never calls `/bootstrap` and so has no feature
 * flags of their own. It matches the backend default; the server is what
 * actually enforces the ceiling, so being wrong here costs a clearer error
 * message, not a bypass.
 */
const DEFAULT_FILE_MAX_BYTES = 25 * 1024 * 1024

/**
 * Whether the side panel sits under the picture instead of beside it (a phone, a narrow window:
 * the same width the stylesheet stacks at). There the People panel, open by default, took nearly
 * half the screen from the picture somebody came to look at; it starts closed.
 */
function stacksUnderPicture(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 900px)').matches
}

export default function SessionRoomPage() {
  const { uuid = '' } = useParams()
  const navigate = useNavigate()
  const { policy, can, capabilities, bootstrap } = useRemote()

  const isGuest = Boolean(getGuestToken())

  const {
    session,
    loading,
    error,
    ended,
    messages,
    live,
    shareIntent,
    control,
    controlBusy,
    controlNotice,
    controllableHost,
    isControlling,
    controlPaused,
    myControlState,
    controlledPlatform,
    monitors,
    activeMonitorId,
    actions,
  } = useRemoteSession({
    sessionUuid: uuid,
    policy,
    guestParticipantUuid: isGuest ? readGuestParticipantUuid() : null,
  })

  const [panel, setPanel] = useState<
    'participants' | 'chat' | 'files' | 'control' | 'invite' | 'details' | 'security' | null
  >(() => (stacksUnderPicture() ? null : 'participants'))
  const [annotationTool, setAnnotationTool] = useState<AnnotationTool>('none')
  const [pointerOn, setPointerOn] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [actionError, setActionError] = useState<RemoteApiError | null>(null)
  // While the stage is full screen it shows the status line and the banners itself (SessionStage), because the
  // browser shows nothing else then — so they are not drawn up here as well.
  const [stageFullscreen, setStageFullscreen] = useState(false)

  // End, Pause, Resume, Allow and Decline: a refusal or a failure to reach the API is said, not swallowed — the
  // person would otherwise believe the session paused, or somebody was admitted, when nothing happened.
  const attempt = (action: () => Promise<unknown>, fallback: string): Promise<void> => {
    setActionError(null)

    return action().then(
      () => undefined,
      (err: unknown) => setActionError(err instanceof RemoteApiError ? err : new RemoteApiError('UNKNOWN', fallback, 0)),
    )
  }

  // A visible clock is part of trusting a screen-sharing session: it says how
  // long this has been going on without anyone having to remember.
  useEffect(() => {
    if (!session?.startedAt) return

    const started = new Date(session.startedAt).getTime()
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - started) / 1000)))

    tick()
    const timer = setInterval(tick, 1000)

    return () => clearInterval(timer)
  }, [session?.startedAt])

  // The other signed-in person in a session that has started is added to this person's AICOUNTLY
  // Contacts, once. A guest has no account and no contacts.
  useContactsSyncAfterSession(!isGuest && Boolean(session?.startedAt))

  // Leaving the page must not leave a capture running. `pagehide` fires in
  // cases `beforeunload` does not, including a mobile tab being discarded.
  // `true`: the page is going, so the capture stops first and the API is told
  // with a request that outlives the page (useRemoteSession `leave`).
  useEffect(() => {
    const onHide = () => void actions.leave(true)
    window.addEventListener('pagehide', onHide)

    return () => window.removeEventListener('pagehide', onHide)
  }, [actions])

  // --- Things waiting on this person ---------------------------------------
  //
  // Somebody asking to control this person's computer, or to join their
  // session, is a decision waiting on them — and they are very often not
  // looking at this tab: they shared their screen and went back to whatever
  // they need help with. A badge with a "1" on a toolbar button was the whole
  // of the notification. The control panel now opens by itself with the
  // question in it, the room says it in a strip above the picture, and the
  // tab's title says it for as long as it is waiting, which is what shows in
  // the tab strip and the taskbar when the tab is not in front.

  const answersControl = !isGuest && (session?.isHost ?? false) && can(PERMISSIONS.CONTROL_ACCEPT)
  // Never this person's own request: whoever connects to a computer with nobody at it owns that
  // session, and asking again after stopping would otherwise be shown to them as a question to answer.
  const askingControl = answersControl
    ? (control?.pendingRequests ?? []).filter((request) => request.participantUuid !== session?.me?.uuid)
    : []
  const askingControlKey = askingControl.map((request) => request.participantUuid).join(',')
  const askingToJoin = session?.isHost ? (session.waiting ?? []) : []

  useEffect(() => {
    if (askingControlKey) setPanel('control')
  }, [askingControlKey])

  const waitingTitle =
    askingControl.length > 0
      ? `${askingControl[0].displayName} is asking to control this computer`
      : askingToJoin.length > 0
        ? `${askingToJoin[0].displayName} wants to join`
        : null

  useEffect(() => {
    if (!waitingTitle) return

    const original = document.title
    document.title = `● ${waitingTitle} — AICOUNTLY Remote`

    return () => {
      document.title = original
    }
  }, [waitingTitle])

  // How long the session has left, once that is little. A session has a time limit, and at the
  // limit it simply ended — "Remote session ended" in the middle of whatever was being done, with
  // no warning to either person.
  const minutesLeft = useMinutesLeft(session?.expiresAt ?? null)

  // "End" pressed by somebody who did not start the session ends it for everybody in it, so it is
  // asked twice.
  const [confirmingEnd, setConfirmingEnd] = useState(false)

  if (loading) {
    return (
      <div className="room room--loading" aria-busy="true">
        <p className="room__loading-text">Opening secure session…</p>
      </div>
    )
  }

  if (error && !session) {
    return (
      <div className="room room--message">
        <div className="room__message-card">
          <RestrictionNotice
            error={error}
            action={
              <button type="button" className="btn btn--secondary" onClick={() => navigate('/')}>
                Back to Remote
              </button>
            }
          />
        </div>
      </div>
    )
  }

  if (!session) return null

  if (ended || ['ENDED', 'EXPIRED', 'DECLINED', 'FAILED'].includes(session.status)) {
    return <SessionEnded session={session} isGuest={isGuest} />
  }

  const me = session.me
  const awaitingApproval = me?.status === 'REQUESTED'
  // Whoever is at the computer in this session, for sentences about them.
  const hostName =
    session.participants.find((participant) => participant.isHost && participant.uuid !== me?.uuid)?.displayName ??
    'the person at the computer'

  // Everything the toolbar can offer, gated once here rather than per button.
  const isSharing = live?.isSharing ?? false
  const canShare =
    session.isHost &&
    capabilities.screenCapture &&
    can(PERMISSIONS.SCREEN_SHARE) &&
    (policy?.allowedShareModes.length ?? 0) > 0
  const canChat = session.capabilities.chat && (isGuest || can(PERMISSIONS.CHAT_USE))
  const canAnnotate = session.capabilities.annotation && (isGuest || can(PERMISSIONS.ANNOTATION_USE))
  const canUseMicrophone =
    session.capabilities.audio && capabilities.microphone && (isGuest || can(PERMISSIONS.MICROPHONE_SHARE))

  // File transfer needs all of: this browser, the session it was created with,
  // the organisation's policy and this person's own permission (§87). A guest
  // has no AICOUNTLY policy of their own, so the session's switch is what
  // governs them — and the server holds them to exactly that, no wider.
  const canSendFiles =
    session.capabilities.fileTransfer && capabilities.dataChannel && (isGuest || can(PERMISSIONS.FILE_SEND))
  const canReceiveFiles =
    session.capabilities.fileTransfer && capabilities.dataChannel && (isGuest || can(PERMISSIONS.FILE_RECEIVE))
  const canUseFiles = canSendFiles || canReceiveFiles

  // A file waiting for an answer is the one thing in this panel that is
  // time-sensitive, so it gets a badge on the closed toolbar.
  const pendingFiles = (live?.transfers ?? []).filter(
    (transfer) => transfer.direction === 'incoming' && transfer.phase === 'offered',
  ).length

  // Only the host invites, and a guest never does. External invitations need
  // both the organisation's permission and this user's (§23).
  const canInvite = session.isHost && !isGuest
  const canInviteExternal =
    canInvite && session.capabilities.externalGuest && can(PERMISSIONS.EXTERNAL_INVITE)

  // Remote control (§18, §19, §51). Three separate facts, in this order:
  //
  //   1. is there a machine here that *can* be controlled — from the peer's
  //      negotiated capabilities, never from its client type;
  //   2. does the organisation allow it — the server's effective policy;
  //   3. may this person ask, or answer.
  //
  // A guest is excluded: control belongs to somebody with an AICOUNTLY identity,
  // an organisation and an audit trail behind them, and the API refuses a guest
  // token for these routes. The exception is AICOUNTLY customer care from Flow
  // (role CUSTOMER_CARE), who may ask; the person at the computer still decides.
  // A control companion (docs/desktop/CONTROL_COMPANION.md) serving *my* screen
  // is not something I request control of: I am the person who grants it.
  const myCompanion = control?.companion != null && control.companion.linkedParticipantUuid === me?.uuid
  const hasControllableHost =
    !myCompanion && (controllableHost !== null || (control?.controllableHostUuid ?? null) !== null)
  const controlAllowedByPolicy = control?.allowRemoteControl === true
  // AICOUNTLY customer care joins from Flow as a guest and may ask; any other guest may not. Either way the
  // person at the computer decides.
  const isCustomerCare = isGuest && me?.role === 'CUSTOMER_CARE'
  const canRequestControl = isGuest ? isCustomerCare : can(PERMISSIONS.CONTROL_REQUEST)
  const canAnswerControl = !isGuest && session.isHost && can(PERMISSIONS.CONTROL_ACCEPT)
  // Requests this person can answer. Their own is not one: it used to put a "1" on their own button.
  const pendingControl = askingControl.length

  // The sharer may enable control from their own computer when nothing else in
  // the session can be controlled (a browser shares, not an agent).
  const canEnableCompanion =
    canAnswerControl &&
    controlAllowedByPolicy &&
    (myCompanion || (control?.controllableHostUuid ?? null) === null)

  const phase = controlPhase({
    hasControllableHost,
    allowedByPolicy: controlAllowedByPolicy,
    hasPermission: canRequestControl,
    controlState: myControlState,
    isControlling,
  })

  // The toolbar entry appears when there is something real behind it: a machine
  // this person may ask to control, or a request this person may answer.
  // Never otherwise — §19's rule that a browser host offers no control button.
  const showControlTool =
    (!isGuest || isCustomerCare) &&
    controlAllowedByPolicy &&
    ((hasControllableHost && canRequestControl) || (canAnswerControl && pendingControl > 0) || canEnableCompanion)

  const waiting = session.waiting ?? []

  // The status line and the banners are drawn in one of two places: up here, or on the stage while it is full screen
  // (SessionStage). Never both, and never neither.
  const status = (
    <>
      <ConnectionIndicator live={live} sessionStatus={session.status} onReconnect={actions.reconnect} />
      {session.startedAt ? (
        <span className="room__clock mono" aria-label="Session duration">
          {formatClock(elapsed)}
        </span>
      ) : null}
    </>
  )

  const banners = (
    <>
      {/* The persistent sharing indicator (§30). It is deliberately impossible
          to miss and always carries the stop control. */}
      {isSharing ? (
        <div className="room__sharing-banner" role="status">
          <span className="room__sharing-dot" aria-hidden="true" />
          <span>
            <strong>You’re sharing</strong>
            {session.actualDisplaySurface ? ` · ${surfaceLabel(session.actualDisplaySurface)}` : ''}
            {session.companyName ? ` · ${session.companyName}` : ''}
          </span>
          <button type="button" className="btn btn--danger btn--sm" onClick={() => void actions.stopShare()}>
            <StopCircle size={15} aria-hidden="true" />
            Stop sharing
          </button>
        </div>
      ) : null}

      {/* The persistent control indicator (§18). It is on screen for as long as
          input is flowing, it names the machine, and it carries the stop
          control — which works locally and does not need the other end to
          agree. There is no way to run a control session without it. */}
      {isControlling ? (
        <div className="room__control-banner" role="status">
          <span className="room__control-dot" aria-hidden="true" />
          <span>
            <strong>You’re controlling</strong>
            {controllableHost?.name ? ` ${controllableHost.name}` : ' this computer'}
            {control?.clipboardEnabled ? ' · clipboard shared' : ''}
            {controlPaused ? ' · paused while someone uses it' : ''}
          </span>
          <button
            type="button"
            className="btn btn--danger btn--sm"
            onClick={() => void actions.stopControl()}
            disabled={controlBusy}
          >
            <StopCircle size={15} aria-hidden="true" />
            Stop controlling
          </button>
        </div>
      ) : control?.controllerUuid && control.controllerUuid !== me?.uuid ? (
        <div className="room__control-banner room__control-banner--observed" role="status">
          <span className="room__control-dot" aria-hidden="true" />
          <span>
            <strong>{control.controllerName ?? 'Someone'}</strong> is controlling this computer
            {control.clipboardEnabled ? ' · clipboard shared' : ''}
          </span>
          {canAnswerControl ? (
            <button
              type="button"
              className="btn btn--danger btn--sm"
              onClick={() => void actions.stopControl(control.controllerUuid ?? undefined)}
              disabled={controlBusy}
            >
              <StopCircle size={15} aria-hidden="true" />
              Stop control
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  )

  // Everything here that needs this person to look or to answer, one key each. Full screen hides the room around
  // the stage, so a key that was not there before takes the stage out of it (SessionStage): it never hides somebody
  // waiting to be admitted, a request for control, the answer to one's own request, the share consent, or a notice
  // saying why something stopped.
  const attention = [
    ...(session.isHost ? waiting.map((participant) => `waiting:${participant.uuid}`) : []),
    ...(canAnswerControl
      ? (control?.pendingRequests ?? []).map((request) => `control-request:${request.participantUuid}`)
      : []),
    ...(myControlState === 'DENIED' ? ['control-declined'] : []),
    ...(minutesLeft !== null ? ['ending-soon'] : []),
    ...(shareIntent.phase !== 'idle' ? [`share:${shareIntent.phase}`] : []),
    ...(session.status === 'PAUSED' ? ['paused'] : []),
    ...(controlNotice ? [`notice:${controlNotice}`] : []),
    ...(actionError ? [`error:${actionError.message}`] : []),
  ]

  return (
    <div className="room">
      <header className="room__header">
        <div className="room__identity">
          <button
            type="button"
            className="btn btn--ghost btn--sm room__back"
            onClick={() => {
              void actions.leave()
              navigate(isGuest ? '/' : '/sessions')
            }}
            aria-label="Leave session"
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </button>

          <div className="room__identity-text">
            <div className="room__title-row">
              <span className="room__display-id mono">{session.displayId}</span>
              <span className="room__secure">
                <Shield size={12} aria-hidden="true" />
                Secure
              </span>
              {session.sessionCode ? <SessionCodeBadge code={session.sessionCode} /> : null}
            </div>
            <p className="room__context truncate">
              {describeScope(session.scopeType, session.companyName)}
              {session.sourceProductLabel ? ` · ${session.sourceProductLabel}` : ''}
            </p>
          </div>
        </div>

        <div className="room__status">{stageFullscreen ? null : status}</div>

        <div className="room__header-actions">
          {session.isHost ? (
            session.status === 'PAUSED' ? (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => void attempt(actions.resume, 'The session could not be resumed. Try again.')}
              >
                <Play size={15} aria-hidden="true" />
                Resume
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--ghost btn--sm room__ghost"
                onClick={() => void attempt(actions.pause, 'The session could not be paused. Try again.')}
              >
                <Pause size={15} aria-hidden="true" />
                Pause
              </button>
            )
          ) : null}

          {isGuest || awaitingApproval ? (
            // A guest cannot end somebody else's session — the API refuses a guest token there — and
            // neither can somebody who has not been let in yet: for both, the button that always
            // failed is the one that works, which is leaving.
            <button
              type="button"
              className="btn btn--danger btn--sm"
              onClick={() => {
                void actions.leave()
                navigate(isGuest ? '/' : '/sessions')
              }}
            >
              Leave
            </button>
          ) : session.isHost ? (
            <button
              type="button"
              className="btn btn--danger btn--sm"
              // Sharing has already stopped here whatever the answer (useRemoteSession `end`); a refusal or a
              // network failure is said, not swallowed, so the person knows the session itself is still open.
              onClick={() => void attempt(actions.end, 'The session could not be ended. Try again.')}
            >
              End
            </button>
          ) : confirmingEnd ? (
            // Somebody who joined: ending ends it for the person they are helping too, so it is asked.
            <>
              <span className="room__confirm">End it for everyone?</span>
              <button
                type="button"
                className="btn btn--danger btn--sm"
                onClick={() => {
                  setConfirmingEnd(false)
                  void attempt(actions.end, 'The session could not be ended. Try again.')
                }}
              >
                End session
              </button>
              <button type="button" className="btn btn--ghost btn--sm room__ghost" onClick={() => setConfirmingEnd(false)}>
                Cancel
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  void actions.leave()
                  navigate('/sessions')
                }}
              >
                Leave
              </button>
              <button type="button" className="btn btn--danger btn--sm" onClick={() => setConfirmingEnd(true)}>
                End
              </button>
            </>
          )}
        </div>
      </header>

      {/* On the stage instead while it is full screen — the only place anything is shown then — and never both. */}
      {stageFullscreen ? null : banners}

      {session.status === 'PAUSED' ? (
        <div className="room__notice" role="status">
          This session is paused. Nothing is being shared.
        </div>
      ) : null}

      {awaitingApproval ? (
        <div className="room__notice room__notice--waiting" role="status">
          Waiting for the host to admit you to this session.
        </div>
      ) : null}

      {/* The time limit, while there is still time to say goodbye or start another. */}
      {minutesLeft !== null ? (
        <div className="room__notice room__notice--ending" role="status">
          This session reaches its time limit in {minutesLeft <= 1 ? 'under a minute' : `${minutesLeft} minutes`} and ends
          then. To carry on, start a new session.
        </div>
      ) : null}

      {/* Somebody is asking to control this person's computer. The answer is given in the Control
          panel, which has opened; this is here so it cannot be missed, and for when it was closed. */}
      {askingControl.length > 0 ? (
        <div className="room__notice room__notice--ask" role="alert">
          <span>
            <strong>{askingControl[0].displayName}</strong> is asking to control this computer.
            {askingControl.length > 1 ? ` ${askingControl.length - 1} more waiting.` : ''}
          </span>
          {panel !== 'control' ? (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setPanel('control')}>
              Answer
            </button>
          ) : (
            <span>Answer in the Control panel.</span>
          )}
        </div>
      ) : null}

      {/* This person asked for control and is waiting. It used to be said only inside a side panel:
          with the panel closed there was a "1" on their own Control button and nothing else, no way to
          take the request back, and a "no" from the other end was silent. */}
      {!isControlling && myControlState === 'REQUESTED' ? (
        <div className="room__notice room__notice--ask" role="status">
          <span>
            Waiting for <strong>{hostName}</strong> to answer your request to control their computer. Nothing is sent
            until they do.
          </span>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => void actions.cancelControlRequest()}
            disabled={controlBusy}
          >
            Cancel request
          </button>
        </div>
      ) : null}

      {myControlState === 'DENIED' && canRequestControl && hasControllableHost ? (
        <div className="room__notice room__notice--ask" role="status">
          <span>
            <strong>{hostName}</strong> said not now to your request to control their computer.
          </span>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => void actions.askForControl()}
            disabled={controlBusy}
          >
            Ask again
          </button>
        </div>
      ) : null}

      {/* Why control stopped, or why something about it could not be done: above the picture, where
          the person is looking. It was a grey line under the toolbar. */}
      {controlNotice ? (
        <div className="room__notice room__notice--control" role="status">
          <span>{controlNotice}</span>
          <button
            type="button"
            className="btn btn--ghost btn--sm room__ghost"
            onClick={actions.dismissControlNotice}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {/* The host's approval queue (§71). Nothing is transmitted until this is
          answered — the server will not issue a signalling token before it. */}
      {session.isHost && waiting.length > 0 ? (
        // `alert`, so a screen reader says it when it appears. It was an `alertdialog`, which
        // announces only when focus is moved into it — and focus is not moved: the person may be
        // in the middle of typing a chat message.
        <div className="approval-queue" role="alert" aria-label="Someone wants to join">
          {waiting.map((participant) => (
            <div key={participant.uuid} className="approval-queue__item">
              <div>
                <p className="approval-queue__name">{participant.displayName}</p>
                <p className="approval-queue__role">
                  {participant.role === 'CUSTOMER_CARE'
                    ? 'AICOUNTLY customer care, from flow.aicountly.org,'
                    : participant.role === 'GUEST'
                    ? `External guest${participant.audit?.email ? ` · ${participant.audit.email}` : ''}`
                    : participant.role === 'SUPPORT_TECHNICIAN'
                      ? 'AICOUNTLY Support'
                      : 'AICOUNTLY user'}{' '}
                  would like to {isSharing ? 'view your shared screen' : 'join this Remote session'}.
                </p>
              </div>

              <div className="row">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() =>
                    void attempt(() => actions.deny(participant.uuid), 'Declining them did not go through. Try again.')
                  }
                >
                  Decline
                </button>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() =>
                    void attempt(() => actions.approve(participant.uuid), 'They could not be admitted. Try again.')
                  }
                >
                  Allow
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="room__body">
        <SessionStage
          session={session}
          live={live}
          pointerEnabled={pointerOn && canAnnotate}
          annotationTool={canAnnotate ? annotationTool : 'none'}
          annotationColour="#25b003"
          onPointerMove={actions.sendPointer}
          onAnnotation={actions.sendAnnotation}
          authorName={me?.displayName ?? 'Participant'}
          controlling={isControlling}
          onControlPointer={actions.sendControlPointer}
          onControlButton={actions.sendControlButton}
          onControlScroll={actions.sendControlScroll}
          onControlKey={actions.sendControlKey}
          onControlClipboard={actions.sendControlClipboard}
          onControlCombination={actions.sendControlCombination}
          controlledPlatform={controlledPlatform}
          onControlRelease={actions.releaseControlKeys}
          monitors={monitors}
          activeMonitorId={activeMonitorId}
          onSelectMonitor={actions.selectControlMonitor}
          clipboardShared={control?.clipboardEnabled === true}
          fullscreenStatus={status}
          fullscreenBanners={banners}
          onFullscreenChange={setStageFullscreen}
          attention={attention}
        />

        {panel ? (
          <SessionSidePanel
            panel={panel}
            session={session}
            live={live}
            onCheckRelay={actions.checkRelay}
            messages={messages}
            canChat={canChat}
            canInviteExternal={canInviteExternal}
            files={{
              canSend: canSendFiles,
              canReceive: canReceiveFiles,
              maxBytes: bootstrap?.features.fileTransferMaxBytes ?? DEFAULT_FILE_MAX_BYTES,
              onOffer: actions.offerFile,
              onAccept: actions.acceptTransfer,
              onDecline: actions.declineTransfer,
              onCancel: actions.cancelTransfer,
              onDismiss: actions.dismissTransfer,
            }}
            control={{
              phase,
              control,
              host: controllableHost,
              isHost: canAnswerControl,
              busy: controlBusy,
              onRequest: () => void actions.askForControl(),
              onStop: () => void actions.stopControl(),
              onGrant: (participantUuid, allowClipboard) =>
                void actions.allowControl(participantUuid, allowClipboard),
              onDeny: (participantUuid) => void actions.refuseControl(participantUuid),
              companion: canEnableCompanion
                ? {
                    sessionUuid: session.uuid,
                    isSharing: live?.isSharing ?? false,
                    onLink: (deviceUuid) => void actions.enableCompanion(deviceUuid),
                    onUnlink: () => void actions.disableCompanion(),
                  }
                : null,
              paused: controlPaused,
            }}
            onClose={() => setPanel(null)}
            onSendChat={actions.sendChat}
            onApprove={(uuid) => attempt(() => actions.approve(uuid), 'They could not be admitted. Try again.')}
            onDeny={(uuid) => attempt(() => actions.deny(uuid), 'Declining them did not go through. Try again.')}
          />
        ) : null}
      </div>

      <footer className="room__toolbar">
        <div className="room__toolbar-group">
          {canShare ? (
            isSharing ? (
              <ToolbarButton
                icon={<StopCircle size={18} />}
                label="Stop sharing"
                tone="danger"
                onClick={() => void actions.stopShare()}
              />
            ) : (
              <ToolbarButton
                icon={<MonitorUp size={18} />}
                label="Share"
                tone="primary"
                onClick={() => actions.beginShare(proposedShareMode(session.requestedShareMode, policy?.allowedShareModes))}
              />
            )
          ) : null}

          {canUseMicrophone ? (
            <ToolbarButton
              icon={live?.microphoneOn ? <Mic size={18} /> : <MicOff size={18} />}
              label={live?.microphoneOn ? 'Mic on' : 'Mic off'}
              active={live?.microphoneOn}
              onClick={() => void actions.toggleMicrophone()}
            />
          ) : null}

          {canAnnotate ? (
            <>
              <ToolbarButton
                icon={<MousePointer2 size={18} />}
                label="Pointer"
                active={pointerOn && annotationTool === 'none'}
                onClick={() => {
                  setPointerOn((on) => !on)
                  setAnnotationTool('none')
                }}
              />

              <ToolbarButton
                icon={<Pencil size={18} />}
                label="Draw"
                active={annotationTool === 'pen'}
                onClick={() => setAnnotationTool((tool) => (tool === 'pen' ? 'none' : 'pen'))}
              />
              <ToolbarButton
                icon={<ArrowUpRight size={18} />}
                label="Arrow"
                active={annotationTool === 'arrow'}
                onClick={() => setAnnotationTool((tool) => (tool === 'arrow' ? 'none' : 'arrow'))}
              />
              <ToolbarButton
                icon={<Square size={18} />}
                label="Box"
                active={annotationTool === 'rectangle'}
                onClick={() => setAnnotationTool((tool) => (tool === 'rectangle' ? 'none' : 'rectangle'))}
              />
              <ToolbarButton
                icon={<Highlighter size={18} />}
                label="Highlight"
                active={annotationTool === 'highlight'}
                onClick={() => setAnnotationTool((tool) => (tool === 'highlight' ? 'none' : 'highlight'))}
              />

              {(live?.annotations.length ?? 0) > 0 ? (
                <button type="button" className="btn btn--ghost btn--sm room__ghost" onClick={actions.clearAnnotations}>
                  Clear
                </button>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="room__toolbar-group">
          <ToolbarButton
            icon={<Users size={18} />}
            label="People"
            active={panel === 'participants'}
            badge={waiting.length || undefined}
            onClick={() => setPanel((current) => (current === 'participants' ? null : 'participants'))}
          />

          {canChat ? (
            <ToolbarButton
              icon={<MessageSquare size={18} />}
              label="Chat"
              active={panel === 'chat'}
              onClick={() => setPanel((current) => (current === 'chat' ? null : 'chat'))}
            />
          ) : null}

          {canUseFiles ? (
            <ToolbarButton
              icon={<Paperclip size={18} />}
              label="Files"
              active={panel === 'files'}
              badge={pendingFiles || undefined}
              onClick={() => setPanel((current) => (current === 'files' ? null : 'files'))}
            />
          ) : null}

          {showControlTool ? (
            <ToolbarButton
              icon={<MousePointerClick size={18} />}
              label={isControlling ? 'Controlling' : 'Control'}
              active={panel === 'control'}
              tone={isControlling ? 'danger' : 'default'}
              badge={pendingControl || undefined}
              onClick={() => setPanel((current) => (current === 'control' ? null : 'control'))}
            />
          ) : null}

          {canInvite ? (
            <ToolbarButton
              icon={<UserPlus size={18} />}
              label="Invite"
              active={panel === 'invite'}
              onClick={() => setPanel((current) => (current === 'invite' ? null : 'invite'))}
            />
          ) : null}

          <ToolbarButton
            icon={<Info size={18} />}
            label="Details"
            active={panel === 'details'}
            onClick={() => setPanel((current) => (current === 'details' ? null : 'details'))}
          />

          <ToolbarButton
            icon={<Shield size={18} />}
            label="Security"
            active={panel === 'security'}
            onClick={() => setPanel((current) => (current === 'security' ? null : 'security'))}
          />
        </div>
      </footer>

      <ConsentDialog
        state={shareIntent}
        session={session}
        policy={policy}
        onConfirm={() => void actions.confirmShare()}
        onCancel={actions.cancelShare}
        onChangeMode={(mode) => actions.beginShare(mode)}
      />

      {actionError ? (
        <div className="room__error-toast" role="alert">
          <RestrictionNotice
            compact
            error={actionError}
            action={
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setActionError(null)}>
                Dismiss
              </button>
            }
          />
        </div>
      ) : null}

      {shareIntent.phase === 'error' ? (
        <div className="room__error-toast" role="alert">
          <RestrictionNotice
            compact
            error={
              shareIntent.error instanceof RemoteApiError
                ? shareIntent.error
                : new RemoteApiError(
                    (shareIntent.error as RemoteCaptureError).code,
                    shareIntent.error.message,
                    403,
                  )
            }
            action={
              <button type="button" className="btn btn--secondary btn--sm" onClick={actions.cancelShare}>
                Choose again
              </button>
            }
          />
        </div>
      ) : null}
    </div>
  )
}

/**
 * Minutes until the session's time limit, once there are five or fewer; null before that, and for a
 * session with no limit. Rounded up, so "1 minute" is never shown with ninety seconds to go.
 */
const ENDING_SOON_MINUTES = 5

export function minutesUntil(expiresAt: string | null, now: number): number | null {
  if (!expiresAt) return null

  const expiry = Date.parse(expiresAt)
  if (Number.isNaN(expiry)) return null

  const minutes = Math.ceil((expiry - now) / 60_000)

  return minutes <= ENDING_SOON_MINUTES ? Math.max(0, minutes) : null
}

function useMinutesLeft(expiresAt: string | null): number | null {
  const [minutes, setMinutes] = useState<number | null>(() => minutesUntil(expiresAt, Date.now()))

  useEffect(() => {
    const tick = () => setMinutes(minutesUntil(expiresAt, Date.now()))

    tick()
    // Often enough that the warning appears within a few seconds of becoming true.
    const timer = setInterval(tick, 15_000)

    return () => clearInterval(timer)
  }, [expiresAt])

  return minutes
}

function ToolbarButton({
  icon,
  label,
  onClick,
  active = false,
  tone = 'default',
  badge,
}: {
  icon: React.ReactNode
  label: string
  onClick: () => void
  active?: boolean
  tone?: 'default' | 'primary' | 'danger'
  badge?: number
}) {
  return (
    <button
      type="button"
      className={[
        'tool-button',
        active ? 'tool-button--active' : '',
        tone === 'primary' ? 'tool-button--primary' : '',
        tone === 'danger' ? 'tool-button--danger' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      onClick={onClick}
      // The label is always rendered, never an icon alone (§73, §63).
      title={label}
      aria-pressed={active}
    >
      <span className="tool-button__icon" aria-hidden="true">
        {icon}
      </span>
      <span className="tool-button__label">{label}</span>
      {badge ? <span className="tool-button__badge">{badge}</span> : null}
    </button>
  )
}

function surfaceLabel(surface: string): string {
  return (
    { browser: 'Browser tab', window: 'Application window', monitor: 'Entire screen', unknown: 'Selected screen' }[
      surface
    ] ?? 'Selected screen'
  )
}

/**
 * A guest's participant uuid, read back from the token they were issued.
 *
 * The token's payload is not secret — it is bound by its signature, which only
 * the server can produce — so reading the participant id out of it is safe and
 * saves storing the same value twice.
 */
function readGuestParticipantUuid(): string | null {
  const token = getGuestToken()
  if (!token) return null

  try {
    const payload = token.replace(/^guest\./, '').split('.')[0]
    const decoded = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { p?: string }

    return decoded.p ?? null
  } catch {
    return null
  }
}
