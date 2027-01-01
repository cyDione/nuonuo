/**
 * The Engine owns the domain state — threads, triggers, tickets, subscriptions, assignments, reports — and is its only
 * writer. Sources call `receiveMessage`; the router's tools call the router commands; workers' tools and turn hooks call
 * the worker facts; people call the people commands. Each command is one transaction; agent wake-ups run after commit.
 */
import type { AgentRuntime, Bus } from '@nuonuo/agent-runtime'
import { kvGet, kvSet, newId, schema, type Store } from '@nuonuo/db'
import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fastPath, proactiveSettings, saveProactiveSettings, type FilterVerdict, type ProactiveMode } from './proactive'
import { cancelFollowupsForTicket, hasActiveFollowup } from './followup'
import { DEFAULT_SANDBOX, type SandboxSettings } from './sandbox'
import { normalizeHumanAction, sourceOfThread, webchatThread, type Attachment, type Attention, type Ended, type HumanAction, type IncomingTrigger, type Mandate, type Report, type ReportStatus, type SourcePort, type Ticket, type TicketStage } from './model'
import { detectSensitiveSurface, sanitizeTriggerForRead, surfaceChoiceValues, summarizeSurfaceResolution, SurfaceValidationError, SURFACE_SECRET_FORBIDDEN_MESSAGE, SURFACE_SUBMIT_SECRET_FORBIDDEN_MESSAGE, validateSurface, type NuonuoSurface } from './surface'

export const ROUTER_SESSION = 'ses_router'

const TECHNICAL_BUBBLE_RE = /```|^\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s)|https?:\/\/|www\./m
const STAGE_PAREN_START_RE = /^[（(]\s*(?:笑|微笑|轻笑|苦笑|干笑|偷笑|抿嘴笑|叹气|轻叹|叹息|挠头|歪头|点头|摇头|耸肩|拍拍|小声|嘀咕|轻声|低声|捂脸|扶额|擦汗|挑眉|眨眼|吐舌|伸懒腰|打哈欠|清嗓|顿了顿|想了想|思考|沉默|看向你|看着你)[^）)]{0,12}[）)]\s*/u
const STAGE_PAREN_END_RE = /\s*[（(]\s*(?:笑|微笑|轻笑|苦笑|干笑|偷笑|抿嘴笑|叹气|轻叹|叹息|挠头|歪头|点头|摇头|耸肩|拍拍|小声|嘀咕|轻声|低声|捂脸|扶额|擦汗|挑眉|眨眼|吐舌|伸懒腰|打哈欠|清嗓|顿了顿|想了想|思考|沉默|看向你|看着你)[^）)]{0,12}[）)]$/u
const STAGE_ASTERISK_RE = /^\*(?:smiles?|sighs?|laughs?|chuckles?|nods?|shrugs?|winks?|grins?|waves?|pauses?|thinks?|blushes?|giggles?|tilts?\s+head|clears?\s+throat)(?:\s+[^\n*]{0,16})?\*\s*|\s*\*(?:smiles?|sighs?|laughs?|chuckles?|nods?|shrugs?|winks?|grins?|waves?|pauses?|thinks?|blushes?|giggles?|tilts?\s+head|clears?\s+throat)(?:\s+[^\n*]{0,16})?\*$/gi

/**
 * Post-generation hygiene sanitizer for conversational bubbles (ported from xiaofeiyu quality_gate):
 * - Strictly preserves technical blocks containing code fences (```), Markdown headings/lists, or URLs.
 * - Strips stage-direction / roleplay brackets (e.g. "（微笑）", "（叹气）", "*smiles*", "*sighs*").
 * - Removes a single stiff trailing Chinese period "。" on short spoken bubbles (<= 40 chars, no internal "。").
 */
export function cleanSpokenBubbles(bubbles: string[]): string[] {
  const out: string[] = []
  for (const raw of bubbles) {
    let s = String(raw ?? '').trim()
    if (!s) continue
    if (TECHNICAL_BUBBLE_RE.test(s)) {
      out.push(s)
      continue
    }
    s = s.replace(STAGE_PAREN_START_RE, '').replace(STAGE_PAREN_END_RE, '').replace(STAGE_ASTERISK_RE, '').trim()
    if (!s) continue
    if (s.length <= 40 && s.endsWith('。') && !s.endsWith('。。') && !s.slice(0, -1).includes('。')) {
      s = s.slice(0, -1).trimEnd()
    }
    if (s) out.push(s)
  }
  return out
}

const FILE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

export function mimeOfFileName(name: string, explicitMime?: string): string {
  if (explicitMime && explicitMime !== 'application/octet-stream') return explicitMime
  const ext = extname(name).toLowerCase()
  return FILE_MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

/** A paired client device (client protocol) the owner wrote from: a phone, a watch, a speaker, a car… */
export interface SendingDevice { id: string; name: string; kind: string; display: 'full' | 'small' | 'none' }

/** What the assistant is told about a device that cannot show a normal chat, so its answer fits. */
export function deviceNote(device: SendingDevice): string {
  if (device.display === 'none') return `\n\n（这条是从「${device.name}」发来的。它没有屏幕，只会把回答念出来：请用简短、口语化的话回答，不要用表格、代码、链接或 Markdown。）`
  if (device.display === 'small') return `\n\n（这条是从「${device.name}」发来的，屏幕很小：请尽量一两句话回答，不要用表格或长列表。）`
  return ''
}

export class DomainError extends Error {
  constructor(readonly code: 'missing' | 'invalid' | 'conflict' | 'forbidden', message: string) { super(message) }
}

export interface ExecutionSettings {
  maxWorkers: number
  foregroundSeconds: number
  timeoutMinutes: number
  blockedCommands: string[]
  /** Existing directories a task may be given as its working directory (in addition to a fresh one under work/). */
  workspaceRoots: string[]
  sandbox: SandboxSettings
  /**
   * 执行环境: 'auto' runs a worker's shell on the cloud computer when a plugin connects one (this machine's shell stays as
   * `local_shell`); 'local' keeps it here and offers the cloud computer as `computer_shell`.
   */
  environment: 'auto' | 'local'
}

export const DEFAULT_EXECUTION: ExecutionSettings = {
  maxWorkers: 3, foregroundSeconds: 5, timeoutMinutes: 30, blockedCommands: ['sudo', 'su', 'shutdown', 'reboot', 'mkfs'], workspaceRoots: [],
  sandbox: DEFAULT_SANDBOX, environment: 'auto',
}

export interface EngineOptions {
  home: string
  now?: () => number
  sources?: SourcePort
  /** Queues the Slow Path screening of an unaddressed event, inside the caller's transaction. */
  screen?: (triggerId: string) => void
  /** P2 AC-10: a paused ticket rejects external wakes, late reports and result delivery (manual owner webchat may force). */
  isTicketPaused?: (ticketId: string) => boolean
  /** Called inside the end transaction so the credential vault can drop the ticket's unconsumed one-time tokens. */
  onTicketEnded?: (ticketId: string, at: number) => void
}

/** What an agent message carries when it delivers a finished task: the full result and the files. */
export interface Delivery { ticketId: string; title: string; summary: string; files: { id: string; name: string; size: number }[] }

export class Engine {
  private now: () => number
  private lastStamp = 0
  /** Conversations currently being processed by the active Router turn, for surgical per-conversation stop. */
  private activeRouterConversations = new Set<string>()
  /** Strictly increasing timestamps for timeline rows, so an ack, its task card and a fast reply never tie. */
  private stamp(): number { this.lastStamp = Math.max(this.now(), this.lastStamp + 1); return this.lastStamp }

  constructor(private store: Store, private runtime: AgentRuntime, private bus: Bus, private opts: EngineOptions) {
    this.now = opts.now ?? Date.now
  }

  /** Whether a ticket is under an active background pause (P2 AC-10). */
  isTicketPaused(ticketId: string): boolean {
    return Boolean(this.opts.isTicketPaused?.(ticketId))
  }

  addActiveRouterConversations(ids: Iterable<string>): void {
    for (const id of ids) if (id) this.activeRouterConversations.add(id)
  }

  clearActiveRouterConversations(): void {
    this.activeRouterConversations.clear()
  }

  isRouterServingConversation(conversationId: string): boolean {
    return this.activeRouterConversations.has(conversationId)
  }

  /** The assistant's tapback on the owner's message (👌 😂 ❤️ …), shown on the bubble's corner. */
  react(triggerId: string, emoji: string): boolean {
    const message = this.store.db.select().from(schema.messages).where(eq(schema.messages.triggerId, triggerId)).get()
    if (!message || message.role !== 'user') return false
    this.store.db.update(schema.messages).set({ meta: { ...message.meta, tapback: emoji } }).where(eq(schema.messages.id, message.id)).run()
    this.bus.emit({ type: 'message.updated', conversationId: message.conversationId, messageId: message.id })
    return true
  }


  get workRoot() { return join(this.opts.home, 'work') }

  execution(): ExecutionSettings {
    const saved = kvGet<Partial<ExecutionSettings>>(this.store, 'settings:execution') ?? {}
    return { ...DEFAULT_EXECUTION, ...saved, sandbox: { ...DEFAULT_SANDBOX, ...(saved.sandbox ?? {}) } }
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  /** Normalizes legacy/stale attention records (AC-11a): invalid recommendations degrade to plain questions. */
  private normalizeTicket(row: Ticket): Ticket {
    if (!row.attention) return row
    const attention = { ...normalizeHumanAction(row.attention), at: row.attention.at }
    return { ...row, attention }
  }

  ticket(id: string): Ticket {
    const row = this.store.db.select().from(schema.tickets).where(eq(schema.tickets.id, id)).get()
    if (!row) throw new DomainError('missing', `没有任务 ${id}`)
    return this.normalizeTicket(row as unknown as Ticket)
  }

  tickets(filter: { open?: boolean; threadId?: string } = {}): Ticket[] {
    const where = [
      filter.open ? isNull(schema.tickets.ended) : undefined,
      filter.threadId ? eq(schema.tickets.threadId, filter.threadId) : undefined,
    ].filter(Boolean)
    return this.store.db.select().from(schema.tickets).where(and(...where as any)).orderBy(desc(schema.tickets.createdAt)).all()
      .map(row => this.normalizeTicket(row as unknown as Ticket))
  }

  /** When the owner chose 稍后处理 for a ticket's question (kept in pending lists, hidden from chat interruptions). */
  attentionDeferredAt(ticketId: string): number | null {
    const at = kvGet<number>(this.store, `attention:deferred:${ticketId}`)
    return typeof at === 'number' ? at : null
  }

  /** Hides the chat interruption for one ordinary question without cancelling the task or its version/state. */
  deferAttention(ticketId: string): void {
    const ticket = this.ticket(ticketId)
    if (ticket.ended) throw new DomainError('conflict', '任务已结束')
    if (!ticket.attention) throw new DomainError('conflict', '这个任务没有等你回答的问题')
    if (ticket.attention.kind === 'handoff') throw new DomainError('conflict', '接管请求不能稍后处理')
    const pendingApproval = this.store.db.select({ id: schema.approvals.id }).from(schema.approvals)
      .where(and(eq(schema.approvals.ticketId, ticketId), eq(schema.approvals.status, 'pending'))).get()
    if (pendingApproval) throw new DomainError('conflict', '审批请求不能稍后处理')
    kvSet(this.store, `attention:deferred:${ticketId}`, this.now())
    this.changed(ticketId)
  }

  clearAttentionDeferral(ticketId: string): void {
    if (kvGet<number>(this.store, `attention:deferred:${ticketId}`) === undefined) return
    this.store.db.delete(schema.kv).where(eq(schema.kv.key, `attention:deferred:${ticketId}`)).run()
  }

  /**
   * Answers one ticket's question (AC-11a) without swallowing any other ticket's question, handoff or approval:
   * the owner's answer becomes a normal owner message addressed to that ticket only (`replyTo`).
   */
  answerAttention(ticketId: string, input: { text?: string; option?: string }): { triggerId: string; messageId: string; deliveredTo: string[] } {
    const ticket = this.ticket(ticketId)
    if (ticket.ended) throw new DomainError('conflict', '任务已结束')
    if (!ticket.attention) throw new DomainError('conflict', '这个任务没有等你回答的问题')
    if (ticket.attention.kind === 'handoff') throw new DomainError('conflict', '浏览器接管需要在客户端接管页处理')
    if (ticket.attention.surface && detectSensitiveSurface(ticket.attention.surface).hasSensitiveInput) {
      throw new DomainError('invalid', SURFACE_SUBMIT_SECRET_FORBIDDEN_MESSAGE)
    }
    const option = input.option?.trim()
    const text = input.text?.trim()
    if (option) {
      const valid = ticket.attention.options?.includes(option) || (ticket.attention.surface ? surfaceChoiceValues(ticket.attention.surface).includes(option) : false)
      if (!valid) throw new DomainError('invalid', '这个选项不在当前问题里')
    }
    const content = option ?? text
    if (!content) throw new DomainError('invalid', '需要填写回答或选择有效选项')
    const conversationId = this.conversationOfThread(ticket.threadId)
    if (!conversationId) throw new DomainError('missing', '找不到任务所在对话')
    return this.receiveMessage(conversationId, content, { replyTo: ticket.id })
  }

  /** Tickets subscribed to a thread. */
  subscribers(threadId: string): Ticket[] {
    const ids = this.store.db.select({ id: schema.subscriptions.ticketId }).from(schema.subscriptions).where(eq(schema.subscriptions.threadId, threadId)).all().map(r => r.id)
    if (!ids.length) return []
    return this.store.db.select().from(schema.tickets).where(inArray(schema.tickets.id, ids)).orderBy(asc(schema.tickets.createdAt)).all() as unknown as Ticket[]
  }

  /** The project a task belongs to: set when it was started, else its thread's (a repository, or a side chat). Drives project memory. */
  projectOf(ticket: Ticket): string | undefined {
    return kvGet<string>(this.store, `ticket:project:${ticket.id}`) ?? this.scopeOfThread(ticket.threadId)
  }

  /**
   * Memory is bound to the project a thread belongs to (Grok Bot: "it always understands this project"): a GitHub
   * repository, or a side chat. The main conversation has no project; it sees the owner's profile and recalls broadly.
   */
  scopeOfThread(threadId: string): string | undefined {
    const gh = /^github:([\w.-]+\/[\w.-]+)#/.exec(threadId)
    if (gh) return gh[1]
    const cnv = threadId.startsWith('webchat:') ? threadId.slice('webchat:'.length) : undefined
    if (!cnv || cnv === this.mainConversation()) return undefined
    const row = this.store.db.select({ source: schema.conversations.source }).from(schema.conversations).where(eq(schema.conversations.id, cnv)).get()
    return row?.source === 'webchat' ? cnv : undefined
  }

  /** The owner's main conversation (Muse): where the assistant talks to them by default. Created on first use. */
  mainConversation(): string {
    const id = kvGet<string>(this.store, 'conversation:main')
    if (id && this.store.db.select({ id: schema.conversations.id }).from(schema.conversations).where(eq(schema.conversations.id, id)).get()) return id
    const at = this.stamp()
    const created = newId('cnv')
    this.store.db.insert(schema.conversations).values({ id: created, title: '主对话', source: 'webchat', origin: 'owner', meta: { main: true }, pinned: true, createdAt: at, updatedAt: at }).run()
    kvSet(this.store, 'conversation:main', created)
    return created
  }

  /** Whether a trigger comes from someone allowed to ask for work (the owner, or an allowlisted account). */
  isOwnerTrigger(triggerId: string): boolean {
    const t = this.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()
    return Boolean(t && t.human && this.allowed(t.source, t.actor))
  }

  /**
   * Whether a trigger is the owner talking to the assistant in a chat channel (the web, a routine, the owner's own
   * account in a chat app such as Telegram): only those words may write memory directly. A comment on GitHub or an email — even the owner's — is
   * about work in a shared space; what it suggests remembering goes to the review queue.
   */
  isOwnerChat(triggerId: string): boolean {
    const t = this.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()
    if (!t || !t.human) return false
    if (t.source === 'webchat' || t.source === 'cron') return t.actor === 'owner'
    return Boolean(this.opts.sources?.isChannel?.(t.source)) && this.allowed(t.source, t.actor)
  }

  /** Whether a ticket was started for the restricted Gmail follow-up Worker (no shell/files/web/gmail writes/memory). */
  isFollowupTask(ticket: Pick<Ticket, 'mandate'>): boolean {
    return (ticket.mandate as Mandate | undefined)?.purpose === 'followup'
  }

  /** Whether a ticket came from anything other than the owner's own chat (or has no origin): its context may hold other people's words. */
  externalOrigin(ticket: Pick<Ticket, 'origin' | 'mandate'>): boolean {
    if ((ticket.mandate as Mandate | undefined)?.strength === 'proactive') return true
    const ids = ticket.origin?.triggerIds ?? []
    const rows = ids.length ? this.store.db.select({ id: schema.triggers.id }).from(schema.triggers).where(inArray(schema.triggers.id, ids)).all() : []
    return !rows.length || rows.some(r => !this.isOwnerChat(r.id))
  }

  /** Whether a trigger is a live foreground owner chat message (excludes scheduled `cron` routines). */
  isForegroundOwnerChat(triggerId: string): boolean {
    const t = this.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()
    if (!t || !t.human || t.source === 'cron') return false
    if (t.source === 'webchat') return t.actor === 'owner'
    return Boolean(this.opts.sources?.isChannel?.(t.source)) && this.allowed(t.source, t.actor)
  }

  /** Resolves which conversation a Router inbox payload belongs to, without creating mirror rows. */
  inboxItemConversation(payload: unknown): string | undefined {
    if (!payload || typeof payload !== 'object') return undefined
    const p = payload as Record<string, unknown>
    if (typeof p.conversationId === 'string' && p.conversationId) return p.conversationId
    if (typeof p.triggerId === 'string' && p.triggerId) {
      const trig = this.store.db.select({ threadId: schema.triggers.threadId }).from(schema.triggers).where(eq(schema.triggers.id, p.triggerId)).get()
      if (trig) return this.conversationOfThread(trig.threadId)
    }
    if (typeof p.ticketId === 'string' && p.ticketId) {
      const ticket = this.store.db.select().from(schema.tickets).where(eq(schema.tickets.id, p.ticketId)).get()
      if (ticket) {
        if ((ticket.mandate as { strength?: string } | null)?.strength === 'proactive') return this.mainConversation()
        return this.conversationOfThread(ticket.threadId)
      }
    }
    return undefined
  }

  /**
   * Surgically stops a single conversation: stops its open tasks, drops only its queued Router inbox items,
   * and interrupts the active Router turn only if that turn is currently serving this conversation.
   */
  stopConversation(conversationId: string, reason = '主人停止了对话'): { stoppedTickets: string[]; cancelledRouter: boolean } {
    const stoppedTickets: string[] = []
    for (const t of this.tickets({ threadId: this.threadOf(conversationId), open: true })) {
      this.stopTask(t.id, 'person', reason)
      stoppedTickets.push(t.id)
    }
    const dropped = this.runtime.discardPendingWhere(
      ROUTER_SESSION,
      item => this.inboxItemConversation(item.payload) === conversationId,
    )
    let interrupted = false
    if (this.runtime.isRunning(ROUTER_SESSION) && this.activeRouterConversations.has(conversationId)) {
      interrupted = this.runtime.interrupt(ROUTER_SESSION)
    }
    return { stoppedTickets, cancelledRouter: interrupted || dropped > 0 }
  }

  /** The web, routines, the watchdog and chat apps (Telegram, Feishu, Discord…): short replies, the owner's own words. */
  isChatSource(source: string): boolean {
    return ['webchat', 'watchdog', 'cron'].includes(source) || Boolean(this.opts.sources?.isChannel?.(source))
  }

  /** A session that has read other people's words is tainted: what it remembers goes to the owner's review queue. */
  taint(sessionId: string): void { if (!this.tainted(sessionId)) kvSet(this.store, `taint:${sessionId}`, true) }
  tainted(sessionId: string): boolean { return kvGet<boolean>(this.store, `taint:${sessionId}`) === true }

  setProject(ticketId: string, project: string): void {
    kvSet(this.store, `ticket:project:${ticketId}`, project.trim())
  }

  /** Threads a ticket is subscribed to. */
  subscribersOfTicket(ticketId: string): string[] {
    return this.store.db.select({ threadId: schema.subscriptions.threadId }).from(schema.subscriptions).where(eq(schema.subscriptions.ticketId, ticketId)).all().map(r => r.threadId)
  }

  stage(ticket: Ticket): TicketStage {
    if (ticket.ended) return 'ended'
    const activeApprovals = this.store.db.select({ status: schema.approvals.status }).from(schema.approvals)
      .where(and(eq(schema.approvals.ticketId, ticket.id), inArray(schema.approvals.status, ['pending', 'approved', 'executing']))).all()
    if (activeApprovals.some(a => a.status === 'pending')) return 'person/approve'
    // A pending credential input card is an owner ask too: surface it in 待确认 without changing TicketStage's 8 values.
    const pendingCredential = this.store.db.select({ id: schema.credentialRequests.id }).from(schema.credentialRequests)
      .where(and(eq(schema.credentialRequests.ticketId, ticket.id), eq(schema.credentialRequests.status, 'pending'))).get()
    if (pendingCredential) return 'person/approve'
    if (ticket.attention) return 'person/answer'
    const report = ticket.latestReport
    if (report && (report.status === 'blocked' || report.status === 'failed') && !this.humanInputSince(ticket.sessionId, report.at)) {
      return report.status === 'blocked' ? 'person/blocked' : 'person/failed'
    }
    const session = this.runtime.session(ticket.sessionId)
    if (session?.state === 'error' && !this.humanInputSince(ticket.sessionId, ticket.updatedAt)) return 'person/failed'
    if (session?.state === 'running') return 'working'
    if (activeApprovals.some(a => a.status === 'executing') || this.runtime.jobs.running(ticket.sessionId).length > 0) return 'working'
    if (session?.state === 'queued') return 'queued'
    if (activeApprovals.some(a => a.status === 'approved')) return 'queued'
    if (this.runtime.pending(ticket.sessionId).length > 0) return 'queued'
    return 'idle'
  }

  /** What `recall` and the cards show for a ticket. */
  describeTicket(ticket: Ticket): string {
    const reports = this.store.db.select().from(schema.reports).where(eq(schema.reports.ticketId, ticket.id)).orderBy(desc(schema.reports.at)).limit(5).all()
    const subagents = this.runtime.children(ticket.sessionId)
    const arts = this.artifacts({ ticketId: ticket.id, limit: 20 })
    return [
      `<task id="${ticket.id}" title="${ticket.title}" stage="${this.stage(ticket)}" session="${ticket.sessionId}" conversation="${this.conversationOfThread(ticket.threadId) ?? ''}" thread="${ticket.threadId}" dir="${ticket.directory}">`,
      ticket.note ? `note: ${ticket.note}` : '',
      ticket.attention ? `waiting for owner: ${ticket.attention.question}` : '',
      ticket.ended ? `ended: ${ticket.ended.outcome} by ${ticket.ended.by}${ticket.ended.reason ? ` (${ticket.ended.reason})` : ''}` : '',
      `origin triggers: ${ticket.origin.triggerIds.join(', ')}`,
      subagents.length ? `subagents: ${subagents.join(', ')}` : '',
      arts.length ? `artifacts: ${arts.map(a => `${a.id} (${a.name})`).join(', ')}` : '',
      ...reports.map(r => `report ${new Date(r.at).toISOString()} ${r.status}: ${clip(r.summary, 600)}`),
      '</task>',
    ].filter(Boolean).join('\n')
  }

  // ── Threads and their conversations ────────────────────────────────────────

  /** The thread a conversation shows: its own web chat thread, or the external thread it mirrors. */
  threadOf(conversationId: string): string {
    const row = this.store.db.select({ threadId: schema.conversations.threadId }).from(schema.conversations).where(eq(schema.conversations.id, conversationId)).get()
    if (!row) throw new DomainError('missing', `没有对话 ${conversationId}`)
    return row.threadId ?? webchatThread(conversationId)
  }

  /** The conversation that shows a thread, if any. */
  conversationOfThread(threadId: string): string | undefined {
    if (threadId.startsWith('webchat:')) return threadId.slice('webchat:'.length)
    return this.store.db.select({ id: schema.conversations.id }).from(schema.conversations).where(eq(schema.conversations.threadId, threadId)).get()?.id
  }

  ensureThread(conversationId: string): string {
    const id = this.threadOf(conversationId)
    this.store.db.insert(schema.threads).values({ id, source: sourceOfThread(id), ref: conversationId, createdAt: this.now() }).onConflictDoNothing().run()
    return id
  }

  /** Opens (once) the web conversation that mirrors an external thread, so the owner sees it beside their own topics. */
  mirrorConversation(threadId: string, info: { title: string; url?: string; meta?: Record<string, unknown> }): string {
    const existing = this.conversationOfThread(threadId)
    if (existing) return existing
    const id = newId('cnv')
    const at = this.stamp()
    this.store.db.insert(schema.conversations).values({ id, title: info.title.slice(0, 80), source: sourceOfThread(threadId), threadId, origin: 'agent',
      meta: { ...(info.meta ?? {}), ...(info.url ? { url: info.url } : {}) }, createdAt: at, updatedAt: at }).run()
    this.store.afterCommit(() => this.bus.emit({ type: 'conversation.updated', conversationId: id }))
    return id
  }

  /** Opens a conversation on the agent's initiative (a notification, a routine's results). */
  openConversation(title: string, opts: { source?: string; meta?: Record<string, unknown> } = {}): string {
    const id = newId('cnv')
    const at = this.stamp()
    this.store.db.insert(schema.conversations).values({ id, title: title.slice(0, 80), source: opts.source ?? 'webchat', origin: 'agent', meta: opts.meta ?? {}, createdAt: at, updatedAt: at }).run()
    this.store.afterCommit(() => this.bus.emit({ type: 'conversation.updated', conversationId: id }))
    return id
  }

  private allowed(source: string, actor: string): boolean {
    if (source === 'webchat' || source === 'cron') return actor === 'owner'
    return this.opts.sources?.allowed(source, actor) ?? false
  }

  // ── Source: any external source ────────────────────────────────────────────

  /**
   * One event from a source (dsh-superagent's Intake, for one owner):
   * - it reaches every task subscribed to its thread (fan-out, no authority granted); an allowed person's message resumes
   *   an ended task that the owner did not stop, bots and CI never do;
   * - if no task took it and an allowed person addressed the agent, it goes to the router as a request;
   * - anything else is recorded and ignored.
   */
  receive(t: IncomingTrigger): { status: 'stored' | 'duplicate'; deliveredTo: string[]; routed: boolean } {
    return this.store.atomic(() => {
      if (this.store.db.select({ id: schema.triggers.id }).from(schema.triggers).where(eq(schema.triggers.id, t.id)).get()) {
        return { status: 'duplicate' as const, deliveredTo: [], routed: false }
      }
      this.store.db.insert(schema.threads).values({ id: t.threadId, source: t.source, ref: t.threadId, meta: { ...(t.thread.meta ?? {}), title: t.thread.title, ...(t.thread.url ? { url: t.thread.url } : {}) }, createdAt: this.now() }).onConflictDoNothing().run()
      const files = t.attachments ?? []
      const text = `${t.text || (files.length ? '（发来了附件）' : '')}${listAttachments(files)}`
      this.store.db.insert(schema.triggers).values({ id: t.id, threadId: t.threadId, source: t.source, actor: t.actor, human: t.human, text,
        meta: { ...(t.meta ?? {}), ...(t.url ? { url: t.url } : {}), addressed: t.addressed, ...(files.length ? { attachments: files.map(f => f.id) } : {}) }, at: t.at }).run()
      // Lightweight clue for bound Gmail follow-ups: no body, no subscription, just the thread identity.
      this.store.afterCommit(() => this.bus.emit({ type: 'trigger.stored', triggerId: t.id, source: t.source, threadId: t.threadId }))
      const allowed = t.human && this.allowed(t.source, t.actor)
      // A web chat thread (a routine speaking in the main conversation) has no fan-out: the router decides.
      const targets = t.threadId.startsWith('webchat:') ? [] : this.subscribers(t.threadId).filter(ticket =>
        ticket.ended?.by !== 'person' && (!ticket.ended || allowed) && (t.source === 'webchat' || !this.isTicketPaused(ticket.id)))
      const explicit = allowed && t.addressed
      if (!targets.length && !explicit) {
        const ignored = !t.human ? 'bot' : !allowed ? 'not_allowed' : 'not_addressed'
        const skip = this.opts.screen ? fastPath(proactiveSettings(this.store), t) : 'no_screener'
        this.setDisposition(t.id, { ignored, ...(skip ? { fastPath: skip } : { screening: true }) })
        if (!skip) this.opts.screen!(t.id)
        return { status: 'stored' as const, deliveredTo: [], routed: false }
      }
      const conversationId = this.mirrorConversation(t.threadId, t.thread)
      const messageId = newId('msg')
      this.store.db.insert(schema.messages).values({ id: messageId, conversationId, role: 'user', content: t.text, triggerId: t.id,
        meta: { source: t.source, actor: t.actor, human: t.human, ...(t.url ? { url: t.url } : {}),
          ...(files.length ? { attachments: files.map(({ id, name, mime, size }) => ({ id, name, mime, size })) } : {}) }, createdAt: this.stamp() }).run()
      if (files.length) this.store.db.update(schema.uploads).set({ messageId, conversationId }).where(inArray(schema.uploads.id, files.map(f => f.id))).run()
      this.store.db.update(schema.conversations).set({ updatedAt: this.now() }).where(eq(schema.conversations.id, conversationId)).run()
      this.store.afterCommit(() => this.bus.emit({ type: 'message.created', conversationId, messageId }))
      if (targets.length) {
        for (const ticket of targets) this.deliver(ticket, t.id, allowed)
        this.setDisposition(t.id, { deliveredTo: targets.map(x => x.id) })
        if (allowed) this.runtime.push(ROUTER_SESSION, { type: 'followup', triggerId: t.id, ticketIds: targets.map(x => x.id) }, { wake: false })
        return { status: 'stored' as const, deliveredTo: targets.map(x => x.id), routed: false }
      }
      this.runtime.push(ROUTER_SESSION, { type: 'trigger', triggerId: t.id }, { human: true })
      return { status: 'stored' as const, deliveredTo: [], routed: true }
    })
  }

  /** A followed thread closed (a pull request merged or closed): tasks that opened it end once none of their own threads is open. */
  threadClosed(threadId: string, outcome: 'merged' | 'closed'): void {
    const at = this.now()
    const affected: string[] = []
    this.store.atomic(() => {
      this.store.db.update(schema.subscriptions).set({ closed: { at, outcome } }).where(and(eq(schema.subscriptions.threadId, threadId), eq(schema.subscriptions.kind, 'own'))).run()
      for (const ticket of this.subscribers(threadId)) {
        if (ticket.ended) continue
        const own = this.store.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.ticketId, ticket.id), eq(schema.subscriptions.kind, 'own'))).all()
        // The ticket's origin thread does not count: only threads it opened (its pull requests).
        const opened = own.filter(s => s.threadId !== ticket.threadId)
        if (!opened.length || opened.some(s => !s.closed)) continue
        this.end(ticket, { at, by: 'system', outcome })
        this.runtime.push(ROUTER_SESSION, { type: 'ticket-ended', ticketId: ticket.id, outcome, by: 'system' }, { wake: false })
        affected.push(ticket.id)
      }
    })
    for (const id of affected) this.changed(id)
  }

  /** A task follows another thread: one it opened (`own`, e.g. its pull request) or one it reads for context. */
  follow(ticketId: string, threadId: string, kind: 'own' | 'context', info?: { title: string; url?: string; meta?: Record<string, unknown> }): void {
    const ticket = this.ticket(ticketId)
    this.store.atomic(() => {
      this.store.db.insert(schema.threads).values({ id: threadId, source: sourceOfThread(threadId), ref: threadId, meta: info ? { ...(info.meta ?? {}), title: info.title, ...(info.url ? { url: info.url } : {}) } : {}, createdAt: this.now() }).onConflictDoNothing().run()
      this.store.db.insert(schema.subscriptions).values({ ticketId: ticket.id, threadId, kind, createdAt: this.now() })
        .onConflictDoUpdate({ target: [schema.subscriptions.ticketId, schema.subscriptions.threadId], set: { kind, closed: null } }).run()
    })
    this.changed(ticketId)
  }

  /** A task stops following a thread it no longer needs; its origin thread stays. */
  unfollow(ticketId: string, threadId: string): void {
    const ticket = this.ticket(ticketId)
    if (threadId === ticket.threadId) throw new DomainError('invalid', '不能取消订阅任务自己的来源线程')
    this.store.db.delete(schema.subscriptions).where(and(eq(schema.subscriptions.ticketId, ticketId), eq(schema.subscriptions.threadId, threadId))).run()
    this.changed(ticketId)
  }

  /** Threads a task follows, with what a source needs to poll them. */
  followed(): { threadId: string; ticketId: string; kind: string; closed: unknown; meta: Record<string, unknown> }[] {
    return this.store.sqlite.prepare(`SELECT s.thread_id AS threadId, s.ticket_id AS ticketId, s.kind, s.closed, t.meta FROM subscriptions s
      JOIN threads t ON t.id = s.thread_id JOIN tickets k ON k.id = s.ticket_id
      WHERE (k.ended IS NULL OR k.updated_at > ?) AND json_extract(coalesce(k.ended, '{}'), '$.by') IS NOT 'person'`)
      .all(this.now() - 14 * 86_400_000).map((r: any) => ({ ...r, closed: r.closed ? JSON.parse(r.closed) : null, meta: JSON.parse(r.meta) }))
  }

  // ── Source: web chat ───────────────────────────────────────────────────────

  /**
   * The owner wrote in a conversation. Fast path: a message aimed at one task (`replyTo`, or the conversation's only open
   * task) goes straight to that task's worker, and the router only gets a follow-up notice. Everything else goes to the router.
   */
  receiveMessage(conversationId: string, text: string, opts: { replyTo?: string; attachments?: Attachment[]; quote?: { messageId: string; text: string }; device?: SendingDevice } = {}) {
    return this.store.atomic(() => {
      const threadId = this.ensureThread(conversationId)
      const at = this.now()
      const triggerId = newId('trg')
      const files = opts.attachments ?? []
      // The agent reads the attachments by path (the file tools reach the uploads folder); the chat shows them as chips.
      const quoted = opts.quote ? `> ${clip(opts.quote.text, 400).replace(/\n/g, '\n> ')}\n\n` : ''
      const listed = listAttachments(files)
      const triggerText = `${quoted}${text || (files.length ? '（发来了附件）' : '')}${listed}`
        + (opts.device ? deviceNote(opts.device) : '')
      this.store.db.insert(schema.triggers).values({ id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: triggerText, at,
        meta: files.length || opts.quote || opts.device ? { ...(files.length ? { attachments: files.map(f => f.id) } : {}), ...(opts.quote ? { quote: opts.quote.messageId } : {}),
          ...(opts.device ? { device: opts.device } : {}) } : {} }).run()
      const messageAt = this.stamp()
      const messageId = newId('msg')
      const meta: Record<string, unknown> = { source: 'webchat' }
      if (files.length) meta.attachments = files.map(({ id, name, mime, size }) => ({ id, name, mime, size }))
      if (opts.quote) meta.quote = opts.quote
      if (opts.device) meta.device = opts.device
      this.store.db.insert(schema.messages).values({ id: messageId, conversationId, role: 'user', content: text, triggerId, meta, createdAt: messageAt }).run()
      if (files.length) this.store.db.update(schema.uploads).set({ messageId, conversationId }).where(inArray(schema.uploads.id, files.map(f => f.id))).run()
      this.store.db.update(schema.conversations).set({ updatedAt: at }).where(eq(schema.conversations.id, conversationId)).run()

      // The watchdog's own conversation talks to the watchdog, not the router.
      const source = this.store.db.select({ source: schema.conversations.source }).from(schema.conversations).where(eq(schema.conversations.id, conversationId)).get()?.source
      if (source === 'watchdog') {
        this.runtime.push('ses_watchdog', { type: 'owner', text, triggerId }, { human: true })
        this.store.afterCommit(() => this.bus.emit({ type: 'message.created', conversationId, messageId }))
        return { triggerId, messageId, deliveredTo: [] as string[] }
      }
      const subscribed = this.subscribers(threadId)
      let targets: Ticket[] = []
      if (opts.replyTo) {
        const t = subscribed.find(s => s.id === opts.replyTo)
        if (!t) throw new DomainError('invalid', `任务 ${opts.replyTo} 不属于这个对话`)
        if (t.ended?.by === 'person') throw new DomainError('conflict', '这个任务已被你停止；要继续请发起新任务')
        targets = [t]
      } else if (conversationId !== this.mainConversation()) {
        // The main conversation is one long chat about many things (Muse): the router keeps it coherent, so there is
        // no shortcut to "the" open task there. A side chat is one topic, so its single open task gets the message.
        const open = subscribed.filter(t => !t.ended)
        if (open.length === 1) targets = open
      }

      if (targets.length) {
        for (const t of targets) this.deliver(t, triggerId, true)
        this.setDisposition(triggerId, { deliveredTo: targets.map(t => t.id) })
        this.runtime.push(ROUTER_SESSION, { type: 'followup', triggerId, ticketIds: targets.map(t => t.id) }, { wake: false })
      } else {
        this.runtime.push(ROUTER_SESSION, { type: 'trigger', triggerId }, { human: true })
      }
      this.store.afterCommit(() => this.bus.emit({ type: 'message.created', conversationId, messageId }))
      return { triggerId, messageId, deliveredTo: targets.map(t => t.id) }
    })
  }

  /**
   * 撤回: the owner takes back a message they sent in the last ten minutes. It disappears from the chat; the router (and
   * any task it went to) is told not to act on it.
   */
  recallMessage(messageId: string, opts: { edited?: boolean } = {}): void {
    const m = this.store.db.select().from(schema.messages).where(eq(schema.messages.id, messageId)).get()
    if (!m || m.role !== 'user') throw new DomainError('missing', '只能撤回你自己发的消息')
    if ((m.meta as { recalled?: boolean }).recalled) throw new DomainError('conflict', '这条已经撤回了')
    if (this.now() - m.createdAt > 10 * 60_000) throw new DomainError('conflict', '超过 10 分钟的消息不能撤回')
    this.store.atomic(() => {
      this.store.db.update(schema.messages).set({ content: '', meta: { ...(m.meta as object), recalled: true, ...(opts.edited ? { edited: true } : {}) } }).where(eq(schema.messages.id, messageId)).run()
      if (m.triggerId) {
        const trigger = this.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, m.triggerId)).get()
        const delivered = ((trigger?.disposition ?? {}) as { deliveredTo?: string[] }).deliveredTo ?? []
        for (const id of delivered) {
          try { this.runtime.push(this.ticket(id).sessionId, { type: 'note', from: 'owner', text: '主人撤回了刚才那条消息，不要按它做。' }, { wake: true }) } catch { /* gone */ }
        }
        this.runtime.push(ROUTER_SESSION, { type: 'recalled', triggerId: m.triggerId, conversationId: m.conversationId, ...(opts.edited ? { edited: true } : {}) }, { wake: !opts.edited })
      }
      this.store.afterCommit(() => this.bus.emit({ type: 'message.updated', conversationId: m.conversationId, messageId }))
    })
  }

  /** 重新回答: the owner wants another answer to one of the assistant's messages; the old one is hidden. */
  regenerate(messageId: string): void {
    const m = this.store.db.select().from(schema.messages).where(eq(schema.messages.id, messageId)).get()
    if (!m || m.role !== 'assistant') throw new DomainError('missing', '只能让它重新回答它自己的消息')
    this.store.atomic(() => {
      this.store.db.update(schema.messages).set({ meta: { ...(m.meta as object), superseded: true } }).where(eq(schema.messages.id, messageId)).run()
      this.runtime.push(ROUTER_SESSION, { type: 'regenerate', conversationId: m.conversationId, messageId, text: m.content }, { human: true })
      this.store.afterCommit(() => this.bus.emit({ type: 'message.updated', conversationId: m.conversationId, messageId }))
    })
  }

  // ── Router commands ────────────────────────────────────────────────────────

  /**
   * Posts the agent's message in a conversation. It also goes out through the source's channel (a GitHub comment) when it
   * answers a message from that source (`replyTo`) or reports on a task that came from it (`ticketId`); otherwise it stays in the web.
   */
  reply(input: { conversationId?: string; text?: string; bubbles?: string[]; ticketId?: string; replyTo?: string; callId?: string; files?: string[]; extra?: Record<string, unknown> }): string {
    const conversationId = input.conversationId ?? (input.ticketId ? this.conversationOfTicket(input.ticketId) : undefined)
    if (!conversationId) throw new DomainError('invalid', 'reply 需要 conversation_id 或 ticket_id')
    const conversation = this.store.db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId)).get()
    if (!conversation) throw new DomainError('missing', `没有对话 ${conversationId}`)
    const cleanedBubbles = input.bubbles?.length ? cleanSpokenBubbles(input.bubbles) : undefined
    const bodyText = cleanedBubbles?.length ? cleanedBubbles.join('\n') : String(input.text ?? '')
    const explicitFiles = input.files?.length ? this.resolveReplyArtifacts(conversationId, input.ticketId, input.files) : []
    if (!bodyText.trim() && !explicitFiles.length) throw new DomainError('invalid', 'reply 需要非空的 text、bubbles 或 files')
    const recent = this.store.db.select().from(schema.messages)
      .where(eq(schema.messages.conversationId, conversationId))
      .orderBy(desc(schema.messages.createdAt), desc(schema.messages.id))
      .limit(10).all()
      .filter(m => !(m.meta as { superseded?: boolean })?.superseded)
    if (input.callId) {
      const byCall = recent.find(m => m.role === 'assistant' && (m.meta as { callId?: string })?.callId === input.callId)
      if (byCall) return byCall.id
    }
    const last = recent[0]
    if (
      !explicitFiles.length &&
      last &&
      last.role === 'assistant' &&
      last.content.trim() === bodyText.trim() &&
      (!input.ticketId || !last.ticketId || last.ticketId === input.ticketId) &&
      this.now() - last.createdAt < 60_000
    ) {
      return last.id
    }
    const id = newId('msg')
    const at = this.stamp()
    const via = this.replySource(input.replyTo, input.ticketId)
    const threadId = conversation.threadId
    const external = via !== 'webchat' && threadId && sourceOfThread(threadId) === via && this.opts.sources?.hasChannel(via)
    const extraObj = { ...(input.extra ?? {}) }
    if (!extraObj.surface && input.ticketId) {
      try {
        const pendingSurface = this.ticket(input.ticketId).attention?.surface
        if (pendingSurface && pendingSurface.status !== 'submitted' && !detectSensitiveSurface(pendingSurface).hasSensitiveInput) {
          extraObj.surface = pendingSurface
        }
      } catch { /* ticket missing */ }
    }
    if (extraObj.surface) {
      // A legacy sensitive/invalid surface must never break the text reply or be persisted.
      if (detectSensitiveSurface(extraObj.surface as NuonuoSurface).hasSensitiveInput) {
        delete extraObj.surface
      } else {
        try { extraObj.surface = validateSurface(extraObj.surface) } catch (error) {
          if (error instanceof SurfaceValidationError) delete extraObj.surface
          else throw error
        }
      }
    }
    const surfaceForExternal = extraObj.surface as NuonuoSurface | undefined
    const rootCard = surfaceForExternal?.components.find(c => c.id === surfaceForExternal.root && c.component === 'Card')
    const externalText = external && surfaceForExternal?.interactive
      ? `${bodyText}\n\n（附交互卡片${rootCard && 'title' in rootCard ? `「${rootCard.title}」` : ''}，可在糯糯客户端直接点选，或直接文字回复你的选择。）`
      : bodyText
    this.store.atomic(() => {
      const delivery = this.takeDelivery(conversation.threadId ?? webchatThread(conversationId), input.ticketId)
      const seenFileIds = new Set<string>()
      const attachedFiles: { id: string; name: string; mime: string; size: number }[] = []
      for (const f of [...(delivery?.files ?? []), ...explicitFiles]) {
        if (!seenFileIds.has(f.id)) {
          seenFileIds.add(f.id)
          attachedFiles.push({ id: f.id, name: f.name, mime: mimeOfFileName(f.name), size: f.size })
        }
      }
      this.store.db.insert(schema.messages).values({ id, conversationId, role: 'assistant', content: bodyText,
        ticketId: input.ticketId ?? delivery?.ticketId ?? null,
        meta: {
          ...extraObj,
          ...(attachedFiles.length ? { attachments: attachedFiles } : {}),
          ...(cleanedBubbles && cleanedBubbles.length > 1 ? { bubbles: cleanedBubbles } : {}),
          ...(input.callId ? { callId: input.callId } : {}),
          ...(external ? { via, delivery: 'pending' } : {}),
          ...(delivery ? { result: delivery } : {}),
        }, createdAt: at }).run()
      this.store.db.update(schema.conversations).set({ updatedAt: at }).where(eq(schema.conversations.id, conversationId)).run()
      if (input.replyTo) this.setDisposition(input.replyTo, { answered: id })
      if (external) this.opts.sources!.send({ messageId: id, source: via, threadId: threadId!, text: externalText, ...(input.ticketId ? { ticketId: input.ticketId } : {}) })
    })
    this.bus.emit({ type: 'message.created', conversationId, messageId: id })
    return id
  }

  /** Updates an already-emitted assistant reply with the full bubble list after streaming Voice finishes Bubble #2/#3. */
  updateReplyBubbles(messageId: string, bubbles: string[]): void {
    const cleaned = cleanSpokenBubbles(bubbles)
    if (!cleaned.length) return
    const row = this.store.db.select().from(schema.messages).where(eq(schema.messages.id, messageId)).get()
    if (!row || row.role !== 'assistant') return
    const content = cleaned.join('\n')
    const oldMeta = (row.meta ?? {}) as Record<string, unknown>
    const nextMeta: Record<string, unknown> = { ...oldMeta }
    if (cleaned.length > 1) nextMeta.bubbles = cleaned
    else delete nextMeta.bubbles
    const at = this.stamp()
    this.store.atomic(() => {
      this.store.db.update(schema.messages).set({ content, meta: nextMeta }).where(eq(schema.messages.id, messageId)).run()
      this.store.db.update(schema.conversations).set({ updatedAt: at }).where(eq(schema.conversations.id, row.conversationId)).run()
    })
    this.bus.emit({ type: 'message.updated', conversationId: row.conversationId, messageId })
  }

  /**
   * Atomically resolves an interactive Surface once (`pending` -> `submitted`), freezes its snapshot across all
   * clients over SSE, and routes the structured values straight to the waiting Worker (if bound to a ticket) or Router.
   */
  submitSurfaceAction(
    surfaceId: string,
    input: { actionId: string; values?: Record<string, unknown>; device?: SendingDevice },
  ): { surface: NuonuoSurface; messageIds: string[]; conversationId?: string; ticketId?: string; deliveredTo: string[] } {
    const matchingMessages = this.store.db.select().from(schema.messages)
      .where(sql`json_extract(${schema.messages.meta}, '$.surface.surfaceId') = ${surfaceId}`)
      .all()
    const matchingTickets = this.store.db.select().from(schema.tickets)
      .where(sql`json_extract(${schema.tickets.attention}, '$.surface.surfaceId') = ${surfaceId}`).all() as unknown as Ticket[]
    const baseSurface = (matchingMessages[0]?.meta as { surface?: NuonuoSurface } | undefined)?.surface
      ?? matchingTickets[0]?.attention?.surface
    if (!baseSurface) throw new DomainError('missing', `找不到卡片 ${surfaceId}`)
    if (baseSurface.status === 'submitted') throw new DomainError('conflict', '这张卡片已经提交过了')
    // Hard gate before any write: ordinary surfaces never accept secrets (never echoes submitted values).
    if (detectSensitiveSurface(baseSurface, input.values).hasSensitiveInput) {
      throw new DomainError('invalid', SURFACE_SUBMIT_SECRET_FORBIDDEN_MESSAGE)
    }

    let resolvedInfo: ReturnType<typeof summarizeSurfaceResolution>
    try {
      resolvedInfo = summarizeSurfaceResolution(baseSurface, input.actionId, input.values ?? {})
    } catch (error) {
      if (error instanceof SurfaceValidationError) throw new DomainError('invalid', error.message)
      throw error
    }

    const at = this.now()
    const resolvedSurface: NuonuoSurface = {
      ...baseSurface,
      dataModel: resolvedInfo.mergedDataModel,
      status: 'submitted',
      resolution: {
        actionId: input.actionId,
        label: resolvedInfo.label,
        values: resolvedInfo.sanitizedValues,
        summary: resolvedInfo.summary,
        at,
      },
    }

    return this.store.atomic(() => {
      for (const m of matchingMessages) {
        const nextMeta = { ...(m.meta as Record<string, unknown>), surface: resolvedSurface }
        this.store.db.update(schema.messages).set({ meta: nextMeta }).where(eq(schema.messages.id, m.id)).run()
        this.store.afterCommit(() => this.bus.emit({ type: 'message.updated', conversationId: m.conversationId, messageId: m.id }))
      }

      const linkedTicketId = matchingTickets[0]?.id ?? matchingMessages.find(m => m.ticketId)?.ticketId ?? undefined
      let targetTicket: Ticket | undefined
      if (linkedTicketId) {
        try {
          const t = this.ticket(linkedTicketId)
          if (t.ended?.by !== 'person') targetTicket = t
        } catch { /* gone */ }
      }
      for (const t of matchingTickets) {
        this.store.db.update(schema.tickets).set({ attention: null, updatedAt: at }).where(eq(schema.tickets.id, t.id)).run()
        this.clearAttentionDeferral(t.id)
        this.store.afterCommit(() => this.changed(t.id))
      }

      const conversationId = matchingMessages[0]?.conversationId
        ?? (targetTicket ? this.conversationOfThread(targetTicket.threadId) : undefined)
      const threadId = conversationId
        ? this.ensureThread(conversationId)
        : (targetTicket?.threadId ?? webchatThread(this.mainConversation()))
      const triggerId = newId('trg')
      const triggerText = [
        resolvedInfo.summary,
        `<surface_action surface_id="${surfaceId}" action_id="${input.actionId}" label="${resolvedInfo.label.replace(/"/g, "'")}">`,
        JSON.stringify(resolvedInfo.sanitizedValues),
        '</surface_action>',
      ].join('\n')

      this.store.db.insert(schema.triggers).values({
        id: triggerId,
        threadId,
        source: 'webchat',
        actor: 'owner',
        human: true,
        text: triggerText,
        at,
        meta: {
          surfaceId,
          actionId: input.actionId,
          values: resolvedInfo.sanitizedValues,
          ...(input.device ? { device: input.device } : {}),
        },
      }).run()

      if (conversationId) {
        this.store.db.update(schema.conversations).set({ updatedAt: at }).where(eq(schema.conversations.id, conversationId)).run()
      }

      const deliveredTo: string[] = []
      if (targetTicket) {
        this.deliver(targetTicket, triggerId, true)
        this.setDisposition(triggerId, { deliveredTo: [targetTicket.id] })
        this.runtime.push(ROUTER_SESSION, { type: 'followup', triggerId, ticketIds: [targetTicket.id] }, { wake: false })
        deliveredTo.push(targetTicket.id)
      } else {
        this.runtime.push(ROUTER_SESSION, { type: 'trigger', triggerId }, { human: true })
      }

      return {
        surface: resolvedSurface,
        messageIds: matchingMessages.map(m => m.id),
        ...(conversationId ? { conversationId } : {}),
        ...(targetTicket ? { ticketId: targetTicket.id } : {}),
        deliveredTo,
      }
    })
  }

  /** The conversation that shows a task; a silent task's thread gets its mirror conversation when it first has something to say. */
  conversationOfTicket(ticketId: string): string {
    const ticket = this.ticket(ticketId)
    // What the assistant noticed on its own is told in the main conversation, like a person mentioning it (Muse).
    if ((ticket.mandate as Mandate).strength === 'proactive') return this.mainConversation()
    const existing = this.conversationOfThread(ticket.threadId)
    if (existing) return existing
    const thread = this.store.db.select().from(schema.threads).where(eq(schema.threads.id, ticket.threadId)).get()
    const meta = (thread?.meta ?? {}) as { title?: string; url?: string }
    return this.mirrorConversation(ticket.threadId, { title: meta.title ?? ticket.title, ...(meta.url ? { url: meta.url } : {}), meta: thread?.meta as Record<string, unknown> ?? {} })
  }

  private isDeliverable(t: Ticket): boolean {
    return Boolean(
      t.latestReport && (
        t.latestReport.status === 'ready' ||
        (['blocked', 'failed'].includes(t.latestReport.status) && t.latestReport.files?.length)
      ),
    )
  }

  /** Recently finished (or file-producing) tasks in a conversation whose latest report has not yet been delivered. */
  undeliveredTickets(conversationId: string): Ticket[] {
    const threadId = this.threadOf(conversationId)
    return this.subscribers(threadId).filter(
      t => this.isDeliverable(t)
        && this.now() - t.latestReport!.at < 10 * 60_000
        && kvGet<number>(this.store, `ticket:delivered:${t.id}`) !== t.latestReport!.at,
    )
  }

  /**
   * The finished result an agent message carries, once: the task's last `ready` report and its files. Without an explicit
   * task, a message in the conversation picks up the one task that finished there in the last minutes and was not delivered.
   */
  private takeDelivery(threadId: string, ticketId?: string): Delivery | undefined {
    // A finished result, or partial work (blocked / failed) that already produced files.
    const candidates = ticketId ? [this.ticket(ticketId)]
      : this.subscribers(threadId).filter(t => this.isDeliverable(t) && this.now() - t.latestReport!.at < 10 * 60_000)
    const fresh = candidates.filter(t => this.isDeliverable(t) && kvGet<number>(this.store, `ticket:delivered:${t.id}`) !== t.latestReport!.at)
    if (fresh.length !== 1) return undefined
    const t = fresh[0]!
    const report = t.latestReport!
    kvSet(this.store, `ticket:delivered:${t.id}`, report.at)
    const files = report.files?.length ? this.artifacts({ ticketId: t.id }).filter(a => report.files!.includes(a.path)) : []
    return { ticketId: t.id, title: t.title, summary: report.summary, files: files.map(f => ({ id: f.id, name: f.name, size: f.size })) }
  }

  // ── Deliverables ───────────────────────────────────────────────────────────

  artifacts(filter: { ticketId?: string; limit?: number } = {}) {
    const q = this.store.db.select().from(schema.artifacts)
    return (filter.ticketId ? q.where(eq(schema.artifacts.ticketId, filter.ticketId)) : q).orderBy(desc(schema.artifacts.createdAt)).limit(filter.limit ?? 500).all()
  }

  artifact(id: string) {
    const row = this.store.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, id)).get()
    if (!row) throw new DomainError('missing', `没有文件 ${id}`)
    const ticket = this.ticket(row.ticketId)
    const root = realish(ticket.directory)
    let real: string
    try { real = realpathSync(resolve(ticket.directory, row.path)) } catch { throw new DomainError('missing', `没有文件 ${id}`) }
    if (real !== root && !real.startsWith(root + sep)) throw new DomainError('forbidden', '文件不在任务的工作目录内')
    try { if (!statSync(real).isFile()) throw new DomainError('missing', `没有文件 ${id}`) } catch (error) {
      if (error instanceof DomainError) throw error
      throw new DomainError('missing', `没有文件 ${id}`)
    }
    return { ...row, absolute: real }
  }

  /** Resolves explicit artifact IDs (`art_…`) or deliverable file paths/names from the task or conversation's recent tasks. */
  private resolveReplyArtifacts(conversationId: string, ticketId: string | undefined, refs: string[]): { id: string; name: string; size: number }[] {
    const out: { id: string; name: string; size: number }[] = []
    const seen = new Set<string>()
    const candidateTickets: string[] = []
    if (ticketId) candidateTickets.push(ticketId)
    const threadId = this.threadOf(conversationId)
    for (const t of [...this.tickets({ threadId }), ...this.subscribers(threadId)]) {
      if (!candidateTickets.includes(t.id)) candidateTickets.push(t.id)
    }
    const scopedArtifacts = candidateTickets.flatMap(tid => this.artifacts({ ticketId: tid }))

    for (const raw of refs) {
      const ref = raw.trim()
      if (!ref) continue
      let row = ref.startsWith('art_')
        ? this.store.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, ref)).get()
        : undefined
      if (!row) {
        row = scopedArtifacts.find(a => a.path === ref || a.name === ref)
      }
      if (!row || seen.has(row.id)) continue
      try {
        this.artifact(row.id) // Checks the resolved path and file type before attaching.
        seen.add(row.id)
        out.push({ id: row.id, name: row.name, size: row.size })
      } catch {
        /* ignore missing ticket or file */
      }
    }
    return out
  }

  /** Registers files a worker delivers; paths must be files inside its working directory. Returns the accepted relative paths. */
  private registerFiles(ticket: Ticket, files: string[]): { accepted: string[]; rejected: string[] } {
    const accepted: string[] = []
    const rejected: string[] = []
    const root = realish(ticket.directory)
    for (const f of files) {
      const abs = isAbsolute(f) ? resolve(f) : resolve(ticket.directory, f)
      let real: string
      try { real = realpathSync(abs) } catch { rejected.push(f); continue }
      const rel = relative(root, real)
      let size = -1
      try { const st = statSync(real); if (st.isFile()) size = st.size } catch { /* missing */ }
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || size < 0) { rejected.push(f); continue }
      this.store.db.insert(schema.artifacts).values({ id: newId('art'), ticketId: ticket.id, path: rel, name: basename(rel), size, createdAt: this.now() })
        .onConflictDoUpdate({ target: [schema.artifacts.ticketId, schema.artifacts.path], set: { size, createdAt: this.now() } }).run()
      accepted.push(rel)
    }
    return { accepted, rejected }
  }

  /** The source a reply goes out through: the answered message's, or the task's origin (silent work stays in the web). */
  replySource(replyTo?: string, ticketId?: string): string {
    if (replyTo) {
      const t = this.store.db.select({ source: schema.triggers.source }).from(schema.triggers).where(eq(schema.triggers.id, replyTo)).get()
      if (t) return t.source
    }
    if (ticketId) {
      const ticket = this.store.db.select().from(schema.tickets).where(eq(schema.tickets.id, ticketId)).get()
      if ((ticket?.mandate as Mandate | undefined)?.strength === 'proactive') return 'webchat'
      const origin = ticket && this.store.db.select({ source: schema.triggers.source }).from(schema.triggers).where(eq(schema.triggers.id, (ticket.origin as { triggerIds: string[] }).triggerIds[0]!)).get()
      if (origin) return origin.source
    }
    return 'webchat'
  }

  /** Marks the delivery of a message that went out through a source channel. */
  delivered(messageId: string, result: { ok: true; url?: string } | { ok: false; error: string; final?: boolean }): void {
    const row = this.store.db.select().from(schema.messages).where(eq(schema.messages.id, messageId)).get()
    if (!row) return
    const meta = result.ok ? { ...row.meta, delivery: 'sent', ...(result.url ? { url: result.url } : {}) }
      : { ...row.meta, delivery: result.final ? 'dropped' : 'failing', deliveryError: result.error }
    this.store.db.update(schema.messages).set({ meta }).where(eq(schema.messages.id, messageId)).run()
    this.bus.emit({ type: 'message.created', conversationId: row.conversationId, messageId })
  }

  startTask(input: { conversationId?: string; triggerIds: string[]; title: string; name?: string; note?: string; ack?: string; directory?: string; project?: string; callId?: string; purpose?: 'followup' }): Ticket {
    const triggers = input.triggerIds.length
      ? this.store.db.select().from(schema.triggers).where(inArray(schema.triggers.id, input.triggerIds)).all() : []
    if (!triggers.length) throw new DomainError('invalid', 'start_task 需要至少一个 trigger_id')
    if (triggers.length !== input.triggerIds.length) throw new DomainError('invalid', '有 trigger_id 不存在')
    const threadId = triggers[0]!.threadId
    if (triggers.some(t => t.threadId !== threadId)) throw new DomainError('invalid', '一个任务的 trigger 必须来自同一个对话/线程')
    if (triggers.some(t => !t.human || !this.allowed(t.source, t.actor))) throw new DomainError('invalid', '只有主人（或允许的账号）的消息才能开任务')
    const conversationId = this.conversationOfThread(threadId)
    if (!conversationId) throw new DomainError('missing', '这个线程没有对应的对话')
    if (input.conversationId && input.conversationId !== conversationId) throw new DomainError('invalid', `trigger 属于对话 ${conversationId}，不是 ${input.conversationId}`)
    // Idempotent per trigger set: a retried call returns the ticket it already made.
    const existing = this.tickets({ threadId }).find(t => sameSet(t.origin.triggerIds, input.triggerIds))
    if (existing) return existing

    const id = newId('tkt')
    const name = /^[a-z0-9][a-z0-9-]{1,40}$/.test(input.name ?? '') ? `${input.name}-${id.slice(-4)}` : `task-${id.slice(-6)}`
    const directory = this.chooseDirectory(input.directory, name)
    const sessionId = `ses_${id.slice(4)}`
    const at = this.now()
    const mandate: Mandate = { by: 'owner', strength: 'explicit', triggerIds: input.triggerIds, at, ...(input.purpose === 'followup' ? { purpose: 'followup' as const } : {}) }
    this.store.atomic(() => {
      this.runtime.createSession('worker', 'worker', { id: sessionId, ticketId: id })
      this.store.db.insert(schema.tickets).values({ id, name, title: input.title.slice(0, 60), note: input.note ?? null, threadId,
        origin: { triggerIds: input.triggerIds }, mandate: mandate as any, directory, sessionId, createdAt: at, updatedAt: at }).run()
      this.store.db.insert(schema.subscriptions).values({ ticketId: id, threadId, kind: 'own', createdAt: at }).run()
      for (const t of input.triggerIds) this.setDisposition(t, { startedTicket: id })
      if (input.ack) this.reply({ conversationId, text: input.ack, ticketId: id, ...(input.callId ? { callId: input.callId } : {}) })
      if (input.project) this.setProject(id, input.project)
      this.startAssignment(id, 'start')
      this.runtime.push(sessionId, { type: 'assignment', ticketId: id, reason: 'start' }, { human: true })
    })
    mkdirSync(directory, { recursive: true })
    this.changed(id)
    return this.ticket(id)
  }

  /** Routes a message to a task it explicitly refers to; an ended task resumes unless the owner stopped it. */
  attach(input: { ticketId: string; triggerId: string; note?: string; interrupt?: boolean }): void {
    const ticket = this.ticket(input.ticketId)
    if (ticket.ended?.by === 'person') throw new DomainError('conflict', '这个任务已被主人停止，不能再附加；请用 start_task 开新任务')
    const trigger = this.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, input.triggerId)).get()
    if (!trigger) throw new DomainError('missing', `没有 ${input.triggerId}`)
    // Paused ticket: external (non-webchat) attach is skipped without writing any attachedTo disposition.
    if (this.isTicketPaused(ticket.id) && trigger.source !== 'webchat') return
    const wasRunning = !ticket.ended && this.runtime.isRunning(ticket.sessionId)
    const runningSubs = input.interrupt && !ticket.ended
      ? this.runtime.children(ticket.sessionId).filter(sub => this.runtime.isRunning(sub))
      : []
    this.store.atomic(() => {
      if (trigger.threadId !== ticket.threadId) {
        this.store.db.insert(schema.subscriptions).values({ ticketId: ticket.id, threadId: trigger.threadId, kind: 'attached', createdAt: this.now() }).onConflictDoNothing().run()
      }
      this.deliver(ticket, input.triggerId, trigger.human, input.note)
      this.setDisposition(input.triggerId, { attachedTo: ticket.id })
    })
    if (input.interrupt && !ticket.ended) {
      for (const sub of runningSubs) this.runtime.interrupt(sub)
      if (wasRunning) this.runtime.interrupt(ticket.sessionId)
    }
    this.changed(ticket.id)
  }

  stopTask(ticketId: string, by: Ended['by'], reason?: string): void {
    const ticket = this.ticket(ticketId)
    if (ticket.ended) return
    this.store.atomic(() => {
      this.end(ticket, { at: this.now(), by, outcome: 'stopped', ...(reason ? { reason } : {}) })
      this.runtime.discardPending(ticket.sessionId)
      if (by === 'person') this.runtime.push(ROUTER_SESSION, { type: 'ticket-ended', ticketId, outcome: 'stopped', by }, { wake: false })
    })
    this.runtime.cancel(ticket.sessionId)
    this.changed(ticketId)
  }

  /** The router decided an event needs nothing; the reason is kept so "why did nobody answer?" has an answer. */
  ignore(triggerIds: string[], reason: string): void {
    this.store.atomic(() => { for (const id of triggerIds) this.setDisposition(id, { ignored: 'router', reason }) })
  }

  /** Records the Slow Path's verdict on an unaddressed event; in auto mode the event goes on to the Router. */
  proactiveDecision(triggerId: string, verdict: FilterVerdict, mode: ProactiveMode | 'off'): void {
    this.store.atomic(() => {
      this.setDisposition(triggerId, { screening: false, proactive: { act: verdict.act, reason: verdict.reason, mode, at: this.now(), policy: proactiveSettings(this.store).version,
        ...(verdict.title ? { title: verdict.title } : {}), ...(verdict.goal ? { goal: verdict.goal } : {}) } })
      // As in the article's figure, an event that passes both filters is routed by the Router, which decides whether to
      // start silent work (start_silent_task) or leave it (ignore); it is not dispatched behind the Router's back.
      if (verdict.act && mode === 'auto') this.runtime.push(ROUTER_SESSION, { type: 'proactive', triggerId, reason: verdict.reason, title: verdict.title, goal: verdict.goal }, { wake: true })
    })
    this.bus.emit({ type: 'activity.updated' })
  }

  /**
   * A silent task the owner's strategy chose (speculative execution, article §3.4). It posts nothing and starts no
   * conversation; the router tells the owner only if the result is worth it.
   */
  startProactive(triggerId: string, input: { title: string; reason: string; goal?: string; byOwner?: boolean }): Ticket {
    const trigger = this.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()
    if (!trigger) throw new DomainError('missing', `没有 ${triggerId}`)
    const existing = this.tickets({ threadId: trigger.threadId }).find(t => t.origin.triggerIds.includes(triggerId))
    if (existing) return existing
    const settings = proactiveSettings(this.store)
    // Speculative work costs compute: a budget the owner sets, except when the owner asked for it from the activity page.
    if (!input.byOwner) {
      const open = Number((this.store.sqlite.prepare(`SELECT count(*) n FROM tickets WHERE ended IS NULL AND json_extract(mandate, '$.strength') = 'proactive'`).get() as { n: number }).n)
      if (open >= settings.budget.concurrent) throw new DomainError('conflict', `已有 ${settings.budget.concurrent} 件静默工作在进行（主动预算上限）`)
      const recent = Number((this.store.sqlite.prepare(`SELECT count(*) n FROM tickets WHERE created_at > ? AND json_extract(mandate, '$.strength') = 'proactive'`).get(this.now() - 86_400_000) as { n: number }).n)
      if (recent >= settings.budget.daily) throw new DomainError('conflict', `过去 24 小时已开始 ${settings.budget.daily} 件静默工作（主动预算上限）`)
    }
    const id = newId('tkt')
    const name = `auto-${id.slice(-6)}`
    const directory = join(this.workRoot, name)
    const sessionId = `ses_${id.slice(4)}`
    const at = this.now()
    const mandate: Mandate = { by: input.byOwner ? 'owner' : 'policy', strength: 'proactive', triggerIds: [triggerId], at, policy: settings.version,
      reason: input.goal ? `${input.reason}；目标：${input.goal}` : input.reason }
    this.store.atomic(() => {
      this.runtime.createSession('worker', 'worker', { id: sessionId, ticketId: id })
      this.store.db.insert(schema.tickets).values({ id, name, title: input.title.slice(0, 60), note: null, threadId: trigger.threadId,
        origin: { triggerIds: [triggerId] }, mandate: mandate as any, directory, sessionId, createdAt: at, updatedAt: at }).run()
      this.store.db.insert(schema.subscriptions).values({ ticketId: id, threadId: trigger.threadId, kind: 'own', createdAt: at }).onConflictDoNothing().run()
      this.setDisposition(triggerId, { startedTicket: id })
      this.startAssignment(id, 'start')
      this.runtime.push(sessionId, { type: 'assignment', ticketId: id, reason: 'start' })
    })
    mkdirSync(directory, { recursive: true })
    this.changed(id)
    return this.ticket(id)
  }

  /** Turning proactive work off withdraws the strategy's mandate: silent work still running stops (prototype: weakening a rule revokes acceptance). */
  revokeProactive(reason: string): string[] {
    const open = this.store.db.select().from(schema.tickets)
      .where(sql`${schema.tickets.ended} IS NULL AND json_extract(${schema.tickets.mandate}, '$.strength') = 'proactive' AND json_extract(${schema.tickets.mandate}, '$.by') = 'policy'`)
      .all() as unknown as Ticket[]
    for (const t of open) this.stopTask(t.id, 'system', reason)
    return open.map(t => t.id)
  }

  /**
   * The owner's verdict on something done unasked. "Not useful" becomes a line in the strategy (in the owner's words),
   * so the filter learns what not to bother them with.
   */
  proactiveFeedback(triggerId: string, useful: boolean): void {
    const trigger = this.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()
    if (!trigger) throw new DomainError('missing', `没有 ${triggerId}`)
    const d = trigger.disposition as { proactive?: { title?: string; reason?: string } }
    if (!d.proactive) throw new DomainError('invalid', '这不是主动处理的事件')
    this.store.atomic(() => {
      this.setDisposition(triggerId, { feedback: { useful, at: this.now() } })
      if (!useful) {
        const cur = proactiveSettings(this.store)
        const what = d.proactive!.title || clip(trigger.text.replace(/\s+/g, ' '), 40)
        saveProactiveSettings(this.store, { strategy: `${cur.strategy}\n- 不用管这类事：「${what}」（${trigger.source}，你标记过没用）` }, 'owner')
      }
    })
    this.bus.emit({ type: 'activity.updated' })
  }

  /** How much the agent asked of the owner, and how its own initiative went (last 7 days). */
  attentionStats(days = 7) {
    const since = this.now() - days * 86_400_000
    const q = (sql: string, ...args: unknown[]) => (this.store.sqlite.prepare(sql).get(...args) as { n: number }).n
    return {
      days,
      approvals: q('SELECT count(*) n FROM approvals WHERE created_at > ?', since),
      questions: q("SELECT count(*) n FROM reports WHERE at > ? AND human_action IS NOT NULL", since),
      screened: q("SELECT count(*) n FROM triggers WHERE at > ? AND json_extract(disposition, '$.proactive') IS NOT NULL", since),
      picked: q("SELECT count(*) n FROM triggers WHERE at > ? AND json_extract(disposition, '$.proactive.act') = 1", since),
      silent: q("SELECT count(*) n FROM tickets WHERE created_at > ? AND json_extract(mandate, '$.strength') = 'proactive'", since),
      told: q(`SELECT count(DISTINCT m.ticket_id) n FROM messages m JOIN tickets t ON t.id = m.ticket_id
        WHERE m.created_at > ? AND m.role = 'assistant' AND json_extract(t.mandate, '$.strength') = 'proactive'`, since),
      useful: q("SELECT count(*) n FROM triggers WHERE at > ? AND json_extract(disposition, '$.feedback.useful') = 1", since),
      useless: q("SELECT count(*) n FROM triggers WHERE at > ? AND json_extract(disposition, '$.feedback.useful') = 0", since),
    }
  }

  /** Tokens and cost a task used, its subagents included. */
  usageOf(ticketId: string): { tokens: number; costUsd: number | null } {
    const r = this.store.sqlite.prepare('SELECT coalesce(sum(input_tokens + output_tokens), 0) tokens, sum(cost_usd) cost FROM usage_ledger WHERE ref = ?').get(ticketId) as { tokens: number; cost: number | null }
    return { tokens: r.tokens, costUsd: r.cost }
  }

  note(ticketId: string, text: string): void {
    const ticket = this.ticket(ticketId)
    if (ticket.ended) throw new DomainError('conflict', '任务已结束')
    this.store.atomic(() => this.runtime.push(ticket.sessionId, { type: 'note', text }))
  }

  // ── Worker facts ───────────────────────────────────────────────────────────

  report(ticketId: string, input: { status: ReportStatus; summary: string; humanAction?: HumanAction; files?: string[] }): { rejectedFiles: string[] } {
    const ticket = this.ticket(ticketId)
    // Paused task: background late reports/results are dropped — no report row, no attention change, no Router wake.
    // A forced owner manual turn (webchat) is allowed to report normally.
    if (this.isTicketPaused(ticketId) && !this.runtime.isForced(ticket.sessionId)) return { rejectedFiles: [] }
    if (ticket.ended && ticket.ended.by === 'person') return { rejectedFiles: [] }
    if (ticket.ended && (input.status === 'ready' || input.status === 'dropped') && ticket.latestReport?.status === input.status && ticket.latestReport?.summary.trim() === input.summary.trim()) {
      return { rejectedFiles: [] }
    }
    if (input.humanAction?.surface) {
      if (detectSensitiveSurface(input.humanAction.surface).hasSensitiveInput) {
        throw new DomainError('invalid', SURFACE_SECRET_FORBIDDEN_MESSAGE)
      }
      try { validateSurface(input.humanAction.surface) } catch (error) {
        if (error instanceof SurfaceValidationError) throw new DomainError('invalid', error.message)
        throw error
      }
    }
    const at = this.now()
    const activeFollowup = hasActiveFollowup(this.store, ticketId)
    // A follow-up task with an active agreement stays open and idle while waiting; a worker that reports ready after
    // registering must not end the ticket (which would cancel the agreement).
    const status: ReportStatus = this.isFollowupTask(ticket) && activeFollowup && (input.status === 'ready' || input.status === 'dropped') ? 'waiting' : input.status
    const { accepted, rejected } = input.files?.length ? this.registerFiles(ticket, input.files) : { accepted: [], rejected: [] }
    // AC-11a: invalid/legacy recommendations are stripped here (code-level validation).
    const humanAction = input.humanAction ? normalizeHumanAction(input.humanAction) : undefined
    const report: Report = { status, summary: input.summary, ...(humanAction ? { humanAction } : {}), ...(accepted.length ? { files: accepted } : {}), at }
    this.store.atomic(() => {
      const assignment = this.currentAssignment(ticketId)
      this.store.db.insert(schema.reports).values({ ticketId, assignmentId: assignment?.id ?? null, status, summary: input.summary,
        humanAction: (humanAction ?? null) as any, at }).run()
      // A pending browser handoff is not replaced by a plain question the worker adds afterwards.
      const keepHandoff = ticket.attention?.kind === 'handoff' && humanAction && humanAction.kind !== 'handoff'
      const attention: Attention | null = humanAction && !keepHandoff ? { ...humanAction, at } : ticket.attention
      if (humanAction && !keepHandoff) this.clearAttentionDeferral(ticketId)
      this.store.db.update(schema.tickets).set({ latestReport: report as any, attention: attention as any, updatedAt: at }).where(eq(schema.tickets.id, ticketId)).run()
      const fresh = this.ticket(ticketId)
      if (status === 'ready') this.end(fresh, { at, by: 'worker', outcome: 'completed' })
      if (status === 'dropped') this.end(fresh, { at, by: 'worker', outcome: 'dropped', reason: input.summary })
      // The router speaks for results, questions and problems; progress stays on the task card.
      // A waiting report for a ticket with an active follow-up is relayed once so the owner sees the registration echo,
      // without ending the ticket (the task stays idle while waiting on the reply).
      const followupEcho = status === 'waiting' && activeFollowup
      const relay = humanAction || ['ready', 'blocked', 'failed'].includes(status) || followupEcho
      if (status !== 'progress') this.runtime.push(ROUTER_SESSION, { type: 'report', ticketId, status, summary: input.summary,
        humanAction, ...(accepted.length ? { files: accepted } : {}), ...(followupEcho ? { followup: true } : {}) }, { wake: Boolean(relay) })
    })
    this.changed(ticketId)
    return { rejectedFiles: rejected }
  }

  /** A worker returns a message that is not about its task; the router decides it as a new message. */
  handback(ticketId: string, triggerId: string, reason: string): void {
    const ticket = this.ticket(ticketId)
    if (this.isTicketPaused(ticketId) && !this.runtime.isForced(ticket.sessionId)) return
    const trigger = this.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()
    if (!trigger) throw new DomainError('missing', `没有 ${triggerId}`)
    const disposition = trigger.disposition as { handedBack?: { ticketId: string; reason: string }[] }
    if (disposition.handedBack?.some(h => h.ticketId === ticketId)) return
    this.store.atomic(() => {
      this.setDisposition(triggerId, { handedBack: [...(disposition.handedBack ?? []), { ticketId, reason }] })
      this.runtime.push(ROUTER_SESSION, { type: 'handback', ticketId: ticket.id, triggerId, reason }, { human: true })
    })
  }

  /** A worker turn ended. Without a report this turn, its last words become an implicit `waiting` (or `progress` while jobs run). */
  turnEnded(ticketId: string, info: { reported: boolean; lastText: string; runningJobs: number; cancelled: boolean; stepLimit: boolean }): void {
    const ticket = this.ticket(ticketId)
    if (ticket.ended || info.cancelled || info.reported) { this.changed(ticketId); return }
    if (info.stepLimit) { this.report(ticketId, { status: 'blocked', summary: `达到单轮步数上限仍未完成。最后的说明：${clip(info.lastText, 800) || '（无）'}` }); return }
    this.report(ticketId, { status: info.runningJobs > 0 ? 'progress' : 'waiting', summary: clip(info.lastText, 2_000) || '（本轮结束，没有说明）' })
  }

  turnFailed(ticketId: string, message: string): void {
    const ticket = this.ticket(ticketId)
    if (ticket.ended) return
    this.report(ticketId, { status: 'failed', summary: `执行出错：${message}` })
  }

  // ── People ─────────────────────────────────────────────────────────────────

  retry(ticketId: string): void {
    const ticket = this.ticket(ticketId)
    if (ticket.ended) throw new DomainError('conflict', '任务已结束')
    const stage = this.stage(ticket)
    if (!['person/blocked', 'person/failed', 'idle'].includes(stage)) throw new DomainError('conflict', `当前状态（${stage}）不需要重试`)
    this.store.atomic(() => {
      this.startAssignment(ticketId, 'retry')
      this.runtime.push(ticket.sessionId, { type: 'assignment', ticketId, reason: 'retry' }, { human: true })
    })
    this.changed(ticketId)
  }

  /** Starts a task's worker again regardless of its stage (the watchdog, for a hung turn). */
  restart(ticketId: string, reason: string): void {
    const ticket = this.ticket(ticketId)
    if (ticket.ended) throw new DomainError('conflict', '任务已结束')
    this.store.atomic(() => {
      this.startAssignment(ticketId, 'retry')
      this.runtime.push(ticket.sessionId, { type: 'assignment', ticketId, reason: 'retry', note: reason }, { human: true })
    })
    this.changed(ticketId)
  }

  /**
   * P2 resume for a paused task: if still open, wake its worker once for the current state (no backlog replay).
   * Returns cancelled for an ended ticket, already_running when a turn is active.
   */
  resumeAfterPause(ticketId: string): 'resumed' | 'already_running' | 'cancelled' {
    const ticket = this.ticket(ticketId)
    if (ticket.ended) return 'cancelled'
    if (this.runtime.isRunning(ticket.sessionId)) return 'already_running'
    this.store.atomic(() => {
      this.startAssignment(ticketId, 'resume')
      this.runtime.push(ticket.sessionId, { type: 'assignment', ticketId, reason: 'resume', note: '后台检查已恢复，请按当前状态继续（不补做暂停期间积压）。' }, { human: true })
    })
    this.changed(ticketId)
    return 'resumed'
  }

  /** Startup: tickets whose worker was mid-turn get a recovery assignment; the router gets a recovery note. */
  recoveryNote(sessionId: string, role: string): unknown {
    if (role !== 'worker') return { type: 'recovery' }
    const ticket = this.store.db.select().from(schema.tickets).where(eq(schema.tickets.sessionId, sessionId)).get()
    if (ticket && !ticket.ended) this.startAssignment(ticket.id, 'restart')
    return { type: 'assignment', ticketId: ticket?.id, reason: 'restart' }
  }

  /** Recent events with what became of them, newest first (the activity log), projected for read. */
  triggerLog(limit = 100) {
    const rows = this.store.db.select().from(schema.triggers).orderBy(desc(schema.triggers.at)).limit(limit).all()
    return rows.map(row => sanitizeTriggerForRead(row, id => this.surfaceForRead(id)))
  }

  /** Lookup a stored Surface by id across message meta, ticket attention/latest report and reports human_action. */
  surfaceForRead(surfaceId: string): NuonuoSurface | undefined {
    try {
      const message = this.store.db.select().from(schema.messages)
        .where(sql`json_extract(${schema.messages.meta}, '$.surface.surfaceId') = ${surfaceId}`).get()
      const fromMessage = (message?.meta as { surface?: NuonuoSurface } | undefined)?.surface
      if (fromMessage) return fromMessage
      const ticketAttention = this.store.db.select().from(schema.tickets)
        .where(sql`json_extract(${schema.tickets.attention}, '$.surface.surfaceId') = ${surfaceId}`).get() as unknown as Ticket | undefined
      if (ticketAttention?.attention?.surface) return ticketAttention.attention.surface
      const ticketLatest = this.store.db.select().from(schema.tickets)
        .where(sql`json_extract(${schema.tickets.latestReport}, '$.humanAction.surface.surfaceId') = ${surfaceId}`).get() as unknown as Ticket | undefined
      if (ticketLatest?.latestReport?.humanAction?.surface) return ticketLatest.latestReport.humanAction.surface
      const report = this.store.db.select().from(schema.reports)
        .where(sql`json_extract(${schema.reports.humanAction}, '$.surface.surfaceId') = ${surfaceId}`).get()
      const fromReport = (report?.humanAction as { surface?: NuonuoSurface } | null | undefined)?.surface
      if (fromReport) return fromReport
      return undefined
    } catch {
      return undefined
    }
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private deliver(ticket: Ticket, triggerId: string, human: boolean, note?: string): void {
    const triggerSource = this.store.db.select({ source: schema.triggers.source }).from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()?.source
    // Paused ticket: external/background subscriptions never reach its worker; only the owner's own webchat work is manual.
    if (this.isTicketPaused(ticket.id) && triggerSource !== 'webchat') return
    const force = triggerSource === 'webchat' && this.isTicketPaused(ticket.id)
    if (ticket.ended) {
      this.store.db.update(schema.tickets).set({ ended: null, updatedAt: this.now() }).where(eq(schema.tickets.id, ticket.id)).run()
      this.startAssignment(ticket.id, 'resume')
      this.runtime.push(ticket.sessionId, { type: 'assignment', ticketId: ticket.id, reason: 'resume' }, { human, ...(force ? { force: true } : {}) })
    }
    if (human && ticket.attention) {
      this.store.db.update(schema.tickets).set({ attention: null, updatedAt: this.now() }).where(eq(schema.tickets.id, ticket.id)).run()
      this.clearAttentionDeferral(ticket.id)
    }
    this.runtime.push(ticket.sessionId, { type: 'trigger', triggerId, ...(note ? { note } : {}) }, { human, ...(force ? { force: true } : {}) })
    this.store.afterCommit(() => this.changed(ticket.id))
  }

  /** Ends the ticket and its assignment; its background jobs are killed without waking the worker (dsh-superagent 003). */
  private end(ticket: Ticket, ended: Ended): void {
    this.store.afterCommit(() => {
      this.runtime.jobs.stopAll(ticket.sessionId)
      for (const child of this.runtime.children(ticket.sessionId)) { this.runtime.discardPending(child); this.runtime.cancel(child) }
    })
    this.store.db.update(schema.approvals).set({ status: 'expired', decidedAt: ended.at, decidedBy: 'system' })
      .where(and(eq(schema.approvals.ticketId, ticket.id), eq(schema.approvals.status, 'pending'))).run()
    this.store.db.update(schema.approvals).set({ status: 'expired' })
      .where(and(eq(schema.approvals.ticketId, ticket.id), eq(schema.approvals.status, 'approved'))).run()
    this.store.db.update(schema.tickets).set({ ended: ended as any, attention: null, updatedAt: ended.at }).where(eq(schema.tickets.id, ticket.id)).run()
    this.clearAttentionDeferral(ticket.id)
    this.store.db.update(schema.assignments).set({ status: 'ended', endedAt: ended.at, endReason: ended.outcome })
      .where(and(eq(schema.assignments.ticketId, ticket.id), eq(schema.assignments.status, 'running'))).run()
    // A stopped/ended task cancels its open follow-ups in the same transaction (version + 1, queued effect removed).
    cancelFollowupsForTicket(this.store, ticket.id, 'ticket_ended', ended.at, this.bus)
    // Pending credential input cards for a finished task expire; its unconsumed one-time tokens are dropped.
    const pendingCredentialRequests = this.store.db.select().from(schema.credentialRequests)
      .where(and(eq(schema.credentialRequests.ticketId, ticket.id), eq(schema.credentialRequests.status, 'pending'))).all()
    this.store.db.update(schema.credentialRequests)
      .set({ status: 'expired', decidedBy: 'system', resolvedAt: ended.at, resolvedSummary: '任务已结束' })
      .where(and(eq(schema.credentialRequests.ticketId, ticket.id), eq(schema.credentialRequests.status, 'pending'))).run()
    for (const request of pendingCredentialRequests) {
      this.store.afterCommit(() => this.bus.emit({
        type: 'credential.request.updated', requestId: request.id, conversationId: request.conversationId,
        ticketId: request.ticketId, status: 'expired',
      }))
    }
    this.opts.onTicketEnded?.(ticket.id, ended.at)
  }

  private startAssignment(ticketId: string, reason: 'start' | 'resume' | 'retry' | 'restart'): void {
    const at = this.now()
    this.store.db.update(schema.assignments).set({ status: 'ended', endedAt: at, endReason: `replaced:${reason}` })
      .where(and(eq(schema.assignments.ticketId, ticketId), eq(schema.assignments.status, 'running'))).run()
    this.store.db.insert(schema.assignments).values({ id: newId('asg'), ticketId, status: 'running', reason, startedAt: at }).run()
  }

  private currentAssignment(ticketId: string) {
    return this.store.db.select().from(schema.assignments).where(and(eq(schema.assignments.ticketId, ticketId), eq(schema.assignments.status, 'running'))).get()
  }

  private chooseDirectory(requested: string | undefined, name: string): string {
    if (!requested) return join(this.workRoot, name)
    // Compared after resolving symlinks: a link inside an allowed root must not lead the task outside it.
    const target = realish(resolve(requested.replace(/^~(?=$|\/)/, process.env.HOME ?? '~')))
    const roots = this.execution().workspaceRoots.map(r => realish(resolve(r.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'))))
    if (!roots.some(root => target === root || target.startsWith(root + sep))) {
      throw new DomainError('invalid', `目录 ${requested} 不在允许的工作目录内（设置 → 执行 → 允许的工作目录：${roots.join(', ') || '未设置'}）`)
    }
    return target
  }

  private humanInputSince(sessionId: string, at: number): boolean {
    return (this.store.db.select({ n: sql<number>`count(*)` }).from(schema.sessionInbox)
      .where(and(eq(schema.sessionInbox.sessionId, sessionId), eq(schema.sessionInbox.human, true), gt(schema.sessionInbox.createdAt, at))).get()?.n ?? 0) > 0
  }

  private setDisposition(triggerId: string, patch: Record<string, unknown>): void {
    const row = this.store.db.select({ d: schema.triggers.disposition }).from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()
    this.store.db.update(schema.triggers).set({ disposition: { ...(row?.d ?? {}), ...patch } }).where(eq(schema.triggers.id, triggerId)).run()
  }

  changed(ticketId: string): void {
    this.bus.emit({ type: 'ticket.updated', ticketId })
  }
}

/** The real path of `path`, or of its deepest existing ancestor joined with the rest (the directory may not exist yet). */
function realish(path: string): string {
  let existing = path
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing)
  try { return join(realpathSync(existing), relative(existing, path)) } catch { return path }
}

export const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n)}…` : text)
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x))


/** How attachments appear in the text the agent reads: it opens them by path (the file tools reach the uploads folder). */
export function listAttachments(files: Attachment[]): string {
  return files.length ? `\n\n[附件]\n${files.map(f => `- ${f.name}（${f.mime}，${formatSize(f.size)}）：${f.path}${f.transcript ? `\n  语音内容：${f.transcript}` : ''}`).join('\n')}` : ''
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}
