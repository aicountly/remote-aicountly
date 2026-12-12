import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
import { sectionOf, titleOf } from '../../app/AppShell'
import { getAppById, resolveAppOrigin } from '../../services/appLauncher'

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
  id: 'c-arjun',
  displayName: 'Arjun Shah',
  organisationName: 'Shah & Co',
  emails: ['arjun@example.test'],
  phones: ['+91 98200 00000'],
  remoteUser: true,
  ...over,
})

const computer = (over: Record<string, unknown> = {}) => ({
  remoteId: '391 825 074',
  name: 'Office PC',
  operatingSystem: 'Windows',
  online: true,
  acceptingRequests: true,
  available: true,
  ...over,
})

const pageOf = (contacts: unknown[], over: Record<string, unknown> = {}) => ({
  contacts,
  page: { page: 1, perPage: 25, total: contacts.length, totalPages: 1, ...over },
})

beforeEach(() => {
  api.fetchContacts.mockReset().mockResolvedValue(pageOf([]))
  api.fetchContactComputers.mockReset().mockResolvedValue({ computers: [], reason: 'NO_SHARED_SESSION', removed: [] })
  api.syncRemoteContacts.mockReset().mockResolvedValue({ added: 0, linked: 0, skipped: 0, remaining: 0 })
  api.fetchFavourites.mockReset().mockResolvedValue({ favourites: [] })
})

describe('Contacts page', () => {
  it('says it is loading, then lists the contacts with organisation, email and phone', async () => {
    let answer: (value: unknown) => void = () => undefined
    api.fetchContacts.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    renderPage()

    expect(screen.getByText('Loading your contacts…')).toBeInTheDocument()

    await act(async () => {
      answer(pageOf([contact(), contact({ id: 'c-2', displayName: 'Kavya', organisationName: null, emails: [], phones: [], remoteUser: false })]))
    })

    expect(await screen.findByText('Arjun Shah')).toBeInTheDocument()
    expect(screen.getByText('Shah & Co')).toBeInTheDocument()
    expect(screen.getByText('arjun@example.test · +91 98200 00000')).toBeInTheDocument()
    expect(screen.getByText('You have connected before')).toBeInTheDocument()
    expect(screen.getByText('By Remote ID')).toBeInTheDocument()
    expect(api.fetchContacts).toHaveBeenCalledWith({ q: '', page: 1, perPage: 25 }, expect.anything())
  })

  it('explains where contacts come from when there are none, with a link to the Contacts app', async () => {
    renderPage()

    expect(await screen.findByText(/You have no contacts yet/)).toBeInTheDocument()
    const links = screen.getAllByRole('link', { name: /Open AICountly Contacts/ })
    expect(links.length).toBe(2)
    for (const link of links) {
      // The Contacts app of this environment: the sandbox one under test (localhost), production's on production.
      expect(link).toHaveAttribute('href', 'https://contacts.gh.aicountly.com')
      expect(link).toHaveAttribute('target', '_blank')
    }
    expect(resolveAppOrigin(getAppById('contacts')!, false)).toBe('https://contacts.aicountly.com')
  })

  it('writes the product name as AICountly, never in capitals', async () => {
    api.fetchContacts.mockResolvedValue(pageOf([contact()]))
    renderPage()

    expect(await screen.findByRole('columnheader', { name: 'AICountly Remote' })).toBeInTheDocument()
    expect(screen.getByText(/^Your AICountly Contacts\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Open AICountly Contacts/ })).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/AICOUNTLY/)
  })

  it('says Contacts could not answer, keeps the person where they are, and tries again', async () => {
    api.fetchContacts.mockRejectedValueOnce(new RemoteApiError('CONTACTS_UNAVAILABLE', 'Contacts could not answer just now.', 503))
    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Contacts could not answer just now. You are still signed in.')

    api.fetchContacts.mockResolvedValue(pageOf([contact()]))
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('Arjun Shah')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('searches Contacts for what is typed, and says when nothing matches', async () => {
    api.fetchContacts.mockResolvedValue(pageOf([contact()]))
    renderPage()
    await screen.findByText('Arjun Shah')

    api.fetchContacts.mockResolvedValue(pageOf([]))
    fireEvent.change(screen.getByLabelText('Search contacts'), { target: { value: ' zzz ' } })

    expect(await screen.findByText('No contact matches “zzz”.')).toBeInTheDocument()
    expect(api.fetchContacts).toHaveBeenLastCalledWith({ q: 'zzz', page: 1, perPage: 25 }, expect.anything())
  })

  it('pages through a long list', async () => {
    api.fetchContacts.mockResolvedValue(pageOf([contact()], { total: 40, totalPages: 2 }))
    renderPage()

    expect(await screen.findByText('Page 1 of 2 · 40 contacts')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()

    api.fetchContacts.mockResolvedValue(pageOf([contact({ id: 'c-9', displayName: 'Zoya' })], { page: 2, total: 40, totalPages: 2 }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(await screen.findByText('Zoya')).toBeInTheDocument()
    expect(api.fetchContacts).toHaveBeenLastCalledWith({ q: '', page: 2, perPage: 25 }, expect.anything())
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  })

  it('adds the people from recent sessions when it opens, and reads the list again when somebody was added', async () => {
    api.syncRemoteContacts.mockResolvedValue({ added: 1, linked: 0, skipped: 0, remaining: 0 })
    renderPage()

    await waitFor(() => expect(api.fetchContacts).toHaveBeenCalledTimes(2))
    expect(api.syncRemoteContacts).toHaveBeenCalledTimes(1)
  })

  it('shows the list all the same when adding people from sessions fails', async () => {
    api.syncRemoteContacts.mockRejectedValue(new RemoteApiError('CONTACTS_UNAVAILABLE', 'no', 503))
    api.fetchContacts.mockResolvedValue(pageOf([contact()]))
    renderPage()

    expect(await screen.findByText('Arjun Shah')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.fetchContacts).toHaveBeenCalledTimes(1)
  })

  it('goes straight to the computer when exactly one of the contact’s computers is online', async () => {
    api.fetchContacts.mockResolvedValue(pageOf([contact()]))
    api.fetchContactComputers.mockResolvedValue({
      computers: [computer(), computer({ remoteId: '111 222 333', name: 'Old laptop', online: false, available: false })],
      reason: null,
    })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Connect to Arjun Shah' }))

    await waitFor(() =>
      expect(screen.getByTestId('where').textContent).toBe('/connect?remoteId=391825074&mode=CONTROL&go=1'),
    )
    expect(api.fetchContactComputers).toHaveBeenCalledWith('c-arjun')
  })

  it('lists the computers to choose from when several are online: online first, offline ones not pickable', async () => {
    api.fetchContacts.mockResolvedValue(pageOf([contact()]))
    api.fetchContactComputers.mockResolvedValue({
      computers: [
        computer(),
        computer({ remoteId: '482 719 603', name: 'Home PC' }),
        computer({ remoteId: '111 222 333', name: 'Old laptop', online: false, available: false }),
        computer({ remoteId: '444 555 666', name: 'Locked PC', acceptingRequests: false, available: false }),
      ],
      reason: null,
    })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Connect to Arjun Shah' }))

    expect(await screen.findByText('Choose one of Arjun Shah’s computers')).toBeInTheDocument()
    expect(screen.queryByTestId('where')).not.toBeInTheDocument()
    expect(screen.getByText(/The person at that computer is asked first, unless you connect with a password/)).toBeInTheDocument()
    expect(screen.getByText('Offline')).toBeInTheDocument()
    expect(screen.getByText('Online · not taking requests')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect to Old laptop' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Connect to Locked PC' })).toBeDisabled()
    // One request, to the computer that was picked: there is no "ask all of them".
    expect(screen.queryByRole('button', { name: /all/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Connect to Home PC' }))
    expect(screen.getByTestId('where').textContent).toBe('/connect?remoteId=482719603&mode=CONTROL&go=1')
  })

  it('says so when none of the contact’s computers is online, and connects to none', async () => {
    api.fetchContacts.mockResolvedValue(pageOf([contact()]))
    api.fetchContactComputers.mockResolvedValue({
      computers: [computer({ online: false, available: false })],
      reason: null,
    })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Connect to Arjun Shah' }))

    expect(await screen.findByText('None of Arjun Shah’s computers is online right now')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect to Office PC' })).toBeDisabled()
  })

  it('asks for a Remote ID when there has been no session with the contact, and connects with the one typed', async () => {
    api.fetchContacts.mockResolvedValue(pageOf([contact({ remoteUser: false })]))
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Connect to Arjun Shah' }))

    expect(await screen.findByText('Ask Arjun Shah for their Remote ID')).toBeInTheDocument()
    const go = screen.getByRole('button', { name: /^Connect$/ })
    expect(go).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Remote ID of Arjun Shah'), { target: { value: '391 825 074' } })
    fireEvent.click(go)

    expect(screen.getByTestId('where').textContent).toBe('/connect?remoteId=391825074&mode=CONTROL&go=1')
  })

  it('points the person’s own card at My devices', async () => {
    api.fetchContacts.mockResolvedValue(pageOf([contact({ displayName: 'Me' })]))
    api.fetchContactComputers.mockResolvedValue({ computers: [], reason: 'YOURSELF' })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Connect to Me' }))

    expect(await screen.findByText(/This is your own card/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'My devices' })).toHaveAttribute('href', '/devices')
  })

  it('says Contacts could not answer when the computers cannot be read, and can be closed', async () => {
    api.fetchContacts.mockResolvedValue(pageOf([contact()]))
    api.fetchContactComputers.mockRejectedValue(new RemoteApiError('CONTACTS_UNAVAILABLE', 'no', 503))
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Connect to Arjun Shah' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Contacts could not answer just now.')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Arjun Shah')).toBeInTheDocument()
  })

  it('has its own sidebar entry and breadcrumb', () => {
    expect([sectionOf('/contacts'), titleOf('/contacts')]).toEqual(['contacts', 'Contacts'])
    expect(sectionOf('/contacts/')).toBe('contacts')
  })
})
