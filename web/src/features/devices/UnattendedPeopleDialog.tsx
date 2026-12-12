import { useCallback, useEffect, useState } from 'react'

import Modal from '../../components/ui/Modal'
import RestrictionNotice from '../../components/ui/RestrictionNotice'
import TwoStepSetupLink from '../twoStep/TwoStepSetupLink'
import { RemoteApiError } from '../../services/api/client'
import {
  acceptUnattendedRequest,
  declineUnattendedRequest,
  fetchUnattendedPeople,
  removeUnattendedPerson,
} from '../../services/api/remote'
import { formatDate, formatRelative } from '../../utils/format'
import type { RemoteDevice, UnattendedPerson } from '../../types/remote'

/**
 * Who can reach one computer with nobody at it: requests to accept or decline,
 * and the people accepted, each with the day it runs out and a way to end it.
 *
 * Accepting says who is asking, as their AICOUNTLY account has it, and what
 * they will be able to do, and takes a second press: nobody will be at the
 * computer to refuse later. Ending takes one.
 */
export default function UnattendedPeopleDialog({
  device,
  onClose,
  onChanged,
}: {
  device: RemoteDevice
  onClose: () => void
  onChanged: () => void
}) {
  const [people, setPeople] = useState<UnattendedPerson[] | null>(null)
  const [accepting, setAccepting] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<RemoteApiError | null>(null)

  const run = useCallback(async (action: () => Promise<{ people: UnattendedPerson[] }>): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      const { people: list } = await action()
      setPeople(list)
      setAccepting(null)
      return true
    } catch (err) {
      setError(err instanceof RemoteApiError ? err : new RemoteApiError('UNKNOWN', 'That could not be done.', 0))
      return false
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    void run(() => fetchUnattendedPeople(device.uuid))
  }, [run, device.uuid])

  async function change(action: () => Promise<{ people: UnattendedPerson[] }>) {
    if (await run(action)) onChanged()
  }

  const waiting = people?.filter((person) => person.waiting) ?? []
  const allowed = people?.filter((person) => person.active) ?? []
  const who = (person: UnattendedPerson) => (
    <span className="stack stack--sm">
      <strong>{person.name}</strong>
      {person.email ? <span className="tiny muted">{person.email}</span> : null}
    </span>
  )

  return (
    <Modal
      open
      title={`Unattended access to ${device.deviceName}`}
      onClose={onClose}
      footer={
        <button type="button" className="btn btn--secondary" onClick={onClose}>
          Close
        </button>
      }
    >
      <div className="stack">
        {error ? (
          <RestrictionNotice error={error} action={error.code === 'TWO_STEP_SETUP_REQUIRED' ? <TwoStepSetupLink /> : undefined} />
        ) : null}

        {people === null ? (
          error ? null : <p className="muted">Loading…</p>
        ) : (
          <>
            <section className="stack stack--sm" aria-label="Waiting for your answer">
              <h3>Waiting for your answer</h3>
              {waiting.length === 0 ? (
                <p className="muted">
                  Nobody. Somebody who wants to connect when nobody is there enters this computer’s Remote ID
                  {device.remoteId ? <strong className="mono"> {device.remoteId}</strong> : null} under Connect and presses “Ask
                  for unattended access”.
                </p>
              ) : (
                <ul className="stack stack--sm" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                  {waiting.map((person) => (
                    <li key={person.uuid} className="stack stack--sm">
                      <div className="row row--between row--wrap">
                        {who(person)}
                        {accepting === person.uuid ? null : (
                          <span className="row">
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              disabled={busy}
                              aria-label={`Decline ${person.name}`}
                              onClick={() => void change(() => declineUnattendedRequest(device.uuid, person.uuid))}
                            >
                              Decline
                            </button>
                            <button
                              type="button"
                              className="btn btn--primary btn--sm"
                              disabled={busy}
                              aria-label={`Accept ${person.name}`}
                              onClick={() => setAccepting(person.uuid)}
                            >
                              Accept
                            </button>
                          </span>
                        )}
                      </div>
                      <p className="tiny muted">
                        {person.acceptedAt ? 'Asked to renew' : 'Asked'} {formatRelative(person.requestedAt)}.
                      </p>
                      {accepting === person.uuid ? (
                        <div className="notice notice--warning">
                          <p className="notice__title">Let {person.name} in for 90 days?</p>
                          <p className="notice__body">
                            They can connect when nobody is there, see the screen and use the mouse and keyboard, and nobody
                            has to accept. If unattended connections may answer administrator prompts and the lock screen on
                            this computer, they can do that too. Accept only somebody you know and expected to ask.
                          </p>
                          <p className="row row--wrap">
                            <button
                              type="button"
                              className="btn btn--primary btn--sm"
                              disabled={busy}
                              onClick={() => void change(() => acceptUnattendedRequest(device.uuid, person.uuid))}
                            >
                              {busy ? 'Saving…' : 'Yes, allow for 90 days'}
                            </button>
                            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAccepting(null)}>
                              Go back
                            </button>
                          </p>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="stack stack--sm" aria-label="Can connect now">
              <h3>Can connect now</h3>
              {allowed.length === 0 ? (
                <p className="muted">
                  {device.companyId === null ? 'Only you.' : 'Only colleagues your organisation allows to connect unattended.'}
                </p>
              ) : (
                <ul className="stack stack--sm" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                  {allowed.map((person) => (
                    <li key={person.uuid} className="row row--between row--wrap">
                      <span className="stack stack--sm">
                        {who(person)}
                        <span className="tiny muted">
                          Until {formatDate(person.expiresAt)} ·{' '}
                          {person.lastUsedAt ? `last connected ${formatRelative(person.lastUsedAt)}` : 'has not connected yet'}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        disabled={busy}
                        aria-label={`End the access of ${person.name}`}
                        onClick={() => void change(() => removeUnattendedPerson(device.uuid, person.uuid))}
                      >
                        End access
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <p className="tiny muted">
                Each is for one person on the computer they asked from, and needs their own two-step verification. Ending it
                stops new connections, not one that is open now. Turning unattended access off ends all of them.
              </p>
            </section>
          </>
        )}
      </div>
    </Modal>
  )
}
