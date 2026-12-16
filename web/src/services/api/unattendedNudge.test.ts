import { afterEach, describe, expect, it, vi } from 'vitest'

const { apiFetch, nudgeDevice } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  nudgeDevice: vi.fn(() => Promise.resolve(true)),
}))

vi.mock('./client', () => ({
  apiFetch,
  apiFetchText: vi.fn(),
  apiFetchWithMeta: vi.fn(),
  setGuestToken: vi.fn(),
}))
vi.mock('../signalling/deviceNudge', () => ({ nudgeDevice }))

import { disableUnattendedAccess, enableUnattendedAccess } from './remote'

const invite = { token: 't', url: 'wss://signal.example/signal', room: 'device-d1', expiresAt: '', sessionUuid: 'unattended-d1' }

describe('switching unattended access tells the computer at once', () => {
  afterEach(() => vi.clearAllMocks())

  it('nudges the computer after switching it on', async () => {
    apiFetch.mockResolvedValue({ device: { uuid: 'd1', unattendedAccessEnabled: true }, deviceInvite: invite })

    const result = await enableUnattendedAccess('d1')

    expect(result.device.unattendedAccessEnabled).toBe(true)
    expect(apiFetch).toHaveBeenCalledWith('/devices/d1/unattended/enable', { method: 'POST', body: { confirm: true } })
    expect(nudgeDevice).toHaveBeenCalledWith(invite)
  })

  it('nudges the computer after switching it off', async () => {
    apiFetch.mockResolvedValue({ device: { uuid: 'd1', unattendedAccessEnabled: false }, deviceInvite: invite })

    await disableUnattendedAccess('d1')

    expect(nudgeDevice).toHaveBeenCalledWith(invite)
  })

  it('still works with an API that sends no invite', async () => {
    apiFetch.mockResolvedValue({ device: { uuid: 'd1', unattendedAccessEnabled: true } })

    await enableUnattendedAccess('d1')

    expect(nudgeDevice).not.toHaveBeenCalled()
  })
})
