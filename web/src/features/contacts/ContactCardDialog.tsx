import { useEffect, useState } from 'react'
import { ArrowUpRight, Pencil } from 'lucide-react'

import Modal from '../../components/ui/Modal'
import { fetchContactCard, updateContact } from '../../services/api/remote'
import { RemoteApiError } from '../../services/api/client'
import type { RemoteContact, RemoteContactCard, RemoteContactChange } from '../../types/remote'
import { failureText, nameOf } from './contactText'

interface Form {
  displayName: string
  organisationName: string
  emails: string
  phones: string
  note: string
}

type FieldName = keyof Form

const FIELD_LABELS: Record<FieldName, string> = {
  displayName: 'Name',
  organisationName: 'Organisation',
  emails: 'Email addresses',
  phones: 'Phone numbers',
  note: 'Note',
}

/**
 * A contact's card: who they are, and where the contact is changed.
 *
 * The row it was opened from is shown at once and the card is read again from AICountly Contacts,
 * because an edit must start from what Contacts holds now. Saving sends only what was changed, to
 * Contacts, live; Remote keeps no copy of a contact to change.
 */
export default function ContactCardDialog({
  contact,
  appUrl,
  onClose,
  onSaved,
  onConnect,
  onComputers,
}: {
  contact: RemoteContact
  appUrl: string
  onClose: () => void
  onSaved: (card: RemoteContactCard) => void
  onConnect: () => void
  onComputers: () => void
}) {
  const [card, setCard] = useState<RemoteContactCard | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [form, setForm] = useState<Form | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<{ message: string; fields: Partial<Record<FieldName, string>>; stale: boolean } | null>(null)

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => fetchContactCard(contact.id))
      .then(
        (result) => {
          if (!live) return
          setCard(result.contact)
          setLoadError(null)
        },
        (err: unknown) => live && setLoadError(failureText(err, 'This contact could not be read. Try again in a moment.')),
      )
    return () => {
      live = false
    }
  }, [contact.id, attempt])

  const shown = card ?? contact
  const name = nameOf(shown)

  function readAgain() {
    setForm(null)
    setSaveError(null)
    setCard(null)
    setLoadError(null)
    setAttempt((count) => count + 1)
  }

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!card || !form || saving) return

    const change = changeOf(card, form)
    if (Object.keys(change).length === 0) {
      setForm(null)
      return
    }
    if (card.version !== null) change.expectedVersion = card.version

    setSaving(true)
    setSaveError(null)
    try {
      const result = await updateContact(card.id, change)
      setCard(result.contact)
      setForm(null)
      onSaved(result.contact)
    } catch (err) {
      setSaveError({
        message: failureText(err, 'The change could not be saved. Try again in a moment.'),
        fields: err instanceof RemoteApiError ? fieldProblems(err.details.fields) : {},
        stale: err instanceof RemoteApiError && (err.code === 'CONTACT_CHANGED' || err.code === 'CONTACT_MERGED'),
      })
    } finally {
      setSaving(false)
    }
  }

  if (form) {
    const field = (key: FieldName, control: React.ReactNode, hint?: string) => (
      <div className="field">
        <label className="field__label" htmlFor={`contact-${key}`}>
          {FIELD_LABELS[key]}
        </label>
        {control}
        {saveError?.fields[key] ? (
          <p className="field__error">{saveError.fields[key]}</p>
        ) : hint ? (
          <p className="field__hint">{hint}</p>
        ) : null}
      </div>
    )
    const set = (key: FieldName) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm({ ...form, [key]: event.target.value })

    return (
      <Modal open title={`Edit ${name}`} description="Saved to AICountly Contacts straight away." onClose={onClose} dismissible={!saving}>
        <form className="stack" onSubmit={save} noValidate>
          {saveError ? (
            <div className="ws-contacts__alert" role="alert">
              <p>{saveError.message}</p>
              {saveError.stale ? (
                <button type="button" className="btn btn--secondary btn--sm" onClick={readAgain}>
                  Open it again
                </button>
              ) : null}
            </div>
          ) : null}

          {field(
            'displayName',
            <input id="contact-displayName" className="input" maxLength={200} value={form.displayName} onChange={set('displayName')} />,
          )}
          {field(
            'organisationName',
            <input id="contact-organisationName" className="input" maxLength={200} value={form.organisationName} onChange={set('organisationName')} />,
          )}
          {field(
            'emails',
            <textarea id="contact-emails" className="textarea" rows={2} value={form.emails} onChange={set('emails')} />,
            'One on each line.',
          )}
          {field(
            'phones',
            <textarea id="contact-phones" className="textarea" rows={2} value={form.phones} onChange={set('phones')} />,
            'One on each line, with the country code, like +91 98200 00000.',
          )}
          {field('note', <textarea id="contact-note" className="textarea" rows={3} value={form.note} onChange={set('note')} />)}

          <div className="row row--between">
            <button type="button" className="btn btn--ghost" disabled={saving} onClick={() => (setForm(null), setSaveError(null))}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={saving || form.displayName.trim() === ''}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      </Modal>
    )
  }

  return (
    <Modal
      open
      title={name}
      description={shown.organisationName ?? undefined}
      onClose={onClose}
      footer={
        <div className="row row--between row--wrap">
          <a className="ws-link" href={appUrl} target="_blank" rel="noopener noreferrer">
            Open AICountly Contacts
          </a>
          <span className="row">
            <button type="button" className="btn btn--secondary" onClick={onComputers}>
              See computers
            </button>
            <button type="button" className="btn btn--secondary" onClick={onConnect}>
              Connect <ArrowUpRight size={14} aria-hidden="true" />
            </button>
            <button type="button" className="btn btn--primary" disabled={card === null} onClick={() => card && setForm(formOf(card))}>
              <Pencil size={14} aria-hidden="true" /> Edit
            </button>
          </span>
        </div>
      }
    >
      <dl className="ws-contacts__card">
        <dt>Email</dt>
        <dd>{shown.emails.length > 0 ? shown.emails.map((email) => <span key={email}>{email}</span>) : '—'}</dd>
        <dt>Phone</dt>
        <dd>{shown.phones.length > 0 ? shown.phones.map((phone) => <span key={phone}>{phone}</span>) : '—'}</dd>
        <dt>AICountly Remote</dt>
        <dd>
          {shown.remoteUser
            ? 'You have connected before. Their computers are listed when you connect.'
            : 'Connect with the Remote ID they tell you.'}
        </dd>
        {card?.note ? (
          <>
            <dt>Note</dt>
            <dd className="ws-contacts__note">{card.note}</dd>
          </>
        ) : null}
      </dl>

      {loadError !== null ? (
        <div className="ws-contacts__alert" role="alert">
          <p>{loadError}</p>
          <button type="button" className="btn btn--secondary btn--sm" onClick={readAgain}>
            Try again
          </button>
        </div>
      ) : card === null ? (
        <p className="tiny muted">Reading this contact from AICountly Contacts…</p>
      ) : null}
    </Modal>
  )
}

function formOf(card: RemoteContactCard): Form {
  return {
    displayName: card.displayName,
    organisationName: card.organisationName ?? '',
    emails: card.emails.join('\n'),
    phones: card.phones.join('\n'),
    note: card.note ?? '',
  }
}

function lines(text: string): string[] {
  return [...new Set(text.split(/[\n,;]+/).map((line) => line.trim()).filter((line) => line !== ''))]
}

/** Only what the person changed: a box left as it was is not sent, so it cannot overwrite anything. */
function changeOf(card: RemoteContactCard, form: Form): RemoteContactChange {
  const change: RemoteContactChange = {}

  const displayName = form.displayName.trim()
  if (displayName !== card.displayName) change.displayName = displayName

  const organisation = form.organisationName.trim()
  if (organisation !== (card.organisationName ?? '')) change.organisationName = organisation === '' ? null : organisation

  const emails = lines(form.emails)
  if (emails.join('\n') !== card.emails.join('\n')) change.emails = emails

  const phones = lines(form.phones)
  if (phones.join('\n') !== card.phones.join('\n')) change.phones = phones

  const note = form.note.trim()
  if (note !== (card.note ?? '')) change.note = note === '' ? null : note

  return change
}

/** The API's `details.fields`, by box. A bare code from Contacts ("invalid") becomes a sentence. */
function fieldProblems(fields: unknown): Partial<Record<FieldName, string>> {
  const out: Partial<Record<FieldName, string>> = {}
  if (typeof fields !== 'object' || fields === null) return out

  for (const [key, problem] of Object.entries(fields as Record<string, unknown>)) {
    if (!(key in FIELD_LABELS) || typeof problem !== 'string') continue
    out[key as FieldName] = problem.includes(' ') ? problem : 'AICountly Contacts did not accept this. Check it and try again.'
  }
  return out
}
