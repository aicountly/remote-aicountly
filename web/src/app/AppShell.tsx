import { useEffect, useRef, useState } from 'react'
import { NavLink, Outlet, useNavigate } from 'react-router-dom'
import {
  Building2,
  ChevronDown,
  ClipboardList,
  Check,
  History,
  LayoutDashboard,
  LifeBuoy,
  Menu,
  MonitorSmartphone,
  ScreenShare,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  UserCog,
  Users,
  UsersRound,
  X,
} from 'lucide-react'

import { useAuth } from '../auth/AuthProvider'
import AccountMenu from './AccountMenu'
import { useRemote } from './RemoteProvider'
import { PERMISSIONS } from '../types/remote'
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
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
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

  const companies = bootstrap?.companies ?? []
  const activeCompany = companies.find((company) => company.companyId === companyId)
  const scopeLabel = scopeType === 'PERSONAL' ? 'Personal' : (activeCompany?.name ?? 'Organisation')

  const showAdministration =
    ORGANISATIONS_ENABLED &&
    (can(PERMISSIONS.POLICY_VIEW) || can(PERMISSIONS.POLICY_MANAGE) || can(PERMISSIONS.AUDIT_VIEW))


  // Remote 2.0: one way to connect (by Remote ID, from Home); session codes are under Support.
  const navItems = [
    { to: '/', label: 'Home', icon: LayoutDashboard, end: true },
    // Only for somebody who has a reason to see it: registering, managing or
    // connecting to a machine (§52).
    ...(can(PERMISSIONS.DEVICE_MANAGE) ||
    can(PERMISSIONS.DEVICE_ENROL) ||
    can(PERMISSIONS.UNATTENDED_ACCESS)
      ? [{ to: '/devices', label: 'My devices', icon: MonitorSmartphone }]
      : []),
    { to: '/connect', label: 'Favourites', icon: ScreenShare, end: true },
    { to: '/sessions', label: 'Session history', icon: History },
    { to: '/help', label: 'Support', icon: LifeBuoy },
    ...(showAdministration
      ? [
          { to: '/admin/policy', label: 'Remote policy', icon: ShieldCheck },
          { to: '/admin/permissions', label: 'User permissions', icon: Users },
          { to: '/admin/roles', label: 'Role permissions', icon: UserCog },
          ...(can(PERMISSIONS.AUDIT_VIEW) ? [{ to: '/admin/audit', label: 'Audit trail', icon: ScrollText }] : []),
        ]
      : []),
    // Company access (Manage's company registry): who may open this organisation in Remote.
    ...(ORGANISATIONS_ENABLED && scopeType === 'COMPANY'
      ? [{ to: '/settings/users-access', label: 'Users & Access', icon: UsersRound }]
      : []),
    { to: '/settings', label: 'Settings', icon: Settings },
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

  return (
    <div className="shell">
      {/* The first thing the keyboard reaches: past the header and the navigation, to the page. */}
      <a className="skip-link" href="#main">
        Skip to content
      </a>

      <header className="shell__header">
        <button
          type="button"
          className="btn btn--ghost btn--sm shell__nav-toggle"
          onClick={() => setMobileNavOpen((open) => !open)}
          aria-expanded={mobileNavOpen}
          aria-label={mobileNavOpen ? 'Close navigation' : 'Open navigation'}
        >
          {mobileNavOpen ? <X size={18} aria-hidden="true" /> : <Menu size={18} aria-hidden="true" />}
        </button>

        {/*
         * Switching AICOUNTLY apps opens another product in a browser tab —
         * not something the Remote desktop application's portal offers.
         */}
        {isDesktopApp() ? null : <AppLauncher />}

        <div className="shell__brand">
          <AicountlyLogo />
          <span className="shell__product">Remote</span>
        </div>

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

        <div className="shell__actions">
          {policy && !policy.remoteEnabled ? (
            <span className="badge badge--danger">Remote disabled</span>
          ) : null}

          {/*
            The name and Cust ID, the Manage-profile button and the log-out
            button used to sit here side by side. They are now the suite-wide
            account menu (AICOUNTLY_ACCOUNT_MENU.md), which shows the same
            identity and also lists the other AICOUNTLY accounts signed in on
            this browser.
          */}
          <AccountMenu />
        </div>
      </header>

      <div className="shell__body">
        <nav
          className={mobileNavOpen ? 'shell__nav shell__nav--open' : 'shell__nav'}
          aria-label="AICOUNTLY Remote"
        >
          <ul className="shell__nav-list">
            {navItems.map(({ to, label, icon: Icon, end }) => (
              <li key={to}>
                <NavLink
                  to={to}
                  end={end}
                  className={({ isActive }) => (isActive ? 'shell__nav-link is-active' : 'shell__nav-link')}
                  onClick={() => setMobileNavOpen(false)}
                >
                  <Icon size={16} aria-hidden="true" />
                  <span>{label}</span>
                </NavLink>
              </li>
            ))}
          </ul>

          <div className="shell__nav-foot">
            {/* True of the browser, and the opposite of true inside the desktop application. */}
            {isDesktopApp() ? null : (
              <p className="shell__nav-footnote">
                <ClipboardList size={13} aria-hidden="true" />
                Share and view in this browser. Nothing to install.
              </p>
            )}
            {/* Closes the phone's navigation drawer first, which would otherwise cover the banner. */}
            <AnalyticsPreferencesButton
              className="btn btn--ghost btn--sm shell__nav-preferences"
              onOpen={() => setMobileNavOpen(false)}
            />
          </div>
        </nav>

        {mobileNavOpen ? (
          <button
            type="button"
            className="shell__nav-scrim"
            aria-label="Close navigation"
            onClick={() => setMobileNavOpen(false)}
          >
            <X size={0} aria-hidden="true" />
          </button>
        ) : null}

        <main className="shell__main" id="main" tabIndex={-1}>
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
