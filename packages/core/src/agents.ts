/** The router and worker agent definitions: tool sets (enforced by code, not prompt) and how their inbox items read. */
import { assertCredentialPageUrl, fsTools, recallTool, type FsAccess, shellTools, today, webTools, workerEnv, type AgentDefinition, type AgentRuntime, type BrowserManager, type InboxItem, type McpManager, type TurnContext } from '@nuonuo/agent-runtime'
import { schema, type Store } from '@nuonuo/db'
import { tool, type ToolSet } from 'ai'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { cleanSpokenBubbles, clip, DomainError, Engine, ROUTER_SESSION } from './engine'
import { sourceOfThread, STAGE_LABEL, type Mandate, type Ticket } from './model'
import { FOLLOWUP_WORKER_PROMPT, PROACTIVE_WORKER_PROMPT, ROUTER_PROMPT, SUBAGENT_PROMPT, WORKER_PROMPT } from './prompts'
import { LOCAL_APPS, type LocalAccess } from './access'
import type { LocalApps } from './localapps'
import type { ToolGate, ToolPolicy } from './gate'
import { calendarTools, registerCalendarExecutor, type CalendarBackend } from './calendar'
import type { Instructions } from './instructions'
import { proactiveSettings, saveProactiveSettings } from './proactive'
import type { Memory, MemoryTrust } from './memory'
import { sandboxApplies, sandboxCommand, type SandboxMount } from './sandbox'
import { spending, type GateDecision, type Reviewer } from './review'
import { credentialTargetSchema, detectSecretReadClaim, executeCredentialFetch, scrubSecrets, validateCredentialUrl, isWriteMethod, type CredentialRow, type CredentialVault } from './credentials'
import { shouldBypassVoice, VoiceRenderer } from './voice'
import { containsSecretSignal, detectSensitiveSurface, isSensitiveSurfaceBrief, projectSurfaceForRead, sanitizeHistoryMessage, sanitizeTriggerForRead, SurfaceBriefSchema, synthesizeSurface, validateSurface, type NuonuoSurface } from './surface'

const CONTEXT_MESSAGES = 10
/** Lightweight compaction threshold cap for the persistent router session so casual chats stay fast and lean. */
export const ROUTER_COMPACT_AT_TOKENS = 24_000
/** Retries of a failed router turn, the first after routerRetryMs(), then doubling. */
const ROUTER_RETRIES = 3
const routerRetryMs = () => Number(process.env.NUONUO_ROUTER_RETRY_MS) || 5_000
/** Chat channels (engine.isChatSource) keep replies short (article §4.2: ≤ 100 words); the full result stays in the work's details. */
const CHAT_LIMIT = 120
const DETAILED_LIMIT = 600
const MAX_SUBAGENTS = 4
const CJK = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g

/** Roughly words: Latin words plus CJK characters at ~1.6 per word. */
export function chatLength(text: string): number {
  const cjk = (text.match(CJK) ?? []).length
  const words = text.replace(CJK, ' ').split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length
  return Math.ceil(cjk / 1.6) + words
}

const isProactive = (t: Ticket) => (t.mandate as Mandate).strength === 'proactive'

/** Router tools that change the owner's long-lived state: only a direct owner turn may call them. */
const OWNER_ONLY_ROUTER_TOOLS = new Set([
  'update_instructions', 'update_proactive', 'set_goal', 'update_goal', 'log_goal', 'propose_skill',
  'schedule_routine', 'update_routine', 'mood_sync', 'request_credential',
])

/** Places in the app a 带你去 chip can open (hash routes of the web app). */
export const OpenLink = z.object({
  route: z.string().regex(/^(library|goals|ideas|activity|me|waiting|pane\/(activity|who|permissions)|settings\/[a-z]+(\/[\w-]+)?|c\/cnv_\w+)$/)
    .describe('library (成果), goals, ideas, activity (动态), pane/activity, pane/who (性格·灵魂·记忆), pane/permissions (folders, apps, rules), settings/<persona|routines|sources|plugins|mcp|credentials|execution|providers|roles|usage|general|notifications|voice|shortcuts|data|system>, c/<conversation id>'),
  label: z.string().min(1).max(16).describe('e.g. 打开权限, 去看日程'),
})

/** Hardcoded OS privacy grant card (safety boundary: never synthesized by a generative surface). */
export const ChatCard = z.object({
  type: z.literal('mac_permission'),
  app: z.enum(LOCAL_APPS).describe('When a task hit "macOS 还没允许访问": a card that opens System Settings at that app'),
})

/** What source plugins and routines add to the agents. */
export interface AgentExtensions {
  routerTools?(): ToolSet
  /** Extra router prompt text (for example, how routines work). */
  routerPrompt?(): string
  workerTools?(ticket: Ticket, ctx: TurnContext): ToolSet
  /** Prompt sections for a worker whose task touches a source (e.g. how to use GitHub). */
  workerPrompt?(ticket: Ticket): string | undefined
  workerEnv?(ticket: Ticket): Record<string, string>
  /** One line describing an external thread for cards (repo, number, state, url). */
  threadInfo?(threadId: string): string | undefined
  /** Review of a worker's shell command (the Reviewer). */
  gateShell?(ticket: Ticket, sessionId: string, command: string, cwd: string): Promise<{ action: 'allow' } | { action: 'block'; reason: string } | { action: 'escalate'; approvalId: string; reason: string }>
  /**
   * What one of this extension's tools does and reaches, for the permission gate (`gatedToolsExtension`). Tools
   * without a policy are not gated: reading, or work inside the task's own directory.
   */
  toolPolicy?(name: string): ToolPolicy | undefined
  /** Wraps worker shell commands for the execution tier (Docker sandbox). */
  wrapShell?(ticket: Ticket): ((command: string) => string) | undefined
  /**
   * Another default execution environment (a cloud computer): its `shell` / `job_status` / `job_stop` take those names,
   * and this machine's become `local_shell` / `local_job_status` / `local_job_stop`. Undefined keeps the local shell.
   */
  shellOverride?(ticket: Ticket, ctx: TurnContext): ToolSet | undefined
  /** Text added to every agent's system prompt (memory). */
  sharedPrompt?(role: 'router' | 'worker', ticket?: Ticket): string
  /** Context recalled for new input (memory): appended to the input it was recalled for. */
  inlineContext?(text: string, scope: string | undefined): Promise<string>
  /** Which of the owner's folders the file tools may reach (权限 → 文件夹). */
  fsAccess?(ticket: Ticket): FsAccess | undefined
  /** Optional custom Split-Phase VoiceRenderer override. */
  voice?: VoiceRenderer
}

export function registerAgents(store: Store, runtime: AgentRuntime, engine: Engine, ext: AgentExtensions = {}): { reportedThisTurn: Set<string> } {
  const reportedThisTurn = new Set<string>()
  const voiceRenderer = ext.voice ?? new VoiceRenderer(store, () => runtime.hub, id => engine.surfaceForRead(id))
  runtime.createSession('router', 'router', { id: ROUTER_SESSION })
  // Read-time projection for replayed session history (never mutates stored events): legacy surface-action wrappers
  // and their adjacent summaries are redacted before any model step sees them.
  runtime.setHistoryProjector(message => sanitizeHistoryMessage(message, id => engine.surfaceForRead(id)))

  // Extensions may share a tool across roles and turns. Only replace entries in this step's tool map.
  type Execute = NonNullable<ToolSet[string]['execute']>
  const wrapExecute = (tools: ToolSet, name: string, wrap: (run: Execute) => Execute) => {
    const t = tools[name]
    if (t?.execute) tools[name] = { ...t, execute: wrap(t.execute.bind(t)) } as typeof t
  }

  const guardTool = (tools: ToolSet, name: string, blocked: () => string | undefined) => {
    wrapExecute(tools, name, run => async (input, options) => {
      const error = blocked()
      return error ? { ok: false, error } : run(input, options)
    })
  }

  /** Restricts browser/web access for work that may read untrusted text, runs silently, or has no network. */
  const netRestricted = (ticket: Ticket, sessionId?: string): boolean =>
    engine.externalOrigin(ticket) || engine.execution().sandbox.network === 'none' || (sessionId ? engine.tainted(sessionId) : false)

  /** Whether recalling this object would bring other people's words into the session. */
  const externalRef = (ref: string): boolean => {
    if (ref.startsWith('trg_')) {
      const t = store.db.select({ id: schema.triggers.id }).from(schema.triggers).where(eq(schema.triggers.id, ref)).get()
      return Boolean(t && !engine.isOwnerChat(t.id))
    }
    if (ref.startsWith('tkt_')) {
      const t = store.db.select({ origin: schema.tickets.origin, mandate: schema.tickets.mandate }).from(schema.tickets).where(eq(schema.tickets.id, ref)).get()
      return Boolean(t && engine.externalOrigin({ origin: t.origin, mandate: t.mandate as unknown as Mandate }))
    }
    if (ref.startsWith('cnv_')) {
      const row = store.db.select().from(schema.conversations).where(eq(schema.conversations.id, ref)).get()
      if (!row) return false
      return row.origin !== 'owner' || row.source !== 'webchat' || Boolean(row.threadId && !row.threadId.startsWith('webchat:'))
    }
    if (ref.startsWith('ses_')) {
      const session = runtime.session(ref)
      if (!session) return false
      if (!session.ticketId) return true
      const t = store.db.select({ origin: schema.tickets.origin, mandate: schema.tickets.mandate }).from(schema.tickets).where(eq(schema.tickets.id, session.ticketId)).get()
      return Boolean(t && engine.externalOrigin({ origin: t.origin, mandate: t.mandate as unknown as Mandate }))
    }
    if (ref.includes(':')) {
      const rows = store.db.select({ id: schema.triggers.id }).from(schema.triggers).where(eq(schema.triggers.threadId, ref)).all()
      if (rows.length) return rows.some(r => !engine.isOwnerChat(r.id))
      const thread = store.db.select().from(schema.threads).where(eq(schema.threads.id, ref)).get()
      return Boolean(thread && thread.source !== 'webchat' && thread.source !== 'cron')
    }
    return false
  }

  /** Marks the session tainted when it recalls an object holding external words; then future memory writes wait for review. */
  const guardRecall = (tools: ToolSet, sessionId: string): ToolSet => {
    wrapExecute(tools, 'recall', run => async (input, options) => {
      try { if (externalRef(String(input?.ref ?? ''))) engine.taint(sessionId) } catch { /* lookup failure does not block recall */ }
      return run(input, options)
    })
    return tools
  }

  const conversationTitle = (id: string) => store.db.select({ t: schema.conversations.title }).from(schema.conversations).where(eq(schema.conversations.id, id)).get()?.t ?? ''

  /** Lookup a stored Surface by id (message meta or ticket attention) for read-time redaction. */
  const lookupSurface = (surfaceId: string): NuonuoSurface | undefined => engine.surfaceForRead(surfaceId)
  const sanitizeText = (text: string) => sanitizeTriggerForRead({ text }, lookupSurface).text

  /** Recent messages of a conversation as compact lines (Inline & Spill: long ones clipped, full text via recall). */
  const recent = (conversationId: string, before?: number, n = CONTEXT_MESSAGES) => {
    const rows = store.db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId))
      .orderBy(desc(schema.messages.createdAt)).limit(n + 1).all().filter(m => before === undefined || m.createdAt < before).slice(0, n).reverse()
    return rows.map(m => {
      if (m.role === 'event') return ''
      const meta = m.meta as { actor?: string; source?: string; surface?: NuonuoSurface; credentialRequestId?: string; attachments?: { id: string; name: string }[]; result?: { files?: { id: string; name: string }[] } }
      const actor = meta.actor
      const who = m.role === 'user' ? (actor && actor !== 'owner' ? `${actor} (${meta.source})` : 'owner') : 'agent'
      let cardRes = ''
      const rawSurface = meta.surface
      if (rawSurface?.resolution) {
        const detection = detectSensitiveSurface(rawSurface, rawSurface.resolution.values)
        if (detection.hasSensitiveInput) {
          const safeValues: Record<string, unknown> = {}
          for (const [key, value] of Object.entries(rawSurface.resolution.values ?? {})) {
            if (!detection.sensitiveBinds.includes(key)) safeValues[key] = value
          }
          cardRes = ` [owner submitted card: secret_redacted=true ${JSON.stringify(safeValues)}]`
        } else {
          const projected = projectSurfaceForRead(rawSurface, 'model')
          cardRes = projected.resolution ? ` [owner submitted card: ${projected.resolution.summary} ${JSON.stringify(projected.resolution.values)}]` : ''
        }
      }
      const credentialRequestId = typeof meta.credentialRequestId === 'string' ? meta.credentialRequestId : undefined
      const credentialRow = credentialRequestId
        ? store.db.select({ id: schema.credentialRequests.id, status: schema.credentialRequests.status }).from(schema.credentialRequests)
          .where(eq(schema.credentialRequests.id, credentialRequestId)).get()
        : undefined
      const credentialTag = credentialRow ? ` [credential card ${credentialRow.id}: status=${credentialRow.status}, secret_readable=false]` : ''
      const msgFiles = meta.attachments?.length ? meta.attachments : meta.result?.files
      const fileTag = msgFiles?.length ? ` [files: ${msgFiles.map(f => `${f.name} (${f.id})`).join(', ')}]` : ''
      return `  ${who}${m.triggerId ? ` (${m.triggerId})` : ''}: ${clip(sanitizeText(m.content).replace(/\s+/g, ' '), 300)}${fileTag}${cardRes}${credentialTag}`
    }).filter(Boolean).join('\n')
  }

    const tasksIn = (conversationId: string) => {
    const threadId = engine.threadOf(conversationId)
    const own = engine.tickets({ threadId })
    const subscribed = engine.subscribers(threadId).filter(t => !own.some(o => o.id === t.id))
    return [...own, ...subscribed].slice(0, 8).map(t => {
      const arts = engine.artifacts({ ticketId: t.id, limit: 8 })
      const filesSuffix = arts.length ? ` files=[${arts.map(a => `${a.name}:${a.id}`).join(', ')}]` : ''
      return `  - ${t.id} "${t.title}" ${t.ended ? `ended:${t.ended.outcome}` : engine.stage(t)}${filesSuffix}`
    }).join('\n')
  }

  const triggerCard = (triggerId: string, tag = 'message', extra = '') => {
    const trigger = store.db.select().from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()
    if (!trigger) return `<${tag} trigger_id="${triggerId}">（已不存在）</${tag}>`
    const cnv = engine.conversationOfThread(trigger.threadId) ?? ''
    const tasks = cnv ? tasksIn(cnv) : ''
    const external = trigger.source !== 'webchat'
    const url = (trigger.meta as { url?: string }).url
    const info = external ? ext.threadInfo?.(trigger.threadId) : undefined
    return [`<${tag} trigger_id="${trigger.id}" source="${trigger.source}"${external ? ` from="${trigger.actor}"` : ''} conversation_id="${cnv}" conversation="${conversationTitle(cnv)}"${external ? ` thread="${trigger.threadId}"` : ''} at="${new Date(trigger.at).toISOString()}"${url ? ` url="${url}"` : ''}${extra}>`,
      info ? `thread: ${info}` : '',
      cnv ? `recent context:\n${recent(cnv, trigger.at) || '  （新对话）'}` : '',
      tasks ? `tasks in this conversation:\n${tasks}` : '',
      `text:\n${sanitizeText(trigger.text)}`, `</${tag}>`].filter(Boolean).join('\n')
  }

  runtime.registerResolver('tkt', ref => { try { return engine.describeTicket(engine.ticket(ref)) } catch { return undefined } })
  runtime.registerResolver('trg', ref => {
    const t = store.db.select().from(schema.triggers).where(eq(schema.triggers.id, ref)).get()
    return t && `<trigger id="${t.id}" source="${t.source}" from="${t.actor}" thread="${t.threadId}" conversation="${engine.conversationOfThread(t.threadId) ?? ''}" at="${new Date(t.at).toISOString()}" disposition='${JSON.stringify(t.disposition)}'>\n${sanitizeText(t.text)}\n</trigger>`
  })
  runtime.registerResolver('cnv', (ref, page = 1) => {
    const rows = store.db.select().from(schema.messages).where(eq(schema.messages.conversationId, ref)).orderBy(asc(schema.messages.createdAt)).all()
      .filter(m => { const meta = m.meta as { recalled?: boolean; superseded?: boolean }; return m.role !== 'system' && !meta.recalled && !meta.superseded })
    if (!rows.length) return undefined
    const per = 30
    const pages = Math.ceil(rows.length / per)
    const p = Math.min(Math.max(page, 1), pages)
    // Page 1 is the most recent.
    const slice = rows.slice(Math.max(0, rows.length - p * per), rows.length - (p - 1) * per)
    return `<conversation id="${ref}" title="${conversationTitle(ref)}" page="${p}/${pages}">\n${slice.map(m =>
      m.role === 'event' ? `[task card ${m.ticketId}]` : `${m.role === 'user' ? ((m.meta as { actor?: string }).actor ?? 'owner') : 'agent'}${m.triggerId ? ` (${m.triggerId})` : ''}: ${clip(sanitizeText(m.content), 2_000)}`).join('\n')}\n</conversation>`
  })

  // Chain of recall (article §3.3): trigger → thread → task → session → another thread.
  runtime.registerResolver('thread', ref => {
    const thread = store.db.select().from(schema.threads).where(eq(schema.threads.id, ref)).get()
    if (!thread) return undefined
    const events = store.db.select().from(schema.triggers).where(eq(schema.triggers.threadId, ref)).orderBy(desc(schema.triggers.at)).limit(20).all().reverse()
    const tasks = engine.subscribers(ref)
    const meta = thread.meta as { title?: string; url?: string }
    return [`<thread id="${ref}" source="${thread.source}" title="${meta.title ?? ''}"${meta.url ? ` url="${meta.url}"` : ''} conversation="${engine.conversationOfThread(ref) ?? ''}">`,
      ext.threadInfo?.(ref) ?? '',
      tasks.length ? `work on this thread: ${tasks.map(t => `${t.id} "${t.title}" ${t.ended ? `ended:${t.ended.outcome}` : engine.stage(t)} session=${t.sessionId}`).join('; ')}` : '',
      'events (oldest first):',
      ...events.map(e => `- ${e.id} ${new Date(e.at).toISOString()} ${e.actor}${e.human ? '' : ' (bot)'}: ${clip(sanitizeText(e.text).replace(/\s+/g, ' '), 300)}`),
      '</thread>'].filter(Boolean).join('\n')
  })
  runtime.registerResolver('ses', (ref, page = 1) => {
    const session = runtime.session(ref)
    if (!session) return undefined
    const clipKeepingBlobs = (raw: string, n: number) => {
      const clipped = clip(raw, n)
      if (raw.length <= n) return clipped
      const missing = [...new Set(raw.match(/blob_[A-Za-z0-9_-]+/g) ?? [])].filter(id => !clipped.includes(id))
      return missing.length ? `${clipped} [blobs: ${missing.join(', ')}]` : clipped
    }
    const lines: string[] = []
    for (const e of runtime.events(ref)) {
      if (e.kind !== 'message') continue
      const m = e.payload
      if (typeof m.content === 'string') { lines.push(`${m.role}: ${clipKeepingBlobs(sanitizeText(m.content), 600)}`); continue }
      for (const p of m.content as any[]) {
        if (p.type === 'text' && p.text) lines.push(`${m.role}: ${clipKeepingBlobs(sanitizeText(p.text), 600)}`)
        else if (p.type === 'tool-call') lines.push(`→ ${p.toolName} ${clip(JSON.stringify(p.input), 240)}`)
        else if (p.type === 'tool-result') lines.push(`  ↳ ${clipKeepingBlobs(JSON.stringify(p.output?.value ?? p.output) ?? '', 300)}`)
      }
    }
    const per = 60
    const pages = Math.max(1, Math.ceil(lines.length / per))
    const p = Math.min(Math.max(page, 1), pages)
    // Page 1 is the most recent.
    const slice = lines.slice(Math.max(0, lines.length - p * per), lines.length - (p - 1) * per)
    return `<session id="${ref}" role="${session.role}" task="${session.ticketId ?? ''}" state="${session.state}" page="${p}/${pages}">\n${slice.join('\n')}\n</session>`
  })

  // ── Router ────────────────────────────────────────────────────────────────
  // Models sometimes answer in plain text, which nobody sees. A turn that had something to answer and ended with text but
  // no message gets one reminder carrying that text, so it is sent properly (or dropped) instead of lost.
  const SPEAKING = new Set(['reply', 'message_owner', 'start_task', 'attach', 'ignore', 'stop_task', 'start_silent_task', 'react'])
  const ANSWERABLE = new Set(['trigger', 'handback', 'report', 'approval', 'unsent'])
  let spoke = false
  let answeredOwner = false
  let answerable = false
  let reminded = false
  // The router is the single point every request passes (article §2.1), so a failed turn is retried with backoff, and
  // after the last attempt the owner is told in each conversation whose message went unanswered — never silence.
  let failures = 0
  let unanswered: string[] = []
  const turnPluginSurfaces = new Map<string, NuonuoSurface>()
  // Terminal router actions that can finish the turn in 1 step (update_my_settings intentionally excluded so step 2 replies in updated persona).
  const TERMINAL_ROUTER_TOOLS = new Set([
    'reply',
    'message_owner',
    'mood_sync',
    'react',
    'remember',
    'update_instructions',
    'update_proactive',
    'start_task',
    'start_silent_task',
    'attach',
    'stop_task',
    'note_task',
    'ignore',
  ])
  const router: AgentDefinition = {
    role: 'router',
    pool: 'router',
    maxSteps: 30,
    compactAtTokens: ROUTER_COMPACT_AT_TOKENS,
    system: () => `${ROUTER_PROMPT}${ext.routerPrompt ? `\n\n${ext.routerPrompt()}` : ''}${ext.sharedPrompt ? `\n\n${ext.sharedPrompt('router')}` : ''}\n\nToday: ${today()}`,
    selectBatch: items => {
      const isForeground = (i: InboxItem) =>
        (i.payload.type === 'trigger' && engine.isForegroundOwnerChat(String(i.payload.triggerId))) ||
        i.payload.type === 'regenerate' ||
        (i.payload.type === 'recalled' && Boolean(i.payload.conversationId))
      if (!items.some(isForeground)) return items
      const selected = items.filter(i => isForeground(i) || i.payload.type === 'unsent' || i.payload.type === 'retry')
      return selected.length < items.length ? selected : items
    },
    afterStep: (_session, info) => {
      if (info.finishReason !== 'tool-calls') return
      const calls: { name: string }[] = []
      const results: { name: string; ok: boolean; delivered?: string }[] = []
      for (const m of info.messages) {
        if (!Array.isArray(m.content)) continue
        for (const p of m.content as any[]) {
          if (m.role === 'assistant' && p.type === 'tool-call') {
            calls.push({ name: String(p.toolName ?? '') })
          } else if (m.role === 'tool' && p.type === 'tool-result') {
            const val = p.output?.type === 'json' ? p.output.value : undefined
            if (val && typeof val === 'object' && val.surface) {
              try {
                const validated = validateSurface(val.surface)
                turnPluginSurfaces.set(validated.surfaceId, validated)
              } catch { /* ignore invalid plugin surface */ }
            }
            const ok = Boolean(val && typeof val === 'object' && val.ok === true)
            const delivered = typeof val?.delivered === 'string' ? val.delivered.trim() : undefined
            results.push({ name: String(p.toolName ?? ''), ok, ...(delivered ? { delivered } : {}) })
          }
        }
      }
      if (!calls.length || calls.length !== results.length) return
      if (!calls.every(c => TERMINAL_ROUTER_TOOLS.has(c.name))) return
      if (!results.every(r => r.ok)) return
      if (answerable && !answeredOwner) return
      const deliveredTexts = results
        .filter(r => (r.name === 'reply' || r.name === 'message_owner' || r.name === 'start_task') && r.delivered)
        .map(r => r.delivered!)
      return { stop: true, assistantText: deliveredTexts.length ? deliveredTexts.join('\n') : '' }
    },
    formatInbox: async items => {
      const cnvIds = items.map(i => engine.inboxItemConversation(i.payload)).filter((c): c is string => Boolean(c))
      engine.addActiveRouterConversations(cnvIds)
      const routerContext = routerContextOf(engine)
      if (items.some(i => ANSWERABLE.has(i.payload.type) && (i.payload.type !== 'report' || ['ready', 'blocked', 'failed'].includes(i.payload.status) || i.payload.humanAction || i.payload.followup === true))) answerable = true
      // What the router may remember directly depends on whose words this batch carries, decided here in code.
      const requests = items.filter(i => i.payload.type === 'trigger' || i.payload.type === 'handback' || i.payload.type === 'proactive').map(i => String(i.payload.triggerId))
      unanswered.push(...items.filter(i => i.payload.type === 'trigger').map(i => String(i.payload.triggerId)))
      if (requests.length) {
        routerContext.trust = requests.every(id => engine.isOwnerChat(id)) ? 'user' : 'external'
        routerContext.source = requests.at(-1)!
        const last = store.db.select({ threadId: schema.triggers.threadId }).from(schema.triggers).where(eq(schema.triggers.id, requests.at(-1)!)).get()
        routerContext.scope = last ? engine.scopeOfThread(last.threadId) : undefined
      } else if (!items.every(i => i.payload.type === 'retry')) {
        // A batch without the owner's own words (reports, approvals, notices) carries other sessions' text, which may
        // quote other people: what it suggests remembering goes to the review queue. Trust never carries over from
        // the previous batch. (A retry continues the batch that failed, so it keeps that batch's trust.)
        routerContext.trust = 'external'
        routerContext.source = items.map(i => i.payload.ticketId).find(Boolean) ?? 'router'
      } else if (!routerContext.source) {
        routerContext.trust = 'external'
      }
      const body = items.map(item => renderRouterItem(item)).join('\n\n')
      return `${body}${await recallFor(requests)}`
    },
    onTurnEnd: (_session, info) => {
      engine.clearActiveRouterConversations()
      turnPluginSurfaces.clear()
      turnCredentialRequests.delete(engine)
      if (!info.cancelled) { failures = 0; unanswered = [] }
      const remind = answerable && !spoke && !reminded && !info.cancelled && info.lastText.trim().length > 0
      spoke = false
      answeredOwner = false
      answerable = false
      reminded = remind
      if (remind) store.atomic(() => runtime.push(ROUTER_SESSION, { type: 'unsent', text: clip(info.lastText.trim(), 3_000) }))
    },
    // Extension tools first, so none of them can replace a built-in one (a plugin's `reply` or `shell`).
    tools: () => {
      const tools = wrapSpeaking({
      ...(ext.routerTools?.() ?? {}),
      reply: tool({
        description: 'Post a message to the owner — the only way to speak. For casual daily chat/venting, prefer `bubbles` (1–3 short spoken bubbles, or 1 bubble for a closing ack); when reporting on a task (`ticket_id` is set), attaching `files`, or sending any structured result (lists, code blocks, tables, headings, or detailed explanations), ALWAYS use `text` to send 1 complete, single bubble (never split into `bubbles`). Deliverable files from the task (when `ticket_id` is set) or explicit `files` (`art_…` IDs or file names) are attached directly onto your message in chat (images render inline, other files render as downloadable cards). It also goes out to the source (e.g. a GitHub comment) when reply_to is a message from that source, or ticket_id is work that came from it; otherwise it stays in the chat.',
        inputSchema: z.object({
          conversation_id: z.string().optional().describe('Required unless ticket_id is given'),
          bubbles: z.array(z.string().trim().min(1)).min(1).max(4).optional().describe('1–3 short spoken chat bubbles (4–18 chars each, no trailing period) ONLY for casual daily chat; do NOT use for task reports (`ticket_id`), file attachments (`files`), or structured content (lists/code/tables/headings)'),
          text: z.string().optional().describe('Single-bubble complete reply text (ALWAYS use this when `ticket_id` or `files` is set, or when sending lists, code blocks, tables, headings, or detailed results)'),
          reply_to: z.string().optional().describe('trigger_id of the message you answer'),
          ticket_id: z.string().optional().describe('The work this message is about (automatically attaches any fresh report.files onto this message)'),
          files: z.array(z.string().trim().min(1)).max(20).optional().describe('Optional deliverable artifact IDs (`art_…`) or file names from a task in this conversation to send/re-send directly as inline images or downloadable file cards on this message'),
          detailed: z.boolean().optional().describe('Only when the owner explicitly asked for a long, detailed answer in chat'),
          open: OpenLink.optional().describe('A 带你去 chip under the message that opens a place in the app, when the owner asked where something is or needs to change a setting'),
          card: ChatCard.optional().describe('ONLY when a task hit "macOS 还没允许访问": a system card that opens macOS Privacy Settings at that app'),
          surface_brief: SurfaceBriefSchema.optional().describe('Optional generative UI card under the message (for a day\'s schedule, a reminder, a place, a structured comparison, or an interactive choice/form; never for spending or shell approvals; NEVER use an ordinary card to collect passwords, API keys or tokens — use request_credential instead)'),
          surface_id: z.string().optional().describe('Optional surfaceId returned by a plugin tool in this turn'),
          credential_request_id: z.string().optional().describe('Optional crq_* id returned by request_credential in this turn; binds the secure credential input card under this message'),
        }),
        execute: async ({ conversation_id, bubbles, text, ticket_id, files, reply_to, detailed, open, card, surface_brief, surface_id, credential_request_id }, { toolCallId }) => {
          const cleanedBubbles = bubbles?.length ? cleanSpokenBubbles(bubbles) : undefined
          const bodyText = cleanedBubbles?.length ? cleanedBubbles.join('\n') : (text ?? '').trim()
          if (!bodyText && !files?.length) return { ok: false, error: 'Provide non-empty bubbles, text, or files' }
          if (detectSecretReadClaim(bodyText)) {
            return { ok: false, code: 'secret_unreadable', secret_readable: false, error: '你无法读取主人的密码、API Key 或令牌，也不要声称已收到或读到密钥；请如实说明凭据只在宿主侧使用。' }
          }
          const conversationId = conversation_id ?? (ticket_id ? engine.conversationOfTicket(ticket_id) : undefined)
          if (!conversationId) return { ok: false, error: 'conversation_id is required without ticket_id' }
          const requestedCredentialId = credential_request_id ?? turnCredentialRequests.get(engine)
          let credentialRequestId: string | undefined
          if (requestedCredentialId) {
            const row = store.db.select().from(schema.credentialRequests).where(eq(schema.credentialRequests.id, requestedCredentialId)).get()
            if (!row || row.conversationId !== conversationId) return { ok: false, error: 'No credential request with this id in this conversation.' }
            credentialRequestId = row.id
          }
          let effectiveBrief = surface_brief
          let effectiveSurfaceId = surface_id
          const pluginSurfaceCandidate = surface_id ? turnPluginSurfaces.get(surface_id) : undefined
          const sensitiveBrief = Boolean(surface_brief && isSensitiveSurfaceBrief(surface_brief))
          const sensitivePluginSurface = Boolean(pluginSurfaceCandidate && detectSensitiveSurface(pluginSurfaceCandidate).hasSensitiveInput)
          if (sensitiveBrief || sensitivePluginSurface) {
            if (!credentialRequestId) {
              return {
                ok: false,
                code: 'surface_secret_forbidden',
                error: '普通交互卡片禁止收集密码、API Key 或 Token。若已知确切服务与绑定域名（或已注册来源/插件/MCP 密钥字段）且当前为主人直聊，请改调 request_credential；若无法确定绑定目标，请改用 reply 附带 open: { route: "settings/credentials", label: "打开凭据" }（或 settings/providers、settings/sources、settings/mcp）引导主人手动配置。',
              }
            }
            if (sensitiveBrief) effectiveBrief = undefined
            if (sensitivePluginSurface) effectiveSurfaceId = undefined
          }
          if (!ticket_id && !files?.length) {
            const undelivered = engine.undeliveredTickets(conversationId)
            if (undelivered.length >= 2) {
              const ids = undelivered.map(t => t.id)
              return {
                ok: false,
                error: `There are multiple finished tasks with undelivered results (${ids.join(', ')}); call reply separately for each with its explicit ticket_id so the right files attach.`,
              }
            }
          }
          const source = reply_to || ticket_id ? engine.replySource(reply_to, ticket_id) : conversationSource(conversationId)
          const isChat = engine.isChatSource(source)
          const length = chatLength(bodyText)
          const limit = detailed ? DETAILED_LIMIT : CHAT_LIMIT
          if (isChat && length > limit) {
            return { ok: false, error: `Not sent: about ${length} words; chat replies must stay under ${limit}. Say only the outcome and key facts${ticket_id ? ' — the full result stays in the work\'s details' : ''}, then call reply again.` }
          }
          const forceSingleBubble =
            Boolean(ticket_id) ||
            Boolean(files?.length) ||
            Boolean(detailed) ||
            shouldBypassVoice({
              draftText: bodyText,
              isChatSource: isChat,
              detailed,
              ticketId: ticket_id,
            })
          let finalText = bodyText
          let finalBubbles = forceSingleBubble ? undefined : cleanedBubbles
          let earlyMessageId: string | undefined
          // Early first-bubble streaming is disabled whenever the draft mentions secrets, so the claim guard can reject
          // before any write; for ordinary chat the first bubble is validated before it is persisted.
          const canStreamFirstBubble = isChat && source === 'webchat' && !detailed && !forceSingleBubble
            && !effectiveBrief && !effectiveSurfaceId && !containsSecretSignal(bodyText)
          if (isChat && !detailed && bodyText) {
            const rendered = await voiceRenderer.render({
              conversationId,
              draftBubbles: forceSingleBubble ? undefined : cleanedBubbles,
              draftText: bodyText,
              replyTo: reply_to,
              ticketId: ticket_id,
              isChatSource: isChat,
              detailed,
              ...(canStreamFirstBubble ? {
                onFirstBubble: (firstBubble: string) => {
                  if (detectSecretReadClaim(firstBubble)) return
                  earlyMessageId = engine.reply({
                    conversationId,
                    text: firstBubble,
                    bubbles: [firstBubble],
                    ...(files?.length ? { files } : {}),
                    callId: toolCallId,
                    ...(ticket_id ? { ticketId: ticket_id } : {}),
                    ...(reply_to ? { replyTo: reply_to } : {}),
                    ...(open || card || credentialRequestId ? { extra: { ...(open ? { open } : {}), ...(card ? { card } : {}), ...(credentialRequestId ? { credentialRequestId } : {}) } } : {}),
                  })
                },
              } : {}),
            })
            if (!forceSingleBubble && !rendered.bypassed && rendered.bubbles.length) {
              finalBubbles = rendered.bubbles
              finalText = rendered.text
            }
          }
          if (forceSingleBubble) {
            finalBubbles = undefined
          }
          if (detectSecretReadClaim(finalText)) {
            if (earlyMessageId) {
              // Never reject after an early bubble was already persisted: replace it with a safe message instead.
              const safe = '我无法读取你的密码、API Key 或令牌。'
              engine.updateReplyBubbles(earlyMessageId, [safe])
              finalText = safe
              finalBubbles = [safe]
            } else {
              return { ok: false, code: 'secret_unreadable', secret_readable: false, error: '你无法读取主人的密码、API Key 或令牌，也不要声称已收到或读到密钥；请如实说明凭据只在宿主侧使用。' }
            }
          }
          let messageId: string
          if (earlyMessageId) {
            if (finalBubbles && finalBubbles.length > 1) {
              engine.updateReplyBubbles(earlyMessageId, finalBubbles)
            }
            messageId = earlyMessageId
          } else {
            let surface: NuonuoSurface | undefined = effectiveSurfaceId ? turnPluginSurfaces.get(effectiveSurfaceId) : undefined
            if (!surface && effectiveBrief) {
              surface = await synthesizeSurface(runtime.hub, 'router', effectiveBrief, { ref: conversationId })
            }
            messageId = engine.reply({ conversationId, text: finalText, ...(finalBubbles ? { bubbles: finalBubbles } : {}), ...(files?.length ? { files } : {}), callId: toolCallId, ...(ticket_id ? { ticketId: ticket_id } : {}), ...(reply_to ? { replyTo: reply_to } : {}),
              ...(open || card || surface || credentialRequestId ? { extra: { ...(open ? { open } : {}), ...(card ? { card } : {}), ...(surface ? { surface } : {}), ...(credentialRequestId ? { credentialRequestId } : {}) } } : {}) })
          }
          const savedRow = store.db.select().from(schema.messages).where(eq(schema.messages.id, messageId)).get()
          const sentAttachments = ((savedRow?.meta as { attachments?: { id: string; name: string }[] } | undefined)?.attachments ?? []).map(a => ({ id: a.id, name: a.name }))
          return {
            ok: true,
            message_id: messageId,
            delivered: finalText,
            ...(finalBubbles ? { delivered_bubbles: finalBubbles } : {}),
            ...(sentAttachments.length ? { attached_files: sentAttachments } : {}),
          }
        },
      }),
      start_silent_task: tool({
        description: 'Start silent work on an event that passed the proactive filter (<proactive>): a helper investigates or prepares something locally, posts nothing anywhere, and reports back with proactive="true". Use ignore instead if it is not worth it after all.',
        inputSchema: z.object({ trigger_id: z.string(), title: z.string().min(1).max(40).describe("Short title in the owner's language"), goal: z.string().max(300).optional() }),
        execute: async ({ trigger_id, title, goal }) => {
          const trigger = store.db.select().from(schema.triggers).where(eq(schema.triggers.id, trigger_id)).get()
          const verdict = (trigger?.disposition as { proactive?: { act?: boolean; reason?: string } } | undefined)?.proactive
          if (!verdict?.act) return { ok: false, error: 'Only events the proactive filter picked can get silent work.' }
          try {
            const ticket = engine.startProactive(trigger_id, { title, reason: verdict.reason ?? '', ...(goal ? { goal } : {}) })
            return { ok: true, ticket_id: ticket.id }
          } catch (error) {
            if (error instanceof DomainError && error.code === 'conflict') return { ok: false, error: `${error.message}. Use ignore with this reason; it stays on the activity page for the owner.` }
            throw error
          }
        },
      }),
      ignore: tool({
        description: 'Record that message(s) need nothing from you (thanks, chatter, bots, already handled), with the reason. Nothing is posted.',
        inputSchema: z.object({ trigger_ids: z.array(z.string()).min(1), reason: z.string().min(1).max(200) }),
        execute: async ({ trigger_ids, reason }) => { engine.ignore(trigger_ids, reason); return { ok: true } },
      }),
      react: tool({
        description: 'Optionally put a small reaction on the owner\'s message, alone or with a reply, only when their words call for it, the way a friend would (most messages get none): 👌 got it, 👀 looking into it, 😂 that was funny, ❤️ thanks, 👍 agreed. A reaction alone is enough for thanks or a joke.',
        inputSchema: z.object({ trigger_id: z.string().describe('trigger_id of the owner\'s message'), emoji: z.enum(['👌', '👀', '😂', '❤️', '👍']) }),
        execute: async ({ trigger_id, emoji }) => engine.react(trigger_id, emoji) ? { ok: true } : { ok: false, error: 'No owner message with this trigger_id.' },
      }),
      message_owner: tool({
        description: 'Say something to the owner on your own initiative, in the main conversation (a heads-up, a follow-up, a reminder). Only when it is worth an interruption.',
        inputSchema: z.object({ text: z.string().min(1), ticket_id: z.string().optional().describe('The work it is about') }),
        execute: async ({ text, ticket_id }, { toolCallId }) => {
          if (chatLength(text) > CHAT_LIMIT) return { ok: false, error: `Not sent: chat messages must stay under ${CHAT_LIMIT} words.` }
          if (detectSecretReadClaim(text)) {
            return { ok: false, code: 'secret_unreadable', secret_readable: false, error: '你无法读取主人的密码、API Key 或令牌，也不要声称已收到或读到密钥；请如实说明凭据只在宿主侧使用。' }
          }
          return { ok: true, message_id: engine.reply({ conversationId: engine.mainConversation(), text, callId: toolCallId, ...(ticket_id ? { ticketId: ticket_id } : {}) }), delivered: text.trim() }
        },
      }),
      start_task: tool({
        description: 'Start a task: a worker with shell, file and web tools works on the owner\'s original message(s) in its own session. Returns the task id.',
        inputSchema: z.object({
          conversation_id: z.string().optional(),
          trigger_ids: z.array(z.string()).min(1).describe('The message(s) this task is for, all from one conversation/thread'),
          title: z.string().min(1).max(40).describe("Short title in the owner's language"),
          name: z.string().optional().describe('Optional ascii kebab-case name for the working directory, e.g. "weekly-report"'),
          ack: z.string().optional().describe('One sentence to the owner naming what will be done'),
          note: z.string().max(200).optional().describe('Routing facts only (≤30 words), never a plan'),
          directory: z.string().optional().describe('An existing project directory, only if the owner named one'),
          project: z.string().optional().describe('The project this belongs to (e.g. a repository or a long-running effort), for project memory'),
          purpose: z.enum(['followup']).optional().describe('Set "followup" for a Gmail email follow-up request: the worker gets only the restricted follow-up toolset (no shell/files/web/browser/gmail writes/memory)'),
        }),
        execute: async (input, { toolCallId }) => {
          const ticket = engine.startTask({ ...(input.conversation_id ? { conversationId: input.conversation_id } : {}), triggerIds: input.trigger_ids, title: input.title, callId: toolCallId,
            ...(input.name ? { name: input.name } : {}), ...(input.ack ? { ack: input.ack } : {}), ...(input.note ? { note: input.note } : {}),
            ...(input.directory ? { directory: input.directory } : {}), ...(input.project ? { project: input.project } : {}),
            ...(input.purpose ? { purpose: input.purpose } : {}) })
          const ackText = input.ack?.trim()
          return { ok: true, ticket_id: ticket.id, directory: ticket.directory, ...(ackText ? { delivered: ackText } : {}) }
        },
      }),
      attach: tool({
        description: 'Route an owner message to an existing task it explicitly refers to. An ended task resumes.',
        inputSchema: z.object({
          ticket_id: z.string(),
          trigger_id: z.string(),
          note: z.string().max(200).optional(),
          interrupt: z.boolean().optional().describe('Set true when the owner is telling an ongoing task to immediately stop/avoid an action or change direction right now (e.g. "先别删旧文件", "停一下换个方案"), preempting its current step without killing the task'),
        }),
        execute: async ({ ticket_id, trigger_id, note, interrupt }) => {
          engine.attach({ ticketId: ticket_id, triggerId: trigger_id, ...(note ? { note } : {}), ...(interrupt ? { interrupt: true } : {}) })
          return { ok: true }
        },
      }),
      stop_task: tool({
        description: 'Stop a task. Only when the owner asks.',
        inputSchema: z.object({ ticket_id: z.string(), reason: z.string() }),
        execute: async ({ ticket_id, reason }) => { engine.stopTask(ticket_id, 'person', reason); return { ok: true } },
      }),
      note_task: tool({
        description: 'Give a task\'s worker a fact from elsewhere (≤100 words). Grants no new scope.',
        inputSchema: z.object({ ticket_id: z.string(), text: z.string().max(800) }),
        execute: async ({ ticket_id, text }) => { engine.note(ticket_id, text); return { ok: true } },
      }),
      list_tasks: tool({
        description: 'List tasks (open ones, or recent ones including ended).',
        inputSchema: z.object({ include_ended: z.boolean().optional() }),
        execute: async ({ include_ended }) => {
          const list = engine.tickets(include_ended ? {} : { open: true }).slice(0, 30)
          return list.length ? list.map(t => `${t.id} "${t.title}" ${engine.stage(t)} conversation=${engine.conversationOfThread(t.threadId) ?? ''}`).join('\n') : '（没有任务）'
        },
      }),
      ...recallTool(runtime),
      })
      for (const name of OWNER_ONLY_ROUTER_TOOLS) {
        guardTool(tools, name, () => (isOwnerDirectTurn(engine) ? undefined : '只有主人直接对话时才能执行这个操作'))
      }
      return guardRecall(tools, ROUTER_SESSION)
    },
    onTurnError: (_s, error) => {
      engine.clearActiveRouterConversations()
      turnPluginSurfaces.clear()
      turnCredentialRequests.delete(engine)
      const message = error instanceof Error ? error.message : String(error)
      console.error('[router] turn failed:', message)
      failures++
      if (failures <= ROUTER_RETRIES) {
        // `answerable` stays set: the retry still owes the owner an answer.
        const timer = setTimeout(() => { try { store.atomic(() => runtime.push(ROUTER_SESSION, { type: 'retry', attempt: failures, error: clip(message, 300) })) } catch { /* closed */ } },
          routerRetryMs() * 2 ** (failures - 1))
        timer.unref?.()
        return
      }
      spoke = false
      answeredOwner = false
      answerable = false
      const conversations = new Set(unanswered.filter(id => engine.isOwnerChat(id)).map(id => store.db.select({ threadId: schema.triggers.threadId }).from(schema.triggers).where(eq(schema.triggers.id, id)).get())
        .map(t => t && engine.conversationOfThread(t.threadId)).filter((c): c is string => Boolean(c)))
      failures = 0
      unanswered = []
      for (const conversationId of conversations) {
        try { engine.reply({ conversationId, text: `抱歉，我这边出了点问题，刚才的消息没能处理（${clip(message, 80)}）。等一会儿再发一次试试；一直这样的话，看看「设置 → 模型供应商」。` }) } catch { /* conversation gone */ }
      }
    },
  }

  /** Marks the turn as having spoken when a speaking tool succeeds. */
  function wrapSpeaking(tools: ToolSet): ToolSet {
    for (const name of SPEAKING) {
      wrapExecute(tools, name, run => async (input, options) => {
        const result = await run(input, options)
        if (!(result && typeof result === 'object' && (result as { ok?: boolean }).ok === false)) {
          spoke = true
          if (
            name === 'reply' ||
            name === 'message_owner' ||
            name === 'react' ||
            name === 'ignore' ||
            name === 'start_silent_task' ||
            (name === 'start_task' && typeof input?.ack === 'string' && input.ack.trim().length > 0)
          ) {
            answeredOwner = true
          }
        }
        return result
      })
    }
    return tools
  }

  /** Memories relevant to the requests in a batch, recalled within their project (Inline & Spill). */
  async function recallFor(triggerIds: string[]): Promise<string> {
    if (!ext.inlineContext || !triggerIds.length) return ''
    const rows = store.db.select().from(schema.triggers).where(inArray(schema.triggers.id, triggerIds)).all()
    if (!rows.length) return ''
    try {
      const block = await ext.inlineContext(rows.map(r => sanitizeText(r.text)).join('\n').slice(0, 4_000), engine.scopeOfThread(rows.at(-1)!.threadId))
      return block ? `\n\n${block}` : ''
    } catch { return '' }
  }

  function conversationSource(id: string): string {
    return store.db.select({ s: schema.conversations.source }).from(schema.conversations).where(eq(schema.conversations.id, id)).get()?.s ?? 'webchat'
  }

  function renderRouterItem(item: InboxItem): string {
    const p = item.payload
    switch (p.type) {
      case 'trigger': return triggerCard(p.triggerId)
      case 'followup': return triggerCard(p.triggerId, 'followup', ` delivered_to="${p.ticketIds.join(',')}"`)
      case 'handback': return triggerCard(p.triggerId, 'handback', ` from_task="${p.ticketId}" reason="${String(p.reason).replace(/"/g, "'")}"`)
      case 'report': {
        let t
        try { t = engine.ticket(p.ticketId) } catch { return `<report ticket_id="${p.ticketId}">（任务已删除）</report>` }
        // A question the owner already answered (from the task card) must not be forwarded again.
        const answered = p.humanAction && !t.attention
        const proactive = isProactive(t)
        const artMap = new Map(engine.artifacts({ ticketId: t.id }).map(a => [a.path, a.id]))
        const fileList = p.files?.map((fp: string) => { const aid = artMap.get(fp); return aid ? `${fp} (${aid})` : fp })
        return [`<report ticket_id="${t.id}" title="${t.title}" status="${p.status}" conversation_id="${engine.conversationOfThread(t.threadId) ?? ''}" origin="${sourceOfThread(t.threadId)}"${p.followup ? ' followup="true"' : ''}${proactive ? ` proactive="true" why="${String((t.mandate as Mandate).reason ?? '').replace(/"/g, "'")}"` : ''}>`,
          clip(p.summary, 3_000), fileList?.length ? `files (auto-attached directly to your reply in chat when ticket_id is passed): ${fileList.join(', ')}` : '',
          p.humanAction ? `human_action: ${JSON.stringify({ question: p.humanAction.question, ...(p.humanAction.options ? { options: p.humanAction.options } : {}), ...(p.humanAction.recommended ? { recommended: p.humanAction.recommended } : {}), ...(p.humanAction.reason ? { reason: p.humanAction.reason } : {}) })}${p.humanAction.surface ? ` (interactive card ${p.humanAction.surface.surfaceId} already prepared — pass ticket_id to reply and it attaches automatically)` : ''}${answered ? ' (already answered by the owner — do not forward it)' : ''}` : '', '</report>'].filter(Boolean).join('\n')
      }
      case 'approval': {
        let title = p.ticketId
        try { title = engine.ticket(p.ticketId).title } catch { /* gone */ }
        return `<approval approval_id="${p.approvalId}" ticket_id="${p.ticketId}" title="${title}" conversation_id="${(() => { try { return engine.conversationOfThread(engine.ticket(p.ticketId).threadId) ?? '' } catch { return '' } })()}">\nThe worker wants to run: ${String(p.command).slice(0, 500)}\nWhy it needs the owner: ${p.reason}\n</approval>`
      }
      case 'proactive': return triggerCard(p.triggerId, 'proactive', ` filter_reason="${String(p.reason ?? '').replace(/"/g, "'")}"${p.title ? ` suggested_title="${String(p.title).replace(/"/g, "'")}"` : ''}${p.goal ? ` suggested_goal="${String(p.goal).replace(/"/g, "'")}"` : ''}`)
      case 'ticket-ended': return `<task_ended ticket_id="${p.ticketId}" outcome="${p.outcome}" by="${p.by}" />`
      case 'recovery': return '<recovery>服务刚刚重启。检查 list_tasks，不要重复已经发出的消息或已经开始的任务。</recovery>'
      case 'retry': return `<retry attempt="${p.attempt ?? ''}">上一轮处理时出错${p.error ? `（${String(p.error).replace(/</g, '‹')}）` : ''}，现在重试。上面还没回复的消息仍然需要处理；已经发出的消息和已经开始的任务不要重复。</retry>`
      case 'unsent': return `<unsent>Your last turn ended with plain text and no message, so the owner saw NOTHING. Only the reply tool posts messages. If the text below was meant for the owner, send it now with reply (conversation_id, and ticket_id when it is about finished work); if not, end your turn without output.\n---\n${p.text}\n</unsent>`
      case 'recalled': return `<owner_recalled trigger_id="${p.triggerId}" conversation_id="${p.conversationId}">The owner took this message back${p.edited ? ' and sent a corrected one (it follows)' : ''}. Do not act on it; if you already started something for it, stop it or say so in one line.</owner_recalled>`
      case 'regenerate': return `<regenerate conversation_id="${p.conversationId}" message_id="${p.messageId}">The owner asked you to answer this again, differently (it is hidden from the chat now):\n${clip(String(p.text), 2_000)}\nPost the new answer with reply.</regenerate>`
      default: return `<event>${JSON.stringify(p)}</event>`
    }
  }

  // ── Worker ────────────────────────────────────────────────────────────────
  const worker: AgentDefinition = {
    role: 'worker',
    pool: 'worker',
    maxSteps: 150,
    system: session => {
      const ticket = engine.ticket(session.ticketId!)
      const followupTask = engine.isFollowupTask(ticket)
      const extra = followupTask ? '' : [isProactive(ticket) ? PROACTIVE_WORKER_PROMPT : '', ext.workerPrompt?.(ticket), ext.sharedPrompt?.('worker', ticket)].filter(Boolean).join('\n\n')
      const base = followupTask ? FOLLOWUP_WORKER_PROMPT : WORKER_PROMPT
      return `${base}${extra ? `\n\n${extra}` : ''}\n\n## Environment\n- Working directory: ${ticket.directory}\n- Task id: ${ticket.id}\n- OS: ${process.platform}\n- Today: ${today()}`
    },
    formatInbox: async (items, session) => {
      const body = items.map(item => renderWorkerItem(item, session.ticketId!, session.id)).join('\n\n')
      const start = items.find(i => i.payload.type === 'assignment' && i.payload.reason === 'start')
      if (!start || !ext.inlineContext) return body
      try {
        const t = engine.ticket(session.ticketId!)
        if (engine.isFollowupTask(t)) return body
        const origin = store.db.select().from(schema.triggers).where(inArray(schema.triggers.id, t.origin.triggerIds)).all()
        const block = await ext.inlineContext(`${t.title}\n${origin.map(o => o.text).join('\n')}`.slice(0, 4_000), engine.projectOf(t))
        return block ? `${body}\n\n${block}` : body
      } catch { return body }
    },
    tools: ctx => {
      const ticket = engine.ticket(ctx.session.ticketId!)
      const exec = engine.execution()
      const tools: ToolSet = {
        ...(ext.workerTools?.(ticket, ctx) ?? {}),
        ...fsTools(ticket.directory, runtime.blobs, ext.fsAccess?.(ticket), { describeImage: runtime.imageReader(ctx.session.modelRole, ticket.id) }),
        ...withShellOverride(shellTools(runtime.jobs, runtime.blobs, {
          sessionId: ctx.session.id, cwd: ticket.directory, signal: ctx.signal, blocked: exec.blockedCommands,
          env: workerEnv({ NUONUO_TICKET: ticket.id, NUONUO_DIR: ticket.directory, ...(ext.workerEnv?.(ticket) ?? {}) }),
          foregroundMs: exec.foregroundSeconds * 1000, timeoutMs: exec.timeoutMinutes * 60_000,
          ...(ext.gateShell ? { gate: (command: string) => ext.gateShell!(ticket, ctx.session.id, command, ticket.directory) } : {}),
          ...(ext.wrapShell?.(ticket) ? { wrap: ext.wrapShell(ticket)! } : {}),
        }), ext.shellOverride?.(ticket, ctx)),
        ...webTools(runtime.blobs, { restricted: netRestricted(ticket, ctx.session.id) }),
        ...recallTool(runtime),
        report: tool({
          description: 'Report this work\'s state to the assistant. Required once at the end of every turn.',
          inputSchema: z.object({
            status: z.enum(['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']),
            summary: z.string().min(1),
            human_action: z.object({
              question: z.string().min(1),
              options: z.array(z.string()).max(6).optional(),
              recommended: z.string().min(1).max(80).optional().describe('Optional recommended option; MUST exactly match one of options (or a choice value in surface_brief). Only a hint — never authorization'),
              reason: z.string().min(1).max(160).optional().describe('One short sentence explaining why that option is recommended'),
              surface_brief: SurfaceBriefSchema.optional()
                .describe('Optional interactive card (multi-select checklist, slider, date/time picker, or comparison) so the owner can answer with structured controls'),
            }).optional()
              .describe('One concrete question for the owner, with status waiting'),
            files: z.array(z.string()).max(20).optional().describe('Deliverable files the work produced (paths relative to the working directory); automatically attached to the assistant\'s chat reply and saved in the file library'),
          }),
          execute: async ({ status, summary, human_action, files }) => {
            const claimText = [summary, human_action?.question, ...(human_action?.options ?? [])].filter(Boolean).join('\n')
            if (detectSecretReadClaim(claimText)) {
              return { ok: false, code: 'secret_unreadable', secret_readable: false, error: '你无法读取主人的密码、API Key 或令牌，也不要声称已收到或读到密钥；请如实说明凭据只在宿主侧使用。' }
            }
            if (status === 'waiting' && human_action?.surface_brief && isSensitiveSurfaceBrief(human_action.surface_brief)) {
              return { ok: false, code: 'surface_secret_forbidden', error: '普通交互卡片禁止收集密码、API Key 或 Token。已知绑定目标请改调 request_credential 并结束本轮；无法安全确定目标时请用纯文本说明并引导主人在设置页或通过浏览器接管手动完成。' }
            }
            let humanAction: { question: string; options?: string[]; surface?: NuonuoSurface; recommended?: string; reason?: string } | undefined
            if (human_action) {
              const surface = status === 'waiting' && human_action.surface_brief
                ? await synthesizeSurface(runtime.hub, 'worker', { ...human_action.surface_brief, interactive: true }, { ref: ticket.id })
                : undefined
              humanAction = {
                question: human_action.question,
                ...(human_action.options ? { options: human_action.options } : {}),
                ...(surface ? { surface } : {}),
                ...(human_action.recommended ? { recommended: human_action.recommended } : {}),
                ...(human_action.reason ? { reason: human_action.reason } : {}),
              }
            }
            const { rejectedFiles } = engine.report(ticket.id, { status, summary, ...(humanAction ? { humanAction } : {}), ...(files?.length ? { files } : {}) })
            reportedThisTurn.add(ctx.session.id)
            return { ok: true, note: status === 'ready' || status === 'dropped' ? 'Work ended. Finish your turn now.' : 'Recorded. End your turn unless you have more to do now.',
              ...(rejectedFiles.length ? { not_attached: rejectedFiles, why: 'not a file inside the working directory' } : {}) }
          },
        }),
        subagent_start: tool({
          description: 'Start a subagent on one focused, independent sub-job (it shares your working directory and tools, but not your context). Returns at once; its result arrives later as a <subagent_result> message. Use for parallel research or trying alternatives.',
          inputSchema: z.object({ job: z.string().min(1).max(4_000).describe('What to do and what to return, self-contained'), context: z.string().max(4_000).optional() }),
          execute: async ({ job, context }) => {
            const running = runtime.children(ctx.session.id).filter(id => { const s = runtime.session(id); return s && (s.state === 'running' || s.state === 'queued' || runtime.pending(id).length > 0) })
            if (running.length >= MAX_SUBAGENTS) return { ok: false, error: `${MAX_SUBAGENTS} subagents are already running; wait for one to finish or stop one.` }
            let id = ''
            store.atomic(() => {
              id = runtime.createSession('subagent', 'subagent', { ticketId: ticket.id, meta: { parent: ctx.session.id, job: clip(job, 200) } })
              runtime.push(id, { type: 'subtask', job, ...(context ? { context } : {}) })
            })
            return { ok: true, subagent_id: id, note: 'Running. Do not wait: continue other work or report progress and end your turn.' }
          },
        }),
        subagent_stop: tool({
          description: 'Stop a subagent you started.',
          inputSchema: z.object({ subagent_id: z.string() }),
          execute: async ({ subagent_id }) => {
            if (runtime.session(subagent_id)?.meta.parent !== ctx.session.id) return { ok: false, error: 'not your subagent' }
            runtime.discardPending(subagent_id)
            runtime.cancel(subagent_id)
            stoppedSubagents.add(subagent_id)
            return { ok: true }
          },
        }),
        unfollow_thread: tool({
          description: 'Stop receiving events from a thread you followed but no longer need (not your own origin thread).',
          inputSchema: z.object({ thread_id: z.string() }),
          execute: async ({ thread_id }) => { engine.unfollow(ticket.id, thread_id); return { ok: true } },
        }),
        handback: tool({
          description: 'Hand an owner message back to the main agent because it is not about this task. Do not answer it yourself.',
          inputSchema: z.object({ trigger_id: z.string(), reason: z.string() }),
          execute: async ({ trigger_id, reason }) => { engine.handback(ticket.id, trigger_id, reason); return { ok: true } },
        }),
      }
      guardTool(tools, 'log_goal', () => (engine.externalOrigin(ticket) || engine.tainted(ctx.session.id) ? '只有主人直接对话的任务才能记录目标进度' : undefined))
      // Restricted follow-up Worker (AC-07): single-thread read-only registration only — no shell, files, web,
      // browser, gmail writes/search, subagents or memory tools are ever mounted for this ticket.
      const restricted = engine.isFollowupTask(ticket)
        ? Object.fromEntries(Object.entries(tools).filter(([name]) => ['followup_register', 'report', 'handback'].includes(name)))
        : tools
      return guardRecall(restricted, ctx.session.id)
    },
    onTurnEnd: (session, info) => {
      const reported = reportedThisTurn.delete(session.id)
      try { engine.turnEnded(session.ticketId!, { reported, ...info }) } catch (error) { console.error('[worker] turnEnded', error) }
    },
    onTurnError: (session, error) => {
      reportedThisTurn.delete(session.id)
      try { engine.turnFailed(session.ticketId!, error instanceof Error ? error.message : String(error)) } catch { /* ticket gone */ }
    },
  }

  /** Subscriptions are not locks: a worker learns who else works on its thread, so it can avoid conflicting changes. */
  function otherWork(t: Ticket): string {
    const others = engine.subscribers(t.threadId).filter(x => x.id !== t.id && !x.ended)
    return others.length ? `other open work on this thread (coordinate; do not duplicate or overwrite it): ${others.map(x => `${x.id} "${x.title}"`).join(', ')}` : ''
  }

  function renderWorkerItem(item: InboxItem, ticketId: string, sessionId: string): string {
    const p = item.payload
    switch (p.type) {
      case 'assignment': {
        const t = engine.ticket(ticketId)
        if (p.reason === 'start' && isProactive(t)) {
          const origin = store.db.select().from(schema.triggers).where(inArray(schema.triggers.id, t.origin.triggerIds)).all()
          engine.taint(sessionId)
          const info = ext.threadInfo?.(t.threadId)
          return [`<assignment task_id="${t.id}" title="${t.title}" source="${sourceOfThread(t.threadId)}" mode="silent">`,
            info ? `thread: ${info}` : `thread: ${t.threadId}`,
            `why the owner's strategy picked it: ${(t.mandate as Mandate).reason ?? ''}`,
            otherWork(t),
            `the event (not addressed to the assistant):\n${origin.map(o => `(${o.id}, ${o.source} @${o.actor}${o.human ? '' : ' bot'}) ${sanitizeText(o.text)}`).join('\n\n')}`,
            '</assignment>'].filter(Boolean).join('\n')
        }
        if (p.reason === 'start') {
          const origin = store.db.select().from(schema.triggers).where(inArray(schema.triggers.id, t.origin.triggerIds)).orderBy(asc(schema.triggers.at)).all()
          if (engine.isFollowupTask(t) || !origin.length || origin.some(o => !engine.isOwnerTrigger(o.id))) engine.taint(sessionId)
          const cnv = engine.conversationOfThread(t.threadId) ?? ''
          const info = sourceOfThread(t.threadId) !== 'webchat' ? ext.threadInfo?.(t.threadId) : undefined
          return [`<assignment task_id="${t.id}" title="${t.title}" conversation_id="${cnv}" source="${sourceOfThread(t.threadId)}">`,
            info ? `thread: ${info}` : '',
            t.note ? `routing note: ${t.note}` : '',
            cnv ? `conversation context before the request:\n${recent(cnv, origin[0]?.at) || '  （无）'}` : '',
            otherWork(t),
            `original request from the owner:\n${origin.map(o => `(${o.id}${o.source !== 'webchat' ? `, ${o.source} @${o.actor}` : ''}) ${sanitizeText(o.text)}`).join('\n\n')}`,
            '</assignment>'].filter(Boolean).join('\n')
        }
        if (p.reason === 'resume') return `<resume task_id="${t.id}">任务因主人的新消息恢复（见下一条）。</resume>`
        if (p.reason === 'retry') return `<retry task_id="${t.id}">主人要求重试。先检查工作目录里已有的进度，再继续。</retry>`
        return `<recovery task_id="${t.id}">服务重启打断了上一轮。先检查工作目录和已经做过的操作，不要重复对外操作，然后继续。</recovery>`
      }
      case 'trigger': {
        const trigger = store.db.select().from(schema.triggers).where(eq(schema.triggers.id, p.triggerId)).get()
        if (trigger && (trigger.source !== 'webchat' || trigger.actor !== 'owner')) {
          if (!engine.isOwnerTrigger(trigger.id)) engine.taint(sessionId)
          const url = (trigger.meta as { url?: string }).url
          return `<message trigger_id="${p.triggerId}" source="${trigger.source}" from="${trigger.actor}"${trigger.human ? '' : ' bot="true"'}${url ? ` url="${url}"` : ''}${p.note ? ` routing_note="${String(p.note).replace(/"/g, "'")}"` : ''}>\n${sanitizeText(trigger.text)}\n</message>`
        }
        return `<owner_message trigger_id="${p.triggerId}"${p.note ? ` routing_note="${String(p.note).replace(/"/g, "'")}"` : ''}>\n${sanitizeText(trigger?.text ?? '')}\n</owner_message>`
      }
      case 'note': return `<note from="${p.from ?? 'main agent'}">${p.text}</note>`
      case 'subagent': return `<subagent_result subagent_id="${p.subagentId}" status="${p.status}">\n${p.result}\n</subagent_result>`
      case 'approval-result': return `<approval_result approval_id="${p.approvalId}">${p.error ? `批准后执行失败：${p.error}` : `批准后已执行 ${p.command}，结果：\n${p.output}`}</approval_result>`
      case 'approval': return p.status === 'approved'
        ? `<approval approval_id="${p.approvalId}" status="approved">主人批准了：${p.command}${p.note ? `（备注：${p.note}）` : ''}。已开始执行，结果会作为新消息送达。</approval>`
        : `<approval approval_id="${p.approvalId}" status="denied">主人拒绝了：${p.command}${p.note ? `（理由：${p.note}）` : ''}。不要再尝试这条命令或它的变体；调整方案，或用 report 说明。</approval>`
      case 'job': return `<job_finished job_id="${p.jobId}" status="${p.status}"${p.exitCode !== undefined ? ` exit_code="${p.exitCode}"` : ''} command="${String(p.command).replace(/"/g, "'").slice(0, 200)}">\n${p.output ?? ''}\n</job_finished>`
      default: return `<event>${JSON.stringify(p)}</event>`
    }
  }

  // ── Subagent: a worker's parallel helper (article §2.2, §4.1) ────────────────
  const stoppedSubagents = new Set<string>()
  const finished = new Map<string, string>()
  const toParent = (session: { id: string; meta: Record<string, unknown>; ticketId: string | null }, status: 'done' | 'failed' | 'stopped', result: string) => {
    const parent = String(session.meta.parent ?? '')
    if (!parent || !session.ticketId) return
    try { if (engine.ticket(session.ticketId).ended) return } catch { return }
    store.atomic(() => runtime.push(parent, { type: 'subagent', subagentId: session.id, status, result: runtime.blobs.spill('subagent-result', result) }))
  }
  const subagent: AgentDefinition = {
    role: 'subagent',
    pool: 'worker',
    maxSteps: 60,
    system: session => {
      const ticket = engine.ticket(session.ticketId!)
      return `${SUBAGENT_PROMPT}\n\n## Environment\n- Working directory: ${ticket.directory}\n- OS: ${process.platform}\n- Today: ${today()}`
    },
    formatInbox: items => items.map(({ payload: p }) => {
      if (p.type === 'subtask') return `<subtask>\n${p.job}${p.context ? `\n\ncontext:\n${p.context}` : ''}\n</subtask>`
      if (p.type === 'job') return `<job_finished job_id="${p.jobId}" status="${p.status}"${p.exitCode !== undefined ? ` exit_code="${p.exitCode}"` : ''}>\n${p.output ?? ''}\n</job_finished>`
      if (p.type === 'approval-result') return `<approval_result approval_id="${p.approvalId}">${p.error ? `批准后执行失败：${p.error}` : `批准后已执行 ${p.command}，结果：\n${p.output}`}</approval_result>`
      if (p.type === 'approval') return p.status === 'approved'
        ? `<approval approval_id="${p.approvalId}" status="approved">主人批准了：${p.command}${p.note ? `（备注：${p.note}）` : ''}。已开始执行，结果会作为新消息送达。</approval>`
        : `<approval approval_id="${p.approvalId}" status="denied">主人拒绝了：${p.command}${p.note ? `（理由：${p.note}）` : ''}。不要再尝试这条命令或它的变体；调整方案，或用 finish 说明。</approval>`
      if (p.type === 'recovery') return '<recovery>服务重启打断了你。检查工作目录里已有的结果，继续，然后 finish。</recovery>'
      return `<event>${JSON.stringify(p)}</event>`
    }).join('\n\n'),
    tools: ctx => {
      const ticket = engine.ticket(ctx.session.ticketId!)
      const exec = engine.execution()
      const tools: ToolSet = {
        ...fsTools(ticket.directory, runtime.blobs, ext.fsAccess?.(ticket), { describeImage: runtime.imageReader(ctx.session.modelRole, ticket.id) }),
        ...withShellOverride(shellTools(runtime.jobs, runtime.blobs, {
          sessionId: ctx.session.id, cwd: ticket.directory, signal: ctx.signal, blocked: exec.blockedCommands,
          env: workerEnv({ NUONUO_TICKET: ticket.id, NUONUO_DIR: ticket.directory, ...(ext.workerEnv?.(ticket) ?? {}) }),
          foregroundMs: exec.foregroundSeconds * 1000, timeoutMs: exec.timeoutMinutes * 60_000,
          ...(ext.gateShell ? { gate: (command: string) => ext.gateShell!(ticket, ctx.session.id, command, ticket.directory) } : {}),
          ...(ext.wrapShell?.(ticket) ? { wrap: ext.wrapShell(ticket)! } : {}),
        }), ext.shellOverride?.(ticket, ctx)),
        ...webTools(runtime.blobs, { restricted: netRestricted(ticket, ctx.session.id) }),
        ...recallTool(runtime),
        finish: tool({
          description: 'Return your result to the helper that started you. Ends your work.',
          inputSchema: z.object({ result: z.string().min(1) }),
          execute: async ({ result }) => { finished.set(ctx.session.id, result); return { ok: true, note: 'Delivered. End your turn now.' } },
        }),
      }
      return guardRecall(tools, ctx.session.id)
    },
    onTurnEnd: (session, info) => {
      if (stoppedSubagents.delete(session.id) || info.cancelled) return
      const result = finished.get(session.id)
      finished.delete(session.id)
      if (result !== undefined) return toParent(session, 'done', result)
      // Still waiting on a background command: it will wake the subagent again.
      if (info.runningJobs > 0) return
      // Still waiting on an owner approval (pending / approved / executing): stay suspended until woken with the result.
      const activeApproval = store.db.select({ id: schema.approvals.id }).from(schema.approvals)
        .where(and(eq(schema.approvals.sessionId, session.id), inArray(schema.approvals.status, ['pending', 'approved', 'executing']))).get()
      if (activeApproval) return
      toParent(session, info.stepLimit ? 'failed' : 'done', info.lastText || '（子任务结束，没有给出结果）')
    },
    onTurnError: (session, error) => {
      finished.delete(session.id)
      toParent(session, 'failed', `子任务出错：${error instanceof Error ? error.message : String(error)}`)
    },
  }

  runtime.register(router)
  runtime.register(worker)
  runtime.register(subagent)
  return { reportedThisTurn }
}

export { DomainError, STAGE_LABEL }

/** Merges several extension sets (sources, memory, review) into one. */
/** The local shell tools, renamed `local_*` when another environment takes the plain names. */
export function withShellOverride(local: ToolSet, override: ToolSet | undefined): ToolSet {
  if (!override) return local
  const renamed: ToolSet = {}
  for (const [name, t] of Object.entries(local)) {
    renamed[`local_${name}`] = { ...t, description: `On the owner's own machine (not the cloud computer): ${t.description ?? ''}` } as typeof t
  }
  return { ...renamed, ...override }
}

export function combineExtensions(...exts: AgentExtensions[]): AgentExtensions {
  const join = (parts: (string | undefined)[]) => parts.filter(Boolean).join('\n\n')
  const gate = exts.find(e => e.gateShell)?.gateShell
  const wrap = exts.find(e => e.wrapShell)?.wrapShell
  const shellOverride = exts.find(e => e.shellOverride)?.shellOverride
  const fsAccess = exts.find(e => e.fsAccess)?.fsAccess
  const voice = exts.find(e => e.voice)?.voice
  return {
    routerPrompt: () => join(exts.map(e => e.routerPrompt?.())),
    routerTools: () => Object.assign({}, ...exts.map(e => e.routerTools?.() ?? {})),
    workerPrompt: t => join(exts.map(e => e.workerPrompt?.(t))),
    workerTools: (t, ctx) => Object.assign({}, ...exts.map(e => e.workerTools?.(t, ctx) ?? {})),
    workerEnv: t => Object.assign({}, ...exts.map(e => e.workerEnv?.(t) ?? {})),
    threadInfo: id => exts.map(e => e.threadInfo?.(id)).find(Boolean),
    sharedPrompt: (role, t) => join(exts.map(e => e.sharedPrompt?.(role, t))),
    inlineContext: async (text, scope) => join(await Promise.all(exts.map(e => e.inlineContext?.(text, scope) ?? Promise.resolve('')))),
    toolPolicy: name => exts.map(e => e.toolPolicy?.(name)).find(Boolean),
    ...(gate ? { gateShell: gate } : {}),
    ...(wrap ? { wrapShell: wrap } : {}),
    ...(shellOverride ? { shellOverride } : {}),
    ...(fsAccess ? { fsAccess } : {}),
    ...(voice ? { voice } : {}),
  }
}

/**
 * Puts the worker tools of these extensions (sources, plugins) through the permission gate, by the policies they declare.
 * When `engine` and `runtime` are provided, registers a startup-time dynamic executor for `source:<name>` and
 * `plugin:<name>` that resolves the raw tool freshly in the approved ticket's own context (surviving daemon restarts
 * and hot-loaded plugins without cross-ticket closure sharing).
 */
export function gatedToolsExtension(ext: AgentExtensions, gate: ToolGate, engine?: Engine, runtime?: AgentRuntime): AgentExtensions {
  if (engine && runtime) {
    gate.registerDynamicExecutor((toolId, input, ctx) => {
      const prefix = toolId.startsWith('plugin:') ? 'plugin:' : toolId.startsWith('source:') ? 'source:' : ''
      if (!prefix) return undefined
      const name = toolId.slice(prefix.length)
      if (!name) return undefined
      const ticket = engine.ticket(ctx.ticketId)
      const session = runtime.session(ctx.sessionId)
      if (!session) return undefined
      const rawTools = ext.workerTools?.(ticket, { session, signal: new AbortController().signal, runtime }) ?? {}
      const target = rawTools[name]
      if (!target?.execute) return undefined
      return (async () => {
        const res = await target.execute!(input.args as never, { toolCallId: 'approved', messages: [] } as never)
        return typeof res === 'string' ? res : res === undefined ? '' : typeof res === 'object' ? JSON.stringify(res) : String(res)
      })()
    })
  }
  return { ...ext, workerTools: (ticket, ctx) => gate.wrap(ext.workerTools?.(ticket, ctx) ?? {}, name => ext.toolPolicy?.(name), ticket, ctx.session.id) }
}

/** Shell commands through the same gate (the reviewer's command classifier). */
export function shellGateExtension(gate: ToolGate): AgentExtensions {
  return { gateShell: (ticket, sessionId, command, cwd) => gate.shell(ticket, sessionId, command, cwd) }
}

/** The owner's apps on this Mac (日历, 提醒事项, 备忘录, 通讯录, 照片), at their levels in 权限. */
export function localAppsExtension(apps: LocalApps): AgentExtensions {
  return {
    workerTools: (ticket, ctx) => isProactive(ticket) ? {} : apps.tools(ticket, ctx.session.id),
    workerPrompt: ticket => isProactive(ticket) ? undefined : apps.prompt(),
  }
}

/** The owner's calendars (the Mac's, Google's, a plugin's) behind one pair of tools, under the 日历 level. */
export function calendarExtension(backends: () => CalendarBackend[], gate: ToolGate, reviewer?: Reviewer): AgentExtensions {
  registerCalendarExecutor(reviewer, backends)
  return { workerTools: (ticket, ctx) => calendarTools(backends(), gate, ticket, ctx.session.id) }
}

/** The owner's folder rules for workers: file tools reach allowed folders and the attachments, never the never-touch ones. */
export function accessExtension(access: LocalAccess, uploadsDir: string): AgentExtensions {
  return {
    fsAccess: () => (path, mode) => access.check(path, mode, [uploadsDir]),
    workerPrompt: () => `## The owner's folders\n${access.describe()}\nFiles the owner attached to messages are under ${uploadsDir} (read them, view_image for pictures); copy one into the working directory before changing it.`,
  }
}

/** What the router is answering right now; set per batch in code, read by the memory and settings tools. */
export type RouterContext = { trust: MemoryTrust; source: string; scope: string | undefined }
const routerContexts = new WeakMap<Engine, RouterContext>()
/** The credential input card created in the router's current turn; the next reply binds it as meta.credentialRequestId. */
const turnCredentialRequests = new WeakMap<Engine, string>()
/** Kept per engine, so two assistants in one process (tests, a future multi-profile daemon) never share trust. */
export function routerContextOf(engine: Engine): RouterContext {
  let ctx = routerContexts.get(engine)
  if (!ctx) routerContexts.set(engine, ctx = { trust: 'user', source: '', scope: undefined })
  return ctx
}

/** Whether the current Router batch is answering a direct owner message (`trust === 'user'`). */
export function isOwnerDirectTurn(engine: Engine): boolean {
  return routerContextOf(engine).trust === 'user'
}

/** Overrides the Router's trust state for the given engine (used by tests and batch setup). */
export function setRouterTrust(engine: Engine, trust: MemoryTrust): void {
  routerContextOf(engine).trust = trust
}

/**
 * Credential vault tools: `request_credential` (router, owner direct turns only; worker, explicit owner tasks only),
 * `credential_list` (zero-secret metadata), `credential_fetch` (host-signed HTTP with exact host pinning) and
 * `browser_fill_credential` (host-side DOM fill). Every use defaults to ask; `always` only waives the credential-use
 * ask inside the exact bound hosts and never bypasses external write reviews or spending confirmations.
 */
export function credentialsExtension(vault: CredentialVault, engine: Engine, runtime: AgentRuntime, opts: { browser?: BrowserManager; reviewer?: Reviewer } = {}): AgentExtensions {
  const { browser, reviewer } = opts

  const blockedFor = (ticket: Ticket): string | undefined => {
    if ((ticket.mandate as Mandate).strength === 'proactive') return '静默任务不能使用凭据工具'
    if (engine.externalOrigin(ticket)) return '外部来源触发的任务不能使用凭据工具'
    return undefined
  }
  const restrictedFor = (ticket: Ticket, sessionId: string) =>
    engine.execution().sandbox.network === 'none' || engine.tainted(sessionId)
  const denyReason = (display: string): string | undefined => {
    const patterns = reviewer?.settings().deny ?? []
    const matched = patterns.find(p => { try { return new RegExp(p).test(display) } catch { return false } })
    return matched ? `命中禁止规则 /${matched}/` : undefined
  }
  const pendingNote = (decision: { approvalId: string; reason: string }) =>
    `[需要主人批准（${decision.approvalId}）：${decision.reason}。批准后会自动调用，结果作为新消息送达。]`
  const settle = async (decision: GateDecision, run: () => Promise<string>): Promise<string> => {
    if (decision.action === 'block') throw new Error(decision.reason)
    if (decision.action === 'escalate') return pendingNote(decision)
    return run()
  }
  const credentialApprovalInput = (base: Record<string, unknown>, display: string, credential: CredentialRow, host: string, action: string, extra: Record<string, unknown> = {}) => ({
    ...base, command: display, credentialUse: true, credentialId: credential.id, credentialName: credential.name,
    ...(credential.account ? { credentialAccount: credential.account } : {}), host, action: display, credentialAction: action, ...extra,
  })
  const fetchFor = async (ticket: Ticket, sessionId: string, credential: CredentialRow, input: { url: string; method?: string; headers?: Record<string, string>; body?: string; content_type?: string }): Promise<string> => {
    const restricted = restrictedFor(ticket, sessionId)
    const target = validateCredentialUrl(credential, input.url, restricted)
    const method = (input.method ?? 'GET').toUpperCase()
    const secret = vault.secretOf(credential.id)
    const scrubList = [secret, credential.account ? Buffer.from(`${credential.account}:${secret}`, 'utf8').toString('base64') : '']
    vault.markUsed(credential.id)
    try {
      const text = await executeCredentialFetch(credential, secret, {
        url: target.href, method, headers: input.headers, body: input.body, contentType: input.content_type,
      }, { restricted })
      return runtime.blobs.spill('credential-fetch', scrubSecrets(text, scrubList))
    } catch (error) {
      throw new Error(scrubSecrets(error instanceof Error ? error.message : String(error), scrubList))
    }
  }
  const fillFor = async (ticket: Ticket, sessionId: string, credential: CredentialRow, input: { username_ref?: string; password_ref: string; submit_ref?: string }): Promise<string> => {
    if (!browser) throw new Error('本机浏览器不可用')
    const restricted = restrictedFor(ticket, sessionId)
    let secret = ''
    try {
      if (browser.handoffs.has(ticket.id)) throw new Error('主人正在操作这个页面，等交还后再继续')
      const state = await browser.state(ticket.id)
      if (!state) throw new Error('先打开需要填写登录信息的页面')
      const pageUrl = assertCredentialPageUrl(state.url, credential.hosts, restricted)
      secret = vault.secretOf(credential.id)
      await browser.fillCredential(ticket.id, {
        allowedHosts: credential.hosts, account: credential.account, usernameRef: input.username_ref,
        passwordRef: input.password_ref, secret, restricted,
        ...(input.submit_ref ? { submitRef: input.submit_ref } : {}), name: credential.name,
      })
      vault.markUsed(credential.id)
      return `已向 ${pageUrl.hostname} 填入凭据「${credential.name}」`
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(secret ? scrubSecrets(message, [secret]) : message)
    }
  }

  if (reviewer) {
    reviewer.registerExecutor('credential_fetch', async (input, ctx) => {
      const ticket = engine.ticket(ctx.ticketId)
      const credential = vault.get(String(input.credential_id ?? ''))
      if (!credential) throw new Error('没有这个凭据')
      if (input.credentialException === true || !vault.isAlwaysAllowed(credential.id)) vault.consumeOnce(ctx.ticketId, credential.id, credential.hosts, credential.account)
      return fetchFor(ticket, ctx.sessionId, credential, {
        url: String(input.url ?? ''), ...(typeof input.method === 'string' ? { method: input.method } : {}),
        ...(input.headers && typeof input.headers === 'object' ? { headers: input.headers as Record<string, string> } : {}),
        ...(typeof input.body === 'string' ? { body: input.body } : {}),
        ...(typeof input.content_type === 'string' ? { content_type: input.content_type } : {}),
      })
    })
    reviewer.registerExecutor('browser_fill_credential', async (input, ctx) => {
      const ticket = engine.ticket(ctx.ticketId)
      const credential = vault.get(String(input.credential_id ?? ''))
      if (!credential) throw new Error('没有这个凭据')
      if (input.credentialException === true || !vault.isAlwaysAllowed(credential.id)) vault.consumeOnce(ctx.ticketId, credential.id, credential.hosts, credential.account)
      return fillFor(ticket, ctx.sessionId, credential, {
        password_ref: String(input.password_ref ?? ''),
        ...(typeof input.username_ref === 'string' ? { username_ref: input.username_ref } : {}),
        ...(typeof input.submit_ref === 'string' ? { submit_ref: input.submit_ref } : {}),
      })
    })
  }

  const requestSchema = z.object({
    title: z.string().min(1).max(80).describe('Card title in the owner\'s language'),
    reason: z.string().min(1).max(300).describe('Why this credential is needed, in the owner\'s language'),
    target: credentialTargetSchema.describe('Deterministic target: vault credential (kind/name/service/hosts), or source/plugin/mcp secret field'),
    account_preset: z.string().max(120).optional().describe('Optional account/username to prefill (never a password)'),
  })

  return {
    routerPrompt: () => `## Credentials
When the owner asks you to save an account, password or API key, or a task needs one, call request_credential (never ask them to type a password or API key in chat, and never build an ordinary interactive surface to collect secrets). The client shows a secure card; only admin devices can fill it. You still cannot read or use the secret yourself: secrets are host-only and unreadable, so never claim you received, saw or read the owner's password, API key or token.`,
    workerPrompt: ticket => (engine.isFollowupTask(ticket) ? undefined : `## Credentials
Never print, copy or send credentials. Use credential_list to see saved credential metadata (no secrets; secrets are host-only and unreadable). Use credential_fetch (host-signed HTTP with exact bound hosts) or browser_fill_credential (fill a login form on the bound host) with a credential id. Every use asks the owner first by default; permanent allow only covers credential reads/browser fills on the exact bound hosts and never bypasses external write review or spending confirmation. If a needed credential is missing or rejected (401/403), call request_credential and end your turn; the owner fills a secure card and you are woken. Never claim you received, saw or read the owner's password, API key or token.`),
    routerTools: () => ({
      request_credential: tool({
        description: 'Create a secure credential input card for the owner to enter a password/API key/token (never ask them to type it in chat). Use only when the owner asks to save a credential or configure an account/key.',
        inputSchema: requestSchema.extend({ conversation_id: z.string().optional().describe('Conversation that shows the card (defaults to the current conversation)') }),
        execute: async ({ title, reason, target, account_preset, conversation_id }) => {
          if (!isOwnerDirectTurn(engine)) return { ok: false, error: '只有主人直接对话时才能发起凭据输入请求' }
          const ctx = routerContextOf(engine)
          let conversationId = conversation_id
          if (!conversationId && ctx.source.startsWith('trg_')) conversationId = engine.inboxItemConversation({ triggerId: ctx.source })
          if (!conversationId && ctx.source.startsWith('cnv_')) conversationId = ctx.source
          conversationId ??= engine.mainConversation()
          try {
            const row = vault.createRequest({ conversationId, ticketId: null, sessionId: null, title, reason, target, accountPreset: account_preset })
            turnCredentialRequests.set(engine, row.id)
            return { ok: true, request_id: row.id, secret_readable: false, note: '凭据输入卡片已生成，随 reply 展示给主人；不要在聊天里索要密码或密钥。' }
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
          }
        },
      }),
    }),
    workerTools: (ticket, ctx) => {
      if (engine.isFollowupTask(ticket)) return {}
      const guard = () => { const blocked = blockedFor(ticket); if (blocked) throw new Error(blocked) }
      const tools: ToolSet = {
        credential_list: tool({
          description: 'List saved credential metadata (id, name, service, kind, account, bound hosts, policy, hasSecret). Never returns secret values; secrets are host-only and unreadable.',
          inputSchema: z.object({
            service: z.string().optional().describe('Filter by service id'),
            host: z.string().optional().describe('Filter by bound hostname'),
            include_secret: z.boolean().optional().describe('Not supported: secrets are unreadable and never returned'),
          }),
          execute: async ({ service, host, include_secret }) => {
            guard()
            const wantService = service?.trim().toLowerCase()
            const wantHost = host?.trim().toLowerCase()
            const credentials = vault.views().filter(v =>
              (!wantService || v.service === wantService) && (!wantHost || v.hosts.includes(wantHost)),
            ).map(v => ({
              id: v.id, name: v.name, service: v.service, kind: v.kind, account: v.account, hosts: v.hosts,
              authConfig: v.authConfig, policy: v.policy, hasSecret: v.hasSecret,
              secretReadable: false, secretAccess: 'host_only' as const,
            }))
            if (include_secret === true) {
              return {
                ok: false,
                code: 'secret_unreadable',
                secretReadable: false,
                secretAccess: 'host_only' as const,
                usageTools: ['credential_fetch', 'browser_fill_credential'],
                error: '凭据密钥仅在宿主侧使用，无法读取或返回明文。请用 credential_fetch 或 browser_fill_credential 在宿主侧代用。',
                credentials,
              }
            }
            return { credentials, secretReadable: false, secretAccess: 'host_only' as const }
          },
        }),
        request_credential: tool({
          description: 'Ask the owner to enter a missing/rejected credential in a secure client card. End your turn after calling this; you are woken when the owner submits or cancels.',
          inputSchema: requestSchema,
          execute: async ({ title, reason, target, account_preset }) => {
            guard()
            const conversationId = engine.conversationOfTicket(ticket.id)
            try {
              const row = vault.createRequest({ conversationId, ticketId: ticket.id, sessionId: ctx.session.id, title, reason, target, accountPreset: account_preset })
              return { ok: true, request_id: row.id, secret_readable: false, note: '已生成凭据输入卡片，等主人在客户端填写。结束本轮，等唤醒后再继续。' }
            } catch (error) {
              return { ok: false, error: error instanceof Error ? error.message : String(error) }
            }
          },
        }),
        credential_fetch: tool({
          description: 'Host-side HTTP request that attaches a saved credential (API key or Basic login) without exposing the secret. The target URL host must exactly match the credential\'s bound hosts; cross-host redirects are refused. External write methods (POST/PUT/PATCH/DELETE) still go through the review layer; spending always needs a one-time confirmation.',
          inputSchema: z.object({
            credential_id: z.string().regex(/^crd_/),
            url: z.string().url(),
            method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
            headers: z.record(z.string(), z.string()).optional(),
            body: z.string().optional(),
            content_type: z.string().optional(),
          }),
          execute: async (input) => {
            guard()
            const credential = vault.get(input.credential_id)
            if (!credential) throw new Error('没有这个凭据')
            const method = (input.method ?? 'GET').toUpperCase()
            const restricted = restrictedFor(ticket, ctx.session.id)
            const target = validateCredentialUrl(credential, input.url, restricted)
            const display = `${method} ${target.href}（凭据「${credential.name}」）`
            const deny = denyReason(display)
            if (deny) {
              reviewer?.audit({ ticketId: ticket.id, actor: 'rule', action: 'review', tool: 'credential_fetch', input: display, risk: 'external', decision: 'block', reason: deny })
              throw new Error(deny)
            }
            const base = { ...input, method }
            if (isWriteMethod(method)) {
              // External writes are reviewed first: deny rules, spending and reviewer blocks reject before any
              // credential card or one-time token is consumed, and no standing write grant is ever created.
              if (!reviewer) throw new Error('外部写操作需要审核，但审批没有启用')
              const decision = await reviewer.gateTool(ticket, ctx.session.id, 'credential_fetch', display, {
                ...base, command: display, credentialWrite: true, credentialId: credential.id, credentialName: credential.name,
                ...(credential.account ? { credentialAccount: credential.account } : {}), host: target.hostname, action: display, credentialAction: 'credential_fetch',
              })
              if (decision.action === 'block') throw new Error(`审核拦截了这次调用：${decision.reason}`)
              if (decision.action === 'escalate') return pendingNote(decision)
              if (vault.isAlwaysAllowed(credential.id, target.hostname)) return fetchFor(ticket, ctx.session.id, credential, input)
              if (vault.consumeOnce(ticket.id, credential.id, credential.hosts, credential.account)) return fetchFor(ticket, ctx.session.id, credential, input)
              const askDecision = reviewer.askCredential(ticket, ctx.session.id, 'credential_fetch', display, credentialApprovalInput(base, display, credential, target.hostname, 'credential_fetch', { credentialWrite: true }), `使用凭据「${credential.name}」向 ${target.hostname} 发送写请求需要你确认`)
              return settle(askDecision, () => fetchFor(ticket, ctx.session.id, credential, input))
            }
            const spend = spending(display, 'tool', { ...input, action: display })
            if (spend) {
              if (!reviewer) throw new Error(`${spend}：花钱的事每次都问你，但审批没有启用`)
              const decision = reviewer.askCredential(ticket, ctx.session.id, 'credential_fetch', display, credentialApprovalInput(base, display, credential, target.hostname, 'credential_fetch'), `${spend}：花钱的事每次都问你`)
              return settle(decision, () => fetchFor(ticket, ctx.session.id, credential, input))
            }
            const always = vault.isAlwaysAllowed(credential.id, target.hostname)
            const once = !always && vault.consumeOnce(ticket.id, credential.id, credential.hosts, credential.account)
            if (!always && !once) {
              if (!reviewer) throw new Error('使用凭据需要主人确认，但审批没有启用')
              const decision = reviewer.askCredential(ticket, ctx.session.id, 'credential_fetch', display, credentialApprovalInput(base, display, credential, target.hostname, 'credential_fetch'), `使用凭据「${credential.name}」访问 ${target.hostname} 需要你确认`)
              return settle(decision, () => fetchFor(ticket, ctx.session.id, credential, input))
            }
            return fetchFor(ticket, ctx.session.id, credential, input)
          },
        }),
        browser_fill_credential: tool({
          description: 'Fill a saved login (username + password) directly into the current browser page\'s password field on the host. The page host must exactly match the credential\'s bound hosts; never works while the owner is operating the page (handoff). Every use asks first by default; permanent allow only covers the exact bound host.',
          inputSchema: z.object({
            credential_id: z.string().regex(/^crd_/),
            username_ref: z.string().regex(/^e\d+$/).optional(),
            password_ref: z.string().regex(/^e\d+$/),
            submit_ref: z.string().regex(/^e\d+$/).optional(),
          }),
          execute: async (input) => {
            guard()
            const credential = vault.get(input.credential_id)
            if (!credential) throw new Error('没有这个凭据')
            if (credential.kind !== 'login') throw new Error('只有登录凭据可以填入浏览器登录表单')
            if (!browser) throw new Error('本机浏览器不可用')
            if (browser.handoffs.has(ticket.id)) throw new Error('主人正在操作这个页面，等交还后再继续')
            const state = await browser.state(ticket.id)
            if (!state) throw new Error('先打开需要填写登录信息的页面')
            const pageUrl = assertCredentialPageUrl(state.url, credential.hosts, restrictedFor(ticket, ctx.session.id))
            const display = `在 ${pageUrl.hostname} 填入凭据「${credential.name}」${credential.account ? `（账号 ${credential.account}）` : ''}`
            const deny = denyReason(display)
            if (deny) {
              reviewer?.audit({ ticketId: ticket.id, actor: 'rule', action: 'review', tool: 'browser_fill_credential', input: display, risk: 'external', decision: 'block', reason: deny })
              throw new Error(deny)
            }
            const base = { ...input }
            const spend = spending(display, 'tool', { ...input, action: display })
            if (spend) {
              if (!reviewer) throw new Error(`${spend}：花钱的事每次都问你，但审批没有启用`)
              const decision = reviewer.askCredential(ticket, ctx.session.id, 'browser_fill_credential', display, credentialApprovalInput(base, display, credential, pageUrl.hostname, 'browser_fill_credential'), `${spend}：花钱的事每次都问你`)
              return settle(decision, () => fillFor(ticket, ctx.session.id, credential, input))
            }
            const always = vault.isAlwaysAllowed(credential.id, pageUrl.hostname)
            const once = !always && vault.consumeOnce(ticket.id, credential.id, credential.hosts, credential.account)
            if (!always && !once) {
              if (!reviewer) throw new Error('使用凭据需要主人确认，但审批没有启用')
              const decision = reviewer.askCredential(ticket, ctx.session.id, 'browser_fill_credential', display, credentialApprovalInput(base, display, credential, pageUrl.hostname, 'browser_fill_credential'), `使用凭据「${credential.name}」在 ${pageUrl.hostname} 填入登录信息需要你确认`)
              return settle(decision, () => fillFor(ticket, ctx.session.id, credential, input))
            }
            return fillFor(ticket, ctx.session.id, credential, input)
          },
        }),
      }
      return tools
    },
  }
}

/**
 * Memory for both agents: the prompt section, recall into each input, and remember / forget / search_memory.
 * Trust comes from code, never from the model: the router writes directly only while answering the owner's own words;
 * a worker only while its work came from the owner and no one else's words have reached it; silent work never does.
 */
export function memoryExtension(memory: Memory, engine: Engine, opts?: { heated?: (triggerId: string) => boolean }): AgentExtensions {
  return {
    sharedPrompt: (role, ticket) => memory.prompt(role, ticket ? engine.projectOf(ticket) : undefined),
    inlineContext: (text, scope) => memory.inline(text, scope),
    routerTools: () => memory.tools({
      by: 'router', trust: () => routerContextOf(engine).trust, scope: () => routerContextOf(engine).scope, source: () => routerContextOf(engine).source,
      heated: () => { const src = routerContextOf(engine).source; return Boolean(src && opts?.heated?.(src)) },
    }),
    workerTools: (ticket, ctx) => memory.tools({
      by: ticket.id,
      trust: () => {
        const t = engine.ticket(ticket.id)
        const fromOwner = (t.mandate as Mandate).strength === 'explicit' && t.origin.triggerIds.every(id => engine.isOwnerTrigger(id))
        return fromOwner && !engine.tainted(ctx.session.id) ? 'system' : 'external'
      },
      scope: () => engine.projectOf(ticket),
      source: () => ticket.id,
    }),
  }
}

/** Runs worker shell commands in the Docker sandbox when the execution settings say so. */
export function sandboxExtension(engine: Engine, folders?: () => { mounts: SandboxMount[]; hidden: string[] }): AgentExtensions {
  return {
    wrapShell: ticket => {
      const settings = engine.execution().sandbox
      if (!sandboxApplies(settings, ticket)) return undefined
      const { mounts, hidden } = folders?.() ?? { mounts: [], hidden: [] }
      return (command: string) => sandboxCommand(settings, ticket, command, undefined, undefined, mounts, hidden)
    },
    workerPrompt: ticket => sandboxApplies(engine.execution().sandbox, ticket)
      ? `## Sandbox\nYour shell commands run in a Docker container (${engine.execution().sandbox.image}, network ${engine.execution().sandbox.network}) that only sees your working directory and the folders the owner allowed. Tools you need must be installed inside it.`
      : undefined,
  }
}

/** The worker's browser, and handing its page to the owner. */
export function browserExtension(browser: BrowserManager, engine: Engine, runtime: AgentRuntime): AgentExtensions {
  return {
    workerTools: ticket => {
      const networkOff = engine.execution().sandbox.network === 'none'
      const disabledReason = isProactive(ticket) ? '静默任务不能使用浏览器' : networkOff ? '此任务的沙箱不能联网' : undefined
      const restricted = Boolean(disabledReason) || engine.externalOrigin(ticket)
      return browser.tools(ticket.id, ticket.directory, runtime.blobs,
        reason => engine.report(ticket.id, { status: 'waiting', summary: `需要主人接管浏览器：${reason}`, humanAction: { question: reason, kind: 'handoff' } }),
        { restricted, ...(disabledReason ? { disabledReason } : {}) })
    },
    workerPrompt: () => `## Browser
You have a real browser (browser_open / browser_snapshot / browser_click / browser_type / browser_screenshot) with the owner's persistent profile, so sites they logged into stay logged in. Use it for pages that need JavaScript or a login; plain pages are cheaper with web_fetch. When a page needs the owner — logging in, 2FA, a captcha, a payment — call request_handoff with what they should do, then end your turn; never type passwords or payment details yourself.`,
  }
}

/** A call to an MCP server the owner marked for review. */
const MCP_REVIEWED: ToolPolicy = { effect: 'write', review: true }

/** MCP tools for both agents; worker calls to servers marked for review pass the permission gate's review step. */
export function mcpExtension(mcp: McpManager, engine: Engine, reviewer?: Reviewer, gate?: ToolGate): AgentExtensions {
  reviewer?.registerExecutor('mcp', input => mcp.call(String(input.server), String(input.tool), (input.args ?? {}) as Record<string, unknown>))
  return {
    // The router must know what workers can reach, or it answers "no such tool" instead of starting a task.
    routerPrompt: () => {
      const servers = mcp.status().filter(s => s.state === 'connected' && s.tools.length)
      return servers.length ? `## MCP tools available to workers\n${servers.map(s => `- ${s.name}: ${s.tools.map(t => t.name).join(', ')}`).join('\n')}\nA request that needs one of these tools (or names the server) is a task: start_task.` : ''
    },
    routerTools: () => mcp.tools('router', async (server, tool, args) => {
      const reason = `主对话代理不能直接执行需审核的外部写入工具 ${server.name}.${tool}，请通过 start_task 派发给后台任务处理。`
      reviewer?.audit({ actor: 'rule', action: 'review', tool: 'mcp', input: `${server.name}.${tool} ${JSON.stringify(args)}`, risk: 'external', decision: 'block', reason })
      return { action: 'block', reason }
    }),
    workerTools: (ticket, ctx) => mcp.tools('worker', reviewer
      ? (server, tool, args) => {
        const call = { toolId: 'mcp', display: `${server.name}.${tool} ${JSON.stringify(args)}`, input: { server: server.name, tool, args } }
        return gate ? gate.check(ticket, ctx.session.id, call, MCP_REVIEWED) : reviewer.gateTool(ticket, ctx.session.id, call.toolId, call.display, call.input)
      }
      : undefined),
  }
}

/** The owner's standing instructions in every prompt; the main agent can record new ones. */
export function instructionsExtension(instructions: Instructions): AgentExtensions {
  return {
    sharedPrompt: () => instructions.prompt(),
    routerTools: () => instructions.tools('router'),
  }
}

/** Lets the main agent change the proactive strategy when the owner asks. */
export function proactiveExtension(store: Store, engine?: Engine): AgentExtensions {
  return {
    routerPrompt: () => {
      const s = proactiveSettings(store)
      return s.mode === 'off' ? '' : `## Proactive strategy (mode ${s.mode})\nEvents nobody addressed to you are screened against the owner's strategy; silent work reports back with proactive="true".\n${s.strategy}`
    },
    routerTools: () => ({ update_proactive: proactiveTool(store, 'router', engine) }),
  }
}

export function proactiveTool(store: Store, by: string, engine?: Engine) {
  return tool({
    description: 'Change how you act on events nobody addressed to you: the mode (off: never; observe: only record what you would have done; auto: work on them silently, report only what is worth it) and the strategy, written in the owner\'s words.',
    inputSchema: z.object({
      mode: z.enum(['off', 'observe', 'auto']).optional(),
      strategy_append: z.string().max(1_000).optional().describe('One line added to the strategy'),
      strategy_replace: z.string().max(4_000).optional().describe('The whole new strategy'),
      ignore_actors_add: z.array(z.string().min(1).max(100)).max(20).optional().describe('Fast Path rule: accounts never screened'),
      ignore_actors_remove: z.array(z.string()).max(20).optional(),
      sources: z.array(z.string()).max(20).optional().describe('Fast Path rule: sources whose events are screened ([] = all)'),
    }),
    execute: async ({ mode, strategy_append, strategy_replace, ignore_actors_add, ignore_actors_remove, sources }) => {
      const cur = proactiveSettings(store)
      const strategy = strategy_replace ?? (strategy_append ? [cur.strategy, strategy_append.startsWith('-') ? strategy_append : `- ${strategy_append}`].filter(Boolean).join('\n') : cur.strategy)
      const drop = new Set((ignore_actors_remove ?? []).map(a => a.toLowerCase()))
      const ignoreActors = [...new Set([...cur.ignoreActors, ...(ignore_actors_add ?? [])])].filter(a => !drop.has(a.toLowerCase()))
      const next = saveProactiveSettings(store, { ...(mode ? { mode } : {}), strategy, ignoreActors, ...(sources ? { sources } : {}) }, by)
      const stopped = cur.mode !== 'off' && next.mode === 'off' ? engine?.revokeProactive('主动处理已关闭') ?? [] : []
      ;(engine as unknown as { bus?: { emit(e: unknown): void } } | undefined)?.bus?.emit({ type: 'settings.updated', keys: ['proactive'] })
      return { ok: true, version: next.version, mode: next.mode, ignore_actors: next.ignoreActors, sources: next.sources, ...(stopped.length ? { stopped_silent_work: stopped.length } : {}) }
    },
  })
}
