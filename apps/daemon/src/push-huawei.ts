/**
 * Huawei Push Kit V3 client.
 *
 * Two-stage authentication:
 * 1. A short-lived PS256 (`SHA256withRSA/PSS`) JWT assertion (`kid`, `typ`, `alg`, `iss`, `aud`, `iat`, `exp`) is
 *    exchanged at the OAuth token endpoint for an `access_token`.
 * 2. Only that `access_token` (never the JWT assertion) is sent as `Authorization: Bearer …` to
 *    `POST /v3/{projectId}/messages:send` together with `push-type: 0`.
 *
 * Both the assertion and the access token are cached in memory only and refreshed 300 seconds before expiry.
 * Responses are reduced to safe fields (`code`, `requestId`, `reasonKey`) immediately: raw `msg`/`illegalTokens`
 * content (which can echo the original Push token) never leaves this module.
 */
import { constants, createPrivateKey, sign, type KeyObject } from 'node:crypto'
import type { HuaweiPushConfig } from './push-config'
import { sanitizePushText, sanitizeReasonKey, stripKnownSecrets } from './push-crypto'

export const HUAWEI_PUSH_CATEGORY = 'MARKETING'
/** The JWT assertion audience is always Huawei's official OAuth token endpoint, regardless of endpoint overrides. */
export const HUAWEI_PUSH_JWT_AUDIENCE = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token'
export const HUAWEI_PUSH_JWT_TTL_SECONDS = 3600
export const HUAWEI_PUSH_TTL_SECONDS = 3600
export const HUAWEI_PUSH_REFRESH_MARGIN_MS = 300_000
/** Delays before retry #1, #2 and #3 for transient failures (network, 502/503, 81000001, 80300029). */
export const HUAWEI_PUSH_RETRY_DELAYS_MS = [1_000, 5_000, 30_000] as const

const CODE_REASON: Record<string, string> = {
  '80000000': 'ok',
  '80100000': 'illegalTokens',
  '80300007': 'tokenInvalid',
  '80300029': 'tooManyRequests',
  '81000001': 'internalError',
  '80200001': 'oauthFailed',
  '80200003': 'authError',
}

const INVALID_TOKEN_CODES = new Set(['80100000', '80300007'])
const INVALID_TOKEN_REASONS = new Set(['illegalTokens', 'tokenInvalid', 'tokenFormatError', 'tokenPlatformNotSupport'])
const RETRYABLE_CODES = new Set(['81000001', '80300029'])

export interface PushNotification {
  title: string
  body: string
  testMessage?: boolean
  ttlSeconds?: number
}

export type HuaweiSendOutcome = 'accepted' | 'invalid_token' | 'retryable' | 'permanent'

export interface HuaweiSendResult {
  outcome: HuaweiSendOutcome
  reasonKey: string
  code?: string
  requestId?: string
  httpStatus?: number
}

/** Builds the fixed V3 ALERT payload. `clickAction` is always `{ actionType: 0 }`; no URI/route/action can be injected. */
export function buildHuaweiPayload(token: string, notification: PushNotification): Record<string, unknown> {
  const testMessage = notification.testMessage === true
  const requestedTtl = Number.isFinite(notification.ttlSeconds) ? Math.floor(notification.ttlSeconds!) : HUAWEI_PUSH_TTL_SECONDS
  const ttl = Math.max(1, Math.min(requestedTtl, 86_400))
  const title = sanitizePushText(notification.title, [token], 80) || '糯糯'
  const body = sanitizePushText(notification.body, [token], 200) || '有一条新的待处理事项'
  return {
    validate_only: false,
    message: {
      token: [token],
      notification: {
        title,
        body,
        category: HUAWEI_PUSH_CATEGORY,
        clickAction: { actionType: 0 },
      },
      pushOptions: {
        testMessage,
        ttl: `${ttl}s`,
      },
    },
  }
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function illegalTokensPresent(...objects: (Record<string, unknown> | undefined)[]): boolean {
  for (const obj of objects) {
    if (!obj) continue
    for (const key of ['illegalTokens', 'illegal_tokens', 'illegalToken', 'illegal_token']) {
      const value = obj[key]
      if (Array.isArray(value) ? value.length > 0 : typeof value === 'string' ? value.length > 0 : Boolean(value)) return true
    }
  }
  return false
}

function nestedMessage(body: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const raw = body?.msg ?? body?.message
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
    } catch { return undefined }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
}

function deriveReasonKey(body: Record<string, unknown> | undefined, nested: Record<string, unknown> | undefined, code: string | undefined, token: string): string | undefined {
  for (const obj of [nested, body]) {
    if (!obj) continue
    for (const key of ['reasonKey', 'reason', 'errorReason', 'subReason', 'failureReason']) {
      const value = obj[key]
      if (typeof value === 'string' && value.trim()) {
        const safe = sanitizeReasonKey(value, [token])
        if (safe) return safe
      }
    }
  }
  if (illegalTokensPresent(nested, body)) return 'illegalTokens'
  if (code) return CODE_REASON[code] ?? `code_${code.replace(/[^0-9A-Za-z_]/g, '')}`
  return undefined
}

/** Token-stripped, charset-whitelisted identifier; anything abnormal becomes undefined instead of leaking raw text. */
function safeIdentifier(raw: unknown, token: string, maxLength: number): string | undefined {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined
  const stripped = stripKnownSecrets(String(raw), [token]).trim()
  if (!stripped || stripped.includes('[REDACTED]')) return undefined
  const pattern = new RegExp(`^[A-Za-z0-9_.:-]{1,${maxLength}}$`)
  return pattern.test(stripped) ? stripped : undefined
}

function parseSafeResponse(status: number, ok: boolean, text: string, token: string): HuaweiSendResult {
  let body: Record<string, unknown> | undefined
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
  } catch { body = undefined }
  const nested = nestedMessage(body)
  const code = safeIdentifier(body?.code, token, 32)
  let requestId = safeIdentifier(body?.requestId, token, 128) ?? safeIdentifier(body?.request_id, token, 128)
  if (!requestId) requestId = safeIdentifier(nested?.requestId, token, 128) ?? safeIdentifier(nested?.request_id, token, 128)
  const reasonKey = deriveReasonKey(body, nested, code, token)
  const base = {
    reasonKey: reasonKey ?? (code ? `code_${code}` : `http_${status}`),
    ...(code ? { code } : {}),
    ...(requestId ? { requestId } : {}),
    httpStatus: status,
  }
  const successCode = code === undefined ? ok : code === '80000000' || code === '0'
  if (ok && successCode) return { ...base, outcome: 'accepted', reasonKey: 'ok' }
  if (status === 502 || status === 503 || (code !== undefined && RETRYABLE_CODES.has(code))) {
    return { ...base, outcome: 'retryable' }
  }
  if (
    (code !== undefined && INVALID_TOKEN_CODES.has(code)) ||
    illegalTokensPresent(nested, body) ||
    (reasonKey !== undefined && INVALID_TOKEN_REASONS.has(reasonKey))
  ) {
    return { ...base, outcome: 'invalid_token' }
  }
  return { ...base, outcome: 'permanent' }
}

type OAuthFailureKind = 'network' | 'http' | 'missing_token'

class OAuthExchangeError extends Error {
  constructor(readonly kind: OAuthFailureKind, readonly status?: number) {
    super('huawei oauth exchange failed')
  }
}

/** Maps an OAuth exchange failure to retryable (network/502/503) or permanent (4xx, missing token, other status). */
function oauthFailureResult(error: unknown): HuaweiSendResult {
  if (error instanceof OAuthExchangeError) {
    if (error.kind === 'network') return { outcome: 'retryable', reasonKey: 'oauth_network' }
    if (error.kind === 'http' && error.status === 502) return { outcome: 'retryable', reasonKey: 'oauth_http_502', httpStatus: 502 }
    if (error.kind === 'http' && error.status === 503) return { outcome: 'retryable', reasonKey: 'oauth_http_503', httpStatus: 503 }
    return {
      outcome: 'permanent',
      reasonKey: 'oauth_failed',
      ...(error.status !== undefined ? { httpStatus: error.status } : {}),
    }
  }
  return { outcome: 'permanent', reasonKey: 'oauth_failed' }
}

export interface HuaweiPushClientOptions {
  config: HuaweiPushConfig
  fetch?: typeof fetch
  now?: () => number
  timeoutMs?: number
}

export class HuaweiPushClient {
  private readonly config: HuaweiPushConfig
  private readonly privateKey: KeyObject
  private readonly fetchImpl: typeof fetch
  private readonly nowMs: () => number
  private readonly timeoutMs: number
  private jwtCache: { jwt: string; exp: number } | undefined
  private accessCache: { token: string; refreshAt: number } | undefined

  constructor(options: HuaweiPushClientOptions) {
    this.config = options.config
    this.privateKey = createPrivateKey(options.config.privateKeyPem)
    this.fetchImpl = options.fetch ?? fetch
    this.nowMs = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? 10_000
  }

  /** Generates (or reuses) the PS256 JWT assertion, refreshing it 300 seconds before its `exp`. */
  jwtAssertion(): string {
    const nowSec = Math.floor(this.nowMs() / 1000)
    if (this.jwtCache && nowSec < this.jwtCache.exp - HUAWEI_PUSH_REFRESH_MARGIN_MS / 1000) return this.jwtCache.jwt
    return this.signAssertion(nowSec)
  }

  private signAssertion(nowSec: number): string {
    const config = this.config
    const header = { kid: config.keyId, typ: 'JWT', alg: 'PS256' }
    const payload = {
      iss: config.subAccount,
      aud: HUAWEI_PUSH_JWT_AUDIENCE,
      iat: nowSec,
      exp: nowSec + HUAWEI_PUSH_JWT_TTL_SECONDS,
    }
    const signingInput = `${base64urlJson(header)}.${base64urlJson(payload)}`
    const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: this.privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    })
    const jwt = `${signingInput}.${signature.toString('base64url')}`
    this.jwtCache = { jwt, exp: payload.exp }
    return jwt
  }

  private signal(): AbortSignal | undefined {
    if (this.timeoutMs <= 0) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    timer.unref?.()
    return controller.signal
  }

  private async exchangeAccessToken(force: boolean): Promise<string> {
    const now = this.nowMs()
    if (!force && this.accessCache && now < this.accessCache.refreshAt) return this.accessCache.token
    const config = this.config
    const assertion = this.jwtAssertion()
    let res: Response
    try {
      res = await this.fetchImpl(config.oauthUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`,
        signal: this.signal(),
      })
    } catch {
      throw new OAuthExchangeError('network')
    }
    if (!res.ok) throw new OAuthExchangeError('http', res.status)
    let text: string
    try { text = await res.text() } catch {
      throw new OAuthExchangeError('network')
    }
    let parsed: Record<string, unknown> | undefined
    try {
      const json = JSON.parse(text) as unknown
      if (json && typeof json === 'object' && !Array.isArray(json)) parsed = json as Record<string, unknown>
    } catch { parsed = undefined }
    const token = typeof parsed?.access_token === 'string' ? parsed.access_token.trim() : ''
    if (!token) throw new OAuthExchangeError('missing_token', res.status)
    const expiresIn = Number(parsed?.expires_in)
    const ttlMs = (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000
    this.accessCache = { token, refreshAt: now + Math.max(0, ttlMs - HUAWEI_PUSH_REFRESH_MARGIN_MS) }
    return token
  }

  private async postMessage(accessToken: string, token: string, notification: PushNotification): Promise<Response | undefined> {
    const config = this.config
    const url = `${config.apiBaseUrl}/v3/${encodeURIComponent(config.projectId)}/messages:send`
    try {
      return await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'push-type': '0',
          'content-type': 'application/json',
        },
        body: JSON.stringify(buildHuaweiPayload(token, notification)),
        signal: this.signal(),
      })
    } catch {
      return undefined
    }
  }

  async send(token: string, notification: PushNotification): Promise<HuaweiSendResult> {
    let accessToken: string
    try { accessToken = await this.exchangeAccessToken(false) } catch (error) {
      return oauthFailureResult(error)
    }
    let res = await this.postMessage(accessToken, token, notification)
    if (res?.status === 401) {
      // Access token expired or rejected: drop both caches, re-exchange once with a fresh assertion, retry once.
      this.accessCache = undefined
      this.jwtCache = undefined
      try { accessToken = await this.exchangeAccessToken(true) } catch (error) {
        return oauthFailureResult(error)
      }
      res = await this.postMessage(accessToken, token, notification)
      if (res?.status === 401) return { outcome: 'permanent', reasonKey: 'unauthorized', httpStatus: 401 }
    }
    if (!res) return { outcome: 'retryable', reasonKey: 'network' }
    const text = await res.text().catch(() => '')
    return parseSafeResponse(res.status, res.ok, text, token)
  }
}
