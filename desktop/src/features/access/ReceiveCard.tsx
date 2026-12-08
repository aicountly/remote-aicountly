/**
 * Remote 2.0 — "Allow remote access": this computer's Remote ID and temporary
 * password, ready in one glance (handoff CLAUDE-PROMPT.md §3.2).
 *
 * Everything shown is real: the ID and the password's state come from the
 * server through `GET /devices/me`; the password itself is fetched only for
 * an explicit Reveal or Copy and is hidden again after a short while. Nothing
 * here starts a session — the ID lets somebody *ask*, and the answer is given
 * in the incoming request dialog.
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowDownLeft, Copy, Eye, EyeOff, RefreshCw, Share2, ShieldOff } from 'lucide-react'

import * as bridge from '../../services/tauri'
import type { AgentState, RevealedPassword } from '../../types/agent'
import './access.css'

/** How long a revealed password stays on screen. */
const REVEAL_SECONDS = 30

export interface ReceiveCardProps {
  state: AgentState
  /** Whether this computer can show its screen at all (no capture, no hosting). */
  canHost: boolean
  /** Whether screen capture needs an operating-system permission first. */
  needsPermission: boolean
  onOpenPermissions: () => void
  onStateChange: (state: AgentState) => void
}

/** The invitation a person pastes into a chat: the ID and how to use it, never a password. */
export function invitationText(remoteId: string): string {
  return [
    'Connect to my computer with AICountly Remote.',
    `Remote ID: ${remoteId}`,
    'Open AICountly Remote, enter this ID under "Connect to a computer" and press Connect. I will accept your request on my screen.',
  ].join('\n')
}

function expiryLabel(expiresAt: string | null | undefined): string | null {
  if (!expiresAt) return null
  const at = new Date(expiresAt)
  if (Number.isNaN(at.getTime())) return null
  return `Valid until ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

export function ReceiveCard({ state, canHost, needsPermission, onOpenPermissions, onStateChange }: ReceiveCardProps) {
  const [revealed, setRevealed] = useState<RevealedPassword | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [confirmCopy, setConfirmCopy] = useState(false)
  const [confirmStop, setConfirmStop] = useState(false)
  const [busy, setBusy] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const hideTimer = useRef<number | null>(null)

  const access = state.access ?? null
  const remoteId = state.remoteId ?? null
  const password = access?.temporaryPassword ?? null
  const incomingOn = access?.incomingRequestsEnabled ?? false

  // Hide a revealed password again after a while, and whenever it is replaced.
  useEffect(() => {
    if (!revealed) return
    hideTimer.current = window.setTimeout(() => setRevealed(null), REVEAL_SECONDS * 1000)
    return () => {
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current)
    }
  }, [revealed])

  useEffect(() => {
    if (revealed && password?.expiresAt && revealed.expiresAt !== password.expiresAt) setRevealed(null)
  }, [password?.expiresAt, revealed])

  async function act(work: () => Promise<void>) {
    setBusy(true)
    setMessage(null)
    try {
      await work()
    } catch (caught) {
      setMessage(bridge.describeError(caught, 'That did not work. Try again in a moment.'))
    } finally {
      setBusy(false)
    }
  }

  async function copy(text: string, done: string) {
    try {
      await navigator.clipboard.writeText(text)
      setMessage(done)
    } catch {
      setMessage('Copying is not available here. Select the text and copy it instead.')
    }
  }

  const status = !canHost
    ? { label: 'Cannot share this screen', tone: 'warn' }
    : needsPermission
      ? { label: 'Setup required', tone: 'warn' }
      : !incomingOn
        ? { label: 'Paused', tone: 'warn' }
        : state.status.status === 'offline'
          ? { label: 'Offline', tone: 'warn' }
          : state.status.status === 'online' || state.status.status === 'in_session'
            ? { label: 'Ready to receive', tone: 'ok' }
            : { label: 'Connecting…', tone: '' }

  return (
    <section className="r2 r2-receive" aria-labelledby="r2-receive-title">
      <div className="r2-cardtop">
        <div className="r2-cap" id="r2-receive-title">
          <span className="r2-cardicon" aria-hidden="true">
            <ArrowDownLeft size={18} />
          </span>
          Allow remote access
        </div>
        <span className={`r2-tag ${status.tone ? `r2-tag--${status.tone}` : ''}`} role="status">
          {status.label}
        </span>
      </div>

      {renaming === null ? (
        <p className="r2-mini" style={{ marginTop: 0 }}>
          This computer: <strong>{state.deviceName ?? 'Unnamed'}</strong>{' '}
          <button
            type="button"
            className="r2-iconbtn"
            disabled={busy || !state.deviceName}
            onClick={() => setRenaming(state.deviceName ?? '')}
          >
            Rename
          </button>
        </p>
      ) : (
        <form
          className="r2-switchrow"
          onSubmit={(event) => {
            event.preventDefault()
            const name = renaming.trim()
            if (name === '') return
            void act(async () => {
              await bridge.renameThisComputer(name, state.nameVersion ?? null)
              setRenaming(null)
              setMessage('Renamed. The new name shows on the web and in your computers list.')
              onStateChange(await bridge.getState())
            })
          }}
        >
          <input
            aria-label="Name of this computer"
            maxLength={160}
            value={renaming}
            onChange={(event) => setRenaming(event.target.value)}
            autoFocus
          />
          <button type="submit" className="r2-iconbtn" disabled={busy || renaming.trim() === ''}>
            Save
          </button>
          <button type="button" className="r2-iconbtn" onClick={() => setRenaming(null)}>
            Cancel
          </button>
        </form>
      )}

      <span className="r2-label">Your Remote ID</span>
      <div className="r2-idrow">
        <span className="r2-remote-id" aria-label={remoteId ? `Remote ID ${remoteId}` : undefined}>
          {remoteId ?? '— — —'}
        </span>
        <button
          type="button"
          className="r2-iconbtn"
          disabled={!remoteId}
          onClick={() => remoteId && copy(remoteId, 'Remote ID copied.')}
          aria-label="Copy Remote ID"
          title="Copy Remote ID"
        >
          <Copy size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="r2-credential">
        <div>
          <span className="r2-label">Temporary password</span>
          {!password || !password.enabled ? (
            <p className="r2-mini" style={{ marginTop: 6 }}>
              {access ? 'Temporary passwords are switched off on this computer.' : 'Waiting for AICountly…'}
            </p>
          ) : !password.live ? (
            <p className="r2-mini" style={{ marginTop: 6 }}>Issuing a new password…</p>
          ) : (
            <div className="r2-password">
              <span aria-live="polite">{revealed ? revealed.formatted : '••••-••••-••••'}</span>
              <button
                type="button"
                className="r2-iconbtn"
                disabled={busy}
                aria-label={revealed ? 'Hide temporary password' : 'Show temporary password'}
                title={revealed ? 'Hide' : 'Show'}
                onClick={() =>
                  revealed
                    ? setRevealed(null)
                    : act(async () => {
                        const held = await bridge.revealTemporaryPassword()
                        if (!held) throw new Error('No temporary password is held here yet. Try again in a moment.')
                        setRevealed(held)
                      })
                }
              >
                {revealed ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
              </button>
              <button
                type="button"
                className="r2-iconbtn"
                disabled={busy}
                aria-label="Make a new temporary password"
                title="New password — the old one stops working"
                onClick={() =>
                  act(async () => {
                    setRevealed(await bridge.regenerateTemporaryPassword())
                    setMessage('A new password was made. The old one no longer works.')
                  })
                }
              >
                <RefreshCw size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="r2-iconbtn"
                disabled={busy}
                aria-label="Copy temporary password"
                title="Copy password"
                onClick={() => setConfirmCopy(true)}
              >
                <Copy size={16} aria-hidden="true" />
              </button>
            </div>
          )}
          {password?.live ? <p className="r2-mini">{expiryLabel(password.expiresAt)} · single use</p> : null}
        </div>
        <button
          type="button"
          className="r2-iconbtn"
          disabled={!remoteId}
          onClick={() => remoteId && copy(invitationText(remoteId), 'Invitation copied. It contains your ID, not your password.')}
        >
          <Share2 size={14} aria-hidden="true" /> Copy invitation
        </button>
      </div>

      {confirmCopy ? (
        <div className="r2-warning" role="alertdialog" aria-label="Copy the temporary password?">
          Share this password only with somebody you know and are expecting. With it they can ask to connect
          {password?.autoAccept ? ' — and connect without you accepting' : ''}.
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button
              type="button"
              className="r2-iconbtn"
              onClick={() =>
                act(async () => {
                  setConfirmCopy(false)
                  const held = await bridge.revealTemporaryPassword()
                  if (!held) throw new Error('No temporary password is held here yet. Try again in a moment.')
                  await copy(held.formatted, 'Password copied. Paste it only where you mean to.')
                })
              }
            >
              Copy password
            </button>
            <button type="button" className="r2-iconbtn" onClick={() => setConfirmCopy(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <p className="r2-mini">Share your ID so somebody can ask to connect, or share the password for a one-time connection.</p>

      <div className="r2-controls">
        <span className="r2-switchrow">
          <button
            type="button"
            role="switch"
            className="r2-switch"
            aria-checked={incomingOn}
            aria-label="Receive connection requests"
            disabled={busy || !access}
            onClick={() =>
              act(async () => {
                await bridge.updateAccess({ incomingRequestsEnabled: !incomingOn })
                onStateChange(await bridge.getState())
              })
            }
          />
          {incomingOn ? 'Receiving requests' : 'Requests paused'}
        </span>
        {needsPermission ? (
          <button type="button" className="r2-iconbtn" onClick={onOpenPermissions}>
            Finish setup
          </button>
        ) : null}
        {confirmStop ? (
          <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            <span>End every session and turn off all incoming access?</span>
            <button
              type="button"
              className="r2-btn r2-btn--ghost-danger"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  setConfirmStop(false)
                  setRevealed(null)
                  onStateChange(await bridge.stopAllIncoming())
                  setMessage('All incoming access is off. Turn requests back on when you are ready.')
                })
              }
            >
              Stop all
            </button>
            <button type="button" className="r2-iconbtn" onClick={() => setConfirmStop(false)}>
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" className="r2-btn r2-btn--ghost-danger" disabled={busy || !access} onClick={() => setConfirmStop(true)}>
            <ShieldOff size={14} aria-hidden="true" /> Stop all incoming access
          </button>
        )}
      </div>

      {message ? (
        <p className="r2-toast" role="status">
          {message}
        </p>
      ) : null}
    </section>
  )
}
