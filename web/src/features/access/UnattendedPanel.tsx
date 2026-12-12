import { useState } from 'react'

import { formatDate, formatRelative } from '../../utils/format'
import type { UnattendedStanding } from './useUnattendedAccess'

/** From this many days before the end, renewing is offered. */
const RENEW_WITHIN_DAYS = 14

/**
 * How this person stands with one computer when nobody is at it: nothing yet,
 * asked and waiting, allowed until a date, or over. Each says what to do next.
 *
 * Connecting itself is the page's button; this only offers it where asked to
 * (`onConnect`), so the form and the choice step show the same thing.
 */
export default function UnattendedPanel({
  standing,
  loading,
  failed,
  busy,
  onAsk,
  onGiveUp,
  onRetry,
  onConnect,
  primary = false,
}: {
  standing: UnattendedStanding
  loading: boolean
  failed: boolean
  busy: boolean
  onAsk: () => void
  onGiveUp: () => void
  onRetry: () => void
  onConnect?: () => void
  /** Whether this is the way in the page expects to be used. */
  primary?: boolean
}) {
  const [ending, setEnding] = useState(false)
  const { access, elsewhere } = standing

  if (loading) {
    return failed ? (
      <p className="row row--wrap">
        <span className="muted">Your unattended access could not be checked.</span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={onRetry}>
          Try again
        </button>
      </p>
    ) : (
      <p className="muted">Checking…</p>
    )
  }

  const askButton = (label: string) => (
    <button
      type="button"
      className={primary ? 'btn btn--primary btn--block' : 'btn btn--secondary btn--block'}
      disabled={busy}
      onClick={onAsk}
    >
      {label}
    </button>
  )

  if (access?.state === 'ACTIVE') {
    const daysLeft = access.expiresAt ? (Date.parse(access.expiresAt) - Date.now()) / 86_400_000 : 0

    return (
      <div className="stack stack--sm">
        <p role="status">
          You can connect to this computer from here until <strong>{formatDate(access.expiresAt)}</strong>, without anybody
          accepting.
        </p>
        {onConnect ? (
          <button
            type="button"
            className={primary ? 'btn btn--primary btn--block' : 'btn btn--secondary btn--block'}
            disabled={busy}
            onClick={onConnect}
          >
            Connect unattended
          </button>
        ) : null}
        {access.waiting ? (
          <p className="tiny muted">You asked to renew it. The owner has not answered yet.</p>
        ) : daysLeft <= RENEW_WITHIN_DAYS ? (
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={onAsk}>
            Ask to renew for 90 more days
          </button>
        ) : null}
        {ending ? (
          <p className="row row--wrap">
            <span>Give up this access? You would have to ask again.</span>
            <button type="button" className="btn btn--danger btn--sm" disabled={busy} onClick={onGiveUp}>
              Give it up
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setEnding(false)}>
              Keep it
            </button>
          </p>
        ) : (
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => setEnding(true)}>
            Give up this access
          </button>
        )}
      </div>
    )
  }

  if (access?.state === 'WAITING') {
    return (
      <div className="stack stack--sm">
        <p role="status">
          <strong>Waiting for the owner to accept.</strong> You asked {formatRelative(access.requestedAt)}. This page shows
          their answer by itself.
        </p>
        <p className="muted">
          Tell them to open AICountly Remote and look under Unattended access, or Computers on the web.
        </p>
        <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={onGiveUp}>
          Take back the request
        </button>
      </div>
    )
  }

  const renewing = access?.state === 'EXPIRED' && access.everAccepted

  return (
    <div className="stack stack--sm">
      <p className="muted" role={access ? 'status' : undefined}>
        {renewing
          ? 'Your 90 days are over. Ask the owner to renew them.'
          : access?.state === 'EXPIRED'
            ? 'Nobody answered your request within a week. You can ask again.'
            : access?.state === 'DECLINED'
              ? 'The owner said no to your request.'
              : access?.state === 'ENDED'
                ? 'Your unattended access to this computer was ended. Ask the owner if you still need it.'
                : elsewhere
                  ? 'You have unattended access to this computer from another computer or browser of yours. Ask again to use it from here.'
                  : 'Ask the owner once. When they accept, you can connect from here for 90 days without anybody accepting. There is no password, and you or the owner can end it at any time.'}
      </p>
      {askButton(renewing ? 'Ask to renew for 90 days' : 'Ask for unattended access')}
    </div>
  )
}
