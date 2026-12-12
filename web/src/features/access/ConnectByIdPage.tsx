import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { KeyRound, MonitorOff, MonitorUp, Pencil, Pin, PinOff, Star, Trash2, UserCheck } from 'lucide-react'

import {
  connectByRemoteId,
  fetchFavourites,
  removeFavourite,
  saveFavourite,
  updateFavourite,
} from '../../services/api/remote'
import { RemoteApiError } from '../../services/api/client'
import { nudgeDevice } from '../../services/signalling/deviceNudge'
import Modal from '../../components/ui/Modal'
import TwoStepSetupLink from '../twoStep/TwoStepSetupLink'
import UnattendedPanel from './UnattendedPanel'
import { useUnattendedAccess } from './useUnattendedAccess'
import RestrictionNotice from '../../components/ui/RestrictionNotice'
import { formatDate } from '../../utils/format'
import type { RemoteAccessMode, RemoteFavourite, UnattendedAccessHeld } from '../../types/remote'

/** How the person gets in: somebody accepts, a temporary password, or unattended access given earlier. */
type WayIn = 'ASK' | 'TEMPORARY' | 'UNATTENDED'

/**
 * Refusals of an unattended connection after which a person there can still accept. The API does not say
 * whether the Remote ID is wrong or the owner never turned it on: either would help somebody guessing.
 */
const CAN_STILL_ASK = [
  'INVALID_CREDENTIAL',
  'UNATTENDED_EXPIRED',
  'UNATTENDED_NOT_AVAILABLE',
  'TWO_STEP_SETUP_REQUIRED',
  'TWO_STEP_REQUIRED',
]

/**
 * `/connect` — Remote 2.0: connect to a computer by its Remote ID
 * (docs/remote-2.0/CONTRACTS.md, handoff CLAUDE-PROMPT.md §3.4).
 *
 * The person at that computer is asked on its own screen, and the session
 * opens the moment they accept — they do not then have to press "Share
 * screen", because the AICountly Remote app shares it natively. A temporary
 * password from them does the same thing in one step only when they set it to
 * connect without asking; otherwise it is proof the request is expected.
 *
 * `?remoteId=` and `?mode=` prefill the form (the desktop app's "Connect"
 * screen opens this page). With `?go=1` as well (the desktop app's Connect
 * button and "Connect again", where the ID was already typed or picked), the
 * page asks one question instead of showing the whole form: have the person
 * there accept, or use the temporary password they gave you. Nothing is sent
 * until one is chosen: sending the request at once left nowhere to enter a
 * password, so the password on the other computer's screen was never asked
 * for. A password is never taken from the address.
 *
 * A computer nobody sits at has a third way in: unattended access, which the
 * person asks its owner for once, from here, and then has for 90 days
 * (UnattendedPanel). There is no password to know. A saved computer can carry
 * the mark "unattended", which puts that way first; the mark is only a note.
 */

export default function ConnectByIdPage() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const [digits, setDigits] = useState(() => onlyDigits(params.get('remoteId') ?? ''))
  const [mode, setMode] = useState<RemoteAccessMode>(() => (params.get('mode') === 'VIEW' ? 'VIEW' : 'CONTROL'))
  const [way, setWay] = useState<WayIn>('ASK')
  const withPassword = way === 'TEMPORARY'
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [favouriteName, setFavouriteName] = useState('')
  // Until it is ticked or cleared by hand, the mark follows how the person is getting in.
  const [markUnattended, setMarkUnattended] = useState<boolean | null>(null)
  const savedAsUnattended = markUnattended ?? way === 'UNATTENDED'
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<RemoteApiError | null>(null)
  // Unattended was refused: whether to ask the person there instead is theirs to confirm, never automatic.
  const [offerToAsk, setOfferToAsk] = useState(false)

  const [favourites, setFavourites] = useState<RemoteFavourite[] | null>(null)
  const [favouritesError, setFavouritesError] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ uuid: string; label: string; unattended: boolean } | null>(null)

  const complete = digits.length === 9
  const unattended = useUnattendedAccess()
  const standing = unattended.standing(digits)
  const unattendedKey = complete && standing.access?.state === 'ACTIVE' ? standing.key : null
  const [askingOwner, setAskingOwner] = useState(false)
  const passwordComplete =
    way === 'ASK' || (way === 'TEMPORARY' ? normalisePassword(password).length === 12 : unattendedKey !== null)

  const loadFavourites = useCallback(async () => {
    try {
      const { favourites: list } = await fetchFavourites()
      setFavourites(list)
      setFavouritesError(null)
    } catch (err) {
      setFavouritesError(err instanceof RemoteApiError ? err.message : 'Saved computers could not be loaded.')
    }
  }, [])

  useEffect(() => {
    void loadFavourites()
  }, [loadFavourites])

  const saved = favourites?.find((favourite) => onlyDigits(favourite.remoteId) === digits)
  const alreadySaved = saved !== undefined

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    await connect()
  }

  // `?go=1`: the ID was chosen already, so only the way in is left to choose.
  const [choosing, setChoosing] = useState(() => params.get('go') === '1' && onlyDigits(params.get('remoteId') ?? '').length === 9)
  const typedPassword = normalisePassword(password)

  /** `by` overrides the tick boxes: the choice step has a button for each way in. */
  async function connect(by: WayIn = way) {
    if (!complete || connecting) return
    if (by === 'TEMPORARY' && typedPassword.length !== 12) return
    if (by === 'UNATTENDED' && unattendedKey === null) return

    setConnecting(true)
    setError(null)
    setOfferToAsk(false)

    try {
      const result = await connectByRemoteId({
        remoteId: digits,
        mode,
        temporaryPassword: by === 'TEMPORARY' ? typedPassword : undefined,
        unattendedKey: by === 'UNATTENDED' && unattendedKey !== null ? unattendedKey : undefined,
      })
      // Best effort: the computer's own poll finds the request anyway.
      if (result.deviceInvite) void nudgeDevice(result.deviceInvite)
      if (remember && !alreadySaved) {
        // With no name given, the API names it "Computer <Remote ID>".
        const label = favouriteName.trim()
        const save = savedAsUnattended
          ? saveFavourite(digits, label === '' ? null : label, true)
          : label !== ''
            ? saveFavourite(digits, label)
            : saveFavourite(digits)
        await save.catch(() => undefined)
      }
      setPassword('')
      navigate(`/room/${result.session.uuid}`)
    } catch (err) {
      setError(
        err instanceof RemoteApiError ? err : new RemoteApiError('UNKNOWN', 'That computer could not be asked.', 0),
      )
      setOfferToAsk(by === 'UNATTENDED' && err instanceof RemoteApiError && CAN_STILL_ASK.includes(err.code))
      setConnecting(false)
      // Ended or run out: say what it is now, with the way to ask again.
      if (by === 'UNATTENDED') void unattended.reload()
    }
  }

  async function withOwner(action: () => Promise<void>) {
    if (!complete || askingOwner) return
    setAskingOwner(true)
    setError(null)
    setOfferToAsk(false)
    try {
      await action()
    } catch (err) {
      setError(err instanceof RemoteApiError ? err : new RemoteApiError('UNKNOWN', 'That could not be sent. Try again.', 0))
      setOfferToAsk(err instanceof RemoteApiError && CAN_STILL_ASK.includes(err.code))
    } finally {
      setAskingOwner(false)
    }
  }

  async function changeFavourite(work: () => Promise<unknown>) {
    try {
      await work()
      await loadFavourites()
    } catch (err) {
      setFavouritesError(err instanceof RemoteApiError ? err.message : 'That could not be saved.')
    }
  }

  const unattendedPanel = (here: { primary?: boolean; connect?: boolean }) => (
    <UnattendedPanel
      standing={standing}
      loading={unattended.list === null}
      failed={unattended.failed}
      busy={connecting || askingOwner}
      primary={here.primary}
      onAsk={() => void withOwner(() => unattended.ask(digits))}
      onGiveUp={() => void withOwner(async () => (standing.access ? unattended.giveUp(standing.access) : undefined))}
      onRetry={() => void unattended.reload()}
      onConnect={here.connect ? () => void connect('UNATTENDED') : undefined}
    />
  )
  const setUpTwoStep = error?.code === 'TWO_STEP_SETUP_REQUIRED' ? <TwoStepSetupLink /> : undefined

  const askInstead = (
    <Modal
      open={offerToAsk}
      title="Unattended access did not work"
      onClose={() => setOfferToAsk(false)}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={() => setOfferToAsk(false)}>
            Go back
          </button>
          <button type="button" className="btn btn--primary" onClick={() => void connect('ASK')}>
            Continue without unattended
          </button>
        </>
      }
    >
      <p>{error?.message}</p>
      {setUpTwoStep ? <p>{setUpTwoStep}</p> : null}
      <p>
        Do you want to continue without unattended access? The person at that computer gets your request and has to
        accept it. If nobody is there, the request ends after a minute.
      </p>
    </Modal>
  )

  if (choosing) {
    const unattendedCard = (
      <section key="unattended" className="card" aria-labelledby="connect-unattended-title">
        <div className="card__body stack">
          <h2 className="connect-choice__title" id="connect-unattended-title">
            <MonitorOff size={18} aria-hidden="true" /> Nobody is there: unattended access
          </h2>
          {saved?.unattended ? <p className="muted">You saved this computer as unattended.</p> : null}
          {unattendedPanel({ primary: saved?.unattended === true, connect: true })}
        </div>
      </section>
    )

    return (
      <div className="page page--narrow">
        <div className="stack stack--lg">
          <header className="stack stack--sm">
            <h1>
              Connect to <span className="mono">{groupDigits(digits)}</span>
            </h1>
            <p className="muted">
              {mode === 'VIEW' ? 'You will see the screen only.' : 'You will see the screen and can use the mouse and keyboard.'}{' '}
              Choose how you get in.
            </p>
          </header>

          {error ? <RestrictionNotice error={error} /> : null}
          {askInstead}

          {saved?.unattended ? unattendedCard : null}

          <section className="card" aria-labelledby="connect-ask-title">
            <div className="card__body stack">
              <h2 className="connect-choice__title" id="connect-ask-title">
                <UserCheck size={18} aria-hidden="true" /> Ask them to accept
              </h2>
              <p className="muted">
                The person at that computer sees your request on their screen. You are connected as soon as they accept.
              </p>
              <button
                type="button"
                className={saved?.unattended ? 'btn btn--secondary btn--block' : 'btn btn--primary btn--block'}
                disabled={connecting}
                onClick={() => void connect('ASK')}
              >
                <MonitorUp size={16} aria-hidden="true" /> Send the request
              </button>
            </div>
          </section>

          <section className="card" aria-labelledby="connect-password-title">
            <form
              className="card__body stack"
              onSubmit={(event) => {
                event.preventDefault()
                void connect('TEMPORARY')
              }}
            >
              <h2 className="connect-choice__title" id="connect-password-title">
                <KeyRound size={18} aria-hidden="true" /> Use their temporary password
              </h2>
              <p className="muted">
                It is shown in the AICountly Remote app on that computer, under its Remote ID. It works once, and only for
                a few minutes.
              </p>
              <div className="field">
                <label className="field__label" htmlFor="choice-temporary-password">
                  Temporary password
                </label>
                <input
                  id="choice-temporary-password"
                  className="input mono"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={password}
                  onChange={(event) => {
                    setError(null)
                    setPassword(event.target.value.toUpperCase().slice(0, 16))
                  }}
                  placeholder="XXXX-XXXX-XXXX"
                />
              </div>
              <button type="submit" className="btn btn--secondary btn--block" disabled={connecting || typedPassword.length !== 12}>
                Connect with the password
              </button>
            </form>
          </section>

          {saved?.unattended ? null : unattendedCard}

          <p>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={connecting}
              onClick={() => {
                setPassword('')
                if (saved?.unattended) setWay('UNATTENDED')
                setChoosing(false)
              }}
            >
              Change the Remote ID or other options
            </button>
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="page page--narrow">
      <div className="stack stack--lg">
        <header className="stack stack--sm">
          <h1>Connect to a computer</h1>
          <p className="muted">
            Enter the Remote ID shown in the AICountly Remote app on the other computer. The person there is asked
            first, and you see their screen as soon as they accept.
          </p>
        </header>

        {error ? <RestrictionNotice error={error} /> : null}
        {askInstead}

        <section className="card">
          <form className="card__body stack" onSubmit={submit}>
            <div className="field">
              <label className="field__label" htmlFor="remote-id">
                Remote ID
              </label>
              <input
                id="remote-id"
                className="input code-input mono"
                inputMode="numeric"
                autoComplete="off"
                value={groupDigits(digits)}
                onChange={(event) => {
                  setError(null)
                  setDigits(onlyDigits(event.target.value))
                }}
                placeholder="482 719 603"
                aria-describedby="remote-id-hint"
                autoFocus
              />
              <p id="remote-id-hint" className="field__hint">
                Nine digits. A Remote ID stays the same for as long as the computer is registered.
              </p>
            </div>

            <fieldset className="field" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
              <legend className="field__label">What you need</legend>
              <label className="checkbox-row">
                <input type="radio" name="mode" checked={mode === 'CONTROL'} onChange={() => setMode('CONTROL')} />
                <span>
                  See the screen and use the mouse and keyboard
                  <span className="checkbox-row__hint">They choose whether to allow control when they accept.</span>
                </span>
              </label>
              <label className="checkbox-row">
                <input type="radio" name="mode" checked={mode === 'VIEW'} onChange={() => setMode('VIEW')} />
                <span>See the screen only</span>
              </label>
            </fieldset>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={withPassword}
                onChange={(event) => {
                  setWay(event.target.checked ? 'TEMPORARY' : 'ASK')
                  setPassword('')
                }}
              />
              <span>
                They gave me a temporary password
                <span className="checkbox-row__hint">It works once, and only for a few minutes.</span>
              </span>
            </label>

            {withPassword ? (
              <div className="field">
                <label className="field__label" htmlFor="temporary-password">
                  Temporary password
                </label>
                <input
                  id="temporary-password"
                  className="input mono"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={password}
                  onChange={(event) => {
                    setError(null)
                    setPassword(event.target.value.toUpperCase().slice(0, 16))
                  }}
                  placeholder="XXXX-XXXX-XXXX"
                />
              </div>
            ) : null}

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={way === 'UNATTENDED'}
                onChange={(event) => {
                  setWay(event.target.checked ? 'UNATTENDED' : 'ASK')
                  setPassword('')
                }}
              />
              <span>
                Nobody is there: use unattended access
                <span className="checkbox-row__hint">
                  You ask the owner once, and can then connect for 90 days without anybody accepting.
                </span>
              </span>
            </label>

            {way !== 'UNATTENDED' ? null : complete ? (
              unattendedPanel({})
            ) : (
              <p className="muted">Enter the Remote ID first.</p>
            )}

            {!alreadySaved ? (
              <label className="checkbox-row">
                <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
                <span>Save this Remote ID to my computers list</span>
              </label>
            ) : null}

            {!alreadySaved && remember ? (
              <div className="field">
                <label className="field__label" htmlFor="favourite-name">
                  Favourite name
                </label>
                <input
                  id="favourite-name"
                  className="input"
                  autoComplete="off"
                  maxLength={80}
                  value={favouriteName}
                  onChange={(event) => setFavouriteName(event.target.value)}
                  placeholder="e.g. Office PC"
                  aria-describedby="favourite-name-hint"
                />
                <p id="favourite-name-hint" className="field__hint">
                  The name this computer has in your saved computers. You can change it later.
                </p>
              </div>
            ) : null}

            {!alreadySaved && remember ? (
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={savedAsUnattended}
                  onChange={(event) => setMarkUnattended(event.target.checked)}
                />
                <span>
                  Mark this favourite as unattended
                  <span className="checkbox-row__hint">
                    Unattended access comes first when you connect to it.
                  </span>
                </span>
              </label>
            ) : null}

            <button
              type="submit"
              className="btn btn--primary btn--lg btn--block"
              disabled={!complete || !passwordComplete || connecting}
            >
              <MonitorUp size={16} aria-hidden="true" />
              {connecting ? 'Asking…' : 'Connect'}
            </button>
          </form>
        </section>

        <section className="card" aria-labelledby="saved-computers-title">
          <div className="card__header">
            <div>
              <h2 className="card__title" id="saved-computers-title">
                Saved computers
              </h2>
              <p className="card__subtitle">Saved to your account, on the web and in the desktop app.</p>
            </div>
          </div>
          <div className="card__body stack">
            {favouritesError ? <p className="tiny muted">{favouritesError}</p> : null}
            {favourites === null ? (
              favouritesError ? null : <p className="muted">Loading…</p>
            ) : favourites.length === 0 ? (
              <p className="muted">
                <Star size={14} aria-hidden="true" /> None yet. Tick “Save this Remote ID” when you connect.
              </p>
            ) : (
              <ul className="stack stack--sm" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {favourites.map((favourite) => (
                  <li key={favourite.uuid} className="row row--between row--wrap">
                    {editing?.uuid === favourite.uuid ? (
                      <form
                        className="row row--wrap"
                        onSubmit={(event) => {
                          event.preventDefault()
                          const { label, unattended } = editing
                          const marked = unattended !== (favourite.unattended === true)
                          setEditing(null)
                          void changeFavourite(() =>
                            updateFavourite(favourite.uuid, marked ? { label, unattended } : { label }),
                          )
                        }}
                      >
                        <input
                          className="input"
                          aria-label={`Name for ${favourite.remoteId}`}
                          maxLength={80}
                          value={editing.label}
                          onChange={(event) => setEditing({ ...editing, label: event.target.value })}
                          autoFocus
                        />
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={editing.unattended}
                            onChange={(event) => setEditing({ ...editing, unattended: event.target.checked })}
                          />
                          <span>Unattended</span>
                        </label>
                        <button type="submit" className="btn btn--secondary btn--sm">
                          Save
                        </button>
                        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setEditing(null)}>
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <span className="stack stack--sm">
                        <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          {favourite.pinned ? <Pin size={12} aria-label="Pinned" /> : null}
                          {favourite.label}
                        </strong>
                        <span className="tiny muted mono">
                          {favourite.remoteId}
                          {favourite.ownComputer
                            ? ` · ${favourite.presence === 'ONLINE' ? 'Online' : 'Offline'}${favourite.deviceName ? ` · ${favourite.deviceName}` : ''}`
                            : ''}
                          {favourite.unattended ? ` · ${unattendedNote(unattended.standing(favourite.remoteId).access)}` : ''}
                        </span>
                      </span>
                    )}
                    <span className="row">
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        onClick={() => {
                          setError(null)
                          setDigits(onlyDigits(favourite.remoteId))
                          setPassword('')
                          setWay(favourite.unattended ? 'UNATTENDED' : 'ASK')
                          document.getElementById('remote-id')?.focus()
                        }}
                      >
                        Use
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        aria-label={`Rename ${favourite.label ?? favourite.remoteId}`}
                        onClick={() => 
                          setEditing({
                            uuid: favourite.uuid,
                            label: favourite.label ?? '',
                            unattended: favourite.unattended === true,
                          })
                        }
                      >
                        <Pencil size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        aria-label={favourite.pinned ? `Unpin ${favourite.label}` : `Pin ${favourite.label}`}
                        onClick={() =>
                          void changeFavourite(() => updateFavourite(favourite.uuid, { pinned: !favourite.pinned }))
                        }
                      >
                        {favourite.pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        aria-label={`Remove ${favourite.label} from saved computers`}
                        onClick={() => void changeFavourite(() => removeFavourite(favourite.uuid))}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}

/** One line for a saved computer nobody sits at. */
function unattendedNote(access: UnattendedAccessHeld | null): string {
  if (access?.state === 'ACTIVE') return `Unattended until ${formatDate(access.expiresAt)}`
  if (access?.state === 'WAITING') return 'Unattended, waiting for the owner'
  return 'Unattended, not allowed yet'
}

function onlyDigits(value: string): string {
  return value.replace(/\D/g, '').slice(0, 9)
}

function groupDigits(digits: string): string {
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ').trim()
}

/** What the API compares: twelve letters and digits, without the dashes. */
export function normalisePassword(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '')
}
