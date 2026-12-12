import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowUpRight, Monitor, Search, UserRound, UsersRound } from 'lucide-react'

import { fetchContactComputers, fetchContacts, syncRemoteContacts } from '../../services/api/remote'
import { RemoteApiError } from '../../services/api/client'
import { getAppById, resolveAppOrigin } from '../../services/appLauncher'
import type { RemoteContact, RemoteContactComputer, RemoteContactComputers, RemoteContactPage } from '../../types/remote'
import { PageHead, connectNowPath, groupedRemoteId, remoteIdDigits } from '../workspace/Workspace'

const PAGE_SIZE = 25

type Opened =
  | { id: string; state: 'loading' }
  | { id: string; state: 'error'; message: string }
  | { id: string; state: 'ready'; result: RemoteContactComputers }

/** The AICOUNTLY Contacts app, for this environment (sandbox or production). */
export function contactsAppUrl(): string {
  const app = getAppById('contacts')
  return app ? resolveAppOrigin(app) : 'https://contacts.aicountly.com'
}

/**
 * `/contacts` — the person's AICOUNTLY Contacts, in Remote.
 *
 * The contacts are the Contacts app's own: this page reads them through Remote's API and stores
 * nothing. Opening it also adds the people from recent Remote sessions to Contacts, once each.
 *
 * "Connect" shows a contact's computers only when the two people have had a session together;
 * until then it asks for the Remote ID they tell you. With exactly one of their computers online
 * it goes straight to it. Either way it is the ordinary request by Remote ID, so the person at
 * that computer is asked first. There is no "ask all their computers": that would ring every one
 * of them and leave requests waiting on the ones nobody answered.
 */
export default function ContactsPage() {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [reload, setReload] = useState(0)
  const [listing, setListing] = useState<{ contacts: RemoteContact[]; page: RemoteContactPage } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState<Opened | null>(null)

  // People from recent sessions go into Contacts when the page opens. Best effort and silent: the
  // list is shown either way, and is read again only when somebody was actually added.
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => syncRemoteContacts())
      .then(
        (result) => live && result && result.added > 0 && setReload((count) => count + 1),
        () => undefined,
      )
    return () => {
      live = false
    }
  }, [])

  // Search as the person types, a moment after they stop.
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(query.trim())
      setPage(1)
    }, 300)
    return () => clearTimeout(timer)
  }, [query])

  useEffect(() => {
    const controller = new AbortController()
    let live = true

    Promise.resolve()
      .then(() => fetchContacts({ q: search, page, perPage: PAGE_SIZE }, controller.signal))
      .then(
        (result) => {
          if (!live) return
          setListing(result)
          setError(null)
        },
        (err: unknown) => {
          if (!live || (err instanceof RemoteApiError && err.code === 'ABORTED')) return
          setListing(null)
          setError(failureText(err))
        },
      )

    return () => {
      live = false
      controller.abort()
    }
  }, [search, page, reload])

  async function connect(contact: RemoteContact) {
    setOpened({ id: contact.id, state: 'loading' })
    try {
      const result = await fetchContactComputers(contact.id)
      const available = result.computers.filter((computer) => computer.available)
      // Exactly one computer that can be asked: no need to choose.
      if (available.length === 1) {
        navigate(connectNowPath(available[0].remoteId))
        return
      }
      setOpened({ id: contact.id, state: 'ready', result })
    } catch (err) {
      setOpened({ id: contact.id, state: 'error', message: failureText(err) })
    }
  }

  const contacts = listing?.contacts ?? []
  const paging = listing?.page ?? null

  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Workspace"
        title="Contacts"
        lead="Your AICOUNTLY Contacts. People you have a Remote session with are added for you, and you can connect to their computers from here."
        aside={
          <a className="btn btn--secondary" href={contactsAppUrl()} target="_blank" rel="noopener noreferrer">
            Open AICOUNTLY Contacts <ArrowUpRight size={14} aria-hidden="true" />
          </a>
        }
      />

      <section className="card ws-table-card">
        <div className="ws-toolbar">
          <label className="ws-search">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search by name, email or phone"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Search contacts"
            />
          </label>
        </div>

        {error !== null ? (
          <div className="ws-contacts__notice" role="alert">
            <p className="empty">{error}</p>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setReload((count) => count + 1)}>
              Try again
            </button>
          </div>
        ) : listing === null ? (
          <p className="empty">Loading your contacts…</p>
        ) : contacts.length === 0 ? (
          search !== '' ? (
            <p className="empty">No contact matches “{search}”.</p>
          ) : (
            <div className="ws-contacts__notice">
              <div className="ws-emptycard">
                <UsersRound size={18} aria-hidden="true" />
                <p>
                  You have no contacts yet. Contacts are kept in the AICOUNTLY Contacts app: add people there, and
                  anyone you have a Remote session with is added for you.{' '}
                  <a className="ws-link" href={contactsAppUrl()} target="_blank" rel="noopener noreferrer">
                    Open AICOUNTLY Contacts
                  </a>
                </p>
              </div>
            </div>
          )
        ) : (
          <table className="ws-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email or phone</th>
                <th scope="col">AICOUNTLY Remote</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {contacts.map((contact) => {
                const name = nameOf(contact)
                const isOpen = opened?.id === contact.id

                return [
                  <tr key={contact.id}>
                    <td>
                      <span className="ws-table__name">
                        <span className="ws-fav__icon" aria-hidden="true">
                          <UserRound size={16} />
                        </span>
                        <span>
                          <strong>{name}</strong>
                          <small>{contact.organisationName ?? ''}</small>
                        </span>
                      </span>
                    </td>
                    <td>{[contact.emails[0], contact.phones[0]].filter(Boolean).join(' · ') || '—'}</td>
                    <td>
                      {contact.remoteUser ? (
                        <span className="ws-chip ws-chip--ok">You have connected before</span>
                      ) : (
                        <span className="ws-muted">By Remote ID</span>
                      )}
                    </td>
                    <td className="ws-table__actions">
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        disabled={isOpen && opened?.state === 'loading'}
                        aria-expanded={isOpen}
                        aria-label={`Connect to ${name}`}
                        onClick={() => void connect(contact)}
                      >
                        Connect
                      </button>
                    </td>
                  </tr>,
                  isOpen && opened ? (
                    <tr key={`${contact.id}-computers`} className="ws-contacts__open">
                      <td colSpan={4}>
                        <ContactComputers
                          name={name}
                          opened={opened}
                          onConnect={(remoteId) => navigate(connectNowPath(remoteId))}
                          onClose={() => setOpened(null)}
                        />
                      </td>
                    </tr>
                  ) : null,
                ]
              })}
            </tbody>
          </table>
        )}

        {paging && paging.totalPages > 1 ? (
          <div className="card__footer row row--between">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={paging.page <= 1}
              onClick={() => setPage(Math.max(1, paging.page - 1))}
            >
              Previous
            </button>
            <span className="tiny muted">
              Page {paging.page} of {paging.totalPages} · {paging.total} contacts
            </span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={paging.page >= paging.totalPages}
              onClick={() => setPage(paging.page + 1)}
            >
              Next
            </button>
          </div>
        ) : null}
      </section>
    </div>
  )
}

/** What "Connect" on a contact opens: their computers, or the box for the Remote ID they tell you. */
function ContactComputers({
  name,
  opened,
  onConnect,
  onClose,
}: {
  name: string
  opened: Opened
  onConnect: (remoteId: string) => void
  onClose: () => void
}) {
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

  if (computers.length === 0) {
    return (
      <div className="ws-contacts__panel">
        <div>
          <p className="ws-contacts__ask">
            {reason === 'NO_SHARED_SESSION'
              ? `Ask ${name} for their Remote ID`
              : `${name} has no computer signed in to AICOUNTLY Remote right now`}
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

  const anyAvailable = computers.some((computer) => computer.available)

  return (
    <div className="ws-contacts__panel">
      <div className="ws-contacts__pcs">
        <p className="ws-contacts__ask">
          {anyAvailable ? `Choose one of ${name}’s computers` : `None of ${name}’s computers is online right now`}
        </p>
        <ul className="ws-contacts__list">
          {computers.map((computer) => (
            <li key={computer.remoteId} className={`ws-contacts__pc${computer.available ? '' : ' ws-contacts__pc--off'}`}>
              <span className="ws-table__name">
                <span className="ws-fav__icon" aria-hidden="true">
                  <Monitor size={16} />
                </span>
                <span>
                  <strong>{computer.name}</strong>
                  <small className="ws-mono">
                    {[computer.operatingSystem, computer.remoteId].filter(Boolean).join(' · ')}
                  </small>
                </span>
              </span>
              <span className="ws-state">
                <span className={`ws-dot ${computer.available ? 'ws-dot--ok' : 'ws-dot--off'}`} aria-hidden="true" />
                {stateOf(computer)}
              </span>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={!computer.available}
                aria-label={`Connect to ${computer.name}`}
                onClick={() => onConnect(computer.remoteId)}
              >
                Connect <ArrowUpRight size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
        <p className="field__hint">The person at that computer is asked first.</p>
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

function nameOf(contact: RemoteContact): string {
  return contact.displayName || contact.emails[0] || contact.phones[0] || 'Unnamed contact'
}

function stateOf(computer: RemoteContactComputer): string {
  if (!computer.online) return 'Offline'
  return computer.acceptingRequests ? 'Online' : 'Online · not taking requests'
}

function failureText(err: unknown): string {
  if (err instanceof RemoteApiError && err.code === 'CONTACTS_UNAVAILABLE') {
    return 'Contacts could not answer just now. You are still signed in. Try again in a moment.'
  }
  return err instanceof RemoteApiError ? err.message : 'Your contacts could not be loaded. Try again in a moment.'
}
