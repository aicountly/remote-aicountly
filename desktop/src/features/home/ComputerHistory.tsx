import { useCallback, useEffect, useState } from 'react'

import * as bridge from '../../services/tauri'
import type { DeviceHistory, HistorySession, SessionSummary } from '../../types/agent'
import { formatDate } from '../unattended/UnattendedCard'
import { RecentSessions } from './RecentSessions'
import { SessionRecordButton } from './SessionRecord'

/** `3725` → `1 h 2 min`; under a minute reads `under a minute`. */
export function formatDuration(seconds: number | null): string | null {
  if (seconds === null || seconds < 0) return null
  if (seconds < 60) return 'under a minute'

  const minutes = Math.round(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60

  if (hours === 0) return `${minutes} min`

  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

/** "Unattended · Sam · controlled · 12 min" */
export function describeSession(session: HistorySession): string {
  // One the owner went out to: where, not who came.
  if (session.role === 'CONNECTED') {
    const parts = [session.peers.length > 0 ? `Connected to ${session.peers.join(', ')}` : `Connected · ${session.displayId}`]
    if (session.controlled) parts.push('controlled')
    const duration = formatDuration(session.durationSeconds)
    if (duration) parts.push(duration)
    return parts.join(' · ')
  }

  const parts = [
    // In the words the rest of the window uses: "Attended" and "Control
    // companion" are the API's names for them, and nobody's.
    session.accessMode === 'UNATTENDED'
      ? 'Unattended'
      : session.role === 'COMPANION'
        ? 'Shared from the browser'
        : 'Help session',
    session.peers.length > 0 ? session.peers.join(', ') : 'Nobody joined',
  ]

  if (session.controlled) parts.push('controlled')

  const duration = formatDuration(session.durationSeconds)
  if (duration) parts.push(duration)

  return parts.join(' · ')
}

/** Both lists as one, newest first: what the owner did, wherever it was. */
export function allSessions(history: DeviceHistory): HistorySession[] {
  return [...history.sessions, ...(history.outgoing ?? [])].sort((a, b) =>
    (b.startedAt ?? '').localeCompare(a.startedAt ?? ''),
  )
}

/**
 * Who has been on this computer, and what changed about it — from the
 * server's record, which this application cannot alter. Falls back to the
 * sessions this run has seen when the record cannot be read.
 */
export function ComputerHistory({ recent }: { recent: SessionSummary[] }) {
  const [history, setHistory] = useState<DeviceHistory | null>(null)
  const [failed, setFailed] = useState(false)

  const load = useCallback(async () => {
    try {
      setHistory(await bridge.computerHistory(20))
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  if (failed && !history) return <RecentSessions sessions={recent} />

  return (
    <section className="card" aria-labelledby="computer-history-title">
      <div className="card__header">
        <div>
          <h2 className="card__title" id="computer-history-title">
            History
          </h2>
          <p className="card__subtitle">
            Sessions you ran from your account, connections to this computer and changes to it, newest first.
          </p>
        </div>
        <button type="button" className="btn btn--secondary btn--small" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      {!history ? (
        <p className="empty">Reading the history…</p>
      ) : (
        <>
          <h3 className="help__list-title">Your connections</h3>
          {(history.outgoing ?? []).length === 0 ? (
            <p className="empty">You have not connected to another computer yet.</p>
          ) : (
            <div className="card__rows">
              {(history.outgoing ?? []).map((session) => (
                <div className="row" key={session.uuid}>
                  <span className="row__label">{describeSession(session)}</span>
                  <span className="row__end">
                    <span className="row__value" style={{ fontWeight: 400 }}>
                      {formatDate(session.startedAt)}
                    </span>
                    <SessionRecordButton session={session} label={describeSession(session)} />
                  </span>
                </div>
              ))}
            </div>
          )}

          <h3 className="help__list-title">Connections to this computer</h3>
          {history.sessions.length === 0 ? (
            <p className="empty">Nobody has connected to this computer yet.</p>
          ) : (
            <div className="card__rows">
              {history.sessions.map((session) => (
                <div className="row" key={session.uuid}>
                  <span className="row__label">{describeSession(session)}</span>
                  <span className="row__end">
                    <span className="row__value" style={{ fontWeight: 400 }}>
                      {formatDate(session.startedAt)}
                    </span>
                    <SessionRecordButton session={session} label={describeSession(session)} />
                  </span>
                </div>
              ))}
            </div>
          )}

          <h3 className="help__list-title">Changes</h3>
          {history.events.length === 0 ? (
            <p className="empty">No changes recorded.</p>
          ) : (
            <div className="card__rows">
              {history.events.map((event, index) => (
                <div className="row" key={`${event.event}-${event.at ?? index}`}>
                  <span className="row__label">
                    {event.summary}
                    {event.actorName ? ` · ${event.actorName}` : ''}
                  </span>
                  <span className="row__value" style={{ fontWeight: 400 }}>
                    {formatDate(event.at)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}
