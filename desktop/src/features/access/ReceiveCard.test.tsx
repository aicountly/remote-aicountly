import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AccessState, AgentState } from '../../types/agent'

const bridge = vi.hoisted(() => ({
  revealTemporaryPassword: vi.fn(),
  regenerateTemporaryPassword: vi.fn(),
  updateAccess: vi.fn(),
  stopAllIncoming: vi.fn(),
  getState: vi.fn(),
  renameThisComputer: vi.fn(),
  describeError: (caught: unknown, fallback: string) => (typeof caught === 'string' ? caught : fallback),
}))

vi.mock('../../services/tauri', () => bridge)

const { ReceiveCard, invitationText } = await import('./ReceiveCard')

function access(overrides: Partial<AccessState> = {}): AccessState {
  return {
    incomingRequestsEnabled: true,
    incomingStoppedAt: null,
    temporaryPassword: {
      enabled: true,
      autoAccept: false,
      allowControl: true,
      live: true,
      expiresAt: '2026-12-08T12:15:00Z',
    },
    ...overrides,
  }
}

function state(overrides: Partial<AgentState> = {}): AgentState {
  return {
    status: { status: 'online' },
    deviceName: 'WS-01',
    deviceUuid: 'device-uuid',
    companyName: 'Northwind',
    keyFingerprint: 'AAAA BBBB',
    unattended: { enabled: false, enabledAt: null, lastUsedAt: null, allowedByPolicy: true },
    allowedCapabilities: null,
    agentVersion: '2.0.0',
    recentSessions: [],
    remoteId: '482 719 603',
    nameVersion: 1,
    access: access(),
    incomingRequests: [],
    ...overrides,
  }
}

function renderCard(overrides: Partial<AgentState> = {}, onStateChange = vi.fn()) {
  return render(
    <ReceiveCard
      state={state(overrides)}
      canHost
      needsPermission={false}
      onOpenPermissions={vi.fn()}
      onStateChange={onStateChange}
    />,
  )
}

beforeEach(() => {
  for (const fn of [bridge.revealTemporaryPassword, bridge.regenerateTemporaryPassword, bridge.updateAccess, bridge.stopAllIncoming, bridge.getState, bridge.renameThisComputer]) {
    fn.mockReset()
  }
})

describe('ReceiveCard', () => {
  it('shows the Remote ID and keeps the password masked until asked', async () => {
    bridge.revealTemporaryPassword.mockResolvedValue({ formatted: 'ABCD-EFGH-JKMN', expiresAt: '2026-12-08T12:15:00Z' })
    renderCard()

    expect(screen.getByText('482 719 603')).toBeInTheDocument()
    expect(screen.getByText('Ready to receive')).toBeInTheDocument()
    expect(screen.queryByText('ABCD-EFGH-JKMN')).not.toBeInTheDocument()
    expect(bridge.revealTemporaryPassword).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: /show temporary password/i }))

    expect(await screen.findByText('ABCD-EFGH-JKMN')).toBeInTheDocument()
  })

  it('never puts the password in the invitation', () => {
    const text = invitationText('482 719 603')
    expect(text).toContain('482 719 603')
    expect(text.toLowerCase()).not.toContain('password')
  })

  it('warns before copying the password', async () => {
    renderCard()

    await userEvent.click(screen.getByRole('button', { name: /copy temporary password/i }))

    expect(screen.getByRole('alertdialog', { name: /copy the temporary password/i })).toBeInTheDocument()
    expect(bridge.revealTemporaryPassword).not.toHaveBeenCalled()
  })

  it('says when temporary passwords are switched off', () => {
    renderCard({ access: access({ temporaryPassword: { enabled: false, autoAccept: false, allowControl: false, live: false, expiresAt: null } }) })

    expect(screen.getByText(/temporary passwords are switched off/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /show temporary password/i })).not.toBeInTheDocument()
  })

  it('pauses requests with the switch', async () => {
    bridge.updateAccess.mockResolvedValue(access({ incomingRequestsEnabled: false }))
    bridge.getState.mockResolvedValue(state({ access: access({ incomingRequestsEnabled: false }) }))
    const onStateChange = vi.fn()
    renderCard({}, onStateChange)

    await userEvent.click(screen.getByRole('switch', { name: /receive connection requests/i }))

    expect(bridge.updateAccess).toHaveBeenCalledWith({ incomingRequestsEnabled: false })
    await waitFor(() => expect(onStateChange).toHaveBeenCalled())
  })

  it('stops all incoming access only after a confirmation', async () => {
    const stopped = state({ access: access({ incomingRequestsEnabled: false }) })
    bridge.stopAllIncoming.mockResolvedValue(stopped)
    const onStateChange = vi.fn()
    renderCard({}, onStateChange)

    await userEvent.click(screen.getByRole('button', { name: /stop all incoming access/i }))
    expect(bridge.stopAllIncoming).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Stop all' }))

    expect(bridge.stopAllIncoming).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(onStateChange).toHaveBeenCalledWith(stopped))
    expect(screen.getByText(/all incoming access is off/i)).toBeInTheDocument()
  })

  it('shows Paused when requests are off', () => {
    renderCard({ access: access({ incomingRequestsEnabled: false }) })

    expect(screen.getByText('Paused')).toBeInTheDocument()
  })

  it('renames this computer with the version it read, so a newer name is never overwritten', async () => {
    bridge.renameThisComputer.mockResolvedValue(undefined)
    bridge.getState.mockResolvedValue(state({ deviceName: 'Front desk', nameVersion: 4 }))
    const onStateChange = vi.fn()
    renderCard({ nameVersion: 3 }, onStateChange)

    await userEvent.click(screen.getByRole('button', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: /name of this computer/i })
    await userEvent.clear(input)
    await userEvent.type(input, 'Front desk')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(bridge.renameThisComputer).toHaveBeenCalledWith('Front desk', 3)
    await waitFor(() => expect(onStateChange).toHaveBeenCalled())
  })
})
