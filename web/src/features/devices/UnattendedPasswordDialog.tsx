import { useState } from 'react'

import Modal from '../../components/ui/Modal'
import RestrictionNotice from '../../components/ui/RestrictionNotice'
import { RemoteApiError } from '../../services/api/client'
import { removeUnattendedPassword, setUnattendedPassword } from '../../services/api/remote'
import type { RemoteDevice } from '../../types/remote'

/** The API refuses anything shorter; said here so nobody has to find out by trying. */
const MIN_LENGTH = 10

/**
 * Set, change or remove a computer's unattended password: the one that lets
 * somebody else connect with nobody there.
 *
 * It says who gets in and what they can do before it is set, because nobody
 * will be at the computer to refuse. The dialog stays open on a refusal with
 * what was typed, and the password is kept nowhere but the box.
 */
export default function UnattendedPasswordDialog({
  device,
  onClose,
  onSaved,
}: {
  device: RemoteDevice
  onClose: () => void
  onSaved: () => void
}) {
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<RemoteApiError | null>(null)

  const exists = Boolean(device.unattendedPasswordSetAt)
  const differs = again !== '' && again !== password
  const ready = password.length >= MIN_LENGTH && again === password

  async function run(action: () => Promise<unknown>) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await action()
      onSaved()
    } catch (err) {
      setError(err instanceof RemoteApiError ? err : new RemoteApiError('UNKNOWN', 'That could not be saved.', 0))
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      title={exists ? 'Change the unattended password' : 'Set an unattended password'}
      onClose={onClose}
      footer={
        <>
          {exists ? (
            <button
              type="button"
              className="btn btn--danger"
              disabled={busy}
              onClick={() => void run(() => removeUnattendedPassword(device.uuid))}
            >
              Remove password
            </button>
          ) : null}
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="unattended-password-form" className="btn btn--primary" disabled={busy || !ready}>
            {busy ? 'Saving…' : 'Save password'}
          </button>
        </>
      }
    >
      <form
        id="unattended-password-form"
        className="stack"
        onSubmit={(event) => {
          event.preventDefault()
          if (ready) void run(() => setUnattendedPassword(device.uuid, password))
        }}
      >
        {error ? <RestrictionNotice error={error} /> : null}
        <p>
          {device.companyId === null ? 'Anybody' : 'A colleague allowed to use unattended access'} who has this password
          and the Remote ID of <strong>{device.deviceName}</strong> can connect when nobody is there, see its screen and
          use its mouse and keyboard. Nobody has to accept.
        </p>
        <ul className="bullets">
          <li>Give it only to people you trust with this computer. You cannot see it again after saving it.</li>
          <li>They need two-step verification on their own AICountly account.</li>
          <li>
            If you allowed unattended connections to answer administrator prompts and the lock screen in this
            computer’s settings, they can do that too.
          </li>
          <li>Turning off unattended access, or “Stop all incoming access” on the computer, removes the password.</li>
        </ul>
        <div className="field">
          <label className="field__label" htmlFor="unattended-password-new">
            New password
          </label>
          <input
            id="unattended-password-new"
            className="input"
            type="password"
            autoComplete="new-password"
            maxLength={128}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            aria-describedby="unattended-password-hint"
            autoFocus
          />
          <p id="unattended-password-hint" className="field__hint">
            At least {MIN_LENGTH} characters. Capital and small letters are different.
          </p>
        </div>
        <div className="field">
          <label className="field__label" htmlFor="unattended-password-again">
            Type it again
          </label>
          <input
            id="unattended-password-again"
            className="input"
            type="password"
            autoComplete="new-password"
            maxLength={128}
            value={again}
            onChange={(event) => setAgain(event.target.value)}
          />
          {differs ? (
            <p className="field__error" role="alert">
              The two passwords are not the same.
            </p>
          ) : null}
        </div>
      </form>
    </Modal>
  )
}
