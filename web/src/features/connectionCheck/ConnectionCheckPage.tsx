import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, Play, Square } from 'lucide-react'

import { fetchConnectionCheckGrant, fetchConnectionCheckHistory, saveConnectionCheck } from '../../services/api/remote'
import { RemoteApiError } from '../../services/api/client'
import { desktopEmbedding } from '../desktop/embedding'
import RestrictionNotice from '../../components/ui/RestrictionNotice'
import type {
  ConnectionCheckNode,
  ConnectionCheckNodeResult,
  ConnectionCheckRecord,
  ConnectionCheckSubmission,
  ConnectionGrade,
} from '../../types/remote'
import { measureRelay, type MeasureStage } from './measureRelay'
import { GRADE_LABELS, adviceFor, overallGrade } from './grading'

/**
 * Connection check (Remote 2.3.0).
 *
 * How well this computer reaches AICOUNTLY Remote's relays — Mumbai and Greater Noida — measured from
 * here, one region at a time so they do not compete for the same connection: round trip, jitter,
 * packet loss, speed and which transport gets through. The result is kept, so the person and
 * AICOUNTLY support can compare one check with the next. Inside the desktop app this same page is
 * shown in the app's window.
 */

const BADGE: Record<ConnectionGrade, string> = {
  EXCELLENT: 'badge--success',
  GOOD: 'badge--success',
  FAIR: 'badge--warning',
  POOR: 'badge--danger',
  FAILED: 'badge--danger',
}

const STAGE_LABEL: Record<MeasureStage, string> = {
  connecting: 'Connecting…',
  latency: 'Measuring round trip and packet loss…',
  speed: 'Measuring speed…',
  done: 'Done',
}

const TRANSPORT_LABEL: Record<string, string> = { udp: 'UDP', tcp: 'TCP', tls: 'TLS (port 443)' }

type Phase =
  | { kind: 'idle' }
  | { kind: 'running'; nodes: ConnectionCheckNode[]; current: string; stage: MeasureStage; results: ConnectionCheckNodeResult[] }
  | { kind: 'done'; nodes: ConnectionCheckNode[]; results: ConnectionCheckNodeResult[]; grade: ConnectionGrade; saved: boolean }

export function platformOf(userAgent: string = navigator.userAgent): ConnectionCheckSubmission['platform'] {
  if (!desktopEmbedding()) return 'web'
  if (/Windows/i.test(userAgent)) return 'desktop-windows'
  if (/Mac OS X|Macintosh/i.test(userAgent)) return 'desktop-mac'

  return 'desktop'
}

export function formatFigure(value: number | null, unit: string): string {
  if (value === null) return '—'
  if (unit === 'kbps') return value >= 1000 ? `${(value / 1000).toFixed(1)} Mbit/s` : `${value} kbit/s`

  return `${value} ${unit}`
}

export default function ConnectionCheckPage() {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const [error, setError] = useState<RemoteApiError | null>(null)
  const [history, setHistory] = useState<ConnectionCheckRecord[]>([])
  const abort = useRef<AbortController | null>(null)

  const loadHistory = useCallback(() => {
    fetchConnectionCheckHistory(10).then(setHistory, () => undefined)
  }, [])

  useEffect(() => {
    loadHistory()

    return () => abort.current?.abort()
  }, [loadHistory])

  async function run() {
    setError(null)
    const controller = new AbortController()
    abort.current = controller

    let nodes: ConnectionCheckNode[]
    try {
      nodes = (await fetchConnectionCheckGrant()).nodes
    } catch (caught) {
      setError(caught instanceof RemoteApiError ? caught : new RemoteApiError('NETWORK_ERROR', 'The check could not start. Please try again.', 0))
      return
    }

    const results: ConnectionCheckNodeResult[] = []
    for (const node of nodes) {
      if (controller.signal.aborted) break
      setPhase({ kind: 'running', nodes, current: node.id, stage: 'connecting', results: [...results] })
      const result = await measureRelay(node, {
        signal: controller.signal,
        onStage: (stage) => setPhase((p) => (p.kind === 'running' && p.current === node.id ? { ...p, stage } : p)),
      })
      results.push(result)
    }

    if (controller.signal.aborted) {
      setPhase({ kind: 'idle' })
      return
    }

    const grade = overallGrade(results)
    setPhase({ kind: 'done', nodes, results, grade, saved: false })

    const preferred = nodes.find((node) => node.preferred)?.id ?? null
    try {
      await saveConnectionCheck({
        platform: platformOf(),
        appVersion: desktopEmbedding()?.version ?? null,
        grade,
        preferredNode: preferred,
        nodes: results,
      })
      setPhase((p) => (p.kind === 'done' ? { ...p, saved: true } : p))
      loadHistory()
    } catch {
      // The result is still on screen; only the history misses it.
    }
  }

  function stop() {
    abort.current?.abort()
  }

  const running = phase.kind === 'running'
  const nodes = phase.kind === 'idle' ? [] : phase.nodes
  const results = phase.kind === 'idle' ? [] : phase.results

  return (
    <div className="page">
      <div className="stack stack--lg">
        <header className="stack stack--sm">
          <h1>Connection check</h1>
          <p className="muted">
            How well this computer reaches AICOUNTLY Remote’s relays in Mumbai and Greater Noida: round trip, jitter,
            packet loss and speed for each. It takes about half a minute, and nothing is shared with anybody else’s
            computer.
          </p>
        </header>

        {error ? <RestrictionNotice error={error} /> : null}

        <div>
          {running ? (
            <button type="button" className="btn btn--secondary" onClick={stop}>
              <Square size={15} aria-hidden="true" /> Stop
            </button>
          ) : (
            <button type="button" className="btn btn--primary" onClick={() => void run()}>
              <Play size={15} aria-hidden="true" /> {phase.kind === 'done' ? 'Run the check again' : 'Run the check'}
            </button>
          )}
        </div>

        {phase.kind === 'done' ? (
          <section className="card" aria-labelledby="verdict-title">
            <div className="card__header">
              <div>
                <h2 className="card__title" id="verdict-title">
                  <Activity size={16} aria-hidden="true" /> Overall: {GRADE_LABELS[phase.grade]}
                </h2>
                <p className="card__subtitle">{adviceFor(phase.grade)}</p>
              </div>
              <span className={`badge ${BADGE[phase.grade]}`}>{GRADE_LABELS[phase.grade]}</span>
            </div>
          </section>
        ) : null}

        {nodes.map((node) => {
          const result = results.find((r) => r.id === node.id)
          const current = phase.kind === 'running' && phase.current === node.id

          return (
            <section key={node.id} className="card" aria-labelledby={`node-${node.id}`}>
              <div className="card__header">
                <div>
                  <h2 className="card__title" id={`node-${node.id}`}>
                    {node.label}
                  </h2>
                  <p className="card__subtitle">
                    {node.preferred ? 'Your sessions use this relay first. ' : 'The fallback relay for your sessions. '}
                    {current ? STAGE_LABEL[phase.stage] : result ? null : 'Waiting…'}
                  </p>
                </div>
                {result ? <span className={`badge ${BADGE[result.grade]}`}>{GRADE_LABELS[result.grade]}</span> : null}
              </div>
              {result ? (
                <div className="card__body">
                  {result.reachable ? (
                    <dl className="detail-list">
                      <dt>Round trip</dt>
                      <dd>{formatFigure(result.rttMs, 'ms')}</dd>
                      <dt>Jitter</dt>
                      <dd>{formatFigure(result.jitterMs, 'ms')}</dd>
                      <dt>Packet loss</dt>
                      <dd>{formatFigure(result.lossPct, '%')}</dd>
                      <dt>Speed</dt>
                      <dd>{formatFigure(result.downKbps, 'kbps')}</dd>
                      <dt>Connects over</dt>
                      <dd>{result.transport ? TRANSPORT_LABEL[result.transport] : '—'}</dd>
                      <dt>Time to connect</dt>
                      <dd>{formatFigure(result.setupMs, 'ms')}</dd>
                    </dl>
                  ) : (
                    <p>This computer could not connect to the {node.label} relay over UDP, TCP or TLS.</p>
                  )}
                </div>
              ) : null}
            </section>
          )
        })}

        <section className="card" aria-labelledby="history-title">
          <div className="card__header">
            <div>
              <h2 className="card__title" id="history-title">
                Your recent checks
              </h2>
              <p className="card__subtitle">From every computer you checked from. AICOUNTLY support can see these too.</p>
            </div>
          </div>
          <div className="card__body">
            {history.length === 0 ? (
              <p className="muted">No checks yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">When</th>
                      <th scope="col">From</th>
                      <th scope="col">Overall</th>
                      <th scope="col">Relays (round trip, loss)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.map((check) => (
                      <tr key={check.uuid}>
                        <td>{check.createdAt ? new Date(check.createdAt).toLocaleString() : '—'}</td>
                        <td>{PLATFORM_LABEL[check.platform] ?? check.platform}</td>
                        <td>{GRADE_LABELS[check.grade] ?? check.grade}</td>
                        <td>
                          {check.nodes
                            .map((n) =>
                              n.reachable
                                ? `${labelOf(n.id)}: ${formatFigure(n.rttMs, 'ms')}, ${formatFigure(n.lossPct, '%')}`
                                : `${labelOf(n.id)}: could not connect`,
                            )
                            .join(' · ')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}

const PLATFORM_LABEL: Record<string, string> = {
  web: 'Browser',
  'desktop-windows': 'Windows app',
  'desktop-mac': 'Mac app',
  desktop: 'Desktop app',
}

function labelOf(id: string): string {
  return { mum: 'Mumbai', ncr: 'Greater Noida' }[id] ?? id
}
