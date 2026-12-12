import { useCallback, useRef, useState } from 'react'
import { AlertTriangle, Network } from 'lucide-react'

import InfoPopover from '../../components/ui/InfoPopover'
import StatusBadge from '../../components/ui/StatusBadge'
import { fetchSessionAddresses } from '../../services/api/remote'
import { RemoteApiError } from '../../services/api/client'
import type { RemoteSession, SessionAddress, SessionAddresses, SessionOutcome } from '../../types/remote'
import { formatDateTime } from '../../utils/format'

/**
 * How a session ended, as the history shows it (docs/remote-2.0/CONTRACTS.md,
 * "How a session ended").
 *
 * The wording comes from the API, which knows who is reading ("Ended by you")
 * and what was recorded; this only chooses a tone. Red is for a fault and
 * nothing else, so a column of thirty rows shows at a glance which ones
 * dropped.
 */

type Tone = 'success' | 'info' | 'warning' | 'danger' | 'neutral'

function toneOf(outcome: SessionOutcome): Tone {
  if (outcome.fault) return 'danger'

  switch (outcome.code) {
    case 'IN_PROGRESS':
      return 'success'
    case 'ENDED_BY_YOU':
    case 'ENDED_BY_OTHER':
    case 'ENDED_BY_USER':
      return 'info'
    case 'REQUEST_DECLINED':
    case 'REQUEST_EXPIRED':
    case 'STOPPED_BY_OWNER':
    case 'COMPUTER_REMOVED':
      return 'warning'
    default:
      return 'neutral'
  }
}

/** The Status cell: the outcome, and for a fault an icon whose details say what failed and when. */
export function SessionOutcomeStatus({ session }: { session: RemoteSession }) {
  const outcome = session.outcome

  // An API from before the outcome existed: what it did say.
  if (!outcome) return <StatusBadge status={session.status} />

  return (
    <span className="outcome">
      <span className={`badge badge--${toneOf(outcome)}`}>
        <span className="badge__dot" aria-hidden="true" />
        {outcome.label}
      </span>

      {outcome.fault ? (
        <InfoPopover
          label={`What went wrong in ${session.displayId}`}
          tone="danger"
          icon={<AlertTriangle size={15} aria-hidden="true" />}
        >
          <FaultDetails outcome={outcome} />
        </InfoPopover>
      ) : null}
    </span>
  )
}

export function FaultDetails({ outcome }: { outcome: SessionOutcome }) {
  return (
    <span className="info-popover__body">
      <strong>{outcome.label}</strong>
      <span>{outcome.detail ?? 'No further detail was recorded.'}</span>
      <span className="info-popover__meta">Session ended: {outcome.at ? formatDateTime(outcome.at) : 'time not recorded'}</span>
    </span>
  )
}

/**
 * The icon that lists every address involved in one session, and whose each is.
 *
 * Read when it is first opened, not with the list: the addresses of thirty
 * sessions are not something to fetch because somebody opened their history.
 * The API answers only for a session the person was in, or whose computer is
 * theirs.
 */
export function SessionAddressesButton({ session }: { session: RemoteSession }) {
  const [state, setState] = useState<
    { phase: 'idle' | 'loading' } | { phase: 'loaded'; data: SessionAddresses } | { phase: 'failed'; message: string }
  >({ phase: 'idle' })
  const asked = useRef(false)

  const load = useCallback(() => {
    if (asked.current) return
    asked.current = true
    setState({ phase: 'loading' })

    fetchSessionAddresses(session.uuid).then(
      (data) => setState({ phase: 'loaded', data }),
      (error: unknown) => {
        // Opening it again asks again.
        asked.current = false
        setState({
          phase: 'failed',
          message:
            error instanceof RemoteApiError && error.status === 404
              ? 'The addresses of this session are shown only to the people who were in it and the owner of its computer.'
              : 'The addresses could not be loaded. Open this again to retry.',
        })
      },
    )
  }, [session.uuid])

  return (
    <InfoPopover
      label={`IP addresses in ${session.displayId}`}
      icon={<Network size={15} aria-hidden="true" />}
      onOpen={load}
    >
      <span className="info-popover__body">
        <strong>IP addresses in {session.displayId}</strong>

        {state.phase === 'loaded' ? (
          <>
            {state.data.addresses.length === 0 ? <span>No addresses were recorded for this session.</span> : null}
            <span className="address-list" role="list">
              {state.data.addresses.map((address, index) => (
                <span key={index} className="address-list__item" role="listitem">
                  <span>{whose(address)}</span>
                  <span className={address.ip ? 'mono' : 'info-popover__meta'}>
                    {address.ip ?? 'Not recorded'}
                    {address.source === 'ACTIVITY' ? ' (from the session’s activity record)' : ''}
                  </span>
                </span>
              ))}
            </span>
            {state.data.note ? <span className="info-popover__meta">{state.data.note}</span> : null}
          </>
        ) : state.phase === 'failed' ? (
          <span>{state.message}</span>
        ) : (
          <span>Loading…</span>
        )}
      </span>
    </InfoPopover>
  )
}

/** "Arjun (you)", "Office PC — computer, registered to Meera", "Guest — asked to join, was not in the session". */
function whose(address: SessionAddress): string {
  let text: string

  switch (address.kind) {
    case 'COMPUTER':
      text = `${address.name} — computer, ${address.isYours ? 'registered to you' : address.ownerName ? `registered to ${address.ownerName}` : 'owner not recorded'}`
      break
    case 'CONTROL_APP':
      text = `${address.name} — control app, ${address.isYours ? 'on your computer' : address.ownerName ? `on ${address.ownerName}’s computer` : 'owner not recorded'}`
      break
    case 'GUEST':
      text = `${address.name} — guest`
      break
    default:
      text = address.isYou ? `${address.name} (you)` : address.name
  }

  return address.tookPart ? text : `${text} — asked to join, was not in the session`
}
