import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const api = vi.hoisted(() => ({
  connectByRemoteId: vi.fn(),
  fetchFavourites: vi.fn(),
  saveFavourite: vi.fn(),
  updateFavourite: vi.fn(),
  removeFavourite: vi.fn(),
  fetchUnattendedAccess: vi.fn(),
  askUnattendedAccess: vi.fn(),
  giveUpUnattendedAccess: vi.fn(),
}))
const nudge = vi.hoisted(() => ({ nudgeDevice: vi.fn() }))
vi.mock('../../services/api/remote', () => api)
vi.mock('../../services/signalling/deviceNudge', () => nudge)

const { default: ConnectByIdPage, normalisePassword } = await import('./ConnectByIdPage')
const { RemoteApiError } = await import('../../services/api/client')
const { keepUnattendedKey, unattendedKey } = await import('../../services/unattendedKeys')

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

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()

function access(state: string, more: object = {}) {
  return {
    uuid: 'a-1', remoteId: '482 719 603', state, waiting: state === 'WAITING', everAccepted: state !== 'WAITING',
    requestedAt: inDays(0), expiresAt: state === 'WAITING' ? null : inDays(80), lastUsedAt: null, ...more,
  }
}

/** The owner accepted what was asked for from this computer. */
function allowed(more: object = {}) {
  keepUnattendedKey('a-1', 'the-key')
  api.fetchUnattendedAccess.mockResolvedValue({ access: [access('ACTIVE', more)] })
}

beforeEach(() => {
  window.localStorage.clear()
  for (const fn of Object.values(api)) fn.mockReset()
  nudge.nudgeDevice.mockReset()
  nudge.nudgeDevice.mockResolvedValue(true)
  api.fetchFavourites.mockResolvedValue({ favourites: [] })
  api.fetchUnattendedAccess.mockResolvedValue({ access: [] })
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

  it('asks how to get in when the desktop app opens it with go=1, and sends nothing until then', async () => {
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-4' }, participant: null, controlAvailable: false, deviceInvite: null })
    renderAt('/connect?remoteId=482719603&mode=VIEW&go=1')

    expect(await screen.findByRole('heading', { name: 'Connect to 482 719 603' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Ask them to accept' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Use their temporary password' })).toBeInTheDocument()
    expect(api.connectByRemoteId).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Send the request' }))
    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.connectByRemoteId).toHaveBeenCalledTimes(1)
    expect(api.connectByRemoteId).toHaveBeenCalledWith({ remoteId: '482719603', mode: 'VIEW', temporaryPassword: undefined })
  })

  it('connects with the temporary password from the same step, once it is complete', async () => {
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-5' }, participant: null, controlAvailable: true, deviceInvite: null })
    renderAt('/connect?remoteId=482719603&go=1')

    const withPassword = await screen.findByRole('button', { name: 'Connect with the password' })
    expect(withPassword).toBeDisabled()

    await userEvent.type(screen.getByLabelText('Temporary password'), 'c684-x2zu-c4s5')
    expect(withPassword).toBeEnabled()
    await userEvent.click(withPassword)

    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.connectByRemoteId).toHaveBeenCalledWith({ remoteId: '482719603', mode: 'CONTROL', temporaryPassword: 'C684X2ZUC4S5' })
  })

  it('asks the owner for unattended access, keeps the key on this computer, and says it is waiting', async () => {
    api.askUnattendedAccess.mockResolvedValue({ access: access('WAITING'), key: 'new-key' })
    renderAt('/connect?remoteId=482719603&go=1')

    const ask = await screen.findByRole('button', { name: 'Ask for unattended access' })
    expect(screen.queryByRole('button', { name: 'Connect unattended' })).not.toBeInTheDocument()
    api.fetchUnattendedAccess.mockResolvedValue({ access: [access('WAITING')] })
    await userEvent.click(ask)

    expect(await screen.findByText('Waiting for the owner to accept.')).toBeInTheDocument()
    expect(api.askUnattendedAccess).toHaveBeenCalledWith('482719603', null)
    expect(unattendedKey('a-1')).toBe('new-key')
    expect(api.connectByRemoteId).not.toHaveBeenCalled()

    api.giveUpUnattendedAccess.mockResolvedValue({ ended: true })
    api.fetchUnattendedAccess.mockResolvedValue({ access: [] })
    await userEvent.click(screen.getByRole('button', { name: 'Take back the request' }))
    expect(await screen.findByRole('button', { name: 'Ask for unattended access' })).toBeInTheDocument()
    expect(api.giveUpUnattendedAccess).toHaveBeenCalledWith('a-1')
    expect(unattendedKey('a-1')).toBeNull()
  })

  it('connects in one click once it is accepted, first for a computer saved as unattended', async () => {
    allowed()
    api.fetchFavourites.mockResolvedValue({ favourites: [{ uuid: 'f-1', remoteId: '482 719 603', label: 'Shop PC', pinned: true, unattended: true }] })
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-6' }, participant: null, controlAvailable: true, deviceInvite: null })
    renderAt('/connect?remoteId=482719603&go=1')

    expect(await screen.findByText(/You saved this computer as unattended/)).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 2 })[0]).toHaveTextContent('Nobody is there: unattended access')
    expect(screen.queryByRole('button', { name: /renew/ })).not.toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Connect unattended' }))

    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.connectByRemoteId).toHaveBeenCalledWith({ remoteId: '482719603', mode: 'CONTROL', unattendedKey: 'the-key' })
  })

  it('asks to renew with the same key: early while it still works, and when the 90 days are over', async () => {
    allowed({ expiresAt: inDays(5) })
    api.askUnattendedAccess.mockResolvedValue({ access: access('ACTIVE', { waiting: true }), key: 'the-key' })
    renderAt('/connect?remoteId=482719603&go=1')
    const renew = await screen.findByRole('button', { name: 'Ask to renew for 90 more days' })
    api.fetchUnattendedAccess.mockResolvedValue({ access: [access('ACTIVE', { waiting: true })] })
    await userEvent.click(renew)
    expect(await screen.findByText(/You asked to renew it/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect unattended' })).toBeEnabled()
    expect(api.askUnattendedAccess).toHaveBeenCalledWith('482719603', 'the-key')
    cleanup()

    api.fetchUnattendedAccess.mockResolvedValue({ access: [access('EXPIRED', { expiresAt: inDays(-1) })] })
    renderAt('/connect?remoteId=482719603&go=1')
    expect(await screen.findByText(/Your 90 days are over/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Connect unattended' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Ask to renew for 90 days' }))
    expect(api.askUnattendedAccess).toHaveBeenLastCalledWith('482719603', 'the-key')
  })

  it('gives it up only after asking whether to', async () => {
    allowed()
    api.giveUpUnattendedAccess.mockResolvedValue({ ended: true })
    renderAt('/connect?remoteId=482719603&go=1')
    await userEvent.click(await screen.findByRole('button', { name: 'Give up this access' }))
    expect(api.giveUpUnattendedAccess).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Give it up' }))
    await waitFor(() => expect(api.giveUpUnattendedAccess).toHaveBeenCalledWith('a-1'))
  })

  it('does not offer to connect with access that was asked for from another computer', async () => {
    api.fetchUnattendedAccess.mockResolvedValue({ access: [access('ACTIVE')] })
    renderAt('/connect?remoteId=482719603&go=1')
    expect(await screen.findByText(/from another computer or browser of yours/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Connect unattended' })).not.toBeInTheDocument()
  })

  it.each(['INVALID_CREDENTIAL', 'UNATTENDED_EXPIRED', 'TWO_STEP_SETUP_REQUIRED'])(
    'offers to continue without unattended when it is refused (%s), and asks nobody until that is confirmed',
    async (code) => {
      allowed()
      api.connectByRemoteId.mockRejectedValueOnce(new RemoteApiError(code, 'It was ended.', 403))
      renderAt('/connect?remoteId=482719603&go=1')
      await userEvent.click(await screen.findByRole('button', { name: 'Connect unattended' }))

      const dialog = await screen.findByRole('dialog', { name: 'Unattended access did not work' })
      expect(dialog).toHaveTextContent('It was ended.')
      expect(api.connectByRemoteId).toHaveBeenCalledTimes(1)

      api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-8' }, participant: null, controlAvailable: true, deviceInvite: null })
      await userEvent.click(screen.getByRole('button', { name: 'Continue without unattended' }))
      expect(await screen.findByText('in the room')).toBeInTheDocument()
      expect(api.connectByRemoteId).toHaveBeenLastCalledWith({ remoteId: '482719603', mode: 'CONTROL' })
    },
  )

  it('offers the same when the owner has not turned unattended access on, and goes back when that is not wanted', async () => {
    api.askUnattendedAccess.mockRejectedValue(new RemoteApiError('UNATTENDED_NOT_AVAILABLE', 'That computer is not taking requests.', 409))
    renderAt('/connect?remoteId=482719603&go=1')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask for unattended access' }))

    expect(await screen.findByRole('dialog')).toHaveTextContent('That computer is not taking requests.')
    await userEvent.click(screen.getByRole('button', { name: 'Go back' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.connectByRemoteId).not.toHaveBeenCalled()
    expect(unattendedKey('a-1')).toBeNull()
  })

  it('does not offer it when the computer cannot be reached at all', async () => {
    api.connectByRemoteId.mockRejectedValue(new RemoteApiError('COMPUTER_UNAVAILABLE', 'That computer cannot be reached right now.', 409))
    allowed()
    renderAt('/connect?remoteId=482719603&go=1')
    await userEvent.click(await screen.findByRole('button', { name: 'Connect unattended' }))
    expect(await screen.findByText(/cannot be reached right now/)).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('offers unattended access last for a computer that is not marked', async () => {
    renderAt('/connect?remoteId=482719603&go=1')
    const headings = (await screen.findAllByRole('heading', { level: 2 })).map((heading) => heading.textContent)
    expect(headings[0]).toContain('Ask them to accept')
    expect(headings[2]).toContain('Nobody is there')
  })

  it('saves the mark with the favourite, from the whole form', async () => {
    allowed()
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-7' }, participant: null, controlAvailable: true, deviceInvite: null })
    api.saveFavourite.mockResolvedValue({ favourite: {} })
    renderAt('/connect?remoteId=482719603')

    await userEvent.click(screen.getByRole('checkbox', { name: /use unattended access/ }))
    expect(await screen.findByText(/You can connect to this computer from here until/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('checkbox', { name: /save this remote id/i }))
    expect(screen.getByRole('checkbox', { name: /Mark this favourite as unattended/ })).toBeChecked()
    await userEvent.type(screen.getByLabelText('Favourite name'), 'Shop PC')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.connectByRemoteId.mock.calls[0][0]).toMatchObject({ unattendedKey: 'the-key' })
    expect(api.saveFavourite).toHaveBeenCalledWith('482719603', 'Shop PC', true)
    expect(JSON.stringify(api.saveFavourite.mock.calls)).not.toContain('the-key')
  })

  it('uses one way in at a time, and waits for the owner before it can connect unattended', async () => {
    renderAt('/connect?remoteId=482719603')
    await userEvent.click(screen.getByRole('checkbox', { name: /temporary password/i }))
    await userEvent.click(screen.getByRole('checkbox', { name: /use unattended access/ }))
    expect(screen.getByRole('checkbox', { name: /temporary password/i })).not.toBeChecked()
    expect(screen.queryByLabelText('Temporary password')).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Ask for unattended access' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled()
  })

  it('marks a saved computer as unattended from the list', async () => {
    api.fetchFavourites.mockResolvedValue({ favourites: [{ uuid: 'f-1', remoteId: '482 719 603', label: 'Shop PC', pinned: false, unattended: false }] })
    api.updateFavourite.mockResolvedValue({ favourite: {} })
    renderAt()

    await userEvent.click(await screen.findByRole('button', { name: 'Rename Shop PC' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Unattended' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateFavourite).toHaveBeenCalledWith('f-1', { label: 'Shop PC', unattended: true }))
  })

  it('goes back to the whole form from the choice', async () => {
    renderAt('/connect?remoteId=482719603&go=1')

    await userEvent.click(await screen.findByRole('button', { name: 'Change the Remote ID or other options' }))
    expect(screen.getByRole('heading', { name: 'Connect to a computer' })).toBeInTheDocument()
    expect(screen.getByLabelText('Remote ID')).toHaveValue('482 719 603')
    expect(api.connectByRemoteId).not.toHaveBeenCalled()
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
