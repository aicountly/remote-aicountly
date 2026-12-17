import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Laptop, ShieldAlert } from 'lucide-react'

import {
  connectToDevice,
  disableUnattendedAccess,
  enableUnattendedAccess,
  fetchDevices,
  fetchTwoStepStatus,
  renameDevice,
  revokeDevice,
} from '../../services/api/remote'
import { RemoteApiError } from '../../services/api/client'
import { useDesktopAgentEnabled, useRemote } from '../../app/RemoteProvider'
import { DesktopAppDownloadLink } from '../desktop/DesktopAppDownload'
import { isDesktopApp } from '../desktop/embedding'
import EmptyState from '../../components/ui/EmptyState'
import Modal from '../../components/ui/Modal'
import RestrictionNotice from '../../components/ui/RestrictionNotice'
import DeviceRow from './DeviceRow'
import UnattendedPeopleDialog from './UnattendedPeopleDialog'
import DeviceHistory from './DeviceHistory'
import TwoStepSetupLink from '../twoStep/TwoStepSetupLink'
import type { DeviceListing, RemoteDevice, TwoStepStatus } from '../../types/remote'
import { PERMISSIONS } from '../../types/remote'
import { useLiveTick } from '../../app/useLiveTick'

/**
 * Registered computers (§52).
 *
 * The page an administrator uses to see which machines can be reached, which
 * of them will answer with nobody sitting at them, and to stop either — from
 * here, immediately, without needing the machine to cooperate.
 *
 * Three properties the screen has to hold on to:
 *
 *   * **unattended access is never implied.** It is a switch of its own, off
 *     until somebody deliberately turns it on, shown with what it costs, and
 *     revocable from this page and from the machine itself (§54);
 *   * **revocation is the server's**, so a revoked device stays revoked
 *     however many times it is reinstalled;
 *   * **what is offered comes from the policy the server returned**, not from
 *     what this browser hopes. The listing carries `canManage`,
 *     `canConnectUnattended` and the organisation's switches, and the buttons
 *     follow them.
 *
 * In a personal scope this lists the person's own computers — the ones
 * registered with no organisation, which is the ordinary case. In a company
 * scope it lists that organisation's. Neither needs an organisation chosen.
 */

/**
 * With the desktop agent switched off (`remote.allowDesktopAgent = false`)
 * nothing here may read as an instruction to install the desktop app. Said
 * wherever this page would otherwise send somebody looking for a download, with
 * what works today.
 */
export function DesktopAppComingSoon() {
  return (
    <div className="notice notice--info" role="status">
      <p className="notice__title">The AICOUNTLY Remote app is coming soon</p>
      <p className="notice__body">
        Registering a computer, controlling one with permission and unattended access need the AICOUNTLY Remote
        app for Windows or Mac, which is not available to download yet. Until then Remote works in your browser:
        share your screen, view someone else’s, chat, point, draw and send files.
      </p>
    </div>
  )
}

/** The same place with the desktop agent on: what needs the desktop app, and where to get it. */
export function DesktopAppDownloadNotice() {
  return (
    <div className="notice notice--info">
      <p className="notice__title">Get the AICOUNTLY Remote app</p>
      <p className="notice__body">
        Registering a computer, controlling one with permission and unattended access need the AICOUNTLY Remote
        app, for Windows or Mac. Install it on the computer and sign in with your AICOUNTLY account.
      </p>
      <p className="notice__body">
        <DesktopAppDownloadLink />
      </p>
    </div>
  )
}

function DesktopAppNotice() {
  const enabled = useDesktopAgentEnabled()

  // Inside the desktop application, the app is already here.
  if (isDesktopApp()) return null

  return enabled ? <DesktopAppDownloadNotice /> : <DesktopAppComingSoon />
}

/**
 * Said to somebody with unattended access available and two-step verification
 * off. Since 2.3.0 it is optional: recommended here, with the link, never
 * forced. Only a deployment that still insists on it
 * (`remote.twoStepRequiredForUnattended`) says it is needed.
 */
export function UnattendedNeedsTwoStep({ required = false }: { required?: boolean }) {
  if (required) {
    return (
      <div className="notice notice--info" role="note">
        <p className="notice__title">Unattended access needs two-step verification</p>
        <p className="notice__body">
          To connect to a computer with nobody at it, Remote asks for a code from an authenticator app on your phone as
          well as your AICOUNTLY sign-in — so somebody who has your password still cannot reach your computers. Turn it
          on first, then come back here.
        </p>
        <p className="notice__body">
          <TwoStepSetupLink />
        </p>
      </div>
    )
  }

  return (
    <div className="notice notice--info" role="note">
      <p className="notice__title">Recommended: turn on two-step verification</p>
      <p className="notice__body">
        Unattended access works without it. With it on, connecting to a computer with nobody at it also needs a code
        from an authenticator app on your phone, so somebody who learns your AICOUNTLY password still cannot reach your
        computers.
      </p>
      <p className="notice__body">
        <TwoStepSetupLink />
      </p>
    </div>
  )
}

/**
 * "3 computers registered · 2 online", counting the ones still registered —
 * a removed computer is listed, but it is no longer one of yours.
 */
export function describeCount(devices: RemoteDevice[]): string {
  const registered = devices.filter((device) => device.status !== 'REVOKED')
  if (registered.length === 0) return 'None registered yet.'

  const online = registered.filter((device) => device.online).length

  return `${registered.length} computer${registered.length === 1 ? '' : 's'} registered · ${online} online`
}

export default function DevicesPage() {
  const navigate = useNavigate()
  const { scopeType, companyId, can } = useRemote()

  const [listing, setListing] = useState<DeviceListing | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<RemoteApiError | null>(null)
  const [busyUuid, setBusyUuid] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<{ device: RemoteDevice; action: 'unattended' | 'revoke' } | null>(
    null,
  )
  const [historyOf, setHistoryOf] = useState<RemoteDevice | null>(null)
  const [peopleOf, setPeopleOf] = useState<RemoteDevice | null>(null)
  const [renaming, setRenaming] = useState<{ device: RemoteDevice; name: string } | null>(null)
  // A name, or the first digits of a Remote ID; sent once typing settles.
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [twoStep, setTwoStep] = useState<TwoStepStatus | null>(null)

  // The desktop app's Unattended access page opens this one at the people of the computer it runs on.
  const [params, setParams] = useSearchParams()
  const askedFor = params.get('unattended')

  const personal = scopeType !== 'COMPANY' || companyId === null

  // Whether to recommend two-step verification up front (or, on a server that
  // insists on it, say unattended access needs it). Read fresh rather than from bootstrap, which predates a
  // person who has just turned it on in Settings. A failure only means the
  // notice is not shown: the server still refuses, and says why.
  useEffect(() => {
    let cancelled = false
    fetchTwoStepStatus().then(
      (status) => {
        if (!cancelled) setTwoStep(status)
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)

    try {
      const scope = personal ? null : companyId
      setListing(await (appliedSearch === '' ? fetchDevices(scope) : fetchDevices(scope, appliedSearch)))
    } catch (err) {
      setError(
        err instanceof RemoteApiError
          ? err
          : new RemoteApiError('UNKNOWN', 'Registered computers could not be loaded.', 0),
      )
    } finally {
      setLoading(false)
    }
  }, [personal, companyId, appliedSearch])

  useEffect(() => {
    void load()
  }, [load])

  // Online and offline change while the page is open. Read again quietly — no spinner, and a
  // failure keeps what is shown — on a look and every half minute.
  const tick = useLiveTick()
  useEffect(() => {
    if (tick === 0) return
    let live = true
    const scope = personal ? null : companyId
    const quiet = appliedSearch === '' ? fetchDevices(scope) : fetchDevices(scope, appliedSearch)
    quiet.then(
      (next) => live && setListing(next),
      () => undefined,
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the tick alone triggers it
  }, [tick])

  useEffect(() => {
    if (askedFor === null || listing === null) return

    const device = listing.devices.find((candidate) => candidate.uuid === askedFor)
    if (device && listing.canManage && device.status === 'ACTIVE' && device.unattendedAccessEnabled) setPeopleOf(device)
    // Once only: closing the box, or reloading the page, must not open it again.
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        next.delete('unattended')
        return next
      },
      { replace: true },
    )
  }, [askedFor, listing, setParams])

  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedSearch(search.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [search])

  /** Run one device action, then re-read the list so the row tells the truth. */
  const run = useCallback(
    async (uuid: string, action: () => Promise<unknown>) => {
      setBusyUuid(uuid)
      setError(null)

      try {
        await action()
        await load()
      } catch (err) {
        setError(
          err instanceof RemoteApiError
            ? err
            : new RemoteApiError('UNKNOWN', 'That could not be done.', 0),
        )
      } finally {
        setBusyUuid(null)
      }
    },
    [load],
  )

  /**
   * Start a session with nobody at the machine.
   *
   * The session that comes back is an ordinary Remote session, so the room is
   * the ordinary room. Nothing about it is hidden from the person whose
   * computer it is: the agent shows a session is running, and it is in their
   * history afterwards.
   */
  async function connect(device: RemoteDevice) {
    setBusyUuid(device.uuid)
    setError(null)

    try {
      const { session } = await connectToDevice(device.uuid)
      navigate(`/room/${session.uuid}`)
    } catch (err) {
      setError(
        err instanceof RemoteApiError
          ? err
          : new RemoteApiError('UNKNOWN', 'That computer could not be reached.', 0),
      )
      setBusyUuid(null)
    }
  }

  const devices = listing?.devices ?? []
  const policy = listing?.policy
  // Asked for and not answered: an error, which is not the same thing as an empty list.
  const notLoaded = listing === null && !loading
  const canManage = listing?.canManage ?? false
  const asking = canManage ? devices.filter((device) => device.unattendedAccessEnabled && device.unattendedWaiting) : []
  const canConnect = (listing?.canConnectUnattended ?? false) && can(PERMISSIONS.UNATTENDED_ACCESS)

  return (
    <div className="page">
      <div className="stack stack--lg">
        <header className="stack stack--sm">
          <h1>Computers</h1>
          <p className="muted">
            {personal
              ? 'Your computers running the AICOUNTLY Remote app, for Windows or Mac. Connect to one with nobody at it, see who has been on it, or remove it.'
              : 'Computers running the AICOUNTLY Remote app, for Windows or Mac, that are registered to this organisation.'}
          </p>
        </header>

        {error ? (
          <RestrictionNotice
            error={error}
            action={
              error.code === 'TWO_STEP_SETUP_REQUIRED' ? (
                <TwoStepSetupLink />
              ) : notLoaded ? (
                <button type="button" className="btn btn--secondary" onClick={() => void load()}>
                  Try again
                </button>
              ) : undefined
            }
          />
        ) : null}

        {policy?.allowUnattendedAccess &&
        devices.length > 0 &&
        twoStep &&
        !twoStep.enabled &&
        error?.code !== 'TWO_STEP_SETUP_REQUIRED' ? (
          <UnattendedNeedsTwoStep required={twoStep.requiredForUnattended === true} />
        ) : null}

        {asking.map((device) => (
          <div key={device.uuid} className="notice notice--warning" role="status">
            <p className="notice__title">
              {device.unattendedWaiting === 1 ? 'Somebody asks' : `${device.unattendedWaiting} people ask`} for unattended access to{' '}
              {device.deviceName}
            </p>
            <p className="notice__body">
              <button type="button" className="btn btn--primary btn--sm" onClick={() => setPeopleOf(device)}>
                See who and answer
              </button>
            </p>
          </div>
        ))}

        {!loading && !notLoaded && devices.length === 0 ? <DesktopAppNotice /> : null}

        {policy && !policy.allowRemoteControl && devices.length > 0 ? (
          <div className="notice notice--info notice--row">
            <ShieldAlert size={16} aria-hidden="true" />
            <span>
              Remote control is turned off for {personal ? 'your account' : 'this organisation'}, so these
              computers can be seen here but not controlled.
            </span>
          </div>
        ) : null}

        <section className="card">
          <div className="card__header">
            <div>
              <h2 className="card__title">Registered computers</h2>
              <p className="card__subtitle">{notLoaded ? 'Not loaded.' : describeCount(devices)}</p>
            </div>
            <input
              type="search"
              className="input"
              style={{ maxWidth: 240 }}
              aria-label="Search computers by name or Remote ID"
              placeholder="Name or Remote ID"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>

          {loading ? (
            <p className="muted">Loading…</p>
          ) : notLoaded ? (
            // The list could not be read. Saying "No computers registered yet" here told somebody
            // with three computers that they had none; the reason is above, with Try again.
            <p className="muted">Your computers could not be loaded.</p>
          ) : devices.length === 0 ? (
            <EmptyState
              icon={<Laptop size={26} />}
              title="No computers registered yet"
              description="A computer appears here once the AICOUNTLY Remote app, for Windows or Mac, is installed on it and signed in with an AICOUNTLY account."
            />
          ) : (
            <ul className="device-list">
              {devices.map((device) => (
                <DeviceRow
                  key={device.uuid}
                  device={device}
                  canManage={canManage}
                  canConnect={canConnect}
                  unattendedAllowed={policy?.allowUnattendedAccess ?? false}
                  busy={busyUuid === device.uuid}
                  onConnect={() => void connect(device)}
                  onEnableUnattended={() => setConfirming({ device, action: 'unattended' })}
                  onDisableUnattended={() =>
                    void run(device.uuid, () => disableUnattendedAccess(device.uuid))
                  }
                  onUnattendedPeople={() => setPeopleOf(device)}
                  onRevoke={() => setConfirming({ device, action: 'revoke' })}
                  onRename={() => setRenaming({ device, name: device.deviceName })}
                  onHistory={() => setHistoryOf(device)}
                />
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Both confirmations say what actually happens rather than "are you
          sure". Turning unattended access on is the more consequential of the
          two, and it is the one people click through fastest. */}
      <Modal
        open={confirming?.action === 'unattended'}
        title="Allow connections with nobody at this computer"
        onClose={() => setConfirming(null)}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setConfirming(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                const device = confirming?.device
                setConfirming(null)

                if (device) void run(device.uuid, () => enableUnattendedAccess(device.uuid))
              }}
            >
              Turn on unattended access
            </button>
          </>
        }
      >
        <p>
          You will be able to connect to <strong>{confirming?.device.deviceName}</strong> from anywhere, signed in
          as yourself, see its screen and use its mouse and keyboard — without anybody approving it at the machine.
          Somebody else can only after they ask and you accept, for 90 days at a time. You can end that whenever you like.
        </p>
        <ul className="bullets">
          <li>Every connection is recorded in the computer’s history, with when it started and how long it lasted.</li>
          <li>AICOUNTLY Remote still shows on that computer that a session is running.</li>
          <li>
            It can be turned off again from this page, or by whoever is at the machine, at any time.
          </li>
          {twoStep?.enabled ? (
            <li>
              Your two-step verification is on, so you will be asked for a code from your authenticator app if you
              have not entered one in the last few minutes, and again whenever this browser’s verification has run out.
            </li>
          ) : twoStep?.requiredForUnattended ? (
            <li>It needs two-step verification: turn it on in Settings first.</li>
          ) : (
            <li>
              Two-step verification is off. It is optional, but recommended: with it on, somebody who learns your
              AICOUNTLY password still cannot reach this computer.
            </li>
          )}
        </ul>
      </Modal>

      {peopleOf ? (
        <UnattendedPeopleDialog
          key={peopleOf.uuid}
          device={peopleOf}
          onClose={() => setPeopleOf(null)}
          onChanged={() => void load()}
        />
      ) : null}

      <Modal
        open={renaming !== null}
        title="Rename this computer"
        onClose={() => setRenaming(null)}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setRenaming(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={!renaming || renaming.name.trim() === ''}
              onClick={() => {
                const target = renaming
                setRenaming(null)
                // The version makes a stale rename fail instead of overwriting
                // a name changed meanwhile on the computer itself.
                if (target) {
                  void run(target.device.uuid, () =>
                    renameDevice(target.device.uuid, target.name.trim(), target.device.nameVersion),
                  )
                }
              }}
            >
              Save name
            </button>
          </>
        }
      >
        <div className="field">
          <label className="field__label" htmlFor="device-name">
            Name
          </label>
          <input
            id="device-name"
            className="input"
            maxLength={160}
            value={renaming?.name ?? ''}
            onChange={(event) => setRenaming((current) => (current ? { ...current, name: event.target.value } : current))}
          />
          <p className="field__hint">The new name shows here, in the desktop app and in session history.</p>
        </div>
      </Modal>

      <Modal open={historyOf !== null} title={historyOf ? `History of ${historyOf.deviceName}` : 'History'} onClose={() => setHistoryOf(null)} size="lg">
        {historyOf ? <DeviceHistory deviceUuid={historyOf.uuid} /> : null}
      </Modal>

      <Modal
        open={confirming?.action === 'revoke'}
        title="Remove this computer"
        onClose={() => setConfirming(null)}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setConfirming(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => {
                const device = confirming?.device
                setConfirming(null)

                if (device) void run(device.uuid, () => revokeDevice(device.uuid))
              }}
            >
              Remove computer
            </button>
          </>
        }
      >
        <p>
          <strong>{confirming?.device.deviceName}</strong> will stop being able to connect
          immediately, and reinstalling AICOUNTLY Remote on it will not bring it back — somebody has
          to register it again from the machine.
        </p>
      </Modal>
    </div>
  )
}
