import { RemoteApiError } from '../../services/api/client'
import type { RemoteContact, RemoteContactComputer } from '../../types/remote'

/** What a contact is called on the page: its name, else the first thing known about it. */
export function nameOf(contact: Pick<RemoteContact, 'displayName' | 'emails' | 'phones'>): string {
  return contact.displayName || contact.emails[0] || contact.phones[0] || 'Unnamed contact'
}

export function stateOf(computer: RemoteContactComputer): string {
  if (!computer.online) return 'Offline'
  return computer.acceptingRequests ? 'Online' : 'Online · not taking requests'
}

/**
 * What to say when a call about contacts failed. Contacts not answering is never a sign-out, and the
 * page says so; anything else is the API's own plain sentence.
 */
export function failureText(err: unknown, fallback = 'Your contacts could not be loaded. Try again in a moment.'): string {
  if (err instanceof RemoteApiError && err.code === 'CONTACTS_UNAVAILABLE') {
    return 'Contacts could not answer just now. You are still signed in. Try again in a moment.'
  }
  return err instanceof RemoteApiError ? err.message : fallback
}
