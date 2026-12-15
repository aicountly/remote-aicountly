import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  approveParticipant,
  declareShareIntent,
  denyControl,
  denyParticipant,
  endSession,
  fetchControlState,
  fetchMessages,
  fetchSession,
  grantControl,
  leaveSession,
  pauseSession,
  postMessage,
  reportContextMismatch,
  requestControl,
  requestJoin,
  resumeSession,
  revokeControl,
} from '../../services/api/remote'
import { linkCompanion, unlinkCompanion } from '../../services/api/remote'
import { RemoteApiError } from '../../services/api/client'
import { COMPANION_ROLE, RemoteSessionEngine } from '../../services/webrtc/RemoteSessionEngine'
import { nudgeDevice } from '../../services/signalling/deviceNudge'
import { probeRelay } from '../../ice-kit/index.js'
import type { RelayProbeResult } from '../../ice-kit/index.js'
import type { AnnotationShape, EngineSnapshot } from '../../services/webrtc/RemoteSessionEngine'
import { readCaptureHandle, requestMicrophone, requestScreenShare } from '../../services/webrtc/screenCapture'
import { RemoteCaptureError } from '../../services/webrtc/screenCapture'
import type {
  ChatMessage,
  ControlState,
  EffectivePolicy,
  SessionControlState,
  SessionDetail,
  ShareMode,
} from '../../types/remote'
import { keyboardPlatformOf } from '../../services/webrtc/remoteControl'
import type { KeyCombination, PointerPosition as ControlPoint } from '../../services/webrtc/remoteControl'

/**
 * The live session, as a hook.
 *
 * The engine owns the WebRTC lifecycle; this owns the React lifecycle and the
 * session record. The division matters because they have different lifetimes —
 * a re-render must not restart a peer connection, and an unmount **must** stop
 * every track (§56).
 *
 * The session record is polled rather than pushed. Peer state arrives over the
 * data channel in real time; what polling covers is the things the server knows
 * and the peers do not — a new person waiting to be admitted, an expiry, an
 * administrator ending the session from elsewhere. Ten seconds is frequent
 * enough for those and cheap enough not to matter (§65).
 */

const SESSION_POLL_MS = 10_000

/** Slower once nothing is pending — most sessions sit in this state. */
const SESSION_POLL_IDLE_MS = 25_000

/**
 * While I am the one waiting to be admitted: the host's click is the only thing I am waiting for, and the room starts
 * the moment this poll sees it.
 */
const SESSION_POLL_ADMISSION_MS = 1_500

/** While somebody is waiting for me (the host) to admit them. */
const SESSION_POLL_HOST_PENDING_MS = 2_000

/** The host's idle poll: it is how a new knock at the door is noticed, so it cannot be the 25-second one. */
const SESSION_POLL_HOST_IDLE_MS = 4_000

/**
 * How often control state is re-read while somebody is waiting on an answer.
 *
 * Faster than the session poll because both ends of a control request are
 * watching a screen for it: the person who asked, and the person deciding.
 */
const CONTROL_POLL_ACTIVE_MS = 4_000

/** And slower when nothing is outstanding, which is nearly always. */
const CONTROL_POLL_IDLE_MS = 15_000

/**
 * This participant's control state, from the freshest thing the browser holds.
 *
 * The session record carries it, but that record is re-read every twenty-five seconds for somebody who is
 * only watching — so after the person at the computer pressed Allow, the helper's browser went on showing
 * "waiting" and sent nothing for up to that long, which looked exactly like control not working. The
 * control read is asked every few seconds, and at once when the room is nudged, and it names the
 * controller and everybody waiting; where it speaks, it wins.
 *
 * DENIED and REVOKED stay the record's to say: the control read holds no trace of an answer that was no.
 */
export function effectiveControlState(
  recorded: ControlState | null,
  control: SessionControlState | null,
  myParticipantUuid: string | null,
): ControlState | null {
  if (!control || !myParticipantUuid) return recorded

  if (control.controllerUuid === myParticipantUuid) return 'GRANTED'

  if (control.pendingRequests.some((request) => request.participantUuid === myParticipantUuid)) {
    return 'REQUESTED'
  }

  // The control read no longer names this participant, so a GRANTED or REQUESTED the record still shows
  // is one it has not caught up on.
  return recorded === 'GRANTED' || recorded === 'REQUESTED' ? 'NONE' : recorded
}

/**
 * Whether the API's answer to reading the session means this person is not part of it — as opposed
 * to something that may pass. The host declined (`JOIN_DENIED`), they were removed or left
 * (`NOT_ADMITTED`), or it is not a session they may see at all (404). Any other refusal — a step-up
 * verification asked for, a rate limit — says nothing about whether they are in the room.
 */
export function isRefusal(error: RemoteApiError): boolean {
  return error.status === 404 || error.code === 'JOIN_DENIED' || error.code === 'NOT_ADMITTED'
}

export type ShareIntentState =
  | { phase: 'idle' }
  | { phase: 'consenting'; shareMode: ShareMode }
  | { phase: 'picking'; shareMode: ShareMode }
  | { phase: 'error'; error: RemoteApiError | RemoteCaptureError }

interface UseRemoteSessionOptions {
  sessionUuid: string
  policy: EffectivePolicy | null
  /** Set for a guest, who has no AICOUNTLY identity to look themselves up by. */
  guestParticipantUuid?: string | null
}

export function useRemoteSession({ sessionUuid, policy, guestParticipantUuid }: UseRemoteSessionOptions) {
  const [session, setSession] = useState<SessionDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<RemoteApiError | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [shareIntent, setShareIntent] = useState<ShareIntentState>({ phase: 'idle' })
  const [live, setLive] = useState<EngineSnapshot | null>(null)
  const [ended, setEnded] = useState(false)

  // The API has said this person is not part of the session (any more): turned away at the door,
  // removed, or the session is not one they may see. Nothing further is asked.
  const [refused, setRefused] = useState(false)

  const engineRef = useRef<RemoteSessionEngine | null>(null)
  const sessionRef = useRef<SessionDetail | null>(null)
  const mountedRef = useRef(true)

  sessionRef.current = session

  // --- Session record ------------------------------------------------------

  // One read of the session at a time from the timer. On a slow connection a read could take longer
  // than the gap between two, and they piled up: the answers arrived out of order, and each one
  // behind the first was a request the server did for nothing.
  const pollingRef = useRef(false)

  const reload = useCallback(
    async (signal?: AbortSignal) => {
      const requestedAt = Date.now()

      try {
        const detail = await fetchSession(sessionUuid, signal)
        if (!mountedRef.current) return

        setSession(detail)
        setError(null)
        setRefused(false)

        // Whoever the server no longer admits — left, declined, closed when the session expired — stops receiving
        // anything from this browser, even if their own browser never left the room (RemoteSessionEngine).
        const unadmitted = (detail.participants ?? [])
          .filter((participant) => participant.status !== 'APPROVED' && participant.status !== 'JOINED')
          .map((participant) => participant.uuid)
        if (unadmitted.length > 0) engineRef.current?.dropUnadmitted(unadmitted, requestedAt)

        if (['ENDED', 'EXPIRED', 'DECLINED', 'FAILED'].includes(detail.status)) {
          setEnded(true)
        }
      } catch (err) {
        if (!mountedRef.current) return
        if (err instanceof RemoteApiError && err.code === 'ABORTED') return

        setError(
          err instanceof RemoteApiError
            ? err
            : new RemoteApiError('UNKNOWN', 'This session could not be loaded.', 0),
        )

        // A definite no — the host declined, this person was removed, the session is not theirs to
        // see — is the end of the room for them, and the reason is what they are shown. The session
        // read earlier is dropped with it: kept, the page went on showing "Waiting for the host to
        // admit you" for ever to somebody the host had already turned away, asking again every
        // second and a half and being refused each time. A failure that may pass (offline, a 5xx)
        // keeps what is on screen.
        if (err instanceof RemoteApiError && isRefusal(err)) {
          setSession(null)
          setRefused(true)
        }
      } finally {
        if (mountedRef.current) setLoading(false)
      }
    },
    [sessionUuid],
  )

  useEffect(() => {
    mountedRef.current = true
    const controller = new AbortController()

    void reload(controller.signal)

    return () => {
      mountedRef.current = false
      controller.abort()
    }
  }, [reload])

  // Poll faster while somebody is waiting to be admitted — that is the one
  // state where a delay is felt by two people at once.
  const hasPending = (session?.waiting?.length ?? 0) > 0
  const awaitingAdmission = session?.me?.status === 'REQUESTED'
  const isHost = session?.isHost ?? false
  const pollMs = awaitingAdmission
    ? SESSION_POLL_ADMISSION_MS
    : isHost
      ? hasPending
        ? SESSION_POLL_HOST_PENDING_MS
        : SESSION_POLL_HOST_IDLE_MS
      : hasPending
        ? SESSION_POLL_MS
        : SESSION_POLL_IDLE_MS
  useEffect(() => {
    if (ended || refused) return

    const interval = setInterval(() => {
      if (pollingRef.current) return

      pollingRef.current = true
      void reload().finally(() => {
        pollingRef.current = false
      })
    }, pollMs)

    return () => clearInterval(interval)
  }, [reload, pollMs, ended, refused])

  // --- Remote control state (§18, §51) -------------------------------------
  //
  // Read from the server rather than inferred, because the answer is the
  // server's: the negotiated capability of the host, the organisation's policy,
  // this person's permission and the host's decision are four different facts
  // and the browser owns none of them. What the browser owns is showing them.

  const [control, setControl] = useState<SessionControlState | null>(null)
  const [controlBusy, setControlBusy] = useState(false)
  const [controlNotice, setControlNotice] = useState<string | null>(null)

  // A guest holds no AICOUNTLY permission and the control endpoints refuse a
  // guest token, so asking would be a 401 on every poll. Guests see the room
  // without a control panel, which is exactly what they are entitled to — except
  // AICOUNTLY customer care, who join from Flow as a guest and may ask for control
  // (owner's rule, 15 Dec 2026); the control endpoints accept their token.
  const isCustomerCare = session?.me?.role === 'CUSTOMER_CARE'
  const isGuestParticipant = Boolean(guestParticipantUuid) && !isCustomerCare

  // Who was controlling and who was waiting at the last control read, to notice when that changes.
  const controlSeenRef = useRef<string | null>(null)

  // One control read at a time from the timer, for the reason the session read has (pollingRef).
  const controlPollingRef = useRef(false)

  const refreshControl = useCallback(async () => {
    if (isGuestParticipant) return

    try {
      const state = await fetchControlState(sessionUuid)

      if (!mountedRef.current) return

      setControl(state)

      // A change of controller or of who is waiting is also a change to the session record (each
      // participant's own control state), which is otherwise re-read far less often. Read it now, so
      // the two never disagree for longer than a round trip.
      const seen = `${state.controllerUuid ?? ''}|${state.pendingRequests
        .map((request) => request.participantUuid)
        .join(',')}`

      if (controlSeenRef.current !== null && controlSeenRef.current !== seen) void reload()

      controlSeenRef.current = seen
    } catch {
      /* the room does not fail because control state could not be read */
    }
  }, [sessionUuid, isGuestParticipant, reload])

  // A control companion waiting to be confirmed or to find its screen is also
  // something two people are waiting on (docs/desktop/CONTROL_COMPANION.md).
  const companionSettling =
    control?.companion?.status === 'PENDING' ||
    control?.companion?.status === 'JOINED' ||
    (control?.companion?.status === 'ACTIVE' && !control.companion.ready)

  const myParticipantUuid = guestParticipantUuid ?? session?.me?.uuid ?? null
  const myControlState = effectiveControlState(session?.me?.controlState ?? null, control, myParticipantUuid)

  // Somebody waiting on an answer, or somebody controlling: both are states a person at one end is
  // watching for the end of, so both are read at the faster pace.
  const controlOutstanding =
    (control?.pendingRequests.length ?? 0) > 0 ||
    myControlState === 'REQUESTED' ||
    myControlState === 'GRANTED' ||
    companionSettling

  const myStatus = session?.me?.status ?? null
  // A boolean, not the status: APPROVED -> JOINED is the same admitted participant and must keep the same engine.
  const admitted = myStatus === 'APPROVED' || myStatus === 'JOINED'

  useEffect(() => {
    // Only once admitted: before that the API answers AWAITING_APPROVAL, and asking anyway was a 403 every
    // fifteen seconds for as long as somebody sat in the waiting room.
    if (isGuestParticipant || ended || !admitted) return

    void refreshControl()

    const interval = setInterval(
      () => {
        if (controlPollingRef.current) return

        controlPollingRef.current = true
        void refreshControl().finally(() => {
          controlPollingRef.current = false
        })
      },
      controlOutstanding ? CONTROL_POLL_ACTIVE_MS : CONTROL_POLL_IDLE_MS,
    )

    return () => clearInterval(interval)
  }, [refreshControl, isGuestParticipant, ended, admitted, controlOutstanding])

  // --- Engine --------------------------------------------------------------

  // The engine depends on who I am and whether I am admitted, never on the session record itself. That record is a new
  // object on every poll, and an effect keyed on it tore the engine down each time — socket, peer connections and the
  // screen capture with it — so a share never reached the viewer and every poll was a reconnect.
  //
  // `ended` is the exception, and it only ever goes one way: however the session ended — End pressed here or by the
  // other person, the session expiring, someone ending it elsewhere — the cleanup below stops the capture and closes
  // the peer connections. An expired session used to keep its participants JOINED, so nothing tore the engine down
  // and the screen kept streaming peer to peer under a screen that said sharing had stopped.
  useEffect(() => {
    // Start only once the host has admitted us. Before that there is no token
    // to be had, so connecting would be a guaranteed 403 (§19).
    if (ended || !myParticipantUuid || !admitted) return
    if (engineRef.current) return

    const engine = new RemoteSessionEngine({
      sessionUuid,
      participantUuid: myParticipantUuid,
      displayName: sessionRef.current?.me?.displayName ?? 'Participant',
      onSnapshot: (snapshot) => {
        if (mountedRef.current) setLive(snapshot)
      },
      onChatMessage: (message) => {
        if (!mountedRef.current) return

        // The same message can arrive over the data channel and be fetched from
        // the API; the uuid is what de-duplicates them.
        setMessages((current) =>
          current.some((existing) => existing.uuid === message.uuid) ? current : [...current, message],
        )
      },
      onPeerShareState: () => void reload(),
      // A peer's word is a reason to ask, not the answer: the session has ended when the API says so, and the
      // re-read that confirms it is what stops the capture here. A participant cannot end it for the others by
      // claiming to.
      onSessionEnded: () => void reload(),
      // The agent has *already* stopped accepting input by the time this
      // arrives — its gate is local. This is the browser catching up: stop
      // sending, say why, and re-read the state the server now holds.
      onControlEnded: (reason) => {
        if (!mountedRef.current) return

        setControlNotice(controlEndedMessage(reason))
        void refreshControl()
        void reload()
      },
      // Somebody in the room changed control state: re-read it now.
      onControlHint: () => {
        if (!mountedRef.current) return

        void refreshControl()
        void reload()
      },
    })

    engineRef.current = engine
    void engine.start()

    return () => {
      // Everything: tracks, data channels, peer connections, socket, timers.
      engine.dispose()
      engineRef.current = null
    }
  }, [myParticipantUuid, admitted, ended, sessionUuid, reload, refreshControl])

  // Stop capture if this component ever unmounts while sharing. Belt and
  // braces over the effect cleanup above, because a leaked screen capture is
  // the worst failure this product can have.
  useEffect(
    () => () => {
      engineRef.current?.dispose()
      engineRef.current = null
    },
    [],
  )

  // --- Chat ----------------------------------------------------------------

  // The history, once for the session. Messages after that arrive over the data channel. It used to
  // depend on the session record itself, which is a new object on every poll — so the whole history
  // was fetched again every few seconds for as long as the room was open.
  const chatSessionUuid = session?.uuid ?? null
  const chatEnabled = session?.capabilities.chat ?? false

  useEffect(() => {
    if (!chatSessionUuid || !chatEnabled) return

    void fetchMessages(sessionUuid)
      .then((history) => {
        // Kept, not replaced: a message that arrived while the history was on its way is not in it.
        if (mountedRef.current) {
          setMessages((current) => [
            ...history,
            ...current.filter((message) => !history.some((earlier) => earlier.uuid === message.uuid)),
          ])
        }
      })
      .catch(() => {
        /* chat history is not worth failing the room over */
      })
  }, [chatSessionUuid, chatEnabled, sessionUuid])

  const sendChat = useCallback(
    async (body: string) => {
      const trimmed = body.trim()
      if (!trimmed) return

      // Persist first so the message survives a reload and appears in the
      // record, then push it over the data channel for immediacy. The receiving
      // side de-duplicates on uuid, so the peer never sees it twice.
      try {
        const message = await postMessage(sessionUuid, trimmed, 'DATA_CHANNEL')

        setMessages((current) =>
          current.some((existing) => existing.uuid === message.uuid) ? current : [...current, message],
        )

        engineRef.current?.sendChat(message)
      } catch (err) {
        setError(err instanceof RemoteApiError ? err : null)
      }
    },
    [sessionUuid],
  )

  // --- Sharing -------------------------------------------------------------

  /**
   * The full share flow (§16, §30):
   *   consent → server authorises the mode → browser picker → surface check →
   *   attach to peers → server records what was actually shared.
   */
  const beginShare = useCallback((shareMode: ShareMode) => {
    setShareIntent({ phase: 'consenting', shareMode })
  }, [])

  const confirmShare = useCallback(async () => {
    if (shareIntent.phase !== 'consenting' || !policy) return

    const { shareMode } = shareIntent
    setShareIntent({ phase: 'picking', shareMode })

    try {
      // The server decides first, so the browser picker never opens for
      // something the organisation was going to refuse anyway.
      const intent = await declareShareIntent(sessionUuid, shareMode)

      const capture = await requestScreenShare(policy, shareMode, {
        allowSystemAudio: intent.allowSystemAudio,
      })

      await engineRef.current?.startSharing(capture.stream, capture.surface, capture.size)

      // §12 — a cooperating AICOUNTLY tab can identify which company it belongs
      // to. When it names a different one, stop rather than expose it.
      const [videoTrack] = capture.stream.getVideoTracks()
      const handle = videoTrack ? readCaptureHandle(videoTrack) : null

      if (handle && sessionRef.current) {
        const observed = parseCaptureHandle(handle.handle)

        if (
          observed.companyId !== null &&
          sessionRef.current.companyId !== null &&
          observed.companyId !== sessionRef.current.companyId
        ) {
          await engineRef.current?.stopSharing('CONTEXT_MISMATCH')
          await reportContextMismatch(sessionUuid, observed.companyId, observed.product)
          await reload()

          setShareIntent({
            phase: 'error',
            error: new RemoteApiError(
              'CONTEXT_MISMATCH',
              'The tab you shared belongs to a different organisation, so sharing was stopped.',
              409,
            ),
          })

          return
        }
      }

      setShareIntent({ phase: 'idle' })
      // What can be controlled depends on what is shared. Left to the next timed read, the control
      // panel went on saying "Share your entire screen to allow control" for up to fifteen seconds
      // after an entire screen had been shared.
      void refreshControl()
      await reload()
    } catch (err) {
      // Cancelling the browser picker is not an error worth a red panel.
      if (err instanceof RemoteCaptureError && err.code === 'CANCELLED') {
        setShareIntent({ phase: 'idle' })

        return
      }

      setShareIntent({
        phase: 'error',
        error:
          err instanceof RemoteApiError || err instanceof RemoteCaptureError
            ? err
            : new RemoteApiError('UNKNOWN', 'Screen sharing could not start.', 0),
      })
    }
  }, [shareIntent, policy, sessionUuid, reload, refreshControl])

  const cancelShare = useCallback(() => setShareIntent({ phase: 'idle' }), [])

  const stopShare = useCallback(async () => {
    await engineRef.current?.stopSharing('USER_STOPPED')
    void refreshControl()
    await reload()
  }, [reload, refreshControl])

  // --- Microphone ----------------------------------------------------------

  const toggleMicrophone = useCallback(async () => {
    if (!engineRef.current) return

    if (live?.microphoneOn) {
      await engineRef.current.setMicrophone(null)

      return
    }

    try {
      const stream = await requestMicrophone()
      await engineRef.current.setMicrophone(stream)
    } catch (err) {
      setShareIntent({
        phase: 'error',
        error:
          err instanceof RemoteCaptureError
            ? err
            : new RemoteApiError('UNKNOWN', 'Your microphone could not be started.', 0),
      })
    }
  }, [live?.microphoneOn])

  // --- Moderation and lifecycle -------------------------------------------

  const approve = useCallback(
    async (participantUuid: string) => {
      await approveParticipant(sessionUuid, participantUuid)
      await reload()
    },
    [sessionUuid, reload],
  )

  const deny = useCallback(
    async (participantUuid: string) => {
      await denyParticipant(sessionUuid, participantUuid)
      await reload()
    },
    [sessionUuid, reload],
  )

  const join = useCallback(async () => {
    await requestJoin(sessionUuid)
    await reload()
  }, [sessionUuid, reload])

  const end = useCallback(async () => {
    try {
      await endSession(sessionUuid)
      // Only a session the API has ended is announced as ended: told first, the other side showed "Remote session
      // ended" for one that was still running whenever this call failed.
      engineRef.current?.announceSessionEnded()
    } finally {
      // Pressing End stops this browser's capture and connections whatever the API answered. The person has said
      // they are done, and a request that failed (offline, a 5xx) must not leave their screen being shared; the
      // failure still reaches the caller, which says so and lets them press End again.
      engineRef.current?.dispose()
      engineRef.current = null
      if (mountedRef.current) setLive(null)
    }
    setEnded(true)
    await reload()
  }, [sessionUuid, reload])

  /**
   * Leave. `closing` is for the page going away (`pagehide`): the capture and the connections are
   * stopped first, because nothing after an `await` is certain to run then, and the API is told
   * with a request that outlives the page.
   */
  const leave = useCallback(
    async (closing = false) => {
      const participantUuid = sessionRef.current?.me?.uuid ?? guestParticipantUuid

      if (closing) {
        engineRef.current?.dispose()
        engineRef.current = null
      }

      if (participantUuid) {
        await leaveSession(sessionUuid, participantUuid, { keepalive: closing }).catch(() => undefined)
      }

      engineRef.current?.dispose()
      engineRef.current = null
    },
    [sessionUuid, guestParticipantUuid],
  )

  const pause = useCallback(async () => {
    await pauseSession(sessionUuid)
    await reload()
  }, [sessionUuid, reload])

  const resume = useCallback(async () => {
    await resumeSession(sessionUuid)
    await reload()
  }, [sessionUuid, reload])

  // --- File transfer (§36) -------------------------------------------------
  //
  // Thin pass-throughs: the engine owns the transfer, because a transfer
  // outlives a render exactly as a peer connection does. What the hook adds is
  // nothing — deliberately. A file that kept sending because a component
  // re-rendered would be a bug nobody could reproduce.

  const offerFile = useCallback(async (file: File, toParticipantUuid?: string | null) => {
    const engine = engineRef.current
    if (!engine) throw new Error('PEER_NOT_CONNECTED')

    await engine.offerFile(file, toParticipantUuid)
  }, [])

  const acceptTransfer = useCallback(async (transferUuid: string) => {
    await engineRef.current?.acceptTransfer(transferUuid)
  }, [])

  const declineTransfer = useCallback(async (transferUuid: string) => {
    await engineRef.current?.declineTransfer(transferUuid)
  }, [])

  const cancelTransfer = useCallback(async (transferUuid: string) => {
    await engineRef.current?.cancelTransfer(transferUuid)
  }, [])

  const dismissTransfer = useCallback((transferUuid: string) => {
    engineRef.current?.dismissTransfer(transferUuid)
  }, [])

  // --- Remote control actions (§18) ----------------------------------------

  /**
   * The peer whose machine can be controlled, from **negotiated capabilities**.
   *
   * Not `clientType`, not a name, not a guess: a peer that reported
   * `remote_control: true` in its capability declaration. A browser reports
   * false, so this is null for a browser-to-browser session and the room has
   * nothing to offer — which is §51 holding all the way out to the button.
   *
   * The declaration is only ever an upper bound. The server intersects it with
   * the entitlement and the policy before anything is granted, so a peer that
   * lied about its capabilities gets a request the server refuses.
   */
  const controllableHostUuid = control?.controllableHostUuid ?? null
  const controllableHost = useMemo(
    () =>
      live?.peers.find(
        (peer) =>
          peer.capabilities.remote_control === true &&
          // A control companion counts only when the API says it is the
          // controllable host right now (its link is ready, the screen shared).
          (peer.role !== COMPANION_ROLE || peer.participantUuid === controllableHostUuid),
      ) ?? null,
    [live?.peers, controllableHostUuid],
  )

  const hostPeerUuid = controllableHost?.participantUuid ?? null
  const controlChannelReady = controllableHost?.controlChannelReady ?? false
  const engineLive = live !== null

  // A control companion is connected to only while this person's own control
  // is requested or granted, and dropped again when it is not.
  useEffect(() => {
    engineRef.current?.setControlTarget(controllableHostUuid, myControlState)
  }, [controllableHostUuid, myControlState, engineLive])

  // Which keyboard the controlled computer has — a Mac's or a PC's — from what
  // it registered as. It decides which keys the room offers and whether ⌘ and
  // Ctrl change places on the way (remoteControl.ts, `keyForPlatform`). Null
  // when the session does not say, and then nothing is assumed.
  const controlledOperatingSystem =
    session?.participants.find((participant) => participant.uuid === (controllableHostUuid ?? hostPeerUuid))
      ?.operatingSystem ?? null
  const controlledPlatform = keyboardPlatformOf(controlledOperatingSystem)

  useEffect(() => {
    engineRef.current?.setControlledPlatform(controlledPlatform)
  }, [controlledPlatform, engineLive])

  // Input flows only while the server says GRANTED *and* the channel is open.
  // Anything else — denied, revoked, never asked, the peer gone — stops it,
  // locally and without waiting for a round trip.
  useEffect(() => {
    const engine = engineRef.current
    if (!engine) return

    if (myControlState === 'GRANTED' && hostPeerUuid && controlChannelReady) {
      if (!engine.controlling) engine.startControlling(hostPeerUuid)

      return
    }

    if (engine.controlling) engine.stopControlling()
  }, [myControlState, hostPeerUuid, controlChannelReady])

  /** Run one control call, keeping the returned state and surfacing refusals. */
  const runControl = useCallback(
    async (call: () => Promise<{ control: SessionControlState }>) => {
      setControlBusy(true)
      setControlNotice(null)

      try {
        const result = await call()

        if (mountedRef.current) setControl(result.control)

        // The room (and a control companion in it) re-reads the state now.
        engineRef.current?.sendControlHint()

        // And so does this page: each participant's own control state lives on the session record.
        await reload()
      } catch (err) {
        if (mountedRef.current) {
          setControlNotice(
            err instanceof RemoteApiError
              ? err.message
              : 'That could not be done. Try again in a moment.',
          )
        }
      } finally {
        if (mountedRef.current) setControlBusy(false)
      }
    },
    [reload],
  )

  const askForControl = useCallback(
    () => runControl(() => requestControl(sessionUuid)),
    [runControl, sessionUuid],
  )

  const allowControl = useCallback(
    (participantUuid: string, allowClipboard: boolean) =>
      runControl(() => grantControl(sessionUuid, participantUuid, allowClipboard)),
    [runControl, sessionUuid],
  )

  const refuseControl = useCallback(
    (participantUuid: string) => runControl(() => denyControl(sessionUuid, participantUuid)),
    [runControl, sessionUuid],
  )

  /**
   * Stop control.
   *
   * The engine is stopped **first and unconditionally**. Whoever pressed this
   * is entitled to have it take effect before the network is consulted, and if
   * the network is the reason they pressed it, waiting would be the worst
   * possible behaviour (§18).
   */
  /** Try again after the connection gave up: fresh credentials, a fresh round of ICE restarts. */
  const reconnect = useCallback(() => {
    engineRef.current?.retryConnection()
  }, [])

  /** Whether this browser can get a relay at all — gathered locally, nothing sent to a peer. */
  const checkRelay = useCallback(async (): Promise<RelayProbeResult | null> => {
    const engine = engineRef.current
    if (!engine || typeof RTCPeerConnection === 'undefined') return null

    return probeRelay(engine.currentIceConfig())
  }, [])

  const stopControl = useCallback(
    (participantUuid?: string) => {
      engineRef.current?.stopControlling()

      return runControl(() => revokeControl(sessionUuid, participantUuid))
    },
    [runControl, sessionUuid],
  )

  // Thin pass-throughs for the stage's input capture. Each one is a no-op
  // unless `startControlling()` has been called, so a stray event during a
  // revoked session sends nothing.
  const sendControlPointer = useCallback((position: ControlPoint, force = false) => {
    engineRef.current?.sendControlPointer(position, force)
  }, [])

  const sendControlButton = useCallback(
    (button: number, pressed: boolean, position?: ControlPoint, double = false) => {
      engineRef.current?.sendControlButton(button, pressed, position, double)
    },
    [],
  )

  const sendControlScroll = useCallback(
    (deltaX: number, deltaY: number, position?: ControlPoint) => {
      engineRef.current?.sendControlScroll(deltaX, deltaY, position)
    },
    [],
  )

  const sendControlKey = useCallback(
    (event: KeyboardEvent, pressed: boolean) => engineRef.current?.sendControlKey(event, pressed) ?? false,
    [],
  )

  const sendControlClipboard = useCallback(
    (text: string) => engineRef.current?.sendControlClipboard(text) ?? false,
    [],
  )

  /** The keyboard stopped being this page's: let go of whatever is held on the controlled computer. */
  const releaseControlKeys = useCallback(() => {
    engineRef.current?.releaseControlKeys()
  }, [])

  /** Ask the computer being controlled to show another of its displays. */
  const selectControlMonitor = useCallback((monitorId: number) => {
    engineRef.current?.selectControlMonitor(monitorId)
  }, [])

  /** Send a key combination the keyboard cannot hand over — Ctrl+Alt+Del, the Windows key and the rest. */
  const sendControlCombination = useCallback(
    (name: KeyCombination) => engineRef.current?.sendControlCombination(name) ?? false,
    [],
  )

  const dismissControlNotice = useCallback(() => setControlNotice(null), [])

  /**
   * Take back a request for control that has not been answered. The person asked is no longer
   * asked: the question leaves their screen, and nothing is granted to somebody who has stopped
   * waiting for it.
   */
  const cancelControlRequest = useCallback(() => {
    if (!myParticipantUuid) return Promise.resolve()

    return runControl(() => revokeControl(sessionUuid, myParticipantUuid))
  }, [runControl, sessionUuid, myParticipantUuid])

  /** Link one of my own computers as a control companion, and tell it to look now. */
  const enableCompanion = useCallback(
    (deviceUuid: string) =>
      runControl(async () => {
        const result = await linkCompanion(sessionUuid, deviceUuid)
        void nudgeDevice(result.deviceInvite)

        return result
      }),
    [runControl, sessionUuid],
  )

  const disableCompanion = useCallback(() => runControl(() => unlinkCompanion(sessionUuid)), [runControl, sessionUuid])

  // --- Collaboration -------------------------------------------------------

  const sendPointer = useCallback((x: number, y: number) => {
    engineRef.current?.sendPointer(x, y)
  }, [])

  const sendAnnotation = useCallback((shape: AnnotationShape) => {
    engineRef.current?.sendAnnotation(shape)
  }, [])

  const clearAnnotations = useCallback(() => {
    engineRef.current?.clearAnnotations()
  }, [])

  const elapsedSeconds = useMemo(() => {
    if (!session?.startedAt) return 0

    return Math.max(0, Math.floor((Date.now() - new Date(session.startedAt).getTime()) / 1000))
  }, [session?.startedAt])

  return {
    session,
    loading,
    error,
    ended,
    messages,
    live,
    shareIntent,
    elapsedSeconds,
    control,
    controlBusy,
    controlNotice,
    controllableHost,
    /** Whether input is being sent right now — the persistent indicator (§18). */
    isControlling: live?.controllingPeerId !== null && live?.controllingPeerId !== undefined,
    /** The machine paused remote input because somebody there is using it. */
    controlPaused: live?.controlPaused ?? null,
    /** A Windows administrator prompt (the Secure Desktop) is open on the controlled machine. */
    secureDesktop: live?.secureDesktop ?? null,
    /** The API said this person is not part of the session: `error` is why, and there is no session to show. */
    refused,
    /** This participant's control state, from the freshest read (effectiveControlState). */
    myControlState,
    /** Which keyboard the controlled computer has ("mac", "pc"), or null when the session does not say. */
    controlledPlatform,
    /** The controlled computer's displays, and the one on screen. More than one can be switched between. */
    monitors: live?.monitors ?? [],
    activeMonitorId: live?.activeMonitorId ?? null,
    actions: {
      reload,
      beginShare,
      confirmShare,
      cancelShare,
      stopShare,
      toggleMicrophone,
      sendChat,
      sendPointer,
      sendAnnotation,
      clearAnnotations,
      offerFile,
      acceptTransfer,
      declineTransfer,
      cancelTransfer,
      dismissTransfer,
      approve,
      deny,
      join,
      end,
      leave,
      pause,
      resume,
      refreshControl,
      askForControl,
      allowControl,
      refuseControl,
      stopControl,
      cancelControlRequest,
      dismissControlNotice,
      enableCompanion,
      disableCompanion,
      sendControlPointer,
      sendControlButton,
      sendControlScroll,
      sendControlKey,
      sendControlClipboard,
      releaseControlKeys,
      selectControlMonitor,
      sendControlCombination,
      reconnect,
      checkRelay,
    },
  }
}

/**
 * The agent's `control_ended` reason, in words a person can act on.
 *
 * The reasons come from `remote_protocol` and are deliberately few. Anything
 * unrecognised falls through to the plain truth — control stopped — rather
 * than to the raw token, which would mean nothing to whoever is reading it.
 */
function controlEndedMessage(reason: string): string {
  return (
    {
      stopped_locally: 'The person at the computer stopped remote control.',
      revoked_by_server: 'Remote control was stopped.',
      session_ended: 'The session ended, so remote control stopped with it.',
      connection_lost: 'The connection to that computer was lost, so remote control stopped.',
      shutting_down: 'That computer is restarting, so remote control stopped.',
      local_input: 'The person at the computer took over, so remote control stopped.',
    }[reason] ?? 'Remote control stopped.'
  )
}

/**
 * Read the opaque capture handle a cooperating AICOUNTLY tab published (§17).
 *
 * The format is `aicountly:<product>:<companyId>` — a product code and an
 * organisation id, and nothing else. It carries no name, no user and no data:
 * enough for Remote to notice that the tab belongs to a different organisation
 * than the session, which is the only question being asked.
 */
function parseCaptureHandle(handle: string): { product: string | null; companyId: number | null } {
  const match = /^aicountly:([a-z_-]+):(\d+)$/i.exec(handle.trim())

  if (!match) return { product: null, companyId: null }

  return { product: match[1].toUpperCase(), companyId: Number(match[2]) }
}
