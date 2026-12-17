/**
 * The Remote 2.0 window: an indigo sidebar with the workspace's pages, a top bar that says where
 * the person is, and the page itself. It replaces the row of tabs ("Remote", "Connect", "Get help",
 * "This computer", ...) that mixed the web portal's old session-code dashboard with this
 * computer's own screens.
 *
 * Every page is one place: Home (receive and connect), My devices, Favourites, Session history,
 * Unattended access, Support and Settings. Pages that are the web portal's (managing devices and
 * favourites, every session, support requests) open it inside this window, under the same
 * sidebar, with the portal's own menus switched off (`web/src/features/desktop/embedding.ts`).
 */
import type { ReactNode } from 'react'
import {
  Activity,
  ChevronRight,
  Clock3,
  Contact,
  Contrast,
  Headset,
  Home,
  Monitor,
  Settings,
  ShieldCheck,
  Star,
} from 'lucide-react'
import logo from '../features/welcome/assets/remote-logo.webp'
import type { AccountCard } from '../types/agent'
import { AccountMenu } from './AccountMenu'
import { themeLabel, type ThemePreference } from './theme'

export type WorkspacePage =
  | 'home'
  | 'devices'
  | 'favourites'
  | 'contacts'
  | 'history'
  | 'unattended'
  | 'support'
  | 'settings'
  | 'connection-check'
  | 'portal'

export const PAGE_TITLES: Record<WorkspacePage, string> = {
  home: 'Home',
  devices: 'My devices',
  favourites: 'Favourites',
  contacts: 'Contacts',
  history: 'Session history',
  unattended: 'Unattended access',
  support: 'Support',
  settings: 'Settings',
  'connection-check': 'Connection check',
  portal: 'Web workspace',
}

interface NavEntry {
  page: WorkspacePage
  label: string
  icon: ReactNode
  count?: number | null
}

/** One size for every menu icon. */
const NAV_ICON = 19

export interface SidebarProps {
  current: WorkspacePage
  /** Which sidebar entry a portal page belongs to (My devices for /devices, ...). */
  portalSection: WorkspacePage | null
  onSelect: (page: WorkspacePage) => void
  computerName: string
  workspaceName: string
  deviceCount: number | null
  showUnattended: boolean
  /** How many people wait for an answer to a request for unattended access. */
  unattendedWaiting?: number
  /** Whether somebody can ask to connect right now (incoming requests on, not stopped). */
  receiving: boolean
  connected: boolean
  theme: ThemePreference
  onSwitchTheme: () => void
  version: string
  /** The release's build number (`202612120506`): every release so far is version 1.0.0, so this is what tells them apart. */
  build?: string | null
}

export function Sidebar({
  current,
  portalSection,
  onSelect,
  computerName,
  workspaceName,
  deviceCount,
  showUnattended,
  unattendedWaiting,
  receiving,
  connected,
  theme,
  onSwitchTheme,
  version,
  build,
}: SidebarProps) {
  const entries: NavEntry[] = [
    { page: 'home', label: 'Home', icon: <Home size={NAV_ICON} /> },
    { page: 'devices', label: 'My devices', icon: <Monitor size={NAV_ICON} />, count: deviceCount },
    { page: 'favourites', label: 'Favourites', icon: <Star size={NAV_ICON} /> },
    // The person's AICOUNTLY Contacts: the web workspace's page (/contacts), opened inside this window.
    { page: 'contacts', label: 'Contacts', icon: <Contact size={NAV_ICON} /> },
    { page: 'history', label: 'Session history', icon: <Clock3 size={NAV_ICON} /> },
    ...(showUnattended
      ? [{ page: 'unattended' as const, label: 'Unattended access', icon: <ShieldCheck size={NAV_ICON} />, count: unattendedWaiting }]
      : []),
  ]
  // Help and the app's own settings, apart from the places a person works in.
  const tools: NavEntry[] = [
    { page: 'support', label: 'Support', icon: <Headset size={NAV_ICON} /> },
    // Remote 2.3.0: the web workspace's /connection-check (Mumbai and Greater Noida relays), inside this window.
    { page: 'connection-check', label: 'Connection check', icon: <Activity size={NAV_ICON} /> },
    { page: 'settings', label: 'Settings', icon: <Settings size={NAV_ICON} /> },
  ]
  const active = current === 'portal' ? portalSection : current

  const item = (entry: NavEntry) => (
    <button
      key={entry.page}
      type="button"
      className={`ws-nav__item${active === entry.page ? ' ws-nav__item--active' : ''}`}
      aria-current={active === entry.page ? 'page' : undefined}
      title={entry.label}
      onClick={() => onSelect(entry.page)}
    >
      <span className="ws-nav__icon" aria-hidden="true">
        {entry.icon}
      </span>
      <span className="ws-nav__label">{entry.label}</span>
      {entry.count ? <span className="ws-nav__count">{entry.count}</span> : null}
    </button>
  )

  return (
    <aside className="ws-side" aria-label="AICountly Remote">
      {/* Everything above the footer scrolls when the window is short; the footer stays put. */}
      <div className="ws-side__scroll">
        <div className="ws-brand">
          <img className="ws-brand__mark" src={logo} alt="" width={50} height={50} draggable={false} />
          <div>
            <p className="ws-brand__name">AICountly Remote</p>
            <p className="ws-brand__tag">Your connected workspace</p>
          </div>
        </div>

        <div className="ws-account" title={`${workspaceName} · this ${computerName}`}>
          <span className="ws-account__avatar" aria-hidden="true">
            {workspaceName.charAt(0).toUpperCase()}
          </span>
          <span className="ws-account__text">
            <strong>{workspaceName}</strong>
            <small>This {computerName} is linked</small>
          </span>
          {/* Green only while this computer really is connected to AICountly Remote. */}
          <span className={`ws-dot ws-account__dot ${connected ? 'ws-dot--ok' : 'ws-dot--off'}`} aria-hidden="true" />
        </div>

        <nav className="ws-nav" aria-label="Workspace">
          <div className="ws-nav__group">
            <p className="ws-side__label">Workspace</p>
            {entries.map(item)}
          </div>
          <div className="ws-nav__group">
            <p className="ws-side__label">Workspace tools</p>
            {tools.map(item)}
          </div>
        </nav>
      </div>

      <div className="ws-side__bottom">
        <div className="ws-side__status" role="status">
          <span
            className={`ws-dot ${connected && receiving ? 'ws-dot--ok' : connected ? 'ws-dot--idle' : 'ws-dot--off'}`}
            aria-hidden="true"
          />
          <span>
            <strong>
              {!connected ? 'Not connected' : receiving ? 'Available for connections' : 'Not receiving requests'}
            </strong>
            <small>
              {!connected
                ? 'Trying to reach AICountly Remote'
                : receiving
                  ? 'People can ask with your Remote ID'
                  : 'Turn requests on in Home'}
            </small>
          </span>
        </div>
        <button
          type="button"
          className="ws-nav__item ws-side__appearance"
          onClick={onSwitchTheme}
          title="Switch appearance"
        >
          <span className="ws-nav__icon" aria-hidden="true">
            <Contrast size={NAV_ICON} />
          </span>
          <span className="ws-nav__label">{themeLabel(theme)}</span>
        </button>
        <p className="ws-side__foot" title={build ? `Version ${version}, build ${build}` : `Version ${version}`}>
          Version {version}
          {build ? ` · build ${build}` : ''}
        </p>
      </div>
    </aside>
  )
}

export interface TopBarProps {
  page: WorkspacePage
  /** The portal page's own name, when the page is the portal. */
  portalTitle?: string | null
  onHome: () => void
  /** The portal's own tools (Reload, Open in browser), while one of its pages is showing. */
  tools?: ReactNode
  /** Who is signed in; `undefined` hides the account menu (nobody is, on this computer). */
  account?: AccountCard | null
  /** The account card's first read has not answered yet. */
  accountLoading?: boolean
  /** Ask for the account card again. */
  onAccountRetry?: () => void
  onSignOut?: () => void
  onAccountMenu?: (open: boolean) => void
  busy: boolean
}

export function TopBar({ page, portalTitle, onHome, tools, account, accountLoading, onAccountRetry, onSignOut, onAccountMenu, busy }: TopBarProps) {
  const title = page === 'portal' ? (portalTitle ?? PAGE_TITLES.portal) : PAGE_TITLES[page]

  return (
    <header className="ws-top">
      <nav className="ws-crumbs" aria-label="Breadcrumb">
        <button type="button" className="ws-crumbs__root" onClick={onHome}>
          Workspace
        </button>
        <ChevronRight size={14} aria-hidden="true" />
        <span aria-current="page">{title}</span>
      </nav>

      <div className="ws-top__right">
        {tools}
        {account !== undefined ? (
          <AccountMenu
          account={account}
          loading={accountLoading}
          onRetry={onAccountRetry}
          onSignOut={onSignOut}
          busy={busy}
          onOpenChange={onAccountMenu}
        />
        ) : null}
      </div>
    </header>
  )
}
