import { lazy, Suspense } from 'react'
import { createBrowserRouter, Navigate } from 'react-router-dom'

import AppShell from './AppShell'
import { ORGANISATIONS_ENABLED } from './organisations'
import RouteFallback from '../components/ui/RouteFallback'
import RouteError from '../components/ui/RouteError'
import { isDesktopApp } from '../features/desktop/embedding'

/**
 * Routes.
 *
 * Every screen is lazy (§65): the dashboard is what most visits need, and the
 * session room in particular pulls in the WebRTC layer that a person reading
 * their history never touches.
 *
 * `/room/:uuid` and `/join/:token` sit **outside** the shell. The room is a
 * full-screen workspace with its own chrome, and the guest join page must not
 * show company navigation to somebody who has no AICOUNTLY account (§23).
 */

const Dashboard = lazy(() => import('../features/dashboard/DashboardPage'))
const StartSession = lazy(() => import('../features/sessions/StartSessionPage'))
const JoinSession = lazy(() => import('../features/sessions/JoinSessionPage'))
const SessionsList = lazy(() => import('../features/sessions/SessionsPage'))
const SessionDetail = lazy(() => import('../features/sessions/SessionDetailPage'))
const SupportRequests = lazy(() => import('../features/support/SupportPage'))
const SupportHub = lazy(() => import('../features/support/SupportHubPage'))
const Devices = lazy(() => import('../features/devices/DevicesPage'))
const DevicesOverview = lazy(() => import('../features/devices/DevicesOverviewPage'))
const Favourites = lazy(() => import('../features/workspace/FavouritesPage'))
const Contacts = lazy(() => import('../features/contacts/ContactsPage'))
const SessionRoom = lazy(() => import('../features/room/SessionRoomPage'))
const GuestJoin = lazy(() => import('../features/sessions/GuestJoinPage'))
const AdminPolicy = lazy(() => import('../features/admin/PolicyPage'))
const AdminPermissions = lazy(() => import('../features/admin/PermissionsPage'))
const AdminRolePermissions = lazy(() => import('../features/admin/RolePermissionsPage'))
const AdminAudit = lazy(() => import('../features/admin/AuditPage'))
const SettingsPage = lazy(() => import('../features/settings/SettingsPage'))
const UsersAccessPage = lazy(() => import('../features/settings/UsersAccessPage'))
const DesktopSignIn = lazy(() => import('../features/desktop/DesktopSignInPage'))
const ConnectById = lazy(() => import('../features/access/ConnectByIdPage'))
const ConnectDevice = lazy(() => import('../features/devices/ConnectDevicePage'))
const ConnectionCheck = lazy(() => import('../features/connectionCheck/ConnectionCheckPage'))
const NotFound = lazy(() => import('../features/misc/NotFoundPage'))

/** Decided when it renders: the desktop app marks the page as embedded after this module loads. */
function DevicesRoute() {
  return isDesktopApp() ? <Devices /> : <DevicesOverview />
}

function page(element: React.ReactNode) {
  return <Suspense fallback={<RouteFallback />}>{element}</Suspense>
}

export const router = createBrowserRouter([
  {
    path: '/',
    element: <AppShell />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: page(<Dashboard />) },
      { path: 'start', element: page(<StartSession />) },
      { path: 'join', element: page(<JoinSession />) },
      { path: 'sessions', element: page(<SessionsList />) },
      { path: 'sessions/:uuid', element: page(<SessionDetail />) },
      { path: 'support', element: page(<SupportRequests />) },
      // Remote 2.0: Support — session codes (start, join) and support requests.
      { path: 'help', element: page(<SupportHub />) },
      // Remote 2.0: My devices is the overview (search, Remote ID, Connect); managing them is
      // /devices/manage. The desktop app opens /devices to manage, so it keeps that page there.
      { path: 'devices', element: page(<DevicesRoute />) },
      { path: 'devices/manage', element: page(<Devices />) },
      { path: 'favourites', element: page(<Favourites />) },
      // The person's AICOUNTLY Contacts (read from the Contacts app; Remote stores none), with Connect.
      { path: 'contacts', element: page(<Contacts />) },
      // Connect to one of your own computers and go straight to the session —
      // what the desktop application's "Your computers" list opens.
      { path: 'connect/:deviceUuid', element: page(<ConnectDevice />) },
      // Remote 2.0: ask any computer by its Remote ID; the person there accepts on its screen.
      { path: 'connect', element: page(<ConnectById />) },
      // An organisation's administration, and its users and access. While
      // Remote has no organisations (organisations.ts) an old bookmark to one
      // of these goes to the dashboard rather than to a page about nothing.
      ...(ORGANISATIONS_ENABLED
        ? [
            { path: 'admin/policy', element: page(<AdminPolicy />) },
            { path: 'admin/permissions', element: page(<AdminPermissions />) },
            { path: 'admin/roles', element: page(<AdminRolePermissions />) },
            { path: 'admin/audit', element: page(<AdminAudit />) },
            { path: 'settings/users-access', element: page(<UsersAccessPage />) },
          ]
        : [
            { path: 'admin/*', element: <Navigate to="/" replace /> },
            { path: 'settings/users-access', element: <Navigate to="/" replace /> },
          ]),
      { path: 'settings', element: page(<SettingsPage />) },
      // Remote 2.3.0: speed and connection quality to each relay region (Mumbai, Greater Noida).
      { path: 'connection-check', element: page(<ConnectionCheck />) },
      { path: 'desktop-signin', element: page(<DesktopSignIn />) },
      { path: '*', element: page(<NotFound />) },
    ],
  },
  // The live session workspace: no shell, no navigation, nothing competing
  // with the shared screen (§33).
  { path: '/room/:uuid', element: page(<SessionRoom />), errorElement: <RouteError /> },
  // A one-time invitation link. Deliberately outside the shell — a guest gets
  // the session and nothing else (§23).
  { path: '/join/:token', element: page(<GuestJoin />), errorElement: <RouteError /> },
  // The portal returns here after sign-in; AuthProvider has already consumed
  // the token by the time this renders.
  { path: '/auth/callback', element: <CallbackLanding /> },
  // The desktop application's sign-in hand-off (auth/desktopHandoff.ts), which
  // has already left the address — and been turned into "/" — by now.
  { path: '/auth/desktop', element: <CallbackLanding /> },
])

/**
 * Where the portal's callback goes. The router is created on /auth/callback,
 * before AuthProvider puts the page the person was opening back in the address
 * bar (auth/portal.ts `clearCallbackFromUrl`), so it still thinks it is on the
 * callback: follow the browser there — query and hash included — or home when
 * there was none.
 */
export function CallbackLanding() {
  const { pathname, search, hash } = window.location
  const target = pathname !== '/auth/callback' ? `${pathname}${search}${hash}` : '/'
  return <Navigate to={target} replace />
}
