import { describe, expect, it } from 'vitest'

import { measureRelay, urlsForTransport } from './measureRelay'
import type { ConnectionCheckNode } from '../../types/remote'

/**
 * A pair of in-memory peer connections: the second one created is the first one's far end. Each
 * message takes `delayMs` each way; every `dropEvery`-th unreliable message is lost; a connection
 * whose only URL uses a transport in `blocked` never connects.
 */
function fakePeers(opts: { delayMs?: number; dropEvery?: number; blocked?: string[] } = {}) {
  const delay = opts.delayMs ?? 4
  const instances: FakePeer[] = []

  class FakeChannel extends EventTarget {
    readyState: RTCDataChannelState = 'connecting'
    bufferedAmount = 0
    bufferedAmountLowThreshold = 0
    binaryType: BinaryType = 'arraybuffer'
    partner: FakeChannel | null = null
    sentCount = 0
    constructor(
      public label: string,
      public reliable: boolean,
    ) {
      super()
    }
    send(data: unknown) {
      this.sentCount += 1
      if (!this.reliable && opts.dropEvery && this.sentCount % opts.dropEvery === 0) return
      const target = this.partner
      setTimeout(() => target?.dispatchEvent(new MessageEvent('message', { data })), delay)
    }
    open() {
      this.readyState = 'open'
      this.dispatchEvent(new Event('open'))
    }
  }

  class FakePeer extends EventTarget {
    channels: FakeChannel[] = []
    blocked: boolean
    closed = false
    constructor(config: RTCConfiguration) {
      super()
      const url = String((config.iceServers?.[0]?.urls as string[])[0])
      const transport = url.startsWith('turns:') ? 'tls' : /transport=tcp/.test(url) ? 'tcp' : 'udp'
      this.blocked = (opts.blocked ?? []).includes(transport)
      instances.push(this)
    }
    createDataChannel(label: string, init?: RTCDataChannelInit) {
      const channel = new FakeChannel(label, init?.maxRetransmits !== 0)
      this.channels.push(channel)
      return channel as unknown as RTCDataChannel
    }
    async createOffer() {
      return { type: 'offer', sdp: 'o' } as RTCSessionDescriptionInit
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'a' } as RTCSessionDescriptionInit
    }
    async setLocalDescription() {}
    async setRemoteDescription(description: RTCSessionDescriptionInit) {
      if (description.type !== 'answer' || this.blocked) return
      const far = instances[instances.indexOf(this) + 1]
      setTimeout(() => {
        for (const near of this.channels) {
          const mirror = new FakeChannel(near.label, near.reliable)
          near.partner = mirror
          mirror.partner = near
          far.dispatchEvent(Object.assign(new Event('datachannel'), { channel: mirror }))
          mirror.open()
          near.open()
        }
      }, delay)
    }
    async addIceCandidate() {}
    close() {
      this.closed = true
    }
  }

  return { Peer: FakePeer as unknown as typeof RTCPeerConnection, instances }
}

const node: ConnectionCheckNode = {
  id: 'mum',
  label: 'Mumbai',
  region: 'in-west',
  status: 'active',
  health: 'up',
  preferred: true,
  stunUrls: [],
  iceServers: [
    {
      urls: [
        'turn:turn-mum.example:3478?transport=udp',
        'turn:turn-mum.example:3478?transport=tcp',
        'turns:turn-mum.example:443?transport=tcp',
      ],
      username: '1:check-x',
      credential: 'c',
    },
  ],
}

const quick = { pings: 10, pingIntervalMs: 2, pingGraceMs: 60, throughputBytes: 256 * 1024, throughputTimeoutMs: 300, connectTimeoutMs: 200 }

describe('urlsForTransport', () => {
  it('picks each transport out of a node’s URLs', () => {
    const urls = node.iceServers[0].urls
    expect(urlsForTransport(urls, 'udp')).toEqual([urls[0]])
    expect(urlsForTransport(urls, 'tcp')).toEqual([urls[1]])
    expect(urlsForTransport(urls, 'tls')).toEqual([urls[2]])
  })
})

describe('measuring one relay region', () => {
  it('connects over UDP and measures round trip, loss and speed, then closes everything', async () => {
    const { Peer, instances } = fakePeers({ delayMs: 4 })

    const result = await measureRelay(node, { ...quick, RTCPeerConnection: Peer })

    expect(result.reachable).toBe(true)
    expect(result.transport).toBe('udp')
    expect(result.lossPct).toBe(0)
    // Each echo crosses the path twice (4 ms x 2 legs x 2), and the relay round trip is half of that.
    expect(result.rttMs).toBeGreaterThanOrEqual(4)
    expect(result.downKbps).not.toBeNull()
    expect(result.grade).not.toBe('FAILED')
    expect(instances.every((pc) => pc.closed)).toBe(true)
  })

  it('falls back to TCP, then TLS on 443, when a network blocks UDP', async () => {
    const { Peer } = fakePeers({ blocked: ['udp', 'tcp'] })

    const result = await measureRelay(node, { ...quick, RTCPeerConnection: Peer })

    expect(result.transport).toBe('tls')
    expect(result.reachable).toBe(true)
  })

  it('counts pings that never come back as lost', async () => {
    const { Peer } = fakePeers({ dropEvery: 5 })

    const result = await measureRelay(node, { ...quick, RTCPeerConnection: Peer })

    // Every fifth message each way is dropped: 2 of 10 pings out, and some echoes back.
    expect(result.lossPct).toBeGreaterThanOrEqual(20)
  })

  it('reports a region it cannot reach on any transport as failed', async () => {
    const { Peer } = fakePeers({ blocked: ['udp', 'tcp', 'tls'] })

    const result = await measureRelay(node, { ...quick, RTCPeerConnection: Peer })

    expect(result).toMatchObject({ reachable: false, transport: null, grade: 'FAILED', rttMs: null })
  })
})
