/**
 * @nuonuo/client — zero-dependency SDK for Nuonuo's unified public protocol `/v1/*` (docs/11-client-protocol.md).
 *
 * Works in Node 18+, Deno, Bun, browsers, Electron, React Native, and embedded webviews (needs only `fetch`,
 * `ReadableStream`, and `TextDecoder`).
 *
 *   const auth = await NuonuoClient.pair('https://nuonuo.example.com', 'K7QF-2M9D', { name: 'My App', kind: 'phone' })
 *   const nuonuo = new NuonuoClient({
 *     baseUrl: 'https://nuonuo.example.com',
 *     accessToken: auth.accessToken,
 *     refreshToken: auth.refreshToken,
 *     onTokensUpdated: tokens => saveToKeychain(tokens),
 *   })
 *   const reply = await nuonuo.ask('明天要带伞吗？')
 */

export const PROTOCOL_VERSION = '2.0'
export const API_BASE = '/v1'

export type DeviceKind = 'phone' | 'tablet' | 'watch' | 'speaker' | 'car' | 'tv' | 'glasses' | 'desktop' | 'web' | 'cli' | 'bot' | 'other'
export type Display = 'full' | 'small' | 'none'
export type Scope = 'chat' | 'notices' | 'approvals' | 'tasks:read' | 'tasks:write' | 'admin'

export interface DeviceInfo { name: string; kind?: DeviceKind; platform?: string; display?: Display }

export interface Device {
  id: string
  name: string
  kind: DeviceKind
  platform?: string
  display: Display
  scopes: Scope[]
  createdAt: number
  lastSeenAt: number | null
  revokedAt?: number | null
}

export interface SessionInfo {
  id: string
  familyId: string
  deviceId: string
  createdAt: number
  rotatedAt: number | null
  expiresAt: number
  revokedAt: number | null
  ip: string | null
  userAgent: string | null
}

export interface AuthTokenBundle {
  protocol: string
  accessToken: string
  expiresIn: number
  expiresAt: number
  refreshToken: string
  refreshExpiresAt: number
  device: Device
  session: SessionInfo
}

export interface AuthMethods {
  protocol: string
  server: { name: 'nuonuo'; version: string }
  webUi: boolean
  methods: { pairing: boolean; password: boolean; passkey: boolean; passkeyConfigured?: boolean }
}

export interface Hello {
  protocol: string
  server: { name: 'nuonuo'; version: string; webUi: boolean }
  assistant: { name: string; avatar: string; color: string; language: string }
  device: Device
  sessionId: string
  mainConversationId: string
  features: string[]
  limits: { maxUpload: number; maxText: number }
}

export interface Conversation {
  id: string
  title: string
  main: boolean
  pinned: boolean
  archived?: boolean
  updatedAt: number
  unread?: number
  lastMessage?: string | null
}

export interface StopConversationResult {
  ok: boolean
  stoppedTickets: string[]
  cancelledRouter: boolean
}

export interface Attachment { id: string; name: string; mime: string; size: number }

export type SurfaceTone = 'default' | 'accent' | 'muted' | 'ok' | 'warn'

export type SurfaceComponent =
  | { id: string; component: 'Card'; title: string; subtitle?: string; badge?: string; tone?: SurfaceTone; children: string[] }
  | { id: string; component: 'Column'; gap?: 'sm' | 'md'; children: string[] }
  | { id: string; component: 'Row'; align?: 'start' | 'center' | 'between'; wrap?: boolean; children: string[] }
  | { id: string; component: 'Divider' }
  | { id: string; component: 'Text'; text: string; variant?: 'title' | 'body' | 'caption' | 'mono'; tone?: SurfaceTone }
  | { id: string; component: 'KeyValue'; label: string; value: string; sublabel?: string; tone?: SurfaceTone; mono?: boolean }
  | { id: string; component: 'Timeline'; items: { time: string; end?: string; title: string; subtitle?: string; highlight?: boolean }[]; emptyText?: string }
  | { id: string; component: 'PlaceItem'; name: string; address?: string; note?: string; url?: string }
  | { id: string; component: 'ChoiceGroup'; bind: string; label?: string; multiple?: boolean; variant?: 'chips' | 'list'; options: { value: string; label: string; description?: string; meta?: string; price?: number }[] }
  | { id: string; component: 'ToggleRow'; bind: string; label: string; description?: string }
  | { id: string; component: 'SliderField'; bind: string; label: string; min: number; max: number; step?: number; unit?: string; prefix?: string }
  | { id: string; component: 'DateTimeField'; bind: string; label: string; mode?: 'date' | 'time' | 'datetime' }
  | { id: string; component: 'TextField'; bind: string; label?: string; placeholder?: string; multiline?: boolean }
  | { id: string; component: 'ActionBar'; actions: { id: string; label: string; style?: 'primary' | 'secondary' | 'ghost' }[] }

export interface SurfaceResolution {
  actionId: string
  label: string
  values: Record<string, unknown>
  summary: string
  at: number
}

export interface NuonuoSurface {
  version: '1.0'
  surfaceId: string
  catalogId: string
  root: string
  components: SurfaceComponent[]
  dataModel: Record<string, unknown>
  interactive: boolean
  status?: 'pending' | 'submitted'
  resolution?: SurfaceResolution
  /** AC-11a optional recommendation (must match a real ChoiceGroup option value or ActionBar action id). */
  recommended?: string
  reason?: string
}

export interface SurfaceCatalogInfo {
  protocolVersion: '1.0'
  catalogId: string
  limits: { maxComponents: number; maxDepth: number }
  components: string[]
  functions: string[]
}

export type FollowupStatus = 'waiting' | 'checking' | 'draft_delivered' | 'replied_silent' | 'replied_expired' | 'needs_decision' | 'unverifiable' | 'cancelled' | 'handled'

/** Optional summary attached to a task (`ticket.followup`) for an active Gmail follow-up; never carries mail or draft bodies. */
export interface TicketFollowupSummary {
  id: string
  version: number
  status: FollowupStatus
  targetEmail: string
  targetLabel: string
  dueAt: number
  timezone: string
  lastVerifiedAt: number | null
  detail: string | null
  outcomeReason: string | null
  canReschedule: boolean
  canCancel: boolean
  canRedraft: boolean
  canRestartFromFollowupSent: boolean
  /** AC-11a deterministic vacation recommendation when an explicit return date was parsed. */
  recommendedDueAt?: number
  recommendedReason?: string
  /** Whether a server-side background pause currently covers this agreement (P2 AC-10). */
  paused?: boolean
  /** Only present when the caller may read the original conversation (`chat` / `admin`). */
  threadUrl?: string
}

/** Metadata on the single in-chat follow-up result message (`message.meta.followup`). */
export interface FollowupResultMeta {
  id: string
  version: number
  kind: 'draft' | 'draft_failed' | 'needs_decision' | 'unverifiable'
  status: FollowupStatus
  targetEmail: string
  targetLabel: string
  subject: string
  threadUrl: string | null
  dueAt: number
  timezone: string
  lastVerifiedAt: number
  outcomeReason: string | null
  detail: string | null
  draftFailed?: boolean
  expired?: boolean
  resentAnchorMessageId?: string
  resentAnchorSentAt?: number
  recommendedDueAt?: number
  recommendedReason?: string
}

export interface FollowupSettings { enabled: boolean; halted: boolean; updatedAt: number }
export interface FollowupStats { events: Record<string, number>; failures: Record<string, number>; updatedAt: number }
export interface FollowupSettingsResponse { settings: FollowupSettings; stats?: FollowupStats }

export type PauseKind = 'source' | 'followup' | 'routine' | 'proactive' | 'task'
export interface PauseScope { kind: PauseKind; targetId?: string; reason?: string }
export interface BackgroundPause {
  id: string; kind: PauseKind; targetId: string; scopeKey: string; reason: string | null
  pausedAt: number; pausedBy: string; resumedAt: number | null; active: boolean; version: number; createdAt: number; updatedAt: number
}
export interface PauseAgreementView {
  id: string; ticketId: string; source: string; status: string; version: number; targetLabel: string; targetEmail: string
  dueAt: number; timezone: string; paused: boolean; threadUrl?: string
}
export interface PauseRoutineView { id: string; name: string; schedule: string; enabled: boolean; next: number | null }
export interface PauseSourceView { id: string; title: string; enabled: boolean; authorized?: boolean }
export interface PauseTaskView { id: string; title: string; source: string; stage: string }
export interface PauseImpact {
  scopes: { kind: PauseKind; targetId: string; scopeKey: string }[]
  sources: PauseSourceView[]; followups: PauseAgreementView[]; routines: PauseRoutineView[]; tasks: PauseTaskView[]; proactive: boolean
  unaffected: { otherSources: PauseSourceView[]; manualWork: true; approvals: true }
}
export interface MuteImpact {
  muted: boolean; ordinaryReminders: boolean; checksContinue: true; siteResultsContinue: true; approvalsUnaffected: true
  agreements: { followups: PauseAgreementView[]; routines: PauseRoutineView[]; sources: PauseSourceView[]; tasks: PauseTaskView[] }
}
export interface AttentionOverview {
  epoch: number; muted: boolean; pauses: (BackgroundPause & { impact: PauseImpact })[]; muteImpact: MuteImpact
  agreements: MuteImpact['agreements']
}
export interface PauseResumeResult { scopeKey?: string; id?: string; status: 'resumed' | 'unverifiable' | 'cancelled' | 'still_paused' | 'disabled' | 'rescheduled' | 'preserved'; detail?: string }
export interface DigestMatter {
  id: string; matterKey: string; source: string; title: string; text: string
  card: { label?: string; value: number; was?: number; unit?: string; note?: string; series?: number[] } | null
  kind: 'price' | 'feed'; checkedAt: number; version: number; status: string
}

export type CredentialKind = 'api_key' | 'login'
export type CredentialPolicy = 'ask' | 'always'
export type CredentialGrantScope = 'once' | 'always'
export interface CredentialAuthConfig { scheme: 'bearer' | 'header' | 'basic'; headerName?: string }

/** Non-secret metadata of a saved credential; secret values never leave the server's encrypted store. */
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

/** The deterministic target of a secure credential input card (`crq_*`). */
export type CredentialTarget =
  | { type: 'vault'; kind: CredentialKind; name: string; service: string; hosts: string[]; authConfig?: CredentialAuthConfig; credentialId?: string }
  | { type: 'source'; sourceId: string; sourceTitle: string; fieldKey: string; fieldLabel: string }
  | { type: 'plugin'; pluginId: string; pluginName: string; fieldKey: string; fieldLabel: string }
  | { type: 'mcp'; serverName: string; slot: 'env' | 'header'; key: string }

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
  /** True only for an admin device when the request is still pending. */
  canSubmit?: boolean
}

export interface CredentialsResponse {
  credentials: CredentialView[]
  connections: {
    providersCount: number
    authorizedSources: { id: string; title: string; account?: string }[]
    mcpCount: number
  }
}

export interface Message {
  id: string
  conversationId: string
  role: 'user' | 'assistant' | 'system' | 'event'
  text: string
  content: string
  createdAt: number
  surface?: NuonuoSurface | null
  credentialRequest?: CredentialRequestView | null
  meta?: { followup?: FollowupResultMeta; [k: string]: unknown }
  attachments: Attachment[]
  taskId: string | null
  task: { id: string; title: string; state: 'working' | 'waiting' | 'done' } | null
  final: boolean
  device: { id: string; name: string; kind: string } | null
  recalled: boolean
}

export type ApprovalStatus = 'pending' | 'approved' | 'executing' | 'executed' | 'interrupted' | 'denied' | 'expired'

export interface Approval {
  id: string
  ticketId: string
  taskId: string
  task: string | null
  conversationId?: string | null
  tool: string
  command?: string
  action: string
  risk: string
  reason: string
  status?: ApprovalStatus
  createdAt: number
  card?: unknown
  standing?: boolean
  /** True when this approval asks to use a saved credential (仅本次 / 永久允许). */
  credentialUse?: boolean
  /** AC-11b deterministic facts extracted by review.ts (never model-generated). */
  details?: ApprovalDetails | null
}

export interface ApprovalDetails {
  object: string
  action: string
  content: string
  attachments: { path: string; name: string; exists: boolean; size: number | null; sha256: string | null }[]
  amount: string | null
  rows: { label: string; value: string }[]
  truncated: boolean
}

export interface V1StateTicketSummary {
  id: string
  conversationId: string | null
  title: string
  stage: string
  sessionState: 'running' | 'idle'
  updatedAt: number
}

export interface V1StateSnapshot {
  cursor: string
  bootId: string
  serverTime: number
  router: { state: 'running' | 'idle' }
  activeTickets: V1StateTicketSummary[]
  pendingApprovals: Approval[]
  /** Pending secure credential input cards (optional for older servers). */
  pendingCredentialRequests?: CredentialRequestView[]
}

export type StepIconKind = 'file' | 'terminal' | 'web' | 'settings' | 'memory' | 'error' | 'check'

export interface CurrentStep {
  tool: string
  label: string
  status: 'running' | 'done' | 'failed'
  command?: string
}

export interface TicketTimelineStep {
  id: string
  callId: string
  tool: string
  iconKind: StepIconKind
  title: string
  brief: string
  status: 'running' | 'done' | 'failed'
  commandOrInput: string
  outputText: string
  input?: unknown
  note?: string
  durationMs: number
  startedAt: number
  finishedAt: number
}

export interface TicketTimelineThought {
  id: string
  kind: 'reasoning' | 'text'
  text: string
  at: number
}

export interface Ticket {
  id: string
  kind?: 'ticket' | 'action'
  title: string
  name: string
  note: string | null
  stage: string
  stageLabel: string
  conversationId: string | null
  source: string
  directory: string
  latestReport: { status: string; summary: string; at: number } | null
  attention: { question: string; options?: string[]; kind?: string; surface?: NuonuoSurface; recommended?: string; reason?: string; at: number } | null
  attentionDeferredAt?: number | null
  ended: { at: number; by: string; outcome: string; reason?: string } | null
  createdAt: number
  updatedAt: number
  proactive: boolean
  why: string | null
  stepCount?: number
  currentStep?: CurrentStep | null
  iconKind?: StepIconKind
  runningJobs?: number
  cardSummary?: string
  /** Present while a Gmail follow-up agreement is active on this task (optional for older servers). */
  followup?: TicketFollowupSummary
  /** True for a restricted Gmail follow-up task (optional for older servers). */
  followupTask?: boolean
  /** Secure credential input cards attached to this task (optional for older servers). */
  credentialRequests?: CredentialRequestView[]
}

export interface TicketDetail {
  ticket: Ticket
  reports: { id: number; status: string; summary: string; at: number }[]
  transcript: { id: string; kind: string; [k: string]: unknown }[]
  running: boolean
  jobs: { jobId: string; command: string; startedAt: number }[]
  approvals: unknown[]
  browser: boolean
  project: string | null
  usage: { tokens: number; costUsd: number | null }
  files?: { id: string; name: string; size: number }[]
  summaryHeadline?: string
  fullSummary?: string
  steps?: TicketTimelineStep[]
  thoughts?: TicketTimelineThought[]
}

export interface Notice { id: string; kind: string; title: string; body: string; silent: boolean; hash?: string }

export type ClientEvent =
  | { type: 'ready'; protocol: string; device: string; sessionId?: string; bootId?: string; cursor?: string; replayed?: boolean }
  | { type: 'reset'; bootId: string; cursor: string; reason: string }
  | { type: 'message'; op: 'created' | 'updated'; conversationId: string; messageId: string; message?: Message }
  | { type: 'reply.delta'; conversationId: string; callId: string; text: string }
  | { type: 'conversation'; conversationId: string }
  | { type: 'ticket.updated'; ticketId: string }
  | { type: 'session.state'; role: string; sessionId: string; ticketId?: string | null; state: string }
  | { type: 'worker.part'; ticketId: string; part: unknown }
  | { type: 'notice'; notice: Notice }
  | { type: 'approval'; op: 'requested'; approval: Approval }
  | { type: 'approval'; op: 'resolved'; id: string }
  | { type: 'raw'; event: string; data: Record<string, unknown> }

export class NuonuoError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'NuonuoError'
  }
}

export interface ClientOptions {
  /** Base server URL, e.g. `https://nuonuo.example.com` or `http://127.0.0.1:7420` (without `/v1`). */
  baseUrl: string
  /** Current short-lived Access Token (`nna_…`). Optional if `refreshToken` is provided (will refresh on first request). */
  accessToken?: string
  /** Rotating Refresh Token (`nnr_…`). Automatically rotated when access token expires. */
  refreshToken?: string
  /** Called whenever a refresh rotation yields new tokens — persist the new `refreshToken` securely! */
  onTokensUpdated?: (bundle: AuthTokenBundle) => void | Promise<void>
  /** Called when the refresh token is revoked or replayed and re-authentication is required. */
  onAuthLost?: (error: NuonuoError) => void
  fetch?: typeof fetch
}

const trim = (url: string) => url.trim().replace(/\/+$/, '').replace(/\/v1$/, '')

/** Parses a `nuonuo://pair?server=...&code=...` URI (from QR code or CLI). */
export function parsePairUri(input: string): { server: string; code: string } | null {
  const raw = input.trim()
  if (!/^nuonuo:\/\/pair\?/i.test(raw)) return null
  try {
    const u = new URL(raw)
    const server = u.searchParams.get('server')?.trim()
    const code = u.searchParams.get('code')?.trim()
    if (!server || !code) return null
    return { server: trim(server), code }
  } catch {
    return null
  }
}

async function rawRequest<T>(f: typeof fetch, url: string, init: RequestInit): Promise<T> {
  const res = await f(url, init)
  if (res.status === 204) return undefined as T
  const text = await res.text()
  let data: unknown
  try { data = text ? JSON.parse(text) : undefined } catch { data = undefined }
  if (!res.ok) {
    const error = (data as { error?: { code?: string; message?: string } } | undefined)?.error
    throw new NuonuoError(res.status, error?.code ?? 'http', error?.message ?? `HTTP ${res.status}`)
  }
  return data as T
}

/** Splits an SSE byte stream into events. */
export async function* parseSSE(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<{ event: string; data: string; id?: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const onAbort = () => { void reader.cancel().catch(() => undefined) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n')
      let cut: number
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        let event = 'message'
        let id: string | undefined
        const data: string[] = []
        for (const line of block.split('\n')) {
          if (!line || line.startsWith(':')) continue
          const colon = line.indexOf(':')
          const field = colon < 0 ? line : line.slice(0, colon)
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
          if (field === 'event') event = value
          else if (field === 'data') data.push(value)
          else if (field === 'id') id = value
        }
        if (data.length || event !== 'message' || id !== undefined) {
          yield { event, data: data.join('\n'), ...(id !== undefined ? { id } : {}) }
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    void reader.cancel().catch(() => undefined)
  }
}

export class NuonuoClient {
  readonly baseUrl: string
  private accessToken: string
  private refreshToken: string | undefined
  private refreshing: Promise<AuthTokenBundle> | null = null
  private onTokensUpdated: ClientOptions['onTokensUpdated']
  private onAuthLost: ClientOptions['onAuthLost']
  private f: typeof fetch

  constructor(options: ClientOptions) {
    this.baseUrl = trim(options.baseUrl)
    this.accessToken = options.accessToken ?? ''
    this.refreshToken = options.refreshToken
    this.onTokensUpdated = options.onTokensUpdated
    this.onAuthLost = options.onAuthLost
    this.f = options.fetch ?? ((...args) => fetch(...args))
  }

  /** Discovers server version and enabled authentication methods (`pairing`, `password`, `passkey`). */
  static discover(baseUrl: string, options: { fetch?: typeof fetch } = {}): Promise<AuthMethods> {
    const f = options.fetch ?? ((...args) => fetch(...args))
    return rawRequest(f, `${trim(baseUrl)}${API_BASE}/auth/methods`, { method: 'GET' })
  }

  /** Exchanges a one-time pairing code (from `nuonuo pair` or QR code) for rotating session tokens. */
  static pair(baseUrl: string, code: string, device: DeviceInfo, options: { fetch?: typeof fetch } = {}): Promise<AuthTokenBundle> {
    const f = options.fetch ?? ((...args) => fetch(...args))
    return rawRequest(f, `${trim(baseUrl)}${API_BASE}/auth/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, device }),
    })
  }

  /** Authenticates with the server's Owner password (`nuonuo auth set-password`). */
  static loginWithPassword(baseUrl: string, password: string, device: DeviceInfo, options: { fetch?: typeof fetch } = {}): Promise<AuthTokenBundle> {
    const f = options.fetch ?? ((...args) => fetch(...args))
    return rawRequest(f, `${trim(baseUrl)}${API_BASE}/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password, device }),
    })
  }

  /** Single-flight refresh token rotation; concurrent 401s share one refresh call so rotation never triggers replay detection. */
  async refresh(): Promise<AuthTokenBundle> {
    if (this.refreshing) return this.refreshing
    if (!this.refreshToken) throw new NuonuoError(401, 'unauthorized', '缺少刷新令牌，请重新认证')
    const run = (async () => {
      try {
        const bundle = await rawRequest<AuthTokenBundle>(this.f, `${this.baseUrl}${API_BASE}/auth/refresh`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refreshToken: this.refreshToken }),
        })
        this.accessToken = bundle.accessToken
        this.refreshToken = bundle.refreshToken
        await this.onTokensUpdated?.(bundle)
        return bundle
      } catch (error) {
        if (error instanceof NuonuoError && error.status === 401) {
          this.accessToken = ''
          this.refreshToken = undefined
          this.onAuthLost?.(error)
        }
        throw error
      } finally {
        this.refreshing = null
      }
    })()
    this.refreshing = run
    return run
  }

  private async ensureToken(): Promise<string> {
    if (!this.accessToken && this.refreshToken) await this.refresh()
    return this.accessToken
  }

  /** Generic authenticated JSON call to any `/v1/*` endpoint, with automatic single-flight refresh on 401. */
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.ensureToken()
    const url = `${this.baseUrl}${API_BASE}${path.startsWith('/') ? path : `/${path}`}`
    const run = (t: string) => rawRequest<T>(this.f, url, {
      method,
      headers: {
        authorization: `Bearer ${t}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    try {
      return await run(token)
    } catch (error) {
      if (error instanceof NuonuoError && error.status === 401 && this.refreshToken) {
        const next = await this.refresh()
        return run(next.accessToken)
      }
      throw error
    }
  }

  hello(): Promise<Hello> { return this.request('GET', '/hello') }

  /** Fetches the lightweight runtime state snapshot (`cursor`, `router.state`, `activeTickets`, `pendingApprovals`). */
  state(): Promise<V1StateSnapshot> { return this.request<V1StateSnapshot>('GET', '/state') }

  async conversations(opts: { archived?: boolean } = {}): Promise<Conversation[]> {
    const qs = opts.archived ? '?archived=1' : ''
    return (await this.request<{ conversations: Conversation[] }>('GET', `/conversations${qs}`)).conversations
  }

  async createConversation(title?: string): Promise<Conversation> {
    return (await this.request<{ conversation: Conversation }>('POST', '/conversations', title ? { title } : {})).conversation
  }

  async messages(conversation = 'main', opts: { after?: string; limit?: number } = {}): Promise<Message[]> {
    const q = new URLSearchParams()
    if (opts.after) q.set('after', opts.after)
    if (opts.limit) q.set('limit', String(opts.limit))
    const qs = q.toString()
    return (await this.request<{ messages: Message[] }>('GET', `/conversations/${encodeURIComponent(conversation)}/messages${qs ? `?${qs}` : ''}`)).messages
  }

  async message(id: string): Promise<Message> {
    return (await this.request<{ message: Message }>('GET', `/messages/${encodeURIComponent(id)}`)).message
  }

  async send(text: string, opts: { conversation?: string; attachments?: string[]; clientId?: string } = {}): Promise<Message> {
    const clientId = opts.clientId ?? randomId()
    return (await this.request<{ message: Message }>('POST', `/conversations/${encodeURIComponent(opts.conversation ?? 'main')}/messages`, {
      text,
      clientId,
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
    })).message
  }

  stopConversation(conversation = 'main'): Promise<StopConversationResult> {
    return this.request<StopConversationResult>('POST', `/conversations/${encodeURIComponent(conversation)}/stop`)
  }

  async waitForReply(after: Message, opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal; onProgress?: (m: Message) => void } = {}): Promise<Message> {
    const deadline = Date.now() + (opts.timeoutMs ?? 120_000)
    let cursor = after.id
    const pendingIds = new Set<string>()
    const reportedProgress = new Set<string>()
    const hasContent = (m: Message) => Boolean(m.text.trim() || m.surface)
    while (Date.now() < deadline) {
      if (opts.signal?.aborted) throw new NuonuoError(0, 'aborted', '已取消')
      for (const id of [...pendingIds]) {
        try {
          const updated = await this.message(id)
          if (updated.recalled) {
            pendingIds.delete(id)
            continue
          }
          if (hasContent(updated) && updated.final) return updated
        } catch (error) {
          if (error instanceof NuonuoError && error.status === 404) pendingIds.delete(id)
          else throw error
        }
      }
      const next = await this.messages(after.conversationId, { after: cursor, limit: 50 })
      for (const m of next) {
        if (m.role !== 'assistant' || m.recalled || !hasContent(m)) continue
        if (m.final) return m
        pendingIds.add(m.id)
        if (!reportedProgress.has(m.id)) {
          reportedProgress.add(m.id)
          opts.onProgress?.(m)
        }
      }
      if (next.length) cursor = next[next.length - 1]!.id
      await sleep(opts.intervalMs ?? 1_500, opts.signal)
    }
    throw new NuonuoError(0, 'timeout', '等回复超时了（它可能在做一件较长的事，稍后用 messages() 查看）')
  }

  async ask(text: string, opts: { conversation?: string; timeoutMs?: number; signal?: AbortSignal; onProgress?: (m: Message) => void } = {}): Promise<Message> {
    const sent = await this.send(text, opts.conversation ? { conversation: opts.conversation } : {})
    return this.waitForReply(sent, {
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    })
  }

  markRead(conversation = 'main'): Promise<{ ok: true }> {
    return this.request('POST', `/conversations/${encodeURIComponent(conversation)}/read`)
  }

  async upload(file: Blob, name: string, conversationId?: string): Promise<Attachment> {
    const token = await this.ensureToken()
    const run = (t: string) => {
      const form = new FormData()
      form.append('file', file, name)
      if (conversationId) form.append('conversation', conversationId)
      return rawRequest<{ upload: Attachment }>(this.f, `${this.baseUrl}${API_BASE}/uploads`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t}` },
        body: form,
      })
    }
    try {
      return (await run(token)).upload
    } catch (error) {
      if (error instanceof NuonuoError && error.status === 401 && this.refreshToken) {
        const next = await this.refresh()
        return (await run(next.accessToken)).upload
      }
      throw error
    }
  }

  /** Requests a 30-second single-path resource ticket for sandboxed iframes or browser downloads. */
  resourceTicket(path: string, maxUses = 4): Promise<{ ticket: string; expiresAt: number }> {
    return this.request('POST', '/auth/resource-ticket', { path, maxUses })
  }

  async approvals(): Promise<Approval[]> {
    return (await this.request<{ approvals: Approval[] }>('GET', '/approvals')).approvals
  }

  async tickets(opts: { conversation?: string; includeActions?: boolean } = {}): Promise<Ticket[]> {
    const q = new URLSearchParams()
    if (opts.conversation) q.set('conversation', opts.conversation)
    if (opts.includeActions === false) q.set('includeActions', '0')
    const qs = q.toString()
    return (await this.request<{ tickets: Ticket[] }>('GET', `/tickets${qs ? `?${qs}` : ''}`)).tickets
  }

  ticket(id: string): Promise<TicketDetail> {
    return this.request<TicketDetail>('GET', `/tickets/${encodeURIComponent(id)}`)
  }

  /** Gmail follow-up trial switch / kill switch (admin devices only). */
  followupSettings(): Promise<FollowupSettingsResponse> {
    return this.request<FollowupSettingsResponse>('GET', '/followups/settings')
  }

  updateFollowupSettings(patch: { enabled?: boolean; halted?: boolean }): Promise<FollowupSettingsResponse> {
    return this.request<FollowupSettingsResponse>('PUT', '/followups/settings', patch)
  }

  /** Reschedules an active follow-up; `version` must match the summary or the server answers `409 conflict`. */
  rescheduleFollowup(ticketId: string, input: { version: number; dueAt?: number; dueLocal?: string; timezone?: string }): Promise<{ followup: TicketFollowupSummary; ticket?: Ticket }> {
    return this.request('POST', `/tickets/${encodeURIComponent(ticketId)}/followup/reschedule`, input)
  }

  cancelFollowup(ticketId: string, version: number): Promise<{ followup: TicketFollowupSummary; ticket?: Ticket }> {
    return this.request('POST', `/tickets/${encodeURIComponent(ticketId)}/followup/cancel`, { version })
  }

  handleFollowup(ticketId: string, version: number): Promise<{ followup: TicketFollowupSummary; ticket?: Ticket }> {
    return this.request('POST', `/tickets/${encodeURIComponent(ticketId)}/followup/handled`, { version })
  }

  /** Re-runs drafting after a failed draft (requires `chat` + `tasks:write`). */
  redraftFollowup(ticketId: string, version: number): Promise<{ followup: TicketFollowupSummary; ticket?: Ticket }> {
    return this.request('POST', `/tickets/${encodeURIComponent(ticketId)}/followup/redraft`, { version })
  }

  /** Re-anchors to the owner's resent message in the thread and restarts timing from it. */
  restartFollowup(ticketId: string, input: { version: number; dueAt?: number; dueLocal?: string; timezone?: string }): Promise<{ followup: TicketFollowupSummary; ticket?: Ticket }> {
    return this.request('POST', `/tickets/${encodeURIComponent(ticketId)}/followup/restart`, input)
  }

  /** AC-11a: answers one ticket's question without affecting other tickets, handoffs or approvals. */
  answerTicket(ticketId: string, input: { text?: string; option?: string }): Promise<{ ok: boolean; triggerId: string; messageId: string; deliveredTo: string[] }> {
    return this.request('POST', `/tickets/${encodeURIComponent(ticketId)}/answer`, input)
  }

  /** AC-11a 稍后处理: hides the chat interruption while keeping the ticket and its state in the activity list. */
  deferTicketAttention(ticketId: string): Promise<{ ok: boolean; ticket: Ticket }> {
    return this.request('POST', `/tickets/${encodeURIComponent(ticketId)}/attention/defer`, {})
  }

  /** P2: mute vs background-pause overview, active scopes and their impact (tasks:read). */
  attention(): Promise<AttentionOverview> {
    return this.request<AttentionOverview>('GET', '/attention')
  }

  /** P2: read-only impact preview before muting or pausing scopes. */
  previewAttention(input: { scopes?: PauseScope[]; mute?: boolean }): Promise<{ pause: PauseImpact; mute?: MuteImpact }> {
    return this.request('POST', '/attention/preview', input)
  }

  /** P2: pauses background checks for the selected scopes (tasks:write); returns the new overview. */
  pauseBackground(scopes: PauseScope[]): Promise<{ pauses: BackgroundPause[]; impact: PauseImpact; overview: AttentionOverview }> {
    return this.request('POST', '/pauses', { scopes })
  }

  /** P2: resumes paused scopes (all when omitted), verifying current state once without catching up missed periods. */
  resumeBackground(scopes?: { kind: PauseKind; targetId?: string }[]): Promise<{ resumed: BackgroundPause[]; results: PauseResumeResult[]; impact: PauseImpact; overview: AttentionOverview }> {
    return this.request('POST', '/pauses/resume', scopes?.length ? { scopes } : {})
  }

  /** P2: pending ordinary matters waiting for a conversation pause or the next digest (latest fact + verified time). */
  digest(): Promise<{ matters: DigestMatter[]; count: number }> {
    return this.request('GET', '/digest')
  }

  /** P2: consumes the digest now (in-site summary entry), one notice per valid matter; empty digest emits nothing. */
  consumeDigest(): Promise<{ delivered: DigestMatter[]; bannerSuppressed?: boolean; reason?: string }> {
    return this.request('POST', '/digest/consume', {})
  }

  decide(id: string, approve: boolean, opts: { note?: string; scope?: 'once' | 'task' | 'always' } = {}): Promise<{ approval: Approval }> {
    return this.request('POST', `/approvals/${encodeURIComponent(id)}`, { approve, ...opts })
  }

  /** Saved credentials (non-secret metadata) and read-only connection counts; admin devices only. */
  listCredentials(): Promise<CredentialsResponse> {
    return this.request<CredentialsResponse>('GET', '/credentials')
  }

  /** Saves a new credential; the secret goes straight to the encrypted store and is never echoed back. */
  async createCredential(input: {
    name: string; service: string; kind: CredentialKind; account?: string | null; hosts: string[]
    authConfig?: CredentialAuthConfig; policy?: CredentialPolicy; secret: string
  }): Promise<CredentialView> {
    return (await this.request<{ credential: CredentialView }>('POST', '/credentials', input)).credential
  }

  async updateCredential(id: string, patch: {
    name?: string; service?: string; account?: string | null; hosts?: string[]
    authConfig?: CredentialAuthConfig; policy?: CredentialPolicy; secret?: string
  }): Promise<CredentialView> {
    return (await this.request<{ credential: CredentialView }>('PATCH', `/credentials/${encodeURIComponent(id)}`, patch)).credential
  }

  async deleteCredential(id: string): Promise<void> {
    await this.request('DELETE', `/credentials/${encodeURIComponent(id)}`)
  }

  /** Submits a secure credential input card (admin only); `grant` defaults to `once` on the server. */
  submitCredentialRequest(id: string, input: { account?: string; secret: string; grant?: CredentialGrantScope }): Promise<{ request: CredentialRequestView; credential?: CredentialView }> {
    return this.request('POST', `/credential-requests/${encodeURIComponent(id)}/submit`, input)
  }

  /** Cancels a secure credential input card (admin only). */
  cancelCredentialRequest(id: string, reason?: string): Promise<{ request: CredentialRequestView }> {
    return this.request('POST', `/credential-requests/${encodeURIComponent(id)}/cancel`, reason ? { reason } : {})
  }

  /** Fetches the active Nuonuo Surface Catalog metadata (`surfaces.v1`). */
  surfaceCatalog(): Promise<SurfaceCatalogInfo> {
    return this.request('GET', '/surfaces/catalog')
  }

  /** Submits a one-shot interactive Surface action (`pending` -> `submitted` snapshot) and wakes the target Worker/Router. */
  submitSurfaceAction(surfaceId: string, actionId: string, values?: Record<string, unknown>): Promise<{ surface: NuonuoSurface; deliveredTo: string[]; messageIds: string[]; ticketId?: string }> {
    return this.request('POST', `/surfaces/${encodeURIComponent(surfaceId)}/action`, {
      actionId,
      ...(values ? { values } : {}),
    })
  }

  async devices(): Promise<Device[]> {
    return (await this.request<{ devices: Device[] }>('GET', '/devices')).devices
  }

  async logout(): Promise<void> {
    try {
      await this.request('POST', '/auth/logout')
    } finally {
      this.accessToken = ''
      this.refreshToken = undefined
    }
  }

  /** Live SSE stream over `/v1/events` using fetch streaming + automatic token refresh, `Last-Event-ID` resume & reconnect. */
  async *events(opts: { conversation?: string; lastEventId?: string; signal?: AbortSignal; reconnect?: boolean } = {}): AsyncGenerator<ClientEvent> {
    let delay = 1_000
    let lastEventId = opts.lastEventId
    for (;;) {
      if (opts.signal?.aborted) return
      try {
        const token = await this.ensureToken()
        const url = `${this.baseUrl}${API_BASE}/events${opts.conversation ? `?conversation=${encodeURIComponent(opts.conversation)}` : ''}`
        const makeHeaders = (t: string): Record<string, string> => ({
          authorization: `Bearer ${t}`,
          accept: 'text/event-stream',
          ...(lastEventId ? { 'last-event-id': lastEventId } : {}),
        })
        let res = await this.f(url, { headers: makeHeaders(token), ...(opts.signal ? { signal: opts.signal } : {}) })
        if (res.status === 401 && this.refreshToken) {
          const next = await this.refresh()
          res = await this.f(url, { headers: makeHeaders(next.accessToken), ...(opts.signal ? { signal: opts.signal } : {}) })
        }
        if (res.status === 401 || res.status === 403) throw new NuonuoError(res.status, 'unauthorized', '会话无效或已被吊销，请重新认证')
        if (!res.ok || !res.body) throw new NuonuoError(res.status, 'http', `HTTP ${res.status}`)
        delay = 1_000
        for await (const raw of parseSSE(res.body, opts.signal)) {
          if (raw.id) lastEventId = raw.id
          const event = toEvent(raw.event, raw.data)
          if (event && (event.type === 'ready' || event.type === 'reset') && event.cursor && !raw.id) {
            lastEventId = event.cursor
          }
          if (event) yield event
        }
      } catch (error) {
        if (opts.signal?.aborted) return
        if (error instanceof NuonuoError && (error.status === 401 || error.status === 403)) throw error
        if (opts.reconnect === false) throw error
      }
      if (opts.reconnect === false) return
      await sleep(delay, opts.signal).catch(() => undefined)
      delay = Math.min(delay * 2, 30_000)
    }
  }
}

function toEvent(event: string, data: string): ClientEvent | undefined {
  let d: any
  try { d = JSON.parse(data) } catch { return undefined }
  if (event === 'ready') {
    return {
      type: 'ready',
      protocol: d.protocol,
      device: d.device,
      ...(d.sessionId !== undefined ? { sessionId: d.sessionId } : {}),
      ...(typeof d.bootId === 'string' ? { bootId: d.bootId } : {}),
      ...(typeof d.cursor === 'string' ? { cursor: d.cursor } : {}),
      ...(typeof d.replayed === 'boolean' ? { replayed: d.replayed } : {}),
    }
  }
  if (event === 'reset') {
    return {
      type: 'reset',
      bootId: String(d.bootId ?? ''),
      cursor: String(d.cursor ?? ''),
      reason: String(d.reason ?? 'stale_cursor'),
    }
  }
  if (event === 'approval') {
    return d.op === 'requested'
      ? { type: 'approval', op: 'requested', approval: d.approval }
      : { type: 'approval', op: 'resolved', id: d.id }
  }
  if (event === 'message' && d && typeof d.type === 'string') {
    if (d.type === 'message.created' || d.type === 'message.updated') {
      return { type: 'message', op: d.type === 'message.created' ? 'created' : 'updated', conversationId: d.conversationId, messageId: d.messageId, ...(d.message ? { message: d.message } : {}) }
    }
    if (d.type === 'reply.delta') return { type: 'reply.delta', conversationId: d.conversationId, callId: d.callId, text: d.text }
    if (d.type === 'conversation.updated') return { type: 'conversation', conversationId: d.conversationId }
    if (d.type === 'ticket.updated') return { type: 'ticket.updated', ticketId: d.ticketId }
    if (d.type === 'session.state') return { type: 'session.state', role: d.role, sessionId: d.sessionId, ...(d.ticketId !== undefined ? { ticketId: d.ticketId } : {}), state: d.state }
    if (d.type === 'worker.part') return { type: 'worker.part', ticketId: d.ticketId, part: d.part }
    if (d.type === 'notice') return { type: 'notice', notice: d }
    return { type: 'raw', event: d.type, data: d }
  }
  return undefined
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new NuonuoError(0, 'aborted', '已取消')); return }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(t); reject(new NuonuoError(0, 'aborted', '已取消')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function randomId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  return c?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
