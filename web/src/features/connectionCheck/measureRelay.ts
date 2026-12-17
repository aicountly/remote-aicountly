/**
 * Measure how well this computer reaches one relay region (Remote 2.3.0 connection check).
 *
 * Method: two peer connections on this page, both relay-only and both given only this node's
 * servers, are connected to each other. Everything between them then travels
 *
 *     this computer → relay → this computer → (and back) → relay → this computer
 *
 * so the network being measured is exactly the one a session would use through that node, from
 * here, and nothing depends on anybody else's computer. Over that path:
 *
 *   * **Round trip**: small numbered pings on an unordered, never-retransmitted channel, each echoed
 *     back. One echo crosses the path to the relay twice, so the relay round trip is half the
 *     median echo time.
 *   * **Jitter**: the average change between consecutive echo times, halved the same way.
 *   * **Packet loss**: pings that never came back. The channel does not retransmit, so a lost
 *     packet stays lost, as a video frame would.
 *   * **Speed**: as much data as fits in a few seconds on a reliable channel. It goes up to the
 *     relay and down again, so the figure is the slower of this computer's sending and receiving
 *     through that relay.
 *   * **Transport**: UDP is tried first, then TCP, then TLS on 443 — the order a restrictive
 *     network strips them in — and the first that connects is the one measured and reported.
 *
 * Nothing leaves this computer except to the relay, and every connection is closed afterwards.
 */

import type { ConnectionCheckNode, ConnectionCheckNodeResult, RelayTransport } from '../../types/remote'
import { gradeNode } from './grading'

export interface MeasureOptions {
  RTCPeerConnection?: typeof RTCPeerConnection
  now?: () => number
  /** How long one transport may take to connect before the next is tried. */
  connectTimeoutMs?: number
  pings?: number
  pingIntervalMs?: number
  /** How long to wait for the last echoes. */
  pingGraceMs?: number
  throughputBytes?: number
  throughputTimeoutMs?: number
  /** Which stage is running, for the page to show. */
  onStage?: (stage: MeasureStage) => void
  signal?: AbortSignal
}

export type MeasureStage = 'connecting' | 'latency' | 'speed' | 'done'

const TRANSPORTS: RelayTransport[] = ['udp', 'tcp', 'tls']
const CHUNK_BYTES = 16 * 1024

export function urlsForTransport(urls: string[], transport: RelayTransport): string[] {
  return urls.filter((url) => {
    if (transport === 'tls') return /^turns:/i.test(url)
    if (!/^turn:/i.test(url)) return false
    const match = /[?&]transport=(udp|tcp)/i.exec(url)
    // A plain turn: URL with no transport is UDP by default.
    return (match ? match[1].toLowerCase() : 'udp') === transport
  })
}

export async function measureRelay(node: ConnectionCheckNode, options: MeasureOptions = {}): Promise<ConnectionCheckNodeResult> {
  const Peer = options.RTCPeerConnection ?? globalThis.RTCPeerConnection
  const now = options.now ?? (() => performance.now())
  const empty: ConnectionCheckNodeResult = {
    id: node.id,
    reachable: false,
    transport: null,
    grade: 'FAILED',
    setupMs: null,
    rttMs: null,
    jitterMs: null,
    lossPct: null,
    downKbps: null,
    upKbps: null,
  }
  if (typeof Peer !== 'function') return empty

  const server = node.iceServers[0]
  if (!server) return empty

  for (const transport of TRANSPORTS) {
    if (options.signal?.aborted) return empty
    const urls = urlsForTransport(server.urls, transport)
    if (urls.length === 0) continue

    options.onStage?.('connecting')
    const pair = await connectPair(Peer, { ...server, urls }, now, options.connectTimeoutMs ?? 6000)
    if (!pair) continue

    try {
      options.onStage?.('latency')
      const latency = await measureLatency(pair, now, options)
      options.onStage?.('speed')
      const kbps = await measureSpeed(pair, now, options)
      options.onStage?.('done')

      const result: ConnectionCheckNodeResult = {
        id: node.id,
        reachable: true,
        transport,
        grade: 'GOOD',
        setupMs: Math.round(pair.setupMs),
        rttMs: latency.rttMs,
        jitterMs: latency.jitterMs,
        lossPct: latency.lossPct,
        downKbps: kbps,
        upKbps: null,
      }

      return { ...result, grade: gradeNode(result) }
    } finally {
      pair.close()
    }
  }

  options.onStage?.('done')
  return empty
}

interface Pair {
  ping: RTCDataChannel
  bulk: RTCDataChannel
  /** The far end of `bulk`, where bytes are counted. */
  bulkFar: () => RTCDataChannel | null
  setupMs: number
  close: () => void
}

async function connectPair(
  Peer: typeof RTCPeerConnection,
  server: RTCIceServer,
  now: () => number,
  timeoutMs: number,
): Promise<Pair | null> {
  const config: RTCConfiguration = { iceServers: [server], iceTransportPolicy: 'relay', iceCandidatePoolSize: 0 }
  let a: RTCPeerConnection
  let b: RTCPeerConnection
  try {
    a = new Peer(config)
    b = new Peer(config)
  } catch {
    return null
  }

  const close = () => {
    for (const pc of [a, b]) {
      try {
        pc.close()
      } catch {
        /* already closed */
      }
    }
  }

  const started = now()
  a.addEventListener('icecandidate', (event) => {
    if (event.candidate) void b.addIceCandidate(event.candidate).catch(() => undefined)
  })
  b.addEventListener('icecandidate', (event) => {
    if (event.candidate) void a.addIceCandidate(event.candidate).catch(() => undefined)
  })

  // Echo every ping straight back; count bulk bytes where they arrive.
  let farBulk: RTCDataChannel | null = null
  b.addEventListener('datachannel', (event) => {
    const channel = event.channel
    if (channel.label === 'ping') {
      channel.addEventListener('message', (message) => {
        try {
          channel.send(message.data as string)
        } catch {
          /* closing */
        }
      })
    } else if (channel.label === 'bulk') {
      farBulk = channel
    }
  })

  const ping = a.createDataChannel('ping', { ordered: false, maxRetransmits: 0 })
  const bulk = a.createDataChannel('bulk', { ordered: true })
  bulk.binaryType = 'arraybuffer'

  const opened = Promise.all([waitOpen(ping), waitOpen(bulk)]).then(() => true)
  const timedOut = new Promise<false>((resolve) => setTimeout(() => resolve(false), timeoutMs))

  try {
    const offer = await a.createOffer()
    await a.setLocalDescription(offer)
    await b.setRemoteDescription(offer)
    const answer = await b.createAnswer()
    await b.setLocalDescription(answer)
    await a.setRemoteDescription(answer)
  } catch {
    close()
    return null
  }

  const ok = await Promise.race([opened, timedOut])
  if (!ok) {
    close()
    return null
  }

  return { ping, bulk, bulkFar: () => farBulk, setupMs: now() - started, close }
}

function waitOpen(channel: RTCDataChannel): Promise<void> {
  if (channel.readyState === 'open') return Promise.resolve()

  return new Promise((resolve) => channel.addEventListener('open', () => resolve(), { once: true }))
}

async function measureLatency(
  pair: Pair,
  now: () => number,
  options: MeasureOptions,
): Promise<{ rttMs: number | null; jitterMs: number | null; lossPct: number | null }> {
  const count = options.pings ?? 40
  const interval = options.pingIntervalMs ?? 50
  const sentAt = new Map<number, number>()
  const echoes: number[] = []

  pair.ping.addEventListener('message', (message) => {
    const seq = Number.parseInt(String(message.data), 10)
    const at = sentAt.get(seq)
    if (at === undefined) return
    sentAt.delete(seq)
    echoes.push(now() - at)
  })

  for (let seq = 0; seq < count; seq++) {
    if (options.signal?.aborted) break
    sentAt.set(seq, now())
    try {
      pair.ping.send(String(seq))
    } catch {
      break
    }
    await sleep(interval)
  }
  await sleep(options.pingGraceMs ?? 1000)

  if (echoes.length === 0) return { rttMs: null, jitterMs: null, lossPct: 100 }

  const sorted = [...echoes].sort((x, y) => x - y)
  const median = sorted[Math.floor(sorted.length / 2)]
  let change = 0
  for (let i = 1; i < echoes.length; i++) change += Math.abs(echoes[i] - echoes[i - 1])
  const jitter = echoes.length > 1 ? change / (echoes.length - 1) : 0

  return {
    rttMs: Math.max(1, Math.round(median / 2)),
    jitterMs: Math.round((jitter / 2) * 10) / 10,
    lossPct: Math.round(((count - echoes.length) / count) * 1000) / 10,
  }
}

async function measureSpeed(pair: Pair, now: () => number, options: MeasureOptions): Promise<number | null> {
  const total = options.throughputBytes ?? 4 * 1024 * 1024
  const limit = options.throughputTimeoutMs ?? 5000
  // The far end announces the channel a moment after this end sees it open.
  let far = pair.bulkFar()
  for (let i = 0; !far && i < 40; i++) {
    await sleep(50)
    far = pair.bulkFar()
  }
  if (!far) return null

  let received = 0
  let firstAt: number | null = null
  let lastAt = 0
  far.binaryType = 'arraybuffer'
  far.addEventListener('message', (message) => {
    const data = message.data as ArrayBuffer | Blob | string
    const size = typeof data === 'string' ? data.length : data instanceof ArrayBuffer ? data.byteLength : data.size
    if (firstAt === null) firstAt = now()
    received += size
    lastAt = now()
  })

  const chunk = new Uint8Array(CHUNK_BYTES)
  const started = now()
  pair.bulk.bufferedAmountLowThreshold = 256 * 1024
  let sent = 0
  while (sent < total && now() - started < limit && !options.signal?.aborted) {
    if (pair.bulk.bufferedAmount > 1024 * 1024) {
      await new Promise<void>((resolve) => {
        const done = () => resolve()
        pair.bulk.addEventListener('bufferedamountlow', done, { once: true })
        setTimeout(done, 250)
      })
      continue
    }
    try {
      pair.bulk.send(chunk)
    } catch {
      break
    }
    sent += CHUNK_BYTES
  }

  // Let what was sent arrive, within the same time limit.
  while (received < sent && now() - started < limit + 1500 && !options.signal?.aborted) await sleep(50)

  if (firstAt === null || received < CHUNK_BYTES * 4) return null
  const seconds = Math.max(0.05, (lastAt - started) / 1000)

  return Math.round((received * 8) / 1000 / seconds)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
