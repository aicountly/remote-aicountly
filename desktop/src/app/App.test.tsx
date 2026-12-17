import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { About, AgentConfig, AgentState, CodecView, PermissionSummary, SessionSummary } from '../types/agent'

/**
 * The window as a whole, over the real bridge: every `invoke` goes to a table
 * of answers keyed by command name, so what is tested is what the window does
 * with what the Rust side says — a rejection with a plain string included,
 * which is how a failing command arrives.
 */

const core = vi.hoisted(() => ({ invoke: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => core)
/** The window's event listeners, by event name, so a test can deliver one. */
const events = vi.hoisted(() => new Map<string, Set<(event: { payload: unknown }) => void>>())
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    const handlers = events.get(name) ?? new Set()
    handlers.add(handler)
    events.set(name, handlers)
    return () => handlers.delete(handler)
  }),
}))

function deliver(name: string, payload: unknown) {
  act(() => events.get(name)?.forEach((handler) => handler({ payload })))
}

const { default: App } = await import('./App')
const { forgetPortalPage } = await import('../features/portal/PortalView')

const CONFIG: AgentConfig = {
  apiBaseUrl: 'https://remote.aicountly.com/api',
  portalUrl: 'https://my.aicountly.com',
  presenceIntervalSeconds: 60,
  runInBackground: true,
  startAtLogin: true,
  captureQuality: 'adaptive',
  openh264Enabled: true,
  allowSecureDesktopUnattended: false,
  shareSound: false,
}

const PERMISSIONS: PermissionSummary = {
  screen_capture: 'ready',
  input_injection: 'ready',
  clipboard: 'ready',
  background_service: 'ready',
  power: 'ready',
}

const CODEC: CodecView = {
  enabled: true,
  status: { state: 'ready', version: '2.6.0', path: 'x', sizeBytes: 1 },
  attribution: 'OpenH264 Video Codec provided by Cisco Systems, Inc.',
  version: '2.6.0',
  file: 'openh264-2.6.0-win64.dll',
}

function about(overrides: Partial<About> = {}): About {
  return {
    product: 'AICountly Remote',
    version: '1.0.0',
    build: '202611140900',
    platform: 'Windows',
    supported: true,
    supportsHosting: true,
    supportsCompanion: true,
    supportsSound: true,
    supportsSecureDesktop: true,
    stopShortcut: 'Ctrl+Alt+Shift+S',
    keyStorage: 'Windows DPAPI (machine scope)',
    logFile: null,
    service: {
      running: true,
      version: '1.0.0',
      enrolled: true,
      deviceUuid: null,
      keyFingerprint: null,
      unattendedEnabled: false,
      detail: null,
    },
    privacyPolicyUrl: 'https://aicountly.com/privacy-policy',
    ...overrides,
  }
}

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionUuid: 'session-uuid',
    displayId: 'AR-10311',
    connectedName: 'Sam',
    companyName: null,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    unattended: false,
    control: { state: 'none', clipboard: false, requesterUuid: null, requesterName: null },
    ...overrides,
  }
}

function state(status: AgentState['status']): AgentState {
  return {
    status,
    deviceName: 'PRIYA-LAPTOP',
    deviceUuid: 'device-uuid',
    companyName: null,
    keyFingerprint: 'AAAA BBBB',
    unattended: { enabled: false, enabledAt: null, lastUsedAt: null, allowedByPolicy: true },
    allowedCapabilities: null,
    agentVersion: '1.0.0',
    recentSessions: [],
  }
}

type Answer = unknown | ((args: unknown) => unknown)

/** What each command answers. A function may throw — a string, as the Rust side does. */
const OWNER = {
  name: 'Meera Shah',
  email: 'meera@example.test',
  custId: '48213',
  mobileMasked: '+91••••••••10',
  photo: null,
}

function answers(table: Record<string, Answer>) {
  const all: Record<string, Answer> = {
    get_permissions: PERMISSIONS,
    get_configuration: CONFIG,
    about: about(),
    device_identity: 'AAAA BBBB',
    codec_status: CODEC,
    check_for_update: null,
    portal_show: undefined,
    portal_hide: undefined,
    portal_check: undefined,
    portal_set_bounds: undefined,
    computer_history: { sessions: [], events: [] },
    list_computers: { computers: [], count: 0 },
    list_favourites: { favourites: [] },
    owner_account: { owner: OWNER },
    open_manage_profile: undefined,
    help_participants: { waiting: [], joined: [] },
    browser_sign_in_status: { phase: 'idle', intent: 'sign_in', message: null },
    refresh_from_server: undefined,
    ...table,
  }

  core.invoke.mockImplementation(async (command: string, args?: unknown) => {
    if (!(command in all)) throw `no answer for ${command}`

    const value = all[command]

    return typeof value === 'function' ? (value as (args: unknown) => unknown)(args) : value
  })
}

function called(command: string): boolean {
  return core.invoke.mock.calls.some(([name]) => name === command)
}

/** One of the pages in the window's sidebar. */
async function tab(name: string | RegExp): Promise<HTMLElement> {
  return within(await screen.findByRole('navigation', { name: 'Workspace' })).findByRole('button', { name })
}

/** Open a page of the web workspace inside the window: My devices → Manage devices. */
async function openWorkspacePage(): Promise<void> {
  await userEvent.click(await tab('My devices'))
  await userEvent.click(await screen.findByRole('button', { name: 'Manage devices' }))
}

beforeEach(() => {
  events.clear()
  core.invoke.mockReset()
  forgetPortalPage()
})

describe('the window', () => {
  /**
   * On the Remote tab the window cannot scroll — the portal is a native layer
   * over a fixed frame — and the consent card's buttons were below the bottom
   * edge with no way to reach them. A question waiting on the person takes the
   * window over instead, and gives it back when it is answered.
   */
  it('gives a request for control the whole window over a web workspace page, and the page back afterwards', async () => {
    const asking = state({
      status: 'in_session',
      ...session({ control: { state: 'requested', clipboard: false, requesterUuid: 'p1', requesterName: 'Sam' } }),
    })
    const granted = state({
      status: 'in_session',
      ...session({ control: { state: 'granted', clipboard: false, requesterUuid: null, requesterName: null } }),
    })

    let current = asking
    answers({
      get_state: () => current,
      grant_control: () => {
        current = granted

        return granted
      },
    })

    const { container } = render(<App />)

    // The request is waiting on every page, a page of the web workspace among them.
    expect(await screen.findByRole('alertdialog', { name: 'Sam is asking to control this computer' })).toBeInTheDocument()
    await openWorkspacePage()
    await waitFor(() => expect(container.querySelector('.portal')).toHaveClass('portal--hidden'))

    const root = container.querySelector('.ws')
    expect(root).not.toHaveClass('ws--portal')
    expect(called('portal_hide')).toBe(true)
    expect(called('portal_show')).toBe(false)

    await userEvent.click(screen.getByRole('button', { name: 'Allow control' }))

    // Answered: the portal is back, and the top of the window says who has the mouse and keyboard.
    await waitFor(() => expect(root).toHaveClass('ws--portal'))
    expect(container.querySelector('.portal')).not.toHaveClass('portal--hidden')
    expect(called('portal_show')).toBe(true)
    expect(screen.getByText(/Sam is controlling this computer/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop control' })).toBeEnabled()
  })

  /**
   * The workspace's own sign-in page is never shown in this window: when the
   * portal goes to it, the welcome screen stands in, and a browser sign-in
   * brings the workspace back.
   */
  it('shows the welcome screen instead of the portal sign-in page, and the workspace after signing in', async () => {
    answers({ get_state: state({ status: 'online' }) })
    const { container } = render(<App />)
    await openWorkspacePage()
    await waitFor(() => expect(container.querySelector('.portal')).not.toBeNull())
    await waitFor(() => expect(events.has('aicountly-remote://portal-sign-in')).toBe(true))

    deliver('aicountly-remote://portal-sign-in', null)

    expect(await screen.findByRole('heading', { name: 'Welcome back.' })).toBeInTheDocument()
    expect(screen.getByText('Sign in to open your workspace.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create an account' })).toBeNull()
    expect(container.querySelector('.portal')).toBeNull()

    deliver('aicountly-remote://browser-sign-in', { phase: 'done', intent: 'sign_in', message: null })

    // Back in the workspace, on Home.
    expect(await screen.findByRole('heading', { name: 'Ready to connect?' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Welcome back.' })).toBeNull()
  })

  it('checks the workspace sign-in as it opens, and asks for a sign-in at once if there is none', async () => {
    answers({ get_state: state({ status: 'online' }) })
    render(<App />)

    // Before any workspace page is opened: nobody has clicked Connect or Contacts.
    expect(await screen.findByRole('heading', { name: 'Ready to connect?' })).toBeInTheDocument()
    await waitFor(() => expect(called('portal_check')).toBe(true))
    expect(called('portal_show')).toBe(false)

    // The workspace turned out to have nobody signed in.
    await waitFor(() => expect(events.has('aicountly-remote://portal-sign-in')).toBe(true))
    deliver('aicountly-remote://portal-sign-in', null)

    expect(await screen.findByRole('heading', { name: 'Welcome back.' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /sign out/i })).toBeNull()

    // Signing in hands the workspace its sign-in straight away, off screen.
    const before = core.invoke.mock.calls.filter(([name]) => name === 'portal_check').length
    deliver('aicountly-remote://browser-sign-in', { phase: 'done', intent: 'sign_in', message: null })

    expect(await screen.findByRole('heading', { name: 'Ready to connect?' })).toBeInTheDocument()
    await waitFor(() =>
      expect(core.invoke.mock.calls.filter(([name]) => name === 'portal_check').length).toBe(before + 1),
    )
  })

  it('does not check the workspace of a computer that is not registered', async () => {
    answers({ get_state: state({ status: 'not_enrolled' }) })
    render(<App />)

    expect(await screen.findByRole('button', { name: /sign in/i })).toBeInTheDocument()
    expect(called('portal_check')).toBe(false)
  })

  it('keeps a running session and its Stop button on screen while the workspace asks for a sign-in', async () => {
    answers({
      get_state: state({
        status: 'in_session',
        ...session({ control: { state: 'granted', clipboard: false, requesterUuid: null, requesterName: null } }),
      }),
    })
    render(<App />)
    expect(await screen.findByRole('button', { name: 'Stop control' })).toBeInTheDocument()
    await openWorkspacePage()
    await waitFor(() => expect(events.has('aicountly-remote://portal-sign-in')).toBe(true))

    deliver('aicountly-remote://portal-sign-in', null)

    expect(await screen.findByRole('heading', { name: 'Welcome back.' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop control' })).toBeInTheDocument()
  })

  /**
   * "Sign out" signs out of the app only: the workspace forgets its sign-in
   * and the welcome screen stands in. The computer stays registered — nothing
   * that unregisters it is called.
   */
  it('signs out of the app only, from the top bar, and shows the welcome screen', async () => {
    answers({ get_state: state({ status: 'online' }), portal_sign_out: undefined })
    const { container } = render(<App />)
    await openWorkspacePage()
    await waitFor(() => expect(container.querySelector('.portal')).not.toBeNull())
    await waitFor(() => expect(events.has('aicountly-remote://portal-sign-in')).toBe(true))

    // Sign out lives in the account menu, behind the person's own name.
    await userEvent.click(await screen.findByRole('button', { name: 'Account: Meera Shah' }))
    // The portal is a native layer over the window: it steps aside so the menu can be seen.
    await waitFor(() => expect(called('portal_hide')).toBe(true))
    const signOut = screen.getByRole('button', { name: 'Sign out' })
    expect(signOut).toHaveAttribute('title', expect.stringContaining('this app only'))

    await userEvent.click(signOut)
    // As the Rust side does once the portal has forgotten its sign-in.
    deliver('aicountly-remote://portal-sign-in', null)

    expect(called('portal_sign_out')).toBe(true)
    expect(called('unregister_device')).toBe(false)
    expect(called('portal_action')).toBe(false)
    expect(await screen.findByRole('heading', { name: 'Welcome back.' })).toBeInTheDocument()
    expect(screen.getByText('Sign in to open your workspace.')).toBeInTheDocument()
    expect(container.querySelector('.portal')).toBeNull()
  })

  it('shows who is signed in, in the top right, with their profile a click away', async () => {
    answers({ get_state: state({ status: 'online' }) })
    render(<App />)

    const button = await screen.findByRole('button', { name: 'Account: Meera Shah' })
    expect(button).toHaveTextContent('Meera')
    expect(screen.queryByRole('group', { name: 'Your account' })).toBeNull()

    await userEvent.click(button)
    const menu = screen.getByRole('group', { name: 'Your account' })
    expect(within(menu).getByText('Meera Shah')).toBeInTheDocument()
    expect(within(menu).getByText('meera@example.test')).toBeInTheDocument()
    // The mobile as the server masked it; the number itself never reaches the app.
    expect(within(menu).getByText('+91••••••••10')).toBeInTheDocument()
    expect(within(menu).getByText('48213')).toBeInTheDocument()

    await userEvent.click(within(menu).getByRole('button', { name: 'Manage profile' }))
    expect(called('open_manage_profile')).toBe(true)
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Your account' })).toBeNull())

    // Escape closes it too.
    await userEvent.click(button)
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('group', { name: 'Your account' })).toBeNull()
  })

  it('asks again for the account when the first read fails, as when the app has just opened (2.3.0)', async () => {
    // 2.2.x asked once, before the device credential had arrived, and showed "?" until the next sign-in.
    let reads = 0
    answers({
      get_state: state({ status: 'online' }),
      owner_account: () => {
        reads += 1
        if (reads === 1) throw 'This computer is not signed in to AICountly Remote yet.'
        return { owner: OWNER }
      },
    })
    render(<App />)

    // Opening the menu with nothing to show asks again at once.
    await userEvent.click(await screen.findByRole('button', { name: /^Account:/ }))
    expect(await screen.findByText('meera@example.test')).toBeInTheDocument()
    expect(reads).toBeGreaterThanOrEqual(2)
  })
  it('still offers Sign out when the server cannot say who is signed in', async () => {
    answers({
      get_state: state({ status: 'online' }),
      owner_account: () => {
        throw 'The server could not be reached.'
      },
      portal_sign_out: undefined,
    })
    render(<App />)

    await userEvent.click(await screen.findByRole('button', { name: 'Account: Your account' }))
    expect(await screen.findByText(/Your account details could not be loaded right now/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(called('portal_sign_out')).toBe(true))
  })

  it('offers Sign out in App settings, and keeps a running session on screen after it', async () => {
    answers({
      get_state: state({
        status: 'in_session',
        ...session({ control: { state: 'granted', clipboard: false, requesterUuid: null, requesterName: null } }),
      }),
      portal_sign_out: undefined,
    })
    render(<App />)
    expect(await screen.findByRole('button', { name: 'Stop control' })).toBeInTheDocument()

    await userEvent.click(await tab('Settings'))
    await userEvent.click(screen.getByRole('button', { name: 'Sign out of this app' }))

    await waitFor(() => expect(called('portal_sign_out')).toBe(true))
    expect(await screen.findByRole('heading', { name: 'Welcome back.' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop control' })).toBeInTheDocument()
    // Signed out already: no second Sign out.
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })

  /** Every failure used to read "Something went wrong.", whatever the Rust side had said. */
  it('shows a failure in the words the Rust side gave for it', async () => {
    answers({
      get_state: state({ status: 'online' }),
      start_help_session: () => {
        throw 'AICountly Remote could not be reached. Check the internet connection and try again.'
      },
    })

    render(<App />)

    await userEvent.click(await tab('Support'))
    await userEvent.click(screen.getByRole('button', { name: 'Get a code' }))

    expect(
      await screen.findByText('AICountly Remote could not be reached. Check the internet connection and try again.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Something went wrong.')).not.toBeInTheDocument()
  })

  /** Offline was one grey pill on one tab, and the screens that need a connection simply failed. */
  it('says on every screen that this computer is not connected, and why', async () => {
    answers({
      get_state: state({ status: 'offline', reason: 'the network connection was lost', retryable: true }),
    })

    render(<App />)

    expect(await screen.findByText('This computer is not connected to AICountly Remote')).toBeInTheDocument()
    expect(screen.getByText(/The network connection was lost\./)).toBeInTheDocument()

    await userEvent.click(await tab('Support'))

    expect(screen.getByText('This computer is not connected to AICountly Remote')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Get a code' })).toBeDisabled()
  })

  /** A Mac shows its own screen now, and was being asked about Windows' prompts. */
  /** Remote 2.0: Home is where somebody connects, by Remote ID, with no second click on the web page. */
  it('opens Home, and connects by Remote ID straight to the request', async () => {
    answers({ get_state: state({ status: 'online' }) })
    render(<App />)

    expect(await screen.findByRole('heading', { name: 'Ready to connect?' })).toBeInTheDocument()
    await userEvent.type(screen.getByLabelText('Remote ID'), '391825074')
    await userEvent.click(screen.getByRole('radio', { name: 'View only' }))
    await userEvent.click(screen.getByRole('button', { name: /^Connect(?!ion check)/ }))

    await waitFor(() =>
      expect(core.invoke).toHaveBeenCalledWith(
        'portal_show',
        expect.objectContaining({ path: '/connect?remoteId=391825074&mode=VIEW&go=1' }),
      ),
    )
  })

  it('connects when Enter is pressed in the Remote ID box, and keeps the ID', async () => {
    answers({ get_state: state({ status: 'online' }) })
    render(<App />)

    await screen.findByRole('heading', { name: 'Ready to connect?' })
    const box = screen.getByLabelText('Remote ID')
    await userEvent.type(box, '391825074{Enter}')

    await waitFor(() =>
      expect(core.invoke).toHaveBeenCalledWith(
        'portal_show',
        expect.objectContaining({ path: expect.stringContaining('remoteId=391825074') }),
      ),
    )
    expect(box).toHaveValue('391 825 074')
  })

  it('lists the owner computers with their Remote IDs, and saved computers under Favourites', async () => {
    answers({
      get_state: state({ status: 'online' }),
      list_computers: {
        count: 2,
        computers: [
          { uuid: 'a', deviceName: 'PRIYA-LAPTOP', remoteId: '482 719 603', operatingSystem: 'Windows', osVersion: '11', status: 'ACTIVE', online: true, lastSeenAt: null, enrolledAt: null, unattendedAccessEnabled: false, isThisComputer: true },
          { uuid: 'b', deviceName: 'Accounts PC', remoteId: '391 825 074', operatingSystem: 'Windows', osVersion: '11', status: 'ACTIVE', online: true, lastSeenAt: null, enrolledAt: null, unattendedAccessEnabled: true, isThisComputer: false },
        ],
      },
      list_favourites: {
        favourites: [
          { uuid: 'f', remoteId: '730 164 285', label: 'Client laptop', pinned: false, ownComputer: false, presence: 'UNKNOWN', deviceName: null, operatingSystem: null, unattendedAccessEnabled: false },
        ],
      },
    })
    render(<App />)

    await userEvent.click(await tab(/^My devices/))
    expect(await screen.findByText('391 825 074')).toBeInTheDocument()
    expect(screen.getByText('You are here')).toBeInTheDocument()

    // Unattended access connects with nobody there (the portal's /connect/:uuid), not by a request to accept.
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() =>
      expect(core.invoke).toHaveBeenCalledWith('portal_show', expect.objectContaining({ path: '/connect/b' })),
    )

    await userEvent.click(await tab('Favourites'))
    expect(await screen.findByText('Client laptop')).toBeInTheDocument()
    expect(screen.getByText('Asks the person there')).toBeInTheDocument()
  })

  /** Contacts are the AICOUNTLY Contacts app's, shown by the web workspace: the entry opens its page here. */
  it('opens Contacts from the sidebar as the web workspace page, under its own entry and name', async () => {
    answers({ get_state: state({ status: 'online' }) })
    render(<App />)

    const entry = await tab('Contacts')
    expect(entry).not.toHaveAttribute('aria-current')
    await userEvent.click(entry)

    await waitFor(() =>
      expect(core.invoke).toHaveBeenCalledWith('portal_show', expect.objectContaining({ path: '/contacts' })),
    )
    expect(await tab('Contacts')).toHaveAttribute('aria-current', 'page')
    expect(await tab('Home')).not.toHaveAttribute('aria-current')
    expect(
      within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('Contacts'),
    ).toHaveAttribute('aria-current', 'page')

    // Between Favourites and Session history, as on the web.
    const labels = within(screen.getByRole('navigation', { name: 'Workspace' }))
      .getAllByRole('button')
      .map((button) => button.textContent)
    expect(labels.indexOf('Contacts')).toBe(labels.indexOf('Favourites') + 1)
    expect(labels.indexOf('Session history')).toBe(labels.indexOf('Contacts') + 1)
  })

  /**
   * Unattended access is switched on in the portal, inside this window, and the Unattended access screen shows
   * what the app last read from the server. It read once a minute, so coming back straight away showed OFF.
   */
  it('reads this computer from the server again on leaving a portal page and on opening Unattended access', async () => {
    answers({ get_state: state({ status: 'online' }) })
    render(<App />)
    const refreshes = () => core.invoke.mock.calls.filter(([name]) => name === 'refresh_from_server').length

    await userEvent.click(await tab('Contacts'))
    await waitFor(() => expect(core.invoke).toHaveBeenCalledWith('portal_show', expect.anything()))
    expect(refreshes()).toBe(0)

    // Back from the portal: read now.
    await userEvent.click(await tab('Home'))
    await waitFor(() => expect(refreshes()).toBe(1))

    // Opening Unattended access reads now too.
    await userEvent.click(await tab('Unattended access'))
    await waitFor(() => expect(refreshes()).toBe(2))
    expect(await screen.findByRole('heading', { name: 'Unattended access' })).toBeInTheDocument()
  })

  it('keeps every page in the menu, with Support, Connection check and Settings under Workspace tools', async () => {
    answers({
      get_state: state({ status: 'online' }),
      list_computers: {
        count: 2,
        computers: [],
      },
    })
    render(<App />)

    const nav = await screen.findByRole('navigation', { name: 'Workspace' })
    const labels = within(nav)
      .getAllByRole('button')
      .map((button) => button.textContent)

    // The same pages, in the same order; the count beside My devices is the live one.
    expect(labels.map((label) => label?.replace(/\d+$/, ''))).toEqual([
      'Home',
      'My devices',
      'Favourites',
      'Contacts',
      'Session history',
      'Unattended access',
      'Support',
      'Connection check',
      'Settings',
    ])

    const tools = within(nav).getByText('Workspace tools').closest('.ws-nav__group') as HTMLElement
    expect(within(tools).getAllByRole('button').map((button) => button.textContent)).toEqual(['Support', 'Connection check', 'Settings'])

    // The page you are on is marked for assistive technology, and only that one.
    expect(within(nav).getByRole('button', { name: 'Home' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('button', { name: 'Settings' })).not.toHaveAttribute('aria-current')
  })

  it('shows every IP address and the timeline of a session from its info icon in Session history', async () => {
    answers({
      get_state: state({ status: 'online' }),
      computer_history: {
        sessions: [],
        events: [],
        outgoing: [
          {
            uuid: 'sess-1',
            displayId: 'RS-1',
            accessMode: 'ATTENDED',
            role: 'CONNECTED',
            status: 'ENDED',
            startedAt: '2026-12-11T09:09:00Z',
            endedAt: '2026-12-11T09:24:00Z',
            durationSeconds: 900,
            peers: ['PC-5'],
            controlled: true,
          },
        ],
      },
      session_record: ({ sessionUuid }: { sessionUuid: string }) => ({
        sessionUuid,
        addresses: [
          { kind: 'PERSON', name: 'Rahul', ownerName: null, isYou: true, isYours: false, tookPart: true, ip: '198.51.100.7', source: 'JOIN' },
          { kind: 'COMPUTER', name: 'PC-5', ownerName: 'Meera', isYou: false, isYours: false, tookPart: true, ip: '203.0.113.9', source: 'JOIN' },
        ],
        notRecorded: 0,
        note: null,
        events: [
          { eventType: 'REMOTE_ACCESS_REQUESTED', actorType: 'USER', actorName: 'Rahul', occurredAt: '2026-12-11T09:09:00Z' },
          { eventType: 'CONTROL_GRANTED', actorType: 'USER', actorName: 'Meera', occurredAt: '2026-12-11T09:10:00Z' },
        ],
      }),
    })
    render(<App />)

    await userEvent.click(await tab('Session history'))
    await userEvent.click(await screen.findByRole('button', { name: /Security details: Connected to PC-5/ }))

    const dialog = await screen.findByRole('dialog', { name: 'Security details' })
    expect(core.invoke).toHaveBeenCalledWith('session_record', { sessionUuid: 'sess-1' })
    const ips = await within(dialog).findByRole('list', { name: 'IP addresses' })
    expect(within(ips).getByText('Rahul (you)')).toBeInTheDocument()
    expect(within(ips).getByText('198.51.100.7')).toBeInTheDocument()
    expect(within(ips).getByText('PC-5 — computer, Meera’s')).toBeInTheDocument()
    expect(within(ips).getByText('203.0.113.9')).toBeInTheDocument()
    const timeline = within(dialog).getByRole('list', { name: 'Timeline' })
    expect(within(timeline).getByText('Asked to connect by Remote ID · Rahul')).toBeInTheDocument()
    expect(within(timeline).getByText('Control of the computer allowed · Meera')).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: 'Security details' })).not.toBeInTheDocument()
  })

  it('offers two-step verification in Settings, where it can be turned off', async () => {
    answers({ get_state: state({ status: 'online' }) })
    render(<App />)

    await userEvent.click(await tab('Settings'))
    expect(await screen.findByRole('heading', { name: 'Two-step verification' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Turn on, turn off or see recovery codes' }))

    await waitFor(() =>
      expect(core.invoke).toHaveBeenCalledWith('portal_show', expect.objectContaining({ path: '/settings#two-step' })),
    )
  })

  it('reads My devices again when the window is looked at again, so online and offline stay true', async () => {
    answers({ get_state: state({ status: 'online' }) })
    render(<App />)

    await userEvent.click(await tab('My devices'))
    await waitFor(() => expect(called('list_computers')).toBe(true))
    const before = core.invoke.mock.calls.filter(([name]) => name === 'list_computers').length

    act(() => {
      window.dispatchEvent(new Event('focus'))
    })

    await waitFor(() =>
      expect(core.invoke.mock.calls.filter(([name]) => name === 'list_computers').length).toBeGreaterThan(before),
    )
  })

  it('takes the Mac banners down once the permissions are granted in System Settings', async () => {
    let granted = false
    answers({
      about: about({ platform: 'macOS', supportsSecureDesktop: false, stopShortcut: '⌘⌥⇧S' }),
      get_state: state({ status: 'online' }),
      get_permissions: () =>
        granted ? PERMISSIONS : { ...PERMISSIONS, screen_capture: 'needs_attention', input_injection: 'needs_attention' },
    })

    render(<App />)

    expect(await screen.findByText('Allow AICountly Remote in Accessibility')).toBeInTheDocument()
    expect(screen.getByText('Allow AICountly Remote in Screen Recording')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Quit and reopen now' })).toBeInTheDocument()

    // The person switches both on in System Settings and comes back to the window.
    granted = true
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })

    await waitFor(() => expect(screen.queryByText('Allow AICountly Remote in Accessibility')).not.toBeInTheDocument())
    expect(screen.queryByText('Allow AICountly Remote in Screen Recording')).not.toBeInTheDocument()
  })

  it('quits and reopens the app from the Screen Recording banner', async () => {
    answers({
      about: about({ platform: 'macOS', supportsSecureDesktop: false, stopShortcut: '⌘⌥⇧S' }),
      get_state: state({ status: 'online' }),
      get_permissions: { ...PERMISSIONS, screen_capture: 'needs_attention' },
      relaunch_app: undefined,
    })

    render(<App />)

    await userEvent.click(await screen.findByRole('button', { name: 'Quit and reopen now' }))

    expect(called('relaunch_app')).toBe(true)
  })

  it('does not offer a Mac the Windows administrator-prompt tick', async () => {
    answers({
      about: about({ platform: 'macOS', supportsSecureDesktop: false, stopShortcut: '⌘⌥⇧S' }),
      get_state: state({
        status: 'in_session',
        ...session({ control: { state: 'requested', clipboard: false, requesterUuid: 'p1', requesterName: 'Sam' } }),
      }),
    })

    render(<App />)

    expect(await screen.findByRole('alertdialog', { name: 'Sam is asking to control this Mac' })).toBeInTheDocument()
    expect(screen.queryByText(/Windows administrator prompts/)).not.toBeInTheDocument()
    expect(screen.getByText('⌘⌥⇧S')).toBeInTheDocument()
  })
})
