import { useEffect } from 'react'

import { syncRemoteContacts } from '../../services/api/remote'

/** Long enough for the other person's side to have joined as well. */
const AFTER_START_MS = 5000

/**
 * Once a session has started, the other signed-in person in it goes into this person's AICOUNTLY
 * Contacts (the API adds each person once; see `POST /contacts/sync`). Best effort and silent: a
 * session never waits on it, and the Contacts page does the same when it opens.
 *
 * @param started the session has started and this person is signed in (never a guest)
 */
export function useContactsSyncAfterSession(started: boolean): void {
  useEffect(() => {
    if (!started) return

    const timer = setTimeout(() => {
      Promise.resolve()
        .then(() => syncRemoteContacts())
        .catch(() => undefined)
    }, AFTER_START_MS)

    return () => clearTimeout(timer)
  }, [started])
}
