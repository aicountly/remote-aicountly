import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { BrowserSignInStatus } from '../../services/tauri'

/**
 * The welcome screen: the approved design, the browser sign-in's states as
 * the Rust side reports them, the appearance choice, and support that needs
 * no account.
 */

const listeners: Array<(status: BrowserSignInStatus) => void> = []

const bridge = vi.hoisted(() => ({
  browserSignInStatus: vi.fn(),
  browserSignInStart: vi.fn(),
  browserSignInReopen: vi.fn(),
  browserSignInCancel: vi.fn(),
  browserSignInReset: vi.fn(),
  browserSignInTwoStep: vi.fn(),
  onBrowserSignIn: vi.fn(),
  openPublicSupport: vi.fn(),
  emailSupport: vi.fn(),
  describeError: (caught: unknown, fallback: string) => (typeof caught === 'string' ? caught : fallback),
}))
vi.mock('../../services/tauri', () => bridge)

const { STALE_DONE_MS, WelcomeScreen, readTheme, retryIntent, viewFor } = await import('./WelcomeScreen')

const idle: BrowserSignInStatus = { phase: 'idle', intent: 'sign_in', message: null }
const waiting = (intent: BrowserSignInStatus['intent']): BrowserSignInStatus => ({ phase: 'waiting', intent, message: null })

function push(status: BrowserSignInStatus) {
  act(() => listeners.forEach((listener) => listener(status)))
}

beforeEach(() => {
  listeners.length = 0
  window.localStorage.clear()
  for (const fn of Object.values(bridge)) if (typeof fn === 'function' && 'mockReset' in fn) fn.mockReset()
  bridge.browserSignInStatus.mockResolvedValue(idle)
  bridge.onBrowserSignIn.mockImplementation(async (handler: (status: BrowserSignInStatus) => void) => {
    listeners.push(handler)
    return () => undefined
  })
  bridge.browserSignInStart.mockImplementation(async (intent: BrowserSignInStatus['intent']) => waiting(intent))
  bridge.browserSignInCancel.mockResolvedValue({ ...idle, phase: 'cancelled' })
  bridge.browserSignInReset.mockResolvedValue(idle)
  bridge.browserSignInReopen.mockResolvedValue(waiting('sign_in'))
})

describe('WelcomeScreen', () => {
  it('renders the approved welcome with its assets and empty decorative alt', () => {
    const { container } = render(<WelcomeScreen revoked={false} />)

    expect(screen.getByRole('heading', { name: 'Welcome to Remote.' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Sign in with AICountly/ })).toBeInTheDocument()
    expect(screen.getByText('Opens in your default browser')).toBeInTheDocument()
    expect(screen.getByAltText('AICountly. Your business counts on us.')).toBeInTheDocument()
    const devices = container.querySelector('img.devices')
    expect(devices?.getAttribute('alt')).toBe('')
    expect(devices?.getAttribute('src')).toMatch(/connected-devices/)
  })

  it('signs in through the browser and shows the waiting state', async () => {
    render(<WelcomeScreen revoked={false} />)
    await userEvent.click(screen.getByRole('button', { name: /Sign in with AICountly/ }))

    expect(bridge.browserSignInStart).toHaveBeenCalledWith('sign_in')
    expect(await screen.findByRole('heading', { name: 'Continue in your browser.' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Reopen browser/ })).toBeInTheDocument()
  })

  it('creates an account with the register intent', async () => {
    render(<WelcomeScreen revoked={false} />)
    await userEvent.click(screen.getByRole('button', { name: 'Create an account' }))

    expect(bridge.browserSignInStart).toHaveBeenCalledWith('register')
    expect(await screen.findByText(/verify your email/)).toBeInTheDocument()
  })

  it('cancels back to the welcome view', async () => {
    render(<WelcomeScreen revoked={false} />)
    await userEvent.click(screen.getByRole('button', { name: /Sign in with AICountly/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(await screen.findByRole('heading', { name: 'Welcome to Remote.' })).toBeInTheDocument()
    expect(screen.getByText('Sign-in cancelled.')).toBeInTheDocument()
  })

  it('shows each failure with a way forward', async () => {
    render(<WelcomeScreen revoked={false} />)
    await waitFor(() => expect(listeners.length).toBe(1))

    push({ phase: 'launch_failed', intent: 'sign_in', message: null })
    expect(await screen.findByRole('heading', { name: 'Your browser didn’t open.' })).toBeInTheDocument()

    push({ phase: 'expired', intent: 'register', message: null })
    expect(await screen.findByRole('heading', { name: 'Sign-in link expired.' })).toBeInTheDocument()
    expect(screen.getByText(/on this computer or another device/)).toBeInTheDocument()

    push({ phase: 'denied', intent: 'sign_in', message: 'This device was revoked by an administrator.' })
    expect(await screen.findByText('This device was revoked by an administrator.')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Back to welcome' }))
    expect(bridge.browserSignInReset).toHaveBeenCalled()
  })

  it('opens public support without starting any sign-in, and offers email and copy', async () => {
    bridge.openPublicSupport.mockRejectedValue('no browser')
    render(<WelcomeScreen revoked={false} />)

    await userEvent.click(screen.getByRole('button', { name: /Need remote assistance\?/ }))

    expect(bridge.openPublicSupport).toHaveBeenCalled()
    expect(bridge.browserSignInStart).not.toHaveBeenCalled()
    expect(screen.getByText('support@aicountly.com')).toBeVisible()

    await userEvent.click(screen.getByRole('button', { name: 'Email support' }))
    expect(bridge.emailSupport).toHaveBeenCalled()

    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await userEvent.click(screen.getByRole('button', { name: 'Copy email address' }))
    expect(await screen.findByText(/Copy failed/)).toBeInTheDocument()
    expect(window.getSelection()?.toString()).toBe('support@aicountly.com')
  })

  it('asks for the two-step code, sends it once, and shows a refusal', async () => {
    render(<WelcomeScreen revoked={false} />)
    await waitFor(() => expect(listeners.length).toBe(1))

    push({ phase: 'two_step', intent: 'sign_in', message: null })
    expect(await screen.findByRole('heading', { name: 'Enter your verification code.' })).toBeInTheDocument()
    const verify = screen.getByRole('button', { name: 'Verify' })
    expect(verify).toBeDisabled()

    bridge.browserSignInTwoStep.mockResolvedValue({
      phase: 'two_step',
      intent: 'sign_in',
      message: 'That code is not right.',
    })
    const field = screen.getByLabelText('Verification code')
    expect(field.getAttribute('autocomplete')).toBe('one-time-code')
    await userEvent.type(field, ' 123 456 ')
    await userEvent.click(verify)

    expect(bridge.browserSignInTwoStep).toHaveBeenCalledTimes(1)
    expect(bridge.browserSignInTwoStep).toHaveBeenCalledWith('123 456')
    expect(await screen.findByText('That code is not right.')).toBeInTheDocument()
    expect(screen.getByLabelText('Verification code')).toHaveValue('')

    push({ phase: 'verifying', intent: 'sign_in', message: null })
    expect(await screen.findByText('Checking the code…')).toBeInTheDocument()
    expect(screen.getByLabelText('Verification code')).toBeDisabled()
  })

  it('cancels from the two-step panel', async () => {
    render(<WelcomeScreen revoked={false} />)
    await waitFor(() => expect(listeners.length).toBe(1))
    push({ phase: 'two_step', intent: 'register', message: null })

    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(bridge.browserSignInCancel).toHaveBeenCalled()
    expect(await screen.findByText('Sign-in cancelled.')).toBeInTheDocument()
  })

  it('remembers the appearance choice', async () => {
    const { container } = render(<WelcomeScreen revoked={false} />)
    expect(container.querySelector('.welcome')?.getAttribute('data-theme')).toBe('system')

    await userEvent.selectOptions(screen.getByLabelText('Appearance'), 'dark')

    expect(container.querySelector('.welcome')?.getAttribute('data-theme')).toBe('dark')
    expect(readTheme()).toBe('dark')
  })

  it('resets a finished sign-in left over from before a sign-out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      bridge.browserSignInStatus.mockResolvedValue({ phase: 'done', intent: 'sign_in', message: null })
      render(<WelcomeScreen revoked />)
      expect(await screen.findByRole('heading', { name: 'Opening your workspace.' })).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(STALE_DONE_MS)
      })

      expect(bridge.browserSignInReset).toHaveBeenCalled()
      expect(await screen.findByRole('heading', { name: 'Welcome to Remote.' })).toBeInTheDocument()
      expect(screen.getByText(/was signed out of AICountly Remote/)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says when an administrator signed the computer out', () => {
    render(<WelcomeScreen revoked />)
    expect(screen.getByText(/was signed out of AICountly Remote/)).toBeInTheDocument()
  })
})

describe('welcome helpers', () => {
  it('maps phases to panels', () => {
    expect(viewFor('idle')).toBe('welcome')
    expect(viewFor('cancelled')).toBe('welcome')
    expect(viewFor('processing')).toBe('waiting')
    expect(viewFor('unavailable')).toBe('recovery')
    expect(viewFor('two_step')).toBe('two_step')
    expect(viewFor('verifying')).toBe('two_step')
  })

  it('retries the remembered intent, but signs in after an expired registration', () => {
    expect(retryIntent({ phase: 'launch_failed', intent: 'register', message: null })).toBe('register')
    expect(retryIntent({ phase: 'expired', intent: 'register', message: null })).toBe('sign_in')
  })

  it('ignores an unknown stored theme', () => {
    expect(readTheme({ getItem: () => 'neon' })).toBe('system')
  })
})
