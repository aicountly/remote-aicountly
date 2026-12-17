import { useEffect, useRef, useState } from 'react'
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom'
import {
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Contact,
  Home,
  Headset,
  Monitor,
  Activity,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  Star,
  UserCog,
  Users,
  UsersRound,
} from 'lucide-react'

import { useAuth } from '../auth/AuthProvider'
import AccountMenu from './AccountMenu'
import { useRemote } from './RemoteProvider'
import { PERMISSIONS } from '../types/remote'
import { fetchDevices } from '../services/api/remote'
import remoteLogo from '../features/workspace/assets/remote-logo.webp'
import AicountlyLogo, { RemoteMark } from '../components/brand/AicountlyLogo'
import { AppLauncher } from '../components/AppLauncher'
import { isDesktopApp } from '../features/desktop/embedding'
import { OPEN_COMPANY_SWITCHER_EVENT, ORGANISATIONS_ENABLED } from './organisations'
import { consumeDesktopSignInReturnPath } from '../features/desktop/returnPath'
import { ConnectMount } from '../connect/ConnectMount'
import Modal from '../components/ui/Modal'
import { CompanyDirectoryPicker } from '../company-access/index.ts'
import { REGISTRY_APP_NAME, getCompanyRegistry } from '../services/companyRegistry'
import { CompanyRestrictedBanner } from '../components/CompanyRestrictedBanner'
import CompanyIdTag from '../components/ui/CompanyIdTag'
import { AnalyticsPreferencesButton } from '../components/AnalyticsConsent'

/**
 * The application frame: AICOUNTLY header, organisation switcher, navigation.
 *
 * Two rules shape it:
 *   * **administration is permission-gated** (§32) — an ordinary employee never
 *     sees policy or audit items at all, rather than seeing them and being
 *     refused;
 *   * **the organisation is always visible** (§6B) — a person sharing their
 *     screen should never have to wonder which company the session belongs to.
 *
 * It is for somebody signed in. An external guest reaches it only by leaving
 * their session (the room's back arrow goes to "/"), and is shown that the
 * invitation is spent rather than company navigation, a dashboard or the
 * Connect widget (§23).
 */
export default function AppShell() {
  const { status } = useAuth()

  return status === 'guest' ? <GuestOutsideSession /> : <SignedInShell />
}

function GuestOutsideSession() {
  return (
    <div className="guest-page">
      <div className="guest-card">
        <div className="guest-card__brand">
          <AicountlyLogo />
          <span className="guest-card__product">
            <RemoteMark size={16} />
            Remote
          </span>
        </div>

        <h1 className="guest-card__title">You are not in a Remote session</h1>
        <p className="guest-card__body">
          Your invitation gave you access to one session only. You can close this tab.
        </p>
      </div>
    </div>
  )
}

function SignedInShell() {
  const { bootstrap, policy, scopeType, companyId, switchScope, can } = useRemote()
  const navigate = useNavigate()

  const [scopeMenuOpen, setScopeMenuOpen] = useState(false)
  const [browsingCompanies, setBrowsingCompanies] = useState(false)
  const location = useLocation()
  const mayUseDevices =
    can(PERMISSIONS.DEVICE_MANAGE) || can(PERMISSIONS.DEVICE_ENROL) || can(PERMISSIONS.UNATTENDED_ACCESS)
  const [deviceCount, setDeviceCount] = useState<number | null>(null)
  const scopeRef = useRef<HTMLDivElement>(null)

  // AppShell mounts once per authenticated app session (it is not remounted by
  // ordinary navigation), which is exactly when a stashed desktop-signin deep
  // link — written by main.tsx before AuthProvider could bounce this tab to
  // the portal and back, see returnPath.ts — needs to be acted on. A no-op on
  // every visit that never went through main.tsx's stash.
  useEffect(() => {
    const stashed = consumeDesktopSignInReturnPath()

    if (stashed && stashed !== window.location.pathname + window.location.search) {
      navigate(stashed, { replace: true })
    }
    // Intentionally once: this consumes a value written before this component
    // ever mounted, not one that changes across the component's lifetime.
  }, [])

  // "Switch company" in the account menu opens this switcher: same action, second door
  // (AICOUNTLY_ACCOUNT_MENU.md §3). Both ends are behind ORGANISATIONS_ENABLED.
  useEffect(() => {
    if (!ORGANISATIONS_ENABLED) return

    const onOpen = () => setScopeMenuOpen(true)
    window.addEventListener(OPEN_COMPANY_SWITCHER_EVENT, onOpen)

    return () => window.removeEventListener(OPEN_COMPANY_SWITCHER_EVENT, onOpen)
  }, [])

  // Close the organisation menu on an outside click or Escape — a dropdown that
  // only closes by selecting something is a trap for keyboard users.
  useEffect(() => {
    if (!scopeMenuOpen) return

    const onPointerDown = (event: MouseEvent) => {
      if (!scopeRef.current?.contains(event.target as Node)) setScopeMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setScopeMenuOpen(false)
    }

    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)

    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [scopeMenuOpen])

  // My devices shows how many computers are signed in, as in the desktop app. Read again when the
  // context changes; nothing is shown when it cannot be read.
  useEffect(() => {
    if (!mayUseDevices || isDesktopApp()) return

    let live = true
    Promise.resolve()
      .then(() => fetchDevices(scopeType === 'PERSONAL' ? null : companyId))
      .then(
        (listing) => live && setDeviceCount(listing.devices.filter((device) => device.status !== 'REVOKED').length),
        () => live && setDeviceCount(null),
      )
    return () => {
      live = false
    }
  }, [mayUseDevices, scopeType, companyId])

  const companies = bootstrap?.companies ?? []
  const activeCompany = companies.find((company) => company.companyId === companyId)
  const scopeLabel = scopeType === 'PERSONAL' ? 'Personal' : (activeCompany?.name ?? 'Organisation')

  const showAdministration =
    ORGANISATIONS_ENABLED &&
    (can(PERMISSIONS.POLICY_VIEW) || can(PERMISSIONS.POLICY_MANAGE) || can(PERMISSIONS.AUDIT_VIEW))


  // Remote 2.0: the desktop app's pages, in its order. Session codes are under Support.
  type NavItem = { to: string; key: Section; label: string; icon: typeof Home; count?: number | null }
  const navItems: NavItem[] = [
    { to: '/', key: 'home', label: 'Home', icon: Home },
    // Only for somebody who has a reason to see it: registering, managing or
    // connecting to a machine (§52).
    ...(mayUseDevices ? [{ to: '/devices', key: 'devices' as const, label: 'My devices', icon: Monitor, count: deviceCount }] : []),
    { to: '/favourites', key: 'favourites', label: 'Favourites', icon: Star },
    { to: '/contacts', key: 'contacts', label: 'Contacts', icon: Contact },
    { to: '/sessions', key: 'history', label: 'Session history', icon: Clock3 },
  ]
  // Help, administration and settings, apart from the places a person works in.
  const toolItems: NavItem[] = [
    { to: '/help', key: 'support', label: 'Support', icon: Headset },
    // Remote 2.3.0: how well this computer reaches the relays in Mumbai and Greater Noida.
    { to: '/connection-check', key: 'connection-check', label: 'Connection check', icon: Activity },
    ...(showAdministration
      ? [
          { to: '/admin/policy', key: 'admin-policy' as const, label: 'Remote policy', icon: ShieldCheck },
          { to: '/admin/permissions', key: 'admin-permissions' as const, label: 'User permissions', icon: Users },
          { to: '/admin/roles', key: 'admin-roles' as const, label: 'Role permissions', icon: UserCog },
          ...(can(PERMISSIONS.AUDIT_VIEW)
            ? [{ to: '/admin/audit', key: 'admin-audit' as const, label: 'Audit trail', icon: ScrollText }]
            : []),
        ]
      : []),
    // Company access (Manage's company registry): who may open this organisation in Remote.
    ...(ORGANISATIONS_ENABLED && scopeType === 'COMPANY'
      ? [{ to: '/settings/users-access', key: 'users-access' as const, label: 'Users & Access', icon: UsersRound }]
      : []),
    { to: '/settings', key: 'settings', label: 'Settings', icon: Settings },
  ]

  async function chooseScope(nextScope: 'PERSONAL' | 'COMPANY', nextCompanyId: number | null) {
    setScopeMenuOpen(false)
    await switchScope(nextScope, nextCompanyId)
    // Policy differs per organisation, so a screen showing the previous one's
    // data would be misleading. Return to the dashboard, which always reloads.
    navigate('/')
  }

  // Inside the AICOUNTLY Remote desktop app the window has its own 2.0 sidebar and top bar: the
  // portal's would be a second set of menus, with ways back to the old session-code dashboard.
  if (isDesktopApp()) {
    return (
      <div className="shell shell--embedded">
        <main className="shell__main" id="main" tabIndex={-1}>
          <CompanyRestrictedBanner cmpId={companyId} />
          <Outlet />
        </main>
      </div>
    )
  }

  const section = sectionOf(location.pathname)
  const title = titleOf(location.pathname)
  const workspaceName = bootstrap?.user.displayName || 'Your workspace'

  return (
    <div className="ws ws--web">
      {/* The first thing the keyboard reaches: past the sidebar and the top bar, to the page. */}
      <a className="skip-link" href="#main">
        Skip to content
      </a>

      <aside className="ws-side" aria-label="AICOUNTLY Remote">
        {/* Everything above the footer scrolls when the window is short; the footer stays put. */}
        <div className="ws-side__scroll">
          <div className="ws-brand">
            <img className="ws-brand__mark" src={remoteLogo} alt="" width={50} height={50} draggable={false} />
            <div>
              <p className="ws-brand__name">AICOUNTLY Remote</p>
              <p className="ws-brand__tag">Your connected workspace</p>
            </div>
          </div>

          <div className="ws-account" title={`${workspaceName} · ${scopeLabel}`}>
            <span className="ws-account__avatar" aria-hidden="true">
              {workspaceName.charAt(0).toUpperCase()}
            </span>
            <span className="ws-account__text">
              <strong>{workspaceName}</strong>
              <small>{scopeLabel} · signed in on this browser</small>
            </span>
            <span className="ws-dot ws-account__dot ws-dot--ok" aria-hidden="true" />
          </div>

          <nav className="ws-nav" aria-label="Workspace">
            {[
              { heading: 'Workspace', items: navItems },
              { heading: 'Workspace tools', items: toolItems },
            ].map(({ heading, items }) => (
              <div className="ws-nav__group" key={heading}>
                <p className="ws-side__label">{heading}</p>
                {items.map(({ to, label, icon: Icon, key, count }) => (
                  <Link
                    key={to}
                    to={to}
                    title={label}
                    className={`ws-nav__item${section === key ? ' ws-nav__item--active' : ''}`}
                    aria-current={section === key ? 'page' : undefined}
                  >
                    <span className="ws-nav__icon" aria-hidden="true">
                      <Icon size={19} />
                    </span>
                    <span className="ws-nav__label">{label}</span>
                    {count ? <span className="ws-nav__count">{count}</span> : null}
                  </Link>
                ))}
              </div>
            ))}
          </nav>
        </div>

        <div className="ws-side__bottom">
          <div className="ws-side__status">
            <span className="ws-dot ws-dot--ok" aria-hidden="true" />
            <span>
              <strong>Web workspace</strong>
              <small>Connect and share from this browser</small>
            </span>
          </div>
          <AnalyticsPreferencesButton className="btn btn--ghost btn--sm shell__nav-preferences" />
          <p className="ws-side__foot">AICOUNTLY Remote · web</p>
        </div>
      </aside>

      <div className="ws-body">
        <header className="ws-top">
          <nav className="ws-crumbs" aria-label="Breadcrumb">
            <Link to="/" className="ws-crumbs__root">
              Workspace
            </Link>
            <ChevronRight size={14} aria-hidden="true" />
            <span aria-current="page">{title}</span>
          </nav>

          <div className="ws-top__right">
            {/* Always Personal for now (organisations.ts), so there is nothing to switch. */}
            {!ORGANISATIONS_ENABLED ? null : (
            <div className="shell__scope" ref={scopeRef}>
              <button
                type="button"
                className="scope-button"
                onClick={() => setScopeMenuOpen((open) => !open)}
                aria-haspopup="menu"
                aria-expanded={scopeMenuOpen}
              >
                <Building2 size={15} aria-hidden="true" />
                <span className="scope-button__label truncate">{scopeLabel}</span>
                {scopeType === 'COMPANY' ? <CompanyIdTag id={companyId} className="scope-button__id" /> : null}
                <ChevronDown size={14} aria-hidden="true" />
              </button>

              {scopeMenuOpen ? (
                <div className="scope-menu" role="menu">
                  <p className="scope-menu__heading">Remote session context</p>

                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={scopeType === 'PERSONAL'}
                    className="scope-menu__item"
                    onClick={() => void chooseScope('PERSONAL', null)}
                  >
                    <span>
                      <span className="scope-menu__name">Personal</span>
                      <span className="scope-menu__hint">Not linked to an organisation</span>
                    </span>
                    {scopeType === 'PERSONAL' ? <Check size={15} aria-hidden="true" /> : null}
                  </button>

                  {companies.map((company) => (
                    <button
                      key={company.companyId}
                      type="button"
                      role="menuitemradio"
                      aria-checked={companyId === company.companyId}
                      className="scope-menu__item"
                      onClick={() => void chooseScope('COMPANY', company.companyId)}
                    >
                      <span>
                        <span className="scope-menu__name">
                          {company.name} <CompanyIdTag id={company.companyId} />
                        </span>
                        <span className="scope-menu__hint">
                          {company.isCompanyAdmin ? 'Administrator' : 'Member'}
                        </span>
                      </span>
                      {companyId === company.companyId ? <Check size={15} aria-hidden="true" /> : null}
                    </button>
                  ))}

                  {companies.length === 0 ? (
                    <p className="scope-menu__empty">
                      No AICOUNTLY organisations are linked to your account yet. Search your workspace
                      companies below first, or start Remote from a product such as AICOUNTLY Books to bring
                      its organisation across.
                    </p>
                  ) : null}

                  <button
                    type="button"
                    role="menuitem"
                    className="scope-menu__item scope-menu__browse"
                    onClick={() => {
                      setScopeMenuOpen(false)
                      setBrowsingCompanies(true)
                    }}
                  >
                    <span className="scope-menu__name">
                      <Search size={14} aria-hidden="true" /> Browse all workspace companies
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
            )}

            <Modal
              open={ORGANISATIONS_ENABLED && browsingCompanies}
              title="Workspace companies"
              description="Every company you can see in your Aicountly workspaces. Seeing a company does not give access to it."
              onClose={() => setBrowsingCompanies(false)}
              size="lg"
            >
              {browsingCompanies ? (
                <CompanyDirectoryPicker
                  client={getCompanyRegistry()}
                  appName={REGISTRY_APP_NAME}
                  title={null}
                  selectedCmpId={scopeType === 'COMPANY' ? companyId : null}
                  onOpen={(company) => {
                    setBrowsingCompanies(false)
                    void chooseScope('COMPANY', company.cmp_id)
                  }}
                />
              ) : null}
            </Modal>

            {policy && !policy.remoteEnabled ? <span className="badge badge--danger">Remote disabled</span> : null}
            {/* Switching AICOUNTLY apps opens another product in a browser tab. */}
            <AppLauncher />
            {/* The suite-wide account menu (AICOUNTLY_ACCOUNT_MENU.md): who is signed in, the other
                AICOUNTLY accounts on this browser, Manage profile and Log out. */}
            <AccountMenu />
          </div>
        </header>

        <main className="ws-main" id="main" tabIndex={-1}>
          <CompanyRestrictedBanner cmpId={companyId} />
          <Outlet />
        </main>
      </div>

      {/* AICOUNTLY Connect (AI Pulse pinned first): its own element under <body>,
          bottom-right; gone with the shell on sign-out and in the session room. */}
      <ConnectMount />
    </div>
  )
}

type Section =
  | 'home'
  | 'devices'
  | 'favourites'
  | 'contacts'
  | 'history'
  | 'support'
  | 'settings'
  | 'users-access'
  | 'admin-policy'
  | 'admin-permissions'
  | 'admin-roles'
  | 'admin-audit'
  | 'connection-check'
  | null

/** Which sidebar entry a page belongs to: Support for /help, /start, /join and /support, and so on. */
export function sectionOf(pathname: string): Section {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (path === '/' || path.startsWith('/connect')) return 'home'
  if (path.startsWith('/devices')) return 'devices'
  if (path === '/favourites') return 'favourites'
  if (path === '/contacts') return 'contacts'
  if (path.startsWith('/sessions')) return 'history'
  if (['/help', '/start', '/join', '/support'].some((p) => path === p || path.startsWith(`${p}/`))) return 'support'
  if (path === '/connection-check') return 'connection-check'
  if (path.startsWith('/settings/users-access')) return 'users-access'
  if (path.startsWith('/settings')) return 'settings'
  if (path.startsWith('/admin/policy')) return 'admin-policy'
  if (path.startsWith('/admin/permissions')) return 'admin-permissions'
  if (path.startsWith('/admin/roles')) return 'admin-roles'
  if (path.startsWith('/admin/audit')) return 'admin-audit'
  return null
}

/** The page's name in the top bar's breadcrumb ("Workspace > My devices"). */
export function titleOf(pathname: string): string {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (path === '/') return 'Home'
  if (path.startsWith('/connect')) return 'Connect to a computer'
  if (path === '/devices/manage') return 'Manage devices'
  if (path.startsWith('/devices')) return 'My devices'
  if (path === '/favourites') return 'Favourites'
  if (path === '/contacts') return 'Contacts'
  if (path.startsWith('/sessions/')) return 'Session'
  if (path === '/sessions') return 'Session history'
  if (path === '/help') return 'Support'
  if (path === '/start') return 'Get a code'
  if (path === '/join') return 'Join with a code'
  if (path === '/support') return 'Support requests'
  if (path === '/connection-check') return 'Connection check'
  if (path.startsWith('/settings/users-access')) return 'Users & Access'
  if (path === '/settings') return 'Settings'
  if (path.startsWith('/admin')) return 'Administration'
  if (path === '/desktop-signin') return 'Sign in the desktop app'
  return 'Not found'
}
