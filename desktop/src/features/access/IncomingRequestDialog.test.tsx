import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { IncomingRequest } from '../../types/agent'

const bridge = vi.hoisted(() => ({
  answerRequest: vi.fn(),
  describeError: (caught: unknown, fallback: string) => (typeof caught === 'string' ? caught : fallback),
}))

vi.mock('../../services/tauri', () => bridge)

const { IncomingRequestDialog } = await import('./IncomingRequestDialog')

/**
 * Accepting a Remote ID request is the whole authorisation — the screen is
 * shared straight after — so the dialog must make an accidental accept hard.
 */

function request(overrides: Partial<IncomingRequest> = {}): IncomingRequest {
  return {
    sessionUuid: 's-1',
    participantUuid: 'p-1',
    requesterName: 'Asha Rao',
    requesterVerified: true,
    companyName: 'Northwind',
    method: 'APPROVAL',
    requestedControl: true,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  }
}

beforeEach(() => {
  bridge.answerRequest.mockReset()
  bridge.answerRequest.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('IncomingRequestDialog', () => {
  it('names the verified account and what they asked for, and focuses no button', () => {
    render(<IncomingRequestDialog request={request()} stopShortcut="Ctrl+Alt+Shift+S" onDone={vi.fn()} />)

    expect(screen.getByRole('alertdialog', { name: /asha rao wants to connect/i })).toBeInTheDocument()
    expect(screen.getByText(/signed in to aicountly/i)).toBeInTheDocument()
    expect(screen.getByText('View and control')).toBeInTheDocument()
    expect(screen.getByText('Ctrl+Alt+Shift+S')).toBeInTheDocument()
    expect(document.activeElement?.tagName).not.toBe('BUTTON')
  })

  it('accepts view only unless control is ticked', async () => {
    const onDone = vi.fn()
    render(<IncomingRequestDialog request={request()} stopShortcut={null} onDone={onDone} />)

    await userEvent.click(screen.getByRole('button', { name: /accept & connect/i }))

    expect(bridge.answerRequest).toHaveBeenCalledWith('s-1', true, false)
    await waitFor(() => expect(onDone).toHaveBeenCalled())
  })

  it('grants control only when asked for and ticked', async () => {
    render(<IncomingRequestDialog request={request()} stopShortcut={null} onDone={vi.fn()} />)

    await userEvent.click(screen.getByRole('checkbox', { name: /mouse and keyboard/i }))
    await userEvent.click(screen.getByRole('button', { name: /accept & connect/i }))

    expect(bridge.answerRequest).toHaveBeenCalledWith('s-1', true, true)
  })

  it('offers no control checkbox for a view-only request', () => {
    render(<IncomingRequestDialog request={request({ requestedControl: false })} stopShortcut={null} onDone={vi.fn()} />)

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.getByText('View only')).toBeInTheDocument()
  })

  it('declines on Escape', async () => {
    render(<IncomingRequestDialog request={request()} stopShortcut={null} onDone={vi.fn()} />)

    await userEvent.keyboard('{Escape}')

    expect(bridge.answerRequest).toHaveBeenCalledWith('s-1', false, false)
  })

  it('cannot be accepted once expired, and closes without calling the server', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const onDone = vi.fn()
    render(
      <IncomingRequestDialog
        request={request({ expiresAt: new Date(Date.now() + 2_000).toISOString() })}
        stopShortcut={null}
        onDone={onDone}
      />,
    )

    await act(async () => {
      vi.advanceTimersByTime(3_000)
    })

    expect(screen.getByText(/this request has expired/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /accept & connect/i })).toBeDisabled()

    screen.getByRole('button', { name: 'Close' }).click()
    expect(onDone).toHaveBeenCalled()
    expect(bridge.answerRequest).not.toHaveBeenCalled()
  })

  it('says so when the answer did not reach the server', async () => {
    bridge.answerRequest.mockRejectedValue('This request was already answered.')
    const onDone = vi.fn()
    render(<IncomingRequestDialog request={request()} stopShortcut={null} onDone={onDone} />)

    await userEvent.click(screen.getByRole('button', { name: /decline/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent('This request was already answered.')
    expect(onDone).not.toHaveBeenCalled()
  })
})
