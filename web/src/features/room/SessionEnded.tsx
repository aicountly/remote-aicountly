import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { AlertTriangle, CheckCircle2, MonitorUp } from 'lucide-react'

import { submitFeedback } from '../../services/api/remote'
import type { SessionDetail, SessionReconnect } from '../../types/remote'
import { formatDuration } from '../../utils/format'

/**
 * The end-of-session screen (§72).
 *
 * Closes the loop: what happened, how long it took, and — for a support
 * session — whether it actually helped. The feedback question is optional and
 * asked once; nobody is held hostage by a survey.
 *
 * A guest sees the summary and nothing else: no history link, no dashboard, no
 * way further into AICOUNTLY (§23).
 *
 * It also says how the session ended (`outcome`), and what failed when that
 * was a fault. For the person who had connected to a computer, "Connect again"
 * goes back through the ordinary connect screen for the same computer and the
 * same mode: the request is sent again and the computer is asked again, exactly
 * as for a first connection. Nothing here reconnects on its own authority.
 */

/** Where "Connect again" goes: the connect screen that asks, already filled in and sent (`go=1`). */
export function reconnectPath(reconnect: SessionReconnect): string {
  if (reconnect.kind === 'OWN_COMPUTER') return `/connect/${reconnect.deviceUuid}`

  const params = new URLSearchParams({
    remoteId: reconnect.remoteId.replace(/\D/g, ''),
    mode: reconnect.mode,
    go: '1',
  })

  return `/connect?${params.toString()}`
}

interface Props {
  session: SessionDetail
  isGuest: boolean
}

export default function SessionEnded({ session, isGuest }: Props) {
  const navigate = useNavigate()
  const [answered, setAnswered] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const participants = session.participants.filter((participant) => participant.status !== 'DENIED').length
  const isSupport = session.sessionType === 'SUPPORT'
  const outcome = session.outcome
  const fault = outcome?.fault === true
  const reconnect = !isGuest ? (session.reconnect ?? null) : null

  async function answer(resolution: 'YES' | 'PARTIALLY' | 'NO') {
    setSubmitting(true)

    try {
      await submitFeedback(session.uuid, resolution)
      setAnswered(true)
    } catch {
      // Feedback is a courtesy; failing to record it must not become the last
      // thing the user sees about their session.
      setAnswered(true)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="room room--message">
      <div className="room__message-card">
        <div className="ended">
          <div className={fault ? 'ended__icon ended__icon--fault' : 'ended__icon'} aria-hidden="true">
            {fault ? <AlertTriangle size={26} /> : <CheckCircle2 size={26} />}
          </div>

          <h1 className="ended__title">Remote session ended</h1>
          <p className="ended__subtitle mono">{session.displayId}</p>

          <dl className="ended__facts">
            <div>
              <dt>Duration</dt>
              <dd>{formatDuration(session.durationSeconds)}</dd>
            </div>
            <div>
              <dt>Participants</dt>
              <dd>{participants}</dd>
            </div>
            <div>
              <dt>Screen sharing</dt>
              <dd>Stopped</dd>
            </div>
            {outcome && outcome.code !== 'IN_PROGRESS' ? (
              <div>
                <dt>How it ended</dt>
                <dd>{outcome.label}</dd>
              </div>
            ) : null}
          </dl>

          {fault ? (
            <p className="ended__fault" role="status">
              {outcome?.detail ?? 'No further detail was recorded.'}
            </p>
          ) : null}

          {isSupport && !isGuest ? (
            answered ? (
              <p className="ended__thanks">Thank you — that helps AICOUNTLY Support improve.</p>
            ) : (
              <div className="ended__feedback">
                <p className="ended__feedback-question">Was your issue resolved?</p>
                <div className="row row--wrap">
                  {(['YES', 'PARTIALLY', 'NO'] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      className="btn btn--secondary"
                      onClick={() => void answer(option)}
                      disabled={submitting}
                    >
                      {option === 'YES' ? 'Yes' : option === 'PARTIALLY' ? 'Partially' : 'No'}
                    </button>
                  ))}
                </div>
              </div>
            )
          ) : null}

          {isGuest ? (
            <p className="ended__guest-note">
              You can close this tab. This invitation cannot be used again.
            </p>
          ) : (
            <>
              <div className="row row--wrap ended__actions">
                {reconnect ? (
                  <button type="button" className="btn btn--primary" onClick={() => navigate(reconnectPath(reconnect))}>
                    <MonitorUp size={16} aria-hidden="true" />
                    Connect again
                  </button>
                ) : null}
                <Link to={`/sessions/${session.uuid}`} className="btn btn--secondary">
                  View session details
                </Link>
                <Link to="/start" className={reconnect ? 'btn btn--secondary' : 'btn btn--primary'}>
                  Start another session
                </Link>
              </div>
              {reconnect ? (
                <p className="ended__reconnect-note">
                  {reconnect.kind === 'REMOTE_ID'
                    ? `Asks ${reconnect.computerName} (${reconnect.remoteId}) again. The person there is asked to accept, as before.`
                    : `Connects to ${reconnect.computerName} again, with the same checks as before.`}
                </p>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
