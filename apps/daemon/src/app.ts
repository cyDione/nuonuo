/** Unified HTTP surface of the daemon: public `/v1/*` REST + SSE API, plugin callbacks, and optional `--web` static UI. */
import { serveStatic } from '@hono/node-server/serve-static'
import { defaultReasoningOf, describeError, KINDS, ModelError, PROVIDER_KINDS, PROVIDER_PRESETS, REASONING_LEVELS, ROLE_IDS, ROLES, type RoleId } from '@nuonuo/models'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { streamSSE } from 'hono/streaming'
import { randomBytes } from 'node:crypto'
import { createReadStream, existsSync, realpathSync } from 'node:fs'
import { extname, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import { z } from 'zod'
import { authenticateRequest, v1Cors, webUiGate, type AuthEnv } from './auth'
import { mountAuthRoutes } from './auth-routes'
import { AuthError, hasScope, PROTOCOL_VERSION, safeEqual } from './auth-service'
import { connectHost, DEFAULT_HOST, DEFAULT_PORT, networkUrls, readSavedConfig, resolveConfig, validHost, VERSION, writeSavedConfig } from './config'
import { Conversations, type Message } from './conversations'
import { EventHub, type SseOutgoingFrame } from './events'
import { buildTicketTimeline, extractRouterActionRuns } from './activity-runs'
import { dispositionText, reportsOf, ticketView, transcript } from './views'
import { PERSONA_LANGUAGES, PERSONA_ROLES, DEFAULT_PERSONA, DEFAULT_PROACTIVE, DomainError, StructuredCallError, DEFAULT_ACCESS, LOCAL_APPS, suggestSteps, parseMemoryExport, pendingGroupOf, type AccessSettings, KIND_LABEL, persona, savePersona, MEMORY_KINDS, type MemoryStatus, DEFAULT_EXECUTION, DEFAULT_REVIEW, proactiveHistory, proactiveSettings, ROUTER_SESSION, saveProactiveSettings, INSTRUCTIONS_MAX, WATCHDOG_SESSION, describeSurfaceCatalog, legacyCardToSurface, mimeOfFileName, projectSurfaceForRead, sanitizeSurfaceActionText, isCredentialApproval, CREDENTIAL_SAVED_SUMMARY, type NuonuoSurface, type SendingDevice, followupSummary, followupStats, resolveZonedTime, canGrant, credentialRequestView, scrubSecrets, type CredentialRequestRow, type CredentialRequestView, type Followup } from '@nuonuo/core'
import { kvGet, kvSet, newId, schema } from '@nuonuo/db'
import { findBrowser, type McpServerConfig } from '@nuonuo/agent-runtime'
import { desc, eq, and } from 'drizzle-orm'
import { BRIDGE_JS, ComputerError, fireRoutine, WINDOW_HEADERS, type BrowserInfo } from '@nuonuo/sources'
import { MOOD_PLUGIN_ID, moodView, pinDiary, removeDiary, resetMood, setMindConfig, setMoodEnabled, setMoodTone, setMoodValues } from '@nuonuo/plugins'
import { runDoctor } from './doctor'
import { MAX_UPLOAD, Uploads } from './uploads'
import { search } from './search'
import { clearChats, deleteConversationUploads, exportAll, PrivacySchema, privacySettings, savePrivacySettings, sideChats } from './data'
import { activateMcpSecret, publicMcpServers, saveMcpServers } from './mcp-secrets'
import { DEFAULT_NOTIFY, NotifySettingsSchema, notifySettings, saveNotifySettings } from './notices'
import type { Runtime } from './runtime'
import {
  CLIENT_ACCENTS,
  CLIENT_CLOSE_ACTIONS,
  CLIENT_TEXT_SIZES,
  CLIENT_THEMES,
  CLIENT_UI_LANGUAGES,
  CLIENT_VOICE_RATES,
  clientPrefs,
  saveClientPrefs,
} from './settings-tools'
import type { Updater } from './update'
import { allowsResourceTicket, eventAllowedForScopes, requiredScopeFor } from './v1-rbac'
import { stripKnownSecrets } from './push-crypto'

const PricesSchema = z.record(z.string(), z.object({ input: z.number().min(0).optional(), output: z.number().min(0).optional(),
  cacheRead: z.number().min(0).optional(), cacheWrite: z.number().min(0).optional() }).strict())
const ProviderBody = z.object({
  kind: z.enum(PROVIDER_KINDS), name: z.string().trim().min(1).max(60), baseUrl: z.string().url().nullish().or(z.literal('')),
  apiKey: z.string().max(500).nullish(), options: z.object({ prices: PricesSchema.optional(), headers: z.record(z.string(), z.string()).optional(), decisionsUrl: z.string().url().optional() }).optional(),
})
const ConversationPatch = z.object({ title: z.string().trim().min(1).max(80).optional(), pinned: z.boolean().optional(), archived: z.boolean().optional() }).strict()

const ClientPrefsBody = z.object({
  theme: z.enum(CLIENT_THEMES).optional(),
  accent: z.enum(CLIENT_ACCENTS).optional(),
  uiLanguage: z.enum(CLIENT_UI_LANGUAGES).optional(),
  ui_language: z.enum(CLIENT_UI_LANGUAGES).optional(),
  text: z.enum(CLIENT_TEXT_SIZES).optional(),
  text_size: z.enum(CLIENT_TEXT_SIZES).optional(),
  reduceMotion: z.boolean().optional(),
  reduce_motion: z.boolean().optional(),
  voiceInput: z.boolean().optional(),
  voice_input: z.boolean().optional(),
  voiceLang: z.string().trim().min(1).max(32).optional(),
  voice_lang: z.string().trim().min(1).max(32).optional(),
  autoSend: z.boolean().optional(),
  auto_send: z.boolean().optional(),
  readAloud: z.boolean().optional(),
  read_aloud: z.boolean().optional(),
  voiceRate: z.enum(CLIENT_VOICE_RATES).optional(),
  voice_rate: z.enum(CLIENT_VOICE_RATES).optional(),
  showRaw: z.boolean().optional(),
  show_raw: z.boolean().optional(),
  openAtLogin: z.boolean().optional(),
  open_at_login: z.boolean().optional(),
  tray: z.boolean().optional(),
  close: z.enum(CLIENT_CLOSE_ACTIONS).optional(),
  close_action: z.enum(CLIENT_CLOSE_ACTIONS).optional(),
  broadcast: z.boolean().optional(),
}).strict()

export class HttpError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string) { super(message) }
}

const PushRegisterSchema = z.object({
  provider: z.literal('huawei'),
  platform: z.literal('harmonyos'),
  token: z.string().max(4096),
  bundleName: z.string().trim().min(1).max(128),
  environment: z.enum(['production', 'debug']),
}).strict()

const PushTestSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
  testMessage: z.boolean().optional(),
  ttlSeconds: z.number().int().min(1).max(86_400).optional(),
}).strict().optional().default({})

/** Validation message for PUT /push that never echoes unknown key names/values or token-like input. */
function pushRegisterError(issues: readonly { code?: string; path?: PropertyKey[]; message: string }[], raw: unknown): string {
  const secrets: string[] = []
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const token = (raw as Record<string, unknown>).token
    if (typeof token === 'string') {
      secrets.push(token)
      if (token.trim()) secrets.push(token.trim())
    }
  }
  const parts = issues.map(issue => {
    if (issue.code === 'unrecognized_keys') return 'body: 包含不支持的字段'
    const path = (issue.path ?? []).map(segment => {
      const key = String(segment)
      return /^[A-Za-z0-9_]{1,32}$/.test(key) ? key : 'body'
    }).join('.') || 'body'
    return `${path}: ${issue.message}`
  })
  return stripKnownSecrets(parts.join('; '), secrets)
}

const deliveryLimit = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? Math.floor(n) : undefined
}

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) throw new HttpError(400, 'invalid', parsed.error.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '))
  return parsed.data
}

export interface AppControl {
  /** Stops and starts the service again (for settings that apply on start); missing when nothing would start it again. */
  restart?: () => void
  /** The port actually listened on (differs from the configured one for port 0). */
  port?: () => number
}

/** `closing` aborts on shutdown so long-lived event streams end instead of holding the HTTP server open. */
export function createApp(rt: Runtime, localAdminKey?: string, webRoot?: string, updater?: Updater, closing?: AbortSignal, control: AppControl = {}): Hono {
  const windowNonce = randomBytes(12).toString('hex')
  const app = new Hono()
  const conversations = new Conversations(rt.store, rt.hub)
  const uploads = new Uploads(rt.store, rt.uploadsDir)
  const getPort = () => control.port?.() ?? rt.config.port

  app.use('*', webUiGate(rt.config))

  app.onError((error, c) => {
    if (error instanceof AuthError) return c.json({ error: { code: error.code, message: error.message } }, error.status)
    if (error instanceof HttpError) return c.json({ error: { code: error.code, message: error.message } }, error.status)
    if (error instanceof DomainError) {
      const status = { invalid: 400, forbidden: 403, missing: 404, conflict: 409 } as const
      return c.json({ error: { code: error.code, message: error.message } }, status[error.code])
    }
    if (error instanceof ModelError) {
      return c.json({ error: { code: error.code, message: error.message } }, error.code === 'unknown_provider' ? 404 : error.code === 'no_model' ? 409 : 400)
    }
    if (error instanceof ComputerError) return c.json({ error: { code: 'computer', message: error.message } }, 400)
    console.error(error)
    return c.json({ error: { code: 'internal', message: describeError(error) } }, 500)
  })

  const api = new Hono<AuthEnv>()
  api.use('*', v1Cors(rt.config))
  const limitJson = bodyLimit({ maxSize: 2 * 1024 * 1024, onError: c => c.json({ error: { code: 'payload_too_large', message: '请求体超过 2MB 上限' } }, 413) })
  const limitTranscribe = bodyLimit({ maxSize: 30 * 1024 * 1024, onError: c => c.json({ error: { code: 'payload_too_large', message: '录音请求体超过 30MB 上限' } }, 413) })
  const limitUpload = bodyLimit({ maxSize: 55 * 1024 * 1024, onError: c => c.json({ error: { code: 'payload_too_large', message: '上传请求体超过 55MB 上限' } }, 413) })
  api.use('*', (c, next) => {
    const m = c.req.method
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return next()
    const subPath = c.req.path.startsWith('/v1') ? (c.req.path.slice(3) || '/') : c.req.path
    if (subPath === '/uploads' && m === 'POST') return limitUpload(c, next)
    if (subPath === '/transcribe' && m === 'POST') return limitTranscribe(c, next)
    return limitJson(c, next)
  })
  mountAuthRoutes(api, rt, localAdminKey, getPort)

  // Default-deny RBAC guard for every `/v1/*` endpoint outside `/v1/auth/*` (which handles its own public/admin guards).
  api.use('*', async (c, next) => {
    const subPath = c.req.path.startsWith('/v1') ? (c.req.path.slice(3) || '/') : c.req.path
    if (subPath.startsWith('/auth/') || subPath === '/auth') return next()
    const allowResourceTicket = allowsResourceTicket(subPath, c.req.method)
    const principal = authenticateRequest(c, rt.auth, localAdminKey, { allowResourceTicket })
    if (!principal) throw new AuthError(401, 'unauthorized', '未认证或令牌已过期，请刷新会话或重新登录')
    const needed = requiredScopeFor(subPath, c.req.method)
    if (needed && !hasScope(principal.scopes, needed)) {
      throw new AuthError(403, 'forbidden', `当前设备没有「${needed}」权限`)
    }
    c.set('principal', principal)
    await next()
  })

  const guard = <T>(fn: () => T): T => {
    try { return fn() } catch (error) {
      throw error instanceof HttpError || error instanceof AuthError || error instanceof DomainError
        ? error
        : new HttpError(400, 'invalid', (error as Error).message)
    }
  }

  const V1_FEATURES = ['messages', 'chat.stop', 'events.sse', 'uploads', 'notices', 'approvals', 'tasks', 'tickets.timeline', 'attention', 'settings', 'idempotency', 'speech', 'transcribe', 'surfaces.v1', 'credentials.v1', 'push.huawei.v1'] as const

  api.get('/hello', c => {
    const p = persona(rt.store)
    const principal = c.get('principal')
    const scopes = principal.scopes
    return c.json({
      protocol: PROTOCOL_VERSION,
      server: { name: 'nuonuo', version: VERSION, webUi: rt.config.web },
      assistant: { name: p.name, avatar: p.avatar, color: p.color, language: p.language },
      device: principal.device,
      sessionId: principal.sessionId,
      mainConversationId: rt.engine.mainConversation(),
      features: V1_FEATURES.filter(f =>
        f === 'chat.stop' ? hasScope(scopes, 'chat')
        : f === 'notices' ? hasScope(scopes, 'notices')
        : f === 'approvals' ? hasScope(scopes, 'approvals')
        : f === 'tasks' || f === 'tickets.timeline' || f === 'attention' ? hasScope(scopes, 'tasks:read')
        : f === 'settings' ? hasScope(scopes, 'admin')
        : f === 'speech' || f === 'transcribe' ? Boolean(rt.hub.resolve(f))
        : f === 'push.huawei.v1' ? rt.push.isReady()
        : true),
      limits: { maxUpload: MAX_UPLOAD, maxText: 100_000 },
    })
  })

  api.get('/health', c => {
    const principal = c.get('principal')
    const isAdmin = hasScope(principal.scopes, 'admin')
    return c.json({
      ok: true,
      version: VERSION,
      protocol: PROTOCOL_VERSION,
      webUi: rt.config.web,
      uptimeMs: Date.now() - rt.startedAt,
      ...(isAdmin ? { home: rt.config.home, pid: process.pid, secrets: rt.secrets.backend, effects: rt.effects.health() } : {}),
    })
  })

  // ── Huawei Push device registration, receipts and idempotent test trigger ──────────────────────────────────
  const canManagePush = (c: Context<AuthEnv>, deviceId: string) =>
    c.get('principal').deviceId === deviceId || hasScope(c.get('principal').scopes, 'admin')

  api.put('/devices/:deviceId/push', async c => {
    const deviceId = c.req.param('deviceId')
    const principal = c.get('principal')
    if (principal.deviceId !== deviceId) throw new HttpError(403, 'forbidden', '只能为当前设备注册推送')
    if (!rt.push.isReady()) throw new HttpError(409, 'push_not_configured', '服务端未配置华为推送')
    const device = rt.auth.getDevice(deviceId)
    if (!device || device.revokedAt !== null) throw new HttpError(403, 'forbidden', '设备不可用或已吊销')
    const rawBody = await c.req.json().catch(() => undefined)
    const parsed = PushRegisterSchema.safeParse(rawBody)
    if (!parsed.success) throw new HttpError(400, 'invalid', pushRegisterError(parsed.error.issues, rawBody))
    const input = parsed.data
    const token = input.token.trim()
    if (token.length < 32 || token.length > 512) throw new HttpError(400, 'invalid', 'token 长度需在 32 到 512 字符之间')
    const allowlist = rt.push.config?.bundleAllowlist ?? []
    if (!allowlist.includes(input.bundleName)) throw new HttpError(400, 'invalid', 'bundleName 不在允许列表内')
    const result = rt.push.register(deviceId, {
      provider: 'huawei',
      platform: 'harmonyos',
      token,
      bundleName: input.bundleName,
      environment: input.environment,
    })
    return c.json(result)
  })

  api.delete('/devices/:deviceId/push', c => {
    const deviceId = c.req.param('deviceId')
    if (!canManagePush(c, deviceId)) throw new HttpError(403, 'forbidden', '只能撤销当前设备或由管理员操作')
    return c.json(rt.push.unregister(deviceId))
  })

  api.get('/devices/:deviceId/push/deliveries', c => {
    const deviceId = c.req.param('deviceId')
    if (!canManagePush(c, deviceId)) throw new HttpError(403, 'forbidden', '只能查看当前设备或由管理员查看')
    const deliveries = rt.push.listDeliveries({
      deviceId,
      requestId: c.req.query('requestId')?.trim() || undefined,
      idempotencyKey: c.req.query('idempotencyKey')?.trim() || undefined,
      limit: deliveryLimit(c.req.query('limit')),
    })
    return c.json({ deliveries })
  })

  api.get('/push/deliveries', c => c.json({
    deliveries: rt.push.listDeliveries({
      requestId: c.req.query('requestId')?.trim() || undefined,
      idempotencyKey: c.req.query('idempotencyKey')?.trim() || undefined,
      deviceId: c.req.query('deviceId')?.trim() || undefined,
      limit: deliveryLimit(c.req.query('limit')),
    }),
  }))

  api.post('/devices/:deviceId/push/test', async c => {
    const deviceId = c.req.param('deviceId')
    if (!canManagePush(c, deviceId)) throw new HttpError(403, 'forbidden', '只能为当前设备或由管理员触发测试推送')
    if (!rt.push.isReady()) throw new HttpError(409, 'push_not_configured', '服务端未配置华为推送')
    const input = await body(c, PushTestSchema)
    const key = input.idempotencyKey?.trim() || undefined
    if (key) {
      const existing = rt.push.findDeliveryByKey(key)
      if (existing && existing.deviceId !== deviceId) throw new HttpError(409, 'conflict', '幂等键已被其他设备使用')
      if (existing) return c.json({ ok: true, delivery: existing, deduplicated: true })
    }
    if (!rt.push.activeRegistrationFor(deviceId)) throw new HttpError(404, 'push_not_registered', '该设备尚未注册推送 Token')
    const result = await rt.push.triggerTest(deviceId, {
      ...(key ? { idempotencyKey: key } : {}),
      // Server-fixed test copy: clients can never inject title/body/action/uri into a test push.
      title: '糯糯',
      body: '这是一条测试通知。',
      testMessage: input.testMessage ?? true,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
    })
    if (!result) throw new HttpError(404, 'push_not_registered', '该设备尚未注册推送 Token')
    return c.json({ ok: true, delivery: result.delivery, deduplicated: !result.created })
  })

  // Updates (packaged Linux build): GET is the cached status, POST /check asks GitHub now, POST runs install.sh.
  const updates = () => { if (!updater) throw new HttpError(404, 'not_found', '更新不可用'); return updater }
  api.get('/update', c => c.json(updates().status()))
  api.post('/update/check', async c => c.json(await updates().check()))
  api.put('/update/settings', async c => c.json(updates().setPrefs(await body(c, z.object({ auto: z.boolean(), channel: z.enum(['stable', 'beta']), install: z.boolean() }).partial().strict()))))
  api.post('/update', async c => {
    try { return c.json(await updates().update()) } catch (error) { throw error instanceof HttpError ? error : new HttpError(409, 'update_failed', (error as Error).message) }
  })

  // Network access & WebUI toggle: saved to <home>/config.json and applied on the next start.
  const access = () => {
    const cfg = rt.config
    const saved = readSavedConfig(cfg.home)
    const port = getPort()
    const next = resolveConfig({
      host: cfg.sources.host === 'flag' ? cfg.host : undefined,
      port: cfg.sources.port === 'flag' ? cfg.port : undefined,
      web: cfg.sources.web === 'flag' ? cfg.web : undefined,
    })
    return {
      running: { host: cfg.host, port, web: cfg.web },
      saved: { host: saved.host ?? DEFAULT_HOST, port: saved.port ?? DEFAULT_PORT, web: saved.web ?? false },
      sources: cfg.sources,
      localUrl: `http://${connectHost(cfg.host)}:${port}`,
      networkUrls: networkUrls(cfg.host, port),
      restartNeeded: next.host !== cfg.host || (next.port !== cfg.port && cfg.port !== 0) || next.web !== cfg.web,
      canRestart: Boolean(control.restart),
    }
  }
  const AccessBody = z.object({
    host: z.string().trim().refine(validHost, '无效的监听地址').optional(),
    port: z.number().int().min(1).max(65535).optional(),
    web: z.boolean().optional(),
  }).strict()
  api.get('/system/access', c => c.json(access()))
  api.put('/system/access', async c => {
    const input = await body(c, AccessBody)
    guard(() => writeSavedConfig(rt.config.home, input))
    return c.json(access())
  })
  api.post('/system/restart', c => {
    if (!control.restart) throw new HttpError(409, 'cannot_restart', '这个进程没有办法自己重启：请手动重启服务')
    // Answer first; the restart closes this connection.
    setTimeout(() => control.restart?.(), 300)
    return c.json({ ok: true })
  })
  api.get('/doctor', async c => c.json({ checks: await runDoctor(rt) }))
  api.get('/catalog', c => c.json({ presets: PROVIDER_PRESETS, kinds: Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, { label: v.label }])), roles: ROLES, reasoningLevels: REASONING_LEVELS }))

  // Providers
  api.get('/providers', c => c.json({ providers: rt.hub.listProviders() }))
  api.post('/providers', async c => {
    const input = await body(c, ProviderBody)
    if (input.kind === 'openai-compatible' && !input.baseUrl) throw new HttpError(400, 'invalid', 'OpenAI 兼容供应商需要 Base URL')
    const provider = rt.hub.createProvider({ ...input, baseUrl: input.baseUrl || null })
    // The first provider of a new install puts the layers on a model from its live list; nothing changes once one is set.
    void rt.hub.applyLiveDefault(provider.id).catch(() => {})
    return c.json({ provider }, 201)
  })
  api.patch('/providers/:id', async c => {
    const input = await body(c, ProviderBody.partial())
    return c.json({ provider: rt.hub.updateProvider(c.req.param('id'), input) })
  })
  api.delete('/providers/:id', c => { rt.hub.deleteProvider(c.req.param('id')); return c.body(null, 204) })
  // `?role=` filters and orders for that layer (the reviewer gets Jev first). Never cached: the page's refresh must refetch.
  api.get('/providers/:id/models', async c => {
    const role = c.req.query('role') as RoleId | undefined
    if (role !== undefined && !ROLE_IDS.includes(role)) throw new HttpError(400, 'invalid', `unknown layer ${role}`)
    c.header('Cache-Control', 'no-store')
    return c.json(await rt.hub.modelOptions(c.req.param('id'), role))
  })
  api.post('/models/test', async c => {
    const { kind, ...ref } = await body(c, z.object({ providerId: z.string(), model: z.string().trim().min(1), kind: z.enum(['language', 'embedding', 'transcription', 'speech']).optional() }))
    return c.json(await rt.hub.testModel(ref, kind))
  })
  api.get('/models/reasoning-info', c => {
    const providerId = c.req.query('providerId')?.trim()
    const model = c.req.query('model')?.trim()
    return c.json(providerId && model ? rt.hub.reasoningInfo({ providerId, model }) : rt.hub.reasoningInfo())
  })

  // Layers
  api.get('/roles', c => {
    const configs = rt.hub.roleConfigs()
    const defaults = Object.fromEntries(ROLE_IDS.map(role => [role, defaultReasoningOf(role)]))
    const resolved = Object.fromEntries(ROLE_IDS.map(role => {
      const r = rt.hub.resolve(role)
      return [role, r ? {
        source: r.source,
        model: r.config.chain[0],
        effectiveReasoning: r.config.reasoning ?? defaultReasoningOf(role),
        defaultReasoning: defaultReasoningOf(role),
        reasoningInfo: rt.hub.reasoningInfo(r.config.chain[0]),
        today: rt.hub.usageToday(role),
      } : null]
    }))
    return c.json({ configs, defaults, resolved })
  })
  api.put('/roles/:role', async c => {
    const role = c.req.param('role') as RoleId
    if (!ROLE_IDS.includes(role)) throw new HttpError(404, 'missing', `unknown layer ${role}`)
    const config = rt.hub.saveRole(role, await c.req.json().catch(() => undefined))
    rt.bus.emit({ type: 'settings.updated', keys: ['roles'] })
    return c.json({ config })
  })

  // Usage
  api.get('/usage', c => {
    const days = Math.min(Math.max(Number(c.req.query('days')) || 1, 1), 90)
    const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - (days - 1))
    const daily = rt.store.sqlite.prepare(`SELECT date(at / 1000, 'unixepoch', 'localtime') AS day, role,
        sum(input_tokens + output_tokens) AS tokens, sum(cost_usd) AS costUsd, count(*) AS calls
      FROM usage_ledger WHERE at >= ? GROUP BY day, role ORDER BY day`).all(start.getTime())
    return c.json({ since: start.getTime(), rows: rt.hub.usageSince(start.getTime()), daily })
  })

  const resolveConversationId = (raw: string) => raw === 'main' ? rt.engine.mainConversation() : raw
  const isAdminOf = (c: Context<AuthEnv>) => hasScope(c.get('principal').scopes, 'admin')
  /** Credential input card view: admin devices may submit a pending card; everyone else gets a read-only redacted view. */
  const credentialRequestViewFor = (view: CredentialRequestView, isAdmin: boolean): CredentialRequestView & { canSubmit: boolean } => {
    const submitted = view.status === 'submitted'
    const base: CredentialRequestView & { canSubmit: boolean } = submitted
      ? { ...view, accountPreset: null, resolvedSummary: CREDENTIAL_SAVED_SUMMARY, canSubmit: false }
      : { ...view, canSubmit: isAdmin && view.status === 'pending' }
    if (isAdmin) return base
    return {
      ...base,
      accountPreset: null,
      decidedBy: null,
      canSubmit: false,
      ...(view.status === 'cancelled' ? { resolvedSummary: '已取消' } : {}),
      ...(view.status === 'expired' ? { resolvedSummary: '已过期' } : {}),
    }
  }
  const credentialRequestFor = (row: CredentialRequestRow, isAdmin: boolean) => credentialRequestViewFor(credentialRequestView(row), isAdmin)
  const credentialRequestsForTicket = (ticketId: string, isAdmin: boolean) =>
    rt.store.db.select().from(schema.credentialRequests)
      .where(eq(schema.credentialRequests.ticketId, ticketId))
      .orderBy(desc(schema.credentialRequests.createdAt)).all()
      .map(row => credentialRequestFor(row, isAdmin))
  const requireVisibleConversation = (c: Context<AuthEnv>, id: string) => {
    const conv = conversations.get(id)
    if (!conv || (!isAdminOf(c) && conv.source === 'watchdog')) throw new HttpError(404, 'missing', 'no such conversation')
    return conv
  }
  const requireVisibleMessage = (c: Context<AuthEnv>, messageId: string) => {
    const msg = conversations.message(messageId)
    if (!msg) throw new HttpError(404, 'missing', 'no such message')
    const conv = conversations.get(msg.conversationId)
    if (!conv || (!isAdminOf(c) && conv.source === 'watchdog')) throw new HttpError(404, 'missing', 'no such message')
    return msg
  }
  const taskOf = (id: string, cache?: Map<string, ReturnType<typeof rt.engine.ticket> | undefined>) => {
    if (cache?.has(id)) return cache.get(id)
    let found: ReturnType<typeof rt.engine.ticket> | undefined
    try { found = rt.engine.ticket(id) } catch { found = undefined }
    cache?.set(id, found)
    return found
  }
  /** Only devices that may read the original conversation get the original-mail link; the summary never carries bodies. */
  const canReadConversation = (c: Context<AuthEnv>) => hasScope(c.get('principal').scopes, 'chat')
  const followupSummaryFor = (ticketId: string, includeThreadUrl: boolean) => {
    const f = rt.followups.activeForTicket(ticketId)
    return f ? { ...followupSummary(f, { includeThreadUrl }), paused: rt.pauseRegistry.isFollowupPaused(f) } : undefined
  }
  const requireFollowup = (ticketId: string): Followup => {
    if (!taskOf(ticketId)) throw new HttpError(404, 'missing', `没有任务 ${ticketId}`)
    // Terminal agreements still answer with a version/state conflict (409) instead of looking missing.
    const f = rt.followups.activeForTicket(ticketId) ?? rt.followups.list({ ticketId }).at(-1)
    if (!f) throw new HttpError(404, 'missing', '这个任务没有跟进记录')
    return f
  }
  /** Ticket view for a caller: follow-up tasks hide mail-derived report/attention text from devices without `chat`. */
  const ticketViewFor = (
    c: Context<AuthEnv>,
    t: ReturnType<typeof rt.engine.ticket>,
    approvals: { id: string; tool: string; input: Record<string, unknown>; reason: string; risk: string; createdAt: number }[] = [],
  ) => {
    const canChat = canReadConversation(c)
    const hideFollowupDetail = t.mandate.purpose === 'followup' && !canChat
    return ticketView(
      rt.engine,
      hideFollowupDetail ? { ...t, latestReport: null, attention: null } : t,
      approvals, rt.agents, followupSummaryFor(t.id, canChat),
      credentialRequestsForTicket(t.id, isAdminOf(c)),
    )
  }
  const followupResponse = (c: Context<AuthEnv>, f: Followup) => {
    const includeThreadUrl = canReadConversation(c)
    const ticket = rt.engine.ticket(f.ticketId)
    return {
      followup: { ...followupSummary(f, { includeThreadUrl }), paused: rt.pauseRegistry.isFollowupPaused(f) },
      ticket: ticketViewFor(c, ticket, rt.reviewer.pending(ticket.id)),
    }
  }
  const resolveFollowupDue = (input: { dueAt?: number | undefined; dueLocal?: string | undefined; timezone?: string | undefined }, fallbackTimezone: string) => {
    const timezone = input.timezone?.trim() || fallbackTimezone
    if (input.dueAt !== undefined) {
      if (!Number.isFinite(input.dueAt)) throw new HttpError(400, 'invalid', '检查时间无效')
      return { dueAt: Math.trunc(input.dueAt), timezone }
    }
    if (!input.dueLocal) throw new HttpError(400, 'invalid', '缺少检查时间')
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(input.dueLocal.trim())
    if (!m) throw new HttpError(400, 'invalid', '检查时间格式应为 YYYY-MM-DD HH:mm')
    const resolved = resolveZonedTime({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]), hour: Number(m[4]), minute: Number(m[5]) }, timezone)
    if (!resolved.ok) {
      throw new HttpError(400, 'invalid', resolved.reason === 'ambiguous' ? '当地时间因夏令时回拨有两个可能，请改用具体时刻' : resolved.reason === 'nonexistent' ? '当地时间因夏令时切换不存在' : '时区无效')
    }
    return { dueAt: resolved.at, timezone }
  }
  const FollowupVersionBody = z.object({ version: z.number().int().min(1) }).strict()
  const FollowupDueBody = z.object({
    version: z.number().int().min(1),
    dueAt: z.number().int().optional(),
    dueLocal: z.string().min(1).max(32).optional(),
    timezone: z.string().min(1).max(80).optional(),
  }).strict()
  const enrichMessage = (m: Message, ticketCache?: Map<string, ReturnType<typeof rt.engine.ticket> | undefined>, isAdmin = false) => {
    const meta = (m.meta ?? {}) as {
      attachments?: { id: string; name: string; mime?: string; size: number }[]
      device?: SendingDevice
      recalled?: boolean
      result?: { files?: { id: string; name: string; mime?: string; size: number }[] }
      surface?: NuonuoSurface
      card?: { type?: string }
      credentialRequestId?: string
    }
    const rawSurface: NuonuoSurface | undefined = meta.surface ?? (meta.card && meta.card.type !== 'mac_permission' ? legacyCardToSurface(meta.card, m.id) : undefined)
    const surface: NuonuoSurface | undefined = rawSurface ? projectSurfaceForRead(rawSurface, 'ui') : undefined
    const nextMeta = surface ? (meta.surface ? { ...meta, surface } : { ...meta, surface, card: undefined }) : m.meta
    const credentialRow = typeof meta.credentialRequestId === 'string' ? rt.vault.request(meta.credentialRequestId) : undefined
    const credentialRequest = credentialRow ? credentialRequestFor(credentialRow, isAdmin) : null
    const t = m.ticketId ? taskOf(m.ticketId, ticketCache) : undefined
    const task = m.ticketId ? { id: m.ticketId, title: t?.title ?? '', state: (!t || t.ended ? 'done' : t.attention ? 'waiting' : 'working') as 'working' | 'waiting' | 'done' } : null
    const seenAttachIds = new Set<string>()
    const mergedAttachments: { id: string; name: string; mime: string; size: number }[] = []
    for (const f of [...(meta.attachments ?? []), ...(meta.result?.files ?? [])]) {
      if (!f?.id || seenAttachIds.has(f.id)) continue
      seenAttachIds.add(f.id)
      mergedAttachments.push({
        id: f.id,
        name: f.name,
        mime: mimeOfFileName(f.name, f.mime),
        size: f.size,
      })
    }
    return {
      ...m,
      meta: nextMeta,
      text: m.content,
      surface: surface ?? null,
      credentialRequest,
      attachments: mergedAttachments,
      taskId: m.ticketId ?? null,
      task,
      final: m.role === 'assistant' && (!task || task.state !== 'working' || meta.result !== undefined),
      device: meta.device ? { id: meta.device.id, name: meta.device.name, kind: meta.device.kind } : null,
      recalled: Boolean(meta.recalled),
    }
  }
  const approvalView = (a: ReturnType<typeof rt.reviewer.pending>[number], isAdmin = true) => {
    let task: string | null = null
    let conversationId: string | null = null
    try {
      const t = rt.engine.ticket(a.ticketId)
      task = t.title
      const cnv = rt.engine.conversationOfThread(t.threadId) ?? null
      conversationId = cnv && (isAdmin || conversations.get(cnv)?.source !== 'watchdog') ? cnv : null
    } catch { /* gone */ }
    const input = a.input as { command?: string; summary?: string; card?: unknown; standing?: boolean; _details?: unknown; _binding?: unknown; credentialUse?: unknown; credentialWrite?: unknown; credentialException?: unknown }
    const card = (a as { card?: unknown }).card ?? input.card
    // AC-11b: the real facts come deterministically from review.ts, never from the model's card text.
    const details = input._details ?? null
    const { _binding: _omitBinding, _details: _omitDetails, ...safeInput } = input
    void _omitBinding; void _omitDetails
    return {
      ...a,
      input: safeInput,
      taskId: a.ticketId,
      task,
      conversationId,
      command: String(input.command ?? input.summary ?? a.tool),
      action: String(input.summary ?? input.command ?? a.tool).slice(0, 500),
      ...(details ? { details } : {}),
      ...(card !== undefined ? { card } : {}),
      credentialUse: Boolean(input.credentialUse || input.credentialWrite || input.credentialException),
      standing: canGrant(a),
      adminOnly: isCredentialApproval(a),
    }
  }
  const eventHub = new EventHub(rt.bus, {
    enrichMessage: e => {
      const m = conversations.message(e.messageId)
      return m ? { ...e, message: enrichMessage(m) } : e
    },
    resolveApproval: id => {
      const pending = rt.reviewer.pending().find(a => a.id === id)
      return pending ? { op: 'requested', approval: approvalView(pending, false) } : { op: 'resolved', id }
    },
  })
  closing?.addEventListener('abort', () => eventHub.close(), { once: true })

  /** Lightweight reconnect state snapshot (`chat` scope); dynamically filtered by caller RBAC scopes. */
  api.get('/state', c => {
    const principal = c.get('principal')
    const scopes = principal.scopes
    const isAdmin = hasScope(scopes, 'admin')
    const canReadAllTickets = hasScope(scopes, 'tasks:read')
    const canReadApprovals = hasScope(scopes, 'approvals')
    const activeTickets = rt.engine.tickets({ open: true })
      .map(t => ({ t, conversationId: rt.engine.conversationOfThread(t.threadId) ?? null }))
      .filter(({ conversationId }) => {
        if (canReadAllTickets) return true
        if (!conversationId) return false
        return isAdmin || conversations.get(conversationId)?.source !== 'watchdog'
      })
      .map(({ t, conversationId }) => ({
        id: t.id,
        conversationId,
        title: t.title,
        stage: rt.engine.stage(t),
        sessionState: rt.agents.isRunning(t.sessionId) ? ('running' as const) : ('idle' as const),
        updatedAt: t.updatedAt,
      }))
    return c.json({
      cursor: eventHub.cursor,
      bootId: eventHub.bootId,
      serverTime: Date.now(),
      router: { state: rt.agents.isRunning(ROUTER_SESSION) ? 'running' : 'idle' },
      activeTickets,
      pendingApprovals: canReadApprovals ? rt.reviewer.pending().map(a => approvalView(a, isAdmin)) : [],
      pendingCredentialRequests: rt.store.db.select().from(schema.credentialRequests)
        .where(eq(schema.credentialRequests.status, 'pending'))
        .orderBy(desc(schema.credentialRequests.createdAt)).all()
        .filter(row => {
          const conv = conversations.get(row.conversationId)
          return Boolean(conv) && (isAdmin || conv?.source !== 'watchdog')
        })
        .map(row => credentialRequestFor(row, isAdmin)),
    })
  })

  const sentByClientId = new Map<string, string>()

  // Conversations & messages (unified for full clients + lightweight SDK clients)
  api.get('/conversations', c => {
    const mainId = rt.engine.mainConversation()
    const isAdmin = hasScope(c.get('principal').scopes, 'admin')
    const list = conversations.list(isAdmin && c.req.query('archived') === '1')
      .filter(x => isAdmin || x.source !== 'watchdog')
      .map(x => ({ ...x, main: x.id === mainId }))
    return c.json({ conversations: list })
  })
  api.post('/conversations', async c => {
    const input = await body(c, z.object({ title: z.string().trim().min(1).max(80).optional() }).optional().default({}))
    const created = conversations.create(input.title)
    return c.json({ conversation: { ...created, main: false } }, 201)
  })
  api.patch('/conversations/:id', async c => {
    const id = resolveConversationId(c.req.param('id'))
    requireVisibleConversation(c, id)
    const updated = conversations.update(id, await body(c, ConversationPatch))
    if (!updated) throw new HttpError(404, 'missing', 'no such conversation')
    return c.json({ conversation: updated })
  })
  api.get('/conversations/main', c => c.json({ id: rt.engine.mainConversation() }))
  api.get('/persona', c => c.json({ persona: persona(rt.store), defaults: DEFAULT_PERSONA }))
  api.put('/persona', async c => {
    const input = await body(c, z.object({ name: z.string().max(40), avatar: z.string().max(250_000), color: z.string().regex(/^#[0-9a-fA-F]{6}$/), personality: z.string().max(2_000), limits: z.array(z.string().max(200)).max(20), role: z.enum(PERSONA_ROLES), language: z.enum(PERSONA_LANGUAGES) }).partial())
    const next = savePersona(rt.store, input)
    rt.bus.emit({ type: 'persona.updated' })
    rt.bus.emit({ type: 'settings.updated', keys: ['persona'] })
    return c.json({ persona: next })
  })
  // 个性与心境 (Figma sections 29 and 31): what 它是谁 and its window show; they are its only entry.
  const mood = () => rt.plugins.stateOf(MOOD_PLUGIN_ID)
  api.get('/mood', c => c.json({ mood: moodView(mood()) }))
  /** The switch, values dragged in the window (from the next message on), and the sensitivities / diary switch. */
  api.put('/mood', async c => {
    const input = await body(c, z.object({
      enabled: z.boolean().optional(),
      values: z.object({ mood: z.number().min(-1).max(1), energy: z.number().min(0).max(1), patience: z.number().min(0).max(100), trust: z.number().min(0).max(100) }).partial().optional(),
      config: z.object({ up: z.number(), down: z.number(), diary: z.boolean() }).partial().optional(),
      tone: z.object({ x: z.number().min(-1).max(1), y: z.number().min(-1).max(1) }).optional(),
    }))
    if (input.enabled !== undefined) setMoodEnabled(mood(), input.enabled)
    if (input.values) setMoodValues(mood(), input.values)
    if (input.config) setMindConfig(mood(), input.config)
    if (input.tone) setMoodTone(mood(), input.tone)
    rt.bus.emit({ type: 'settings.updated', keys: ['mood'] })
    return c.json({ mood: moodView(mood()) })
  })
  api.post('/mood/diary/:id', async c => {
    const { pinned } = await body(c, z.object({ pinned: z.boolean() }))
    pinDiary(mood(), c.req.param('id'), pinned)
    rt.bus.emit({ type: 'settings.updated', keys: ['mood'] })
    return c.json({ mood: moodView(mood()) })
  })
  api.delete('/mood/diary/:id', c => {
    removeDiary(mood(), c.req.param('id'))
    rt.bus.emit({ type: 'settings.updated', keys: ['mood'] })
    return c.json({ mood: moodView(mood()) })
  })
  api.post('/mood/reset', c => {
    resetMood(mood())
    rt.bus.emit({ type: 'settings.updated', keys: ['mood'] })
    return c.json({ mood: moodView(mood()) })
  })
  api.delete('/conversations/:id', c => {
    const id = resolveConversationId(c.req.param('id'))
    if (id === rt.engine.mainConversation()) throw new HttpError(409, 'conflict', '主对话不能删除')
    const conv = conversations.get(id)
    if (conv) {
      if (!isAdminOf(c) && conv.source === 'watchdog') throw new HttpError(404, 'missing', 'no such conversation')
      if (conv.source === 'watchdog') throw new HttpError(409, 'conflict', '看护会话不能删除')
      for (const t of rt.engine.tickets({ threadId: rt.engine.threadOf(id), open: true })) rt.engine.stopTask(t.id, 'person', '对话已删除')
      deleteConversationUploads(rt.store, id, rt.uploadsDir)
    }
    conversations.delete(id)
    return c.body(null, 204)
  })
  api.post('/conversations/:id/stop', c => {
    const id = resolveConversationId(c.req.param('id'))
    requireVisibleConversation(c, id)
    const { stoppedTickets, cancelledRouter } = rt.engine.stopConversation(id, '主人在界面上停止')
    return c.json({ ok: true, stoppedTickets, cancelledRouter })
  })
  api.get('/conversations/:id/messages', c => {
    const id = resolveConversationId(c.req.param('id'))
    const conversation = requireVisibleConversation(c, id)
    const after = c.req.query('after')
    const rawLimit = c.req.query('limit')
    const parsedLimit = rawLimit ? Math.min(Math.max(Number(rawLimit) || 50, 1), 200) : undefined
    let list: Message[]
    if (after) {
      const anchor = conversations.message(after)
      if (!anchor || anchor.conversationId !== conversation.id) throw new HttpError(404, 'missing', '`after` 不是这个对话里的消息')
      list = conversations.messages(conversation.id, { after, limit: parsedLimit ?? 50 })
    } else if (parsedLimit !== undefined) {
      list = conversations.messages(conversation.id, { limit: parsedLimit })
    } else {
      list = conversations.messages(conversation.id)
    }
    const ticketCache = new Map<string, ReturnType<typeof rt.engine.ticket> | undefined>()
    return c.json({ conversationId: conversation.id, conversation, messages: list.map(m => enrichMessage(m, ticketCache, isAdminOf(c))) })
  })
  /** The owner's message becomes a trigger; the router or the task's worker picks it up and answers over /v1/events. */
  api.post('/conversations/:id/messages', async c => {
    const id = resolveConversationId(c.req.param('id'))
    const conv = conversations.get(id)
    if (!conv) throw new HttpError(404, 'missing', 'no such conversation')
    const principal = c.get('principal')
    if (!hasScope(principal.scopes, 'admin') && conv.source === 'watchdog') throw new HttpError(404, 'missing', 'no such conversation')
    const parsed = await body(
      c,
      z.object({
        content: z.string().trim().max(100_000).optional(),
        text: z.string().trim().max(100_000).optional(),
        replyTo: z.string().optional(),
        attachments: z.array(z.string()).max(20).optional(),
        quote: z.string().optional(),
        clientId: z.string().trim().min(1).max(100).optional(),
      }).refine(b => ((b.content ?? b.text ?? '').length > 0) || (b.attachments?.length ?? 0) > 0, '消息不能为空'),
    )
    const content = parsed.content ?? parsed.text ?? ''
    const idemKey = parsed.clientId ? `${principal.deviceId}:${parsed.clientId}` : undefined
    const earlier = idemKey ? sentByClientId.get(idemKey) : undefined
    if (earlier) {
      const m = conversations.message(earlier)
      if (m) return c.json({ message: enrichMessage(m, undefined, isAdminOf(c)), duplicate: true }, 200)
    }
    if (!rt.hub.resolve('router')) throw new ModelError('no_model', '主 Agent 还没有配置模型：请到 设置 → 分层模型 选择')
    const files = guard(() => uploads.take(parsed.attachments ?? []))
    const quoted = parsed.quote ? conversations.message(parsed.quote) : undefined
    if (parsed.quote && (!quoted || quoted.conversationId !== id)) throw new HttpError(400, 'invalid', '引用的消息不在这个对话里')
    const sendingDevice: SendingDevice | undefined = !principal.isLocalAdmin
      ? { id: principal.device.id, name: principal.device.name, kind: principal.device.kind, display: principal.device.display }
      : undefined
    const result = rt.engine.receiveMessage(id, content, {
      ...(parsed.replyTo ? { replyTo: parsed.replyTo } : {}),
      ...(files.length ? { attachments: files } : {}),
      ...(quoted ? { quote: { messageId: quoted.id, text: quoted.content } } : {}),
      ...(sendingDevice ? { device: sendingDevice } : {}),
    })
    void conversations.autoTitle(id).then(named => { if (named) rt.bus.emit({ type: 'conversation.updated', conversationId: id }) })
    if (idemKey) {
      sentByClientId.set(idemKey, result.messageId)
      if (sentByClientId.size > 1_000) sentByClientId.delete(sentByClientId.keys().next().value!)
    }
    const created = conversations.message(result.messageId)!
    return c.json({ message: enrichMessage(created, undefined, isAdminOf(c)), deliveredTo: result.deliveredTo }, 201)
  })
  // Generative UI Surfaces (A2UI v1.0 JSON wire-compatible, one-shot action submission)
  api.get('/surfaces/catalog', c => c.json(describeSurfaceCatalog()))
  api.post('/surfaces/:id/action', async c => {
    const principal = c.get('principal')
    const input = await body(c, z.object({
      actionId: z.string().trim().min(1).max(48),
      values: z.record(z.string(), z.unknown()).optional(),
    }))
    const sendingDevice: SendingDevice | undefined = !principal.isLocalAdmin
      ? { id: principal.device.id, name: principal.device.name, kind: principal.device.kind, display: principal.device.display }
      : undefined
    const res = rt.engine.submitSurfaceAction(c.req.param('id'), {
      actionId: input.actionId,
      ...(input.values ? { values: input.values } : {}),
      ...(sendingDevice ? { device: sendingDevice } : {}),
    })
    return c.json({ surface: res.surface, deliveredTo: res.deliveredTo, messageIds: res.messageIds, ...(res.ticketId ? { ticketId: res.ticketId } : {}) })
  })
  // Voice (TTS & STT for any client with `chat` scope)
  api.post('/speech', async c => {
    const input = await body(c, z.object({ text: z.string().trim().min(1).max(4000), voice: z.string().max(64).optional(), format: z.enum(['mp3', 'wav', 'opus', 'aac', 'flac']).optional() }))
    const audio = await rt.hub.speak(input.text, { ...(input.voice ? { voice: input.voice } : {}), ...(input.format ? { format: input.format } : {}) }, { ref: c.get('principal').deviceId })
    if (!audio) throw new HttpError(409, 'unavailable', '还没有设置朗读模型（设置 → 模型 → 朗读）')
    return new Response(Buffer.from(audio.bytes), { headers: { 'content-type': audio.mime, 'cache-control': 'no-store' } })
  })
  api.post('/transcribe', async c => {
    const form = await c.req.parseBody()
    const file = form.file
    if (!(file instanceof File)) throw new HttpError(400, 'invalid', '缺少录音（multipart 字段 file）')
    if (file.size > 25 * 1024 * 1024) throw new HttpError(400, 'too_large', '录音超过 25MB')
    const heard = await rt.hub.transcribe(new Uint8Array(await file.arrayBuffer()), { ref: c.get('principal').deviceId })
    if (!heard) throw new HttpError(409, 'unavailable', '还没有设置听写模型（设置 → 模型 → 听写）')
    return c.json(heard)
  })
  // Attachments: uploaded first (a chip in the composer), then sent with the message by id.
  api.post('/uploads', async c => {
    const form = await c.req.parseBody()
    const file = form.file
    if (!(file instanceof File)) throw new HttpError(400, 'invalid', '缺少文件')
    if (file.size > MAX_UPLOAD) throw new HttpError(400, "too_large", "文件超过 50MB")
    const conversationId = typeof form.conversation === 'string' && form.conversation ? form.conversation : undefined
    if (conversationId && !conversations.get(conversationId)) throw new HttpError(404, 'missing', 'no such conversation')
    const bytes = new Uint8Array(await file.arrayBuffer())
    const saved = guard(() => uploads.save({ name: file.name, mime: file.type, bytes, ...(conversationId ? { conversationId } : {}) }))
    return c.json({ upload: { id: saved.id, name: saved.name, mime: saved.mime, size: saved.size } }, 201)
  })
  api.get('/uploads/:id', c => {
    const row = uploads.get(c.req.param('id'))
    if (!row || !existsSync(row.path)) throw new HttpError(404, 'missing', '附件已不存在')
    const inline = /^image\/(png|jpeg|gif|webp)$|^application\/pdf$/.test(row.mime) && !c.req.query('download')
    return new Response(Readable.toWeb(createReadStream(row.path)) as ReadableStream, { headers: { 'content-type': inline ? row.mime : 'application/octet-stream',
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.name)}`, 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'", 'cache-control': 'private, max-age=3600' } })
  })
  api.delete('/uploads/:id', c => { if (!uploads.discard(c.req.param('id'))) throw new HttpError(409, 'conflict', '已发送的附件不能删除'); return c.body(null, 204) })
  /** 「整理一下前面的」: the assistant's working memory of the chat is summarised now, and the chat shows where. */
  api.post('/conversations/:id/compact', async c => {
    const id = resolveConversationId(c.req.param('id'))
    requireVisibleConversation(c, id)
    if (!rt.hub.resolve('summarizer') && !rt.hub.resolve('router')) throw new ModelError('no_model', '还没有配置模型')
    if (rt.agents.isRunning(ROUTER_SESSION)) throw new HttpError(409, 'conflict', '它正在回你，等它说完再整理')
    const session = rt.agents.session(ROUTER_SESSION)
    let compacted = false
    try { compacted = session ? await rt.agents.compact(session) : false } catch (error) { throw new HttpError(400, 'model', `整理失败：${(error as Error).message}`) }
    if (!compacted) return c.json({ compacted: false, note: '前面的还不多，不用整理' })
    const messageId = newId('msg')
    const summary = (rt.store.sqlite.prepare("SELECT json_extract(payload, '$.summary') AS s FROM session_events WHERE session_id = ? AND kind = 'compaction' ORDER BY id DESC LIMIT 1").get(ROUTER_SESSION) as { s: string } | undefined)?.s ?? ''
    const count = (rt.store.sqlite.prepare("SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND role IN ('user', 'assistant')").get(id) as { n: number }).n
    rt.store.db.insert(schema.messages).values({ id: messageId, conversationId: id, role: 'system', content: '前面的聊天已整理', meta: { kind: 'compacted', count, summary }, createdAt: Date.now() }).run()
    rt.bus.emit({ type: 'message.created', conversationId: id, messageId })
    return c.json({ compacted: true, messageId })
  })
  api.post('/conversations/:id/read', c => {
    const id = resolveConversationId(c.req.param('id'))
    requireVisibleConversation(c, id)
    conversations.markRead(id)
    return c.json({ ok: true })
  })
  // Message actions: 撤回, 编辑 (take back and send the corrected text), 重新回答.
  api.post('/messages/:id/recall', c => {
    const msg = requireVisibleMessage(c, c.req.param('id'))
    rt.engine.recallMessage(msg.id)
    return c.json({ ok: true })
  })
  api.post('/messages/:id/edit', async c => {
    const { content } = await body(c, z.object({ content: z.string().trim().min(1).max(100_000) }))
    const old = requireVisibleMessage(c, c.req.param('id'))
    const principal = c.get('principal')
    const sendingDevice: SendingDevice | undefined = !principal.isLocalAdmin
      ? { id: principal.device.id, name: principal.device.name, kind: principal.device.kind, display: principal.device.display }
      : undefined
    rt.engine.recallMessage(old.id, { edited: true })
    const result = rt.engine.receiveMessage(old.conversationId, content, sendingDevice ? { device: sendingDevice } : undefined)
    const created = conversations.message(result.messageId)!
    return c.json({ message: enrichMessage(created, undefined, isAdminOf(c)) }, 201)
  })
  api.post('/messages/:id/regenerate', c => {
    const msg = requireVisibleMessage(c, c.req.param('id'))
    if (!rt.hub.resolve('router')) throw new ModelError('no_model', '主 Agent 还没有配置模型')
    rt.engine.regenerate(msg.id)
    return c.json({ ok: true })
  })
  api.get('/messages/:id', c => {
    const message = requireVisibleMessage(c, c.req.param('id'))
    return c.json({ message: enrichMessage(message, undefined, isAdminOf(c)) })
  })

  // Tasks
  api.get('/tickets', c => {
    const conversationId = c.req.query('conversation')
    const includeActions = c.req.query('includeActions') !== '0'
    const list = rt.engine.tickets(conversationId ? { threadId: rt.engine.threadOf(conversationId) } : {}).slice(0, 200)
    const pendingByTicket = new Map<string, ReturnType<typeof rt.reviewer.pending>>()
    for (const a of rt.reviewer.pending()) {
      const bucket = pendingByTicket.get(a.ticketId)
      if (bucket) bucket.push(a)
      else pendingByTicket.set(a.ticketId, [a])
    }
    const ticketViews = list.map(t => ticketViewFor(c, t, pendingByTicket.get(t.id) ?? []))
    const { runs: actions } = extractRouterActionRuns(rt.engine, rt.agents, {
      ...(conversationId ? { conversationId } : {}),
      limit: 50,
      store: rt.store,
    })
    const merged = includeActions
      ? [...ticketViews, ...actions].sort((a, b) => {
          const aLive = a.stage !== 'ended' ? 1 : 0
          const bLive = b.stage !== 'ended' ? 1 : 0
          if (aLive !== bLive) return bLive - aLive
          return (b.ended?.at ?? b.updatedAt ?? b.createdAt) - (a.ended?.at ?? a.updatedAt ?? a.createdAt)
        })
      : ticketViews
    return c.json({ tickets: merged, actions })
  })
  api.get('/tickets/:id', c => {
    const id = c.req.param('id')
    if (id.startsWith('act_')) {
      const { detailsById } = extractRouterActionRuns(rt.engine, rt.agents, { limit: 200, store: rt.store })
      const found = detailsById.get(id)
      if (!found) throw new HttpError(404, 'missing', `没有动作记录 ${id}`)
      return c.json(found)
    }
    const ticket = rt.engine.ticket(id)
    const canChat = canReadConversation(c)
    const view = ticketViewFor(c, ticket, rt.reviewer.pending(ticket.id))
    // Restricted follow-up tasks only expose the summary to task-read-only devices; the worker transcript and reports
    // (which carry the original mail link/subject) need the original conversation (`chat`) permission.
    const hideFollowupDetail = ticket.mandate.purpose === 'followup' && !canChat
    const reports = hideFollowupDetail ? [] : reportsOf(rt.store, ticket.id)
    const items = hideFollowupDetail ? [] : transcript(rt.agents, ticket.sessionId, { lookupSurface: id => rt.engine.surfaceForRead(id) })
    const running = rt.agents.isRunning(ticket.sessionId)
    const timeline = hideFollowupDetail ? {} : buildTicketTimeline(items, { ticket: view, reports, running })
    return c.json({
      ticket: view,
      reports,
      transcript: items,
      running,
      jobs: rt.agents.jobs.running(ticket.sessionId),
      approvals: rt.reviewer.pending(ticket.id),
      browser: rt.browser.hasPage(ticket.id),
      project: rt.engine.projectOf(ticket) ?? null,
      usage: rt.engine.usageOf(ticket.id),
      files: rt.engine.artifacts({ ticketId: ticket.id }).map(a => ({ id: a.id, name: a.name, size: a.size })),
      ...timeline,
    })
  })
  api.post('/tickets/:id/stop', c => {
    const id = c.req.param('id')
    if (!id.startsWith('act_')) rt.engine.stopTask(id, 'person', '主人在界面上停止')
    return c.json({ ok: true })
  })
  api.post('/tickets/:id/retry', c => {
    const id = c.req.param('id')
    if (!id.startsWith('act_')) rt.engine.retry(id)
    return c.json({ ok: true })
  })
  // AC-11a: answer one question without swallowing other tickets' questions, handoffs or approvals.
  api.post('/tickets/:id/answer', async c => {
    const id = c.req.param('id')
    if (id.startsWith('act_')) throw new HttpError(404, 'missing', `没有任务 ${id}`)
    const input = await body(c, z.object({ text: z.string().trim().max(10_000).optional(), option: z.string().trim().max(200).optional() }).strict())
    const res = guard(() => rt.engine.answerAttention(id, input))
    rt.bus.emit({ type: 'ticket.updated', ticketId: id })
    return c.json({ ok: true, ...res })
  })
  // AC-11a 稍后处理: hides the chat interruption while keeping the ticket, its version and state in the activity list.
  api.post('/tickets/:id/attention/defer', c => {
    const id = c.req.param('id')
    if (id.startsWith('act_')) throw new HttpError(404, 'missing', `没有任务 ${id}`)
    guard(() => rt.engine.deferAttention(id))
    rt.bus.emit({ type: 'ticket.updated', ticketId: id })
    return c.json({ ok: true, ticket: ticketViewFor(c, rt.engine.ticket(id), rt.reviewer.pending(id)) })
  })
  // Gmail follow-ups (P1-S3): version-fenced owner actions. All require tasks:write (v1-rbac); redraft also needs chat.
  api.post('/tickets/:id/followup/reschedule', async c => {
    const f = requireFollowup(c.req.param('id'))
    const input = await body(c, FollowupDueBody)
    const due = resolveFollowupDue(input, f.timezone)
    const updated = rt.followups.reschedule(f.id, { expectedVersion: input.version, dueAt: due.dueAt, timezone: due.timezone })
    rt.bus.emit({ type: 'ticket.updated', ticketId: updated.ticketId })
    return c.json(followupResponse(c, updated))
  })
  api.post('/tickets/:id/followup/cancel', async c => {
    const f = requireFollowup(c.req.param('id'))
    const { version } = await body(c, FollowupVersionBody)
    const updated = rt.followups.cancel(f.id, version)
    rt.bus.emit({ type: 'ticket.updated', ticketId: updated.ticketId })
    return c.json(followupResponse(c, updated))
  })
  api.post('/tickets/:id/followup/handled', async c => {
    const f = requireFollowup(c.req.param('id'))
    const { version } = await body(c, FollowupVersionBody)
    const updated = rt.followups.markHandled(f.id, version)
    rt.bus.emit({ type: 'ticket.updated', ticketId: updated.ticketId })
    return c.json(followupResponse(c, updated))
  })
  api.post('/tickets/:id/followup/redraft', async c => {
    if (!hasScope(c.get('principal').scopes, 'chat')) throw new HttpError(403, 'forbidden', '当前设备没有「chat」权限')
    const f = requireFollowup(c.req.param('id'))
    const { version } = await body(c, FollowupVersionBody)
    const updated = rt.followups.redraft(f.id, version)
    rt.bus.emit({ type: 'ticket.updated', ticketId: updated.ticketId })
    return c.json(followupResponse(c, updated))
  })
  api.post('/tickets/:id/followup/restart', async c => {
    const f = requireFollowup(c.req.param('id'))
    const input = await body(c, FollowupDueBody)
    const resultMessage = f.resultMessageId ? conversations.message(f.resultMessageId) : undefined
    const meta = ((resultMessage?.meta ?? {}) as { followup?: { resentAnchorMessageId?: string; resentAnchorSentAt?: number } }).followup
    // The follow-up row stores the resent anchor even for quiet anomalies (no result card); fall back to card meta.
    const anchorMessageId = f.resentAnchorMessageId ?? meta?.resentAnchorMessageId
    const anchorSentAt = f.resentAnchorSentAt ?? meta?.resentAnchorSentAt
    if (!anchorMessageId || !Number.isFinite(anchorSentAt)) {
      throw new HttpError(409, 'conflict', '没有可用的补发原信，请先重新核实')
    }
    const due = resolveFollowupDue(input, f.timezone)
    const updated = rt.followups.restartFromAnchor(f.id, {
      expectedVersion: input.version, anchorMessageId, anchorSentAt: anchorSentAt!, dueAt: due.dueAt, timezone: due.timezone,
    })
    rt.bus.emit({ type: 'ticket.updated', ticketId: updated.ticketId })
    return c.json(followupResponse(c, updated))
  })
  // Trial switch / kill switch (admin only via default-deny RBAC); metrics are category counts, never mail or draft text.
  api.get('/followups/settings', c => c.json({ settings: rt.followups.settings(), stats: followupStats(rt.store) }))
  api.put('/followups/settings', async c => {
    const input = await body(c, z.object({ enabled: z.boolean().optional(), halted: z.boolean().optional() }).strict())
    const settings = rt.followups.setSettings(input)
    rt.bus.emit({ type: 'settings.updated', keys: ['followups', 'tickets'] })
    return c.json({ settings, stats: followupStats(rt.store) })
  })
  api.get('/inbox', c => {
    const items = rt.engine.tickets({ open: true })
      .filter(t => rt.engine.stage(t).startsWith('person/'))
      .map(t => ticketViewFor(c, t))
    return c.json({ items })
  })
  api.get('/router', c => c.json({ state: rt.agents.session(ROUTER_SESSION)?.state ?? 'idle', transcript: transcript(rt.agents, ROUTER_SESSION, { lookupSurface: id => rt.engine.surfaceForRead(id) }).slice(-200) }))

  // Deliverables: files tasks produced, shown in the task details and in the library.
  const MIME: Record<string, string> = { '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8', '.html': 'text/plain; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.svg': 'image/svg+xml; charset=utf-8', '.pdf': 'application/pdf' }
  const textual = (ext: string) => /^\.(md|txt|json|csv|log|ya?ml|toml|ini|py|js|ts|tsx|jsx|sh|go|rs|java|c|cpp|h|rb|php|sql|html|css|xml|svg)$/.test(ext)
  // ⌘K: conversations, what was made and what it remembers.
  api.get('/search', c => c.json(search(rt.store, c.req.query('q') ?? '', { includeWatchdog: isAdminOf(c), includeMessages: canReadConversation(c) })))
  api.get('/artifacts', c => {
    const titles = new Map<string, { title: string; conversationId: string | null }>()
    const items = rt.engine.artifacts({ limit: 300 }).map(a => {
      if (!titles.has(a.ticketId)) { try { const t = rt.engine.ticket(a.ticketId); titles.set(a.ticketId, { title: t.title, conversationId: rt.engine.conversationOfThread(t.threadId) ?? null }) } catch { titles.set(a.ticketId, { title: '', conversationId: null }) } }
      return { ...a, ...titles.get(a.ticketId)!, text: textual(extname(a.name).toLowerCase()) }
    })
    return c.json({ artifacts: items })
  })
  api.get('/artifacts/:id', c => {
    const a = rt.engine.artifact(c.req.param('id'))
    // Engine.artifact checks file type. Recheck containment just before streaming.
    let realFile: string
    let realRoot: string
    try {
      const ticket = rt.engine.ticket(a.ticketId)
      realFile = realpathSync(a.absolute)
      realRoot = realpathSync(ticket.directory)
    } catch {
      throw new HttpError(404, 'missing', '文件已不存在')
    }
    if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${sep}`)) {
      throw new HttpError(403, 'forbidden', '产物路径超出任务工作目录')
    }
    const ext = extname(a.name).toLowerCase()
    const isSvg = ext === '.svg'
    const type = MIME[ext] ?? (textual(ext) ? 'text/plain; charset=utf-8' : 'application/octet-stream')
    const disposition = c.req.query('download') || isSvg ? 'attachment' : 'inline'
    const csp = isSvg
      ? "default-src 'none'; sandbox"
      : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'"
    return new Response(Readable.toWeb(createReadStream(realFile)) as ReadableStream, { headers: { 'content-type': type,
      'content-disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(a.name)}`, 'x-content-type-options': 'nosniff', 'content-security-policy': csp, 'cache-control': 'no-store' } })
  })

  // Activity: what happened to every event, and what the proactive strategy decided.
  api.get('/activity', c => {
    const triggers = rt.engine.triggerLog(Math.min(Number(c.req.query('limit')) || 100, 500)).filter(t => t.source !== 'webchat' || t.actor !== 'owner')
    return c.json({ proactive: proactiveSettings(rt.store).mode, stats: rt.engine.attentionStats(), events: triggers.map(t => ({ id: t.id, source: t.source, actor: t.actor, human: t.human, at: t.at,
      text: sanitizeSurfaceActionText(t.text, id => rt.engine.surfaceForRead(id)).slice(0, 400), url: (t.meta as { url?: string }).url ?? null, conversationId: rt.engine.conversationOfThread(t.threadId) ?? null,
      thread: t.threadId, proactive: (t.disposition as any).proactive ?? null, feedback: (t.disposition as any).feedback ?? null, ticketId: (t.disposition as any).startedTicket ?? null, outcome: dispositionText(t.disposition as Record<string, any>) })) })
  })
  /** The owner promotes an observed event to silent work. */
  api.post('/triggers/:id/act', c => {
    const trigger = rt.engine.triggerLog(1000).find(t => t.id === c.req.param('id'))
    if (!trigger) throw new HttpError(404, 'missing', 'no such event')
    const p = (trigger.disposition as any).proactive ?? {}
    const ticket = rt.engine.startProactive(trigger.id, { title: p.title || '主动处理', reason: p.reason || '主人要求处理', ...(p.goal ? { goal: p.goal } : {}), byOwner: true })
    rt.bus.emit({ type: 'activity.updated' })
    return c.json({ ticketId: ticket.id })
  })
  api.post('/triggers/:id/feedback', async c => {
    const { useful } = await body(c, z.object({ useful: z.boolean() }))
    rt.engine.proactiveFeedback(c.req.param('id'), useful)
    return c.json({ ok: true })
  })
  const ProactiveBody = z.object({ mode: z.enum(['off', 'observe', 'auto']), strategy: z.string().max(8_000), sources: z.array(z.string().max(40)).max(30),
    ignoreActors: z.array(z.string().trim().min(1).max(100)).max(100),
    budget: z.object({ concurrent: z.number().int().min(1).max(10), daily: z.number().int().min(1).max(200) }) }).passthrough()
  api.get('/settings/proactive', c => c.json({ settings: proactiveSettings(rt.store), defaults: DEFAULT_PROACTIVE, history: proactiveHistory(rt.store).slice(0, 10) }))
  api.put('/settings/proactive', async c => {
    const { mode, strategy, sources, ignoreActors, budget } = await body(c, ProactiveBody)
    const before = proactiveSettings(rt.store).mode
    const settings = saveProactiveSettings(rt.store, { mode, strategy, sources, ignoreActors, budget }, 'owner')
    if (before !== 'off' && settings.mode === 'off') rt.engine.revokeProactive('主人关闭了主动处理')
    rt.bus.emit({ type: 'settings.updated', keys: ['proactive'] })
    return c.json({ settings })
  })

  // Standing instructions (versioned)
  api.get('/instructions', c => c.json({ current: rt.instructions.current(), history: rt.instructions.history() }))
  api.put('/instructions', async c => {
    const { body: text } = await body(c, z.object({ body: z.string().max(INSTRUCTIONS_MAX) }))
    const current = rt.instructions.update(text, 'owner')
    rt.bus.emit({ type: 'settings.updated', keys: ['instructions'] })
    return c.json({ current })
  })
  api.post('/instructions/restore', async c => {
    const { version } = await body(c, z.object({ version: z.number().int().min(1) }))
    const current = guard(() => rt.instructions.restore(version, 'owner'))
    rt.bus.emit({ type: 'settings.updated', keys: ['instructions'] })
    return c.json({ current })
  })

  // Sources
  api.get('/sources', c => c.json({ sources: rt.sources.list() }))
  api.put('/sources/:id', async c => {
    const input = await body(c, z.object({ enabled: z.boolean(), config: z.record(z.string(), z.unknown()) }))
    try { await rt.sources.save(c.req.param('id'), input) } catch (error) { throw new HttpError(400, 'invalid', (error as Error).message) }
    await new Promise(r => setTimeout(r, 300))
    rt.bus.emit({ type: 'settings.updated', keys: ['sources'] })
    return c.json({ sources: rt.sources.list() })
  })
  api.post('/sources/:id/poll', async c => {
    try { await rt.sources.pollNow(c.req.param('id')) } catch (error) { throw new HttpError(400, 'invalid', (error as Error).message) }
    rt.bus.emit({ type: 'settings.updated', keys: ['sources'] })
    return c.json({ sources: rt.sources.list() })
  })

  // Routines
  const RoutineBody = z.object({ name: z.string().trim().min(1).max(60), schedule: z.string().trim().min(9).max(100), prompt: z.string().trim().min(1).max(4000), enabled: z.boolean().optional() })
  api.get('/routines', c => c.json({ routines: rt.routines.list() }))
  api.post('/routines', async c => {
    const input = await body(c, RoutineBody)
    const routine = guard(() => rt.routines.create(input))
    rt.bus.emit({ type: 'settings.updated', keys: ['routines'] })
    return c.json({ routine }, 201)
  })
  api.patch('/routines/:id', async c => {
    const input = await body(c, RoutineBody.partial())
    const routine = guard(() => rt.routines.update(c.req.param('id'), input))
    rt.bus.emit({ type: 'settings.updated', keys: ['routines'] })
    return c.json({ routine })
  })
  api.delete('/routines/:id', c => {
    rt.routines.delete(c.req.param('id'))
    rt.bus.emit({ type: 'settings.updated', keys: ['routines'] })
    return c.body(null, 204)
  })
  /** 运行记录: each time a routine fired, what came of it (the reply, or the work it started and how that ended). */
  api.get('/routines/:id/runs', c => {
    const id = c.req.param('id')
    const rows = rt.store.sqlite.prepare("SELECT id, at, disposition FROM triggers WHERE source = 'cron' AND json_extract(meta, '$.routineId') = ? ORDER BY at DESC LIMIT 50").all(id) as { id: string; at: number; disposition: string }[]
    const runs = rows.map(r => {
      const d = JSON.parse(r.disposition || '{}') as Record<string, any>
      let ticket: { id: string; title: string; stage: string } | null = null
      const ticketId = d.startedTicket ?? d.attachedTo ?? d.deliveredTo?.[0]
      if (ticketId) { try { const t = rt.engine.ticket(ticketId); ticket = { id: t.id, title: t.title, stage: rt.engine.stage(t) } } catch { /* deleted */ } }
      const reply = d.answered ? conversations.message(d.answered) : undefined
      const failed = ticket?.stage === 'person/failed'
      return { id: r.id, at: r.at, outcome: dispositionText(d), ok: !failed, reply: reply ? { id: reply.id, text: reply.content.slice(0, 300), conversationId: reply.conversationId } : null, ticket }
    })
    return c.json({ runs })
  })
  api.post('/routines/:id/run', c => {
    guard(() => rt.routines.runNow(c.req.param('id'), (r, at) => fireRoutine({ engine: rt.engine, store: rt.store }, r, at)))
    return c.json({ ok: true, routine: rt.routines.get(c.req.param('id')) })
  })

  // Review: rules, approvals, audit
  const ReviewBody = z.object({
    external: z.enum(['allow', 'review', 'ask', 'deny']), mode: z.enum(['model', 'ask']), destructive: z.enum(['review', 'ask', 'deny']),
    rules: z.array(z.string().trim().min(1).max(500)).max(50),
    allow: z.array(z.string().trim().min(1).max(300)).max(100), deny: z.array(z.string().trim().min(1).max(300)).max(100),
  }).strict()
  // 权限 → 文件夹 and 本机应用: one home for what the assistant may touch on this computer.
  const LocalAccessBody = z.object({
    folders: z.array(z.object({ path: z.string().trim().min(1).max(1_000), write: z.boolean() })).max(100),
    never: z.array(z.string().trim().min(1).max(1_000)).max(100),
    apps: z.partialRecord(z.enum(LOCAL_APPS), z.enum(['auto', 'ask', 'read', 'off'])),
    sources: z.record(z.string().max(80), z.enum(['read', 'act'])),
  }).partial().strict()
  api.get('/settings/access', c => c.json({ settings: rt.access.settings(), defaults: DEFAULT_ACCESS, platform: process.platform }))
  api.put('/settings/access', async c => {
    const settings = rt.access.save(await body(c, LocalAccessBody) as Partial<AccessSettings>)
    rt.bus.emit({ type: 'settings.updated', keys: ['access'] })
    return c.json({ settings })
  })
  api.get('/settings/review', c => c.json({ settings: rt.reviewer.settings(), defaults: DEFAULT_REVIEW }))
  api.put('/settings/review', async c => {
    const settings = await body(c, ReviewBody)
    for (const p of [...settings.allow, ...settings.deny]) { try { new RegExp(p) } catch { throw new HttpError(400, 'invalid', `不是合法的正则表达式：${p}`) } }
    kvSet(rt.store, 'settings:review', settings)
    rt.bus.emit({ type: 'settings.updated', keys: ['review'] })
    return c.json({ settings: rt.reviewer.settings() })
  })
  api.get('/approvals', c => {
    const isAdmin = hasScope(c.get('principal').scopes, 'admin')
    return c.json({ approvals: rt.reviewer.pending().map(a => approvalView(a, isAdmin)) })
  })
  api.post('/approvals/:id', async c => {
    const principal = c.get('principal')
    const { approve, note, scope } = await body(c, z.object({ approve: z.boolean(), note: z.string().max(500).optional(), scope: z.enum(['once', 'task', 'always']).optional() }))
    const existing = rt.reviewer.get(c.req.param('id'))
    if (existing && isCredentialApproval(existing) && !hasScope(principal.scopes, 'admin')) {
      throw new HttpError(403, 'forbidden', '凭据使用与例外代用审批仅限管理员设备操作')
    }
    const effectiveScope = scope === 'always' && !hasScope(principal.scopes, 'admin') ? 'once' : scope
    const byNote = !principal.isLocalAdmin && !hasScope(principal.scopes, 'admin')
      ? (note ? `${note}（来自 ${principal.device.name}）` : `来自 ${principal.device.name}`)
      : note
    return c.json({ approval: guard(() => rt.reviewer.decide(c.req.param('id'), approve, byNote, effectiveScope)) })
  })
  api.get('/grants', c => c.json({ grants: rt.reviewer.grants() }))
  api.delete('/grants/:id', c => { rt.reviewer.revokeGrant(c.req.param('id')); rt.bus.emit({ type: 'activity.updated' }); return c.body(null, 204) })
  api.get('/audit', c => c.json({ entries: rt.reviewer.auditLog(Math.min(Number(c.req.query('limit')) || 200, 1000)) }))

  // Credential vault (设置 → 连接 → 凭据) and secure credential input cards. Every route here is admin-only (v1-rbac).
  const CredentialAuthConfigBody = z.object({ scheme: z.enum(['bearer', 'header', 'basic']), headerName: z.string().max(64).optional() })
  const CredentialCreateBody = z.object({
    name: z.string(), service: z.string(), kind: z.enum(['api_key', 'login']),
    account: z.string().nullish(), hosts: z.array(z.string()),
    authConfig: CredentialAuthConfigBody.optional(), policy: z.enum(['ask', 'always']).optional(),
    secret: z.string(),
  })
  const CredentialUpdateBody = z.object({
    name: z.string().optional(), service: z.string().optional(), account: z.string().nullish(),
    hosts: z.array(z.string()).optional(), authConfig: CredentialAuthConfigBody.optional(),
    policy: z.enum(['ask', 'always']).optional(), secret: z.string().optional(),
  })
  api.get('/credentials', c => {
    const servers = kvGet<McpServerConfig[]>(rt.store, 'settings:mcp') ?? []
    return c.json({
      credentials: rt.vault.views(),
      connections: {
        providersCount: rt.hub.listProviders().length,
        authorizedSources: rt.sources.list().filter(s => s.authorized).map(s => {
          const account = (s.facts as Record<string, unknown> | undefined)?.account
          return { id: s.id, title: s.title, ...(typeof account === 'string' && account ? { account } : {}) }
        }),
        mcpCount: servers.length,
      },
    })
  })
  api.post('/credentials', async c => {
    const input = await body(c, CredentialCreateBody)
    const credential = guard(() => rt.vault.create({
      name: input.name, service: input.service, kind: input.kind, account: input.account ?? null, hosts: input.hosts,
      ...(input.authConfig ? { authConfig: input.authConfig } : {}),
      ...(input.policy ? { policy: input.policy } : {}),
      secret: input.secret,
    }))
    rt.reviewer.audit({
      actor: 'owner', action: 'credential', tool: 'credentials', input: `新增凭据「${credential.name}」`,
      risk: 'external', decision: 'allow', reason: `类型 ${credential.kind}，绑定域名 ${credential.hosts.join('、')}`,
    })
    rt.bus.emit({ type: 'activity.updated' })
    if (credential.policy === 'always') rt.bus.emit({ type: 'settings.updated', keys: ['grants'] })
    return c.json({ credential }, 201)
  })
  api.patch('/credentials/:id', async c => {
    const id = c.req.param('id')
    const input = await body(c, CredentialUpdateBody)
    const credential = guard(() => rt.vault.update(id, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.service !== undefined ? { service: input.service } : {}),
      ...(input.account !== undefined ? { account: input.account } : {}),
      ...(input.hosts !== undefined ? { hosts: input.hosts } : {}),
      ...(input.authConfig !== undefined ? { authConfig: input.authConfig } : {}),
      ...(input.policy !== undefined ? { policy: input.policy } : {}),
      ...(input.secret !== undefined ? { secret: input.secret } : {}),
    }))
    rt.reviewer.audit({
      actor: 'owner', action: 'credential', tool: 'credentials', input: `更新凭据「${credential.name}」`,
      risk: 'external', decision: 'allow', reason: `策略 ${credential.policy === 'always' ? '永久允许' : '每次询问'}，绑定域名 ${credential.hosts.join('、')}`,
    })
    rt.bus.emit({ type: 'activity.updated' })
    rt.bus.emit({ type: 'settings.updated', keys: ['grants'] })
    return c.json({ credential })
  })
  api.delete('/credentials/:id', c => {
    const id = c.req.param('id')
    const affectedTickets = new Set<string>()
    for (const row of rt.store.db.select().from(schema.credentialRequests).where(eq(schema.credentialRequests.status, 'pending')).all()) {
      const target = row.target as Record<string, unknown>
      if ((row.credentialId === id || (target.type === 'vault' && target.credentialId === id)) && row.ticketId) affectedTickets.add(row.ticketId)
    }
    guard(() => rt.vault.delete(id))
    for (const ticketId of affectedTickets) rt.bus.emit({ type: 'ticket.updated', ticketId })
    // Pending credential-use approvals for a deleted credential can never run; expire them now.
    const at = Date.now()
    for (const approval of rt.store.db.select().from(schema.approvals).where(eq(schema.approvals.status, 'pending')).all()) {
      const input = approval.input as { credentialId?: unknown; credential_id?: unknown }
      if (input.credentialId !== id && input.credential_id !== id) continue
      const updated = rt.store.db.update(schema.approvals)
        .set({ status: 'expired', decidedBy: 'system', decidedAt: at, note: '凭据已删除' })
        .where(and(eq(schema.approvals.id, approval.id), eq(schema.approvals.status, 'pending'))).run()
      if (updated.changes > 0) rt.bus.emit({ type: 'approval.updated', approvalId: approval.id, ticketId: approval.ticketId })
    }
    rt.reviewer.audit({ actor: 'owner', action: 'credential', tool: 'credentials', input: `删除凭据 ${id}`, risk: 'external', decision: 'allow', reason: '主人删除了已保存的凭据' })
    rt.bus.emit({ type: 'activity.updated' })
    rt.bus.emit({ type: 'settings.updated', keys: ['grants'] })
    return c.body(null, 204)
  })
  api.post('/credential-requests/:id/submit', async c => {
    const id = c.req.param('id')
    const input = await body(c, z.object({
      account: z.string().nullish(), secret: z.string(), grant: z.enum(['once', 'always']).optional(),
    }))
    const principal = c.get('principal')
    const result = guard(() => rt.vault.submitRequest(id, {
      ...(typeof input.account === 'string' ? { account: input.account } : {}),
      secret: input.secret,
      ...(input.grant ? { grant: input.grant } : {}),
      decidedBy: principal.device?.name || 'owner',
    }))
    const target = result.request.target
    rt.reviewer.audit({
      ticketId: result.request.ticketId ?? null, actor: 'owner', action: 'credential', tool: 'credential-requests',
      input: `提交凭据请求 ${id}`, risk: 'external', decision: 'allow',
      reason: `目标 ${target.type}${target.type === 'vault' ? `「${target.name}」` : ''}，授权 ${result.request.grantScope === 'always' ? '永久允许' : '仅本次'}`,
    })
    if (target.type === 'mcp') {
      activateMcpSecret(rt.store, target.serverName, target.slot, target.key)
      try { await rt.mcp.sync() } catch { /* connection status is reported in settings */ }
    }
    if (target.type === 'source' && rt.sources.has(target.sourceId)) {
      // Re-save with the masked placeholder so the running source restarts and reads the new SecretStore value.
      try {
        const current = rt.sources.settings(target.sourceId)
        if (current.enabled) {
          await rt.sources.save(target.sourceId, {
            enabled: true,
            config: { ...(current.config as Record<string, unknown>), [target.fieldKey]: '••••••' },
          })
          rt.bus.emit({ type: 'settings.updated', keys: ['sources'] })
        }
      } catch (error) {
        const message = scrubSecrets(error instanceof Error ? error.message : String(error), [input.secret])
        console.error(`[credential] source hot-reload failed for ${target.sourceId}: ${message}`)
      }
    }
    if (target.type === 'plugin') {
      // Re-save the plugin's settings with the masked placeholder: sandbox updateSettings + onChange pick up the secret.
      try {
        const current = rt.plugins.settingsOf(target.pluginId)
        await rt.plugins.saveSettings(target.pluginId, { ...current.values, [target.fieldKey]: '••••••' })
        rt.bus.emit({ type: 'settings.updated', keys: ['plugins'] })
      } catch (error) {
        const message = scrubSecrets(error instanceof Error ? error.message : String(error), [input.secret])
        console.error(`[credential] plugin hot-reload failed for ${target.pluginId}: ${message}`)
      }
    }
    if (target.type === 'vault') rt.bus.emit({ type: 'settings.updated', keys: ['grants'] })
    return c.json({
      request: credentialRequestViewFor(result.request, true),
      ...(result.credential ? { credential: result.credential } : {}),
    })
  })
  api.post('/credential-requests/:id/cancel', async c => {
    const id = c.req.param('id')
    const input = await body(c, z.object({ reason: z.string().max(500).optional() }).optional().default({}))
    const principal = c.get('principal')
    const request = guard(() => rt.vault.cancelRequest(id, {
      ...(input.reason ? { reason: input.reason } : {}),
      decidedBy: principal.device?.name || 'owner',
    }))
    rt.reviewer.audit({
      ticketId: request.ticketId ?? null, actor: 'owner', action: 'credential', tool: 'credential-requests',
      input: `取消凭据请求 ${id}`, risk: 'external', decision: 'block',
      reason: input.reason ? `主人取消：${input.reason.slice(0, 120)}` : '主人取消了凭据请求',
    })
    return c.json({ request: credentialRequestViewFor(request, true) })
  })

  // Goals (目标): set in conversation; the owner pins, finishes, drops or deletes them here.
  api.get('/goals', c => c.json({ goals: rt.goals.list(['active', 'done']), week: rt.goals.week() }))
  api.patch('/goals/:id', async c => {
    const patch = await body(c, z.object({ pinned: z.boolean().optional(), status: z.enum(['active', 'done', 'dropped']).optional(), title: z.string().trim().min(1).max(40).optional() }).strict())
    return c.json({ goal: guard(() => rt.goals.update(c.req.param('id'), patch)) })
  })
  api.delete('/goals/:id', c => { rt.goals.remove(c.req.param('id')); return c.body(null, 204) })
  /** Creates a top-level goal or a sub-step under `parentId` (from 拆成几步 or mobile/client forms). */
  api.post('/goals', async c => {
    const input = await body(c, z.object({
      title: z.string().trim().min(1).max(40),
      target: z.number().positive(),
      unit: z.string().max(8).optional(),
      style: z.enum(['amount', 'days']).optional(),
      note: z.string().max(60).optional(),
      parentId: z.string().min(1).max(40).optional(),
    }).strict())
    return c.json({ goal: guard(() => rt.goals.create(input)) }, 201)
  })
  api.put('/goals/order', async c => { const { ids } = await body(c, z.object({ ids: z.array(z.string()).max(200) })); return c.json({ goals: guard(() => rt.goals.reorder(ids)) }) })
  api.post('/goals/:id/suggest', async c => {
    const goal = guard(() => rt.goals.get(c.req.param('id')))
    if (!rt.hub.resolve('router')) throw new ModelError('no_model', '还没有配置模型')
    const children = rt.goals.list(['active', 'done']).filter(g => g.parentId === goal.id)
    try { return c.json({ steps: await suggestSteps(rt.hub, goal, children) }) } catch (error) { throw new HttpError(400, 'model', (error as Error).message) }
  })

  // 会做的事 (它是谁): procedures the owner taught it.
  const SkillBody = z.object({ name: z.string().trim().min(1).max(20), when: z.string().trim().min(1).max(120), steps: z.string().trim().min(1).max(4_000), enabled: z.boolean().optional() }).strict()
  api.get('/skills', c => c.json({ skills: rt.skills.list() }))
  api.post('/skills', async c => { const input = await body(c, SkillBody); return c.json({ skill: guard(() => rt.skills.create(input)) }, 201) })
  api.patch('/skills/:id', async c => { const input = await body(c, SkillBody.partial()); return c.json({ skill: guard(() => rt.skills.update(c.req.param('id'), input)) }) })
  api.delete('/skills/:id', c => { rt.skills.remove(c.req.param('id')); return c.body(null, 204) })

  // 动态: changes in what it watches for the owner.
  api.get('/feed', c => c.json({ items: rt.feed.list(), unseen: rt.feed.unseen() }))
  api.post('/feed/seen', c => { rt.feed.seeAll(); return c.json({ ok: true }) })
  api.post('/feed/:id/react', async c => { const { reaction } = await body(c, z.object({ reaction: z.enum(['up', 'down']).nullable() })); return c.json({ item: guard(() => rt.feed.react(c.req.param('id'), reaction)) }) })
  api.post('/feed/:id/save', async c => { const { saved } = await body(c, z.object({ saved: z.boolean() })); return c.json({ item: guard(() => rt.feed.save(c.req.param('id'), saved)) }) })
  api.post('/feed/:id/dismiss', c => { guard(() => rt.feed.dismiss(c.req.param('id'))); return c.json({ ok: true }) })

  // 点子: a few things it could do, a new batch each morning.
  api.get('/ideas', c => c.json({ batch: rt.ideas.batch(), settings: rt.ideas.settings() }))
  api.put('/settings/ideas', async c => {
    const settings = rt.ideas.saveSettings(await body(c, z.object({ cadence: z.enum(['daily', 'weekly', 'off']).optional(), hour: z.number().int().min(0).max(23).optional() }).strict()))
    rt.bus.emit({ type: 'settings.updated', keys: ['ideas'] })
    return c.json({ settings })
  })
  api.post('/ideas/refresh', async c => {
    if (!rt.hub.resolve('router')) throw new ModelError('no_model', '主 Agent 还没有配置模型：请到 设置 → 分层模型 选择')
    try { return c.json({ batch: await rt.ideas.refresh() }) } catch (error) {
      if (error instanceof StructuredCallError) throw new HttpError(409, 'ideas_failed', `这次没想出来：${error.message}`)
      throw error
    }
  })
  api.post('/ideas/seen', c => { rt.ideas.seen(); return c.json({ ok: true }) })
  api.post('/ideas/:id/dismiss', c => { guard(() => rt.ideas.dismiss(c.req.param('id'))); return c.json({ ok: true }) })
  /** 「去做」: a side chat that starts with what the idea offered. */
  api.post('/ideas/:id/go', c => {
    if (!rt.hub.resolve('router')) throw new ModelError('no_model', '主 Agent 还没有配置模型：请到 设置 → 分层模型 选择')
    const idea = guard(() => rt.ideas.take(c.req.param('id')))
    const title = ('label' in idea && typeof idea.label === 'string' && idea.label ? idea.label.split(' · ')[0]! : idea.text).slice(0, 40)
    const conversation = conversations.create(title)
    rt.engine.receiveMessage(conversation.id, idea.say)
    rt.bus.emit({ type: 'conversation.updated', conversationId: conversation.id })
    return c.json({ conversationId: conversation.id }, 201)
  })

  // Memory
  const VALID_MEMORY_STATUSES = new Set<MemoryStatus>(['active', 'pending', 'superseded', 'expired', 'rejected', 'deleted'])
  api.get('/memories', c => {
    const rawStatus = (c.req.query('status') ?? 'active,pending').split(',').map(s => s.trim()).filter(Boolean)
    const status = rawStatus.filter((s): s is MemoryStatus => VALID_MEMORY_STATUSES.has(s as MemoryStatus))
    if (!status.length) throw new HttpError(400, 'invalid', '无效的记忆状态过滤条件')
    const rows = rt.memory.list({ status })
    const scopes = [...new Set(rows.map(r => r.scope).filter(Boolean))] as string[]
    return c.json({
      memories: rows.map(({ embedding: _e, ...m }) => ({ ...m, pendingGroup: pendingGroupOf(m) })),
      scopes: Object.fromEntries(scopes.map(s => [s, rt.memory.scopeName(s)])),
      kinds: MEMORY_KINDS.map(id => ({ id, label: KIND_LABEL[id] })),
      version: rt.memory.markdownVersion(),
    })
  })
  api.post('/memories', async c => {
    const input = await body(c, z.object({ kind: z.enum(MEMORY_KINDS), text: z.string().trim().min(2).max(500), scope: z.string().trim().max(200).optional(), ttlDays: z.number().int().min(1).max(365).optional() }))
    return c.json(guard(() => rt.memory.add({ ...input, trust: 'user', createdBy: 'owner' })), 201)
  })
  api.patch('/memories/:id', async c => {
    const { action, text, expectedUpdatedAt } = await body(c, z.object({
      action: z.enum(['confirm', 'reject', 'edit']),
      text: z.string().trim().min(2).max(500).optional(),
      expectedUpdatedAt: z.number().int().optional(),
    }))
    const id = c.req.param('id')
    const opts = expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : undefined
    guard(() =>
      action === 'confirm'
        ? rt.memory.confirm(id, text, opts)
        : action === 'reject'
          ? rt.memory.reject(id, opts)
          : rt.memory.edit(id, text ?? '', opts),
    )
    const updated = rt.memory.get(id)
    return c.json({
      memory: updated ? (({ embedding: _e, ...m }) => ({ ...m, pendingGroup: pendingGroupOf(m) }))(updated) : null,
    })
  })
  api.delete('/memories/:id', c => { rt.memory.remove(c.req.param('id')); return c.body(null, 204) })
  // The active entries as one Markdown document (## 关于你 / ## 项目 · 名字 / ## 近期 / ## 经验, one line each); saving it
  // forgets the lines that were removed and remembers the new ones. Optional `version` returns 409 on concurrent drift.
  api.get('/memories/markdown', c => c.json({ markdown: rt.memory.markdown(), version: rt.memory.markdownVersion() }))
  api.put('/memories/markdown', async c => {
    const { markdown, version } = await body(c, z.object({
      markdown: z.string().max(200_000),
      version: z.string().trim().min(1).max(64).optional(),
    }))
    const res = guard(() => rt.memory.applyMarkdown(markdown, 'owner', version !== undefined ? { expectedVersion: version } : undefined))
    return c.json({ ...res, version: rt.memory.markdownVersion() })
  })
  // 从别的 AI 带过来: paste what another assistant remembers, tick the lines to keep, import them as the owner's.
  api.post('/memories/import/preview', async c => {
    const { text } = await body(c, z.object({ text: z.string().min(1).max(200_000) }))
    return c.json({ items: parseMemoryExport(text) })
  })
  api.post('/memories/import', async c => {
    const { items } = await body(c, z.object({ items: z.array(z.object({ kind: z.enum(['profile', 'lesson']), text: z.string().trim().min(2).max(300) })).min(1).max(200) }))
    let added = 0, existing = 0, skipped = 0
    for (const item of items) {
      try {
        const r = rt.memory.add({ kind: item.kind, text: item.text, trust: 'user', createdBy: 'import' })
        if (r.status === 'exists') existing++; else if (r.status === 'active') added++; else skipped++
      } catch { skipped++ }
    }
    return c.json({ added, existing, skipped })
  })
  api.post('/memories/consolidate', c => c.json(rt.memory.consolidate()))

  // 通知: which changes notify, how, and the quiet hours. 试一下 sends a sample whatever the settings.
  api.get('/settings/notifications', c => c.json({ settings: notifySettings(rt.store), defaults: DEFAULT_NOTIFY, impact: rt.pauses.muteImpact({ includeThreadUrl: canReadConversation(c) }) }))
  api.put('/settings/notifications', async c => {
    const patch = await body(c, NotifySettingsSchema.partial())
    const settings = guard(() => saveNotifySettings(rt.store, patch))
    if (patch.muted === true) rt.notices.suppressPending('muted')
    rt.bus.emit({ type: 'settings.updated', keys: ['notify', 'attention'] })
    rt.bus.emit({ type: 'pause.updated' })
    return c.json({ settings })
  })
  api.post('/notifications/test', c => c.json({ notice: rt.notices.test() }))

  // P2 attention controls (AC-09/AC-10): mute vs background pause, impact preview, digest summary entry.
  const PauseKindBody = z.enum(['source', 'followup', 'routine', 'proactive', 'task'])
  const PauseScopeBody = z.object({ kind: PauseKindBody, targetId: z.string().max(120).optional(), reason: z.string().max(200).optional() }).strict()
  api.get('/attention', c => c.json(rt.pauses.overview({ includeThreadUrl: canReadConversation(c) })))
  api.post('/attention/preview', async c => {
    const input = await body(c, z.object({ scopes: z.array(PauseScopeBody).max(20).optional(), mute: z.boolean().optional() }).strict())
    const scopes = (input.scopes ?? []).map(sc => ({ kind: sc.kind, targetId: sc.targetId?.trim() || (sc.kind === 'proactive' ? '*' : ''), ...(sc.reason ? { reason: sc.reason } : {}) }))
    return c.json({
      ...(input.mute !== undefined ? { mute: rt.pauses.muteImpact({ includeThreadUrl: canReadConversation(c) }) } : {}),
      pause: rt.pauses.impact(scopes, { includeThreadUrl: canReadConversation(c) }),
    })
  })
  api.post('/pauses', async c => {
    const input = await body(c, z.object({ scopes: z.array(PauseScopeBody).min(1).max(20) }).strict())
    const result = await rt.pauses.pause({ scopes: input.scopes })
    return c.json({ ...result, overview: rt.pauses.overview({ includeThreadUrl: canReadConversation(c) }) })
  })
  api.post('/pauses/resume', async c => {
    const input = await body(c, z.object({ scopes: z.array(PauseScopeBody).min(1).max(20).optional() }).strict())
    const result = await rt.pauses.resume(input.scopes !== undefined ? { scopes: input.scopes } : {})
    return c.json({ ...result, overview: rt.pauses.overview({ includeThreadUrl: canReadConversation(c) }) })
  })
  api.get('/digest', c => {
    const matters = rt.notices.pendingDigest().map(m => ({
      id: m.id, matterKey: m.matterKey, source: m.source, title: m.title, text: m.text, card: m.card, kind: m.kind,
      checkedAt: m.checkedAt, version: m.version, status: m.status,
    }))
    return c.json({ matters, count: matters.length })
  })
  api.post('/digest/consume', c => {
    const result = rt.notices.consumeDigestResult('manual')
    return c.json({
      delivered: result.delivered.map(m => ({ id: m.id, title: m.title, text: m.text, card: m.card, kind: m.kind, checkedAt: m.checkedAt, version: m.version })),
      bannerSuppressed: result.bannerSuppressed,
      ...(result.reason ? { reason: result.reason } : {}),
    })
  })

  // 客户端偏好镜像 (外观、主题色、界面语言、字号、减少动效、语音输入与回复朗读)
  api.get('/settings/client-prefs', c => c.json({ prefs: clientPrefs(rt.store) }))
  api.put('/settings/client-prefs', async c => {
    const raw = await body(c, ClientPrefsBody)
    const broadcast = raw.broadcast !== false
    const { next, patch } = saveClientPrefs(rt.store, raw)
    if (broadcast && Object.keys(patch).length > 0) {
      rt.bus.emit({ type: 'prefs.updated', patch })
    }
    return c.json({ prefs: next })
  })

  // 数据和隐私
  api.get('/settings/privacy', c => c.json({ settings: privacySettings(rt.store) }))
  api.put('/settings/privacy', async c => {
    const settings = savePrivacySettings(rt.store, await body(c, PrivacySchema.partial()))
    rt.bus.emit({ type: 'settings.updated', keys: ['privacy'] })
    return c.json({ settings })
  })
  api.get('/export', c => {
    const data = exportAll(rt.store, { app: 'nuonuo', version: VERSION, persona: persona(rt.store) })
    const day = new Date().toISOString().slice(0, 10)
    c.header('content-disposition', `attachment; filename="nuonuo-${day}.json"`)
    return c.json(data)
  })
  api.delete('/memories', c => c.json({ removed: rt.memory.clear() }))
  api.delete('/conversations', c => {
    const keep = [rt.engine.mainConversation(), rt.watchdog.conversation()]
    for (const id of sideChats(rt.store, keep)) for (const t of rt.engine.tickets({ threadId: rt.engine.threadOf(id), open: true })) rt.engine.stopTask(t.id, 'person', '聊天记录已清除')
    const removed = clearChats(rt.store, keep, rt.uploadsDir)
    rt.bus.emit({ type: 'conversation.updated', conversationId: keep[0]! })
    return c.json({ removed })
  })

  // Watchdog
  api.get('/watchdog', c => c.json({ conversationId: rt.watchdog.conversation(), state: rt.agents.session(WATCHDOG_SESSION)?.state ?? 'idle' }))
  api.post('/watchdog/run', c => c.json({ findings: rt.watchdog.tick() }))

  // Server-side trusted handoff tracking: only trusted owner contexts may drive a handed-off target,
  // and preview reads never grant or release control.
  const handoffKeys = new Set<string>()
  const handoffEpochs = new Map<string, number>()
  const bumpHandoffEpoch = (key: string) => {
    handoffEpochs.set(key, (handoffEpochs.get(key) ?? 0) + 1)
    if (key.startsWith('cloud:')) {
      const id = key.split(':')[1]
      if (id) handoffEpochs.set(`cloud:${id}:desktop`, (handoffEpochs.get(`cloud:${id}:desktop`) ?? 0) + 1)
    }
  }
  const handoffEpochOf = (key: string) => handoffEpochs.get(key) ?? 0
  const addHandoffKey = (key: string) => {
    if (handoffKeys.has(key)) return
    handoffKeys.add(key)
    bumpHandoffEpoch(key)
  }
  const removeHandoffKey = (key: string) => {
    if (!handoffKeys.delete(key)) return
    bumpHandoffEpoch(key)
  }
  const handoffKeysFor = (prefix: string) => [...handoffKeys].filter(k => k.startsWith(prefix))
  const clearHandoffKeys = (prefix: string) => {
    for (const k of [...handoffKeys]) if (k.startsWith(prefix)) removeHandoffKey(k)
  }
  const computerDesktopHandedOff = (comp: { id: string; capabilities: { desktop?: unknown } }) =>
    Boolean(comp.capabilities.desktop) && (
      handoffKeysFor(`cloud:${comp.id}:`).length > 0 ||
      rt.computers.hasDesktopHandoff(comp as unknown as Parameters<typeof rt.computers.hasDesktopHandoff>[0])
    )
  const localHandedOff = (id: string) => rt.browser.handoffs.has(id) || handoffKeys.has(`local:${id}`)
  const desktopEpochKey = (comp: { id: string }) => `cloud:${comp.id}:desktop`
  const observerConflict = () => new HttpError(409, 'conflict', '主人正在接管这个页面，暂时无法查看')
  const requireObserverAllowed = (c: Context<AuthEnv>, handedOff: boolean) => {
    if (handedOff && !isAdminOf(c)) throw observerConflict()
  }
  const assertObserverUnchanged = (c: Context<AuthEnv>, beforeEpoch: number, epochKey: string, handedOff: () => boolean) => {
    if (isAdminOf(c)) return
    if (handedOff() || handoffEpochOf(epochKey) !== beforeEpoch) throw observerConflict()
  }

  // Read-only task browser inspection (used by watch.tsx)
  api.get('/browser/:ticket/screenshot', async c => {
    const ticket = rt.engine.ticket(c.req.param('ticket'))
    if (!rt.browser.hasPage(ticket.id)) throw new HttpError(404, 'missing', '没有打开的页面')
    const epochKey = `local:${ticket.id}`
    const beforeEpoch = handoffEpochOf(epochKey)
    requireObserverAllowed(c, localHandedOff(ticket.id))
    let png: Buffer
    try {
      png = await rt.browser.screenshot(ticket.id)
    } catch (error) {
      assertObserverUnchanged(c, beforeEpoch, epochKey, () => localHandedOff(ticket.id))
      throw error
    }
    assertObserverUnchanged(c, beforeEpoch, epochKey, () => localHandedOff(ticket.id))
    return c.body(new Uint8Array(png), 200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
  })
  // 看它的浏览器 (read-only, from 活动): where its tab is, and each step it took with a picture.
  api.get('/browser/:ticket/state', async c => {
    const ticket = rt.engine.ticket(c.req.param('ticket'))
    const epochKey = `local:${ticket.id}`
    const beforeEpoch = handoffEpochOf(epochKey)
    requireObserverAllowed(c, localHandedOff(ticket.id))
    const state = await rt.browser.state(ticket.id)
    assertObserverUnchanged(c, beforeEpoch, epochKey, () => localHandedOff(ticket.id))
    return c.json({ state, steps: rt.browser.steps(ticket.id) })
  })
  api.get('/browser/:ticket/steps/:n', c => {
    const ticket = rt.engine.ticket(c.req.param('ticket'))
    requireObserverAllowed(c, localHandedOff(ticket.id))
    const shot = rt.browser.stepShot(ticket.id, Number(c.req.param('n')))
    if (!shot) throw new HttpError(404, 'missing', '没有这一步的截图')
    return c.body(new Uint8Array(shot), 200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' })
  })

  // Plugins
  api.get('/plugins', c => c.json({ plugins: rt.plugins.list(), dir: `${rt.config.home}/plugins`, sandbox: rt.plugins.sandboxed }))
  const pluginCall = async <T>(f: () => Promise<T>) => { try { return await f() } catch (error) { throw new HttpError(400, 'invalid', (error as Error).message) } }
  /** Installs from a folder path, GitHub (`owner/repo`, `github:owner/repo#ref`, a github.com URL), an npm name or a .tgz URL; it arrives switched off. */
  api.post('/plugins/install', async c => {
    const { source } = await body(c, z.object({ source: z.string().trim().min(1).max(500) }))
    return c.json({ plugin: await pluginCall(() => rt.plugins.install(source)) })
  })
  api.post('/plugins/:id/update', async c => c.json({ plugin: await pluginCall(() => rt.plugins.update(c.req.param('id'))) }))
  api.post('/plugins/:id/reload', async c => c.json({ plugin: await pluginCall(() => rt.plugins.reload(c.req.param('id'))) }))
  api.delete('/plugins/:id', async c => { await pluginCall(() => rt.plugins.uninstall(c.req.param('id'))); return c.json({ ok: true }) })
  api.post('/plugins/:id', async c => {
    const { enabled } = await body(c, z.object({ enabled: z.boolean() }))
    try { return c.json({ plugin: await rt.plugins.setEnabled(c.req.param('id'), enabled) }) } catch (error) { throw new HttpError(400, 'invalid', (error as Error).message) }
  })
  /** A plugin's settings form (package.json `nuonuo.settings`) and what is set; secrets show only as set. */
  api.get('/plugins/:id/settings', async c => c.json(await pluginCall(async () => rt.plugins.settingsOf(c.req.param('id')))))
  api.put('/plugins/:id/settings', async c => {
    const id = c.req.param('id')
    const { values } = await body(c, z.object({ values: z.record(z.string(), z.unknown()) }))
    const saved = await pluginCall(() => rt.plugins.saveSettings(id, values))
    for (const comp of rt.plugins.computers().filter(x => x.pluginId === id)) rt.computers.stale(comp)
    return c.json(saved)
  })
  /** Where the plugin's window page is served (a sandboxed frame; see plugin-window.ts). */
  api.get('/plugins/:id/window', async c => {
    const win = await pluginCall(async () => rt.plugins.windowOf(c.req.param('id')))
    if (!win) throw new HttpError(404, 'missing', '这个插件没有窗口')
    return c.json({ window: { ...win, url: `/plugin-window/${c.req.param('id')}/${windowNonce}/${win.page.split('/').pop()}` } })
  })
  /** A call from the plugin's window page, relayed by the web UI's bridge. */
  api.post('/plugins/:id/call', async c => {
    const { name, input } = await body(c, z.object({ name: z.string().min(1).max(80), input: z.unknown().optional() }))
    return c.json({ value: await pluginCall(() => rt.plugins.windowCall(c.req.param('id'), name, input ?? null)) })
  })
  /** A source's own endpoints (owner only). */
  api.all('/sources/:id/http/*', async c => {
    const path = c.req.path.split('/http/').slice(1).join('/http/')
    const res = await rt.sources.http(c.req.param('id'), c.req.raw, path, { public: false, origin: new URL(c.req.url).origin })
    if (!res) throw new HttpError(404, 'missing', 'no such endpoint')
    return res
  })

  // MCP servers
  const McpBody = z.array(z.object({
    name: z.string().regex(/^[a-z0-9_-]{1,24}$/, '名称只能用小写字母、数字、- 和 _'), enabled: z.boolean(), transport: z.enum(['stdio', 'http']),
    command: z.string().max(500).optional(), args: z.array(z.string().max(1000)).max(50).optional(), env: z.record(z.string(), z.string().max(2000)).optional(),
    url: z.string().url().optional(), headers: z.record(z.string(), z.string().max(2000)).optional(),
    roles: z.array(z.enum(['worker', 'router'])).min(1), review: z.boolean(),
  }).strict()).max(30)
  api.get('/settings/mcp', c => c.json({ servers: publicMcpServers(kvGet<McpServerConfig[]>(rt.store, 'settings:mcp') ?? []), status: rt.mcp.status() }))
  api.put('/settings/mcp', async c => {
    const servers = await body(c, McpBody)
    if (new Set(servers.map(s => s.name)).size !== servers.length) throw new HttpError(400, 'invalid', '名称不能重复')
    const saved = guard(() => saveMcpServers(rt.store, rt.secrets, servers))
    const status = await rt.mcp.sync()
    rt.bus.emit({ type: 'settings.updated', keys: ['mcp'] })
    rt.reviewer.audit({
      actor: 'owner', action: 'settings', tool: 'mcp', input: `保存 MCP 服务：${saved.map(s => s.name).join('、') || '（无）'}`,
      risk: 'external', decision: 'allow', reason: '敏感环境变量与请求头只存加密存储，设置与响应只返回掩码',
    })
    return c.json({ servers: saved, status })
  })

  // Execution settings
  const ExecutionBody = z.object({
    maxWorkers: z.number().int().min(1).max(16), foregroundSeconds: z.number().min(1).max(600), timeoutMinutes: z.number().int().min(1).max(24 * 60),
    blockedCommands: z.array(z.string().trim().min(1).max(64)).max(100), workspaceRoots: z.array(z.string().trim().min(1).max(500)).max(50),
    sandbox: z.object({ mode: z.enum(['off', 'external', 'all']), image: z.string().trim().min(1).max(200), network: z.enum(['bridge', 'none']) }).strict(),
    environment: z.enum(['auto', 'local']).optional(),
  }).strict()
  api.get('/settings/execution', c => c.json({ settings: rt.engine.execution(), defaults: DEFAULT_EXECUTION }))

  // Cloud computers (云电脑) connected by plugins: their state, waking one, desktop stream, and nuonuo's browsers on it.
  api.get('/computers', async c => c.json({ computers: await rt.computers.views(), environment: rt.engine.execution().environment }))
  api.post('/computers/:id/wake', async c => {
    const computer = rt.computers.get(c.req.param('id'))
    rt.computers.stale(computer)
    await rt.computers.ready(computer)
    return c.json({ computers: await rt.computers.views() })
  })
  api.post('/computers/:id/desktop', async c => {
    const computer = rt.computers.get(c.req.param('id'))
    if (!computer.capabilities.desktop) throw new HttpError(400, 'invalid', `${computer.title} 没有图形桌面`)
    const input = await body(c, z.object({ viewOnly: z.boolean().optional() }).optional().default({}))
    if (!input.viewOnly && !computerDesktopHandedOff(computer)) {
      throw new HttpError(409, 'conflict', '当前桌面未处于接管状态')
    }
    await rt.computers.ready(computer)
    await rt.computers.ensureDesktop(computer)
    if (computer.desktopUrl) {
      const stream = await computer.desktopUrl({ viewOnly: Boolean(input.viewOnly) })
      return c.json({ ok: true, ...stream })
    }
    return c.json({ ok: true, url: null })
  })
  api.get('/computers/:id/desktop/screenshot', async c => {
    const computer = rt.computers.get(c.req.param('id'))
    const admin = isAdminOf(c)
    const epochKey = desktopEpochKey(computer)
    const beforeEpoch = handoffEpochOf(epochKey)
    requireObserverAllowed(c, computerDesktopHandedOff(computer))
    let buf: Buffer
    try {
      buf = await rt.computers.desktopScreenshot(computer, { owner: admin })
    } catch (error) {
      assertObserverUnchanged(c, beforeEpoch, epochKey, () => computerDesktopHandedOff(computer))
      throw error
    }
    assertObserverUnchanged(c, beforeEpoch, epochKey, () => computerDesktopHandedOff(computer))
    return c.body(new Uint8Array(buf), 200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
  })
  api.get('/computers/:id/browsers', async c => {
    const computer = rt.computers.get(c.req.param('id'))
    const st = await computer.status()
    if (st.state !== 'ready') return c.json({ browsers: [], asleep: true })
    if (computer.capabilities.desktop) {
      const ds = await rt.computers.desktopBrowserStatus(computer, { owner: true })
      const browsers: BrowserInfo[] = ds.running
        ? [{ name: 'desktop', idleSeconds: 0, tabs: [{ name: 'browser', title: ds.title || 'Chromium Web Browser', url: ds.url, handoff: ds.handoff }] }]
        : []
      return c.json({ browsers, asleep: false })
    }
    return c.json({ ...(await rt.computers.browser(computer, { op: 'list', owner: true })), asleep: false })
  })
  api.post('/computers/:id/browsers/:name/close', async c => {
    const computer = rt.computers.get(c.req.param('id'))
    if (computer.capabilities.desktop) {
      const closed = await rt.computers.closeDesktopBrowser(computer, { owner: true })
      if (closed) clearHandoffKeys(`cloud:${computer.id}:`)
      return c.json({ closed })
    }
    const name = c.req.param('name')
    const result = await rt.computers.browser<{ closed?: boolean }>(computer, { op: 'close', browser: name, owner: true })
    if (result.closed !== false) clearHandoffKeys(`cloud:${computer.id}:${name}:`)
    return c.json(result)
  })

  // Unified RightPane「浏览器」& cloud desktop takeover surface (Figma Section 34)
  type PageTarget =
    | { kind: 'cloud'; computerId: string; browser: string; tab: string }
    | { kind: 'local'; id: string }

  const parsePageKey = (key: string | undefined): PageTarget => {
    if (!key) throw new HttpError(400, 'invalid', '缺少页面标识 key')
    if (key.startsWith('local:')) {
      const id = key.slice('local:'.length)
      if (!id) throw new HttpError(400, 'invalid', `无效的页面标识：${key}`)
      return { kind: 'local', id }
    }
    if (key.startsWith('cloud:')) {
      const [, computerId, browser, ...rest] = key.split(':')
      const tab = rest.join(':')
      if (!computerId || !browser || !tab) throw new HttpError(400, 'invalid', `无效的云端页面标识：${key}`)
      return { kind: 'cloud', computerId, browser, tab }
    }
    throw new HttpError(400, 'invalid', `不认识的页面标识：${key}`)
  }

  const normalizeHttpUrl = (raw: string): string => {
    const trimmed = raw.trim()
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    let parsed: URL
    try { parsed = new URL(withScheme) } catch { throw new HttpError(400, 'invalid', `无效的网址：${raw}`) }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new HttpError(400, 'invalid', '只支持 http 或 https 网址')
    return parsed.toString()
  }

  const UnifiedBrowserInput = z.discriminatedUnion('type', [
    z.object({
      type: z.literal('click'),
      x: z.number().min(0).max(16384),
      y: z.number().min(0).max(16384),
      button: z.enum(['left', 'right', 'middle']).optional(),
      double: z.boolean().optional(),
    }),
    z.object({
      type: z.literal('drag'),
      fromX: z.number().min(0).max(16384),
      fromY: z.number().min(0).max(16384),
      toX: z.number().min(0).max(16384),
      toY: z.number().min(0).max(16384),
    }),
    z.object({
      type: z.literal('scroll'),
      dy: z.number().min(-10000).max(10000),
      dx: z.number().min(-10000).max(10000).optional(),
    }),
    z.object({ type: z.literal('type'), text: z.string().max(4000) }),
    z.object({ type: z.literal('paste'), text: z.string().max(20_000) }),
    z.object({ type: z.literal('key'), key: z.string().min(1).max(40) }),
    z.object({ type: z.literal('goto'), url: z.string().trim().min(1).max(2000) }),
    z.object({ type: z.literal('reload') }),
  ])

  const resumeTicketAfterHandoff = (tabOrId: string, note?: string, allowWaitingFallback = false) => {
    if (tabOrId.startsWith('tkt_')) {
      try {
        const ticket = rt.engine.ticket(tabOrId)
        if (ticket.ended) return
        const conversationId = rt.engine.conversationOfThread(ticket.threadId)
        if (conversationId) {
          rt.engine.receiveMessage(conversationId, note?.trim() || '我已经在浏览器里操作完了，交还给你，继续吧。', { replyTo: ticket.id })
        }
        return
      } catch { /* not an active ticket */ }
    }
    if (!allowWaitingFallback) return
    const openTickets = rt.engine.tickets({ open: true })
    const targetTicket = openTickets.find(t =>
      t.attention?.kind === 'handoff' || t.latestReport?.status === 'waiting' || rt.engine.stage(t) === 'person/answer',
    ) ?? (note?.trim() ? openTickets[0] : undefined)
    if (!targetTicket) return
    const conversationId = rt.engine.conversationOfThread(targetTicket.threadId)
    if (conversationId) {
      rt.engine.receiveMessage(conversationId, note?.trim() || '我已经在浏览器里操作完了，交还给你，继续吧。', { replyTo: targetTicket.id })
    }
  }

  /** Wakes the waiting task at most once after the server-side handoff transition has been committed. */
  const resumeTicketAfterHandoffOnce = (tabOrId: string, note?: string, allowWaitingFallback = false) => {
    rt.store.atomic(() => {
      rt.store.afterCommit(() => resumeTicketAfterHandoff(tabOrId, note, allowWaitingFallback))
    })
  }

  api.get('/browsers', async c => {
    const allComputers = rt.computers.all()
    const primary = rt.computers.current()
    const localBin = await findBrowser()
    const available = allComputers.length > 0 || Boolean(localBin)
    let computer: { id: string; title: string; state: string; hasDesktop: boolean } | null = null
    const pages: Array<{
      key: string
      kind: 'cloud' | 'local'
      computerId?: string
      browser: string
      tab: string
      title: string
      url: string
      handoff: boolean
      hasDesktop: boolean
    }> = []
    if (primary) {
      const st = await primary.status().catch(error => ({ state: 'error' as const, detail: (error as Error).message }))
      const hasDesktop = Boolean(primary.capabilities.desktop)
      computer = { id: primary.id, title: primary.title, state: st.state, hasDesktop }
      if (st.state === 'ready') {
        if (hasDesktop) {
          const ds = await rt.computers.desktopBrowserStatus(primary, { owner: true }).catch(() => ({ running: false, title: '', url: '', handoff: false }))
          if (ds.running) {
            pages.push({
              key: `cloud:${primary.id}:desktop:browser`,
              kind: 'cloud',
              computerId: primary.id,
              browser: 'desktop',
              tab: 'browser',
              title: ds.title || 'Chromium Web Browser',
              url: ds.url,
              handoff: Boolean(ds.handoff) || computerDesktopHandedOff(primary),
              hasDesktop: true,
            })
          }
        } else {
          const listed = await rt.computers.browser<{ browsers: BrowserInfo[] }>(primary, { op: 'list', owner: true }).catch(() => ({ browsers: [] as BrowserInfo[] }))
          for (const b of listed.browsers ?? []) {
            for (const t of b.tabs ?? []) {
              const key = `cloud:${primary.id}:${b.name}:${t.name}`
              pages.push({
                key,
                kind: 'cloud',
                computerId: primary.id,
                browser: b.name,
                tab: t.name,
                title: t.title || '',
                url: t.url,
                handoff: Boolean(t.handoff) || handoffKeys.has(key),
                hasDesktop,
              })
            }
          }
        }
      }
    }
    for (const p of await rt.browser.listPages()) {
      const key = `local:${p.id}`
      pages.push({
        key,
        kind: 'local',
        browser: 'local',
        tab: p.id,
        title: p.title || '',
        url: p.url,
        handoff: p.handoff || handoffKeys.has(key),
        hasDesktop: false,
      })
    }
    c.header('cache-control', 'no-store')
    return c.json({ available, computer, pages })
  })

  api.post('/browsers/open', async c => {
    const input = await body(c, z.object({ url: z.string().trim().max(2000).optional() }).optional().default({}))
    const isBlank = !input.url || input.url === 'about:blank'
    const targetUrl = isBlank ? 'about:blank' : normalizeHttpUrl(input.url!)
    const primary = rt.computers.current()
    if (rt.engine.execution().environment !== 'local' && primary) {
      if (primary.capabilities.desktop) {
        await rt.computers.openDesktopBrowser(primary, isBlank ? undefined : targetUrl, { owner: true })
        return c.json({
          key: `cloud:${primary.id}:desktop:browser`,
          url: isBlank ? '' : targetUrl,
          hasDesktop: true,
          computerId: primary.id,
        })
      }
      await rt.computers.ready(primary)
      let tab = 'main'
      if (!isBlank) {
        const listed = await rt.computers.browser<{ browsers?: BrowserInfo[] }>(primary, { op: 'list' }).catch(() => ({ browsers: [] as BrowserInfo[] }))
        const allTabs = (listed.browsers ?? []).flatMap(b => b.tabs ?? [])
        const mainTab = (listed.browsers ?? []).find(b => b.name === 'main')?.tabs?.find(t => t.name === 'main')
        if (allTabs.length > 0 && mainTab?.url !== 'about:blank') {
          tab = `web_${Date.now().toString(36)}${randomBytes(2).toString('hex')}`
        }
      }
      await rt.computers.browser(primary, { op: 'open', browser: 'main', tab, url: targetUrl, owner: true })
      return c.json({
        key: `cloud:${primary.id}:main:${tab}`,
        url: targetUrl,
        hasDesktop: Boolean(primary.capabilities.desktop),
        computerId: primary.id,
      })
    }
    let id = 'main'
    if (!isBlank) {
      const localPages = await rt.browser.listPages().catch(() => [])
      const mainPage = localPages.find(p => p.id === 'main')
      if (localPages.length > 0 && mainPage?.url !== 'about:blank') {
        id = `web_${Date.now().toString(36)}${randomBytes(2).toString('hex')}`
      }
    }
    const p = await rt.browser.page(id)
    rt.browser.markOwnerPage(id)
    if (targetUrl !== 'about:blank') {
      await p.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    }
    return c.json({ key: `local:${id}`, url: p.url(), hasDesktop: false })
  })

  api.post('/browsers/close', async c => {
    const input = await body(c, z.object({ key: z.string().min(1) }))
    const target = parsePageKey(input.key)
    if (target.kind === 'cloud') {
      const comp = rt.computers.get(target.computerId)
      if (comp.capabilities.desktop || target.browser === 'desktop') {
        await rt.computers.closeDesktopBrowser(comp, { owner: true })
        clearHandoffKeys(`cloud:${comp.id}:`)
      } else {
        await rt.computers.browser(comp, { op: 'close', browser: target.browser, tab: target.tab, owner: true })
        removeHandoffKey(input.key)
      }
    } else {
      await rt.browser.closePage(target.id)
      removeHandoffKey(input.key)
    }
    return c.json({ ok: true })
  })

  api.get('/browsers/screenshot', async c => {
    const key = c.req.query('key')
    const target = parsePageKey(key)
    const admin = isAdminOf(c)
    if (target.kind === 'cloud') {
      const comp = rt.computers.get(target.computerId)
      if (comp.capabilities.desktop || target.browser === 'desktop') {
        const epochKey = desktopEpochKey(comp)
        const beforeEpoch = handoffEpochOf(epochKey)
        requireObserverAllowed(c, computerDesktopHandedOff(comp))
        let png: Buffer
        try {
          png = await rt.computers.desktopScreenshot(comp, { owner: admin })
        } catch (error) {
          assertObserverUnchanged(c, beforeEpoch, epochKey, () => computerDesktopHandedOff(comp))
          throw error
        }
        assertObserverUnchanged(c, beforeEpoch, epochKey, () => computerDesktopHandedOff(comp))
        return c.body(new Uint8Array(png), 200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
      }
      const epochKey = key!
      const beforeEpoch = handoffEpochOf(epochKey)
      requireObserverAllowed(c, handoffKeys.has(epochKey))
      let r: { image: string; mediaType: string }
      try {
        r = await rt.computers.browser<{ image: string; mediaType: string }>(comp, { op: 'screenshot', browser: target.browser, tab: target.tab, owner: admin })
      } catch (error) {
        assertObserverUnchanged(c, beforeEpoch, epochKey, () => handoffKeys.has(epochKey))
        throw error
      }
      assertObserverUnchanged(c, beforeEpoch, epochKey, () => handoffKeys.has(epochKey))
      return c.body(new Uint8Array(Buffer.from(r.image, 'base64')), 200, { 'content-type': r.mediaType || 'image/jpeg', 'cache-control': 'no-store' })
    }
    if (!rt.browser.hasPage(target.id)) throw new HttpError(404, 'missing', '没有打开的页面')
    const epochKey = `local:${target.id}`
    const beforeEpoch = handoffEpochOf(epochKey)
    requireObserverAllowed(c, localHandedOff(target.id))
    let png: Buffer
    try {
      png = await rt.browser.screenshot(target.id)
    } catch (error) {
      assertObserverUnchanged(c, beforeEpoch, epochKey, () => localHandedOff(target.id))
      throw error
    }
    assertObserverUnchanged(c, beforeEpoch, epochKey, () => localHandedOff(target.id))
    return c.body(new Uint8Array(png), 200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
  })

  api.post('/browsers/handoff', async c => {
    const input = await body(c, z.object({ key: z.string().min(1) }))
    const target = parsePageKey(input.key)
    if (target.kind === 'cloud') {
      const comp = rt.computers.get(target.computerId)
      if (comp.capabilities.desktop) {
        await rt.computers.ready(comp)
        await rt.computers.ensureDesktop(comp)
        const already = handoffKeys.has(input.key)
        rt.computers.setDesktopHandoff(comp, true)
        addHandoffKey(input.key)
        try {
          if (target.browser === 'desktop' && target.tab === 'root') {
            if (!already) await comp.desktopControl?.('takeover')
            return c.json({ ok: true, url: '', title: comp.title, hasDesktop: true, computerId: comp.id })
          }
          const ds = await rt.computers.desktopBrowserStatus(comp, { owner: true }).catch(() => ({ running: false, title: '', url: '', handoff: true }))
          if (ds.running) {
            await rt.computers.focusBrowserWindow(comp)
          }
          if (!already) await comp.desktopControl?.('takeover')
          return c.json({ ok: true, url: ds.url, title: ds.title || 'Chromium Web Browser', hasDesktop: true, computerId: comp.id })
        } catch (error) {
          removeHandoffKey(input.key)
          if (handoffKeysFor(`cloud:${comp.id}:`).length === 0) rt.computers.setDesktopHandoff(comp, false)
          throw error instanceof HttpError ? error : new HttpError(409, 'conflict', (error as Error).message)
        }
      }
      if (target.browser === 'desktop' && target.tab === 'root') {
        await rt.computers.ready(comp)
        await rt.computers.ensureDesktop(comp)
        if (!handoffKeys.has(input.key)) {
          await comp.desktopControl?.('takeover').catch(() => {})
          addHandoffKey(input.key)
        }
        return c.json({ ok: true, url: '', title: comp.title, hasDesktop: Boolean(comp.capabilities.desktop), computerId: comp.id })
      }
      const r = await rt.computers.browser<{ url: string; title: string }>(comp, { op: 'handoff', browser: target.browser, tab: target.tab })
      addHandoffKey(input.key)
      try {
        await comp.desktopControl?.('takeover')
      } catch (error) {
        await rt.computers.browser(comp, { op: 'release', browser: target.browser, tab: target.tab, owner: true }).catch(() => {})
        removeHandoffKey(input.key)
        throw error instanceof HttpError ? error : new HttpError(409, 'conflict', (error as Error).message)
      }
      return c.json({ ok: true, url: r.url, title: r.title, hasDesktop: Boolean(comp.capabilities.desktop), computerId: comp.id })
    }
    if (!rt.browser.hasPage(target.id)) throw new HttpError(409, 'conflict', '页面已关闭')
    rt.browser.handoffs.add(target.id)
    addHandoffKey(input.key)
    const st = await rt.browser.state(target.id)
    return c.json({ ok: true, url: st?.url ?? '', title: st?.title ?? '', hasDesktop: false })
  })

  api.post('/browsers/input', async c => {
    const input = await body(c, z.object({ key: z.string().min(1), mode: z.enum(['page', 'desktop']).optional(), action: UnifiedBrowserInput }))
    const action = input.action.type === 'goto' ? { ...input.action, url: normalizeHttpUrl(input.action.url) } : input.action
    const target = parsePageKey(input.key)
    if (target.kind === 'cloud') {
      const comp = rt.computers.get(target.computerId)
      if (comp.capabilities.desktop) {
        if (!computerDesktopHandedOff(comp)) throw new HttpError(409, 'conflict', '当前页面未处于接管状态')
        if (action.type === 'goto') {
          const r = await rt.computers.openDesktopBrowser(comp, action.url, { owner: true })
          const nextKey = `cloud:${comp.id}:desktop:browser`
          // OBS-2: whole-desktop lock migration — retire every desktop key (root/browser) and keep only the active one.
          if (input.key !== nextKey || handoffKeysFor(`cloud:${comp.id}:`).some(k => k !== nextKey)) {
            clearHandoffKeys(`cloud:${comp.id}:`)
            addHandoffKey(nextKey)
          }
          return c.json({ ok: true, url: action.url, title: r.title, key: nextKey })
        }
        await rt.computers.desktopInput(comp, action, { owner: true })
        return c.json({ ok: true })
      }
      if (target.browser === 'desktop' && target.tab === 'root') {
        if (!handoffKeys.has(input.key)) throw new HttpError(409, 'conflict', '当前页面未处于接管状态')
        if (action.type === 'goto') {
          const r = await rt.computers.browser<{ page: { url: string; title: string } }>(comp, {
            op: 'open', browser: 'main', tab: 'main', url: action.url, owner: true,
          })
          await rt.computers.browser(comp, { op: 'handoff', browser: 'main', tab: 'main' })
          const nextKey = `cloud:${comp.id}:main:main`
          if (input.key !== nextKey) {
            removeHandoffKey(input.key)
            addHandoffKey(nextKey)
          }
          return c.json({ ok: true, url: r.page.url, title: r.page.title, key: nextKey })
        }
        await rt.computers.desktopInput(comp, action, { owner: true })
        return c.json({ ok: true })
      }
      if (!handoffKeys.has(input.key)) throw new HttpError(409, 'conflict', '当前页面未处于接管状态')
      if (input.mode === 'desktop' && action.type !== 'goto' && action.type !== 'reload') {
        await rt.computers.desktopInput(comp, action, { owner: true })
        return c.json({ ok: true })
      }
      const r = await rt.computers.browser<{ url: string; title: string }>(comp, { op: 'input', browser: target.browser, tab: target.tab, action, owner: true })
      return c.json({ ok: true, url: r.url, title: r.title })
    }
    if (!rt.browser.hasPage(target.id)) throw new HttpError(409, 'conflict', '页面已关闭')
    if (!rt.browser.handoffs.has(target.id)) throw new HttpError(409, 'conflict', '当前页面未处于接管状态')
    const r = await rt.browser.input(target.id, action)
    return c.json({ ok: true, url: r.url, title: r.title })
  })

  api.post('/browsers/return', async c => {
    const input = await body(c, z.object({ key: z.string().min(1), note: z.string().max(1000).optional() }))
    const target = parsePageKey(input.key)
    if (target.kind === 'cloud') {
      const comp = rt.computers.get(target.computerId)
      if (comp.capabilities.desktop) {
        // OBS-2: returning any active key on a cloud desktop releases the whole desktop lock (no dual-key residue);
        // a stale retired key is a no-op and never releases a migrated handoff (B1).
        const keys = handoffKeysFor(`cloud:${comp.id}:`)
        if (!keys.includes(input.key)) return c.json({ ok: true })
        try {
          await comp.desktopControl?.('handback')
        } catch (error) {
          throw error instanceof HttpError ? error : new HttpError(409, 'conflict', (error as Error).message)
        }
        clearHandoffKeys(`cloud:${comp.id}:`)
        rt.computers.setDesktopHandoff(comp, false)
        if (target.tab !== 'root') resumeTicketAfterHandoffOnce(target.tab, input.note, true)
        return c.json({ ok: true })
      }
      if (target.browser === 'desktop' && target.tab === 'root') {
        if (!handoffKeys.has(input.key)) return c.json({ ok: true })
        try {
          await comp.desktopControl?.('handback')
        } catch (error) {
          throw error instanceof HttpError ? error : new HttpError(409, 'conflict', (error as Error).message)
        }
        removeHandoffKey(input.key)
        return c.json({ ok: true })
      }
      if (!handoffKeys.has(input.key)) return c.json({ ok: true })
      try {
        await rt.computers.browser(comp, { op: 'release', browser: target.browser, tab: target.tab, owner: true })
      } catch (error) {
        throw error instanceof HttpError ? error : new HttpError(409, 'conflict', (error as Error).message)
      }
      removeHandoffKey(input.key)
      await comp.desktopControl?.('handback').catch(() => {})
      resumeTicketAfterHandoffOnce(target.tab, input.note)
      return c.json({ ok: true })
    }
    const had = rt.browser.handoffs.has(target.id) || handoffKeys.has(input.key)
    if (!had) return c.json({ ok: true })
    rt.browser.handoffs.delete(target.id)
    removeHandoffKey(input.key)
    resumeTicketAfterHandoffOnce(target.id, input.note)
    return c.json({ ok: true })
  })
  api.put('/settings/execution', async c => {
    const settings = await body(c, ExecutionBody)
    kvSet(rt.store, 'settings:execution', settings)
    rt.agents.options.maxWorkers = settings.maxWorkers
    rt.bus.emit({ type: 'settings.updated', keys: ['execution'] })
    return c.json({ settings: rt.engine.execution() })
  })

  /** Unified scope-filtered SSE stream for all clients (`/v1/events`). `?conversation=<id|main>` narrows chat events. */
  api.get('/events', c => {
    const principal = c.get('principal')
    const scopes = principal.scopes
    const isAdmin = hasScope(scopes, 'admin')
    const onlyRaw = c.req.query('conversation')
    const only = onlyRaw ? resolveConversationId(onlyRaw) : undefined
    const rawLastId = c.req.header('last-event-id') || c.req.query('lastEventId')
    c.header('x-accel-buffering', 'no')
    return streamSSE(c, async sse => {
      const queue: SseOutgoingFrame[] = []
      let wake: (() => void) | undefined
      let isClosed = c.req.raw.signal.aborted || Boolean(closing?.aborted)
      const wantConv = (cnv: string) => (!only || cnv === only) && (isAdmin || conversations.get(cnv)?.source !== 'watchdog')
      // Synchronously compute replay/reset/ready frames and attach live listener with zero async gap.
      const { initial, unsubscribe } = eventHub.subscribe({
        rawLastEventId: rawLastId ?? null,
        readyMeta: { protocol: PROTOCOL_VERSION, device: principal.deviceId, sessionId: principal.sessionId },
        allow: frame => {
          if (frame.sseEvent === 'approval') return hasScope(scopes, 'approvals')
          const e = frame.clientEvent
          if (!e || !eventAllowedForScopes(e, scopes)) return false
          if (frame.conversationId !== undefined && !wantConv(frame.conversationId)) return false
          return true
        },
        onFrame: frame => {
          if (isClosed) return
          queue.push(frame)
          wake?.()
        },
      })
      queue.push(...initial)
      let onClose: (() => void) | undefined
      const closed = new Promise<void>(resolve => {
        onClose = () => { isClosed = true; resolve() }
        if (isClosed) { resolve(); return }
        sse.onAbort(onClose)
        c.req.raw.signal.addEventListener('abort', onClose, { once: true })
        closing?.addEventListener('abort', onClose, { once: true })
      })
      try {
        for (;;) {
          while (queue.length) {
            if (isClosed) break
            const next = queue.shift()!
            await sse.writeSSE({ event: next.event, id: next.id, data: JSON.stringify(next.data) })
          }
          if (isClosed) break
          let pingTimer: ReturnType<typeof setTimeout> | undefined
          const ping = new Promise<'ping'>(r => { pingTimer = setTimeout(() => r('ping'), 20_000) })
          const next = await Promise.race([
            new Promise<'event'>(r => { wake = () => r('event') }),
            ping,
            closed.then(() => 'closed' as const),
          ])
          if (pingTimer) clearTimeout(pingTimer)
          wake = undefined
          if (next === 'closed' || isClosed) break
          if (next === 'ping') await sse.writeSSE({ event: 'ping', data: '{}' })
          if (!principal.isLocalAdmin && !rt.auth.isSessionActive(principal.sessionId)) break
        }
      } finally {
        isClosed = true
        unsubscribe()
        if (onClose) {
          c.req.raw.signal.removeEventListener('abort', onClose)
          closing?.removeEventListener('abort', onClose)
        }
      }
    })
  })

  api.all('*', c => c.json({ error: { code: 'not_found', message: `没有这个接口：${c.req.method} ${c.req.path}` } }, 404))
  app.route('/v1', api)

  /**
   * Plugin window files. The page runs in a sandboxed frame with an opaque origin, which carries no login cookie, so these
   * are served without one, under a random part that changes every start; they are the plugin's own static files.
   */
  app.get('/plugin-window/:id/:nonce/*', c => {
    if (!safeEqual(c.req.param('nonce'), windowNonce)) return c.text('not found', 404)
    let path: string
    try {
      path = decodeURIComponent(c.req.path.split('/').slice(4).join('/'))
    } catch {
      return c.text('bad request', 400)
    }
    if (path === '__nuonuo.js') return c.body(BRIDGE_JS, 200, { ...WINDOW_HEADERS, 'content-type': 'text/javascript; charset=utf-8' })
    let file: { body: Buffer; type: string } | undefined
    try { file = rt.plugins.windowFile(c.req.param('id'), path) } catch { file = undefined }
    return file ? c.body(new Uint8Array(file.body), 200, { ...WINDOW_HEADERS, 'content-type': file.type }) : c.text('not found', 404)
  })

  /** Public endpoints of sources (OAuth callbacks): no session token, so each source checks its own state parameter. */
  app.all('/plugin/:id/*', async c => {
    const id = c.req.param('id')
    const prefix = `/plugin/${id}/`
    const path = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : ''
    const res = await rt.sources.http(id, c.req.raw, path, { public: true, origin: new URL(c.req.url).origin })
    return res ?? c.text('not found', 404)
  })

  if (rt.config.web && webRoot && existsSync(webRoot)) {
    const root = relative(process.cwd(), webRoot) || '.'
    // Hashed bundles under /assets/ never change; index.html must revalidate on every load so an app upgrade
    // never stays stuck on the previous version's heuristically cached HTML.
    app.use('/*', async (c, next) => {
      await next()
      if ((c.res.status === 200 || c.res.status === 304) && !c.res.headers.has('cache-control')) {
        if (c.req.path.startsWith('/assets/')) {
          c.res.headers.set('cache-control', 'public, max-age=31536000, immutable')
        } else {
          c.res.headers.set('cache-control', 'no-cache, no-store, must-revalidate')
          c.res.headers.set('pragma', 'no-cache')
        }
      }
    })
    app.use('/*', serveStatic({ root }))
    app.get('*', serveStatic({ root, path: 'index.html' }))
  } else if (rt.config.web) {
    app.get('/', c => c.html('<p>Web UI 未构建：运行 <code>pnpm build</code>，或在开发时使用 <code>pnpm dev</code>（http://localhost:5173）。</p>'))
  }

  // Allow clients on HTTP stacks without native PATCH (e.g. HarmonyOS API < 26) to tunnel PATCH over POST + X-HTTP-Method-Override.
  const baseFetch = app.fetch.bind(app)
  app.fetch = (req, env, executionCtx) => {
    if (req.method === 'POST' && req.headers.get('x-http-method-override')?.toUpperCase() === 'PATCH') {
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname.startsWith('/v1/')) {
        const headers = new Headers(req.headers)
        headers.delete('x-http-method-override')
        const init: RequestInit & { duplex?: 'half' } = {
          method: 'PATCH',
          headers,
          body: req.body,
          ...(req.body ? { duplex: 'half' } : {}),
        }
        return baseFetch(new Request(req.url, init), env, executionCtx)
      }
    }
    return baseFetch(req, env, executionCtx)
  }

  return app
}
