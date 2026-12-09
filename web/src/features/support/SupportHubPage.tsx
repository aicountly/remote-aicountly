/**
 * Remote 2.0 Support: the one-off ways to get or give help with a session code, for somebody who
 * has no Remote ID to hand, and AICOUNTLY Support requests. These were Home's first buttons
 * before 2.0; connecting by Remote ID is Home's job now, so they live here, still at /start and
 * /join.
 */
import { useNavigate } from 'react-router-dom'
import { LifeBuoy, Link2, MonitorUp } from 'lucide-react'

import { useRemote } from '../../app/RemoteProvider'
import { PERMISSIONS } from '../../types/remote'
import { describeCaptureLimitation } from '../../services/browser/capabilities'

export default function SupportHubPage() {
  const { policy, scopeType, capabilities, can, bootstrap } = useRemote()
  const navigate = useNavigate()

  const captureLimitation = describeCaptureLimitation(capabilities)
  const mayShare = can(PERMISSIONS.SCREEN_SHARE) && (policy?.allowedShareModes.length ?? 0) > 0
  const canShare = mayShare && !captureLimitation
  const mayRequest = can(PERMISSIONS.SUPPORT_REQUEST) || (bootstrap?.user.isSupportAgent ?? false)

  return (
    <div className="page">
      <div className="stack stack--lg">
        <header className="stack stack--sm">
          <p className="r2home__eyebrow">Workspace</p>
          <h1>Support</h1>
          <p className="muted">
            One-off help with a session code, for somebody who does not have a Remote ID to hand, and your AICOUNTLY
            Support requests.
          </p>
        </header>

        <div className="dashboard__actions">
          <button
            type="button"
            className="action-card"
            onClick={() => navigate('/start')}
            disabled={!canShare}
          >
            <MonitorUp size={20} aria-hidden="true" />
            <span className="action-card__label">Share my screen with a code</span>
            <span className="action-card__hint">
              {canShare
                ? 'Start a session in this browser and read the code to the person helping you'
                : mayShare
                  ? 'Not available in this browser'
                  : 'Not permitted for your account'}
            </span>
          </button>

          <button type="button" className="action-card" onClick={() => navigate('/join')}>
            <Link2 size={20} aria-hidden="true" />
            <span className="action-card__label">Join with a code</span>
            <span className="action-card__hint">Enter the session code somebody read out, or open an invitation</span>
          </button>

          {mayRequest ? (
            <button type="button" className="action-card" onClick={() => navigate('/support')}>
              <LifeBuoy size={20} aria-hidden="true" />
              <span className="action-card__label">AICOUNTLY Support requests</span>
              <span className="action-card__hint">
                {scopeType === 'PERSONAL' ? 'Raise or follow a request for your workspace' : `For ${policy?.companyName ?? 'your organisation'}`}
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
