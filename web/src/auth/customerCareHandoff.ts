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
 */
export function captureCustomerCareHandoff(location: Location): boolean {
  if (!location.pathname.startsWith('/room/') || !location.hash.includes('cc=')) return false

  const params = new URLSearchParams(location.hash.slice(1))
  const token = params.get('cc')

  if (!token || !token.startsWith('guest.')) return false

  setGuestToken(token)
  params.delete('cc')
  const rest = params.toString()
  window.history.replaceState(null, '', `${location.pathname}${location.search}${rest ? `#${rest}` : ''}`)

  return true
}
