import { useEffect, useRef, useState } from 'react'
import { Info } from 'lucide-react'

import * as bridge from '../../services/tauri'
import type { HistorySession, SessionRecord, SessionRecordAddress } from '../../types/agent'
import { formatDate } from '../unattended/UnattendedCard'
import { describeEvent } from './eventLabels'

/**
 * The info icon on a row of this computer's history, and what it opens: every
 * IP address involved in that session, whose each one is, and the session's
 * timeline from the server's record (which this application cannot alter).
 *
 * Read when it is opened, not with the list: the addresses of twenty sessions
 * are not something to fetch because somebody looked at their history. The
 * server answers only for a session this computer's owner was in, or one with
 * a computer of theirs.
 */
export function SessionRecordButton({ session, label }: { session: HistorySession; label: string }) {
  const [open, setOpen] = useState(false)

  return (
    <>
      <button
        type="button"
        className="session-record__open"
        aria-label={`Security details: ${label}`}
        title="IP addresses and timeline"
        onClick={() => setOpen(true)}
      >
        <Info size={16} aria-hidden="true" />
      </button>
      {open ? <SessionRecordDialog session={session} label={label} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

type Phase = { phase: 'loading' } | { phase: 'loaded'; record: SessionRecord } | { phase: 'failed'; message: string }

function SessionRecordDialog({
  session,
  label,
  onClose,
}: {
  session: HistorySession
  label: string
  onClose: () => void
}) {
  const [state, setState] = useState<Phase>({ phase: 'loading' })
  const dialog = useRef<HTMLElement>(null)

  useEffect(() => {
    dialog.current?.focus()
    let cancelled = false

    bridge.sessionRecord(session.uuid).then(
      (record) => {
        if (!cancelled) setState({ phase: 'loaded', record })
      },
      (error: unknown) => {
        if (cancelled) return
        const text = String(error)
        setState({
          phase: 'failed',
          message: /not be found|404/i.test(text)
            ? 'The security details of this session are shown only to the people who were in it and the owner of its computer.'
            : 'The security details could not be loaded. Close this and open it again to retry.',
        })
      },
    )

    return () => {
      cancelled = true
    }
  }, [session.uuid])

  return (
    <div className="update-dialog__backdrop" onClick={onClose}>
      <section
        ref={dialog}
        className="card update-dialog session-record"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-record-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onClose()
        }}
      >
        <h2 className="card__title" id="session-record-title">
          Security details
        </h2>
        <p className="card__subtitle">
          {label} · {formatDate(session.startedAt)} · session {session.displayId}
        </p>

        {state.phase === 'loading' ? (
          <p className="empty">Reading the record…</p>
        ) : state.phase === 'failed' ? (
          <p className="empty">{state.message}</p>
        ) : (
          <>
            <h3 className="help__list-title">IP addresses</h3>
            {state.record.addresses.length === 0 ? (
              <p className="empty">No addresses were recorded for this session.</p>
            ) : (
              <ul className="card__rows session-record__list" aria-label="IP addresses">
                {state.record.addresses.map((address, index) => (
                  <li className="row" key={index}>
                    <span className="row__label">{whose(address)}</span>
                    <span className={`row__value${address.ip ? ' mono' : ''}`} style={{ fontWeight: 400 }}>
                      {address.ip ?? 'Not recorded'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {state.record.note ? <p className="field__hint">{state.record.note}</p> : null}

            <h3 className="help__list-title">Timeline</h3>
            {state.record.events.length === 0 ? (
              <p className="empty">Nothing was recorded for this session.</p>
            ) : (
              <ol className="card__rows session-record__list" aria-label="Timeline">
                {state.record.events.map((event, index) => (
                  <li className="row" key={`${event.eventType}-${index}`}>
                    <span className="row__label">
                      {describeEvent(event.eventType)}
                      {event.actorName ? ` · ${event.actorName}` : ''}
                    </span>
                    <span className="row__value" style={{ fontWeight: 400 }}>
                      {formatTime(event.occurredAt)}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </>
        )}

        <div className="update-dialog__actions">
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </section>
    </div>
  )
}

/** "Arjun (you)", "Office PC — computer, yours", "Guest — asked to join, was not in the session". */
export function whose(address: SessionRecordAddress): string {
  let text: string

  switch (address.kind) {
    case 'COMPUTER':
      text = `${address.name} — computer, ${address.isYours ? 'yours' : address.ownerName ? `${address.ownerName}’s` : 'owner not recorded'}`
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

/** Date and time to the second: a timeline is read for the order things happened in. */
function formatTime(at: string | null): string {
  if (!at) return 'time not recorded'
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return at

  return date.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  })
}
