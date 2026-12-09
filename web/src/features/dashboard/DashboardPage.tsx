import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowDownLeft, ArrowRight, ArrowUpRight, ShieldOff, Star } from 'lucide-react'

import { useRemote } from '../../app/RemoteProvider'
import type { RemoteSession } from '../../types/remote'
import StatusBadge from '../../components/ui/StatusBadge'
import EmptyState from '../../components/ui/EmptyState'
import RestrictionNotice from '../../components/ui/RestrictionNotice'
import { RemoteApiError } from '../../services/api/client'
import { describeScope, formatDuration, formatRelative } from '../../utils/format'
import { describeCaptureLimitation } from '../../services/browser/capabilities'
import { DESKTOP_APP_DOWNLOAD_URL } from '../desktop/DesktopAppDownload'
import { ConnectCard, FavouriteCard, PageHead, connectNowPath, useFavourites } from '../workspace/Workspace'

/**
 * Home, laid out as the desktop app's (desktop/src/app/pages.tsx `HomePage`): getting a computer
 * ready to be reached and connecting to one side by side, the saved computers, then recent sessions
 * and the account at a glance. The one-off session codes ("Share my screen", "Join with a code")
 * are under Support, so Home shows one way to connect, not two.
 */
export default function DashboardPage() {
  const { bootstrap, policy, capabilities, status, error, refresh } = useRemote()
  const navigate = useNavigate()
  const { favourites, failed: favouritesFailed } = useFavourites()
  const [greeting, setGreeting] = useState('Hello')

  useEffect(() => {
    const hour = new Date().getHours()
    setGreeting(hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening')
  }, [])

  if (status === 'loading') {
    return (
      <div className="ws-page" aria-busy="true">
        <span className="sr-only">Loading your workspace…</span>
        <div className="skeleton" style={{ height: 72 }} />
        <div className="skeleton" style={{ height: 220 }} />
        <div className="skeleton" style={{ height: 180 }} />
      </div>
    )
  }

  if (status === 'error') {
    return (
      <div className="ws-page">
        <RestrictionNotice
          error={error ?? new RemoteApiError('UNKNOWN', 'AICOUNTLY Remote could not be loaded.', 0)}
          action={
            <button type="button" className="btn btn--secondary" onClick={() => void refresh()}>
              Try again
            </button>
          }
        />
      </div>
    )
  }

  // §39 — when the organisation has switched Remote off, say so properly rather
  // than showing buttons that will refuse.
  if (policy && !policy.remoteEnabled) {
    return (
      <div className="ws-page">
        <div className="card">
          <div className="card__body">
            <EmptyState
              icon={<ShieldOff size={26} />}
              title="Remote assistance is restricted"
              description={`${policy.companyName ?? 'This organisation'} has turned off AICOUNTLY Remote for your account. You can still contact your administrator or raise a support request through your AICOUNTLY product.`}
            />
          </div>
        </div>
      </div>
    )
  }

  const metrics = bootstrap?.metrics
  const recent = (bootstrap?.recentSessions ?? []).slice(0, 4)
  const firstName = (bootstrap?.user.displayName ?? '').split(' ')[0] || 'there'
  const captureLimitation = describeCaptureLimitation(capabilities)
  const shown = (favourites ?? []).slice(0, 3)
  const connect = (remoteId: string, mode: 'CONTROL' | 'VIEW' = 'CONTROL') => navigate(connectNowPath(remoteId, mode))

  return (
    <div className="ws-page">
      <PageHead
        eyebrow={`${greeting}, ${firstName}`}
        title="Ready to connect?"
        lead="Reach your computers, or someone you are helping, with a Remote ID."
      />

      {captureLimitation ? (
        <div className="notice notice--info" role="status">
          <p className="notice__title">Screen sharing isn’t available in this browser</p>
          <p className="notice__body">{captureLimitation}</p>
        </div>
      ) : null}

      <div className="ws-grid ws-grid--two">
        <section className="card ws-card ws-get ws-get--dark" aria-labelledby="ws-receive-title">
          <h2 className="ws-card-title" id="ws-receive-title">
            <span className="ws-card-icon" aria-hidden="true">
              <ArrowDownLeft size={16} />
            </span>
            Allow remote access
          </h2>
          <p className="card__subtitle">
            A computer gets its own permanent <strong>Remote ID</strong> and a temporary password from the AICOUNTLY
            Remote app. Install it on any computer you, or somebody helping you, should be able to reach.
          </p>
          <a
            className="btn btn--secondary ws-get__btn"
            href={DESKTOP_APP_DOWNLOAD_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            Get the desktop app <ArrowUpRight size={15} aria-hidden="true" />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
          <p className="field__hint">Nothing is shared until the person at that computer accepts on its screen.</p>
        </section>

        <ConnectCard onConnect={connect} />
      </div>

      <section className="ws-section" aria-labelledby="ws-favourites-title">
        <div className="ws-section__head">
          <h2 id="ws-favourites-title">Favourite computers</h2>
          <Link to="/favourites" className="ws-link">
            View favourites <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
        {favourites === null ? (
          <p className="empty">
            {favouritesFailed ? 'Your saved computers could not be loaded.' : 'Loading your saved computers…'}
          </p>
        ) : shown.length === 0 ? (
          <div className="ws-emptycard">
            <Star size={18} aria-hidden="true" />
            <p>
              No saved computers yet. Connect to one and tick <strong>Save to favourites</strong>, or{' '}
              <Link to="/connect" className="ws-link">
                add one by its Remote ID
              </Link>
              .
            </p>
          </div>
        ) : (
          <div className="ws-grid ws-grid--three">
            {shown.map((favourite) => (
              <FavouriteCard key={favourite.uuid} favourite={favourite} onConnect={(id) => connect(id)} />
            ))}
          </div>
        )}
      </section>

      <div className="ws-grid ws-grid--wide">
        <section className="card ws-card" aria-labelledby="ws-recent-title">
          <div className="ws-section__head">
            <h2 className="card__title" id="ws-recent-title">
              Recent sessions
            </h2>
            <Link to="/sessions" className="ws-link">
              View all <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {recent.length === 0 ? (
            <p className="empty">No sessions yet. Your Remote sessions will appear here.</p>
          ) : (
            <ul className="ws-recent">
              {recent.map((session) => (
                <RecentRow key={session.uuid} session={session} />
              ))}
            </ul>
          )}
        </section>

        <section className="card ws-card ws-this" aria-labelledby="ws-glance-title">
          <div className="ws-section__head">
            <h2 className="card__title" id="ws-glance-title">
              At a glance
            </h2>
            <Link to="/settings" className="ws-link">
              Settings <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>
          <dl className="ws-facts">
            <div>
              <dt>Active sessions</dt>
              <dd>{metrics?.activeSessions ?? 0}</dd>
            </div>
            <div>
              <dt>Support requests waiting</dt>
              <dd>{metrics?.pendingSupportRequests ?? 0}</dd>
            </div>
            <div>
              <dt>Sessions this month</dt>
              <dd>{metrics?.sessionsThisMonth ?? 0}</dd>
            </div>
            <div>
              <dt>Average duration</dt>
              <dd>{metrics?.averageDurationSeconds ? formatDuration(metrics.averageDurationSeconds) : '—'}</dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
  )
}

const LIVE_STATUSES = ['WAITING', 'JOIN_REQUESTED', 'CONNECTING', 'ACTIVE', 'PAUSED', 'RECONNECTING']

function RecentRow({ session }: { session: RemoteSession }) {
  const isLive = LIVE_STATUSES.includes(session.status)

  return (
    <li>
      <Link to={isLive ? `/room/${session.uuid}` : `/sessions/${session.uuid}`}>
        <span>
          <strong className="mono">{session.displayId}</strong>
          <small>
            {session.sourceProductLabel ? `${session.sourceProductLabel} · ` : ''}
            {describeScope(session.scopeType, session.companyName)}
          </small>
        </span>
      </Link>
      <span className="ws-recent__when">
        <StatusBadge status={session.status} />{' '}
        {session.durationSeconds !== null ? formatDuration(session.durationSeconds) : formatRelative(session.createdAt)}
      </span>
    </li>
  )
}
