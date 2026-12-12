import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'

import { RemoteApiError } from '../../services/api/client'
import type { RemoteSession, SessionAddresses, SessionOutcome } from '../../types/remote'

/**
 * Session history: how each session ended, what failed when it was a fault,
 * and the addresses involved.
 *
 * The Status column used to say only "Completed", "Expired" or "Declined" —
 * the session's state, not what happened. A session that dropped looked the
 * same as one somebody ended, so there was no way to follow up a fault.
 */

vi.mock('../../app/RemoteProvider', () => ({
  useRemote: () => ({ bootstrap: { companies: [] } }),
}))

const api = vi.hoisted(() => ({ fetchSessionHistory: vi.fn(), fetchSessionAddresses: vi.fn() }))

vi.mock('../../services/api/remote', () => api)

const { default: SessionsPage } = await import('./SessionsPage')

function row(displayId: string, outcome: SessionOutcome | undefined, status: RemoteSession['status'] = 'ENDED'): RemoteSession {
  return {
    uuid: `uuid-${displayId}`,
    displayId,
    sessionCode: null,
    scopeType: 'PERSONAL',
    companyId: null,
    companyName: null,
    branchId: null,
    financialYearId: null,
    sessionType: 'ASSISTANCE',
    status,
    requestedShareMode: 'ENTIRE_MONITOR',
    actualDisplaySurface: null,
    sourceProduct: null,
    sourceProductLabel: null,
    sourceRoute: null,
    supportTicketId: null,
    issueSummary: null,
    ownerName: 'Meera',
    capabilities: {} as RemoteSession['capabilities'],
    maxDurationMinutes: 60,
    startedAt: '2026-12-12T10:00:00+00:00',
    endedAt: '2026-12-12T10:42:00+00:00',
    expiresAt: null,
    createdAt: '2026-12-12T10:00:00+00:00',
    durationSeconds: 2520,
    endReason: 'ENDED_BY_USER',
    outcome,
  }
}

const ended = (code: SessionOutcome['code'], label: string): SessionOutcome => ({
  code,
  label,
  fault: false,
  detail: null,
  at: '2026-12-12T10:42:00+00:00',
})

const DROPPED: SessionOutcome = {
  code: 'CONNECTION_LOST',
  label: 'Connection dropped',
  fault: true,
  detail: 'The connection was interrupted (reported by Arjun at 12 Dec 2026, 10:41 UTC) and had not come back when the session ended.',
  at: '2026-12-12T10:42:00+00:00',
}

const ADDRESSES: SessionAddresses = {
  sessionUuid: 'uuid-AR-3',
  addresses: [
    { kind: 'COMPUTER', name: 'Office PC', ownerName: 'Meera', isYou: false, isYours: false, tookPart: true, ip: null, source: null },
    { kind: 'PERSON', name: 'Arjun', ownerName: null, isYou: true, isYours: false, tookPart: true, ip: '198.51.100.7', source: 'JOIN' },
    { kind: 'PERSON', name: 'Kiran', ownerName: null, isYou: false, isYours: false, tookPart: false, ip: '203.0.113.20', source: 'ACTIVITY' },
  ],
  notRecorded: 1,
  note: 'An address is kept when somebody asks to join and when the computer’s app joins.',
}

function renderPage(sessions: RemoteSession[]) {
  api.fetchSessionHistory.mockResolvedValue({ data: sessions, meta: { total: sessions.length } })

  return render(
    <MemoryRouter>
      <SessionsPage />
    </MemoryRouter>,
  )
}

/** The table row for one session. */
async function rowOf(displayId: string): Promise<HTMLElement> {
  const link = await screen.findByRole('link', { name: displayId })

  return link.closest('tr') as HTMLElement
}

beforeEach(() => {
  api.fetchSessionHistory.mockReset()
  api.fetchSessionAddresses.mockReset()
})

describe('the Status column of the session history', () => {
  it('says how each session ended, in the words the API gave', async () => {
    renderPage([
      row('AR-1', ended('ENDED_BY_YOU', 'Ended by you')),
      row('AR-2', ended('ENDED_BY_OTHER', 'Ended by the other person')),
      row('AR-3', DROPPED),
      row('AR-4', ended('REQUEST_DECLINED', 'Declined'), 'DECLINED'),
      row('AR-5', ended('REQUEST_EXPIRED', 'Not answered (request expired)'), 'EXPIRED'),
      row('AR-6', ended('STOPPED_BY_OWNER', 'Stopped by the computer’s owner')),
      row('AR-7', ended('NOT_RECORDED', 'Ended (cause not recorded)')),
    ])

    expect(await screen.findByRole('columnheader', { name: 'Status' })).toBeInTheDocument()

    const expected: Array<[string, string]> = [
      ['AR-1', 'Ended by you'],
      ['AR-2', 'Ended by the other person'],
      ['AR-3', 'Connection dropped'],
      ['AR-4', 'Declined'],
      ['AR-5', 'Not answered (request expired)'],
      ['AR-6', 'Stopped by the computer’s owner'],
      ['AR-7', 'Ended (cause not recorded)'],
    ]

    for (const [displayId, label] of expected) {
      expect(within(await rowOf(displayId)).getByText(label)).toBeInTheDocument()
    }

    // The old wording said nothing about what happened.
    expect(screen.queryByText('Completed', { selector: '.badge' })).not.toBeInTheDocument()
  })

  it('still shows the session’s state when the API sends no outcome', async () => {
    renderPage([row('AR-9', undefined)])

    expect(within(await rowOf('AR-9')).getByText('Completed')).toBeInTheDocument()
  })
})

describe('the fault icon', () => {
  it('is only on a session that ended by a fault', async () => {
    renderPage([row('AR-1', ended('ENDED_BY_YOU', 'Ended by you')), row('AR-3', DROPPED)])

    expect(within(await rowOf('AR-3')).getByRole('button', { name: 'What went wrong in AR-3' })).toBeInTheDocument()
    expect(within(await rowOf('AR-1')).queryByRole('button', { name: /What went wrong/ })).not.toBeInTheDocument()
  })

  it('shows what failed and when on keyboard focus, and Escape puts it away', async () => {
    renderPage([row('AR-3', DROPPED)])

    const button = within(await rowOf('AR-3')).getByRole('button', { name: 'What went wrong in AR-3' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(button).toHaveAttribute('aria-expanded', 'false')

    // Reached by the keyboard, not only by a pointer.
    button.focus()

    const details = await screen.findByRole('tooltip')
    expect(details).toHaveTextContent('reported by Arjun at 12 Dec 2026, 10:41 UTC')
    expect(details).toHaveTextContent(/Session ended: .*2026/)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(button).toHaveAccessibleDescription(/had not come back when the session ended/)

    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('shows the same on hover', async () => {
    renderPage([row('AR-3', DROPPED)])

    const button = within(await rowOf('AR-3')).getByRole('button', { name: 'What went wrong in AR-3' })

    await userEvent.hover(button)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Connection dropped')

    await userEvent.unhover(button)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })
})

describe('the IP addresses icon', () => {
  it('is on every row, and reads nothing until it is opened', async () => {
    renderPage([row('AR-1', ended('ENDED_BY_YOU', 'Ended by you')), row('AR-3', DROPPED)])

    expect(within(await rowOf('AR-1')).getByRole('button', { name: 'IP addresses in AR-1' })).toBeInTheDocument()
    expect(within(await rowOf('AR-3')).getByRole('button', { name: 'IP addresses in AR-3' })).toBeInTheDocument()
    expect(api.fetchSessionAddresses).not.toHaveBeenCalled()
  })

  it('lists each address with whose it is, and says which were not recorded', async () => {
    api.fetchSessionAddresses.mockResolvedValue(ADDRESSES)
    renderPage([row('AR-3', DROPPED)])

    const button = within(await rowOf('AR-3')).getByRole('button', { name: 'IP addresses in AR-3' })
    button.focus()

    const details = await screen.findByRole('tooltip')
    await waitFor(() => expect(details).toHaveTextContent('198.51.100.7'))
    expect(api.fetchSessionAddresses).toHaveBeenCalledWith('uuid-AR-3')

    const items = within(details).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(items[0]).toHaveTextContent('Office PC — computer, registered to Meera')
    expect(items[0]).toHaveTextContent('Not recorded')
    expect(items[1]).toHaveTextContent('Arjun (you)')
    expect(items[1]).toHaveTextContent('198.51.100.7')
    expect(items[2]).toHaveTextContent('Kiran — asked to join, was not in the session')
    expect(items[2]).toHaveTextContent('203.0.113.20 (from the session’s activity record)')
    expect(details).toHaveTextContent('An address is kept when somebody asks to join')

    // Opened again, it is not read again.
    await userEvent.keyboard('{Escape}')
    await userEvent.click(button)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('198.51.100.7')
    expect(api.fetchSessionAddresses).toHaveBeenCalledTimes(1)
  })

  it('says so when the addresses are not this person’s to see', async () => {
    api.fetchSessionAddresses.mockRejectedValue(new RemoteApiError('NOT_FOUND', 'That Remote session could not be found.', 404))
    renderPage([row('AR-3', DROPPED)])

    await userEvent.click(within(await rowOf('AR-3')).getByRole('button', { name: 'IP addresses in AR-3' }))

    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'shown only to the people who were in it and the owner of its computer',
    )
    expect(screen.queryByText(/\d+\.\d+\.\d+\.\d+/)).not.toBeInTheDocument()
  })
})
