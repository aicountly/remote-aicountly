import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import type { ConnectionCheckNode, ConnectionCheckNodeResult } from '../../types/remote'

/**
 * The connection check page: runs each relay region in turn, shows its figures and an overall
 * verdict with advice, keeps the result, and lists earlier checks.
 */

const api = vi.hoisted(() => ({
  fetchConnectionCheckGrant: vi.fn(),
  fetchConnectionCheckHistory: vi.fn(),
  saveConnectionCheck: vi.fn(),
}))
vi.mock('../../services/api/remote', () => api)

const measure = vi.hoisted(() => ({ measureRelay: vi.fn() }))
vi.mock('./measureRelay', () => measure)

const { default: ConnectionCheckPage, formatFigure } = await import('./ConnectionCheckPage')

function node(id: string, label: string, preferred: boolean): ConnectionCheckNode {
  return { id, label, region: '', status: 'active', health: 'up', preferred, stunUrls: [], iceServers: [{ urls: ['turn:x'], username: 'u', credential: 'c' }] }
}

function result(id: string, over: Partial<ConnectionCheckNodeResult> = {}): ConnectionCheckNodeResult {
  return { id, reachable: true, transport: 'udp', grade: 'EXCELLENT', setupMs: 400, rttMs: 18, jitterMs: 2, lossPct: 0, downKbps: 9400, upKbps: null, ...over }
}

beforeEach(() => {
  Object.values(api).forEach((mock) => mock.mockReset())
  measure.measureRelay.mockReset()
  api.fetchConnectionCheckHistory.mockResolvedValue([])
  api.saveConnectionCheck.mockImplementation(async (body) => ({ ...body, uuid: 'c-1', createdAt: '2026-12-17T10:00:00Z' }))
})

describe('the connection check page', () => {
  it('measures Mumbai and Greater Noida in turn, grades them, and keeps the result', async () => {
    api.fetchConnectionCheckGrant.mockResolvedValue({ nodes: [node('mum', 'Mumbai', true), node('ncr', 'Greater Noida', false)] })
    measure.measureRelay
      .mockResolvedValueOnce(result('mum'))
      .mockResolvedValueOnce(result('ncr', { grade: 'FAIR', rttMs: 120, transport: 'tls' }))

    render(<ConnectionCheckPage />)
    await userEvent.click(screen.getByRole('button', { name: /Run the check/ }))

    expect(await screen.findByText('Overall: Excellent')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Mumbai' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Greater Noida' })).toBeInTheDocument()
    expect(screen.getByText('Your sessions use this relay first.', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('TLS (port 443)')).toBeInTheDocument()
    expect(screen.getAllByText('9.4 Mbit/s')).toHaveLength(2)

    expect(api.saveConnectionCheck).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'web', grade: 'EXCELLENT', preferredNode: 'mum', nodes: [expect.objectContaining({ id: 'mum' }), expect.objectContaining({ id: 'ncr' })] }),
    )
  })

  it('says what to do when no relay can be reached', async () => {
    api.fetchConnectionCheckGrant.mockResolvedValue({ nodes: [node('mum', 'Mumbai', true)] })
    measure.measureRelay.mockResolvedValue(result('mum', { reachable: false, grade: 'FAILED', transport: null, rttMs: null }))

    render(<ConnectionCheckPage />)
    await userEvent.click(screen.getByRole('button', { name: /Run the check/ }))

    expect(await screen.findByText('Overall: Could not connect')).toBeInTheDocument()
    expect(screen.getByText(/allow outgoing connections on port 443/)).toBeInTheDocument()
  })

  it('lists earlier checks', async () => {
    api.fetchConnectionCheckHistory.mockResolvedValue([
      { uuid: 'c-0', platform: 'desktop-windows', appVersion: '2.3.0', grade: 'GOOD', preferredNode: 'mum', createdAt: '2026-12-16T10:00:00Z', nodes: [result('mum', { rttMs: 25 })] },
    ])

    render(<ConnectionCheckPage />)

    expect(await screen.findByText('Windows app')).toBeInTheDocument()
    expect(screen.getByText('Mumbai: 25 ms, 0 %')).toBeInTheDocument()
  })
})

describe('formatFigure', () => {
  it('reads speeds in kbit/s and Mbit/s, and a missing figure as a dash', () => {
    expect(formatFigure(800, 'kbps')).toBe('800 kbit/s')
    expect(formatFigure(2500, 'kbps')).toBe('2.5 Mbit/s')
    expect(formatFigure(null, 'ms')).toBe('—')
  })
})
