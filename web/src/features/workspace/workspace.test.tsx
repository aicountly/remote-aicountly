import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  fetchFavourites: vi.fn(),
  fetchDevices: vi.fn(),
}))
vi.mock('../../services/api/remote', () => api)

const remote = vi.hoisted(() => ({
  state: {
    bootstrap: { user: { displayName: 'Asha Rao', isSupportAgent: false }, metrics: null, recentSessions: [] },
    policy: { remoteEnabled: true, allowedShareModes: ['SCREEN'], companyName: null },
    capabilities: null,
    status: 'ready',
    error: null,
    refresh: () => undefined,
    scopeType: 'PERSONAL',
    companyId: null,
    can: () => true,
  } as Record<string, unknown>,
}))
vi.mock('../../app/RemoteProvider', () => ({ useRemote: () => remote.state }))
vi.mock('../../services/browser/capabilities', () => ({ describeCaptureLimitation: () => null }))

import DashboardPage from '../dashboard/DashboardPage'
import DevicesOverviewPage from '../devices/DevicesOverviewPage'
import SupportHubPage from '../support/SupportHubPage'
import FavouritesPage from './FavouritesPage'
import { sectionOf, titleOf } from '../../app/AppShell'

function Where() {
  const location = useLocation()
  return <p data-testid="where">{location.pathname + location.search}</p>
}

function renderAt(path: string, element: React.ReactNode) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={path.split('?')[0]} element={element} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )
}

const favourite = (over: Record<string, unknown>) => ({
  uuid: 'f1',
  remoteId: '391 825 074',
  label: 'Office PC',
  pinned: true,
  ownComputer: false,
  presence: 'ONLINE',
  deviceName: 'OFFICE',
  operatingSystem: 'Windows',
  unattendedAccessEnabled: false,
  deviceUuid: null,
  createdAt: null,
  updatedAt: null,
  ...over,
})

const device = (over: Record<string, unknown>) => ({
  uuid: 'd1',
  remoteId: '482 719 603',
  deviceName: 'Home laptop',
  operatingSystem: 'Windows',
  osVersion: '11',
  status: 'ACTIVE',
  online: true,
  unattendedAccessEnabled: true,
  lastSeenAt: null,
  ...over,
})

beforeEach(() => {
  api.fetchFavourites.mockReset().mockResolvedValue({ favourites: [] })
  api.fetchDevices.mockReset().mockResolvedValue({ devices: [] })
})

describe('Remote 2.0 web workspace', () => {
  it('Home connects by Remote ID with the chosen mode, View only included', async () => {
    renderAt('/', <DashboardPage />)

    expect(screen.getByRole('heading', { name: 'Ready to connect?' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Remote ID'), { target: { value: '391825074' } })
    fireEvent.click(screen.getByRole('radio', { name: /View only/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Connect/ }))

    expect(screen.getByTestId('where').textContent).toBe('/connect?remoteId=391825074&mode=VIEW&go=1')
  })

  it('Home offers Remote control, which the browser can do for a computer running the app', () => {
    renderAt('/', <DashboardPage />)

    expect(screen.getByRole('radio', { name: /Remote control/ })).toHaveAttribute('aria-checked', 'true')
  })

  it('Favourites lists saved computers and connects to one; an offline one cannot be picked', async () => {
    api.fetchFavourites.mockResolvedValue({
      favourites: [favourite({}), favourite({ uuid: 'f2', label: 'Shop till', presence: 'OFFLINE' })],
    })
    renderAt('/favourites', <FavouritesPage />)

    const buttons = await screen.findAllByRole('button', { name: /Connect/ })
    expect(buttons[1]).toBeDisabled()
    fireEvent.click(buttons[0])

    expect(screen.getByTestId('where').textContent).toBe('/connect?remoteId=391825074&mode=CONTROL&go=1')
  })

  it('My devices searches by Remote ID, filters offline ones and connects', async () => {
    api.fetchDevices.mockResolvedValue({
      devices: [
        device({}),
        device({ uuid: 'd2', deviceName: 'Old desktop', remoteId: '111 222 333', online: false }),
        device({ uuid: 'd3', deviceName: 'Gone', status: 'REVOKED' }),
      ],
    })
    renderAt('/devices', <DevicesOverviewPage />)

    expect(await screen.findByText('Home laptop')).toBeInTheDocument()
    expect(screen.queryByText('Gone')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Search devices'), { target: { value: '111 222' } })
    expect(screen.queryByText('Home laptop')).not.toBeInTheDocument()
    expect(screen.getByText('Old desktop')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Search devices'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('radio', { name: 'Online' }))
    expect(screen.queryByText('Old desktop')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Connect to Home laptop' }))
    expect(screen.getByTestId('where').textContent).toBe('/connect?remoteId=482719603&mode=CONTROL&go=1')
  })

  it('My devices connects to an unattended computer straight away, not by a request to accept', async () => {
    api.fetchDevices.mockResolvedValue({ devices: [device({})], canConnectUnattended: true })
    renderAt('/devices', <DevicesOverviewPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Connect to Home laptop' }))
    expect(screen.getByTestId('where').textContent).toBe('/connect/d1')
  })

  it('Support joins with a session code and starts one-off help', async () => {
    renderAt('/help', <SupportHubPage />)

    fireEvent.change(screen.getByLabelText('Session code'), { target: { value: '123 456 789' } })
    fireEvent.click(screen.getByRole('button', { name: /^Join/ }))

    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/join?code=123456789'))
  })

  it('names each page and puts it under its sidebar entry', () => {
    expect([sectionOf('/'), titleOf('/')]).toEqual(['home', 'Home'])
    expect([sectionOf('/connect'), titleOf('/connect')]).toEqual(['home', 'Connect to a computer'])
    expect([sectionOf('/devices/manage'), titleOf('/devices/manage')]).toEqual(['devices', 'Manage devices'])
    expect([sectionOf('/sessions/abc'), titleOf('/sessions')]).toEqual(['history', 'Session history'])
    expect([sectionOf('/join'), titleOf('/start')]).toEqual(['support', 'Get a code'])
    expect(sectionOf('/support')).toBe('support')
    expect(sectionOf('/settings/')).toBe('settings')
  })
})
