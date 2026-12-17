/**
 * How a connection check's figures become a grade (Remote 2.3.0).
 *
 * Thresholds are for a remote-desktop session: the screen at 1080p wants a few megabits a second,
 * and control feels immediate under about 80 ms round trip. A node's grade is its worst figure,
 * because one bad figure (heavy loss, say) spoils a session however good the rest is. The overall
 * grade is the best reachable node's, because that is the one sessions will go through.
 */

import type { ConnectionCheckNodeResult, ConnectionGrade } from '../../types/remote'

const ORDER: ConnectionGrade[] = ['EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'FAILED']

/** [EXCELLENT up to, GOOD up to, FAIR up to]; above the last is POOR. */
export const LIMITS = {
  rttMs: [40, 80, 150],
  jitterMs: [10, 20, 40],
  lossPct: [0.5, 2, 5],
} as const

/** Speed in kbit/s: [EXCELLENT from, GOOD from, FAIR from]; below the last is POOR. */
export const SPEED_FLOORS = [5000, 2000, 800] as const

function rankAbove(value: number | null, limits: readonly [number, number, number]): number | null {
  if (value === null) return null
  if (value <= limits[0]) return 0
  if (value <= limits[1]) return 1
  if (value <= limits[2]) return 2

  return 3
}

function rankSpeed(kbps: number | null): number | null {
  if (kbps === null) return null
  if (kbps >= SPEED_FLOORS[0]) return 0
  if (kbps >= SPEED_FLOORS[1]) return 1
  if (kbps >= SPEED_FLOORS[2]) return 2

  return 3
}

export function gradeNode(result: Pick<ConnectionCheckNodeResult, 'reachable' | 'rttMs' | 'jitterMs' | 'lossPct' | 'downKbps'>): ConnectionGrade {
  if (!result.reachable) return 'FAILED'

  const ranks = [
    rankAbove(result.rttMs, LIMITS.rttMs),
    rankAbove(result.jitterMs, LIMITS.jitterMs),
    rankAbove(result.lossPct, LIMITS.lossPct),
    rankSpeed(result.downKbps),
  ].filter((rank): rank is number => rank !== null)

  // Connected, but nothing could be measured: it works, and that is all that is known.
  if (ranks.length === 0) return 'FAIR'

  return ORDER[Math.max(...ranks)]
}

export function overallGrade(results: Pick<ConnectionCheckNodeResult, 'grade'>[]): ConnectionGrade {
  const reachable = results.map((r) => ORDER.indexOf(r.grade)).filter((i) => i < ORDER.indexOf('FAILED'))
  if (reachable.length === 0) return 'FAILED'

  return ORDER[Math.min(...reachable)]
}

export const GRADE_LABELS: Record<ConnectionGrade, string> = {
  EXCELLENT: 'Excellent',
  GOOD: 'Good',
  FAIR: 'Fair',
  POOR: 'Poor',
  FAILED: 'Could not connect',
}

/** One sentence on what a grade means for a session. */
export function adviceFor(grade: ConnectionGrade): string {
  switch (grade) {
    case 'EXCELLENT':
      return 'Sessions from here should be smooth, with the screen sharp and control immediate.'
    case 'GOOD':
      return 'Sessions from here should work well.'
    case 'FAIR':
      return 'Sessions will work, but the screen may be softer and control may lag at times. A wired connection, or closing large downloads, usually helps.'
    case 'POOR':
      return 'Sessions may be slow or break up. Try a wired connection or another network, and run the check again.'
    case 'FAILED':
      return 'This network blocks AICOUNTLY Remote’s relays. Ask whoever runs it to allow outgoing connections on port 443 (TLS) and on 3478 (UDP and TCP), then run the check again.'
  }
}
