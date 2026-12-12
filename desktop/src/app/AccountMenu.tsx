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

/** The owner's account card, read once and again whenever `reloadKey` changes. */
export function useOwnerAccount(enabled: boolean, reloadKey: unknown): AccountCard | null {
  const [account, setAccount] = useState<AccountCard | null>(null)

  useEffect(() => {
    if (!enabled) {
      setAccount(null)
      return
    }

    let current = true
    bridge.ownerAccount().then(
      (answer) => {
        if (current) setAccount(answer.owner ?? null)
      },
      // Not knowing who is no reason to show an error: the menu says less.
      () => undefined,
    )

    return () => {
      current = false
    }
  }, [enabled, reloadKey])

  return account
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
  /** Absent once the app is signed out of the workspace: nothing left to sign out of. */
  onSignOut?: () => void
  busy: boolean
  /** The portal's pages are a native layer over the window, so they step aside while this is open. */
  onOpenChange?: (open: boolean) => void
}

export function AccountMenu({ account, onSignOut, busy, onOpenChange }: AccountMenuProps) {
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
        onClick={() => set(!open)}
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
              ) : (
                <span>Your account details could not be loaded right now.</span>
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
