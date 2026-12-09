import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'

import * as bridge from '../../services/tauri'
import type { BrowserSignInIntent, BrowserSignInPhase, BrowserSignInStatus } from '../../services/tauri'
import corporate from './assets/aicountly-corporate.webp'
import devices from './assets/connected-devices.webp'
import logo from './assets/remote-logo.webp'
import './welcome.css'

/**
 * What a signed-out computer shows: the approved welcome design
 * (docs/desktop/WELCOME_SIGN_IN.md).
 *
 * Signing in and creating an account both happen in the person's own default
 * browser — never in a window of this application — and come back on the
 * `aicountlyremote:` link, which the Rust side checks and redeems
 * (`src-tauri/src/browser_sign_in.rs`). This screen only renders where that
 * attempt stands, and asks for it to start, reopen or stop.
 *
 * When the person has AICountly Remote two-step verification on, the sign-in
 * stops after the browser for the code from their authenticator app (or a
 * recovery code). That code is the only thing typed here — never a password —
 * and it is sent once to Remote and kept nowhere.
 *
 * "Need remote assistance?" needs no account and starts nothing: it opens the
 * public support page, with the support address to email or copy when no
 * browser does.
 */

export type ThemePreference = 'system' | 'light' | 'dark'

const THEME_KEY = 'aicountly-remote.appearance'
const SUPPORT_EMAIL = 'support@aicountly.com'

export function readTheme(storage: Pick<Storage, 'getItem'> | null = safeStorage()): ThemePreference {
  const stored = storage?.getItem(THEME_KEY)
  return stored === 'light' || stored === 'dark' ? stored : 'system'
}

export function writeTheme(theme: ThemePreference, storage: Pick<Storage, 'setItem'> | null = safeStorage()) {
  try {
    storage?.setItem(THEME_KEY, theme)
  } catch {
    // A storage that refuses costs the remembered choice, not the choice.
  }
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

type View = 'welcome' | 'waiting' | 'two_step' | 'recovery'

/** Which of the three panels a phase is shown on. */
export function viewFor(phase: BrowserSignInPhase): View {
  switch (phase) {
    case 'waiting':
    case 'processing':
    case 'done':
      return 'waiting'
    case 'two_step':
    case 'verifying':
      return 'two_step'
    case 'launch_failed':
    case 'denied':
    case 'expired':
    case 'unavailable':
    case 'failed':
      return 'recovery'
    default:
      return 'welcome'
  }
}

/** The recovery panel's words for a phase. */
export function recoveryCopy(status: BrowserSignInStatus): { heading: string; message: string; retry: string } {
  const again = status.intent === 'register' ? 'Start again' : 'Try again'

  switch (status.phase) {
    case 'launch_failed':
      return {
        heading: 'Your browser didn’t open.',
        message: 'Check that this computer has a default browser, then try again.',
        retry: 'Try again',
      }
    case 'denied':
      return {
        heading: 'Sign-in wasn’t allowed.',
        message:
          status.message ??
          'This AICountly account can’t register this computer. Try another account, or ask your administrator.',
        retry: 'Sign in again',
      }
    case 'expired':
      return status.intent === 'register'
        ? {
            heading: 'Sign-in link expired.',
            message:
              'If you finished creating your account — on this computer or another device — sign in to continue.',
            retry: 'Sign in',
          }
        : {
            heading: 'Sign-in link expired.',
            message: 'Start again to continue in your browser.',
            retry: again,
          }
    case 'unavailable':
      return {
        heading: 'AICountly couldn’t be reached.',
        message: 'Check your internet connection, then try again.',
        retry: 'Try again',
      }
    default:
      return {
        heading: 'Sign-in didn’t finish.',
        message: status.message ?? 'Something stopped the sign-in. Start again to continue in your browser.',
        retry: again,
      }
  }
}

/** Which intent "Try again" starts. An expired registration signs in: the account may already exist. */
export function retryIntent(status: BrowserSignInStatus): BrowserSignInIntent {
  if (status.phase === 'expired' || status.phase === 'denied') return 'sign_in'
  return status.intent
}

const IDLE: BrowserSignInStatus = { phase: 'idle', intent: 'sign_in', message: null }

/** How long a finished sign-in may stay on this screen before it is treated as left over. */
export const STALE_DONE_MS = 3000

/**
 * `device`: this computer is not signed in — signing in registers it.
 * `workspace`: it is, but the workspace (the web portal) needs somebody signed
 * in; the portal's own sign-in page is never shown in this window.
 */
export type WelcomeMode = 'device' | 'workspace'

export function WelcomeScreen({ revoked, mode = 'device' }: { revoked: boolean; mode?: WelcomeMode }) {
  const [theme, setTheme] = useState<ThemePreference>(() => readTheme())
  const [status, setStatus] = useState<BrowserSignInStatus>(IDLE)
  const [pending, setPending] = useState(false)
  const [fallback, setFallback] = useState(false)
  const [copyStatus, setCopyStatus] = useState('')
  const [code, setCode] = useState('')
  const address = useRef<HTMLSpanElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  const view = viewFor(status.phase)

  // The status the Rust side holds is the truth; the window only mirrors it.
  useEffect(() => {
    let dispose: (() => void) | undefined
    let live = true

    void bridge.browserSignInStatus().then((next) => live && setStatus(next))
    void bridge.onBrowserSignIn((next) => setStatus(next)).then((stop) => {
      if (live) dispose = stop
      else stop()
    })

    return () => {
      live = false
      dispose?.()
    }
  }, [])

  // This screen is only shown while the computer is signed out, so a sign-in
  // still marked done is left over from before a sign-out or revocation —
  // unless the workspace is about to replace this screen. Give it a moment,
  // then start from the welcome panel rather than "Opening your workspace".
  useEffect(() => {
    if (status.phase !== 'done') return
    const timer = window.setTimeout(() => {
      void bridge
        .browserSignInReset()
        .then(setStatus)
        .catch(() => setStatus(IDLE))
    }, STALE_DONE_MS)
    return () => window.clearTimeout(timer)
  }, [status.phase])

  // Each panel change moves focus to its heading, so a screen reader hears it.
  const firstView = useRef(true)
  useEffect(() => {
    if (firstView.current) {
      firstView.current = false
      return
    }
    heading.current?.focus()
  }, [view])

  const call = useCallback(async (action: () => Promise<BrowserSignInStatus>) => {
    setPending(true)
    try {
      setStatus(await action())
    } catch (caught) {
      setStatus({
        phase: 'failed',
        intent: status.intent,
        message: bridge.describeError(caught, 'The sign-in could not be started.'),
      })
    } finally {
      setPending(false)
    }
  }, [status.intent])

  const start = (intent: BrowserSignInIntent) => {
    if (pending) return
    void call(() => bridge.browserSignInStart(intent))
  }

  const verifying = pending || status.phase === 'verifying'

  const submitCode = (event: FormEvent) => {
    event.preventDefault()
    if (verifying) return
    const answer = code.trim()
    setCode('')
    void call(() => bridge.browserSignInTwoStep(answer))
  }

  const chooseTheme = (next: ThemePreference) => {
    setTheme(next)
    writeTheme(next)
  }

  const openSupport = async () => {
    setFallback(true)
    setCopyStatus('')
    try {
      await bridge.openPublicSupport()
    } catch {
      // The fallback is already showing.
    }
  }

  const emailSupport = async () => {
    try {
      await bridge.emailSupport()
    } catch {
      setCopyStatus('No email app opened. Copy the address instead.')
    }
  }

  const copyAddress = async () => {
    try {
      await navigator.clipboard.writeText(SUPPORT_EMAIL)
      setCopyStatus('Email address copied.')
    } catch {
      const node = address.current
      const selection = window.getSelection()
      if (node && selection) {
        const range = document.createRange()
        range.selectNodeContents(node)
        selection.removeAllRanges()
        selection.addRange(range)
      }
      setCopyStatus('Copy failed — the address is selected; press Ctrl+C.')
    }
  }

  const registering = status.intent === 'register'
  const recovery = recoveryCopy(status)

  return (
    <main className="welcome remote" data-theme={theme}>
      <aside className="hero" aria-label="AICountly Remote">
        <div className="brand">
          <img src={logo} alt="" width={64} height={64} />
          <span>
            AICountly <strong>Remote</strong>
          </span>
        </div>
        <div className="statement">
          <h1>
            Distance is no<span>longer a limit.</span>
          </h1>
          <p>Your workspace. Your devices. Wherever you are.</p>
        </div>
        <img className="devices" src={devices} width={1620} height={900} alt="" />
      </aside>

      <section className="panel" aria-label="Account access">
        <div className="brand compact">
          <img src={logo} alt="" width={39} height={39} />
          <span>
            AICountly <strong>Remote</strong>
          </span>
        </div>

        <label className="theme-picker" title="Appearance">
          <span className="visually-hidden">Appearance</span>
          <select
            data-preference="theme"
            value={theme}
            onChange={(event) => chooseTheme(event.target.value as ThemePreference)}
          >
            <option value="system">Use system appearance</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>

        <div className="auth">
          <div className="corporate">
            <img src={corporate} width={1200} height={630} alt="AICountly. Your business counts on us." />
          </div>

          {view === 'welcome' ? (
            <div data-view="welcome">
              {revoked ? (
                <p className="notice-line" role="status">
                  This computer was signed out of AICountly Remote. Sign in again to use it.
                </p>
              ) : null}
              <h2 tabIndex={-1} ref={heading}>
                {mode === 'workspace' ? 'Welcome back.' : 'Welcome to Remote.'}
              </h2>
              <p>{mode === 'workspace' ? 'Sign in to open your workspace.' : 'Sign in to access your remote devices.'}</p>
              <button
                className="primary"
                type="button"
                data-action="sign-in"
                disabled={pending}
                onClick={() => start('sign_in')}
              >
                Sign in with AICountly <span aria-hidden="true">↗</span>
              </button>
              <small className="browser-hint">Opens in your default browser</small>
              <p className="account" hidden={mode === 'workspace'}>
                New to AICountly?{' '}
                <button
                  type="button"
                  className="link"
                  data-action="register"
                  disabled={pending}
                  onClick={() => start('register')}
                >
                  Create an account
                </button>
              </p>
              {status.phase === 'cancelled' ? (
                <p className="status" role="status">
                  Sign-in cancelled.
                </p>
              ) : null}
            </div>
          ) : null}

          {view === 'waiting' ? (
            <div data-view="waiting">
              <h2 tabIndex={-1} ref={heading}>
                {status.phase === 'waiting' ? 'Continue in your browser.' : 'Opening your workspace.'}
              </h2>
              <p data-field="browser-instructions">
                {status.phase !== 'waiting'
                  ? 'You’re signed in. Setting up this computer…'
                  : registering
                    ? 'Create your account there and verify your email. Your workspace will open here when you finish.'
                    : status.intent === 'choose_account'
                      ? 'Choose the account to use there. Your workspace will open here with it.'
                      : status.intent === 'add_account'
                        ? 'Sign in to the other account there. Your workspace will open here with it.'
                        : 'Complete sign-in there. Your workspace will open here when you finish.'}
              </p>
              <p className="status" role="status" data-field="auth-status">
                {status.phase === 'processing' ? 'Finishing sign-in…' : ''}
              </p>
              {status.phase === 'waiting' ? (
                <>
                  <button
                    className="primary"
                    type="button"
                    data-action="reopen"
                    disabled={pending}
                    onClick={() => !pending && void call(() => bridge.browserSignInReopen())}
                  >
                    Reopen browser <span aria-hidden="true">↗</span>
                  </button>
                  <button
                    className="link secondary"
                    type="button"
                    data-action="cancel"
                    onClick={() => void call(() => bridge.browserSignInCancel())}
                  >
                    Cancel
                  </button>
                </>
              ) : null}
            </div>
          ) : null}

          {view === 'two_step' ? (
            <form data-view="two-step" onSubmit={submitCode}>
              <h2 tabIndex={-1} ref={heading}>
                Enter your verification code.
              </h2>
              <p>
                Two-step verification is on for your AICountly Remote account. Enter the 6-digit code from your
                authenticator app, or one of your recovery codes.
              </p>
              <label className="code-field">
                <span>Verification code</span>
                <input
                  type="text"
                  name="one-time-code"
                  autoComplete="one-time-code"
                  autoCapitalize="characters"
                  spellCheck={false}
                  maxLength={64}
                  value={code}
                  disabled={verifying}
                  onChange={(event) => setCode(event.target.value)}
                  aria-describedby="two-step-status"
                />
              </label>
              <p className="status" role="status" id="two-step-status" data-field="two-step-status">
                {status.phase === 'verifying' ? 'Checking the code…' : (status.message ?? '')}
              </p>
              <button className="primary" type="submit" data-action="verify" disabled={verifying || !code.trim()}>
                Verify
              </button>
              <button
                className="link secondary"
                type="button"
                data-action="cancel"
                onClick={() => void call(() => bridge.browserSignInCancel())}
              >
                Cancel
              </button>
            </form>
          ) : null}

          {view === 'recovery' ? (
            <div data-view="recovery">
              <h2 tabIndex={-1} ref={heading} data-field="error-heading">
                {recovery.heading}
              </h2>
              <p data-field="error-message">{recovery.message}</p>
              <button
                className="primary"
                type="button"
                data-action="retry"
                disabled={pending}
                onClick={() => start(retryIntent(status))}
              >
                {recovery.retry} <span aria-hidden="true">↗</span>
              </button>
              <button
                className="link secondary"
                type="button"
                data-action="back"
                onClick={() => void call(() => bridge.browserSignInReset())}
              >
                Back to welcome
              </button>
            </div>
          ) : null}

          <div className="assistance">
            <button type="button" className="help" data-action="public-support" onClick={() => void openSupport()}>
              <span className="help-icon" aria-hidden="true">
                <i />
              </span>
              <span>
                <strong>Need remote assistance?</strong>
                <small>Contact support without signing in</small>
              </span>
              <span className="chevron" aria-hidden="true">
                ›
              </span>
            </button>
            <div className="fallback" data-region="support-fallback" hidden={!fallback}>
              <p>Contact AICountly Remote support by email.</p>
              <span className="address" ref={address}>
                {SUPPORT_EMAIL}
              </span>
              <button className="link" type="button" data-action="email-support" onClick={() => void emailSupport()}>
                Email support
              </button>{' '}
              <button
                className="link"
                type="button"
                data-action="copy-support-email"
                onClick={() => void copyAddress()}
              >
                Copy email address
              </button>
              <span role="status" data-field="copy-status">
                {copyStatus}
              </span>
            </div>
          </div>
        </div>
      </section>
    </main>
  )
}
