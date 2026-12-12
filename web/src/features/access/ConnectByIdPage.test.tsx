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

  it('puts the unattended password first for a computer saved as unattended, and sends only that', async () => {
    api.fetchFavourites.mockResolvedValue({ favourites: [{ uuid: 'f-1', remoteId: '482 719 603', label: 'Shop PC', pinned: true, unattended: true }] })
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-6' }, participant: null, controlAvailable: true, deviceInvite: null })
    renderAt('/connect?remoteId=482719603&go=1')

    expect(await screen.findByText(/You saved this computer as unattended/)).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 2 })[0]).toHaveTextContent('Nobody is there: use the unattended password')
    const go = screen.getByRole('button', { name: 'Connect unattended' })
    expect(go).toBeDisabled()

    // Sent exactly as typed: capitals and spaces count.
    await userEvent.type(screen.getByLabelText('Unattended password'), 'Monsoon-lamp 42')
    await userEvent.click(go)

    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.connectByRemoteId).toHaveBeenCalledWith({
      remoteId: '482719603',
      mode: 'CONTROL',
      temporaryPassword: undefined,
      unattendedPassword: 'Monsoon-lamp 42',
    })
  })

  it.each(['INVALID_CREDENTIAL', 'TWO_STEP_SETUP_REQUIRED'])(
    'offers to continue without unattended when it is refused (%s), and asks nobody until that is confirmed',
    async (code) => {
      api.fetchFavourites.mockResolvedValue({ favourites: [{ uuid: 'f-1', remoteId: '482 719 603', label: 'Shop PC', pinned: true, unattended: true }] })
      api.connectByRemoteId.mockRejectedValueOnce(new RemoteApiError(code, 'The owner has not allowed unattended access.', 403))
      renderAt('/connect?remoteId=482719603&go=1')

      await userEvent.type(await screen.findByLabelText('Unattended password'), 'Monsoon-lamp 42')
      await userEvent.click(screen.getByRole('button', { name: 'Connect unattended' }))

      const dialog = await screen.findByRole('dialog', { name: 'Unattended connection did not work' })
      expect(dialog).toHaveTextContent('The owner has not allowed unattended access.')
      expect(api.connectByRemoteId).toHaveBeenCalledTimes(1)

      api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-8' }, participant: null, controlAvailable: true, deviceInvite: null })
      await userEvent.click(screen.getByRole('button', { name: 'Continue without unattended' }))
      expect(await screen.findByText('in the room')).toBeInTheDocument()
      expect(api.connectByRemoteId).toHaveBeenLastCalledWith({ remoteId: '482719603', mode: 'CONTROL' })
    },
  )

  it('goes back to the password, sending nothing, when that is not wanted', async () => {
    api.connectByRemoteId.mockRejectedValue(new RemoteApiError('INVALID_CREDENTIAL', 'Not right.', 403))
    renderAt('/connect?remoteId=482719603')
    await userEvent.click(screen.getByRole('checkbox', { name: /I have its unattended password/ }))
    await userEvent.type(screen.getByLabelText('Unattended password'), 'wrong-guess')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    await userEvent.click(await screen.findByRole('button', { name: 'Go back' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Unattended password')).toHaveValue('wrong-guess')
    expect(api.connectByRemoteId).toHaveBeenCalledTimes(1)
  })

  it('does not offer it when the computer cannot be reached at all', async () => {
    api.connectByRemoteId.mockRejectedValue(new RemoteApiError('COMPUTER_UNAVAILABLE', 'That computer cannot be reached right now.', 409))
    renderAt('/connect?remoteId=482719603&go=1')
    await userEvent.type(await screen.findByLabelText('Unattended password'), 'Monsoon-lamp 42')
    await userEvent.click(screen.getByRole('button', { name: 'Connect unattended' }))
    expect(await screen.findByText(/cannot be reached right now/)).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('offers the unattended password last for a computer that is not marked', async () => {
    renderAt('/connect?remoteId=482719603&go=1')
    const headings = (await screen.findAllByRole('heading', { level: 2 })).map((heading) => heading.textContent)
    expect(headings[0]).toContain('Ask them to accept')
    expect(headings[2]).toContain('Nobody is there')
  })

  it('saves the mark with the favourite, and never the password', async () => {
    api.connectByRemoteId.mockResolvedValue({ session: { uuid: 'sess-7' }, participant: null, controlAvailable: true, deviceInvite: null })
    api.saveFavourite.mockResolvedValue({ favourite: {} })
    renderAt('/connect?remoteId=482719603')

    await userEvent.click(screen.getByRole('checkbox', { name: /I have its unattended password/ }))
    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Unattended password'), 'Monsoon-lamp 42')
    await userEvent.click(screen.getByRole('checkbox', { name: /save this remote id/i }))
    expect(screen.getByRole('checkbox', { name: /Mark this favourite as unattended/ })).toBeChecked()
    await userEvent.type(screen.getByLabelText('Favourite name'), 'Shop PC')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText('in the room')).toBeInTheDocument()
    expect(api.saveFavourite).toHaveBeenCalledWith('482719603', 'Shop PC', true)
    expect(JSON.stringify(api.saveFavourite.mock.calls)).not.toContain('Monsoon')
  })

  it('uses one password at a time', async () => {
    renderAt('/connect?remoteId=482719603')
    await userEvent.click(screen.getByRole('checkbox', { name: /temporary password/i }))
    await userEvent.click(screen.getByRole('checkbox', { name: /I have its unattended password/ }))
    expect(screen.getByRole('checkbox', { name: /temporary password/i })).not.toBeChecked()
    expect(screen.queryByLabelText('Temporary password')).not.toBeInTheDocument()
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
