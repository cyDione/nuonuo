/**
 * Huawei Push server configuration. Everything is read from environment variables (or the daemon's `<home>/env`
 * file, which is loaded into the environment at startup); secrets never live in SQLite, logs or the client bundle.
 *
 * Readiness is all-or-nothing: the `/v1/hello` feature `push.huawei.v1` is declared only when the four service
 * account fields, the token HMAC pepper, the 32-byte AES-256-GCM key and both endpoints are valid.
 */
import { createPrivateKey } from 'node:crypto'

export const HUAWEI_PUSH_ENV_PREFIX = 'NUONUO_HUAWEI_PUSH_'
export const DEFAULT_BUNDLE_ALLOWLIST = ['com.nuonuo.DioneStudio'] as const
export const DEFAULT_HUAWEI_OAUTH_URL = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token'
export const DEFAULT_HUAWEI_API_BASE = 'https://push-api.cloud.huawei.com'

export interface HuaweiPushConfig {
  projectId: string
  keyId: string
  subAccount: string
  privateKeyPem: string
  tokenPepper: Buffer
  tokenAesKey: Buffer
  bundleAllowlist: string[]
  oauthUrl: string
  apiBaseUrl: string
}

export interface HuaweiPushConfigLoad {
  ready: boolean
  config?: HuaweiPushConfig
  /** Names of missing or invalid settings (never their values). */
  missing: string[]
}

interface ServiceAccountJson {
  project_id?: unknown
  key_id?: unknown
  sub_account?: unknown
  private_key?: unknown
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Parses a 32-byte key written as base64, base64url, hex, or raw 32-character text. */
export function parsePushAesKey(raw: string | undefined): Buffer | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const candidates: Buffer[] = []
  if (/^[0-9a-fA-F]{64}$/.test(value)) candidates.push(Buffer.from(value, 'hex'))
  candidates.push(Buffer.from(value, 'base64'))
  candidates.push(Buffer.from(value, 'base64url'))
  if (Buffer.byteLength(value, 'utf8') === 32) candidates.push(Buffer.from(value, 'utf8'))
  return candidates.find(b => b.length === 32)
}

/** Huawei endpoints must be plain HTTPS URLs: no embedded credentials, query string or fragment. */
function validHttpsEndpoint(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:'
      && Boolean(u.hostname)
      && !u.username
      && !u.password
      && !u.search
      && !u.hash
  } catch {
    return false
  }
}

function parseServiceAccount(env: NodeJS.ProcessEnv): ServiceAccountJson {
  const raw = env[`${HUAWEI_PUSH_ENV_PREFIX}SERVICE_ACCOUNT`]?.trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as ServiceAccountJson : {}
  } catch {
    return {}
  }
}

export function loadHuaweiPushConfig(env: NodeJS.ProcessEnv = process.env): HuaweiPushConfigLoad {
  const missing: string[] = []
  const account = parseServiceAccount(env)
  const pick = (suffix: string, jsonKey: keyof ServiceAccountJson): string =>
    asText(env[`${HUAWEI_PUSH_ENV_PREFIX}${suffix}`]) || asText(account[jsonKey])

  const projectId = pick('PROJECT_ID', 'project_id')
  const keyId = pick('KEY_ID', 'key_id')
  const subAccount = pick('SUB_ACCOUNT', 'sub_account')
  const privateKeyRaw = pick('PRIVATE_KEY', 'private_key')
  const privateKeyPem = privateKeyRaw.includes('\\n') && !privateKeyRaw.includes('\n')
    ? privateKeyRaw.replace(/\\n/g, '\n')
    : privateKeyRaw

  if (!projectId) missing.push('project_id')
  if (!keyId) missing.push('key_id')
  if (!subAccount) missing.push('sub_account')
  if (!privateKeyPem) missing.push('private_key')
  else {
    try { createPrivateKey(privateKeyPem) } catch { missing.push('private_key(invalid)') }
  }

  const pepperRaw = env[`${HUAWEI_PUSH_ENV_PREFIX}TOKEN_PEPPER`]?.trim() ?? ''
  const tokenPepper = Buffer.from(pepperRaw, 'utf8')
  if (!pepperRaw) missing.push('push_token_pepper')

  const aesRaw = env[`${HUAWEI_PUSH_ENV_PREFIX}TOKEN_AES_KEY`]?.trim()
  const tokenAesKey = parsePushAesKey(aesRaw)
  if (!tokenAesKey) missing.push('push_token_aes_key')

  const oauthRaw = env[`${HUAWEI_PUSH_ENV_PREFIX}OAUTH_URL`]?.trim() || DEFAULT_HUAWEI_OAUTH_URL
  const oauthUrl = oauthRaw.replace(/\/+$/, '')
  if (!validHttpsEndpoint(oauthUrl)) missing.push('oauth_url')

  const apiRaw = env[`${HUAWEI_PUSH_ENV_PREFIX}API_BASE`]?.trim() || DEFAULT_HUAWEI_API_BASE
  const apiBaseUrl = apiRaw.replace(/\/+$/, '')
  if (!validHttpsEndpoint(apiBaseUrl)) missing.push('api_base')

  const extraBundles = (env[`${HUAWEI_PUSH_ENV_PREFIX}BUNDLE_ALLOWLIST`] ?? '')
    .split(',').map(s => s.trim()).filter(Boolean)
  const bundleAllowlist = [...new Set([...DEFAULT_BUNDLE_ALLOWLIST, ...extraBundles])]

  if (missing.length > 0 || !tokenAesKey) return { ready: false, missing }
  return {
    ready: true,
    missing: [],
    config: {
      projectId,
      keyId,
      subAccount,
      privateKeyPem,
      tokenPepper,
      tokenAesKey,
      bundleAllowlist,
      oauthUrl,
      apiBaseUrl,
    },
  }
}
