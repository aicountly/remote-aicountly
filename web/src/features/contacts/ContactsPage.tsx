import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowUpRight, Combine, Search, UserRound, UsersRound } from 'lucide-react'

import { fetchContactComputers, fetchContacts, syncRemoteContacts } from '../../services/api/remote'
import { RemoteApiError } from '../../services/api/client'
import { getAppById, resolveAppOrigin } from '../../services/appLauncher'
import type { RemoteContact, RemoteContactPage } from '../../types/remote'
import { PageHead, connectNowPath } from '../workspace/Workspace'
import ContactCardDialog from './ContactCardDialog'
import ContactComputers, { type OpenedComputers } from './ContactComputers'
import MergeContactsDialog from './MergeContactsDialog'
import { failureText, nameOf } from './contactText'
import { useLiveTick } from '../../app/useLiveTick'

const PAGE_SIZE = 25

/** The AICountly Contacts app, for this environment (sandbox or production). */
export function contactsAppUrl(): string {
  const app = getAppById('contacts')
  return app ? resolveAppOrigin(app) : 'https://contacts.aicountly.com'
}

/**
 * `/contacts` — the person's AICountly Contacts, in Remote.
 *
 * The contacts are the Contacts app's own: this page reads them through Remote's API and stores
 * nothing. Opening it also adds the people from recent Remote sessions to Contacts, once each.
 *
 * A contact's name opens its card, which is where it is edited. Ticking two or more contacts offers
 * to merge them (the same person entered twice). Both are done in AICountly Contacts, live, through
 * Remote's API; there is no copy here to change.
 *
 * "Connect" shows a contact's computers only when the two people have had a session together;
 * until then it asks for the Remote ID they tell you. With exactly one of their computers online
 * it goes straight to it. Either way it is the ordinary request by Remote ID, so the person at
 * that computer is asked first. There is no "ask all their computers": that would ring every one
 * of them and leave requests waiting on the ones nobody answered. "See computers" on the card opens
 * the same list without going straight to anything, so that old computers can be taken off it.
 */
export default function ContactsPage() {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [reload, setReload] = useState(0)
  const [listing, setListing] = useState<{ contacts: RemoteContact[]; page: RemoteContactPage } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState<OpenedComputers | null>(null)
  const [card, setCard] = useState<RemoteContact | null>(null)
  // Ticked for merging. Kept by id with the row itself, so that a search for the second one does
  // not lose the first.
  const [ticked, setTicked] = useState<RemoteContact[]>([])
  const [merging, setMerging] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  // Whether each contact is online changes while the page is open: read again on a look and every half minute.
  const liveTick = useLiveTick()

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
  }, [search, page, reload, liveTick])

  async function connect(contact: RemoteContact, straight = true) {
    setOpened({ id: contact.id, state: 'loading' })
    try {
      const result = await fetchContactComputers(contact.id)
      const available = result.computers.filter((computer) => computer.available)
      // Exactly one computer that can be asked: no need to choose.
      if (straight && available.length === 1) {
        navigate(connectNowPath(available[0].remoteId))
        return
      }
      setOpened({ id: contact.id, state: 'ready', result })
    } catch (err) {
      setOpened({ id: contact.id, state: 'error', message: failureText(err) })
    }
  }

  function tick(contact: RemoteContact, on: boolean) {
    setTicked((list) => [...list.filter((entry) => entry.id !== contact.id), ...(on ? [contact] : [])])
  }

  const contacts = listing?.contacts ?? []
  const paging = listing?.page ?? null

  return (
    <div className="ws-page">
      <PageHead
        eyebrow="Workspace"
        title="Contacts"
        lead="Your AICountly Contacts. People you have a Remote session with are added for you, and you can connect to their computers from here. Open a contact to change it, or tick the same person entered twice to merge them."
        aside={
          <a className="btn btn--secondary" href={contactsAppUrl()} target="_blank" rel="noopener noreferrer">
            Open AICountly Contacts <ArrowUpRight size={14} aria-hidden="true" />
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
          {ticked.length > 0 ? (
            <div className="ws-contacts__merge">
              <span className="tiny muted">{ticked.length} ticked</span>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={ticked.length < 2}
                title={ticked.length < 2 ? 'Tick at least two contacts to merge them' : undefined}
                onClick={() => setMerging(true)}
              >
                <Combine size={14} aria-hidden="true" /> Merge ticked contacts
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setTicked([])}>
                Clear
              </button>
            </div>
          ) : null}
        </div>

        {notice !== null ? (
          <p className="ws-contacts__done" role="status">
            {notice}
          </p>
        ) : null}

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
                  You have no contacts yet. Contacts are kept in the AICountly Contacts app: add people there, and
                  anyone you have a Remote session with is added for you.{' '}
                  <a className="ws-link" href={contactsAppUrl()} target="_blank" rel="noopener noreferrer">
                    Open AICountly Contacts
                  </a>
                </p>
              </div>
            </div>
          )
        ) : (
          <table className="ws-table">
            <thead>
              <tr>
                <th scope="col" className="ws-contacts__tick">
                  <span className="sr-only">Tick to merge</span>
                </th>
                <th scope="col">Name</th>
                <th scope="col">Email or phone</th>
                <th scope="col">AICountly Remote</th>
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
                    <td className="ws-contacts__tick">
                      <input
                        type="checkbox"
                        aria-label={`Tick ${name} to merge`}
                        checked={ticked.some((entry) => entry.id === contact.id)}
                        onChange={(event) => tick(contact, event.target.checked)}
                      />
                    </td>
                    <td>
                      <span className="ws-table__name">
                        <span className="ws-fav__icon" aria-hidden="true">
                          <UserRound size={16} />
                        </span>
                        <span>
                          <button
                            type="button"
                            className="ws-contacts__name"
                            aria-haspopup="dialog"
                            title="Open this contact"
                            onClick={() => setCard(contact)}
                          >
                            <strong>{name}</strong>
                          </button>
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
                      <td colSpan={5}>
                        <ContactComputers
                          name={name}
                          opened={opened}
                          onConnect={(remoteId) => navigate(connectNowPath(remoteId))}
                          onChanged={(result) => setOpened({ id: contact.id, state: 'ready', result })}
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

      {card ? (
        <ContactCardDialog
          key={card.id}
          contact={card}
          appUrl={contactsAppUrl()}
          onClose={() => setCard(null)}
          onSaved={(saved) => {
            setNotice(`${nameOf(saved)} was saved to AICountly Contacts.`)
            setTicked((list) => list.map((entry) => (entry.id === saved.id ? { ...entry, ...saved } : entry)))
            setReload((count) => count + 1)
          }}
          onConnect={() => {
            setCard(null)
            void connect(card)
          }}
          onComputers={() => {
            setCard(null)
            void connect(card, false)
          }}
        />
      ) : null}

      {merging && ticked.length > 0 ? (
        <MergeContactsDialog
          contacts={ticked}
          onClose={() => setMerging(false)}
          onMerged={(mergedId) => {
            setTicked((list) => list.filter((entry) => entry.id !== mergedId))
            setOpened((current) => (current?.id === mergedId ? null : current))
            setReload((count) => count + 1)
          }}
          onDone={(kept, count) => {
            setMerging(false)
            setTicked([])
            setNotice(
              count === 1
                ? `1 contact was merged into ${nameOf(kept)} in AICountly Contacts.`
                : `${count} contacts were merged into ${nameOf(kept)} in AICountly Contacts.`,
            )
          }}
        />
      ) : null}
    </div>
  )
}
