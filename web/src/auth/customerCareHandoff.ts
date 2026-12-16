import { setGuestToken } from '../services/api/client'

/**
 * AICOUNTLY customer care arriving from flow.aicountly.org.
 *
 * Flow's server asks Remote to join a customer's Support code for one of its agents (`POST /flow/join`)
 * and sends the agent's browser to `/room/{uuid}#cc=<guest credential>`. The credential is in the
 * fragment, which no server and no log ever sees, and it leaves the address here — before analytics or
 * the router read it — and is kept for this tab only, like any guest's.
 *
 * Only on a room address: a `#cc=` anywhere else is ignored and left alone.
 *
 * The tab is marked as a customer care visit, so it is a guest visit even when the agent is also signed
 * in to Remote with an account in this browser (`isCustomerCareVisit`, read by AuthProvider): the room's
 * calls then carry the customer care credential, and the account sign-in is left as it was.
 */
const VISIT_KEY = 'remote:customerCareVisit'

export function isCustomerCareVisit(): boolean {
  try {
    return sessionStorage.getItem(VISIT_KEY) === '1' && sessionStorage.getItem('remote:guestToken') !== null
  } catch {
    return false
  }
}

export function captureCustomerCareHandoff(location: Location): boolean {
  if (!location.pathname.startsWith('/room/') || !location.hash.includes('cc=')) return false

  const params = new URLSearchParams(location.hash.slice(1))
  const token = params.get('cc')

  if (!token || !token.startsWith('guest.')) return false

  setGuestToken(token)
  try {
    sessionStorage.setItem(VISIT_KEY, '1')
  } catch {
    /* without sessionStorage there is no guest token either */
  }
  params.delete('cc')
  const rest = params.toString()
  window.history.replaceState(null, '', `${location.pathname}${location.search}${rest ? `#${rest}` : ''}`)

  return true
}
