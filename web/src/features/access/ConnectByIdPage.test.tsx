import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const api = vi.hoisted(() => ({
  connectByRemoteId: vi.fn(),
  fetchFavourites: vi.fn(),
  saveFavourite: vi.fn(),
  updateFavourite: vi.fn(),
  removeFavourite: vi.fn(),
}))
const nudge = vi.hoisted(() => ({ nudgeDevice: vi.fn() }))
vi.mock('../../services/api/remote', () => api)
vi.mock('../../services/signalling/deviceNudge', () => nudge)

const { default: ConnectByIdPage, normalisePassword } = await import('./ConnectByIdPage')
const { RemoteApiError } = await import('../../services/api/client')

function renderAt(path = '/connect') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/connect" element={<ConnectByIdPage />} />
        <Route path="/room/:uuid" element={<p>in the room</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

const invite = { token: 't', url: 'wss://signal.test/signal', room: 'device-x', expiresAt: '', sessionUuid: 'sess-1' }

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset()
  nudge.nudgeDevice.mockReset()
  nudge.nudgeDevice.mockResolvedValue(true)
  api.fetchFavourites.mockResolvedValue({ favourites: [] })
})

describe('ConnectByIdPage', () => {
  it('asks the computer by its Remote ID, nudges it, and opens the room', async () => {
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-1' }, participant: null, controlAvailable: true, deviceInvite: invite })
    renderAt()

    const button = screen.getByRole('button', { name: 'Connect' })
    expect(button).toBeDisabled()

    await userEvent.type(screen.getByLabelText('Remote ID'), '482-719-603')
    expect(screen.getByLabelText('Remote ID')).toHaveValue('482 719 603')
    await userEvent.click(button)

    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.connectByRemoteId).toHaveBeenCalledWith({ remoteId: '482719603', mode: 'CONTROL', temporaryPassword: undefined })
    expect(nudge.nudgeDevice).toHaveBeenCalledWith(invite)
  })

  it('asks at once, once, when the desktop app opens it with go=1', async () => {
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-4' }, participant: null, controlAvailable: false, deviceInvite: null })
    renderAt('/connect?remoteId=482719603&mode=VIEW&go=1')

    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.connectByRemoteId).toHaveBeenCalledTimes(1)
    expect(api.connectByRemoteId).toHaveBeenCalledWith({ remoteId: '482719603', mode: 'VIEW', temporaryPassword: undefined })
  })

  it('does not ask by itself without go=1, or with an incomplete ID', async () => {
    renderAt('/connect?remoteId=48271&go=1')
    expect(await screen.findByLabelText('Remote ID')).toHaveValue('482 71')
    expect(api.connectByRemoteId).not.toHaveBeenCalled()
  })

  it('prefills from the address but never takes a password from it', async () => {
    renderAt('/connect?remoteId=482719603&mode=VIEW&temporaryPassword=ABCDEFGHJKMN')

    expect(screen.getByLabelText('Remote ID')).toHaveValue('482 719 603')
    expect(screen.getByRole('radio', { name: /see the screen only/i })).toBeChecked()
    expect(screen.queryByLabelText('Temporary password')).not.toBeInTheDocument()
  })

  it('sends a temporary password only when it is complete', async () => {
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-2' }, participant: null, controlAvailable: true, deviceInvite: null })
    renderAt('/connect?remoteId=482719603')

    await userEvent.click(screen.getByRole('checkbox', { name: /temporary password/i }))
    await userEvent.type(screen.getByLabelText('Temporary password'), 'abcd-efgh')
    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled()

    await userEvent.type(screen.getByLabelText('Temporary password'), '-jkmn')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    await waitFor(() =>
      expect(api.connectByRemoteId).toHaveBeenCalledWith({ remoteId: '482719603', mode: 'CONTROL', temporaryPassword: 'ABCDEFGHJKMN' }),
    )
  })

  it('shows the one flat refusal the API gives for an unavailable computer', async () => {
    api.connectByRemoteId.mockRejectedValue(
      new RemoteApiError('COMPUTER_UNAVAILABLE', 'That computer cannot be reached right now.', 409),
    )
    renderAt('/connect?remoteId=482719603')

    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText(/cannot be reached right now/i)).toBeInTheDocument()
    expect(screen.queryByText('in the room')).not.toBeInTheDocument()
  })

  it('saves the Remote ID when asked to', async () => {
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-3' }, participant: null, controlAvailable: false, deviceInvite: null })
    api.saveFavourite.mockResolvedValue({ favourite: {} })
    renderAt('/connect?remoteId=482719603')

    await userEvent.click(screen.getByRole('checkbox', { name: /save this remote id/i }))
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.saveFavourite).toHaveBeenCalledWith('482719603')
  })

  it('asks for a favourite name once the box is ticked, and saves the Remote ID under it', async () => {
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-3' }, participant: null, controlAvailable: false, deviceInvite: null })
    api.saveFavourite.mockResolvedValue({ favourite: {} })
    renderAt('/connect?remoteId=482719603')

    expect(screen.queryByLabelText('Favourite name')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('checkbox', { name: /save this remote id/i }))
    await userEvent.type(screen.getByLabelText('Favourite name'), '  Ashish office PC ')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.saveFavourite).toHaveBeenCalledWith('482719603', 'Ashish office PC')
  })

  it('lists saved computers, with presence only for your own', async () => {
    api.fetchFavourites.mockResolvedValue({
      favourites: [
        { uuid: 'f-1', remoteId: '482 719 603', label: 'Office PC', pinned: true, ownComputer: true, presence: 'ONLINE', deviceName: 'WS-01', operatingSystem: 'Windows', unattendedAccessEnabled: false, deviceUuid: 'd-1', createdAt: null, updatedAt: null },
        { uuid: 'f-2', remoteId: '111 222 333', label: 'Client laptop', pinned: false, ownComputer: false, presence: 'UNKNOWN', deviceName: null, operatingSystem: null, unattendedAccessEnabled: false, deviceUuid: null, createdAt: null, updatedAt: null },
      ],
    })
    renderAt()

    expect(await screen.findByText('Office PC')).toBeInTheDocument()
    expect(screen.getByText(/482 719 603 · Online · WS-01/)).toBeInTheDocument()
    expect(screen.getByText('111 222 333')).toBeInTheDocument()

    await userEvent.click(screen.getAllByRole('button', { name: 'Use' })[1])
    expect(screen.getByLabelText('Remote ID')).toHaveValue('111 222 333')
  })

  it('normalises a typed password the way the API compares it', () => {
    expect(normalisePassword(' abcd-efgh-jkmn ')).toBe('ABCDEFGHJKMN')
  })
})
