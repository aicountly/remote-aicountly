/**
 * Remote 2.0 Support, laid out as in the desktop app: getting help with a one-off session code
 * (share this browser's screen) and helping somebody who reads one out, for when there is no Remote
 * ID to hand, plus AICOUNTLY Support requests. Connecting by Remote ID is Home's job; these stay at
 * /start and /join.
 */
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowUpRight, MonitorUp, Users } from 'lucide-react'

import { useRemote } from '../../app/RemoteProvider'
import { PERMISSIONS } from '../../types/remote'
import { describeCaptureLimitation } from '../../services/browser/capabilities'
import { PageHead, groupedRemoteId, remoteIdDigits } from '../workspace/Workspace'

export default function SupportHubPage() {
  const { policy, capabilities, can, bootstrap } = useRemote()
  const navigate = useNavigate()
  const [code, setCode] = useState('')

  const captureLimitation = describeCaptureLimitation(capabilities)
  const mayShare = can(PERMISSIONS.SCREEN_SHARE) && (policy?.allowedShareModes.length ?? 0) > 0
  const canShare = mayShare && !captureLimitation
  const mayRequest = can(PERMISSIONS.SUPPORT_REQUEST) || (bootstrap?.user.isSupportAgent ?? false)
  const ready = code.length === 9

  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Workspace"
        title="Support"
        lead="One-off help with a session code, for somebody who does not have a Remote ID to hand, and your AICOUNTLY Support requests."
        aside={
          mayRequest ? (
            <Link to="/support" className="btn btn--secondary">
              Support requests
            </Link>
          ) : null
        }
      />

      <div className="ws-grid ws-grid--two ws-grid--top">
        <section className="card ws-card ws-get" aria-labelledby="ws-get-help-title">
          <h2 className="ws-card-title" id="ws-get-help-title">
            <span className="ws-card-icon" aria-hidden="true">
              <MonitorUp size={16} />
            </span>
            Get help
          </h2>
          <p className="card__subtitle">
            Share this browser’s screen with a one-off code. Read the code to the person helping you; they join and
            see what you choose to share.
          </p>
          <button
            type="button"
            className="btn btn--primary ws-get__btn"
            onClick={() => navigate('/start')}
            disabled={!canShare}
          >
            Get a code <ArrowUpRight size={15} aria-hidden="true" />
          </button>
          <p className="field__hint">
            {canShare
              ? 'Nothing is shared until you choose a screen or window.'
              : mayShare
                ? (captureLimitation ?? 'Not available in this browser.')
                : 'Not permitted for your account.'}
          </p>
        </section>

        <section className="card ws-card ws-get" aria-labelledby="ws-help-someone-title">
          <h2 className="ws-card-title" id="ws-help-someone-title">
            <span className="ws-card-icon" aria-hidden="true">
              <Users size={16} />
            </span>
            Help someone
          </h2>
          <p className="card__subtitle">
            Ask them to open AICOUNTLY Remote, go to <strong>Support</strong> and choose <strong>Get a code</strong>,
            then type the code they read out.
          </p>
          <form
            className="ws-connect__form"
            onSubmit={(event) => {
              event.preventDefault()
              if (ready) navigate(`/join?code=${code}`)
            }}
          >
            <label className="field ws-connect__field">
              <span className="field__label">Session code</span>
              <input
                className="ws-input"
                inputMode="numeric"
                autoComplete="off"
                placeholder="123 456 789"
                value={groupedRemoteId(code)}
                onChange={(event) => setCode(remoteIdDigits(event.target.value))}
              />
            </label>
            <button type="submit" className="btn btn--primary ws-connect__go" disabled={!ready}>
              Join <ArrowUpRight size={15} aria-hidden="true" />
            </button>
          </form>
          <p className="field__hint">They are asked to let you in before you see anything.</p>
        </section>
      </div>
    </div>
  )
}
