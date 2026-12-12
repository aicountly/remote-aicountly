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
  ChevronRight,
  Clock3,
  Contact,
  Contrast,
  Home,
  LifeBuoy,
  LogOut,
  Monitor,
  Settings,
  ShieldCheck,
  Star,
} from 'lucide-react'
import logo from '../features/welcome/assets/remote-logo.webp'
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
  portal: 'Web workspace',
}

interface NavEntry {
  page: WorkspacePage
  label: string
  icon: ReactNode
  count?: number | null
}

export interface SidebarProps {
  current: WorkspacePage
  /** Which sidebar entry a portal page belongs to (My devices for /devices, ...). */
  portalSection: WorkspacePage | null
  onSelect: (page: WorkspacePage) => void
  computerName: string
  workspaceName: string
  deviceCount: number | null
  showUnattended: boolean
  /** Whether somebody can ask to connect right now (incoming requests on, not stopped). */
  receiving: boolean
  connected: boolean
  theme: ThemePreference
  onSwitchTheme: () => void
  version: string
}

export function Sidebar({
  current,
  portalSection,
  onSelect,
  computerName,
  workspaceName,
  deviceCount,
  showUnattended,
  receiving,
  connected,
  theme,
  onSwitchTheme,
  version,
}: SidebarProps) {
  const entries: NavEntry[] = [
    { page: 'home', label: 'Home', icon: <Home size={17} /> },
    { page: 'devices', label: 'My devices', icon: <Monitor size={17} />, count: deviceCount },
    { page: 'favourites', label: 'Favourites', icon: <Star size={17} /> },
    // The person's AICOUNTLY Contacts: the web workspace's page (/contacts), opened inside this window.
    { page: 'contacts', label: 'Contacts', icon: <Contact size={17} /> },
    { page: 'history', label: 'Session history', icon: <Clock3 size={17} /> },
    ...(showUnattended ? [{ page: 'unattended' as const, label: 'Unattended access', icon: <ShieldCheck size={17} /> }] : []),
    { page: 'support', label: 'Support', icon: <LifeBuoy size={17} /> },
    { page: 'settings', label: 'Settings', icon: <Settings size={17} /> },
  ]
  const active = current === 'portal' ? portalSection : current

  return (
    <aside className="ws-side" aria-label="AICountly Remote">
      <div className="ws-brand">
        <img className="ws-brand__mark" src={logo} alt="" width={38} height={38} />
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
      </div>

      <p className="ws-side__label">Workspace</p>
      <nav className="ws-nav" aria-label="Workspace">
        {entries.map((entry) => (
          <button
            key={entry.page}
            type="button"
            className={`ws-nav__item${active === entry.page ? ' ws-nav__item--active' : ''}`}
            aria-current={active === entry.page ? 'page' : undefined}
            onClick={() => onSelect(entry.page)}
          >
            <span className="ws-nav__icon" aria-hidden="true">
              {entry.icon}
            </span>
            {entry.label}
            {entry.count ? <span className="ws-nav__count">{entry.count}</span> : null}
          </button>
        ))}
      </nav>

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
        <button type="button" className="ws-nav__item" onClick={onSwitchTheme} title="Switch appearance">
          <span className="ws-nav__icon" aria-hidden="true">
            <Contrast size={17} />
          </span>
          {themeLabel(theme)}
        </button>
        <p className="ws-side__foot">Remote 2.0 · version {version}</p>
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
  onSignOut?: () => void
  busy: boolean
}

export function TopBar({ page, portalTitle, onHome, tools, onSignOut, busy }: TopBarProps) {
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
        {onSignOut ? (
          <button type="button" className="ws-quiet" onClick={onSignOut} disabled={busy} title="Sign out of this app only. This computer stays registered, and unattended access is unchanged.">
            <LogOut size={15} aria-hidden="true" />
            <span>Sign out</span>
          </button>
        ) : null}
      </div>
    </header>
  )
}
