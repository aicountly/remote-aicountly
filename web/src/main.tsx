import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import App from './App.tsx'
import { AuthProvider } from './auth/AuthProvider.tsx'
import { purgeLegacySharedAuthToken } from './auth/sharedAuthCookie'
import { router } from './app/router'
import { initAnalytics, trackRouterPageViews } from './utils/analytics'
import { initEstateAnalytics, recordEstateRouterPageViews } from './analytics/estateAnalytics'
import { stashDesktopSignInReturnPath } from './features/desktop/returnPath'
import { captureDesktopHandoff } from './auth/desktopHandoff'
import { captureCustomerCareHandoff } from './auth/customerCareHandoff'

import './styles/tokens.css'
import './styles/base.css'
import './styles/app.css'
import './styles/room.css'
import './styles/remote2.css'
import './styles/workspace.css'
// The shared company-access screens' styles (Users & Access, the company directory), served as a
// same-origin stylesheet; while it is applied the package injects no <style> of its own (its README).
import './company-access/company-access.css'

// The desktop application's sign-in hand-off leaves the address before
// analytics or the router can see it — see auth/desktopHandoff.ts.
captureDesktopHandoff(window.location)

// AICOUNTLY customer care's guest credential from flow.aicountly.org, likewise — see auth/customerCareHandoff.ts.
captureCustomerCareHandoff(window.location)

// Before AuthProvider's redirect effect can ever run — see returnPath.ts.
stashDesktopSignInReturnPath(window.location)

// Page-view tracking via the router instance's subscription API: this fires
// on every navigation regardless of route nesting, including /room/:uuid and
// /join/:token, which deliberately sit outside AppShell (see app/router.tsx).
// Paths only — a query can be a desktop sign-in code — and the landing page
// too, which the subscription alone never reports.
initAnalytics()
trackRouterPageViews(router)
// Estate analytics (analytics.aicountly.org): the same router subscription, so the two pipelines
// report the same navigations. Every subject is a customer and no company is recorded, both of
// which are the backend's call, not this file's — see analytics/estateAnalytics.ts.
initEstateAnalytics()
recordEstateRouterPageViews(router)

// Remove the retired shared auth_token cookie an older release may have left.
purgeLegacySharedAuthToken()

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Root element #root not found')

createRoot(rootElement).render(
  <StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </StrictMode>,
)
