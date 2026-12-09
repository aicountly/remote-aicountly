/**
 * Remote 2.0 Home, in the browser: connect to a computer by its Remote ID, get the app for a
 * computer that should be reachable, and the saved computers. The one-off session codes ("Share my
 * screen", "Join session") are under Support now (`SupportHubPage`), so Home shows one way to
 * connect, not two.
 */
import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowDownLeft, ArrowRight, ArrowUpRight, Eye, Monitor, MousePointer2, Star } from 'lucide-react'

import { fetchFavourites } from '../../services/api/remote'
import type { RemoteAccessMode, RemoteFavourite } from '../../types/remote'
import { DESKTOP_APP_DOWNLOAD_URL } from '../desktop/DesktopAppDownload'

function onlyDigits(value: string): string {
  return value.replace(/\D/g, '').slice(0, 9)
}

function grouped(digits: string): string {
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ')
}

/** `/connect?remoteId=…&mode=…&go=1`: the request page, sending the request at once. */
export function connectNowPath(remoteId: string, mode: RemoteAccessMode = 'CONTROL'): string {
  return `/connect?remoteId=${onlyDigits(remoteId)}&mode=${mode}&go=1`
}

export function ConnectHero() {
  const navigate = useNavigate()
  const [digits, setDigits] = useState('')
  const [mode, setMode] = useState<RemoteAccessMode>('CONTROL')
  const ready = digits.length === 9

  return (
    <div className="r2home__hero">
      <section className="card r2home__card" aria-labelledby="r2home-connect">
        <div className="card__body stack">
          <h2 className="r2home__title" id="r2home-connect">
            <span className="r2home__icon" aria-hidden="true">
              <ArrowUpRight size={16} />
            </span>
            Connect to a computer
          </h2>
          <p className="muted">Enter the Remote ID shown in AICOUNTLY Remote on the other computer.</p>
          <form
            className="r2home__form"
            onSubmit={(event) => {
              event.preventDefault()
              if (ready) navigate(connectNowPath(digits, mode))
            }}
          >
            <label className="field r2home__field">
              <span className="field__label">Remote ID</span>
              <input
                className="input r2home__input"
                inputMode="numeric"
                autoComplete="off"
                placeholder="e.g. 391 825 074"
                value={grouped(digits)}
                onChange={(event) => setDigits(onlyDigits(event.target.value))}
              />
            </label>
            <button type="submit" className="btn btn--primary" disabled={!ready}>
              Connect <ArrowUpRight size={15} aria-hidden="true" />
            </button>
          </form>
          <div className="r2home__segment" role="radiogroup" aria-label="How to connect">
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'CONTROL'}
              className={mode === 'CONTROL' ? 'r2home__seg is-on' : 'r2home__seg'}
              onClick={() => setMode('CONTROL')}
            >
              <MousePointer2 size={14} aria-hidden="true" /> Remote control
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'VIEW'}
              className={mode === 'VIEW' ? 'r2home__seg is-on' : 'r2home__seg'}
              onClick={() => setMode('VIEW')}
            >
              <Eye size={14} aria-hidden="true" /> View only
            </button>
          </div>
          <p className="tiny muted">The person there is asked first, unless you have their temporary password.</p>
        </div>
      </section>

      <section className="r2home__receive" aria-labelledby="r2home-receive">
        <h2 className="r2home__title" id="r2home-receive">
          <span className="r2home__icon r2home__icon--dark" aria-hidden="true">
            <ArrowDownLeft size={16} />
          </span>
          Allow remote access
        </h2>
        <p>
          A computer gets its own permanent <strong>Remote ID</strong> and a temporary password from the AICOUNTLY
          Remote app. Install it on any computer you, or somebody helping you, should be able to reach.
        </p>
        <a className="btn r2home__receive-btn" href={DESKTOP_APP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
          Get the desktop app <ArrowUpRight size={15} aria-hidden="true" />
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
        <p className="tiny">Nothing is shared until the person at that computer accepts on its screen.</p>
      </section>
    </div>
  )
}

export function FavouritesStrip() {
  const navigate = useNavigate()
  const [favourites, setFavourites] = useState<RemoteFavourite[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let live = true
    fetchFavourites().then(
      ({ favourites: list }) => live && setFavourites(list),
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [])

  const shown = (favourites ?? []).slice(0, 3)

  return (
    <section className="stack" aria-labelledby="r2home-favourites">
      <div className="r2home__section-head">
        <h2 id="r2home-favourites">Favourite computers</h2>
        <Link to="/connect" className="r2home__link">
          View favourites <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </div>
      {favourites === null ? (
        <p className="muted">{failed ? 'Your saved computers could not be loaded.' : 'Loading your saved computers…'}</p>
      ) : shown.length === 0 ? (
        <div className="r2home__empty">
          <Star size={18} aria-hidden="true" />
          <p>
            No saved computers yet. Connect to one and tick “Save to favourites”, or{' '}
            <Link to="/connect">add one by its Remote ID</Link>.
          </p>
        </div>
      ) : (
        <div className="r2home__favs">
          {shown.map((favourite) => {
            const offline = favourite.presence === 'OFFLINE'
            const presence =
              favourite.presence === 'ONLINE'
                ? favourite.unattendedAccessEnabled
                  ? 'Online · Unattended enabled'
                  : 'Online'
                : offline
                  ? 'Offline'
                  : 'Asks the person there'
            return (
              <article className="r2home__fav" key={favourite.uuid}>
                <div className="r2home__fav-top">
                  <span className="r2home__icon" aria-hidden="true">
                    <Monitor size={17} />
                  </span>
                  <span className="r2home__fav-name">
                    <strong>{favourite.label || favourite.deviceName || favourite.remoteId}</strong>
                    <small>{[favourite.operatingSystem, favourite.remoteId].filter(Boolean).join(' · ')}</small>
                  </span>
                  {favourite.pinned ? <Star className="r2home__star" size={16} aria-label="Pinned" /> : null}
                </div>
                <p className="r2home__presence">
                  <span
                    className={`r2home__dot ${favourite.presence === 'ONLINE' ? 'is-ok' : offline ? 'is-off' : ''}`}
                    aria-hidden="true"
                  />
                  {presence}
                </p>
                <button
                  type="button"
                  className="btn btn--secondary"
                  disabled={offline}
                  onClick={() => navigate(connectNowPath(favourite.remoteId))}
                >
                  Connect <ArrowUpRight size={14} aria-hidden="true" />
                </button>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
