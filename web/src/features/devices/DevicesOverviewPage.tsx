import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Monitor, Search } from 'lucide-react'

import { useRemote } from '../../app/RemoteProvider'
import { PERMISSIONS } from '../../types/remote'
import { fetchDevices } from '../../services/api/remote'
import type { RemoteDevice } from '../../types/remote'
import { formatDate } from '../../utils/format'
import { PageHead, connectNowPath, remoteIdDigits } from '../workspace/Workspace'
import { useLiveTick } from '../../app/useLiveTick'

type DeviceFilter = 'all' | 'online' | 'offline'

/**
 * My devices, laid out as in the desktop app (desktop/src/app/pages.tsx `DevicesPage`): every
 * computer signed in to the account, searchable by name or Remote ID, with Connect. Renaming,
 * unattended access and removing a computer are on Manage devices (`DevicesPage`, /devices/manage).
 */
export default function DevicesOverviewPage() {
  const { scopeType, companyId, can } = useRemote()
  const navigate = useNavigate()
  const [devices, setDevices] = useState<RemoteDevice[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [mayConnectUnattended, setMayConnectUnattended] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<DeviceFilter>('all')
  // Online and offline change while the page is open: read again on a look and every half minute.
  const tick = useLiveTick()

  useEffect(() => {
    let live = true
    fetchDevices(scopeType === 'PERSONAL' ? null : companyId).then(
      (listing) => {
        if (!live) return
        setDevices(listing.devices.filter((device) => device.status !== 'REVOKED'))
        setMayConnectUnattended(listing.canConnectUnattended)
      },
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [scopeType, companyId, tick])

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const digits = remoteIdDigits(query)

    return (devices ?? []).filter((device) => {
      if (filter === 'online' && !device.online) return false
      if (filter === 'offline' && device.online) return false
      if (!needle) return true

      return (
        device.deviceName.toLowerCase().includes(needle) ||
        (digits !== '' && remoteIdDigits(device.remoteId ?? '').includes(digits))
      )
    })
  }, [devices, query, filter])

  const unattended = (device: RemoteDevice) =>
    device.unattendedAccessEnabled && mayConnectUnattended && can(PERMISSIONS.UNATTENDED_ACCESS)

  // Unattended access connects with nobody at the computer (/connect/:uuid, straight to the session); a Remote
  // ID request would wait for somebody there to accept, and expire.
  const connect = (device: RemoteDevice) => {
    if (unattended(device)) navigate(`/connect/${device.uuid}`)
    else if (device.remoteId) navigate(connectNowPath(device.remoteId))
  }

  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Workspace"
        title="My devices"
        lead="Every computer signed in to your account. Connect with its Remote ID; rename a computer, switch on unattended access or remove it under Manage devices."
        aside={
          <Link to="/devices/manage" className="btn btn--secondary">
            Manage devices
          </Link>
        }
      />

      <section className="card ws-table-card">
        <div className="ws-toolbar">
          <label className="ws-search">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search by name or Remote ID"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Search devices"
            />
          </label>
          <div className="ws-segment" role="radiogroup" aria-label="Show">
            {(['all', 'online', 'offline'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={filter === value}
                className={`ws-segment__item${filter === value ? ' ws-segment__item--on' : ''}`}
                onClick={() => setFilter(value)}
              >
                {value === 'all' ? 'All' : value === 'online' ? 'Online' : 'Offline'}
              </button>
            ))}
          </div>
        </div>

        {devices === null ? (
          <p className="empty">{failed ? 'Your devices could not be loaded. Reload the page to try again.' : 'Loading your devices…'}</p>
        ) : rows.length === 0 ? (
          <p className="empty">
            {devices.length === 0
              ? 'No computers are signed in to your account yet. Install the AICOUNTLY Remote app on one and sign in.'
              : 'Nothing matches.'}
          </p>
        ) : (
          <table className="ws-table">
            <thead>
              <tr>
                <th scope="col">Computer</th>
                <th scope="col">Remote ID</th>
                <th scope="col">Status</th>
                <th scope="col">Access</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((device) => (
                <tr key={device.uuid}>
                  <td>
                    <span className="ws-table__name">
                      <span className="ws-fav__icon" aria-hidden="true">
                        <Monitor size={16} />
                      </span>
                      <span>
                        <strong>{device.deviceName}</strong>
                        <small>{[device.operatingSystem, device.osVersion].filter(Boolean).join(' ')}</small>
                      </span>
                    </span>
                  </td>
                  <td className="ws-mono">{device.remoteId ?? '—'}</td>
                  <td>
                    <span className="ws-state">
                      <span className={`ws-dot ${device.online ? 'ws-dot--ok' : 'ws-dot--off'}`} aria-hidden="true" />
                      {device.online
                        ? 'Online'
                        : device.lastSeenAt
                          ? `Offline · ${formatDate(device.lastSeenAt)}`
                          : 'Offline'}
                    </span>
                  </td>
                  <td>{device.unattendedAccessEnabled ? 'Unattended' : 'Asks first'}</td>
                  <td className="ws-table__actions">
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      disabled={!device.online || (!device.remoteId && !unattended(device))}
                      onClick={() => connect(device)}
                      aria-label={`Connect to ${device.deviceName}`}
                    >
                      Connect
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}
