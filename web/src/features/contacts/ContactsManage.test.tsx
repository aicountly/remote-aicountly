import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  fetchContacts: vi.fn(),
  fetchContactComputers: vi.fn(),
  syncRemoteContacts: vi.fn(),
  fetchFavourites: vi.fn(),
  saveFavourite: vi.fn(),
  removeContactComputers: vi.fn(),
  restoreContactComputers: vi.fn(),
  fetchContactCard: vi.fn(),
  updateContact: vi.fn(),
  mergeContacts: vi.fn(),
}))
vi.mock('../../services/api/remote', () => api)

import ContactsPage from './ContactsPage'
import { RemoteApiError } from '../../services/api/client'

function Where() {
  const location = useLocation()
  return <p data-testid="where">{location.pathname + location.search}</p>
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/contacts']}>
      <Routes>
        <Route path="/contacts" element={<ContactsPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )
}

const contact = (over: Record<string, unknown> = {}) => ({
  id: 'c-ashish',
  displayName: 'Ashish Jalota',
  organisationName: 'Jalota & Co',
  emails: ['ashish@example.test'],
  phones: ['+919820000000'],
  remoteUser: true,
  ...over,
})

const cardOf = (over: Record<string, unknown> = {}) => ({ ...contact(), note: 'Auditor', version: 3, ...over })

const computer = (over: Record<string, unknown> = {}) => ({
  remoteId: '391 825 074',
  name: 'PC-22',
  operatingSystem: 'Windows',
  online: true,
  acceptingRequests: true,
  available: true,
  ...over,
})

const offline = (remoteId: string, over: Record<string, unknown> = {}) =>
  computer({ remoteId, online: false, available: false, ...over })

const pageOf = (contacts: unknown[]) => ({
  contacts,
  page: { page: 1, perPage: 25, total: contacts.length, totalPages: 1 },
})

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset()
  api.fetchContacts.mockResolvedValue(pageOf([contact()]))
  api.fetchContactComputers.mockResolvedValue({ computers: [], reason: 'NO_SHARED_SESSION', removed: [] })
  api.syncRemoteContacts.mockResolvedValue({ added: 0, linked: 0, skipped: 0, remaining: 0 })
  api.fetchFavourites.mockResolvedValue({ favourites: [] })
  api.fetchContactCard.mockResolvedValue({ contact: cardOf() })
})

async function openCard(name = 'Ashish Jalota') {
  fireEvent.click(await screen.findByRole('button', { name }))
  return screen.findByRole('dialog')
}

describe('Contacts: the contact card', () => {
  it('opens when the name is clicked and shows the contact as AICountly Contacts holds it now', async () => {
    api.fetchContactCard.mockResolvedValue({
      contact: cardOf({ emails: ['ashish@example.test', 'ashish.home@example.test'] }),
    })
    renderPage()

    const dialog = await openCard()

    expect(within(dialog).getByRole('heading', { name: 'Ashish Jalota' })).toBeInTheDocument()
    expect(within(dialog).getByText('Jalota & Co')).toBeInTheDocument()
    expect(await within(dialog).findByText('ashish.home@example.test')).toBeInTheDocument()
    expect(within(dialog).getByText('+919820000000')).toBeInTheDocument()
    expect(within(dialog).getByText('Auditor')).toBeInTheDocument()
    expect(within(dialog).getByText(/You have connected before/)).toBeInTheDocument()
    expect(api.fetchContactCard).toHaveBeenCalledWith('c-ashish')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('does not offer Edit until the card has been read, and says so when it cannot be', async () => {
    api.fetchContactCard.mockRejectedValueOnce(new RemoteApiError('CONTACTS_UNAVAILABLE', 'no', 503))
    renderPage()

    const dialog = await openCard()

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Contacts could not answer just now. You are still signed in.')
    expect(within(dialog).getByRole('button', { name: 'Edit' })).toBeDisabled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Edit' })).toBeEnabled())
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('connects from the card, and opens the computers without going straight to one', async () => {
    api.fetchContactComputers.mockResolvedValue({
      computers: [computer(), offline('111 222 333')],
      reason: null,
      removed: [],
    })
    renderPage()

    fireEvent.click(within(await openCard()).getByRole('button', { name: 'See computers' }))

    // One computer online, but this was "see", not "connect": the list is shown.
    expect(await screen.findByText('Choose one of Ashish Jalota’s computers')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByTestId('where')).not.toBeInTheDocument()

    fireEvent.click(within(await openCard()).getByRole('button', { name: /^Connect/ }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/connect?remoteId=391825074&mode=CONTROL&go=1'))
  })
})

describe('Contacts: editing a contact', () => {
  async function openEditor() {
    const dialog = await openCard()
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Edit' })).toBeEnabled())
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit' }))
    return screen.findByRole('dialog', { name: 'Edit Ashish Jalota' })
  }

  it('sends only what was changed to AICountly Contacts, with the version it was read at, and reads the list again', async () => {
    api.updateContact.mockResolvedValue({
      contact: cardOf({ displayName: 'Ashish Jalota (CA)', organisationName: null, phones: ['+919820000000', '+912255501234'], version: 4 }),
    })
    renderPage()
    const editor = await openEditor()

    expect(within(editor).getByLabelText('Name')).toHaveValue('Ashish Jalota')
    expect(within(editor).getByLabelText('Email addresses')).toHaveValue('ashish@example.test')
    expect(within(editor).getByLabelText('Note')).toHaveValue('Auditor')

    fireEvent.change(within(editor).getByLabelText('Name'), { target: { value: ' Ashish Jalota (CA) ' } })
    fireEvent.change(within(editor).getByLabelText('Organisation'), { target: { value: '' } })
    fireEvent.change(within(editor).getByLabelText('Phone numbers'), { target: { value: '+919820000000\n\n +912255501234 ' } })
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(api.updateContact).toHaveBeenCalledWith('c-ashish', {
        displayName: 'Ashish Jalota (CA)',
        organisationName: null,
        phones: ['+919820000000', '+912255501234'],
        expectedVersion: 3,
      }),
    )

    // Back on the card, with what Contacts answered; the list is read again.
    expect(await screen.findByRole('dialog', { name: 'Ashish Jalota (CA)' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Ashish Jalota (CA) was saved to AICountly Contacts.')
    await waitFor(() => expect(api.fetchContacts).toHaveBeenCalledTimes(2))
  })

  it('sends nothing when nothing was changed', async () => {
    renderPage()
    const editor = await openEditor()

    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('dialog', { name: 'Ashish Jalota' })).toBeInTheDocument()
    expect(api.updateContact).not.toHaveBeenCalled()
  })

  it('shows what Contacts would not accept against its box and keeps what was typed', async () => {
    api.updateContact.mockRejectedValue(
      new RemoteApiError('CONTACT_NOT_ACCEPTED', 'AICountly Contacts did not accept that. Check the details and try again.', 400, {
        fields: { displayName: 'invalid', emails: 'One of these is not an email address.' },
      }),
    )
    renderPage()
    const editor = await openEditor()

    fireEvent.change(within(editor).getByLabelText('Name'), { target: { value: 'Ashish <b>' } })
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }))

    expect(await within(editor).findByRole('alert')).toHaveTextContent('AICountly Contacts did not accept that.')
    expect(within(editor).getByText('AICountly Contacts did not accept this. Check it and try again.')).toBeInTheDocument()
    expect(within(editor).getByText('One of these is not an email address.')).toBeInTheDocument()
    expect(within(editor).getByLabelText('Name')).toHaveValue('Ashish <b>')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('does not overwrite a contact that was changed somewhere else: it offers to open it again', async () => {
    api.updateContact.mockRejectedValue(
      new RemoteApiError('CONTACT_CHANGED', 'This contact was changed somewhere else a moment ago. Open it again and make your change once more.', 409),
    )
    renderPage()
    const editor = await openEditor()

    fireEvent.change(within(editor).getByLabelText('Note'), { target: { value: 'Tax auditor' } })
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }))
    expect(await within(editor).findByRole('alert')).toHaveTextContent('changed somewhere else')

    api.fetchContactCard.mockResolvedValue({ contact: cardOf({ note: 'Changed elsewhere', version: 4 }) })
    fireEvent.click(within(editor).getByRole('button', { name: 'Open it again' }))

    expect(await screen.findByText('Changed elsewhere')).toBeInTheDocument()
    expect(api.fetchContactCard).toHaveBeenCalledTimes(2)
  })

  it('cancels without saving', async () => {
    renderPage()
    const editor = await openEditor()

    fireEvent.change(within(editor).getByLabelText('Name'), { target: { value: 'Someone else' } })
    fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }))

    expect(await screen.findByRole('dialog', { name: 'Ashish Jalota' })).toBeInTheDocument()
    expect(api.updateContact).not.toHaveBeenCalled()
  })
})

describe('Contacts: merging duplicates', () => {
  const twins = [
    contact(),
    contact({ id: 'c-ashish-2', organisationName: null, emails: [], phones: ['+912255501234'], remoteUser: false }),
    contact({ id: 'c-ashish-3', organisationName: null, emails: ['aj@example.test'], phones: [], remoteUser: false }),
  ]

  async function tickAll() {
    const boxes = await screen.findAllByRole('checkbox', { name: 'Tick Ashish Jalota to merge' })
    for (const box of boxes) fireEvent.click(box)
  }

  it('offers to merge only once two contacts are ticked', async () => {
    api.fetchContacts.mockResolvedValue(pageOf(twins))
    renderPage()

    expect(await screen.findAllByRole('checkbox', { name: 'Tick Ashish Jalota to merge' })).toHaveLength(3)
    expect(screen.queryByRole('button', { name: 'Merge ticked contacts' })).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('checkbox')[0])
    expect(screen.getByRole('button', { name: 'Merge ticked contacts' })).toBeDisabled()

    fireEvent.click(screen.getAllByRole('checkbox')[1])
    expect(screen.getByRole('button', { name: 'Merge ticked contacts' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.queryByRole('button', { name: 'Merge ticked contacts' })).not.toBeInTheDocument()
  })

  it('merges the others into the one chosen to keep, through AICountly Contacts, and reads the list again', async () => {
    api.fetchContacts.mockResolvedValue(pageOf(twins))
    api.mergeContacts.mockResolvedValue({ contact: null, mergedId: 'x' })
    renderPage()
    await tickAll()

    fireEvent.click(screen.getByRole('button', { name: 'Merge ticked contacts' }))
    const dialog = await screen.findByRole('dialog', { name: 'Merge contacts' })

    // Each is told apart by what it holds; the first ticked is kept unless another is chosen.
    const keep = within(dialog).getAllByRole('radio')
    expect(keep).toHaveLength(3)
    expect(keep[0]).toBeChecked()
    expect(within(dialog).getByText('Jalota & Co · ashish@example.test · +919820000000')).toBeInTheDocument()
    expect(within(dialog).getByText('+912255501234')).toBeInTheDocument()

    fireEvent.click(keep[1])
    api.fetchContacts.mockResolvedValue(pageOf([twins[1]]))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge 3 contacts' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.mergeContacts.mock.calls).toEqual([
      ['c-ashish-2', 'c-ashish'],
      ['c-ashish-2', 'c-ashish-3'],
    ])
    expect(screen.getByRole('status')).toHaveTextContent('2 contacts were merged into Ashish Jalota in AICountly Contacts.')
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1))
    expect(screen.getByRole('checkbox')).not.toBeChecked()
  })

  it('says why a merge was refused, how far it got, and keeps the rest ticked', async () => {
    api.fetchContacts.mockResolvedValue(pageOf(twins))
    api.mergeContacts
      .mockResolvedValueOnce({ contact: null, mergedId: 'c-ashish-2' })
      .mockRejectedValueOnce(
        new RemoteApiError('CONTACT_MERGE_CONFLICT', 'These two contacts belong to two different AICountly users, so they cannot be merged.', 409),
      )
    renderPage()
    await tickAll()

    fireEvent.click(screen.getByRole('button', { name: 'Merge ticked contacts' }))
    const dialog = await screen.findByRole('dialog', { name: 'Merge contacts' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge 3 contacts' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      '1 of 2 merged, then: These two contacts belong to two different AICountly users, so they cannot be merged.',
    )
    // The one that went is no longer offered; the two left still are.
    expect(within(dialog).getAllByRole('radio')).toHaveLength(2)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('Contacts: a contact’s computers', () => {
  const many = {
    computers: [computer({ remoteId: '500 000 001' }), computer({ remoteId: '500 000 002', name: 'Laptop' }), offline('111 000 001'), offline('111 000 002'), offline('111 000 003')],
    reason: null,
    removed: [],
  }

  async function openComputers() {
    fireEvent.click(await screen.findByRole('button', { name: 'Connect to Ashish Jalota' }))
    await screen.findByText('Choose one of Ashish Jalota’s computers')
  }

  it('takes an old computer off this person’s list, without offering to delete it or to remove one that is online', async () => {
    api.fetchContactComputers.mockResolvedValue(many)
    api.removeContactComputers.mockResolvedValue({
      ...many,
      computers: many.computers.filter((entry) => entry.remoteId !== '111 000 002'),
      removed: [offline('111 000 002')],
    })
    renderPage()
    await openComputers()

    // Online computers come first and cannot be removed; nothing here deletes anybody's computer.
    expect(screen.queryByRole('button', { name: 'Remove PC-22 (500 000 001) from this list' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Show removed/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Remove PC-22 (111 000 002) from this list' }))

    await waitFor(() => expect(screen.queryByText(/111 000 002/)).not.toBeInTheDocument())
    expect(api.removeContactComputers).toHaveBeenCalledWith('c-ashish', ['111 000 002'])
    expect(screen.getByRole('button', { name: 'Show removed (1)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect to Laptop' })).toBeEnabled()
  })

  it('removes all the offline ones in one go, shows the removed ones again and puts one back', async () => {
    const online = many.computers.slice(0, 2)
    const gone = many.computers.slice(2)
    api.fetchContactComputers.mockResolvedValue(many)
    api.removeContactComputers.mockResolvedValue({ computers: online, reason: null, removed: gone })
    api.restoreContactComputers.mockResolvedValue({ computers: [...online, gone[0]], reason: null, removed: gone.slice(1) })
    renderPage()
    await openComputers()

    fireEvent.click(screen.getByRole('button', { name: 'Remove the 3 offline computers from this list' }))

    const toggle = await screen.findByRole('button', { name: 'Show removed (3)' })
    expect(api.removeContactComputers).toHaveBeenCalledWith('c-ashish', ['111 000 001', '111 000 002', '111 000 003'])
    expect(screen.queryByText('Offline')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /offline computers/ })).not.toBeInTheDocument()

    fireEvent.click(toggle)
    const removed = screen.getByRole('list', { name: 'Removed computers' })
    expect(within(removed).getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByText(/Removed from your list only\. They are still Ashish Jalota’s computers/)).toBeInTheDocument()
    // A removed computer is not connected to from here; it is put back first.
    expect(within(removed).queryByRole('button', { name: /Connect/ })).not.toBeInTheDocument()

    fireEvent.click(within(removed).getByRole('button', { name: 'Put PC-22 (111 000 001) back on this list' }))

    await screen.findByRole('button', { name: 'Hide removed' })
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Removed computers' })).getAllByRole('listitem')).toHaveLength(2))
    expect(api.restoreContactComputers).toHaveBeenCalledWith('c-ashish', ['111 000 001'])
    expect(screen.getByRole('button', { name: 'Remove PC-22 (111 000 001) from this list' })).toBeInTheDocument()
  })

  it('says so when a computer could not be removed, and leaves the list as it was', async () => {
    api.fetchContactComputers.mockResolvedValue(many)
    api.removeContactComputers.mockRejectedValue(new RemoteApiError('NOT_FOUND', 'That computer could not be found.', 404))
    renderPage()
    await openComputers()

    fireEvent.click(screen.getByRole('button', { name: 'Remove PC-22 (111 000 003) from this list' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('That computer could not be found.')
    expect(screen.getAllByText('Offline')).toHaveLength(3)
  })

  it('saves a computer as a favourite under the name given, and shows the ones already saved', async () => {
    api.fetchContactComputers.mockResolvedValue(many)
    api.fetchFavourites.mockResolvedValue({ favourites: [{ uuid: 'f-1', remoteId: '500 000 002', label: 'Ashish laptop' }] })
    api.saveFavourite.mockResolvedValue({ favourite: { uuid: 'f-2', remoteId: '500 000 001', label: 'Ashish office PC' } })
    renderPage()
    await openComputers()

    // The laptop is a favourite already.
    expect(await screen.findByText('Saved as favourite')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save Laptop (500 000 002) as favourite' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save PC-22 (500 000 001) as favourite' }))
    const name = screen.getByLabelText('Favourite name for PC-22 (500 000 001)')
    expect(name).toHaveValue('PC-22')

    fireEvent.change(name, { target: { value: '  ' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(name, { target: { value: ' Ashish office PC ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.getAllByText('Saved as favourite')).toHaveLength(2))
    expect(api.saveFavourite).toHaveBeenCalledWith('500000001', 'Ashish office PC')
    expect(screen.queryByLabelText('Favourite name for PC-22 (500 000 001)')).not.toBeInTheDocument()
  })

  it('says so when a favourite could not be saved, and can be cancelled', async () => {
    api.fetchContactComputers.mockResolvedValue(many)
    api.saveFavourite.mockRejectedValue(
      new RemoteApiError('FAVOURITE_LIMIT_REACHED', 'You have saved as many computers as you can. Remove one you no longer use.', 409),
    )
    renderPage()
    await openComputers()

    fireEvent.click(screen.getByRole('button', { name: 'Save Laptop (500 000 002) as favourite' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('You have saved as many computers as you can.')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText(/Favourite name/)).not.toBeInTheDocument()
    expect(screen.queryByText('Saved as favourite')).not.toBeInTheDocument()
  })

  it('marks a favourite as unattended, for a new one and for one saved before, and asks for no password', async () => {
    api.fetchContactComputers.mockResolvedValue(many)
    api.fetchFavourites.mockResolvedValue({ favourites: [{ uuid: 'f-1', remoteId: '500 000 002', label: 'Ashish laptop', unattended: false }] })
    api.saveFavourite.mockImplementation((remoteId: string, label: string, unattended: boolean) =>
      Promise.resolve({ favourite: { uuid: remoteId, remoteId, label, unattended } }),
    )
    renderPage()
    await openComputers()
    await screen.findByText('Saved as favourite')

    fireEvent.click(screen.getByRole('button', { name: 'Save PC-22 (500 000 001) as favourite' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Unattended: nobody is at this computer/ }))
    expect(document.querySelector('input[type="password"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Unattended')).toBeInTheDocument()
    expect(api.saveFavourite).toHaveBeenLastCalledWith('500000001', 'PC-22', true)

    fireEvent.click(screen.getByRole('button', { name: 'Change the favourite for Laptop (500 000 002)' }))
    expect(screen.getByLabelText('Favourite name for Laptop (500 000 002)')).toHaveValue('Ashish laptop')
    fireEvent.click(screen.getByRole('checkbox', { name: /Unattended: nobody is at this computer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.saveFavourite).toHaveBeenLastCalledWith('500000002', 'Ashish laptop', true))
  })
})
