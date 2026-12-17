/**
 * Who is signed in, in the top right of every page: their photo (or initials) and name, and
 * behind it their registered e-mail, mobile, Cust ID, a way to their profile in Manage, and
 * Sign out.
 *
 * The details come from the server through this computer's own credential
 * (`GET /devices/me/owner`): the person the computer is registered to. The mobile arrives
 * already masked, as in every AICountly account menu. Nothing here is typed or kept by the app.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, ExternalLink, LogOut, UserCog } from 'lucide-react'
import * as bridge from '../services/tauri'
import type { AccountCard } from '../types/agent'

/**
 * How long to wait before asking again after a failed read: soon at first, then less often.
 *
 * Remote 2.3.0. The window knows the computer is registered as soon as it opens, but the device
 * credential this call needs arrives a moment later, from the connection loop. 2.2.x asked once,
 * at that moment, and kept the failure: the menu then said "could not be loaded" until the next
 * sign-in. Now a failed read is asked again until it succeeds.
 */
export const ACCOUNT_RETRY_MS = [2_000, 5_000, 10_000, 30_000, 60_000] as const

export interface OwnerAccountState {
  account: AccountCard | null
  /** True until the first answer or failure. Not set again while retrying. */
  loading: boolean
  /** Ask again now (the menu does when it is opened with nothing to show). */
  retry: () => void
}

/** The owner's account card: read when enabled, again whenever `reloadKey` changes, and after a failure until it succeeds. */
export function useOwnerAccount(enabled: boolean, reloadKey: unknown): OwnerAccountState {
  const [account, setAccount] = useState<AccountCard | null>(null)
  const [loading, setLoading] = useState(enabled)
  const [attempt, setAttempt] = useState(0)
  const failures = useRef(0)
  const known = useRef(false)

  const retry = useCallback(() => setAttempt((count) => count + 1), [])

  // A new reason to read (enabled, signed in again, back online) starts the backoff over.
  useEffect(() => {
    failures.current = 0
  }, [enabled, reloadKey])

  useEffect(() => {
    if (!enabled) {
      known.current = false
      setAccount(null)
      setLoading(false)
      return
    }

    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    // Newly enabled with nothing known yet: say it is loading, not that it failed.
    if (failures.current === 0 && !known.current) setLoading(true)

    bridge.ownerAccount().then(
      (answer) => {
        if (!current) return
        failures.current = 0
        known.current = true
        setAccount(answer.owner ?? null)
        setLoading(false)
      },
      // Not knowing who is no reason to show an error: the menu says less, and asks again.
      () => {
        if (!current) return
        setLoading(false)
        const wait = ACCOUNT_RETRY_MS[Math.min(failures.current, ACCOUNT_RETRY_MS.length - 1)]
        failures.current += 1
        timer = setTimeout(() => setAttempt((count) => count + 1), wait)
      },
    )

    return () => {
      current = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [enabled, reloadKey, attempt])

  return { account, loading, retry }
}

/** First letters of up to two words; from the e-mail when there is no name. */
export function initialsOf(text: string): string {
  return text
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word.charAt(0).toUpperCase())
    .join('')
}

function Avatar({ account, size }: { account: AccountCard | null; size: 'small' | 'large' }) {
  const photo = account?.photo ? `data:${account.photo.contentType};base64,${account.photo.base64}` : null
  const initials = initialsOf(account?.name || account?.email || '')

  return (
    <span className={`ws-me__avatar ws-me__avatar--${size}`} aria-hidden="true">
      {photo ? <img src={photo} alt="" draggable={false} /> : initials || '?'}
    </span>
  )
}

interface AccountMenuProps {
  account: AccountCard | null
  /** The first read has not answered yet. */
  loading?: boolean
  /** Ask the server again; called when the menu opens with no details to show. */
  onRetry?: () => void
  /** Absent once the app is signed out of the workspace: nothing left to sign out of. */
  onSignOut?: () => void
  busy: boolean
  /** The portal's pages are a native layer over the window, so they step aside while this is open. */
  onOpenChange?: (open: boolean) => void
}

export function AccountMenu({ account, loading = false, onRetry, onSignOut, busy, onOpenChange }: AccountMenuProps) {
  const [open, setOpen] = useState(false)
  const [profileError, setProfileError] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const menuId = useId()

  const set = useCallback(
    (next: boolean) => {
      setOpen(next)
      onOpenChange?.(next)
    },
    [onOpenChange],
  )

  useEffect(() => {
    if (!open) return

    const outside = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) set(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') set(false)
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', escape)

    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open, set])

  const name = account?.name || account?.email || 'Your account'
  const firstName = account?.name ? account.name.split(/\s+/)[0] : null

  return (
    <div className="ws-me" ref={root}>
      <button
        type="button"
        className="ws-me__button"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Account: ${name}`}
        title={name}
        onClick={() => {
          if (!open && account === null && !loading) onRetry?.()
          set(!open)
        }}
      >
        <Avatar account={account} size="small" />
        {firstName ? <span className="ws-me__name">{firstName}</span> : null}
        <ChevronDown size={14} aria-hidden="true" />
      </button>

      {open ? (
        <div className="ws-me__menu" id={menuId} role="group" aria-label="Your account">
          <div className="ws-me__who">
            <Avatar account={account} size="large" />
            <div className="ws-me__lines">
              {account ? (
                <>
                  {account.name ? <strong className="ws-me__full">{account.name}</strong> : null}
                  {account.email ? <span title={account.email}>{account.email}</span> : null}
                  {account.mobileMasked ? <span>{account.mobileMasked}</span> : null}
                  <span>
                    Cust ID: <span className="ws-me__id">{account.custId}</span>
                  </span>
                </>
              ) : loading ? (
                <span>Loading your account details…</span>
              ) : (
                <span>Your account details could not be loaded right now. Trying again…</span>
              )}
            </div>
          </div>

          <button
            type="button"
            className="ws-me__item"
            onClick={() => {
              setProfileError(null)
              bridge.openManageProfile().then(
                () => set(false),
                (caught) => setProfileError(bridge.describeError(caught, 'Your profile could not be opened in the browser.')),
              )
            }}
          >
            <UserCog size={16} aria-hidden="true" />
            <span>Manage profile</span>
            <ExternalLink size={13} aria-hidden="true" className="ws-me__out" />
          </button>
          {profileError ? <p className="ws-me__error">{profileError}</p> : null}

          {onSignOut ? (
            <button
              type="button"
              className="ws-me__item ws-me__item--out"
              disabled={busy}
              title="Sign out of this app only. This computer stays registered, and unattended access is unchanged."
              onClick={() => {
                set(false)
                onSignOut()
              }}
            >
              <LogOut size={16} aria-hidden="true" />
              <span>Sign out</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
