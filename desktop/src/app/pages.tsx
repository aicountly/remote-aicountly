/**
 * The Remote 2.0 workspace pages: Home, My devices, Favourites and Session history, drawn natively
 * in this window from the computer's own device credential. Managing anything (renaming a saved
 * computer, switching on unattended access, every session ever) is the web portal's job and opens
 * it inside this window; nothing here asks for a second sign-in.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowRight, ArrowUpRight, Eye, Monitor, MousePointer2, Search, Star } from 'lucide-react'

import * as bridge from '../services/tauri'
import type { AgentState, DeviceHistory, Favourite, OwnComputer, OwnComputers } from '../types/agent'
import { allSessions, describeSession } from '../features/home/ComputerHistory'
import { formatSessionCode, sessionCodeDigits } from '../features/connect/ConnectScreen'
import { formatDate } from '../features/unattended/UnattendedCard'

export type ConnectMode = 'CONTROL' | 'VIEW'

/** Reachable by AICountly Remote now: online, or in a session. */
export function isConnected(state: AgentState): boolean {
  return ['online', 'in_session', 'companion'].includes(state.status.status)
}

/** Whether somebody can ask to connect with this computer's Remote ID right now. */
export function isReceiving(state: AgentState): boolean {
  return Boolean(state.remoteId && state.access?.incomingRequestsEnabled && !state.access.incomingStoppedAt)
}

/** Where the portal asks a computer by its Remote ID, at once (`?go=1`). */
export function connectPath(remoteId: string, mode: ConnectMode = 'CONTROL'): string {
  const digits = sessionCodeDigits(remoteId)
  return `/connect?remoteId=${digits}&mode=${mode}&go=1`
}

/**
 * How often a list of computers is read again while it is on screen. A
 * computer counts as offline three minutes after its last heartbeat (once a
 * minute), so a list read once and left open was wrong within minutes — the
 * owner's Mac showed "Offline" on this window while it sat online beside it.
 */
export const LIST_REFRESH_MS = 30_000

/**
 * Read a list again when the window is looked at again, and every
 * {@link LIST_REFRESH_MS} while it stays in view. Nothing is read while the
 * window is hidden: nobody is looking, and the next look reads it at once.
 */
export function useLiveRefresh(reload: () => void, everyMs: number = LIST_REFRESH_MS): void {
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === 'visible') reload()
    }

    document.addEventListener('visibilitychange', again)
    window.addEventListener('focus', again)
    const timer = setInterval(again, everyMs)

    return () => {
      document.removeEventListener('visibilitychange', again)
      window.removeEventListener('focus', again)
      clearInterval(timer)
    }
  }, [reload, everyMs])
}

/** The owner's saved Remote IDs; `null` while loading, and the reason if they could not be read. */
export function useFavourites(): { favourites: Favourite[] | null; failed: boolean; reload: () => void } {
  const [favourites, setFavourites] = useState<Favourite[] | null>(null)
  const [failed, setFailed] = useState(false)

  const reload = useCallback(() => {
    bridge.listFavourites().then(
      (list) => {
        setFavourites(list.favourites)
        setFailed(false)
      },
      () => setFailed(true),
    )
  }, [])

  useEffect(() => reload(), [reload])
  useLiveRefresh(reload)

  return { favourites, failed, reload }
}

/** The owner's computers; `null` while loading. */
export function useComputers(): { computers: OwnComputers | null; failed: boolean; reload: () => void } {
  const [computers, setComputers] = useState<OwnComputers | null>(null)
  const [failed, setFailed] = useState(false)

  const reload = useCallback(() => {
    bridge.listComputers().then(
      (list) => {
        setComputers(list)
        setFailed(false)
      },
      () => setFailed(true),
    )
  }, [])

  useEffect(() => reload(), [reload])
  useLiveRefresh(reload)

  return { computers, failed, reload }
}

function PageHead({ eyebrow, title, lead, aside }: { eyebrow?: string; title: string; lead?: ReactNode; aside?: ReactNode }) {
  return (
    <header className="ws-head">
      <div>
        {eyebrow ? <p className="ws-eyebrow">{eyebrow}</p> : null}
        <h1 className="ws-title">{title}</h1>
        {lead ? <p className="ws-lead">{lead}</p> : null}
      </div>
      {aside ? <div className="ws-head__aside">{aside}</div> : null}
    </header>
  )
}

/** Remote ID box and Remote control / View only, as on the 2.0 Home. */
export function ConnectCard({ onConnect }: { onConnect: (remoteId: string, mode: ConnectMode) => void }) {
  const [typed, setTyped] = useState('')
  const [mode, setMode] = useState<ConnectMode>('CONTROL')
  const digits = sessionCodeDigits(typed)
  const ready = digits.length === 9

  return (
    <section className="card ws-connect" aria-labelledby="ws-connect-title">
      <div className="ws-card-top">
        <h2 className="ws-card-title" id="ws-connect-title">
          <span className="ws-card-icon" aria-hidden="true">
            <ArrowUpRight size={16} />
          </span>
          Connect to a computer
        </h2>
      </div>
      <p className="card__subtitle">Enter a Remote ID or choose a saved computer.</p>
      <form
        className="ws-connect__form"
        onSubmit={(event) => {
          event.preventDefault()
          if (ready) onConnect(digits, mode)
        }}
      >
        <label className="field ws-connect__field">
          <span className="field__label">Remote ID</span>
          <input
            className="ws-input"
            inputMode="numeric"
            autoComplete="off"
            placeholder="e.g. 391 825 074"
            value={formatSessionCode(digits)}
            onChange={(event) => setTyped(event.target.value)}
          />
        </label>
        <button type="submit" className="btn btn--primary ws-connect__go" disabled={!ready}>
          Connect <ArrowUpRight size={15} aria-hidden="true" />
        </button>
      </form>
      <div className="ws-segment" role="radiogroup" aria-label="How to connect">
        <button
          type="button"
          role="radio"
          aria-checked={mode === 'CONTROL'}
          className={`ws-segment__item${mode === 'CONTROL' ? ' ws-segment__item--on' : ''}`}
          onClick={() => setMode('CONTROL')}
        >
          <MousePointer2 size={14} aria-hidden="true" /> Remote control
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={mode === 'VIEW'}
          className={`ws-segment__item${mode === 'VIEW' ? ' ws-segment__item--on' : ''}`}
          onClick={() => setMode('VIEW')}
        >
          <Eye size={14} aria-hidden="true" /> View only
        </button>
      </div>
      <p className="field__hint">Next you choose how to get in: they accept on their screen, or you enter their temporary password.</p>
    </section>
  )
}

function presenceOf(favourite: Favourite): { label: string; tone: 'ok' | 'off' | 'unknown' } {
  if (favourite.presence === 'ONLINE') {
    return { label: favourite.unattendedAccessEnabled ? 'Online · Unattended enabled' : 'Online', tone: 'ok' }
  }
  if (favourite.presence === 'OFFLINE') return { label: 'Offline', tone: 'off' }
  return { label: 'Asks the person there', tone: 'unknown' }
}

export function FavouriteCard({ favourite, onConnect }: { favourite: Favourite; onConnect: (remoteId: string) => void }) {
  const presence = presenceOf(favourite)
  const detail = [favourite.operatingSystem, favourite.remoteId].filter(Boolean).join(' · ')

  return (
    <article className="ws-fav">
      <div className="ws-fav__top">
        <span className="ws-fav__icon" aria-hidden="true">
          <Monitor size={18} />
        </span>
        <div className="ws-fav__name">
          <strong>{favourite.label}</strong>
          <small>{detail}</small>
        </div>
        {favourite.pinned ? <Star className="ws-fav__star" size={16} aria-label="Pinned" /> : null}
      </div>
      <p className="ws-fav__presence">
        <span className={`ws-dot ws-dot--${presence.tone}`} aria-hidden="true" />
        {presence.label}
      </p>
      <button
        type="button"
        className="btn btn--secondary ws-fav__go"
        disabled={presence.tone === 'off'}
        onClick={() => onConnect(favourite.remoteId)}
      >
        Connect <ArrowUpRight size={14} aria-hidden="true" />
      </button>
    </article>
  )
}

export interface HomePageProps {
  computerName: string
  state: AgentState
  /** ReceiveCard and anything about this computer receiving (permissions), or null where it cannot host. */
  receive: ReactNode
  favourites: Favourite[] | null
  favouritesFailed: boolean
  recent: ReactNode
  onConnect: (remoteId: string, mode: ConnectMode) => void
  onShowFavourites: () => void
  onManageFavourites: () => void
  onShowHistory: () => void
  onShowSettings: () => void
  canHost: boolean
}

export function HomePage({
  computerName,
  state,
  receive,
  favourites,
  favouritesFailed,
  recent,
  onConnect,
  onShowFavourites,
  onManageFavourites,
  onShowHistory,
  onShowSettings,
  canHost,
}: HomePageProps) {
  const shown = (favourites ?? []).slice(0, 3)
  const online = isConnected(state)
  const receiving = isReceiving(state)

  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Remote workspace"
        title="Ready to connect?"
        lead="Reach your computers, or let someone you trust reach this one, with a Remote ID."
        aside={
          <span className={`ws-chip ${online ? 'ws-chip--ok' : 'ws-chip--warn'}`}>
            <span className={`ws-dot ${online ? 'ws-dot--ok' : 'ws-dot--off'}`} aria-hidden="true" />
            {online ? `This ${computerName} is linked` : `This ${computerName} is offline`}
          </span>
        }
      />

      <div className={receive ? 'ws-grid ws-grid--two' : 'ws-grid'}>
        {receive}
        <ConnectCard onConnect={onConnect} />
      </div>

      <section className="ws-section" aria-labelledby="ws-favourites-title">
        <div className="ws-section__head">
          <h2 id="ws-favourites-title">Favourite computers</h2>
          <button type="button" className="ws-link" onClick={onShowFavourites}>
            View favourites <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>
        {favourites === null && !favouritesFailed ? (
          <p className="empty">Loading your saved computers…</p>
        ) : favouritesFailed && favourites === null ? (
          <p className="empty">Your saved computers could not be loaded. They come back by themselves.</p>
        ) : shown.length === 0 ? (
          <div className="ws-emptycard">
            <Star size={18} aria-hidden="true" />
            <p>
              No saved computers yet. Connect to one and tick <strong>Save to favourites</strong>, or{' '}
              <button type="button" className="ws-link" onClick={onManageFavourites}>
                add one by its Remote ID
              </button>
              .
            </p>
          </div>
        ) : (
          <div className="ws-grid ws-grid--three">
            {shown.map((favourite) => (
              <FavouriteCard key={favourite.uuid} favourite={favourite} onConnect={(id) => onConnect(id, 'CONTROL')} />
            ))}
          </div>
        )}
      </section>

      <div className="ws-grid ws-grid--wide">
        <section className="card" aria-labelledby="ws-recent-title">
          <div className="ws-section__head">
            <h2 className="card__title" id="ws-recent-title">
              Recent sessions
            </h2>
            <button type="button" className="ws-link" onClick={onShowHistory}>
              View all <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>
          {recent}
        </section>

        <section className="card ws-this" aria-labelledby="ws-this-title">
          <div className="ws-section__head">
            <h2 className="card__title" id="ws-this-title">
              This computer
            </h2>
            <button type="button" className="ws-link" onClick={onShowSettings}>
              Settings <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>
          <dl className="ws-facts">
            <div>
              <dt>
                <Monitor size={14} aria-hidden="true" /> {state.deviceName ?? `This ${computerName}`}
              </dt>
              <dd>Linked</dd>
            </div>
            <div>
              <dt>
                <span className={`ws-dot ${online ? 'ws-dot--ok' : 'ws-dot--off'}`} aria-hidden="true" /> Device status
              </dt>
              <dd>{online ? 'Ready' : 'Offline'}</dd>
            </div>
            <div>
              <dt>Unattended access</dt>
              <dd>{state.unattended.enabled ? 'Enabled' : 'Off'}</dd>
            </div>
            {canHost ? (
              <div>
                <dt>Incoming requests</dt>
                <dd>{receiving ? 'On' : 'Off'}</dd>
              </div>
            ) : null}
          </dl>
        </section>
      </div>
    </div>
  )
}

type DeviceFilter = 'all' | 'online' | 'offline'

export function DevicesPage({
  computers,
  failed,
  onConnect,
  onManage,
}: {
  computers: OwnComputers | null
  failed: boolean
  onConnect: (computer: OwnComputer) => void
  onManage: () => void
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<DeviceFilter>('all')

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const digits = sessionCodeDigits(query)

    return (computers?.computers ?? []).filter((computer) => {
      if (filter === 'online' && !computer.online) return false
      if (filter === 'offline' && computer.online) return false
      if (!needle) return true

      return (
        computer.deviceName.toLowerCase().includes(needle) ||
        (digits !== '' && sessionCodeDigits(computer.remoteId ?? '').includes(digits))
      )
    })
  }, [computers, query, filter])

  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Workspace"
        title="My devices"
        lead="Every computer signed in to your account. Connect with its Remote ID; manage names and unattended access on the web."
        aside={
          <button type="button" className="btn btn--secondary" onClick={onManage}>
            Manage devices
          </button>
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

        {computers === null ? (
          <p className="empty">{failed ? 'Your devices could not be loaded. They come back by themselves.' : 'Loading your devices…'}</p>
        ) : rows.length === 0 ? (
          <p className="empty">{computers.count === 0 ? 'No computers are signed in to your account yet.' : 'Nothing matches.'}</p>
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
              {rows.map((computer) => (
                <tr key={computer.uuid}>
                  <td>
                    <span className="ws-table__name">
                      <span className="ws-fav__icon" aria-hidden="true">
                        <Monitor size={16} />
                      </span>
                      <span>
                        <strong>{computer.deviceName}</strong>
                        <small>
                          {[computer.operatingSystem, computer.osVersion].filter(Boolean).join(' ')}
                          {computer.isThisComputer ? ' · This computer' : ''}
                        </small>
                      </span>
                    </span>
                  </td>
                  <td className="ws-mono">{computer.remoteId ?? '—'}</td>
                  <td>
                    <span className="ws-state">
                      <span className={`ws-dot ${computer.online ? 'ws-dot--ok' : 'ws-dot--off'}`} aria-hidden="true" />
                      {computer.online
                        ? 'Online'
                        : computer.lastSeenAt
                          ? `Offline · ${formatDate(computer.lastSeenAt)}`
                          : 'Offline'}
                    </span>
                  </td>
                  <td>{computer.unattendedAccessEnabled ? 'Unattended' : 'Asks first'}</td>
                  <td className="ws-table__actions">
                    {computer.isThisComputer ? (
                      <span className="ws-muted">You are here</span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--secondary btn--small"
                        disabled={!computer.online || (!computer.remoteId && !computer.unattendedAccessEnabled)}
                        onClick={() => onConnect(computer)}
                      >
                        Connect
                      </button>
                    )}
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

export function FavouritesPage({
  favourites,
  failed,
  onConnect,
  onManage,
}: {
  favourites: Favourite[] | null
  failed: boolean
  onConnect: (remoteId: string) => void
  onManage: () => void
}) {
  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Workspace"
        title="Favourites"
        lead="Computers you saved by Remote ID: yours and other people's. Pinned ones come first."
        aside={
          <button type="button" className="btn btn--secondary" onClick={onManage}>
            Add or edit favourites
          </button>
        }
      />
      {favourites === null ? (
        <p className="empty">{failed ? 'Your saved computers could not be loaded.' : 'Loading your saved computers…'}</p>
      ) : favourites.length === 0 ? (
        <div className="ws-emptycard">
          <Star size={18} aria-hidden="true" />
          <p>No saved computers yet. Use “Add or edit favourites” to save one by its Remote ID.</p>
        </div>
      ) : (
        <div className="ws-grid ws-grid--three">
          {favourites.map((favourite) => (
            <FavouriteCard key={favourite.uuid} favourite={favourite} onConnect={onConnect} />
          ))}
        </div>
      )}
    </div>
  )
}

export function HistoryPage({ history, onAll }: { history: ReactNode; onAll: () => void }) {
  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Workspace"
        title="Session history"
        lead="Sessions you ran and sessions on this computer, newest first."
        aside={
          <button type="button" className="btn btn--secondary" onClick={onAll}>
            All sessions on the web
          </button>
        }
      />
      {history}
    </div>
  )
}

export function SupportPage({ children, onRequests }: { children: ReactNode; onRequests: () => void }) {
  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Workspace"
        title="Support"
        lead="Help from AICOUNTLY customer care: give them a code to see your screen, or join theirs. To connect to anybody else, use Home, Contacts or Favourites."
        aside={
          <button type="button" className="btn btn--secondary" onClick={onRequests}>
            Support requests
          </button>
        }
      />
      <div className="ws-grid ws-grid--two ws-grid--top">{children}</div>
    </div>
  )
}

export { PageHead }

/** The last few sessions — the owner's own and this computer's — for Home. The full list is Session history. */
export function RecentSessionsList({ limit = 4 }: { limit?: number }) {
  const [history, setHistory] = useState<DeviceHistory | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    bridge.computerHistory(limit).then(setHistory, () => setFailed(true))
  }, [limit])

  if (!history) return <p className="empty">{failed ? 'Recent sessions could not be loaded.' : 'Loading…'}</p>
  const sessions = allSessions(history)
  if (sessions.length === 0) return <p className="empty">No sessions yet.</p>

  return (
    <ul className="ws-recent">
      {sessions.slice(0, limit).map((session) => (
        <li key={session.uuid}>
          <span>
            <strong>{session.peers.length > 0 ? session.peers.join(', ') : session.displayId}</strong>
            <small>{describeSession(session)}</small>
          </span>
          <span className="ws-recent__when">{formatDate(session.startedAt)}</span>
        </li>
      ))}
    </ul>
  )
}
