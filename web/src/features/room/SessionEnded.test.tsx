import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'

import type { SessionDetail } from '../../types/remote'

/**
 * The session-ended screen.
 *
 * When a session to another computer ended, the only ways on were "View
 * session details" and "Start another session": to reach the same computer
 * again the Remote ID had to be found and typed again. "Connect again" goes to
 * the ordinary connect screen for the same computer and mode, which sends the
 * request and has the computer asked again — it does not reconnect by itself.
 */

vi.mock('../../services/api/remote', () => ({ submitFeedback: vi.fn() }))

const { default: SessionEnded, reconnectPath } = await import('./SessionEnded')

const base: SessionDetail = {
  uuid: 'sess-1',
  displayId: 'AR-10001',
  sessionCode: null,
  scopeType: 'PERSONAL',
  companyId: null,
  companyName: null,
  branchId: null,
  financialYearId: null,
  sessionType: 'ASSISTANCE',
  status: 'ENDED',
  requestedShareMode: 'ENTIRE_MONITOR',
  actualDisplaySurface: null,
  sourceProduct: null,
  sourceProductLabel: null,
  sourceRoute: null,
  supportTicketId: null,
  issueSummary: null,
  ownerName: 'Meera',
  capabilities: {} as SessionDetail['capabilities'],
  maxDurationMinutes: 60,
  startedAt: '2026-12-12T10:00:00+00:00',
  endedAt: '2026-12-12T10:42:00+00:00',
  expiresAt: null,
  createdAt: null,
  durationSeconds: 2520,
  endReason: 'ENDED_BY_USER',
  outcome: { code: 'ENDED_BY_OTHER', label: 'Ended by the other person', fault: false, detail: null, at: '2026-12-12T10:42:00+00:00' },
  participants: [],
  isHost: false,
  me: null,
  reconnect: { kind: 'REMOTE_ID', remoteId: '482 719 603', mode: 'CONTROL', computerName: 'Office PC' },
}

/** Where the app is now, so a test can see where a button went. */
function Where() {
  const location = useLocation()

  return <p data-testid="where">{location.pathname + location.search}</p>
}

function renderEnded(session: SessionDetail, isGuest = false) {
  return render(
    <MemoryRouter initialEntries={['/room/sess-1']}>
      <Routes>
        <Route path="/room/:uuid" element={<SessionEnded session={session} isGuest={isGuest} />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Connect again', () => {
  it('goes to the connect screen for the same Remote ID and mode, to be asked again', async () => {
    renderEnded(base)

    expect(screen.getByText(/Asks Office PC \(482 719 603\) again\. The person there is asked to accept/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Connect again' }))

    // The connect screen with `go=1` sends the request itself (ConnectByIdPage.test.tsx): nothing is retyped,
    // and nothing is skipped.
    expect(screen.getByTestId('where')).toHaveTextContent('/connect?remoteId=482719603&mode=CONTROL&go=1')
  })

  it('keeps a view-only session view-only', () => {
    expect(reconnectPath({ kind: 'REMOTE_ID', remoteId: '482 719 603', mode: 'VIEW', computerName: 'Office PC' })).toBe(
      '/connect?remoteId=482719603&mode=VIEW&go=1',
    )
  })

  it('goes to the person’s own computer through its own connect screen, with its checks', async () => {
    renderEnded({ ...base, reconnect: { kind: 'OWN_COMPUTER', deviceUuid: 'dev-7', computerName: 'Home laptop' } })

    await userEvent.click(screen.getByRole('button', { name: 'Connect again' }))

    expect(screen.getByTestId('where')).toHaveTextContent('/connect/dev-7')
  })

  it('is not offered when there is no computer to ask again', () => {
    renderEnded({ ...base, reconnect: null })

    expect(screen.queryByRole('button', { name: 'Connect again' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Start another session' })).toBeInTheDocument()
  })

  it('is not offered to a guest', () => {
    renderEnded(base, true)

    expect(screen.queryByRole('button', { name: 'Connect again' })).not.toBeInTheDocument()
  })
})

describe('how it ended', () => {
  it('says who or what ended the session', () => {
    renderEnded(base)

    expect(screen.getByText('How it ended')).toBeInTheDocument()
    expect(screen.getByText('Ended by the other person')).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('says what failed when it ended by a fault', () => {
    renderEnded({
      ...base,
      outcome: {
        code: 'CONNECTION_LOST',
        label: 'Connection dropped',
        fault: true,
        detail: 'Arjun stopped responding without leaving: last heard from at 12 Dec 2026, 10:40 UTC.',
        at: '2026-12-12T10:42:00+00:00',
      },
    })

    expect(screen.getByText('Connection dropped')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Arjun stopped responding without leaving')
    // A dropped session is exactly when somebody wants to get back in.
    expect(screen.getByRole('button', { name: 'Connect again' })).toBeInTheDocument()
  })
})
