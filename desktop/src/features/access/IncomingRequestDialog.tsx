/**
 * Remote 2.0 — the host's answer to a request made by this computer's Remote ID
 * (handoff CLAUDE-PROMPT.md §3.4, Mode A and Mode B).
 *
 * Accepting is the whole authorisation: the session is hosted natively by this
 * app, so the screen is captured as soon as the viewer's connection is up —
 * there is no second "Share screen" step. Because of that the dialog is
 * deliberately hard to accept by accident: nothing is focused on open, Escape
 * declines, control is off unless the requester asked for it and the person
 * ticks it, and the request expires on the server whatever this window does.
 */
import { useEffect, useRef, useState } from 'react'
import { BadgeCheck, ShieldAlert } from 'lucide-react'

import * as bridge from '../../services/tauri'
import type { IncomingRequest } from '../../types/agent'
import './access.css'

export interface IncomingRequestDialogProps {
  request: IncomingRequest
  /** The emergency shortcut that takes control back, when this build has one. */
  stopShortcut: string | null
  /** Called once the answer was sent, or the request lapsed. */
  onDone: () => void
}

function secondsLeft(expiresAt: string | null): number | null {
  if (!expiresAt) return null
  const at = new Date(expiresAt).getTime()
  if (Number.isNaN(at)) return null
  return Math.max(0, Math.round((at - Date.now()) / 1000))
}

export function IncomingRequestDialog({ request, stopShortcut, onDone }: IncomingRequestDialogProps) {
  const [allowControl, setAllowControl] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [left, setLeft] = useState<number | null>(() => secondsLeft(request.expiresAt))
  const panel = useRef<HTMLDivElement>(null)

  // A new request starts unticked, whatever was ticked for the previous one.
  useEffect(() => {
    setAllowControl(false)
    setError(null)
    setLeft(secondsLeft(request.expiresAt))
  }, [request.sessionUuid, request.expiresAt])

  useEffect(() => {
    const timer = window.setInterval(() => setLeft(secondsLeft(request.expiresAt)), 1000)
    return () => window.clearInterval(timer)
  }, [request.expiresAt])

  // Focus the panel itself (not a button) so screen readers announce it and
  // Enter cannot accept by reflex.
  useEffect(() => {
    panel.current?.focus()
  }, [request.sessionUuid])

  const expired = left !== null && left <= 0

  async function answer(accept: boolean) {
    if (busy) return
    // The server already let it lapse; there is nothing left to decline.
    if (!accept && expired) {
      onDone()
      return
    }
    setBusy(true)
    setError(null)
    try {
      await bridge.answerRequest(request.sessionUuid, accept, accept && request.requestedControl && allowControl)
      onDone()
    } catch (caught) {
      setError(bridge.describeError(caught, 'The answer did not reach AICountly. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        void answer(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.sessionUuid, busy])

  const byPassword = request.method === 'TEMPORARY_PASSWORD'

  return (
    <div className="r2 r2-backdrop">
      <div
        ref={panel}
        className="r2-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="r2-request-title"
        aria-describedby="r2-request-sub"
        tabIndex={-1}
      >
        <h2 id="r2-request-title">{request.requesterName} wants to connect</h2>
        <p className="r2-modal__sub" id="r2-request-sub">
          {byPassword
            ? 'They entered this computer’s Remote ID and its temporary password.'
            : 'They entered this computer’s Remote ID.'}{' '}
          If you accept, they will see your screen straight away.
        </p>

        <dl className="r2-facts">
          <div>
            <dt>Account</dt>
            <dd>
              {request.requesterName}
              {request.requesterVerified ? (
                <span className="r2-verified">
                  <BadgeCheck size={14} aria-hidden="true" /> Signed in to AICountly
                </span>
              ) : null}
            </dd>
          </div>
          {request.companyName ? (
            <div>
              <dt>Company</dt>
              <dd>{request.companyName}</dd>
            </div>
          ) : null}
          <div>
            <dt>Asks for</dt>
            <dd>{request.requestedControl ? 'View and control' : 'View only'}</dd>
          </div>
          <div>
            <dt>Method</dt>
            <dd>{byPassword ? 'Remote ID and temporary password' : 'Remote ID, your approval'}</dd>
          </div>
        </dl>

        {request.requestedControl ? (
          <label className="r2-check">
            <input
              type="checkbox"
              checked={allowControl}
              disabled={busy || expired}
              onChange={(event) => setAllowControl(event.target.checked)}
            />
            <span>
              Also let them use my mouse and keyboard
              <small>
                You can take control back at any time
                {stopShortcut ? <> with <kbd>{stopShortcut}</kbd></> : null} or by ending the session.
              </small>
            </span>
          </label>
        ) : null}

        <p className="r2-modal__note">
          <ShieldAlert size={14} aria-hidden="true" /> Accept only if you know this person and expected them. AICountly
          staff never ask you for a password.
        </p>

        {error ? (
          <p className="r2-toast" role="alert">
            {error}
          </p>
        ) : null}

        <div className="r2-modal__actions">
          <span className="r2-countdown" aria-live="off">
            {expired ? 'This request has expired.' : left !== null ? `Expires in ${left}s` : null}
          </span>
          <button type="button" className="r2-btn r2-btn--secondary" disabled={busy} onClick={() => void answer(false)}>
            {expired ? 'Close' : 'Decline'}
          </button>
          <button type="button" className="r2-btn" disabled={busy || expired} onClick={() => void answer(true)}>
            Accept &amp; connect
          </button>
        </div>
      </div>
    </div>
  )
}
