/**
 * The aicountly.ice/1 contract, client side: what the API returned, made into one shape.
 *
 * Every AICOUNTLY product's API hands out ICE configuration from the same PHP kit (lib/ice-kit), but
 * through its own endpoint and envelope — Remote nests it as `ice` in a signalling-token response,
 * Connect returns it flat from /calls/config and as `ice` from a room join. normalizeIceConfig()
 * accepts all of them and returns one immutable object the rest of this kit understands.
 *
 * Times are kept relative to *this* clock: the server says "expires in 3600 s", and the client counts
 * from when it received that, so a laptop whose clock is wrong by ten minutes still refreshes in time.
 */

export const ICE_CONTRACT = 'aicountly.ice/1';

/**
 * Relay-only (`relayPolicy: 'enforce'`, lib/ice-kit WEBRTC_TURN_RELAY_POLICY) and there is no relay to use: a call
 * cannot be made, and must not be made any other way. Thrown by rtcConfiguration() instead of building a connection
 * that could only go direct; a product shows it as "calls are unavailable right now" with a retry.
 */
export class RelayUnavailableError extends Error {
  constructor(config = null) {
    super('Relay-only calling, and no relay server can be used right now.');
    this.name = 'RelayUnavailableError';
    this.code = 'relay_unavailable';
    this.admission = config?.admission ?? null;
  }
}

/** Refresh this long before expiry when the server did not say when. */
const DEFAULT_REFRESH_FRACTION = 0.8;

/**
 * @param {unknown} raw  the API's response body (or its `data`)
 * @param {number} [now] ms epoch on this client's clock
 */
export function normalizeIceConfig(raw, now = Date.now()) {
  const outer = isObject(raw) ? raw : {};
  const src = isObject(outer.ice) ? outer.ice : outer;

  // Relay-only is a floor the client keeps whatever else the answer says: `relay`, and no STUN in the servers
  // (they could only gather server-reflexive candidates the policy forbids using).
  const relayOnly = src.relayPolicy === 'enforce';
  const iceServers = relayOnly ? turnOnly(sanitizeServers(src.iceServers)) : sanitizeServers(src.iceServers);
  const hasTurn = iceServers.some((server) => urlsOf(server).some((url) => /^turns?:/i.test(url)));
  const claimed = typeof src.relayAvailable === 'boolean'
    ? src.relayAvailable
    : typeof src.turnConfigured === 'boolean' ? src.turnConfigured : hasTurn;
  // Under relay-only a relay the client cannot actually use (no TURN URL survived) is no relay.
  const relayAvailable = relayOnly ? claimed && hasTurn : claimed;

  const expiresIn = finiteOrNull(src.expiresIn);
  const refreshAfter = finiteOrNull(src.refreshAfter);

  let expiresAt = null;
  if (expiresIn !== null) {
    expiresAt = now + expiresIn * 1000;
  } else if (typeof src.expiresAt === 'string' && Number.isFinite(Date.parse(src.expiresAt))) {
    expiresAt = Date.parse(src.expiresAt);
  }

  let refreshAt = null;
  if (expiresAt !== null) {
    refreshAt = refreshAfter !== null
      ? now + refreshAfter * 1000
      : now + Math.max(0, expiresAt - now) * DEFAULT_REFRESH_FRACTION;
  }

  return Object.freeze({
    contract: typeof src.contract === 'string' ? src.contract : null,
    iceServers,
    iceTransportPolicy: relayOnly || (src.iceTransportPolicy === 'relay' && relayAvailable) ? 'relay' : 'all',
    // 'enforce': every connection relay-only, never downgraded (rtcConfiguration refuses to build one without a relay).
    relayPolicy: relayOnly ? 'enforce' : 'allow',
    iceCandidatePoolSize: clampInt(src.iceCandidatePoolSize, 0, 10),
    relayAvailable,
    relayNodes: sanitizeNodes(src.relayNodes),
    receivedAt: now,
    expiresAt,
    refreshAt,
    degraded: src.degraded === true,
    failover: src.failover === true,
    // On unless the server says otherwise: restarting a relayed connection onto renewed credentials is
    // safe whatever the relay does with an expired one, and an operator turns it off only after
    // measuring (probe.php --expiry-test) that established allocations survive their credential.
    restartOnRenewal: src.restartOnRenewal !== false,
    // Why this client got the relays it did, or none. `denied` means capacity (for its licence tier) —
    // not a misconfiguration — and a product should say so.
    admission: sanitizeAdmission(src.admission),
    // Each relay's STUN endpoint, for timing it before any call (LatencyMeter). No credential.
    latencyTargets: sanitizeTargets(src.latencyTargets),
  });
}

/** Relay-only and nothing to relay through: no call can be made on this config. */
export function relayBlocked(config) {
  return Boolean(config) && config.relayPolicy === 'enforce' && !config.iceServers.some((server) => urlsOf(server).some((url) => /^turns?:/i.test(url)));
}

/**
 * An RTCConfiguration from a normalised config. bundle/rtcp-mux are the only sane values for
 * WebRTC between modern endpoints and are fixed here so no caller forgets them.
 *
 * @param {ReturnType<typeof normalizeIceConfig>} config
 * @param {Partial<RTCConfiguration>} [overrides]
 */
export function rtcConfiguration(config, overrides = {}) {
  // Relay-only: never a connection that could only go direct, and no override loosens it.
  if (relayBlocked(config)) throw new RelayUnavailableError(config);
  const relayOnly = config.relayPolicy === 'enforce';

  return {
    iceServers: config.iceServers.map((server) => ({ ...server, urls: [...urlsOf(server)] })),
    iceTransportPolicy: config.iceTransportPolicy,
    iceCandidatePoolSize: config.iceCandidatePoolSize,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
    ...overrides,
    ...(relayOnly ? { iceTransportPolicy: 'relay' } : {}),
  };
}

/** Whether it is time to ask for fresh credentials. A static credential never needs it. */
export function needsRefresh(config, now = Date.now()) {
  return Boolean(config) && config.refreshAt !== null && now >= config.refreshAt;
}

/** Whether the credentials have expired, or will within `marginMs`. */
export function isExpired(config, now = Date.now(), marginMs = 0) {
  return Boolean(config) && config.expiresAt !== null && now + marginMs >= config.expiresAt;
}

/**
 * Point an existing peer connection at fresh ICE servers.
 *
 * Takes effect for the next gathering — an ICE restart — and leaves the current path alone, which is
 * why a relayed connection is restarted after a refresh (see CredentialRefresher). Returns false when
 * the browser refused, which leaves the old servers in place rather than breaking the connection.
 *
 * @param {RTCPeerConnection} pc
 * @param {ReturnType<typeof normalizeIceConfig>} config
 */
export function applyIceConfig(pc, config) {
  if (!pc || typeof pc.setConfiguration !== 'function' || pc.signalingState === 'closed') return false;

  try {
    const current = typeof pc.getConfiguration === 'function' ? pc.getConfiguration() : {};
    pc.setConfiguration({
      ...current,
      iceServers: rtcConfiguration(config).iceServers,
      // New credentials never loosen a relay-only connection: whoever chose relay-only (the relay policy, a
      // forced-relay diagnostic, a relay check) keeps it, or the restart that follows would quietly go direct.
      iceTransportPolicy: current.iceTransportPolicy === 'relay' || config.relayPolicy === 'enforce' ? 'relay' : config.iceTransportPolicy,
    });

    return true;
  } catch {
    return false;
  }
}

/**
 * Which relay node a STUN/TURN URL belongs to — for attributing a relay candidate or an ICE error.
 * Matches the exact URL first, then host and port, since browsers report URLs inconsistently.
 *
 * @returns {{id: string, label: string, region: string}|null}
 */
export function relayNodeForUrl(config, url) {
  if (!config || typeof url !== 'string' || url === '') return null;

  const target = hostPort(url);
  for (const node of config.relayNodes) {
    if (node.urls.includes(url)) return node;
  }
  for (const node of config.relayNodes) {
    if (target && node.urls.some((candidate) => hostPort(candidate) === target)) return node;
  }

  return null;
}

/** `turns:host:443?transport=tcp` → `host:443`. */
export function hostPort(url) {
  const match = /^(?:stuns?|turns?):(\[[^\]]+\]|[^:?/]+)(?::(\d+))?/i.exec(String(url));
  if (!match) return null;
  const secure = /^(stuns|turns):/i.test(url);

  return `${match[1].toLowerCase()}:${match[2] ?? (secure ? '5349' : '3478')}`;
}

function sanitizeServers(value) {
  if (!Array.isArray(value)) return [];

  const servers = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const urls = urlsOf(entry).filter((url) => /^(stuns?|turns?):\S+$/i.test(url));
    if (urls.length === 0) continue;

    const server = { urls };
    if (typeof entry.username === 'string') server.username = entry.username;
    if (typeof entry.credential === 'string') server.credential = entry.credential;
    servers.push(Object.freeze(server));
  }

  return Object.freeze(servers);
}

/** TURN URLs only: what is left of the servers under relay-only. */
function turnOnly(servers) {
  const kept = [];
  for (const server of servers) {
    const urls = server.urls.filter((url) => /^turns?:/i.test(url));
    if (urls.length > 0) kept.push(Object.freeze({ ...server, urls }));
  }

  return Object.freeze(kept);
}

function sanitizeTargets(value) {
  if (!Array.isArray(value)) return Object.freeze([]);

  return Object.freeze(value.filter(isObject).map((target) => Object.freeze({
    id: String(target.id ?? ''),
    label: String(target.label ?? target.id ?? ''),
    region: String(target.region ?? ''),
    url: typeof target.url === 'string' && /^stun:\S+$/i.test(target.url) ? target.url : '',
  })).filter((target) => target.id !== '' && target.url !== ''));
}

function sanitizeNodes(value) {
  if (!Array.isArray(value)) return Object.freeze([]);

  return Object.freeze(value.filter(isObject).map((node) => Object.freeze({
    id: String(node.id ?? ''),
    label: String(node.label ?? node.id ?? ''),
    region: String(node.region ?? ''),
    priority: Number.isFinite(node.priority) ? node.priority : 100,
    status: String(node.status ?? ''),
    health: String(node.health ?? 'unknown'),
    // normal | busy | overloaded | full — the node's load as the server sees it.
    load: String(node.load ?? 'normal'),
    urls: Object.freeze(Array.isArray(node.urls) ? node.urls.filter((u) => typeof u === 'string') : []),
  })).filter((node) => node.id !== ''));
}

const ADMISSION_OUTCOMES = ['admitted', 'unmetered', 'denied', 'unconfigured'];

function sanitizeAdmission(value) {
  const src = isObject(value) ? value : {};

  return Object.freeze({
    tier: src.tier === 'paid' ? 'paid' : 'free',
    outcome: ADMISSION_OUTCOMES.includes(src.outcome) ? src.outcome : 'unmetered',
    reason: typeof src.reason === 'string' ? src.reason.slice(0, 40) : 'ok',
    mode: typeof src.mode === 'string' ? src.mode.slice(0, 12) : 'off',
  });
}

export function urlsOf(server) {
  if (!server) return [];
  if (typeof server.urls === 'string') return [server.urls];

  return Array.isArray(server.urls) ? server.urls.filter((url) => typeof url === 'string') : [];
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function clampInt(value, min, max) {
  const n = Number.isFinite(value) ? Math.trunc(value) : 0;

  return Math.max(min, Math.min(max, n));
}
