/**
 * The keys of the unattended access this browser (or the desktop app) asked
 * for (docs/remote-2.0/CONTRACTS.md, "Unattended access for somebody else").
 *
 * The server makes a key when the access is asked for and tells it once, so
 * the access belongs to the computer that asked and not to the whole account.
 * It opens nothing by itself: the server also wants the account it was given
 * to, signed in, with its two-step verification passed. That is why signing
 * out leaves it here. For anybody else on this computer it is no use.
 */

const STORAGE_KEY = 'remote:unattendedKeys'

function read(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}')
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, string>) : {}
  } catch {
    return {}
  }
}

function write(keys: Record<string, string>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(keys))
  } catch {
    /* private mode or full: the access has to be asked for again */
  }
}

/** The key of one access, by its uuid, or null when it was asked for somewhere else. */
export function unattendedKey(accessUuid: string): string | null {
  const key = read()[accessUuid]
  return typeof key === 'string' && key !== '' ? key : null
}

export function keepUnattendedKey(accessUuid: string, key: string): void {
  write({ ...read(), [accessUuid]: key })
}

export function dropUnattendedKey(accessUuid: string): void {
  const keys = read()
  delete keys[accessUuid]
  write(keys)
}
