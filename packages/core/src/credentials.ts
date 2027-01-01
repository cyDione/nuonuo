/**
 * Account & credential vault: non-sensitive metadata in SQLite, secret values only in the SecretStore
 * (`credential:<crd_id>:secret`). Every credential defaults to `policy = 'ask'`; `always` is a standing allow bound to
 * the exact hosts and only for credential reads or browser fills — it never bypasses external write reviews or
 * spending confirmations. Host/account changes revoke standing grants and fall back to `ask`.
 *
 * Credential input requests (`crq_*`) are the only path for the owner to hand a secret to the host; their target is
 * server-validated and rendered by the hardcoded client card. Secrets never enter messages, events, Blobs, logs or
 * model context.
 */
import { assertFetchUrl, isMetadataHost, isPrivateHost, type Bus } from '@nuonuo/agent-runtime'
import { newId, schema, type Store } from '@nuonuo/db'
import type { SecretStore } from '@nuonuo/models'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { DomainError } from './engine'
import type { CredentialAuthConfig, CredentialGrantScope, CredentialKind, CredentialPolicy, CredentialTarget } from './model'

export type CredentialRow = typeof schema.credentials.$inferSelect
export type CredentialRequestRow = typeof schema.credentialRequests.$inferSelect

export interface CredentialView {
  id: string
  name: string
  service: string
  kind: CredentialKind
  account: string | null
  hosts: string[]
  authConfig: CredentialAuthConfig
  policy: CredentialPolicy
  secretHint: string
  hasSecret: boolean
  lastUsedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface CredentialRequestView {
  id: string
  conversationId: string
  ticketId: string | null
  sessionId: string | null
  title: string
  reason: string
  target: CredentialTarget
  accountPreset: string | null
  status: string
  grantScope: CredentialGrantScope | null
  credentialId: string | null
  resolvedSummary: string | null
  decidedBy: string | null
  createdAt: number
  resolvedAt: number | null
}

export const CREDENTIAL_MASK = '••••••'
/** Fixed completion summary for every submitted credential request (never echoes account, hint or secret). */
export const CREDENTIAL_SAVED_SUMMARY = '已安全保存'
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1'])
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export const isWriteMethod = (method: string) => WRITE_METHODS.has(method.toUpperCase())

export function normalizeHost(raw: string): string {
  const host = String(raw ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (!host || host.length > 253) throw new DomainError('invalid', '域名不能为空')
  if (host.includes('*') || /[\s/\\?#@:]/.test(host)) throw new DomainError('invalid', `域名格式无效：${raw}`)
  let parsed: URL
  try { parsed = new URL(`https://${host}`) } catch { throw new DomainError('invalid', `域名格式无效：${raw}`) }
  if (parsed.hostname !== host || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new DomainError('invalid', `域名格式无效：${raw}`)
  }
  return host
}

export function normalizeHosts(hosts: readonly string[]): string[] {
  if (!Array.isArray(hosts) || !hosts.length) throw new DomainError('invalid', '至少绑定一个域名')
  const out: string[] = []
  for (const raw of hosts) {
    const host = normalizeHost(raw)
    if (!out.includes(host)) out.push(host)
  }
  if (!out.length) throw new DomainError('invalid', '至少绑定一个域名')
  return out
}

const hostsKey = (hosts: readonly string[]) => [...hosts].map(h => h.toLowerCase()).sort().join(',')

export function validateName(raw: unknown): string {
  const name = String(raw ?? '').trim()
  if (!name || name.length > 80) throw new DomainError('invalid', '凭据名称需为 1–80 个字符')
  return name
}

export function validateService(raw: unknown): string {
  const service = String(raw ?? '').trim().toLowerCase()
  if (!service || service.length > 120) throw new DomainError('invalid', '服务标识需为 1–120 个字符')
  return service
}

export function validateKind(raw: unknown): CredentialKind {
  if (raw !== 'api_key' && raw !== 'login') throw new DomainError('invalid', '凭据类型只能是 api_key 或 login')
  return raw
}

export function validatePolicy(raw: unknown): CredentialPolicy {
  if (raw !== 'ask' && raw !== 'always') throw new DomainError('invalid', '使用策略只能是 ask 或 always')
  return raw
}

export function normalizeAccount(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  const account = String(raw).trim()
  if (account.length > 200) throw new DomainError('invalid', '账号标识过长')
  return account || null
}

export function validateSecret(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) throw new DomainError('invalid', '秘密值不能为空')
  if (raw.length > 8_000) throw new DomainError('invalid', '秘密值过长')
  return raw
}

export function validateAuthConfig(kind: CredentialKind, raw: unknown): CredentialAuthConfig {
  const value = (raw && typeof raw === 'object' ? raw : {}) as { scheme?: unknown; headerName?: unknown }
  if (kind !== 'api_key') return { scheme: 'bearer', headerName: 'Authorization' }
  const scheme = value.scheme === undefined ? 'bearer' : value.scheme
  if (scheme !== 'bearer' && scheme !== 'header' && scheme !== 'basic') throw new DomainError('invalid', '认证方案只能是 bearer、header 或 basic')
  const defaultHeader = scheme === 'header' ? 'X-API-Key' : 'Authorization'
  const headerName = value.headerName === undefined || value.headerName === null || String(value.headerName).trim() === ''
    ? defaultHeader
    : String(value.headerName).trim()
  if (!HEADER_NAME.test(headerName)) throw new DomainError('invalid', '请求头名称格式无效')
  return { scheme, headerName }
}

export function credentialSecretHint(kind: CredentialKind, secret: string): string {
  return kind === 'api_key' && secret.length >= 12 ? `••••${secret.slice(-4)}` : CREDENTIAL_MASK
}

/** Deterministic target schema shared by the router/worker `request_credential` tools and request validation. */
export const credentialTargetSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('vault'),
    kind: z.enum(['api_key', 'login']),
    name: z.string().min(1).max(80),
    service: z.string().min(1).max(120),
    hosts: z.array(z.string().min(1)).min(1).max(20),
    authConfig: z.object({ scheme: z.enum(['bearer', 'header', 'basic']), headerName: z.string().max(64).optional() }).optional(),
    credentialId: z.string().regex(/^crd_/).optional(),
  }),
  z.object({ type: z.literal('source'), sourceId: z.string().min(1).max(120), sourceTitle: z.string().min(1).max(120), fieldKey: z.string().min(1).max(120), fieldLabel: z.string().min(1).max(120) }),
  z.object({ type: z.literal('plugin'), pluginId: z.string().min(1).max(120), pluginName: z.string().min(1).max(120), fieldKey: z.string().min(1).max(120), fieldLabel: z.string().min(1).max(120) }),
  z.object({ type: z.literal('mcp'), serverName: z.string().min(1).max(120), slot: z.enum(['env', 'header']), key: z.string().min(1).max(120) }),
])

export function validateCredentialTarget(raw: unknown): CredentialTarget {
  const parsed = credentialTargetSchema.safeParse(raw)
  if (!parsed.success) throw new DomainError('invalid', `凭据请求目标无效：${parsed.error.issues[0]?.message ?? '格式错误'}`)
  const t = parsed.data
  if (t.type === 'vault') {
    return {
      type: 'vault', kind: validateKind(t.kind), name: validateName(t.name), service: validateService(t.service),
      hosts: normalizeHosts(t.hosts), authConfig: validateAuthConfig(t.kind, t.authConfig),
      ...(t.credentialId ? { credentialId: t.credentialId } : {}),
    }
  }
  const clean = (v: string, label: string) => {
    const s = String(v ?? '').trim()
    if (!s) throw new DomainError('invalid', `${label}不能为空`)
    return s
  }
  if (t.type === 'source') return { type: 'source', sourceId: clean(t.sourceId, '来源 ID'), sourceTitle: clean(t.sourceTitle, '来源名称'), fieldKey: clean(t.fieldKey, '字段键'), fieldLabel: clean(t.fieldLabel, '字段名称') }
  if (t.type === 'plugin') return { type: 'plugin', pluginId: clean(t.pluginId, '插件 ID'), pluginName: clean(t.pluginName, '插件名称'), fieldKey: clean(t.fieldKey, '字段键'), fieldLabel: clean(t.fieldLabel, '字段名称') }
  return { type: 'mcp', serverName: clean(t.serverName, '服务名称'), slot: t.slot, key: clean(t.key, '键名') }
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = canonicalValue((value as Record<string, unknown>)[key])
    return out
  }
  return value
}

export function canonicalTarget(target: CredentialTarget): string {
  const normalized: CredentialTarget = target.type === 'vault' ? { ...target, hosts: [...target.hosts].map(h => h.toLowerCase()).sort() } : target
  return JSON.stringify(canonicalValue(normalized))
}

/** The SecretStore slot for a source/plugin/mcp credential request target. */
export function targetSecretRef(target: Exclude<CredentialTarget, { type: 'vault' }>): string {
  if (target.type === 'source') return `source:${target.sourceId}:${target.fieldKey}`
  if (target.type === 'plugin') return `plugin:${target.pluginId}:setting:${target.fieldKey}`
  return `mcp:${target.serverName}:${target.slot}:${target.key}`
}

export const credentialGrantTool = (id: string) => `credential:${id}`
const accountKey = (account: string | null | undefined) => createHash('sha256').update(String(account ?? ''), 'utf8').digest('hex').slice(0, 12)
export const credentialGrantKey = (id: string, hosts: readonly string[], account: string | null | undefined) =>
  `credential:${id}:hosts=${hostsKey(hosts)}:acct=${accountKey(account)}`

/** The credential id encoded in a standing grant key (`credential:<crd_id>:hosts=...`), if any. */
export function credentialIdFromGrantKey(key: string): string | undefined {
  const m = /^credential:(crd_[a-z0-9]+):/.exec(key)
  return m?.[1]
}

/** Sorted digest of the credentials table for approval binding: any add/edit/rotate/delete changes it. */
export function credentialsFingerprint(store: Store): string {
  const rows = store.db.select({
    id: schema.credentials.id, service: schema.credentials.service, account: schema.credentials.account,
    hosts: schema.credentials.hosts, policy: schema.credentials.policy, updatedAt: schema.credentials.updatedAt,
  }).from(schema.credentials).orderBy(schema.credentials.id).all()
  return rows.map(r => `${r.id}:${r.service}:${r.account ?? ''}:${hostsKey(r.hosts)}:${r.policy}:${r.updatedAt}`).join('\n')
}

/** Replaces the secret, its URL-encoded form and Basic/Base64 forms with a fixed marker. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = String(text ?? '')
  const variants = new Set<string>()
  for (const secret of secrets) {
    if (!secret) continue
    variants.add(secret)
    try { variants.add(encodeURIComponent(secret)) } catch { /* ignore */ }
    try { variants.add(JSON.stringify(secret).slice(1, -1)) } catch { /* ignore */ }
    try { variants.add(encodeURIComponent(secret).replace(/%20/g, '+')) } catch { /* ignore */ }
    try { variants.add(Buffer.from(secret, 'utf8').toString('base64')) } catch { /* ignore */ }
  }
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (!variant) continue
    out = out.split(variant).join('[REDACTED_CREDENTIAL]')
  }
  return out
}

export function credentialView(row: CredentialRow, hasSecret = true): CredentialView {
  return {
    id: row.id, name: row.name, service: row.service, kind: row.kind as CredentialKind, account: row.account,
    hosts: [...row.hosts], authConfig: row.authConfig, policy: row.policy as CredentialPolicy, secretHint: row.secretHint,
    hasSecret, lastUsedAt: row.lastUsedAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
  }
}

export function credentialRequestView(row: CredentialRequestRow): CredentialRequestView {
  const submitted = row.status === 'submitted'
  return {
    id: row.id, conversationId: row.conversationId, ticketId: row.ticketId, sessionId: row.sessionId, title: row.title,
    reason: row.reason, target: row.target as CredentialTarget,
    accountPreset: submitted ? null : row.accountPreset, status: row.status,
    grantScope: (row.grantScope as CredentialGrantScope | null) ?? null, credentialId: row.credentialId,
    resolvedSummary: submitted ? CREDENTIAL_SAVED_SUMMARY : row.resolvedSummary, decidedBy: row.decidedBy,
    createdAt: row.createdAt, resolvedAt: row.resolvedAt,
  }
}

/**
 * Purely lexical first-person guard: catches an assistant claiming it received/read the owner's secret (password, API
 * key, token…). Never reads the SecretStore. Code blocks and inline code are stripped; negated statements, technical
 * discussion and ordinary chat are left untouched.
 */
export function detectSecretReadClaim(text: string): boolean {
  const raw = String(text ?? '')
  if (!raw) return false
  const withoutCode = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
  const secretObject = String.raw`(?<![A-Za-z_])(?:API\s*Key|密钥|秘钥|密码|口令|私钥|访问令牌|Access\s*Token|Refresh\s*Token|令牌|Secret\s*Key|Secret|Token|验证码|动态码)(?![A-Za-z_])`
  const readVerb = String.raw`(?:收到|拿到|读到|读取|看到|查看|获取到|获取|记下了|记下|得到了|得到|读到了|收到了|拿到了|看到了)`
  const possessive = String.raw`(?:你的|你填写的|你输入的|你提交的|你给的|你发来的|你填的|你写的)`
  const cnClaim = new RegExp(
    String.raw`我(?:已经|已|刚刚|刚|这边已|这边已经|这边刚刚)?\s*${readVerb}(?:了|到)?\s*${possessive}\s*${secretObject}(?!\s*(?:重置|配置|设置|请求|页面|页|邮件|卡片|状态|入口|说明|按钮|输入框|表单|文档|教程|示例|规则|列表|管理))`,
    'i',
  )
  const enClaim = /\bI(?:'ve|\s+have|\s+just)?\s+(?:received|read|seen|got|obtained|retrieved)\s+your\s+(?:API\s*Key|password|passphrase|secret|token|private\s+key|access\s+token|credentials?)\b(?!\s*(?:reset|configuration|settings?|request|page|email|card|status|form|docs?|example))/i
  const negated = /无法|不能|不会|不可|没法|没有|未|读不到|看不到|拿不到|收不到|不接触|cannot|can't|never|\bnot\b|\bunable\b|\bdon't\b|\bdidn't\b|\bwon't\b/i
  const clauses = withoutCode.split(/[。！？!?\n；;，,]+/).map(s => s.trim()).filter(Boolean)
  for (const clause of clauses) {
    if (negated.test(clause)) continue
    if (cnClaim.test(clause) || enClaim.test(clause)) return true
  }
  return false
}

/** Validates a URL against the credential's exact bound hosts and protocol rules. */
export function validateCredentialUrl(credential: Pick<CredentialRow, 'hosts'>, rawUrl: string, restricted = false): URL {
  let url: URL
  try { url = new URL(rawUrl) } catch { throw new Error('地址无效') }
  assertFetchUrl(url, restricted)
  const host = url.hostname.toLowerCase()
  if (!credential.hosts.map(h => h.toLowerCase()).includes(host)) throw new Error(`目标域名 ${host} 不在凭据绑定的域名内`)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(host))) {
    throw new Error('凭据只能用于 https 地址（或显式绑定的本机地址）')
  }
  return url
}

async function assertResolvedAllowed(url: URL, restricted: boolean): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return
  let addrs: { address: string }[]
  try { addrs = await lookup(host, { all: true, verbatim: true }) } catch { return }
  for (const { address } of addrs) {
    if (isMetadataHost(address)) throw new Error('禁止访问云元数据地址')
    if (restricted && isPrivateHost(address)) throw new Error('此任务不允许访问回环或内网地址')
  }
}

export interface CredentialFetchInput {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  contentType?: string
}

export interface CredentialFetchOptions {
  restricted?: boolean
  fetchImpl?: typeof fetch
  maxRedirects?: number
  maxBytes?: number
  timeoutMs?: number
}

function credentialAuthHeaders(credential: CredentialRow, secret: string): Record<string, string> {
  if (credential.kind === 'api_key') {
    const config = credential.authConfig ?? { scheme: 'bearer', headerName: 'Authorization' }
    if (config.scheme === 'basic') return { Authorization: `Basic ${Buffer.from(`${credential.account ?? ''}:${secret}`, 'utf8').toString('base64')}` }
    if (config.scheme === 'header') return { [config.headerName || 'X-API-Key']: secret }
    return { [config.headerName || 'Authorization']: `Bearer ${secret}` }
  }
  if (!credential.account) throw new Error('登录凭据缺少账号，无法构造 Basic Auth')
  return { Authorization: `Basic ${Buffer.from(`${credential.account}:${secret}`, 'utf8').toString('base64')}` }
}

async function readBodyCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`响应过大（超过 ${Math.round(maxBytes / 1024)} KB）`)
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new Error(`响应过大（超过 ${Math.round(maxBytes / 1024)} KB）`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
  return out
}

/**
 * Host-side proxy for a credential: attaches the secret, enforces exact host pinning on every redirect hop, refuses
 * cross-host redirects and https→http downgrades, and scrubs the secret (and encoded forms) from output and errors.
 */
export async function executeCredentialFetch(credential: CredentialRow, secret: string, input: CredentialFetchInput, opts: CredentialFetchOptions = {}): Promise<string> {
  const restricted = opts.restricted ?? false
  const maxRedirects = opts.maxRedirects ?? 5
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024
  const f = opts.fetchImpl ?? fetch
  const redact = (text: string) => scrubSecrets(text, [
    secret,
    credential.account ? Buffer.from(`${credential.account}:${secret}`, 'utf8').toString('base64') : '',
  ])
  let current = validateCredentialUrl(credential, input.url, restricted)
  let method = (input.method ?? 'GET').toUpperCase()
  let body = input.body
  try {
    for (let hop = 0; ; hop++) {
      await assertResolvedAllowed(current, restricted)
      const headers = new Headers()
      for (const [key, value] of Object.entries(input.headers ?? {})) {
        if (value === undefined || value === null) continue
        if (/^(host|content-length|authorization|proxy-authorization|cookie)$/i.test(key)) continue
        headers.set(key, String(value))
      }
      if (method !== 'GET' && method !== 'HEAD' && input.contentType) headers.set('content-type', input.contentType)
      for (const [key, value] of Object.entries(credentialAuthHeaders(credential, secret))) headers.set(key, value)
      const res = await f(current.href, {
        method,
        headers,
        ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      })
      const location = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel().catch(() => {})
        if (hop >= maxRedirects) throw new Error('重定向次数过多')
        let next: URL
        try { next = new URL(location, current) } catch { throw new Error('重定向地址无效') }
        // Redirects must stay on the exact same origin: no cross-host, cross-port or protocol downgrade with auth attached.
        if (next.origin !== current.origin) throw new Error('重定向目标与当前地址不同源，已中止')
        if (current.protocol === 'https:' && next.protocol === 'http:') throw new Error('禁止从 https 重定向降级到 http')
        next = validateCredentialUrl(credential, next.href, restricted)
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')) {
          method = 'GET'
          body = undefined
        }
        current = next
        continue
      }
      const bytes = await readBodyCapped(res, maxBytes)
      const text = new TextDecoder().decode(bytes)
      const contentType = res.headers.get('content-type') ?? ''
      return redact(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${contentType ? `\ncontent-type: ${contentType}` : ''}\n\n${text}`)
    }
  } catch (error) {
    throw new Error(redact(error instanceof Error ? error.message : String(error)))
  }
}

interface SecretWrite { ref: string; previous: string | undefined }

export interface CredentialCreateInput {
  name: string
  service: string
  kind: CredentialKind
  account?: string | null
  hosts: string[]
  authConfig?: CredentialAuthConfig
  policy?: CredentialPolicy
  secret: string
}

export interface CredentialUpdateInput {
  name?: string
  service?: string
  account?: string | null
  hosts?: string[]
  authConfig?: CredentialAuthConfig
  policy?: CredentialPolicy
  secret?: string
}

export interface CreateCredentialRequestInput {
  conversationId: string
  ticketId?: string | null
  sessionId?: string | null
  title: string
  reason: string
  target: CredentialTarget | unknown
  accountPreset?: string | null
}

export interface SubmitCredentialRequestInput {
  account?: string
  secret: string
  grant?: CredentialGrantScope
  decidedBy?: string
}

export interface SubmitCredentialRequestResult {
  request: CredentialRequestView
  credential?: CredentialView
}

/**
 * The credential vault: metadata CRUD, encrypted secret slots, credential request state machine and the in-process
 * one-time consumption tokens. All state changes are transactional; secrets are written to the SecretStore only.
 */
export class CredentialVault {
  /** Called after a request row is created (daemon may push SSE / notify channels). */
  onRequestCreated?: (row: CredentialRequestRow) => void
  /** Called after a request is submitted or cancelled (daemon wakes the waiting worker with a zero-secret event). */
  onRequestResolved?: (row: CredentialRequestRow, result: { credential?: CredentialRow }) => void

  private onceTokens = new Map<string, { ticketId: string; credentialId: string; hostsHash: string; accountHash: string }>()
  /** Server-side validation of source/plugin/mcp targets (wired by the daemon to the live registries). */
  private targetResolver?: (target: CredentialTarget) => CredentialTarget

  constructor(private store: Store, private secrets: SecretStore, private bus?: Bus, private now: () => number = Date.now) {}

  /** Validates and re-labels source/plugin/mcp targets from server configuration; throws DomainError on unknown targets. */
  setTargetResolver(resolver: (target: CredentialTarget) => CredentialTarget): void {
    this.targetResolver = resolver
  }

  private resolveTarget(target: CredentialTarget): CredentialTarget {
    const resolved = this.targetResolver ? this.targetResolver(target) : target
    return validateCredentialTarget(resolved)
  }

  // ── Credential metadata & secrets ─────────────────────────────────────────

  list(): CredentialRow[] {
    return this.store.db.select().from(schema.credentials).orderBy(desc(schema.credentials.updatedAt)).all()
  }

  get(id: string): CredentialRow | undefined {
    return this.store.db.select().from(schema.credentials).where(eq(schema.credentials.id, id)).get()
  }

  view(id: string): CredentialView | undefined {
    const row = this.get(id)
    return row ? credentialView(row, Boolean(this.secrets.get(row.secretRef))) : undefined
  }

  views(): CredentialView[] {
    return this.list().map(row => credentialView(row, Boolean(this.secrets.get(row.secretRef))))
  }

  secretOf(id: string): string {
    const row = this.get(id)
    if (!row) throw new DomainError('missing', `没有凭据 ${id}`)
    const secret = this.secrets.get(row.secretRef)
    if (!secret) throw new DomainError('missing', `凭据「${row.name}」的密钥缺失，请重新填写`)
    return secret
  }

  markUsed(id: string): void {
    this.store.db.update(schema.credentials).set({ lastUsedAt: this.now() }).where(eq(schema.credentials.id, id)).run()
  }

  create(input: CredentialCreateInput): CredentialView {
    const writes: SecretWrite[] = []
    const at = this.now()
    let row: CredentialRow
    try {
      this.store.atomic(() => { row = this.createCredentialTx(input, at, writes) })
    } catch (error) {
      this.rollbackSecrets(writes)
      throw error
    }
    this.emitSettings(['credentials'])
    return this.view(row!.id)!
  }

  update(id: string, patch: CredentialUpdateInput): CredentialView {
    const existing = this.get(id)
    if (!existing) throw new DomainError('missing', `没有凭据 ${id}`)
    const writes: SecretWrite[] = []
    const at = this.now()
    try {
      this.store.atomic(() => { this.updateCredentialTx(existing, patch, at, writes) })
    } catch (error) {
      this.rollbackSecrets(writes)
      throw error
    }
    this.emitSettings(['credentials'])
    return this.view(id)!
  }

  delete(id: string): void {
    const existing = this.get(id)
    if (!existing) throw new DomainError('missing', `没有凭据 ${id}`)
    const at = this.now()
    const expired: string[] = []
    this.store.atomic(() => {
      this.revokeStandingGrants(id, at)
      this.revokeTokensForCredential(id)
      const pending = this.store.db.select().from(schema.credentialRequests).where(eq(schema.credentialRequests.status, 'pending')).all()
      for (const request of pending) {
        const target = request.target as Record<string, unknown>
        const references = request.credentialId === id || (target.type === 'vault' && target.credentialId === id)
        if (!references) continue
        const updated = this.store.db.update(schema.credentialRequests)
          .set({ status: 'expired', decidedBy: 'system', resolvedAt: at, resolvedSummary: '凭据已删除' })
          .where(and(eq(schema.credentialRequests.id, request.id), eq(schema.credentialRequests.status, 'pending'))).run()
        if (updated.changes > 0) expired.push(request.id)
      }
      this.store.db.delete(schema.credentials).where(eq(schema.credentials.id, id)).run()
    })
    this.secrets.delete(existing.secretRef)
    this.emitSettings(['credentials'])
    for (const requestId of expired) this.emitRequestUpdated(requestId, this.request(requestId))
  }

  /** Grants a standing allow bound to the credential's exact current hosts and upgrades policy to `always`. */
  grantAlways(id: string): string | undefined {
    const existing = this.get(id)
    if (!existing) throw new DomainError('missing', `没有凭据 ${id}`)
    const at = this.now()
    let grantId: string | undefined
    this.store.atomic(() => {
      this.store.db.update(schema.credentials).set({ policy: 'always', updatedAt: at }).where(eq(schema.credentials.id, id)).run()
      this.revokeStandingGrants(id, at)
      this.insertStandingGrant(id, existing.name, existing.hosts, at, existing.account)
      this.revokeTokensForCredential(id)
      grantId = this.standingGrant(id, existing.hosts, existing.account)?.id
    })
    this.emitSettings(['credentials'])
    return grantId
  }

  /** Revokes the standing allow and resets the credential to `ask`. */
  revokeAlways(id: string): void {
    const existing = this.get(id)
    if (!existing) throw new DomainError('missing', `没有凭据 ${id}`)
    const at = this.now()
    this.store.atomic(() => {
      this.store.db.update(schema.credentials).set({ policy: 'ask', updatedAt: at }).where(eq(schema.credentials.id, id)).run()
      this.revokeStandingGrants(id, at)
      this.revokeTokensForCredential(id)
    })
    this.emitSettings(['credentials'])
  }

  /** Whether the credential is currently in `always` policy with a matching non-revoked standing grant. */
  isAlwaysAllowed(id: string, hostname?: string): boolean {
    const row = this.get(id)
    if (!row || row.policy !== 'always') return false
    if (hostname && !row.hosts.map(h => h.toLowerCase()).includes(hostname.toLowerCase())) return false
    return Boolean(this.standingGrant(id, row.hosts, row.account))
  }

  private standingGrant(id: string, hosts: readonly string[], account: string | null | undefined) {
    return this.store.db.select().from(schema.standingGrants)
      .where(and(
        eq(schema.standingGrants.tool, credentialGrantTool(id)),
        eq(schema.standingGrants.key, credentialGrantKey(id, hosts, account)),
        isNull(schema.standingGrants.revokedAt),
      )).get()
  }

  private insertStandingGrant(id: string, name: string, hosts: readonly string[], at: number, account: string | null | undefined): void {
    this.store.db.insert(schema.standingGrants).values({
      id: newId('grt'), tool: credentialGrantTool(id), key: credentialGrantKey(id, hosts, account), label: `使用凭据「${name}」`, createdAt: at,
    }).onConflictDoUpdate({
      target: [schema.standingGrants.tool, schema.standingGrants.key],
      set: { revokedAt: null, createdAt: at, label: `使用凭据「${name}」` },
    }).run()
  }

  private revokeStandingGrants(id: string, at: number): void {
    this.store.db.update(schema.standingGrants).set({ revokedAt: at })
      .where(and(eq(schema.standingGrants.tool, credentialGrantTool(id)), isNull(schema.standingGrants.revokedAt))).run()
  }

  private createCredentialTx(input: CredentialCreateInput, at: number, writes: SecretWrite[]): CredentialRow {
    const name = validateName(input.name)
    const service = validateService(input.service)
    const kind = validateKind(input.kind)
    const account = normalizeAccount(input.account)
    const hosts = normalizeHosts(input.hosts)
    const authConfig = validateAuthConfig(kind, input.authConfig)
    // Every kind defaults to ask; there is no implicit auto-use for API keys.
    const policy = input.policy === undefined ? 'ask' : validatePolicy(input.policy)
    const secret = validateSecret(input.secret)
    const id = newId('crd')
    const ref = `credential:${id}:secret`
    this.stageSecret(writes, ref, secret)
    this.store.db.insert(schema.credentials).values({
      id, name, service, kind, account, hosts, authConfig, policy, secretRef: ref,
      secretHint: credentialSecretHint(kind, secret), lastUsedAt: null, createdAt: at, updatedAt: at,
    }).run()
    if (policy === 'always') this.insertStandingGrant(id, name, hosts, at, account)
    return this.get(id)!
  }

  private updateCredentialTx(existing: CredentialRow, patch: CredentialUpdateInput, at: number, writes: SecretWrite[]): CredentialRow {
    const name = patch.name !== undefined ? validateName(patch.name) : existing.name
    const service = patch.service !== undefined ? validateService(patch.service) : existing.service
    const account = patch.account !== undefined ? normalizeAccount(patch.account) : existing.account
    const hosts = patch.hosts !== undefined ? normalizeHosts(patch.hosts) : existing.hosts
    const authConfig = patch.authConfig !== undefined ? validateAuthConfig(existing.kind as CredentialKind, patch.authConfig) : existing.authConfig
    const hostsChanged = hostsKey(hosts) !== hostsKey(existing.hosts)
    const accountChanged = (account ?? '') !== (existing.account ?? '')
    const secretProvided = typeof patch.secret === 'string' && patch.secret.length > 0
    if (hostsChanged && !secretProvided) throw new DomainError('invalid', '修改绑定域名时必须同时重新填写秘密值')
    if (patch.policy !== undefined) validatePolicy(patch.policy)
    let policy: CredentialPolicy = patch.policy ?? (existing.policy as CredentialPolicy)
    const targetChanged = hostsChanged || accountChanged
    const explicitAlways = patch.policy === 'always'
    if (targetChanged) {
      // Changing the bound target always revokes the old standing allow and falls back to ask, unless the owner
      // re-entered the secret and explicitly asked for always again.
      if (!(secretProvided && explicitAlways)) policy = 'ask'
    }
    if (secretProvided && !explicitAlways) {
      // Rotating the secret invalidates any standing allow: a permanent grant is bound to the old secret, so unless
      // the owner explicitly re-grants it in the same request, fall back to ask and revoke all standing grants.
      policy = 'ask'
    }
    const secret = secretProvided ? validateSecret(patch.secret) : undefined
    const hint = secret ? credentialSecretHint(existing.kind as CredentialKind, secret) : existing.secretHint
    if (secret) this.stageSecret(writes, existing.secretRef, secret)
    // A rotation must always change the fingerprint, even when it happens in the same millisecond.
    const updatedAt = secret && at <= existing.updatedAt ? existing.updatedAt + 1 : at
    this.store.db.update(schema.credentials).set({ name, service, account, hosts, authConfig, policy, secretHint: hint, updatedAt })
      .where(eq(schema.credentials.id, existing.id)).run()
    if (targetChanged || policy === 'ask') this.revokeStandingGrants(existing.id, at)
    if (policy === 'always') this.insertStandingGrant(existing.id, name, hosts, at, account)
    if (secret || targetChanged || policy !== existing.policy) this.revokeTokensForCredential(existing.id)
    return this.get(existing.id)!
  }

  private stageSecret(writes: SecretWrite[], ref: string, secret: string): void {
    const previous = this.secrets.get(ref)
    writes.push({ ref, previous })
    this.secrets.set(ref, secret)
  }

  private rollbackSecrets(writes: SecretWrite[]): void {
    for (const write of [...writes].reverse()) {
      if (write.previous === undefined) this.secrets.delete(write.ref)
      else this.secrets.set(write.ref, write.previous)
    }
  }

  // ── Credential requests (crq_*) ───────────────────────────────────────────

  request(id: string): CredentialRequestRow | undefined {
    return this.store.db.select().from(schema.credentialRequests).where(eq(schema.credentialRequests.id, id)).get()
  }

  requestView(id: string): CredentialRequestView | undefined {
    const row = this.request(id)
    return row ? credentialRequestView(row) : undefined
  }

  requestsForConversation(conversationId: string): CredentialRequestRow[] {
    return this.store.db.select().from(schema.credentialRequests)
      .where(eq(schema.credentialRequests.conversationId, conversationId))
      .orderBy(desc(schema.credentialRequests.createdAt)).all()
  }

  pendingRequestsForTicket(ticketId: string): CredentialRequestRow[] {
    return this.store.db.select().from(schema.credentialRequests)
      .where(and(eq(schema.credentialRequests.ticketId, ticketId), eq(schema.credentialRequests.status, 'pending'))).all()
  }

  createRequest(input: CreateCredentialRequestInput): CredentialRequestRow {
    const title = String(input.title ?? '').trim()
    const reason = String(input.reason ?? '').trim()
    if (!title || title.length > 80) throw new DomainError('invalid', '卡片标题需为 1–80 个字符')
    if (!reason || reason.length > 300) throw new DomainError('invalid', '申请原因需为 1–300 个字符')
    const target = this.resolveTarget(validateCredentialTarget(input.target))
    if (target.type === 'vault' && target.credentialId && !this.get(target.credentialId)) {
      throw new DomainError('missing', `没有凭据 ${target.credentialId}`)
    }
    const accountPreset = normalizeAccount(input.accountPreset)
    const ticketId = input.ticketId ?? null
    const sessionId = input.sessionId ?? null
    const canonical = canonicalTarget(target)
    const at = this.now()
    const id = newId('crq')
    const superseded: string[] = []
    this.store.atomic(() => {
      const scopeRows = ticketId
        ? this.store.db.select().from(schema.credentialRequests)
          .where(and(eq(schema.credentialRequests.ticketId, ticketId), eq(schema.credentialRequests.status, 'pending'))).all()
        : this.store.db.select().from(schema.credentialRequests)
          .where(and(eq(schema.credentialRequests.conversationId, input.conversationId), eq(schema.credentialRequests.status, 'pending'), isNull(schema.credentialRequests.ticketId))).all()
      for (const row of scopeRows) {
        let same = false
        try { same = canonicalTarget(validateCredentialTarget(row.target)) === canonical } catch { same = false }
        if (!same) continue
        const updated = this.store.db.update(schema.credentialRequests)
          .set({ status: 'expired', decidedBy: 'system', resolvedAt: at, resolvedSummary: '被新的凭据请求替代' })
          .where(and(eq(schema.credentialRequests.id, row.id), eq(schema.credentialRequests.status, 'pending'))).run()
        if (updated.changes > 0) superseded.push(row.id)
      }
      this.store.db.insert(schema.credentialRequests).values({
        id, conversationId: input.conversationId, ticketId, sessionId, title, reason, target,
        accountPreset, status: 'pending', grantScope: null, credentialId: null, resolvedSummary: null, decidedBy: null,
        createdAt: at, resolvedAt: null,
      }).run()
    })
    const row = this.request(id)!
    for (const oldId of superseded) this.emitRequestUpdated(oldId, this.request(oldId))
    this.emitRequestUpdated(id, row)
    this.onRequestCreated?.(row)
    return row
  }

  submitRequest(id: string, input: SubmitCredentialRequestInput): SubmitCredentialRequestResult {
    const row = this.request(id)
    if (!row) throw new DomainError('missing', `没有凭据请求 ${id}`)
    if (row.status !== 'pending') throw new DomainError('conflict', '这个凭据请求已经处理过了')
    const secret = validateSecret(input.secret)
    if (input.grant !== undefined && input.grant !== 'once' && input.grant !== 'always') throw new DomainError('invalid', '授权范围只能是 once 或 always')
    const grant: CredentialGrantScope = input.grant === 'always' ? 'always' : 'once'
    // Re-validate the stored target against live configuration before the CAS and before staging any secret.
    const target = this.resolveTarget(validateCredentialTarget(row.target))
    const at = this.now()
    const decidedBy = input.decidedBy?.trim() || 'owner'
    const writes: SecretWrite[] = []
    let credentialRow: CredentialRow | undefined
    let resolvedSummary = ''
    try {
      this.store.atomic(() => {
        const updated = this.store.db.update(schema.credentialRequests)
          .set({ status: 'submitted', grantScope: grant, decidedBy, resolvedAt: at, accountPreset: null })
          .where(and(eq(schema.credentialRequests.id, id), eq(schema.credentialRequests.status, 'pending'))).run()
        if (updated.changes === 0) throw new DomainError('conflict', '这个凭据请求已经处理过了')
        if (target.type === 'vault') {
          const policy: CredentialPolicy = grant === 'always' ? 'always' : 'ask'
          if (target.credentialId) {
            const existing = this.get(target.credentialId)
            if (!existing) throw new DomainError('missing', '要更新的凭据已不存在')
            const account = normalizeAccount(input.account !== undefined ? input.account : (row.accountPreset ?? existing.account ?? undefined))
            credentialRow = this.updateCredentialTx(existing, {
              name: target.name, service: target.service, account, hosts: target.hosts, authConfig: target.authConfig, policy, secret,
            }, at, writes)
          } else {
            const account = normalizeAccount(input.account !== undefined ? input.account : (row.accountPreset ?? undefined))
            credentialRow = this.createCredentialTx({
              name: target.name, service: target.service, kind: target.kind, account, hosts: target.hosts,
              authConfig: target.authConfig, policy, secret,
            }, at, writes)
          }
          if (grant === 'once' && row.ticketId) this.issueOnceToken(row.ticketId, credentialRow.id, credentialRow.hosts, credentialRow.account)
          resolvedSummary = CREDENTIAL_SAVED_SUMMARY
          this.store.db.update(schema.credentialRequests).set({ credentialId: credentialRow.id, resolvedSummary, accountPreset: null }).where(eq(schema.credentialRequests.id, id)).run()
        } else {
          const ref = targetSecretRef(target)
          this.stageSecret(writes, ref, secret)
          resolvedSummary = CREDENTIAL_SAVED_SUMMARY
          this.store.db.update(schema.credentialRequests).set({ resolvedSummary, accountPreset: null }).where(eq(schema.credentialRequests.id, id)).run()
        }
      })
    } catch (error) {
      this.rollbackSecrets(writes)
      throw error
    }
    const fresh = this.request(id)!
    const result: SubmitCredentialRequestResult = {
      request: credentialRequestView(fresh),
      ...(credentialRow ? { credential: this.view(credentialRow.id)! } : {}),
    }
    this.emitRequestUpdated(id, fresh)
    this.emitSettings(target.type === 'vault' ? ['credentials'] : target.type === 'source' ? ['sources'] : target.type === 'plugin' ? ['plugins'] : ['mcp'])
    this.onRequestResolved?.(fresh, { ...(credentialRow ? { credential: credentialRow } : {}) })
    return result
  }

  cancelRequest(id: string, input: { reason?: string; decidedBy?: string } = {}): CredentialRequestView {
    const row = this.request(id)
    if (!row) throw new DomainError('missing', `没有凭据请求 ${id}`)
    if (row.status !== 'pending') throw new DomainError('conflict', '这个凭据请求已经处理过了')
    const at = this.now()
    const reason = input.reason?.trim()
    const summary = reason ? `已取消：${reason.slice(0, 120)}` : '已取消'
    const updated = this.store.db.update(schema.credentialRequests)
      .set({ status: 'cancelled', decidedBy: input.decidedBy?.trim() || 'owner', resolvedAt: at, resolvedSummary: summary })
      .where(and(eq(schema.credentialRequests.id, id), eq(schema.credentialRequests.status, 'pending'))).run()
    if (updated.changes === 0) throw new DomainError('conflict', '这个凭据请求已经处理过了')
    const fresh = this.request(id)!
    this.emitRequestUpdated(id, fresh)
    this.onRequestResolved?.(fresh, {})
    return credentialRequestView(fresh)
  }

  /** Expires every pending request for a finished ticket and drops its unconsumed one-time tokens. */
  expireForTicket(ticketId: string, at = this.now()): number {
    const rows = this.pendingRequestsForTicket(ticketId)
    if (!rows.length) { this.revokeTokensForTicket(ticketId); return 0 }
    this.store.atomic(() => {
      for (const row of rows) {
        this.store.db.update(schema.credentialRequests)
          .set({ status: 'expired', decidedBy: 'system', resolvedAt: at, resolvedSummary: '任务已结束' })
          .where(and(eq(schema.credentialRequests.id, row.id), eq(schema.credentialRequests.status, 'pending'))).run()
      }
    })
    this.revokeTokensForTicket(ticketId)
    for (const row of rows) this.emitRequestUpdated(row.id, this.request(row.id))
    return rows.length
  }

  // ── One-time consumption tokens (in-process) ──────────────────────────────

  private tokenKey(ticketId: string, credentialId: string): string { return `${ticketId}:${credentialId}` }
  private hostsHash(hosts: readonly string[]): string { return createHash('sha256').update(hostsKey(hosts)).digest('hex') }

  private issueOnceToken(ticketId: string, credentialId: string, hosts: readonly string[], account: string | null | undefined): void {
    this.onceTokens.set(this.tokenKey(ticketId, credentialId), {
      ticketId, credentialId, hostsHash: this.hostsHash(hosts), accountHash: accountKey(account),
    })
  }

  /** Consumes the ticket's one-time credential authorization; invalid if hosts/account changed or already used. */
  consumeOnce(ticketId: string, credentialId: string, hosts: readonly string[], account: string | null | undefined): boolean {
    const key = this.tokenKey(ticketId, credentialId)
    const token = this.onceTokens.get(key)
    if (!token) return false
    const row = this.get(credentialId)
    if (!row) return false
    const current = this.hostsHash(row.hosts)
    const currentAccount = accountKey(row.account)
    if (!(token.hostsHash === this.hostsHash(hosts) && token.hostsHash === current
      && token.accountHash === accountKey(account) && token.accountHash === currentAccount)) return false
    this.onceTokens.delete(key)
    return true
  }

  revokeTokensForCredential(credentialId: string): void {
    for (const [key, token] of [...this.onceTokens]) if (token.credentialId === credentialId) this.onceTokens.delete(key)
  }

  revokeTokensForTicket(ticketId: string): void {
    for (const [key, token] of [...this.onceTokens]) if (token.ticketId === ticketId) this.onceTokens.delete(key)
  }

  /** Test/diagnostic helper: whether a ticket currently holds an unconsumed once token for a credential. */
  hasOnceToken(ticketId: string, credentialId: string): boolean {
    return this.onceTokens.has(this.tokenKey(ticketId, credentialId))
  }

  private emitSettings(keys: string[]): void {
    this.store.afterCommit(() => this.bus?.emit({ type: 'settings.updated', keys }))
  }

  private emitRequestUpdated(requestId: string, row: CredentialRequestRow | undefined): void {
    if (!row) return
    this.store.afterCommit(() => this.bus?.emit({
      type: 'credential.request.updated', requestId, conversationId: row.conversationId,
      ticketId: row.ticketId, status: row.status,
    }))
  }
}
