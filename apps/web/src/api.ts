/** Typed calls to the unified `/v1/*` API via Bearer Access Token + single-flight refresh. */
import { authedFetch } from './connection'
import type { NuonuoSurface } from './surface'

export type { NuonuoSurface, SurfaceComponent, SurfaceResolution, SurfaceTone } from './surface'

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await authedFetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  })
  if (res.status === 204) return undefined as T
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? 'http', data?.error?.message ?? res.statusText)
  return data as T
}

export const api = {
  get: <T>(path: string, opts?: { signal?: AbortSignal }) => request<T>('GET', path, undefined, opts?.signal),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  del: <T = void>(path: string, body?: unknown) => request<T>('DELETE', path, body),
}

/** Validates an external URL against an explicit protocol allowlist (`https:`, `http:`, optional `mailto:`). */
export function safeExternalUrl(raw: string | null | undefined, opts: { allowMailto?: boolean } = {}): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString()
    if (opts.allowMailto && parsed.protocol === 'mailto:') return parsed.toString()
    return null
  } catch {
    return null
  }
}

/** A file the owner attached (+ 添加文件, dropped or pasted into the chat). */
export interface Upload { id: string; name: string; mime: string; size: number }
export async function upload(file: File, conversationId?: string): Promise<Upload> {
  const form = new FormData()
  form.set('file', file)
  if (conversationId) form.set('conversation', conversationId)
  const res = await authedFetch('/uploads', { method: 'POST', body: form })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? 'http', data?.error?.message ?? res.statusText)
  return data.upload as Upload
}

// ── Shapes returned by the daemon ────────────────────────────────────────────
export type ProviderKind = 'anthropic' | 'openai' | 'google' | 'deepseek' | 'openai-compatible' | 'typesafe'
export interface Preset { id: string; kind: ProviderKind; label: string; name?: string; baseUrl?: string; keyRequired: boolean; suggestedModels: string[]; docsUrl?: string; keyHint?: string; firstRun?: true }
export type RoleId = 'router' | 'voice' | 'worker' | 'subagent' | 'filter' | 'reviewer' | 'watchdog' | 'summarizer' | 'embedding' | 'vision' | 'transcribe' | 'speech'
export type ReasoningLevel = 'auto' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'provider-default'
export interface ModelReasoningInfo { supported: boolean; fixedById: boolean; canDisable: boolean; levels: ReasoningLevel[] }
export interface RoleSpec { id: RoleId; label: string; duty: string; advice: string; inherits?: RoleId; optional?: boolean; kind: 'language' | 'embedding' | 'transcription' | 'speech'; defaultReasoning?: ReasoningLevel }
export interface Catalog { presets: Preset[]; kinds: Record<ProviderKind, { label: string }>; roles: RoleSpec[]; reasoningLevels: ReasoningLevel[] }
export interface Provider { id: string; kind: ProviderKind; name: string; baseUrl: string | null; options: { prices?: Record<string, Price>; decisionsUrl?: string }; hasKey: boolean; keyHint?: string; keyEnv?: string }
export interface Price { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
export interface ModelRef { providerId: string; model: string }
export interface RoleConfig { chain: ModelRef[]; enabled: boolean; reasoning?: ReasoningLevel; temperature?: number; maxOutputTokens?: number; dailyTokenLimit?: number; dailyCostLimitUsd?: number }
export interface Resolved { source: RoleId; model: ModelRef; effectiveReasoning?: ReasoningLevel; defaultReasoning?: ReasoningLevel; reasoningInfo?: ModelReasoningInfo; today: { tokens: number; costUsd: number } }
export interface RolesResponse { configs: Partial<Record<RoleId, RoleConfig>>; defaults?: Partial<Record<RoleId, ReasoningLevel>>; resolved: Record<RoleId, Resolved | null> }
export interface Conversation { id: string; title: string; pinned: boolean; archived: boolean; createdAt: number; updatedAt: number; lastMessage?: string | null
  source: string; origin: 'owner' | 'agent'; threadId: string | null; meta: { url?: string; [k: string]: unknown }; unread?: number; lastReadAt?: number }
export interface Message { id: string; conversationId: string; role: 'user' | 'assistant' | 'system' | 'event'; content: string; attachments?: Upload[]; meta: { bubbles?: string[]; [k: string]: any }; surface?: NuonuoSurface | null; credentialRequest?: CredentialRequestView | null; ticketId: string | null; triggerId: string | null; createdAt: number }
export interface UsageRow { role: RoleId; providerId: string; model: string; calls: number; failures: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; reasoningTokens: number; costUsd: number | null }
export interface Check { id: string; label: string; status: 'ok' | 'warn' | 'error'; detail: string; fix?: string }
export interface Release { tag: string; version: string; url: string; notes: string; publishedAt: string | null; hasPackage: boolean }
export interface UpdateStatus { current: string; install: 'package' | 'source' | 'other'; canUpdate: boolean; checkedAt: number | null; latest: Release | null
  available: boolean; checkError: string | null; hint: string
  run: { state: 'running' | 'installed' | 'failed'; target: string; startedAt: number; log: string; error?: string } | null; prefs?: UpdatePrefs }
export interface AccessStatus {
  running: { host: string; port: number; web: boolean }
  saved: { host: string; port: number; web: boolean }
  sources: { host: 'flag' | 'env' | 'file' | 'default'; port: 'flag' | 'env' | 'file' | 'default'; web: 'flag' | 'env' | 'file' | 'default' }
  localUrl: string; networkUrls: string[]; restartNeeded: boolean; canRestart: boolean
}
export interface Health { ok: boolean; version: string; protocol?: string; webUi?: boolean; home?: string; pid?: number; uptimeMs: number; secrets?: string; effects?: { kind: string; pending: number; failing: number }[] }

export type Stage = 'person/approve' | 'person/answer' | 'person/blocked' | 'person/failed' | 'queued' | 'working' | 'idle' | 'ended'
export type StepIconKind = 'file' | 'terminal' | 'web' | 'settings' | 'memory' | 'error' | 'check'
export interface CurrentStep { tool: string; label: string; status: 'running' | 'done' | 'failed'; command?: string }
export interface Report { status: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'; summary: string; humanAction?: { question: string; options?: string[]; kind?: 'question' | 'handoff'; surface?: NuonuoSurface; recommended?: string; reason?: string }; at: number }
export type ApprovalStatus = 'pending' | 'approved' | 'executing' | 'executed' | 'interrupted' | 'denied' | 'expired'
export interface ApprovalItem {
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
  card?: ApprovalCard | null
  standing?: boolean
  /** True when this approval asks to use a saved credential (仅本次 / 永久允许). */
  credentialUse?: boolean
  /** Credential external write or one-time host exception: always one-time and admin-only. */
  credentialWrite?: boolean
  credentialException?: boolean
  /** True when only an admin device may decide this approval (credential use / one-time exception). */
  adminOnly?: boolean
  /** AC-11b deterministic facts extracted by review.ts (never model-generated). */
  details?: ApprovalDetails | null
  input?: { command?: string; summary?: string; card?: ApprovalCard | null; standing?: boolean; credentialUse?: boolean; [k: string]: unknown }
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
  stage: Stage
  sessionState: 'running' | 'idle'
  updatedAt: number
}
export interface V1StateSnapshot {
  cursor: string
  bootId: string
  serverTime: number
  router: { state: 'running' | 'idle' }
  activeTickets: V1StateTicketSummary[]
  pendingApprovals: ApprovalItem[]
  pendingCredentialRequests?: CredentialRequestView[]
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
export type FollowupStatus = 'waiting' | 'checking' | 'draft_delivered' | 'replied_silent' | 'replied_expired' | 'needs_decision' | 'unverifiable' | 'cancelled' | 'handled'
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
  recommendedDueAt?: number
  recommendedReason?: string
  paused?: boolean
  threadUrl?: string
}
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
export interface Ticket {
  id: string; title: string; name: string; note: string | null; stage: Stage; stageLabel: string; conversationId: string | null; source: string; directory: string
  latestReport: Report | null; attention: { question: string; options?: string[]; kind?: 'question' | 'handoff'; surface?: NuonuoSurface; recommended?: string; reason?: string; at: number } | null
  attentionDeferredAt?: number | null
  approvals: { id: string; command: string; reason: string; risk: string; status?: ApprovalStatus; createdAt: number; card?: ApprovalCard | null; standing?: boolean; credentialUse?: boolean; credentialWrite?: boolean; credentialException?: boolean; adminOnly?: boolean; details?: ApprovalDetails | null }[]
  credentialRequests?: CredentialRequestView[]
  ended: { at: number; by: string; outcome: 'completed' | 'stopped' | 'dropped'; reason?: string } | null; createdAt: number; updatedAt: number
  proactive: boolean; why: string | null
  kind?: 'ticket' | 'action'
  stepCount?: number
  currentStep?: CurrentStep | null
  iconKind?: StepIconKind
  runningJobs?: number
  cardSummary?: string
  followup?: TicketFollowupSummary
  followupTask?: boolean
}
export interface Artifact { id: string; ticketId: string; path: string; name: string; size: number; createdAt: number; title: string; conversationId: string | null; text: boolean }
export interface ActivityEvent { id: string; source: string; actor: string; human: boolean; at: number; text: string; url: string | null; conversationId: string | null; thread: string
  proactive: { act: boolean; reason: string; mode: string; title?: string; goal?: string } | null; feedback: { useful: boolean } | null; ticketId: string | null; outcome: { tone: 'ok' | 'muted' | 'warn' | 'accent'; text: string } }
export interface ProactiveSettings { mode: 'off' | 'observe' | 'auto'; strategy: string; sources: string[]; ignoreActors: string[]; budget: { concurrent: number; daily: number }; version: number; by?: string; at?: number }
export interface InstructionsVersion { version: number; body: string; at: number; by: string; note?: string }
export interface InstructionsState { current: InstructionsVersion; history: InstructionsVersion[] }
export type MemoryPendingReason = 'observing' | 'external' | 'heated' | 'unverified' | 'unknown'
export type MemoryPendingGroup = 'observing' | 'review_only'
export interface MemoryRow {
  id: string
  kind: string
  scope?: string | null
  text: string
  status: 'active' | 'pending' | 'superseded' | 'expired' | 'rejected' | 'deleted'
  trust?: 'user' | 'system' | 'external'
  confidence?: number
  pendingReason?: MemoryPendingReason | null
  pendingGroup?: MemoryPendingGroup | null
  updatedAt?: number
  expiresAt?: number | null
}
export interface MemoriesResponse {
  memories: MemoryRow[]
  scopes?: Record<string, string>
  kinds: { id: string; label: string }[]
  version?: string
}
export interface MemoryMarkdownResponse {
  markdown: string
  version?: string
}
export type TranscriptItem =
  | { id: string; kind: 'input'; text: string; at: number }
  | { id: string; kind: 'text' | 'reasoning'; text: string; at: number }
  | { id: string; kind: 'tool-call'; callId: string; tool: string; input: any; at: number }
  | { id: string; kind: 'tool-result'; callId: string; tool: string; output: string; at: number }
  | { id: string; kind: 'marker'; type: string; message?: string; at: number }
  | { id: string; kind: 'compaction'; summary: string; at: number }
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
  input?: any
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
export interface TicketDetail {
  ticket: Ticket
  reports: (Report & { id: number; humanAction: Report['humanAction'] | null })[]
  transcript: TranscriptItem[]
  running: boolean
  jobs: { jobId: string; command: string; startedAt: number }[]
  browser: boolean
  project: string | null
  usage: { tokens: number; costUsd: number | null }
  files?: { id: string; name: string; size: number }[]
  summaryHeadline?: string
  fullSummary?: string
  steps?: TicketTimelineStep[]
  thoughts?: TicketTimelineThought[]
}
export interface SandboxSettings { mode: 'off' | 'external' | 'all'; image: string; network: 'bridge' | 'none' }
export interface ExecutionSettings { maxWorkers: number; foregroundSeconds: number; timeoutMinutes: number; blockedCommands: string[]; workspaceRoots: string[]; sandbox: SandboxSettings; environment?: 'auto' | 'local' }
export type ComputerState = 'ready' | 'asleep' | 'waking' | 'off' | 'unconfigured' | 'error'
export interface ComputerCapabilities {
  sudo: boolean; docker: boolean; sleeps: boolean; dataDir: string; maxExecSeconds: number
  env?: Record<string, string>
  desktop?: boolean | { display: string; width?: number; height?: number }
}
export interface ComputerView { id: string; title: string; description?: string; pluginId: string; workspace: string; state: ComputerState; name?: string; detail?: string; retryAfterSeconds?: number; capabilities: ComputerCapabilities }
export interface ComputerBrowser { name: string; tabs: { name: string; url: string; title: string }[]; idleSeconds: number }
export interface OpenPageItem {
  key: string
  kind: 'cloud' | 'local'
  computerId?: string
  browser: string
  tab: string
  title: string
  url: string
  handoff: boolean
  hasDesktop: boolean
}
export interface BrowsersOverview {
  available: boolean
  computer: { id: string; title: string; state: string; hasDesktop: boolean } | null
  pages: OpenPageItem[]
}
export interface BrowserOpenResult {
  key: string
  url?: string
  hasDesktop?: boolean
  computerId?: string
}
export interface BrowserHandoffResult {
  ok: boolean
  url: string
  title: string
  hasDesktop: boolean
  computerId?: string
}
export interface BrowserInputResult {
  ok: boolean
  url?: string
  title?: string
  key?: string
}
export type BrowserInputAction =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; double?: boolean }
  | { type: 'drag'; fromX: number; fromY: number; toX: number; toY: number }
  | { type: 'scroll'; dy: number; dx?: number }
  | { type: 'type'; text: string }
  | { type: 'paste'; text: string }
  | { type: 'key'; key: string }
  | { type: 'goto'; url: string }
  | { type: 'reload' }
export type Level = 'allow' | 'review' | 'ask' | 'deny'
export interface ReviewSettings { external: Level; destructive: Exclude<Level, 'allow'>; mode: 'model' | 'ask'; rules: string[]; allow: string[]; deny: string[] }
export interface AuditEntry { id: number; at: number; ticketId: string | null; actor: string; action: string; tool: string | null; input: string | null; risk: string | null; decision: string; reason: string | null }
export interface Persona { name: string; avatar: string; color: string; personality: string; limits: string[]; role: 'all' | 'life' | 'work' | 'study'; language: 'zh' | 'en' | 'auto' }
export interface NotifySettings { message: boolean; price: boolean; feed: boolean; ideas: boolean; banner: boolean; sound: boolean; tone: 'nuonuo' | 'system'; badge: boolean; muted?: boolean; quiet: { on: boolean; from: string; to: string } }
export interface PrivacySettings { keep: 'forever' | '365' | '90' | '30' }
export interface UpdatePrefs { auto: boolean; channel: 'stable' | 'beta'; install: boolean }
export interface Notice { type: 'notice'; id: string; kind: 'message' | 'price' | 'feed' | 'ideas' | 'approval' | 'test'; title: string; body: string; hash: string; silent: boolean; chime: boolean; category?: 'approval' | 'agreement' | 'ordinary'; checkedAt?: number }

export type ServerEvent =
  | { type: 'message.created'; conversationId: string; messageId: string; message?: Message }
  | { type: 'reply.delta'; conversationId: string; callId: string; text: string }
  | { type: 'ticket.updated'; ticketId: string }
  | { type: 'session.state'; role: string; sessionId: string; ticketId?: string | null; state: string }
  | { type: 'worker.part'; ticketId: string; part: { kind: string; delta?: string; tool?: string; id?: string } }
  | { type: 'conversation.updated'; conversationId: string }
  | { type: 'activity.updated' }
  | { type: 'persona.updated' }
  | { type: 'goals.updated' }
  | { type: 'skills.updated' }
  | { type: 'feed.updated' }
  | Notice
  | { type: 'message.updated'; conversationId: string; messageId: string; message?: Message }
  | { type: 'ideas.updated' }
  | { type: 'settings.updated'; keys: string[] }
  | { type: 'prefs.updated'; patch: Record<string, unknown> }
  | { type: 'pause.updated' }

type FieldLinks = { links?: { label: string; href: string }[] }
export type FieldSpec = FieldLinks & (
  | { key: string; label: string; hint?: string; advanced?: true; type: 'switch' }
  | { key: string; label: string; hint?: string; advanced?: true; type: 'number'; min: number; max: number }
  | { key: string; label: string; hint?: string; advanced?: true; type: 'text' | 'list'; placeholder?: string }
  | { key: string; label: string; hint?: string; advanced?: true; type: 'select'; options: { value: string; label: string }[] }
  | { key: string; label: string; hint?: string; advanced?: true; type: 'secret'; placeholder?: string })
export interface SourceAction { id: string; label: string; path: string; show?: 'authorized' | 'unauthorized'; confirm?: string; primary?: true }
export interface SourceInfo { id: string; title: string; icon?: string; firstRun?: true; description: string; fields: FieldSpec[]; actions: SourceAction[]; authorized?: boolean; enabled: boolean; config: Record<string, any>
  health: { status: 'off' | 'starting' | 'ok' | 'error'; detail?: string; at: number }; facts: Record<string, string> }
export interface Routine { id: string; name: string; schedule: string; prompt: string; enabled: boolean; conversationId: string | null; lastFiredAt: number | null; next: number | null }
export interface PluginInfo { id: string; name: string; version: string; description: string; dir: string; enabled: boolean; loaded: boolean; builtIn: boolean; sources: string[]; mcpServers: string[]; tools: string[]; skills: string[]; notes?: string[]; origin?: string; error?: string
  settings?: FieldSpec[]; window?: PluginWindow }
export interface PluginWindow { page: string; title?: string; width: number; height: number }
export interface McpServer { name: string; enabled: boolean; transport: 'stdio' | 'http'; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string>; roles: ('worker' | 'router')[]; review: boolean }
export interface McpStatus { name: string; state: 'off' | 'connecting' | 'connected' | 'error'; tools: { name: string; description: string }[]; error?: string }
export type GoalIcon = 'target' | 'moon' | 'wallet' | 'book' | 'run' | 'dumbbell' | 'heart' | 'music' | 'code' | 'leaf' | 'globe' | 'pen'
export interface Goal { id: string; title: string; icon: GoalIcon; style: 'amount' | 'days'; unit: string; current: number; target: number; note: string | null
  headline: { value: string; unit?: string; note?: string } | null; pinned: boolean; status: 'active' | 'done' | 'dropped'; parentId: string | null; position: number | null; createdAt: number; updatedAt: number }
export interface GoalStep { title: string; target: number; unit?: string; style?: 'amount' | 'days' }
export type FeedIcon = 'bell' | 'tag' | 'weather' | 'mail' | 'wifi' | 'plane' | 'calendar' | 'package' | 'chart' | 'news' | 'home' | 'heart'
export interface FeedItem { id: string; at: number; title: string; text: string; icon: FeedIcon; card: { label?: string; value: number; was?: number; unit?: string; note?: string; series?: number[] } | null
  action: { label: string; say: string } | null; conversationId: string | null; ticketId: string | null; seen: boolean; dismissed: boolean; reaction: 'up' | 'down' | null; saved: boolean }
export interface ApprovalCard { title: string; note?: string; rows: { label: string; value: string }[]; confirm: string }
export type IdeaTone = 'coral' | 'teal' | 'lilac' | 'sky' | 'amber'
export interface Idea { id: string; kind: string; label: string; text: string; action: string; say: string; tone: IdeaTone; dismissed?: boolean; done?: boolean }
export interface IdeaBatch { at: number; cards: Idea[]; more: { id: string; text: string; say: string; done?: boolean }[]; seen?: boolean }
export interface IdeaSettings { cadence: 'daily' | 'weekly' | 'off'; hour: number }
export interface GoalLogEntry { id: string; goalId: string; at: number; text: string; delta: number | null; goal: string }
export type AppLevel = 'auto' | 'ask' | 'read' | 'off'
export type LocalApp = 'calendar' | 'reminders' | 'notes' | 'contacts' | 'photos'
export interface AccessSettings { folders: { path: string; write: boolean }[]; never: string[]; locked: string[]; apps: Record<LocalApp, AppLevel>; sources: Record<string, 'read' | 'act'> }
export interface Skill { id: string; name: string; when: string; steps: string; enabled: boolean; by: 'owner' | 'assistant' | 'plugin'; plugin?: string; createdAt: number; updatedAt: number }
export interface BrowserStep { n: number; at: number; action: string; url: string; title: string; shot: boolean }
export interface RoutineRun { id: string; at: number; ok: boolean; outcome: { tone: string; text: string }; reply: { id: string; text: string; conversationId: string } | null; ticket: { id: string; title: string; stage: Stage } | null }

// ── Credential & MCP mask helpers (pure, shared by settings and cards) ───────
/** Server-side mask for sensitive values; a masked value sent back means "keep the stored secret". */
export const CREDENTIAL_MASK = '••••••'

/** All credential kinds default to asking the owner first. */
export const defaultCredentialPolicy = (): CredentialPolicy => 'ask'

/** Splits a host list typed in a textarea (newlines, commas, spaces), lowercasing and de-duplicating entries. */
export function parseHostsInput(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[\s,，;；]+/)) {
    const host = part.trim().toLowerCase().replace(/\.$/, '')
    if (!host || seen.has(host)) continue
    seen.add(host)
    out.push(host)
  }
  return out
}

export const isCredentialRequestPending = (r: Pick<CredentialRequestView, 'status'>): boolean => r.status === 'pending'

/** Credential requests, settings and approvals require an explicit `admin` scope; [] or unknown scopes fail closed. */
export const hasAdminScope = (scopes: readonly string[] | null | undefined): boolean =>
  Array.isArray(scopes) && scopes.includes('admin')

/** Whether an approval item is about credential use / external write / one-time host exception (admin-only). */
export const isCredentialApprovalItem = (a: {
  tool?: string
  adminOnly?: boolean
  credentialUse?: boolean
  credentialWrite?: boolean
  credentialException?: boolean
  input?: { credentialUse?: unknown; credentialWrite?: unknown; credentialException?: unknown; credentialId?: unknown; credential_id?: unknown } | null
}): boolean => {
  if (a.adminOnly === true) return true
  if (a.tool === 'credential_fetch' || a.tool === 'browser_fill_credential') return true
  const input = a.input ?? {}
  return a.credentialUse === true || a.credentialWrite === true || a.credentialException === true
    || input.credentialUse === true || input.credentialWrite === true || input.credentialException === true
    || typeof input.credentialId === 'string' || typeof input.credential_id === 'string'
}

/**
 * Pending cards a non-admin device may not submit render a read-only notice instead of a form.
 * Fail closed: explicit `admin` scope is required; missing/empty/unknown scopes never submit.
 */
export const isCredentialRequestSubmittable = (r: Pick<CredentialRequestView, 'status' | 'canSubmit'>, scopes?: readonly string[]): boolean => {
  if (r.status !== 'pending' || r.canSubmit === false) return false
  return hasAdminScope(scopes)
}

export const credentialTargetHosts = (target: CredentialTarget): string[] => (target.type === 'vault' ? [...target.hosts] : [])

/** Only vault targets offer 「永久允许」; source/plugin/mcp cards are a one-time secret fill. */
export const credentialRequestGrantOptions = (target: CredentialTarget): CredentialGrantScope[] =>
  target.type === 'vault' ? ['once', 'always'] : ['once']

/** Scope choices on a credential-use approval: only an explicit standing allow may show 永久允许 (fail closed). */
export const credentialApprovalScopes = (a: {
  standing?: boolean
  credentialUse?: boolean
  credentialWrite?: boolean
  credentialException?: boolean
}): ('once' | 'always')[] => {
  if (!a.credentialUse && !a.credentialWrite && !a.credentialException) return []
  if (a.credentialWrite || a.credentialException) return ['once']
  return a.standing === true ? ['once', 'always'] : ['once']
}

/** Display hint for a saved credential: login passwords are always fully masked; API keys use the server hint. */
export const credentialSecretHint = (c: Pick<CredentialView, 'kind' | 'secretHint'>): string =>
  c.kind === 'login' ? CREDENTIAL_MASK : c.secretHint || CREDENTIAL_MASK

/** Parses `KEY=VALUE` lines (MCP env / headers). A masked value stays masked and is sent back unchanged. */
export function parseKeyValueLines(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    if (!key) continue
    out[key] = trimmed.slice(eq + 1).trim()
  }
  return out
}

export const formatKeyValueLines = (map?: Record<string, string>): string =>
  Object.entries(map ?? {}).map(([k, v]) => `${k}=${v}`).join('\n')

export const isMaskedSecretValue = (v: string | null | undefined): boolean => v === CREDENTIAL_MASK

export const isConflictError = (e: unknown): boolean => e instanceof ApiError && e.status === 409
