/**
 * How far this client is from each relay node, measured — the best signal there is for choosing between
 * regional peers, because it is the real network path rather than a guess from an address.
 *
 * Method (1.3.0): one STUN binding to each node's STUN endpoint over UDP (`stun:<host>:3478`; coturn answers it
 * on its TURN port without a credential), through a throwaway peer connection that knows only that one server,
 * timed from the offer to the first server-reflexive candidate. Every node is timed the SAME way, whatever a
 * grant offers it over — 1.2.0 timed a relay allocation on the cheapest URL a grant listed, which for a client's
 * second node is TLS on 443 only, so that node always looked slower than it is. No credential, no allocation, no
 * lease: it can run before the first call, which is when the server needs it.
 *
 * The number includes local candidate gathering, so it is not the bare RTT — but that part is the same for every
 * node, rounds alternate which node goes first, and the fastest of the samples counts, so the comparison is fair.
 *
 * Targets come from the API's `latencyTargets` (Connect's /calls/config, settings-only answers included); a grant
 * without them is timed at each relay node's host on UDP 3478.
 *
 * The result is sent back with the next request for credentials (`rtt: {nodeId: ms}` and `region`, the region of
 * the nearest node), where the server uses it for that client and folds it into what it has learned for the
 * region. It is advice: a wrong or invented value changes which node a client is offered first and nothing else.
 */

import { hostPort } from './iceConfig.js';

const STORAGE_KEY = 'aicountly.ice.rtt';
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const STUN_PORT = 3478;

export class LatencyMeter {
  /**
   * @param {object} [options]
   * @param {Storage|null} [options.storage]  where to remember the last measurement (default localStorage if usable)
   * @param {() => number} [options.now]
   * @param {(config: RTCConfiguration) => RTCPeerConnection} [options.createConnection]
   * @param {number} [options.timeoutMs]  per sample
   * @param {number} [options.samples]    per node (rounds; each round starts with a different node); the fastest counts
   * @param {number} [options.ttlMs]      how long a stored measurement is trusted
   */
  constructor(options = {}) {
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.now = options.now ?? (() => (typeof performance !== 'undefined' ? performance.timeOrigin + performance.now() : Date.now()));
    this.createConnection = options.createConnection ?? ((config) => new RTCPeerConnection(config));
    this.timeoutMs = options.timeoutMs ?? 3000;
    this.samples = options.samples ?? 2;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.memory = null;
    this.running = null;
  }

  /** The last fresh measurement as `{nodeId: ms}`, or undefined when there is none worth sending. */
  latest() {
    const entry = this.fresh();

    return entry && Object.keys(entry.rtt).length > 0 ? { ...entry.rtt } : undefined;
  }

  /** The region of the nearest node in the last fresh measurement (`in-west`), or undefined. */
  latestRegion() {
    return this.fresh()?.region || undefined;
  }

  /** What to send with a request for credentials: `{rtt, region}`, each only when known. */
  advice() {
    const rtt = this.latest();
    const region = rtt ? this.latestRegion() : undefined;

    return { ...(rtt ? { rtt } : {}), ...(region ? { region } : {}) };
  }

  /** Whether a measurement is due: none, or older than `ttlMs`. */
  stale() {
    return this.fresh() === null;
  }

  fresh() {
    const entry = this.memory ?? this.restore();

    return entry && this.now() - entry.at <= this.ttlMs ? entry : null;
  }

  /**
   * Time every relay node a config names. Nodes that cannot be timed (unreachable, UDP blocked) are left out.
   * Concurrent calls share one run.
   *
   * @param {import('./iceConfig.js').IceConfig|null} config
   * @returns {Promise<Record<string, number>>}
   */
  measure(config) {
    const targets = latencyTargetsOf(config);
    if (targets.length === 0) return Promise.resolve({});
    this.running ??= this.run(targets).finally(() => { this.running = null; });

    return this.running;
  }

  async run(targets) {
    const best = {};
    for (let round = 0; round < Math.max(1, this.samples); round++) {
      // Each round starts with a different node, so none is always the one that pays for a cold network stack.
      const order = targets.map((_, i) => targets[(i + round) % targets.length]);
      for (const target of order) {
        const ms = await this.sample(target.url);
        if (ms !== null && (best[target.id] === undefined || ms < best[target.id])) best[target.id] = ms;
      }
    }

    const rtt = {};
    for (const [id, ms] of Object.entries(best)) rtt[id] = Math.max(1, Math.min(3000, Math.round(ms)));

    this.memory = { at: this.now(), rtt, region: nearestRegion(rtt, targets) };
    this.persist();

    return { ...rtt };
  }

  /** @returns {Promise<number|null>} ms from the offer to the first server-reflexive candidate, or null */
  async sample(url) {
    let pc;
    try {
      pc = this.createConnection({ iceServers: [{ urls: [url] }], iceTransportPolicy: 'all', iceCandidatePoolSize: 0 });
    } catch {
      return null;
    }

    try {
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), this.timeoutMs);
        let started = this.now();
        pc.addEventListener('icecandidate', (event) => {
          if (event.candidate && /\btyp srflx\b/.test(event.candidate.candidate ?? '')) {
            clearTimeout(timer);
            resolve(this.now() - started);
          }
        });
        pc.createDataChannel('rtt');
        pc.createOffer()
          .then((offer) => { started = this.now(); return pc.setLocalDescription(offer); })
          .catch(() => { clearTimeout(timer); resolve(null); });
      });
    } finally {
      try { pc.close(); } catch { /* already closed */ }
    }
  }

  restore() {
    try {
      const raw = this.storage?.getItem(STORAGE_KEY);
      const entry = raw ? JSON.parse(raw) : null;
      if (entry && typeof entry.at === 'number' && entry.rtt && typeof entry.rtt === 'object') {
        this.memory = {
          at: entry.at,
          rtt: Object.fromEntries(Object.entries(entry.rtt).filter(([, v]) => Number.isFinite(v))),
          region: typeof entry.region === 'string' && /^[a-z0-9][a-z0-9-]{0,23}$/.test(entry.region) ? entry.region : '',
        };

        return this.memory;
      }
    } catch { /* storage unavailable or corrupt: measure again */ }

    return null;
  }

  persist() {
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify(this.memory));
    } catch { /* private mode: the in-memory value still serves this page */ }
  }
}

/**
 * What to time for a config: its `latencyTargets`, else each relay node's host on UDP 3478.
 *
 * @returns {Array<{id: string, region: string, url: string}>}
 */
export function latencyTargetsOf(config) {
  if (!config) return [];
  if (Array.isArray(config.latencyTargets) && config.latencyTargets.length > 0) {
    return config.latencyTargets.filter((t) => t && t.id && /^stun:\S+$/i.test(t.url ?? ''));
  }

  const targets = [];
  for (const node of config.relayNodes ?? []) {
    const host = node.urls.map((url) => hostPort(url)?.replace(/:\d+$/, '')).find(Boolean);
    if (host) targets.push({ id: node.id, region: node.region ?? '', url: `stun:${host}:${STUN_PORT}` });
  }

  return targets;
}

/** The region of the node with the lowest round trip, or '' when none was timed or it has no region. */
export function nearestRegion(rtt, targets) {
  let bestId = null;
  for (const [id, ms] of Object.entries(rtt)) {
    if (bestId === null || ms < rtt[bestId]) bestId = id;
  }

  return targets.find((t) => t.id === bestId)?.region ?? '';
}

function defaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}
