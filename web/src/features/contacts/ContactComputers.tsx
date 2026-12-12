import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUpRight, EyeOff, Monitor, Star, Undo2 } from 'lucide-react'

import {
  fetchFavourites,
  removeContactComputers,
  restoreContactComputers,
  saveFavourite,
} from '../../services/api/remote'
import type { RemoteContactComputer, RemoteContactComputers, RemoteFavourite } from '../../types/remote'
import { groupedRemoteId, remoteIdDigits } from '../workspace/Workspace'
import { failureText, stateOf } from './contactText'

export type OpenedComputers =
  | { id: string; state: 'loading' }
  | { id: string; state: 'error'; message: string }
  | { id: string; state: 'ready'; result: RemoteContactComputers }

/**
 * What "Connect" on a contact opens: their computers, or the box for the Remote ID they tell you.
 *
 * The computers are the contact's, not the person's looking at them, so nothing here deletes one.
 * "Remove from this list" only takes a computer off this person's own list (old ones that will never
 * come online again); "Show removed" brings them back into view, where each can be put back. A
 * computer can also be saved as a favourite, under a name the person gives it, and marked as one
 * nobody sits at: connecting then offers unattended access first, asked for once and accepted by its owner.
 */
export default function ContactComputers({
  name,
  opened,
  onConnect,
  onChanged,
  onClose,
}: {
  name: string
  opened: OpenedComputers
  onConnect: (remoteId: string) => void
  onChanged: (result: RemoteContactComputers) => void
  onClose: () => void
}) {
  const [showRemoved, setShowRemoved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [favourites, setFavourites] = useState<RemoteFavourite[]>([])
  const [naming, setNaming] = useState<{ remoteId: string; label: string; unattended: boolean } | null>(null)

  const listed = opened.state === 'ready' && opened.result.computers.length + (opened.result.removed?.length ?? 0) > 0

  // Which of these are saved already. Best effort: without it every computer simply offers "Save".
  useEffect(() => {
    if (!listed) return
    let live = true
    Promise.resolve()
      .then(() => fetchFavourites())
      .then(
        (result) => live && setFavourites(result.favourites),
        () => undefined,
      )
    return () => {
      live = false
    }
  }, [listed])

  const close = (
    <button type="button" className="btn btn--ghost btn--sm" onClick={onClose}>
      Close
    </button>
  )

  if (opened.state === 'loading') {
    return <p className="empty">Looking for {name}’s computers…</p>
  }

  if (opened.state === 'error') {
    return (
      <div className="ws-contacts__panel" role="alert">
        <p className="empty">{opened.message}</p>
        {close}
      </div>
    )
  }

  const { computers, reason } = opened.result
  const removed = opened.result.removed ?? []

  if (reason === 'YOURSELF') {
    return (
      <div className="ws-contacts__panel">
        <p className="empty">
          This is your own card. Your computers are under{' '}
          <Link className="ws-link" to="/devices">
            My devices
          </Link>
          .
        </p>
        {close}
      </div>
    )
  }

  if (computers.length === 0 && removed.length === 0) {
    return (
      <div className="ws-contacts__panel">
        <div>
          <p className="ws-contacts__ask">
            {reason === 'NO_SHARED_SESSION'
              ? `Ask ${name} for their Remote ID`
              : `${name} has no computer signed in to AICountly Remote right now`}
          </p>
          <p className="field__hint">
            {reason === 'NO_SHARED_SESSION'
              ? 'Their computers are listed here once the two of you have had a session. Until then, connect with the Remote ID they tell you.'
              : 'If they tell you a Remote ID, you can connect with it here.'}
          </p>
          <RemoteIdBox name={name} onConnect={onConnect} />
        </div>
        {close}
      </div>
    )
  }

  async function change(work: () => Promise<RemoteContactComputers>) {
    if (busy) return
    setBusy(true)
    setProblem(null)
    try {
      onChanged(await work())
    } catch (err) {
      setProblem(failureText(err, 'That could not be changed. Try again in a moment.'))
    } finally {
      setBusy(false)
    }
  }

  async function saveAsFavourite(event: React.FormEvent) {
    event.preventDefault()
    if (!naming || busy) return
    const label = naming.label.trim()
    if (label === '') return

    setBusy(true)
    setProblem(null)
    try {
      const digits = remoteIdDigits(naming.remoteId)
      const savedBefore = favourites.some((entry) => remoteIdDigits(entry.remoteId) === digits)
      const { favourite } =
        naming.unattended || savedBefore ? await saveFavourite(digits, label, naming.unattended) : await saveFavourite(digits, label)
      setFavourites((list) => [...list.filter((entry) => entry.uuid !== favourite.uuid), favourite])
      setNaming(null)
    } catch (err) {
      setProblem(failureText(err, 'That computer could not be saved. Try again in a moment.'))
    } finally {
      setBusy(false)
    }
  }

  const favouriteOf = (computer: RemoteContactComputer) =>
    favourites.find((favourite) => remoteIdDigits(favourite.remoteId) === remoteIdDigits(computer.remoteId))

  const offline = computers.filter((computer) => !computer.online)
  const anyAvailable = computers.some((computer) => computer.available)
  const heading =
    computers.length === 0
      ? `You removed all of ${name}’s computers from this list`
      : anyAvailable
        ? `Choose one of ${name}’s computers`
        : `None of ${name}’s computers is online right now`

  const row = (computer: RemoteContactComputer, isRemoved: boolean) => {
    const called = `${computer.name} (${computer.remoteId})`
    const saved = favouriteOf(computer)

    return (
      <li key={computer.remoteId} className={`ws-contacts__pc${computer.available ? '' : ' ws-contacts__pc--off'}`}>
        <span className="ws-table__name">
          <span className="ws-fav__icon" aria-hidden="true">
            <Monitor size={16} />
          </span>
          <span>
            <strong>{computer.name}</strong>
            <small className="ws-mono">{[computer.operatingSystem, computer.remoteId].filter(Boolean).join(' · ')}</small>
          </span>
        </span>
        <span className="ws-state">
          <span className={`ws-dot ${computer.available ? 'ws-dot--ok' : 'ws-dot--off'}`} aria-hidden="true" />
          {stateOf(computer)}
        </span>

        {naming?.remoteId === computer.remoteId ? (
          <form className="ws-contacts__fav" onSubmit={saveAsFavourite}>
            <input
              className="ws-input"
              aria-label={`Favourite name for ${called}`}
              maxLength={80}
              value={naming.label}
              onChange={(event) => setNaming({ ...naming, label: event.target.value })}
              autoFocus
            />
            <label className="checkbox-row ws-contacts__unattended">
              <input
                type="checkbox"
                checked={naming.unattended}
                onChange={(event) => setNaming({ ...naming, unattended: event.target.checked })}
              />
              <span>
                Unattended: nobody is at this computer
                <span className="checkbox-row__hint">
                  When you connect, unattended access comes first. The first time you ask for it; once {name} accepts, you can
                  connect for 90 days without anybody accepting.
                </span>
              </span>
            </label>
            <button type="submit" className="btn btn--secondary btn--sm" disabled={busy || naming.label.trim() === ''}>
              Save
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setNaming(null)}>
              Cancel
            </button>
          </form>
        ) : (
          <span className="ws-contacts__pc-actions">
            {isRemoved ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={busy}
                aria-label={`Put ${called} back on this list`}
                onClick={() => void change(() => restoreContactComputers(opened.id, [computer.remoteId]))}
              >
                <Undo2 size={14} aria-hidden="true" /> Put back
              </button>
            ) : (
              <>
                {saved ? (
                  <>
                    <span className="ws-chip ws-chip--ok" title={saved.label ?? undefined}>
                      <Star size={12} aria-hidden="true" /> Saved as favourite
                    </span>
                    {saved.unattended ? <span className="ws-chip">Unattended</span> : null}
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      aria-label={`Change the favourite for ${called}`}
                      onClick={() =>
                        setNaming({
                          remoteId: computer.remoteId,
                          label: saved.label ?? computer.name,
                          unattended: saved.unattended === true,
                        })
                      }
                    >
                      Change
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    aria-label={`Save ${called} as favourite`}
                    onClick={() => setNaming({ remoteId: computer.remoteId, label: computer.name, unattended: false })}
                  >
                    <Star size={14} aria-hidden="true" /> Save as favourite
                  </button>
                )}
                {!computer.online ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={busy}
                    aria-label={`Remove ${called} from this list`}
                    onClick={() => void change(() => removeContactComputers(opened.id, [computer.remoteId]))}
                  >
                    <EyeOff size={14} aria-hidden="true" /> Remove from this list
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={!computer.available}
                  aria-label={`Connect to ${computer.name}`}
                  onClick={() => onConnect(computer.remoteId)}
                >
                  Connect <ArrowUpRight size={14} aria-hidden="true" />
                </button>
              </>
            )}
          </span>
        )}
      </li>
    )
  }

  return (
    <div className="ws-contacts__panel">
      <div className="ws-contacts__pcs">
        <p className="ws-contacts__ask">{heading}</p>

        {problem !== null ? (
          <p className="field__error" role="alert">
            {problem}
          </p>
        ) : null}

        {computers.length > 0 ? <ul className="ws-contacts__list">{computers.map((computer) => row(computer, false))}</ul> : null}

        <div className="ws-contacts__tidy">
          {offline.length > 1 ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={busy}
              onClick={() => void change(() => removeContactComputers(opened.id, offline.map((computer) => computer.remoteId)))}
            >
              <EyeOff size={14} aria-hidden="true" /> Remove the {offline.length} offline computers from this list
            </button>
          ) : null}
          {removed.length > 0 ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              aria-expanded={showRemoved}
              onClick={() => setShowRemoved((shown) => !shown)}
            >
              {showRemoved ? 'Hide removed' : `Show removed (${removed.length})`}
            </button>
          ) : null}
        </div>

        {showRemoved && removed.length > 0 ? (
          <>
            <p className="field__hint">
              Removed from your list only. They are still {name}’s computers, and still connect by their Remote ID.
            </p>
            <ul className="ws-contacts__list" aria-label="Removed computers">
              {removed.map((computer) => row(computer, true))}
            </ul>
          </>
        ) : null}

        <p className="field__hint">
          The person at that computer is asked first, unless you connect with a password they gave you.
        </p>
      </div>
      {close}
    </div>
  )
}

function RemoteIdBox({ name, onConnect }: { name: string; onConnect: (remoteId: string) => void }) {
  const [digits, setDigits] = useState('')
  const ready = digits.length === 9

  return (
    <form
      className="ws-connect__form"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready) onConnect(digits)
      }}
    >
      <label className="field ws-connect__field">
        <span className="field__label">Remote ID</span>
        <input
          className="ws-input"
          inputMode="numeric"
          autoComplete="off"
          placeholder="e.g. 391 825 074"
          aria-label={`Remote ID of ${name}`}
          value={groupedRemoteId(digits)}
          onChange={(event) => setDigits(remoteIdDigits(event.target.value))}
        />
      </label>
      <button type="submit" className="btn btn--primary ws-connect__go" disabled={!ready}>
        Connect <ArrowUpRight size={15} aria-hidden="true" />
      </button>
    </form>
  )
}
