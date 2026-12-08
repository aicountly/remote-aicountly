import { useCallback, useEffect, useRef, useState } from 'react'

import { Brand } from '../components/Brand'
import { AccessibilityNotice } from '../features/companion/AccessibilityNotice'
import { CompanionBanner } from '../features/companion/CompanionBanner'
import { CompanionConfirm } from '../features/companion/CompanionConfirm'
import { MonitorPicker } from '../features/companion/MonitorPicker'
import { DeviceCard } from '../features/device/DeviceCard'
import { PortalTools, PortalView, SignOutTool, forgetPortalPage } from '../features/portal/PortalView'
import { ComputerHistory } from '../features/home/ComputerHistory'
import { ConnectScreen } from '../features/connect/ConnectScreen'
import { GetHelp, HelpAdmission } from '../features/help/GetHelp'
import { PermissionsCard } from '../features/permissions/PermissionsCard'
import { ScreenRecordingNotice } from '../features/permissions/ScreenRecordingNotice'
import { CodecNotice } from '../features/session/CodecNotice'
import { ControlRequest } from '../features/session/ControlRequest'
import { SessionBanner } from '../features/session/SessionBanner'
import { SettingsPage } from '../features/settings/SettingsPage'
import { useCodec } from '../features/settings/useCodec'
import { UnattendedCard } from '../features/unattended/UnattendedCard'
import { Updates } from '../features/update/Updates'
import { IncomingRequestDialog } from '../features/access/IncomingRequestDialog'
import { ReceiveCard } from '../features/access/ReceiveCard'
import * as bridge from '../services/tauri'
import type {
  About,
  AgentConfig,
  AgentState,
  HelpSession,
  HostedParticipant,
  HostedParticipants,
  MonitorOption,
  PermissionSummary,
} from '../types/agent'
import { activeCompanion, activeSession, codecReady, isEnrolled, isUsable } from '../types/agent'
import { WelcomeScreen } from '../features/welcome/WelcomeScreen'

type Screen = 'portal' | 'connect' | 'help' | 'home' | 'unattended' | 'settings'

/** How often the waiting list of a help session is read. */
const HELP_POLL_MS = 2_000

/** How long a help session may take to start on this computer before it is given up on. */
const HELP_START_TIMEOUT_MS = 30_000

/**
 * The window.
 *
 * The layout is one decision: **the session banner is above everything else,
 * on every screen.** Somebody who opened this application while a colleague is
 * connected should not have to navigate to find that out, and somebody who
 * wants it to stop should not have to navigate to do that either.
 */
export default function App() {
  const [screen, setScreen] = useState<Screen>('home')
  const [state, setState] = useState<AgentState | null>(null)
  const [permissions, setPermissions] = useState<PermissionSummary | null>(null)
  const [config, setConfig] = useState<AgentConfig | null>(null)
  const [about, setAbout] = useState<About | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shareClipboard, setShareClipboard] = useState(false)
  // The "also let them answer Windows administrator prompts" box in the consent
  // dialog. Off by default, reset after every decision, the same as clipboard.
  const [answerSecureDesktop, setAnswerSecureDesktop] = useState(false)
  // Bumped to send the portal back to its dashboard (choosing "Remote" again),
  // or to a page this window chose: a computer to connect to, a code to join.
  const [portalHome, setPortalHome] = useState(0)
  // Requests this window has answered, hidden until the next poll drops them.
  const [answeredRequests, setAnsweredRequests] = useState<string[]>([])
  const [portalPath, setPortalPath] = useState('/')
  // The workspace (the web portal) went to a sign-in page, which this window
  // never shows: the welcome screen stands in until the browser sign-in
  // hands the portal its sign-in (`portal.rs`, `browser_sign_in.rs`).
  const [workspaceSignIn, setWorkspaceSignIn] = useState(false)
  // The help session started here ("Get help"), and who is waiting for it.
  const [help, setHelp] = useState<HelpSession | null>(null)
  const [participants, setParticipants] = useState<HostedParticipants | null>(null)
  const helpSeenRunning = useRef(false)
  // The update prompt is this window's own; the portal steps aside for it.
  const [updatePrompt, setUpdatePrompt] = useState(false)
  // Whether the portal is on one of its own pages or on a sign-in page, as
  // the Rust side reports after every page it loads. Browser buttons only for
  // the second.
  const [portalOnOwnPage, setPortalOnOwnPage] = useState(true)
  // A signed-in computer opens on the portal, once, when the window first
  // learns that it is signed in.
  const landed = useRef(false)
  // Cisco's OpenH264, which this computer's screen is encoded with. Without
  // it a session sends no picture, and this window says so.
  const [codec] = useCodec()

  const refresh = useCallback(async () => {
    const [next, perms] = await Promise.all([bridge.getState(), bridge.getPermissions()])

    setState(next)
    setPermissions(perms)
  }, [])

  useEffect(() => {
    void (async () => {
      await refresh()
      setConfig(await bridge.getConfiguration())
      setAbout(await bridge.about())
    })()
  }, [refresh])

  // The Rust side pushes a new state when the tray acts — a Stop control from
  // the tray has to reach this window, or the two would disagree about whether
  // somebody is still controlling the machine.
  useEffect(() => {
    let disposeState: (() => void) | undefined
    let disposeNavigate: (() => void) | undefined
    let disposePortalPage: (() => void) | undefined

    void bridge.onStateChange(setState).then((dispose) => {
      disposeState = dispose
    })
    void bridge
      .onNavigate((target) => setScreen(target === 'settings' ? 'settings' : 'unattended'))
      .then((dispose) => {
        disposeNavigate = dispose
      })
    void bridge
      .onPortalPage((page) => setPortalOnOwnPage(page.onPortal))
      .then((dispose) => {
        disposePortalPage = dispose
      })

    return () => {
      disposeState?.()
      disposeNavigate?.()
      disposePortalPage?.()
    }
  }, [])

  // Poll while a session is running: what the server knows and this process
  // does not — a grant revoked from the browser, a device revoked by an
  // administrator — arrives this way.
  const session = state ? activeSession(state) : null
  const companion = state ? activeCompanion(state) : null
  const computerName = about?.platform === 'macOS' ? 'Mac' : 'computer'
  // Accessibility is the one thing a Mac companion needs from the person.
  const needsAccessibility =
    about?.platform === 'macOS' && permissions !== null && !isUsable(permissions.input_injection)

  // What the organisation permits. Read from the device's own row, which the
  // agent fetches with its device credential and pushes here — the window
  // never asks the API for a policy of its own, because the *device's*
  // policy is what governs a session on this machine, not the signed-in
  // person's.
  const allowed = state?.allowedCapabilities ?? null

  // A companion polls too, and faster: Accessibility granted in System
  // Settings should show here without anybody pressing anything.
  const companionActive = companion !== null

  useEffect(() => {
    if (!session && !companionActive) return

    const timer = setInterval(() => void refresh(), companionActive ? 2_000 : 5_000)

    return () => clearInterval(timer)
  }, [session, companionActive, refresh])

  // How many actions are in flight. Counted, because the stop buttons are
  // never disabled and so one can start while another is still waiting on the
  // server; the first to finish must not un-busy the window for the second.
  const inFlight = useRef(0)

  const run = useCallback(
    async (action: () => Promise<unknown>) => {
      inFlight.current += 1
      setBusy(true)
      setError(null)

      try {
        await action()
        await refresh()
      } catch (caught) {
        // The Rust side's own sentence — see `describeError`. Every failure
        // used to read "Something went wrong.", whatever had.
        setError(bridge.describeError(caught, 'That did not work. Please try again.'))
      } finally {
        inFlight.current -= 1
        setBusy(inFlight.current > 0)
      }
    },
    [refresh],
  )

  const stopControl = useCallback(
    () =>
      run(async () => {
        // One call, and it is local. The Rust side's gate stops admitting
        // input before this resolves; telling the API is something it does
        // afterwards with the machine's own device credential, and a failure
        // there leaves the machine in the state the person chose rather than
        // in the one the server last heard about.
        setState(await bridge.stopControl())
      }),
    [run],
  )

  const helpUuid = help?.uuid ?? null
  const hostingHelp = helpUuid !== null && session?.sessionUuid === helpUuid

  const forgetHelp = useCallback(() => {
    setHelp(null)
    setParticipants(null)
    helpSeenRunning.current = false
  }, [])

  // A help session also ends on the server, so the helper's page closes too.
  const endSession = useCallback(
    () =>
      run(async () => {
        if (helpUuid && session?.sessionUuid === helpUuid) {
          setState(await bridge.endHelpSession(helpUuid))
          forgetHelp()

          return
        }

        await bridge.endSession()
      }),
    [run, helpUuid, session, forgetHelp],
  )

  const startHelp = useCallback(
    () =>
      run(async () => {
        setHelp(await bridge.startHelpSession())
        setParticipants(null)
        helpSeenRunning.current = false
        setScreen('help')
      }),
    [run],
  )

  const endHelp = useCallback(
    () =>
      run(async () => {
        if (!helpUuid) return

        setState(await bridge.endHelpSession(helpUuid))
        forgetHelp()
      }),
    [run, helpUuid, forgetHelp],
  )

  const answerHelp = useCallback(
    (person: HostedParticipant, admit: boolean) =>
      run(async () => {
        if (!helpUuid) return

        await bridge.answerHelpParticipant(helpUuid, person.uuid, admit)
        setParticipants(await bridge.helpParticipants(helpUuid))
      }),
    [run, helpUuid],
  )

  // Once the help session has run here, its end — from the banner, the tray,
  // the helper, the server — is the end of it on this screen too.
  useEffect(() => {
    if (!help) return
    if (hostingHelp) {
      helpSeenRunning.current = true
    } else if (helpSeenRunning.current) {
      forgetHelp()
    }
  }, [help, hostingHelp, forgetHelp])

  // A help session that never starts here (the screen could not be shown) is
  // ended rather than left open with a code somebody might still type.
  useEffect(() => {
    if (!helpUuid || hostingHelp || helpSeenRunning.current) return undefined

    const timer = setTimeout(() => {
      void bridge.endHelpSession(helpUuid).catch(() => undefined)
      forgetHelp()
      setError('The help session could not start on this computer. Check that AICountly Remote may show your screen, then try again.')
    }, HELP_START_TIMEOUT_MS)

    return () => clearTimeout(timer)
  }, [helpUuid, hostingHelp, forgetHelp])

  // Who is waiting to be let in. Read from the API, never from a peer, so
  // nobody can put the question on this screen by sending a message.
  useEffect(() => {
    if (!helpUuid || !hostingHelp) return undefined

    let cancelled = false
    const read = () =>
      void bridge.helpParticipants(helpUuid).then(
        (next) => {
          if (!cancelled) setParticipants(next)
        },
        () => undefined,
      )

    read()
    const timer = setInterval(read, HELP_POLL_MS)

    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [helpUuid, hostingHelp])

  const openPortal = useCallback((path: string) => {
    setPortalPath(path)
    setPortalHome((count) => count + 1)
    setScreen('portal')
  }, [])

  const openScreenRecording = useCallback(
    () =>
      run(async () => {
        setPermissions(await bridge.requestPermission('screen_capture'))
      }),
    [run],
  )

  const companionUuid = companion?.companionUuid ?? null

  const allowCompanion = useCallback(
    () =>
      run(async () => {
        if (!companionUuid) throw new Error('That request is no longer waiting.')

        setState(await bridge.allowCompanion(companionUuid))
      }),
    [run, companionUuid],
  )

  const declineCompanion = useCallback(
    () =>
      run(async () => {
        if (!companionUuid) return

        setState(await bridge.declineCompanion(companionUuid))
      }),
    [run, companionUuid],
  )

  const chooseMonitor = useCallback(
    (monitor: MonitorOption) =>
      run(async () => {
        if (!companionUuid) return

        setState(await bridge.chooseCompanionMonitor(companionUuid, monitor.id))
      }),
    [run, companionUuid],
  )

  const identifyMonitors = useCallback(() => run(() => bridge.identifyMonitors()), [run])

  const leaveCompanion = useCallback(
    () =>
      run(async () => {
        setState(await bridge.leaveCompanion())
      }),
    [run],
  )

  const openAccessibility = useCallback(
    () =>
      run(async () => {
        setPermissions(await bridge.requestPermission('input_injection'))
      }),
    [run],
  )

  const grantControl = useCallback(
    () =>
      run(async () => {
        const requesterUuid = session?.control.requesterUuid

        // Nobody to grant to — the request must have been withdrawn or
        // already answered elsewhere while this was on screen.
        if (!requesterUuid) throw new Error('That request is no longer waiting.')

        setState(await bridge.grantControl(requesterUuid, shareClipboard, answerSecureDesktop))
        setShareClipboard(false)
        setAnswerSecureDesktop(false)
      }),
    [run, session, shareClipboard, answerSecureDesktop],
  )

  const denyControl = useCallback(
    () =>
      run(async () => {
        setState(await bridge.denyControl())
        setShareClipboard(false)
        setAnswerSecureDesktop(false)
      }),
    [run],
  )

  const unregister = useCallback(
    () =>
      run(async () => {
        // One call: the Rust side revokes this computer on the server with its
        // own device credential, then deletes its key. The server first,
        // because a key removed from a machine whose row is still active leaves
        // a device an administrator can see and nobody can reach — and once the
        // key is gone, nothing is left to prove which machine is asking. (This
        // window used to try the revocation itself, with a portal credential it
        // can never hold; see services/api.ts.) Best effort: an offline
        // computer is still signed out here, and its row is left for the
        // console.
        await bridge.unregisterDevice()

        // Signing the computer out signs its portal out too. Best effort: a
        // portal that was never opened has nothing to forget.
        await bridge.portalAction('sign_out').catch(() => undefined)
        forgetPortalPage()
      }),
    [run],
  )

  // "Sign out": of this app only. The workspace forgets its sign-in and the
  // welcome screen stands in (the Rust side also says so with
  // `portal-sign-in`); the person stays signed in to AICountly in their
  // browser, and this computer stays registered — unattended access and the
  // background service are untouched. A session in progress is not ended: its
  // banner and Stop buttons stay on screen above the welcome screen.
  const signOutOfApp = useCallback(
    () =>
      run(async () => {
        await bridge.portalSignOut()
        setWorkspaceSignIn(true)
        setScreen('portal')
      }),
    [run],
  )

  // Switching unattended access on is a decision the API keeps with a person
  // signed in as themselves, behind its own confirmation — so it is made in
  // Remote → Computers, inside this window, and the next poll brings the
  // switch here.
  const enableUnattended = useCallback(() => openPortal('/devices'), [openPortal])

  // One call, and it is the one that matters. This used to ask the API with a
  // portal credential this window cannot obtain, swallow the refusal, and
  // record the switch as off locally — so the switch appeared to work, and the
  // next poll of `GET /devices/me` put it back, because the server had never
  // been told. The machine tells the server itself now, with its own device
  // credential, and a failure stays a failure.
  const disableUnattended = useCallback(
    () => run(async () => void (await bridge.disableUnattended())),
    [run],
  )

  // Signed in, or not. An administrator who revoked this device signed it out
  // as surely as never having signed in did, so both land on the same screen
  // — and everything the application can do is behind it.
  const revoked = state?.status.status === 'revoked'
  const signedOut = !state || !isEnrolled(state) || revoked

  useEffect(() => {
    if (landed.current || !state) return

    landed.current = true
    if (!signedOut) setScreen((current) => (current === 'home' ? 'portal' : current))
  }, [state, signedOut])

  // Signing in from the welcome screen opens the workspace: the portal,
  // already signed in by the browser sign-in (`browser_sign_in.rs`).
  const wasSignedOut = useRef<boolean | null>(null)
  useEffect(() => {
    if (!state) return
    if (wasSignedOut.current === true && !signedOut) setScreen('portal')
    wasSignedOut.current = signedOut
  }, [state, signedOut])

  useEffect(() => {
    let live = true
    const stops: Array<() => void> = []
    const keep = (stop: () => void) => (live ? stops.push(stop) : stop())

    void bridge.onPortalSignIn(() => setWorkspaceSignIn(true)).then(keep)
    void bridge
      .onBrowserSignIn((status) => {
        if (status.phase !== 'done') return
        // Signed in: back to the workspace, which picks the sign-in up.
        setWorkspaceSignIn((waiting) => {
          if (waiting) setScreen('portal')
          return false
        })
      })
      .then(keep)

    return () => {
      live = false
      stops.forEach((stop) => stop())
    }
  }, [])

  // The portal is only for a signed-in computer; signing out leaves it.
  useEffect(() => {
    if (signedOut && screen === 'portal') setScreen('home')
  }, [signedOut, screen])

  const selectScreen = useCallback(
    (next: Screen) => {
      // "Remote" again, while already on it: back to the dashboard. Coming
      // back to it from another tab finds the person where they were — in a
      // session they connected to, say.
      if (next === 'portal' && screen === 'portal') {
        setPortalPath('/')
        setPortalHome((count) => count + 1)
      }
      setScreen(next)
    },
    [screen],
  )

  const needsScreenRecording =
    about?.platform === 'macOS' && permissions !== null && !isUsable(permissions.screen_capture)

  // Something is waiting on the person at this computer: somebody asking to
  // control it, somebody waiting to be let in, a link from the browser to
  // confirm. Each is a card with its buttons at the bottom, and on the Remote
  // tab the window cannot scroll (the portal is a native layer drawn over a
  // fixed frame) — so with a banner and a notice above it, "Allow control"
  // and "Not now" were below the bottom edge of the window with no way to
  // reach them. While one of them is waiting the portal steps aside and the
  // window is an ordinary scrolling page; it comes back, on the page it was
  // on, the moment the question is answered.
  const incomingRequest =
    state?.incomingRequests?.find((request) => !answeredRequests.includes(request.sessionUuid)) ?? null

  const decisionWaiting =
    incomingRequest !== null ||
    session?.control.state === 'requested' ||
    (hostingHelp && (participants?.waiting.length ?? 0) > 0) ||
    companion?.phase === 'awaiting_confirmation' ||
    companion?.phase === 'choosing_monitor'

  const portalMode = !decisionWaiting && screen === 'portal' && !signedOut && !workspaceSignIn

  // Where a helper types a code in a browser: this deployment's own address.
  const remoteAddress = config ? hostOf(config.apiBaseUrl) : null

  const offline = state?.status.status === 'offline' ? state.status : null

  if (!state || !permissions) {
    return (
      <div className="app">
        <main className="app__main">
          <p className="empty">Starting AICountly Remote…</p>
        </main>
      </div>
    )
  }

  // Signed out, the window is the welcome screen and nothing else. Settings
  // stay reachable from the tray menu, in the ordinary frame.
  if (signedOut && screen !== 'settings') {
    return <WelcomeScreen revoked={revoked} />
  }

  // Registered, but the workspace needs somebody signed in. The whole window
  // — unless a session is running or a question is waiting, whose banners and
  // Stop buttons must stay on screen; then the welcome screen takes only the
  // workspace's place, below them.
  const sessionShowing = session !== null || companion !== null || decisionWaiting
  if (workspaceSignIn && screen !== 'settings' && !sessionShowing) {
    return <WelcomeScreen revoked={false} mode="workspace" />
  }

  return (
    <div className={portalMode ? 'app app--portal' : 'app'}>
      <div className="app__top">
      <header className="app__header">
        <Brand />

        <nav className="app__nav">
          {/*
           * "Remote" is the web portal itself, with its own menus — Dashboard,
           * Start session, Join session, Support requests, Sessions,
           * Computers, Settings — so it matches the browser exactly. The rest
           * are about this computer, and exist only here.
           */}
          {!signedOut ? (
            <NavItem screen="portal" current={screen} onSelect={selectScreen}>
              Remote
            </NavItem>
          ) : null}
          {!signedOut ? (
            <NavItem screen="connect" current={screen} onSelect={selectScreen}>
              Connect
            </NavItem>
          ) : null}
          {!signedOut ? (
            <NavItem screen="help" current={screen} onSelect={selectScreen}>
              Get help
            </NavItem>
          ) : null}
          <NavItem screen="home" current={screen} onSelect={selectScreen}>
            {signedOut ? 'Sign in' : 'This computer'}
          </NavItem>
          {/*
           * Only where it can be used, or has to be switched off: a tab whose
           * only content is "not available" was a door to nowhere.
           */}
          {!signedOut && about?.supportsHosting !== false && (state.unattended.enabled || state.unattended.allowedByPolicy) ? (
            <NavItem screen="unattended" current={screen} onSelect={selectScreen}>
              Unattended access
            </NavItem>
          ) : null}
          <NavItem screen="settings" current={screen} onSelect={selectScreen}>
            App settings
          </NavItem>
        </nav>

        {portalMode && portalOnOwnPage ? <PortalTools /> : null}
        {!signedOut && !workspaceSignIn ? <SignOutTool onSignOut={signOutOfApp} busy={busy} /> : null}
      </header>

        {/*
         * Above everything, on every screen, and still there when the page
         * below is scrolled: who is connected, and the buttons that stop it.
         */}
        <SessionBanner
          state={state}
          computerName={computerName}
          stopShortcut={about?.stopShortcut ?? null}
          onStopControl={stopControl}
          onEndSession={endSession}
        />

        {/* The companion's banner: who is controlling, and Stop. */}
        <CompanionBanner
          state={state}
          computerName={computerName}
          stopShortcut={about?.stopShortcut ?? null}
          onStopControl={stopControl}
          onLeave={leaveCompanion}
        />
      </div>

      <main className="app__main">
        {/*
         * A session with no codec to encode the screen with sends no picture.
         * Said right under the banner, to the person at this computer, with
         * the setting that fixes it.
         */}
        {session && codec && !codecReady(codec) ? (
          <CodecNotice codec={codec} context="session" onOpenSettings={() => setScreen('settings')} />
        ) : null}

        {/*
         * Not connected: said on every screen, with the reason the Rust side
         * gives. It used to be one grey pill on one tab, and the screens that
         * need a connection — Get help, Connect — simply failed.
         */}
        {!signedOut && offline ? (
          <div className="notice notice--warning" role="status">
            <p className="notice__title">This {computerName} is not connected to AICountly Remote</p>
            <p>
              {offline.reason ? `${sentence(offline.reason)} ` : ''}
              Nobody can connect to it, and it cannot start a help session, until it is back.{' '}
              {offline.retryable
                ? 'It keeps trying by itself — check the internet connection if this stays.'
                : 'Sign this computer out and in again under This computer if this stays.'}
            </p>
          </div>
        ) : null}

        {companion && companion.phase === 'awaiting_confirmation' ? (
          <CompanionConfirm
            companion={companion}
            computerName={computerName}
            needsAccessibility={needsAccessibility}
            onAllow={allowCompanion}
            onDecline={declineCompanion}
            onOpenAccessibility={openAccessibility}
            busy={busy}
          />
        ) : null}

        {companion && companion.phase === 'choosing_monitor' ? (
          <MonitorPicker
            companion={companion}
            waitingForAccessibility={needsAccessibility}
            onChoose={chooseMonitor}
            onIdentify={identifyMonitors}
            busy={busy}
          />
        ) : null}

        {needsAccessibility && companion?.phase !== 'awaiting_confirmation' ? (
          <AccessibilityNotice computerName={computerName} onOpen={openAccessibility} busy={busy} />
        ) : null}

        {/*
         * Also above everything, on every screen: a pending request is a
         * decision waiting on the person at this machine, and it must not be
         * hideable by being on the wrong tab when it arrives.
         */}
        {session && session.control.state === 'requested' ? (
          <ControlRequest
            session={session}
            requesterName={session.control.requesterName || session.connectedName || 'Someone'}
            computerName={computerName}
            stopShortcut={about?.stopShortcut ?? null}
            clipboardAllowedByPolicy={allowed?.clipboard_sync ?? false}
            shareClipboard={shareClipboard}
            onShareClipboardChange={setShareClipboard}
            // Windows only. It used to follow "can host a session", which a
            // Mac can — and a Mac was asked about Windows' prompts.
            secureDesktopSupported={about?.supportsSecureDesktop ?? false}
            answerSecureDesktop={answerSecureDesktop}
            onAnswerSecureDesktopChange={setAnswerSecureDesktop}
            onAllow={grantControl}
            onDeny={denyControl}
            busy={busy}
          />
        ) : null}

        {/*
         * Somebody entered this computer's Remote ID (Remote 2.0): asked on
         * every screen. Accepting is the authorisation — the session is
         * hosted here and the screen is shared without another step.
         */}
        {incomingRequest ? (
          <IncomingRequestDialog
            request={incomingRequest}
            stopShortcut={about?.stopShortcut ?? null}
            onDone={() => setAnsweredRequests((done) => [...done.slice(-20), incomingRequest.sessionUuid])}
          />
        ) : null}

        {/* Somebody typed this computer's code: asked on every screen. */}
        {hostingHelp ? (
          <HelpAdmission waiting={participants?.waiting ?? []} onAnswer={answerHelp} busy={busy} />
        ) : null}

        {/*
         * Whether a newer version is published: a prompt when the window
         * opens, then a banner for as long as this one is out of date.
         */}
        <Updates sessionActive={session !== null || companion !== null} onPromptChange={setUpdatePrompt} />

        {about && !about.supported ? (
          <div className="notice notice--warning">
            <p className="notice__title">Not supported on this operating system</p>
            <p>
              AICountly Remote for desktop supports Windows 10 22H2 and Windows 11. This build is
              running on {about.platform}, where screen sharing and remote control are not
              available.
            </p>
          </div>
        ) : null}

        {error ? <div className="notice notice--danger">{error}</div> : null}

        {screen === 'portal' && !signedOut && workspaceSignIn ? (
          <WelcomeScreen revoked={false} mode="workspace" />
        ) : screen === 'portal' && !signedOut ? (
          <PortalView
            path={portalPath}
            navigateKey={portalHome}
            hidden={updatePrompt || decisionWaiting}
            signInPage={!portalOnOwnPage}
          />
        ) : screen === 'connect' ? (
          <ConnectScreen
            onConnect={(computer) => openPortal(`/connect/${encodeURIComponent(computer.uuid)}`)}
            onConnectById={(remoteId) => openPortal(`/connect?remoteId=${remoteId}`)}
            onJoin={(code) => openPortal(`/join?code=${code}`)}
            onManage={() => openPortal('/devices')}
          />
        ) : screen === 'help' ? (
          <GetHelp
            computerName={computerName}
            help={help}
            hosting={hostingHelp}
            participants={participants}
            canHost={about?.supportsHosting ?? false}
            needsScreenRecording={needsScreenRecording}
            onOpenScreenRecording={openScreenRecording}
            onStart={startHelp}
            onAnswer={answerHelp}
            onEnd={endHelp}
            codec={codec}
            onOpenSettings={() => setScreen('settings')}
            remoteAddress={remoteAddress}
            offline={offline !== null}
            busy={busy}
          />
        ) : screen === 'unattended' ? (
          <UnattendedCard
            state={state}
            onEnable={enableUnattended}
            onDisable={disableUnattended}
            busy={busy}
          />
        ) : screen === 'settings' && config ? (
          <SettingsPage
            config={config}
            about={about}
            onSave={async (next) => {
              let saved = false

              await run(async () => {
                setConfig(await bridge.saveConfiguration(next))
                saved = true
              })

              return saved
            }}
            onConfigChange={setConfig}
            onSignOut={!signedOut && !workspaceSignIn ? signOutOfApp : undefined}
            busy={busy}
          />
        ) : (
          <>
            {about && about.supportsCompanion && !about.supportsHosting && !companion ? (
              <HowItWorks
                computerName={computerName}
                stopShortcut={about.stopShortcut}
                onOpenRemote={() => selectScreen('portal')}
              />
            ) : null}

            {needsScreenRecording && about?.supportsHosting ? (
              <ScreenRecordingNotice computerName={computerName} onOpen={openScreenRecording} busy={busy} />
            ) : null}

            {/*
             * Remote 2.0: this computer's permanent Remote ID and temporary
             * password, so somebody can ask to connect without a code being
             * read out each time.
             */}
            {!signedOut && about?.supportsHosting && state.remoteId ? (
              <ReceiveCard
                state={state}
                canHost={about.supported}
                needsPermission={needsScreenRecording}
                onOpenPermissions={openScreenRecording}
                onStateChange={setState}
              />
            ) : null}

            {/*
             * The thing most people open this application for, said on the
             * screen that is about this computer: it used to be one of six
             * tabs and mentioned nowhere else.
             */}
            {about?.supportsHosting && !session && !companion ? (
              <section className="card" aria-labelledby="need-help-title">
                <h2 className="card__title" id="need-help-title">
                  Need help on this {computerName}?
                </h2>
                <p className="card__subtitle">
                  Get a code, read it to the person helping you, and let them in. They see your screen, and use your
                  mouse and keyboard only if you say so.
                </p>
                <button type="button" className="btn btn--primary" onClick={() => selectScreen('help')}>
                  Get help
                </button>
              </section>
            ) : null}

            <DeviceCard state={state} computerName={computerName} onUnregister={unregister} busy={busy} />

            <PermissionsCard
              permissions={permissions}
              allowed={allowed}
              companionOnly={about ? about.supportsCompanion && !about.supportsHosting : false}
            />

            <ComputerHistory recent={state.recentSessions} />
          </>
        )}
      </main>
    </div>
  )
}

/**
 * How somebody gets help on this computer, in the order they do it.
 *
 * The picture comes from the portal's own screen share and the mouse and
 * keyboard from this application (docs/desktop/CONTROL_COMPANION.md), so the
 * steps cross between the two — which is exactly why they are written down
 * here rather than left for somebody to discover.
 */
function HowItWorks({
  computerName,
  stopShortcut,
  onOpenRemote,
}: {
  computerName: string
  stopShortcut: string
  onOpenRemote: () => void
}) {
  return (
    <section className="card how-it-works" aria-labelledby="how-it-works-title">
      <h2 className="card__title" id="how-it-works-title">
        Getting help on this {computerName}
      </h2>
      <ol className="how-it-works__steps">
        <li>
          In <strong>Remote</strong>, start a session and give the person helping you its code.
        </li>
        <li>Admit them when they join, then share your entire screen.</li>
        <li>
          Choose <strong>Enable control from this computer</strong> and confirm here. Whenever they ask to
          use the mouse and keyboard, you decide.
        </li>
      </ol>
      <p className="card__subtitle">
        Stop control at any time with <kbd>{stopShortcut}</kbd>, from the banner, or from the{' '}
        {computerName === 'Mac' ? 'menu bar' : 'tray'} icon.
      </p>
      <div className="how-it-works__actions">
        <button type="button" className="btn btn--primary" onClick={onOpenRemote}>
          Open Remote
        </button>
      </div>
    </section>
  )
}

/** `https://remote.aicountly.com/api` → `remote.aicountly.com`. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null
  } catch {
    return null
  }
}

/** A reason from the Rust side as a sentence: capitalised, and ended. */
function sentence(reason: string): string {
  const text = reason.trim()
  if (!text) return ''

  const capitalised = text.charAt(0).toUpperCase() + text.slice(1)

  return /[.!?]$/.test(capitalised) ? capitalised : `${capitalised}.`
}

function NavItem({
  screen,
  current,
  onSelect,
  children,
}: {
  screen: Screen
  current: Screen
  onSelect: (screen: Screen) => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      className={`app__nav-item${current === screen ? ' app__nav-item--active' : ''}`}
      onClick={() => onSelect(screen)}
      aria-current={current === screen ? 'page' : undefined}
    >
      {children}
    </button>
  )
}
