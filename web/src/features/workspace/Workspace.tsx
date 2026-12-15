/**
 * Remote 2.0 workspace pieces for the browser, the same as the desktop app's
 * (desktop/src/app/pages.tsx): the page head, the Connect card (Remote ID, Remote control or View
 * only) and a saved computer's card. The browser can control a computer that runs the AICOUNTLY
 * Remote app; it is only a browser that cannot itself be controlled. So both modes are offered.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { ArrowUpRight, Eye, Monitor, MousePointer2, Star } from 'lucide-react'

import { fetchFavourites } from '../../services/api/remote'
import type { RemoteAccessMode, RemoteFavourite } from '../../types/remote'
import { useLiveTick } from '../../app/useLiveTick'

export function remoteIdDigits(value: string): string {
  return value.replace(/\D/g, '').slice(0, 9)
}

export function groupedRemoteId(digits: string): string {
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ')
}

/** `/connect?remoteId=…&mode=…&go=1`: the request page, sending the request at once. */
export function connectNowPath(remoteId: string, mode: RemoteAccessMode = 'CONTROL'): string {
  return `/connect?remoteId=${remoteIdDigits(remoteId)}&mode=${mode}&go=1`
}

export function PageHead({
  eyebrow,
  title,
  lead,
  aside,
}: {
  eyebrow?: ReactNode
  title: string
  lead?: ReactNode
  aside?: ReactNode
}) {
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

/** Remote ID box and Remote control / View only, as on the desktop app's Home. */
export function ConnectCard({ onConnect }: { onConnect: (remoteId: string, mode: RemoteAccessMode) => void }) {
  const [digits, setDigits] = useState('')
  const [mode, setMode] = useState<RemoteAccessMode>('CONTROL')
  const ready = digits.length === 9

  return (
    <section className="card ws-card ws-connect" aria-labelledby="ws-connect-title">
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
            value={groupedRemoteId(digits)}
            onChange={(event) => setDigits(remoteIdDigits(event.target.value))}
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
      <p className="field__hint">The person there is asked first, unless you have their temporary password.</p>
    </section>
  )
}

function presenceOf(favourite: RemoteFavourite): { label: string; tone: 'ok' | 'off' | 'unknown' } {
  if (favourite.presence === 'ONLINE') {
    return { label: favourite.unattendedAccessEnabled ? 'Online · Unattended enabled' : 'Online', tone: 'ok' }
  }
  if (favourite.presence === 'OFFLINE') return { label: 'Offline', tone: 'off' }
  return { label: 'Asks the person there', tone: 'unknown' }
}

export function FavouriteCard({
  favourite,
  onConnect,
}: {
  favourite: RemoteFavourite
  onConnect: (remoteId: string) => void
}) {
  const presence = presenceOf(favourite)
  const detail = [favourite.operatingSystem, favourite.remoteId].filter(Boolean).join(' · ')

  return (
    <article className="ws-fav">
      <div className="ws-fav__top">
        <span className="ws-fav__icon" aria-hidden="true">
          <Monitor size={18} />
        </span>
        <div className="ws-fav__name">
          <strong>{favourite.label || favourite.deviceName || favourite.remoteId}</strong>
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

/** The signed-in person's saved Remote IDs; `null` while loading. */
export function useFavourites(): { favourites: RemoteFavourite[] | null; failed: boolean } {
  const [favourites, setFavourites] = useState<RemoteFavourite[] | null>(null)
  const [failed, setFailed] = useState(false)
  // Each saved computer shows whether it is online, which changes while the page is open.
  const tick = useLiveTick()

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => fetchFavourites())
      .then(
        ({ favourites: list }) => live && setFavourites(list),
        () => live && setFailed(true),
      )
    return () => {
      live = false
    }
  }, [tick])

  return { favourites, failed }
}
