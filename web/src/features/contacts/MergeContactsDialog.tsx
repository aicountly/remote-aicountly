import { useState } from 'react'

import Modal from '../../components/ui/Modal'
import { mergeContacts } from '../../services/api/remote'
import type { RemoteContact } from '../../types/remote'
import { failureText, nameOf } from './contactText'

/**
 * Merge the ticked contacts into one, in AICountly Contacts.
 *
 * The person chooses which one stays; each of the others is merged into it, one request at a time,
 * so that a refusal half way is reported against the contact it was about and the ones already
 * merged are not asked for again.
 */
export default function MergeContactsDialog({
  contacts,
  onClose,
  onMerged,
  onDone,
}: {
  contacts: RemoteContact[]
  onClose: () => void
  /** Each contact that went, as it goes: the page drops it from what is ticked and reads the list again. */
  onMerged: (mergedId: string) => void
  onDone: (kept: RemoteContact, count: number) => void
}) {
  const [keepId, setKeepId] = useState(contacts[0]?.id ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const keep = contacts.find((contact) => contact.id === keepId) ?? contacts[0]
  const others = contacts.filter((contact) => contact.id !== keep?.id)

  async function merge() {
    if (!keep || others.length === 0 || busy) return

    setBusy(true)
    setError(null)
    let done = 0
    try {
      for (const other of others) {
        await mergeContacts(keep.id, other.id)
        done += 1
        onMerged(other.id)
      }
      onDone(keep, done)
    } catch (err) {
      const reason = failureText(err, 'The contacts could not be merged. Try again in a moment.')
      setError(done > 0 ? `${done} of ${others.length} merged, then: ${reason}` : reason)
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      title="Merge contacts"
      description="Choose the contact to keep. What the others hold is added to it in AICountly Contacts, and they leave your list."
      onClose={onClose}
      dismissible={!busy}
      footer={
        <div className="row row--between">
          <button type="button" className="btn btn--ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={busy || others.length === 0} onClick={() => void merge()}>
            {busy ? 'Merging…' : `Merge ${contacts.length} contacts`}
          </button>
        </div>
      }
    >
      {error !== null ? (
        <div className="ws-contacts__alert" role="alert">
          <p>{error}</p>
        </div>
      ) : null}

      <fieldset className="ws-contacts__keep" disabled={busy}>
        <legend className="field__label">Keep</legend>
        {contacts.map((contact) => {
          const details = [contact.organisationName, ...contact.emails, ...contact.phones].filter(Boolean).join(' · ')

          return (
            <label key={contact.id} className="checkbox-row">
              <input type="radio" name="keep-contact" checked={contact.id === keep?.id} onChange={() => setKeepId(contact.id)} />
              <span>
                {nameOf(contact)}
                <span className="checkbox-row__hint">{details || 'No email or phone'}</span>
              </span>
            </label>
          )
        })}
      </fieldset>
    </Modal>
  )
}
