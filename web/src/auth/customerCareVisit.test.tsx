import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'

import { AuthProvider, useAuth } from './AuthProvider'
import { captureCustomerCareHandoff, isCustomerCareVisit } from './customerCareHandoff'
import { clearAllTokens, getAuthToken, setAuthToken } from './tokens'
import { getGuestToken, setGuestToken } from '../services/api/client'

/**
 * Codex on PR 145: an agent who is also signed in to Remote with an account in this browser opened the
 * customer's room from Flow, and AuthProvider chose the account ("authenticated"), so /bootstrap went out
 * with the guest credential attached and was refused, and the agent never reached the room. A customer
 * care visit is a guest visit in that tab, and the account sign-in is left exactly as it was.
 */

function Status() {
  const { status } = useAuth()
  return <p data-testid="status">{status}</p>
}

function go(path: string): Location {
  window.history.replaceState(null, '', `${window.location.origin}${path}`)
  return window.location
}

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  clearAllTokens()
  setGuestToken(null)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ ses_key: 'ses-1', expires_in: 900 }), { status: 200 })),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
  localStorage.clear()
  clearAllTokens()
  setGuestToken(null)
  go('/')
})

describe('AICOUNTLY customer care opening a room from Flow', () => {
  it('is a guest in that tab even when the browser holds their Remote sign-in, which is kept', async () => {
    setAuthToken('agent-own-account-token')
    expect(captureCustomerCareHandoff(go('/room/sess-1#cc=guest.payload.sig'))).toBe(true)

    const { getByTestId } = render(
      <AuthProvider>
        <Status />
      </AuthProvider>,
    )

    await waitFor(() => expect(getByTestId('status').textContent).toBe('guest'))
    expect(getGuestToken()).toBe('guest.payload.sig')
    expect(getAuthToken()).toBe('agent-own-account-token')
  })

  it('is not a customer care visit without the hand-off, so an ordinary signed-in room is unchanged', () => {
    setGuestToken('guest.from-an-invitation')
    go('/room/sess-1')

    expect(isCustomerCareVisit()).toBe(false)
  })
})
