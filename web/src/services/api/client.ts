/**
 * The one place the browser talks to the Remote API.
 *
 * Everything goes through {@link apiFetch}: authentication, the guest token,
 * the launch-context header, timeouts, and — most importantly — turning a
 * structured backend error into a {@link RemoteApiError} carrying its machine
 * code. Screens switch on that code to show a written explanation instead of a
 * status number (§39), which only works because no component is allowed to call
 * `fetch` on its own.
 */

import { getApiBaseUrl } from '../../config'
import { ensureSesKey, AuthError } from '../../auth/portal'
import { getTwoStepToken } from '../../auth/tokens'
import { requestTwoStep } from '../twoStepPrompt'
import type { TwoStepReason } from '../twoStepPrompt'
import { activeCompanyForRestrictions, noteRestrictedResponse } from '../companyRestriction'
import { PLAN_LIMIT_CODE, planLimitFromError, planLimitMessage } from '../planLimit'

const REQUEST_TIMEOUT_MS = 20_000

/** Where a guest's session credential lives for the life of the tab. */
const GUEST_TOKEN_KEY = 'remote:guestToken'

/**
 * A failure the API described.
 *
 * `code` is the contract — `SURFACE_NOT_ALLOWED`, `INVITATION_EXPIRED`,
 * `COMPANY_ACCESS_DENIED`. `message` is already written for a person to read,
 * so it is safe to show as-is when a screen has nothing more specific.
 */
export class RemoteApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, status: number, details: Record<string, unknown> = {}) {
    // 402 PLAN_LIMIT_REACHED (CONTRACTS §3.6): one sentence naming the limit and who can change it.
    const planLimit = planLimitFromError(status, code, details)
    super(planLimit ? planLimitMessage(planLimit) : message)
    this.name = 'RemoteApiError'
    this.code = planLimit ? PLAN_LIMIT_CODE : code
    this.status = status
    this.details = planLimit ? { ...details, ...planLimit } : details
  }

  /** True when retrying might genuinely work — used to decide whether to offer it. */
  get isRetryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500
  }
}

// ---------------------------------------------------------------------------
// Support reference
// ---------------------------------------------------------------------------

/**
 * A fresh X-Request-Id for one call (32 hex). The API logs a failure under the
 * id it was sent and answers it back as `request_id`, so a 5xx can show it as
 * "Ref: …" — what support searches the server log for (find-ref workflow).
 */
export function newRequestId(): string {
  const bytes = new Uint8Array(16)
  try {
    crypto.getRandomValues(bytes)
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The reference a failed call was logged under: the body's, else the header's, else the one sent. */
function referenceOf(response: Response, payload: unknown, sent: string): string {
  const body = payload as { request_id?: unknown; error?: { request_id?: unknown } } | null
  const fromBody = body?.request_id ?? body?.error?.request_id
  if (typeof fromBody === 'string' && fromBody.trim() !== '') return fromBody.trim()
  const fromHeader = response.headers?.get?.('X-Request-Id')?.trim() ?? ''
  return fromHeader !== '' ? fromHeader : sent
}

/** A 5xx message carries the reference, even when the server sent no body at all. */
function withReference(message: string, response: Response, payload: unknown, sent: string): string {
  if (response.status < 500) return message
  const ref = referenceOf(response, payload, sent)
  return ref !== '' && !message.includes(ref) ? `${message} (Ref: ${ref})` : message
}

// ---------------------------------------------------------------------------
// Guest credential
// ---------------------------------------------------------------------------

/**
 * A guest has no AICOUNTLY account, so a redeemed invitation returns a token
 * bound to one participant in one session.
 *
 * It lives in `sessionStorage`, not `localStorage`: it is scoped to this one
 * visit, and leaving it behind in a shared browser after the tab closes would
 * be exactly the wrong default for a credential that admits someone to a
 * screen-sharing session.
 */
export function setGuestToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(GUEST_TOKEN_KEY, token)
    else sessionStorage.removeItem(GUEST_TOKEN_KEY)
  } catch {
    /* private mode — the token simply does not survive a reload */
  }
}

export function getGuestToken(): string | null {
  try {
    return sessionStorage.getItem(GUEST_TOKEN_KEY)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Launch context (§6C)
// ---------------------------------------------------------------------------

let launchContextToken: string | null = null

/**
 * Hold the signed context another AICOUNTLY product sent us.
 *
 * It is kept in memory only and sent on the requests that can consume it. The
 * backend burns its `jti` on first use, so a second request carrying the same
 * token is rejected as a replay — which is why it is cleared as soon as it has
 * been spent.
 */
export function setLaunchContextToken(token: string | null): void {
  launchContextToken = token
}

export function consumeLaunchContextToken(): string | null {
  const token = launchContextToken
  launchContextToken = null

  return token
}

export function peekLaunchContextToken(): string | null {
  return launchContextToken
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

interface ApiOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  /** Send (and spend) the launch-context header on this request. */
  withLaunchContext?: boolean
  /** Skip authentication entirely — only the anonymous invitation redemption. */
  anonymous?: boolean
  signal?: AbortSignal
  /**
   * Let the request outlive the page that made it — for the one call made as the page goes away
   * (leaving a session on `pagehide`), which a browser otherwise cancels with the page.
   */
  keepalive?: boolean
}

interface ApiEnvelope<T> {
  data: T
  meta?: Record<string, unknown>
}

async function authorization(anonymous: boolean): Promise<string | null> {
  const guestToken = getGuestToken()
  if (guestToken) return `Bearer ${guestToken}`

  if (anonymous) return null

  // Minting a ses_key from the long-lived auth_token happens in the portal
  // module; concurrent callers there share one request.
  const sesKey = await ensureSesKey()

  return `Bearer ${sesKey}`
}

/** The header Remote's own two-step verification token travels in. */
export const TWO_STEP_HEADER = 'X-Remote-Two-Step'

/** The refusal of a signed-in call from a browser that has not passed two-step verification (recently enough). */
export const TWO_STEP_REQUIRED = 'TWO_STEP_REQUIRED'

/**
 * This browser's two-step verification token, on a signed-in call. Never on a
 * guest's (a guest has no account, and no token is asked of them) nor on the
 * anonymous redemption.
 */
function addTwoStepHeader(headers: Record<string, string>, anonymous: boolean): void {
  if (anonymous || getGuestToken()) return

  const token = getTwoStepToken()
  if (token) headers[TWO_STEP_HEADER] = token
}

/**
 * Run a call, and when the API answers `TWO_STEP_REQUIRED`, ask for a code and
 * run it once more — so every screen gets "enter your code, and carry on"
 * without knowing two-step verification exists.
 *
 * Once only: a second refusal is the answer. A token that changed while the
 * call was out (a code entered in another tab) is simply tried, without
 * asking. A prompt the person cancels hands the screen the original refusal,
 * whose message says what the code was for.
 */
async function withTwoStep<T>(attempt: () => Promise<T>): Promise<T> {
  const sent = getTwoStepToken()

  try {
    return await attempt()
  } catch (error) {
    if (!(error instanceof RemoteApiError) || error.code !== TWO_STEP_REQUIRED || getGuestToken()) throw error

    if (getTwoStepToken() === sent) {
      // A refusal that names its purpose comes from unattended access, the only
      // thing two-step guards unless the whole account is locked: a dialog for
      // that one action, which can be cancelled, never the lock over every page.
      const reason: TwoStepReason =
        error.details.reason === 'STEP_UP' || typeof error.details.purpose === 'string' ? 'STEP_UP' : 'SESSION'
      try {
        await requestTwoStep(reason, error.message)
      } catch {
        throw error
      }
    }

    return attempt()
  }
}

/**
 * What a failed attempt to get a session key means to the person (I-16).
 *
 * Only the portal's refusal (401/403) says their sign-in is over. A portal that
 * timed out, was unreachable or answered 5xx has said nothing about it, so the
 * person is told the service is unavailable, keeps their session, and can retry.
 */
function authFailure(error: AuthError): RemoteApiError {
  if (error.status === 401 || error.status === 403) {
    return new RemoteApiError('UNAUTHENTICATED', 'Your session has expired. Sign in again.', 401)
  }
  return new RemoteApiError(
    'AUTH_UNAVAILABLE',
    'The AICOUNTLY sign-in service is temporarily unavailable. You are still signed in — try again in a moment.',
    503,
    { retryable: true },
  )
}

/**
 * Call the Remote API and unwrap `{ data }`.
 *
 * @throws {RemoteApiError} for every failure, including a network one — so a
 *         caller has exactly one thing to catch.
 */
export function apiFetch<T>(path: string, options: ApiOptions = {}): Promise<T> {
  return withTwoStep(() => apiFetchOnce<T>(path, options))
}

async function apiFetchOnce<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const { method = 'GET', body, withLaunchContext = false, anonymous = false, signal, keepalive = false } = options

  const requestId = newRequestId()
  const headers: Record<string, string> = { Accept: 'application/json', 'X-Request-Id': requestId }

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }

  try {
    const auth = await authorization(anonymous)
    if (auth) headers.Authorization = auth
  } catch (error) {
    // A failure to mint a session key is an authentication failure, not a
    // failure of whatever the caller was trying to do.
    if (error instanceof AuthError) {
      throw authFailure(error)
    }
    throw error
  }
  addTwoStepHeader(headers, anonymous)

  if (withLaunchContext) {
    const context = consumeLaunchContextToken()
    if (context) headers['X-Remote-Context'] = context
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  // An external abort (a component unmounting) must also stop the request.
  const onExternalAbort = () => controller.abort()
  signal?.addEventListener('abort', onExternalAbort)

  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/v1/remote${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      ...(keepalive ? { keepalive: true } : {}),
    })
  } catch (error) {
    if (signal?.aborted) {
      throw new RemoteApiError('ABORTED', 'The request was cancelled.', 0)
    }
    if ((error as Error)?.name === 'AbortError') {
      throw new RemoteApiError('TIMEOUT', 'That took too long. Check your connection and try again.', 0)
    }

    throw new RemoteApiError('NETWORK_ERROR', 'We could not reach AICOUNTLY Remote. Check your connection.', 0)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onExternalAbort)
  }

  if (response.status === 204) {
    return undefined as T
  }

  const text = await response.text()
  let payload: unknown = null

  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  }

  if (!response.ok) {
    // 423 COMPANY_RESTRICTED: the organisation's subscription lapsed and it is read-only (Manage's company
    // lifecycle). Recorded for the read-only banner, which also raises a toast; the error still throws.
    noteRestrictedResponse(activeCompanyForRestrictions(), response.status, payload)
    const error = (payload as { error?: { code?: string; message?: string; details?: Record<string, unknown> } })?.error

    throw new RemoteApiError(
      error?.code ?? 'REQUEST_FAILED',
      withReference(error?.message ?? 'Something went wrong. Please try again.', response, payload, requestId),
      response.status,
      error?.details ?? {},
    )
  }

  return (payload as ApiEnvelope<T>)?.data as T
}

/** Same as {@link apiFetch}, but also returns the `meta` block (totals, paging). */
export function apiFetchWithMeta<T>(
  path: string,
  options: ApiOptions = {},
): Promise<{ data: T; meta: Record<string, unknown> }> {
  return withTwoStep(() => apiFetchWithMetaOnce<T>(path, options))
}

async function apiFetchWithMetaOnce<T>(
  path: string,
  options: ApiOptions = {},
): Promise<{ data: T; meta: Record<string, unknown> }> {
  const { method = 'GET', body, anonymous = false, signal } = options

  const requestId = newRequestId()
  const headers: Record<string, string> = { Accept: 'application/json', 'X-Request-Id': requestId }
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  try {
    const auth = await authorization(anonymous)
    if (auth) headers.Authorization = auth
  } catch (error) {
    if (error instanceof AuthError) throw authFailure(error)
    throw error
  }
  addTwoStepHeader(headers, anonymous)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const onExternalAbort = () => controller.abort()
  signal?.addEventListener('abort', onExternalAbort)

  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/v1/remote${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError' && !signal?.aborted) {
      throw new RemoteApiError('TIMEOUT', 'That took too long. Check your connection and try again.', 0)
    }
    throw new RemoteApiError('NETWORK_ERROR', 'We could not reach AICOUNTLY Remote. Check your connection.', 0)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onExternalAbort)
  }

  const text = await response.text()
  type MetaPayload = ApiEnvelope<T> & { error?: { code: string; message: string; details?: Record<string, unknown> } }
  let payload: MetaPayload | null = null
  if (text) {
    try {
      payload = JSON.parse(text) as MetaPayload
    } catch {
      // A body that is not JSON (an HTML error page): the status and the reference still say what happened.
      payload = null
    }
  }

  if (!response.ok) {
    noteRestrictedResponse(activeCompanyForRestrictions(), response.status, payload)
    throw new RemoteApiError(
      payload?.error?.code ?? 'REQUEST_FAILED',
      withReference(payload?.error?.message ?? 'Something went wrong. Please try again.', response, payload, requestId),
      response.status,
      payload?.error?.details ?? {},
    )
  }

  return { data: payload?.data as T, meta: payload?.meta ?? {} }
}

/**
 * A text download (the audit trail's CSV). Same authentication and error
 * mapping as {@link apiFetch}; `partial` is the server saying the export was
 * cut at its row cap.
 */
export function apiFetchText(path: string): Promise<{ text: string; partial: boolean }> {
  return withTwoStep(() => apiFetchTextOnce(path))
}

async function apiFetchTextOnce(path: string): Promise<{ text: string; partial: boolean }> {
  const requestId = newRequestId()
  const headers: Record<string, string> = { Accept: 'text/csv', 'X-Request-Id': requestId }

  try {
    const auth = await authorization(false)
    if (auth) headers.Authorization = auth
  } catch (error) {
    if (error instanceof AuthError) throw authFailure(error)
    throw error
  }
  addTwoStepHeader(headers, false)

  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/v1/remote${path}`, { headers })
  } catch {
    throw new RemoteApiError('NETWORK_ERROR', 'We could not reach AICOUNTLY Remote. Check your connection.', 0)
  }

  const text = await response.text()

  if (!response.ok) {
    let parsed: { error?: { code?: string; message?: string } } | null = null
    try {
      parsed = JSON.parse(text) as { error?: { code?: string; message?: string } }
    } catch {
      parsed = null
    }
    const error = parsed?.error
    throw new RemoteApiError(
      error?.code ?? 'REQUEST_FAILED',
      withReference(error?.message ?? 'Something went wrong. Please try again.', response, parsed, requestId),
      response.status,
    )
  }

  return { text, partial: response.headers.get('X-Audit-Export-Partial') === 'true' }
}
