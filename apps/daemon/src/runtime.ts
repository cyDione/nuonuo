/** Composition root: opens the data directory, the state database, the secret store and the model hub, and owns shutdown. */
import { ChannelApprovals, credentialRequestGuide } from './channel-approvals'
import { pruneChats, pruneRuntime } from './data'
import { appSink, channelSink, Notices } from './notices'
import { migrateMcpSecrets } from './mcp-secrets'
import { AgentRuntime, BrowserManager, Bus, findBrowser, McpManager, workerEnv, type McpServerConfig } from '@nuonuo/agent-runtime'
import { Skills, skillsExtension, accessExtension, LocalAccess, LocalApps, localAppsExtension, calendarExtension, gatedToolsExtension, shellGateExtension, ToolGate, browserExtension, combineExtensions, CredentialVault, credentialsExtension, credentialsFingerprint, DomainError, Distiller, Feed, feedExtension, Goals, goalsExtension, Ideas, ideasContext, isHeatedText, personaPrompt, Engine, Instructions, instructionsExtension, mcpExtension, Memory, memoryExtension, proactiveExtension, proactiveTool, registerAgents, Reviewer, sandboxApplies, sandboxCommand, sandboxExtension, expandHome, PauseRegistry, Screener, StructuredCallError, Watchdog, Followups, createFollowupRunner, followupExtension, FOLLOWUP_DRAFT_SYSTEM, buildFollowupDraftPrompt, type Followup, type FollowupDrafter, type FollowupFailureKind, type FollowupGmailReader, type FollowupThreadSnapshot } from '@nuonuo/core'
import { Effects, kvGet, kvSet, openStore, schema, type Store } from '@nuonuo/db'
import { BUILT_IN_PLUGINS, hadHeatedTurn, MOOD_PLUGIN_ID, recordMoodStop } from '@nuonuo/plugins'
import { computerExtension, Computers, githubKind, PluginManager, Routines, routinesKind, runApproved, SourceRegistry } from '@nuonuo/sources'
import { AuthService } from './auth-service'
import { PasskeyService } from './passkey'
import { DECISION_KINDS, EnvAwareSecrets, ModelError, ModelHub, openSecretStore, type SecretStore } from '@nuonuo/models'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { generateText, type ToolSet } from 'ai'
import { eq } from 'drizzle-orm'
import type { DaemonConfig } from './config'
import { settingsExtension } from './settings-tools'
import { Uploads } from './uploads'
import { PauseService } from './pauses'
import { loadHuaweiPushConfig } from './push-config'
import { PushService, pushNoticeSink } from './push-service'
import { HuaweiPushClient } from './push-huawei'

export interface Runtime {
  config: DaemonConfig
  store: Store
  /** 权限: folders and local apps the assistant may use. */
  access: LocalAccess
  /** Where the owner's attachments are kept. */
  uploadsDir: string
  /** 会做的事. */
  skills: Skills
  secrets: SecretStore
  secretsNote?: string
  /** Encrypted credential vault (`crd_*`) and its input-request state machine (`crq_*`). */
  vault: CredentialVault
  hub: ModelHub
  effects: Effects
  bus: Bus
  agents: AgentRuntime
  engine: Engine
  sources: SourceRegistry
  routines: Routines
  reviewer: Reviewer
  memory: Memory
  distiller: Distiller
  instructions: Instructions
  goals: Goals
  feed: Feed
  ideas: Ideas
  notices: Notices
  screener: Screener
  watchdog: Watchdog
  browser: BrowserManager
  browserPath?: string
  plugins: PluginManager
  computers: Computers
  mcp: McpManager
  /** Durable Gmail follow-up agreements (P1). */
  followups: Followups
  /** P2 persisted background pause scopes + preview/resume orchestration. */
  pauses: PauseService
  /** P2 pause registry (scoped checks for sources, routines, follow-ups and tasks). */
  pauseRegistry: PauseRegistry
  /** Unified v1 authentication & rotating session service. */
  auth: AuthService
  /** WebAuthn / Passkey service. */
  passkeys: PasskeyService
  /** Huawei Push registrations, delivery receipts and send pipeline. */
  push: PushService
  /** Starts agent turns: recovery of interrupted sessions and anything queued. */
  startAgents(): void
  startedAt: number
  close(): Promise<void>
}

export interface LockInfo { pid: number; port: number; startedAt: number; host?: string; web?: boolean }

export function readLock(home: string): LockInfo | undefined {
  const file = join(home, 'daemon.json')
  if (!existsSync(file)) return undefined
  try {
    const info = JSON.parse(readFileSync(file, 'utf8')) as LockInfo
    process.kill(info.pid, 0)
    return info
  } catch {
    return undefined
  }
}

export async function createRuntime(
  config: DaemonConfig,
  options: { lock?: boolean; pushFetch?: typeof fetch; pushEnv?: NodeJS.ProcessEnv } = {},
): Promise<Runtime> {
  mkdirSync(config.home, { recursive: true, mode: 0o700 })
  for (const dir of ['work', 'blobs', 'memory', 'plugins', 'logs']) mkdirSync(join(config.home, dir), { recursive: true })
  const lockFile = join(config.home, 'daemon.json')
  if (options.lock !== false) {
    const running = readLock(config.home)
    if (running && running.pid !== process.pid) throw new Error(`另一个 nuonuo 正在运行（pid ${running.pid}，端口 ${running.port}）`)
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, port: config.port, host: config.host, web: config.web, startedAt: Date.now() }))
  }
  const { store: base, note } = await openSecretStore(config.home)
  const store = openStore(join(config.home, 'state.db'))
  try {
    const secrets = new EnvAwareSecrets(base)
    const hub = new ModelHub(store, secrets)
    await bootstrapModels(hub)
    hub.refreshCatalogs()
    const effects = new Effects(store)
    const pushConfig = loadHuaweiPushConfig(options.pushEnv ?? process.env)
    const push = new PushService(store, effects, {
      ...(pushConfig.config ? { config: pushConfig.config } : {}),
      missing: pushConfig.missing,
      ...(options.pushFetch && pushConfig.config
        ? { client: new HuaweiPushClient({ config: pushConfig.config, fetch: options.pushFetch }) }
        : {}),
    })
    push.wire()
    const bus = new Bus()
    const pauseRegistry = new PauseRegistry(store, () => Date.now())
    const agents = new AgentRuntime(store, hub, bus, { isTicketPaused: ticketId => pauseRegistry.isTicketPaused(ticketId) })
    const sources = new SourceRegistry(store, effects, secrets)
    sources.setPauseCheck(id => pauseRegistry.isSourcePaused(id))
    const routines = new Routines(store, { isPaused: r => pauseRegistry.isRoutinePaused(r) })
    sources.register(githubKind())
    sources.register(routinesKind(routines))
    const plugins = new PluginManager(join(config.home, 'plugins'), sources, store)
    for (const plugin of BUILT_IN_PLUGINS) plugins.registerBuiltIn(plugin)
    // Legacy plaintext MCP secrets move into the SecretStore before the manager reads any configuration.
    migrateMcpSecrets(store, secrets)
    const ownMcp = () => kvGet<McpServerConfig[]>(store, 'settings:mcp') ?? []
    // Plugins' servers join the owner's; a name the owner already uses stays the owner's.
    const mcp = new McpManager(
      () => { const own = ownMcp(); const names = new Set(own.map(s => s.name)); return [...own, ...plugins.mcpServers().filter(s => !names.has(s.name))] },
      agents.blobs, process.env, { resolveSecret: ref => secrets.get(ref) },
    )
    plugins.onChange = () => { void mcp.sync() }
    const vault = new CredentialVault(store, secrets, bus)
    // Server-side target validation for source/plugin/mcp credential cards: labels come from live configuration,
    // never from worker-supplied text, and unknown servers/fields are rejected before any SecretStore write.
    vault.setTargetResolver(target => {
      if (target.type === 'vault') return target
      if (target.type === 'source') {
        const field = sources.credentialField(target.sourceId, target.fieldKey)
        if (!field) throw new DomainError('missing', `来源「${target.sourceId}」没有可填写的密钥字段 ${target.fieldKey}`)
        return { ...target, sourceTitle: field.sourceTitle, fieldLabel: field.fieldLabel }
      }
      if (target.type === 'plugin') {
        const field = plugins.credentialField(target.pluginId, target.fieldKey)
        if (!field) throw new DomainError('missing', `插件「${target.pluginId}」没有可填写的密钥字段 ${target.fieldKey}`)
        return { ...target, pluginName: field.pluginName, fieldLabel: field.fieldLabel }
      }
      if (!mcp.credentialField(target.serverName, target.slot, target.key)) {
        throw new DomainError('missing', `MCP 服务「${target.serverName}」没有可填写的${target.slot === 'env' ? '环境变量' : '请求头'} ${target.key}`)
      }
      return target
    })
    const engine = new Engine(store, agents, bus, {
      home: config.home, sources, isTicketPaused: ticketId => pauseRegistry.isTicketPaused(ticketId),
      screen: triggerId => effects.enqueue('proactive.screen', triggerId, { triggerId }),
      onTicketEnded: (ticketId, at) => { vault.expireForTicket(ticketId, at) },
    })
    const screener = new Screener(store, hub, engine, { isPaused: source => pauseRegistry.isSourcePaused(source) || pauseRegistry.isProactivePaused(source) })
    effects.handle<{ triggerId: string }>('proactive.screen', async ({ triggerId }) => {
      const triggerSource = store.db.select({ source: schema.triggers.source }).from(schema.triggers).where(eq(schema.triggers.id, triggerId)).get()?.source
      const screeningPaused = () => Boolean(triggerSource && (pauseRegistry.isSourcePaused(triggerSource) || pauseRegistry.isProactivePaused(triggerSource))) || (!triggerSource && pauseRegistry.isProactivePaused('*'))
      if (screeningPaused()) return
      try { await screener.screen(triggerId) } catch (error) {
        // Pause that began while the filter ran: drop the late error without writing or starting work.
        if (screeningPaused()) return
        // Without a usable filter model, or with a reply that cannot be read, a retry would not help (and would be billed
        // again); record it so the activity log says why. Failed calls (network, provider errors) are retried.
        if (error instanceof ModelError) { engine.proactiveDecision(triggerId, { act: false, reason: `没有可用的过滤模型：${error.message}` }, 'off'); return }
        if (error instanceof StructuredCallError && error.kind !== 'call') { engine.proactiveDecision(triggerId, { act: false, reason: error.message }, 'off'); return }
        throw error
      }
    }, { concurrency: 2, baseDelayMs: 10_000, maxDelayMs: 600_000 })
    const instructions = new Instructions(store, Date.now, () => bus.emit({ type: 'settings.updated', keys: ['instructions'] }))
    const goals = new Goals(store, Date.now, () => bus.emit({ type: 'goals.updated' }))
    const feed = new Feed(store, Date.now, () => bus.emit({ type: 'feed.updated' }))
    const ideas = new Ideas(store, hub, () => ideasContext(store, { goals, feed, memory }), Date.now, () => bus.emit({ type: 'ideas.updated' }))
    sources.engine = engine
    agents.options.maxWorkers = engine.execution().maxWorkers
    const reviewer = new Reviewer(store, hub, engine, agents, bus)
    reviewer.envFor = ticket => workerEnv({ NUONUO_TICKET: ticket.id, NUONUO_DIR: ticket.directory })
    reviewer.credentials = vault
    // AC-11b: approvals bind the bound target account/source config; switching accounts expires old approvals.
    // Credential approvals additionally bind the credentials table digest, so any edit/rotation/delete expires them.
    reviewer.accountFingerprint = () => {
      const rows = store.sqlite.prepare("SELECT key, value FROM kv WHERE key LIKE 'source:%' ORDER BY key").all() as { key: string; value: string }[]
      return [...rows.map(r => `${r.key}=${r.value}`), credentialsFingerprint(store)].filter(Boolean).join('\n')
    }
    const access = new LocalAccess(store)
    const skills = new Skills(store, Date.now, () => bus.emit({ type: 'skills.updated' }))
    plugins.useSkills(skills)
    reviewer.access = access
    reviewer.sandboxed = ticket => sandboxApplies(engine.execution().sandbox, ticket)
    const uploadsDir = join(config.home, 'uploads')
    // Files sent in chat apps land next to the ones the owner attaches in the web.
    // A voice message also gets a transcript when the owner set a model for the 听写 layer.
    const uploads = new Uploads(store, uploadsDir)
    sources.files = {
      save: async file => {
        const saved = uploads.save(file)
        if (!saved.mime.startsWith('audio/')) return saved
        const heard = await hub.transcribe(file.bytes, { ref: saved.id }).catch((error: unknown) => { console.error('[transcribe]', error); return undefined })
        return heard?.text ? { ...saved, transcript: heard.text } : saved
      },
    }
    /** What the sandbox mounts: the folders allowed in 权限 and the attachments (read-only); never-touch ones inside them are covered. */
    const sandboxFolders = () => {
      const s = access.settings()
      const mounts = [...s.folders.map(f => ({ path: expandHome(f.path), write: f.write })), { path: uploadsDir, write: false }].filter(m => existsSync(m.path))
      const hidden = [...s.locked, ...s.never].map(p => expandHome(p)).filter(p => existsSync(p) && mounts.some(m => p.startsWith(m.path + sep)))
      return { mounts, hidden }
    }
    let pluginsReady: Promise<void> | undefined
    reviewer.wrapShell = (ticket, command, _cwd) => {
      const exec = engine.execution()
      const timeoutMs = exec.timeoutMinutes * 60_000
      if (!sandboxApplies(exec.sandbox, ticket)) return { command, timeoutMs }
      const { mounts, hidden } = sandboxFolders()
      return { command: sandboxCommand(exec.sandbox, ticket, command, undefined, undefined, mounts, hidden), timeoutMs }
    }
    reviewer.enqueueApproval = approvalId => effects.enqueue('approval.execute', approvalId, { approvalId })
    effects.handle<{ approvalId: string }>('approval.execute', async ({ approvalId }) => {
      await pluginsReady?.catch(() => {})
      await reviewer.executeApproved(approvalId)
    }, { concurrency: 4 })
    const conversationTitle = (id: string) => store.sqlite.prepare('SELECT title FROM conversations WHERE id = ?').get(id) as { title: string } | undefined
    const memory = new Memory(store, config.home, {
      embedder: () => hub.embeddingModel(),
      label: scope => (scope.startsWith('cnv_') ? conversationTitle(scope)?.title : undefined),
      onChange: () => bus.emit({ type: 'settings.updated', keys: ['memories'] }),
    })
    memory.importLegacy()
    const moodState = () => plugins.stateOf(MOOD_PLUGIN_ID)
    const distiller = new Distiller(store, hub, memory, cnv => engine.scopeOfThread(`webchat:${cnv}`), (from, to) => hadHeatedTurn(moodState(), from, to))
    effects.handle<{ conversationId: string }>('memory.distill', async ({ conversationId }) => {
      try { await distiller.distill(conversationId) } catch (error) {
        // Not configured, out of budget, or an unreadable reply: retrying the same transcript would fail (and bill) again.
        if (error instanceof StructuredCallError && error.kind !== 'call') console.warn(`[memory.distill] ${error.message}`)
        else if (!(error instanceof ModelError)) throw error
      }
      await memory.embedPending().catch(() => 0)
    }, { concurrency: 1, baseDelayMs: 30_000, maxDelayMs: 900_000 })
    // The memory side path: once a conversation has been quiet for a while, distil what the owner said (debounced).
    bus.on(event => {
      if (event.type !== 'message.created') return
      const row = store.sqlite.prepare("SELECT conversation_id AS c, role, json_extract(meta, '$.source') AS s FROM messages WHERE id = ?").get(String(event.messageId)) as { c: string; role: string; s: string | null } | undefined
      if (row?.role === 'user' && (row.s ?? 'webchat') === 'webchat') store.atomic(() => effects.enqueue('memory.distill', row.c, { conversationId: row.c }, DISTILL_QUIET_MS))
    })
    const browser = new BrowserManager(join(config.home, 'browser-profile'))
    const watchdog = new Watchdog(store, agents, engine, {
      isPaused: ticketId => pauseRegistry.isTicketPaused(ticketId),
      isFollowupPaused: f => pauseRegistry.isFollowupPaused(f),
      systemProblems: () => [
        ...effects.health().filter(h => h.failing > 0).map(h => `后台队列 ${h.kind} 连续失败：${h.lastError ?? ''}`),
        ...sources.list().filter(s => s.enabled && s.health.status === 'error').map(s => `来源 ${s.title} 出错：${s.health.detail ?? ''}`),
      ],
      // Online corrections take effect at once (article §6), but never silently: each one is announced to the owner with
      // how to undo it, so changes to prompts and trigger rules stay under the owner's control.
      correctionTools: () => announced({ ...instructions.tools('watchdog'), update_proactive: proactiveTool(store, 'watchdog', engine) }, (name, result) => {
        const r = result as { version?: number }
        const what = name === 'update_instructions' ? `灵魂（第 ${r.version} 版）` : `主动策略（第 ${r.version} 版）`
        const where = name === 'update_instructions' ? '右侧栏的「它是谁」' : '设置 → 助理 → 主动的策略'
        engine.reply({ conversationId: watchdog.conversation(), text: `我刚改了${what}。不同意的话告诉我，或者在${where}里恢复到上一版。` })
      }),
    })
    // One gate for every way an agent acts: source and plugin tools by their declared policies, MCP review, shell commands.
    const gate = new ToolGate(access, reviewer)
    const localApps = new LocalApps(access, reviewer)
    const computers = new Computers(() => plugins.computers())
    reviewer.registerExecutor('computer', input => runApproved(computers, input))
    // Gmail follow-ups (P1-S2): read-only bridge into the Gmail source, rule-first verification, restricted Worker tool.
    const gmailSourceEnabled = () => sources.settings('gmail').enabled
    const gmailBridge = async (body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, any>> => {
      try {
        if (signal?.aborted) return { status: 'network', detail: '已暂停', retryable: false }
        const res = await sources.http('gmail', new Request('http://nuonuo.local/followup/read', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(signal ? { signal } : {}),
        }), 'followup/read', { public: false, origin: 'http://nuonuo.local' })
        if (!res) return { status: 'source_disabled', detail: 'Gmail 来源不可用' }
        if (!res.ok) return { status: 'network', detail: `Gmail 读取失败（${res.status}）`, retryable: true }
        return await res.json() as Record<string, any>
      } catch (error) {
        return { status: 'network', detail: error instanceof Error ? error.message : String(error), retryable: true }
      }
    }
    const gmailReadThread = async (accountEmail: string, threadId: string, opts?: { includeBodies?: boolean; signal?: AbortSignal }): Promise<FollowupThreadSnapshot> => {
      const checkedAt = Date.now()
      if (!gmailSourceEnabled()) return { status: 'source_disabled', checkedAt, messages: [], detail: 'Gmail 来源已停用' }
      if (opts?.signal?.aborted) return { status: 'network', checkedAt, messages: [], detail: '已暂停', retryable: false }
      const res = await gmailBridge({ op: 'thread', accountEmail, threadId, includeBodies: opts?.includeBodies === true }, opts?.signal)
      if (opts?.signal?.aborted) return { status: 'network', checkedAt, messages: [], detail: '已暂停', retryable: false }
      const status = ['ok', 'thread_missing', 'auth_revoked', 'account_changed', 'source_disabled', 'network'].includes(String(res.status))
        ? res.status as FollowupThreadSnapshot['status'] : 'network'
      return {
        status, checkedAt: Number(res.checkedAt) || checkedAt,
        messages: Array.isArray(res.messages) ? res.messages : [],
        ...(typeof res.account === 'string' ? { account: res.account } : {}),
        ...(typeof res.detail === 'string' ? { detail: res.detail } : {}),
        ...(res.retryable === true ? { retryable: true } : {}),
      }
    }
    const gmailFollowupReader: FollowupGmailReader = {
      async account() {
        if (!gmailSourceEnabled()) return { ok: false, failure: 'source_disabled', detail: 'Gmail 来源已停用' }
        const res = await gmailBridge({ op: 'account' })
        if (res.status === 'ok' && typeof res.account === 'string') return { ok: true, accountEmail: res.account }
        const failure: FollowupFailureKind = res.status === 'auth_revoked' ? 'auth_revoked'
          : res.status === 'account_changed' ? 'account_changed' : res.status === 'source_disabled' ? 'source_disabled' : 'network'
        return { ok: false, failure, ...(typeof res.detail === 'string' ? { detail: res.detail } : {}) }
      },
      readThread: gmailReadThread,
      read: (followup, readOpts) => gmailReadThread(followup.accountEmail, followup.threadId, { includeBodies: true, ...(readOpts?.signal ? { signal: readOpts.signal } : {}) }),
    }
    const followupDrafter: FollowupDrafter = {
      async draft({ followup, excerpts }, opts) {
        if (opts?.signal?.aborted || pauseRegistry.isFollowupPaused(followup)) throw new Error('已暂停')
        const model = agents.hub.model('worker', { ref: followup.id })
        const { text } = await generateText({ model, system: FOLLOWUP_DRAFT_SYSTEM, prompt: buildFollowupDraftPrompt(followup, excerpts), maxRetries: 0, maxOutputTokens: 1_200, ...(opts?.signal ? { abortSignal: opts.signal } : {}) })
        return { text }
      },
    }
    const followups = new Followups(store, effects, {
      bus,
      isPaused: f => pauseRegistry.isFollowupPaused(f),
      runner: createFollowupRunner({ reader: gmailFollowupReader, drafter: followupDrafter, isPaused: f => pauseRegistry.isFollowupPaused(f) }),
      reader: gmailFollowupReader,
      sourceEnabled: gmailSourceEnabled,
      accountMatches: email => {
        const current = kvGet<string>(store, 'source:gmail:email')
        return !current || current.trim().toLowerCase() === email.trim().toLowerCase()
      },
    })
    // Incoming Gmail clues (stored trigger events, including ignored/unaddressed mail) only re-verify bound threads.
    bus.on(event => {
      if (event.type !== 'trigger.stored' || event.source !== 'gmail') return
      if (pauseRegistry.isSourcePaused('gmail')) return
      const thread = String(event.threadId ?? '')
      if (!thread.startsWith('gmail:')) return
      const threadId = thread.slice('gmail:'.length)
      void followups.reverifyOnClue(threadId).catch(error => console.warn('[followup] clue', error))
    })
    const notices = new Notices(store, bus, {
      feed, ideas, reviewer,
      ticketConversation: id => { try { return engine.conversationOfTicket(id) } catch { return null } },
      ticketSource: id => { try { return engine.replySource(undefined, id) } catch { return null } },
      pauses: {
        isSourcePaused: source => pauseRegistry.isSourcePaused(source),
        isFollowupPaused: id => { const f = followups.get(id); return f ? pauseRegistry.isFollowupPaused(f) : false },
        isTicketPaused: ticketId => pauseRegistry.isTicketPaused(ticketId),
      },
      sinks: [appSink(bus), channelSink(sources), pushNoticeSink(push)],
    })
    notices.register()
    const pauses = new PauseService({ store, bus, registry: pauseRegistry, followups, routines, sources, agents, engine })
    registerAgents(store, agents, engine, combineExtensions(
      gatedToolsExtension(combineExtensions(sources.agentExtensions(), plugins.agentExtensions()), gate, engine, agents),
      followupExtension({ followups, reader: gmailFollowupReader, store, sourceEnabled: gmailSourceEnabled, bus }),
      memoryExtension(memory, engine, {
        heated: triggerId => {
          const trg = store.sqlite.prepare('SELECT at, text FROM triggers WHERE id = ?').get(triggerId) as { at: number; text: string } | undefined
          return Boolean(trg && (isHeatedText(trg.text) || hadHeatedTurn(moodState(), trg.at)))
        },
      }),
      { routerPrompt: () => personaPrompt(store) },
      settingsExtension({ store, hub: () => agents.hub, bus, engine, access, reviewer, skills, instructions, ideas, plugins, sources, mcp, notices, pauses, vault }),
      credentialsExtension(vault, engine, agents, { reviewer, browser }),
      instructionsExtension(instructions),
      goalsExtension(goals),
      feedExtension(feed),
      proactiveExtension(store, engine),
      browserExtension(browser, engine, agents),
      sandboxExtension(engine, sandboxFolders),
      accessExtension(access, uploadsDir),
      skillsExtension(skills),
      localAppsExtension(localApps),
      // One calendar for the agent: the Mac's and every connected source's (Google through Gmail, plugins).
      calendarExtension(() => [localApps.calendarBackend(), ...sources.calendars()].filter(b => b !== undefined), gate, reviewer),
      mcpExtension(mcp, engine, reviewer, gate),
      computerExtension(computers, {
        blobs: agents.blobs, mode: () => engine.execution().environment, push: (sessionId, payload) => store.atomic(() => agents.push(sessionId, payload)),
        limits: () => engine.execution(),
        gate: (ticket, sessionId, command, input) => gate.shell(ticket, sessionId, command, String(input.cwd ?? ''), { tool: 'computer', input }),
      }),
      shellGateExtension(gate),
    ))
    watchdog.register()
    // A task that ended gives its browser tab back; a manual stop is also recorded as a faint mood signal.
    const countedStops = new Set<string>()
    bus.on(event => {
      if (event.type !== 'ticket.updated') return
      const id = String(event.ticketId)
      try {
        const t = engine.ticket(id)
        if (t.ended) void browser.closePage(id)
        if (t.ended?.outcome === 'stopped' && t.ended.by === 'person' && t.ended.reason !== '对话已删除' && t.ended.reason !== '聊天记录已清除' && !countedStops.has(id)) {
          countedStops.add(id)
          recordMoodStop(moodState(), t.title ? `停下「${t.title.slice(0, 24)}」` : '中途停下')
        }
      } catch { /* deleted */ }
    })
    new ChannelApprovals(bus, engine, reviewer, sources).register()
    // Credential input cards: SSE refresh for the UI, a zero-secret wake for the waiting Worker, and a
    // client-only guidance message for external chat channels (never a text box for typing a password).
    const requestMessage = (row: { id: string; conversationId: string }) =>
      store.sqlite.prepare(
        "SELECT id, conversation_id AS conversationId FROM messages WHERE conversation_id = ? AND json_extract(meta, '$.credentialRequestId') = ? ORDER BY created_at DESC LIMIT 1",
      ).get(row.conversationId, row.id) as { id: string; conversationId: string } | undefined
    vault.onRequestCreated = row => {
      try {
        if (row.ticketId) bus.emit({ type: 'ticket.updated', ticketId: row.ticketId })
        const message = requestMessage(row)
        if (message) bus.emit({ type: 'message.updated', conversationId: message.conversationId, messageId: message.id })
        const guide = credentialRequestGuide(engine, sources, row)
        if (guide) {
          sources.send({
            messageId: `${row.id}:guide`, source: guide.source, threadId: guide.threadId,
            text: '需要填写凭据，请在糯糯客户端安全卡片中输入，切勿在聊天软件内直接发送密码或密钥。',
          })
        }
      } catch (error) { console.error('[credential] created', error) }
    }
    vault.onRequestResolved = row => {
      try {
        if (row.ticketId) bus.emit({ type: 'ticket.updated', ticketId: row.ticketId })
        const message = requestMessage(row)
        if (message) bus.emit({ type: 'message.updated', conversationId: message.conversationId, messageId: message.id })
        if (row.status === 'submitted' && (row.target as { type?: string }).type === 'mcp') void mcp.sync()
        if (!row.sessionId) return
        let ticketEnded = false
        if (row.ticketId) { try { ticketEnded = Boolean(engine.ticket(row.ticketId).ended) } catch { ticketEnded = true } }
        if (ticketEnded) return
        // Zero-secret wake: only ids and the grant scope ever reach the Worker.
        const ready = row.status === 'submitted'
        const text = ready
          ? `<credential_ready request_id="${row.id}"${row.credentialId ? ` credential_id="${row.credentialId}"` : ''}${row.grantScope ? ` grant="${row.grantScope}"` : ''} secret_readable="false" />`
          : `<credential_cancelled request_id="${row.id}" />`
        store.atomic(() => agents.push(row.sessionId!, { type: 'note', from: 'system', text }, { human: true, wake: true }))
      } catch (error) { console.error('[credential] resolved', error) }
    }
    let watchdogTimer: NodeJS.Timeout | undefined
    let memoryTimer: NodeJS.Timeout | undefined
    let ideasTimer: NodeJS.Timeout | undefined
    let digestTimer: NodeJS.Timeout | undefined
    const auth = new AuthService(store, { onDeviceInactive: deviceId => { push.revokeForDevice(deviceId) } })
    const passkeys = new PasskeyService(auth)
    const browserPath = await findBrowser()
    return {
      ...(browserPath ? { browserPath } : {}),
      config, store, secrets, access, uploadsDir, skills, ...(note ? { secretsNote: note } : {}), vault, hub, effects, bus, agents, engine, sources, routines, reviewer, memory, distiller, instructions, goals, feed, ideas, notices, screener, watchdog, browser, plugins, computers, mcp, followups, pauses, pauseRegistry, auth, passkeys, push, startedAt: Date.now(),
      startAgents() {
        engine.mainConversation()
        pluginsReady = plugins.loadEnabled().finally(() => {
          sources.startAll()
          try { followups.recover() } catch (e) { console.error('[followup] recover', e) }
        })
        const interruptedSessions = reviewer.recover()
        agents.recover(
          session => engine.recoveryNote(session.id, session.role),
          sid => {
            if (interruptedSessions.has(sid)) return false
            const s = agents.session(sid)
            if (!s?.ticketId) return true
            if (pauseRegistry.isTicketPaused(s.ticketId)) return false
            try { return !engine.ticket(s.ticketId).ended } catch { return false }
          },
        )
        void mcp.sync()
        // Healing the main agent needs no model; the watchdog agent's judgement does.
        watchdogTimer = setInterval(() => { try { const healed = watchdog.healRouter() ?? null; if (hub.resolve('watchdog')) watchdog.tick(healed) } catch (e) { console.error('[watchdog]', e) } }, 60_000)
        // Nightly memory upkeep (expire episodes, merge duplicates); also on start when the last run is over a day old.
        const upkeep = () => {
          try { if (Date.now() - (kvGet<number>(store, 'memory:consolidated') ?? 0) > 20 * 3_600_000) { memory.consolidate(); kvSet(store, 'memory:consolidated', Date.now()) } } catch (e) { console.error('[memory]', e) }
          // 聊天记录保留 (设置 → 数据和隐私): older messages go, hourly.
          try { pruneChats(store, engine.mainConversation(), id => engine.tickets({ threadId: engine.threadOf(id), open: true }).length > 0, Date.now(), uploadsDir) } catch (e) { console.error('[privacy]', e) }
          // The runtime's own leftovers (delivered inbox rows, old command output, spilled tool output, stale uploads, expired auth sessions).
          try { pruneRuntime(store, Date.now(), undefined, uploadsDir) } catch (e) { console.error('[retention]', e) }
        }
        upkeep()
        memoryTimer = setInterval(upkeep, 3_600_000)
        void memory.embedPending().catch(() => 0)
        // 点子: a new batch each morning (or week), once a main model is set up.
        let thinking = false
        const think = () => {
          if (thinking || !hub.resolve('router') || !ideas.due()) return
          thinking = true
          void ideas.refresh().catch(e => { if (!(e instanceof StructuredCallError) || e.kind !== 'no_model') console.warn(`[ideas] ${(e as Error).message}`) }).finally(() => { thinking = false })
        }
        ideasTimer = setInterval(think, 15 * 60_000)
        setTimeout(think, 30_000).unref?.()
        // P2 AC-09: consume deferred ordinary changes at the next allowed morning moment (quiet hours ended).
        digestTimer = setInterval(() => { try { notices.consumeDigest('morning') } catch (e) { console.error('[digest]', e) } }, 60_000)
        digestTimer.unref?.()
      },
      async close() {
        clearInterval(watchdogTimer)
        clearInterval(memoryTimer)
        clearInterval(ideasTimer)
        clearInterval(digestTimer)
        await mcp.close()
        await plugins.close()
        await browser.close()
        await sources.stopAll()
        await agents.shutdown()
        await effects.drain()
        store.close()
        if (options.lock !== false && readLock(config.home)?.pid === process.pid) rmSync(lockFile, { force: true })
      },
    }
  } catch (error) {
    store.close()
    if (options.lock !== false) rmSync(lockFile, { force: true })
    throw error
  }
}

/** How long a conversation stays quiet before its new messages are distilled into memory. */
const DISTILL_QUIET_MS = Number(process.env.NUONUO_DISTILL_DELAY_MS) || 120_000

/** Calls `after` once a tool succeeded (ok !== false). */
function announced(tools: ToolSet, after: (name: string, result: unknown) => void): ToolSet {
  for (const [name, t] of Object.entries(tools)) {
    const run = t.execute
    if (!run) continue
    t.execute = async (input: any, options: any) => {
      const result = await run(input, options)
      if (!(result && typeof result === 'object' && (result as { ok?: boolean }).ok === false)) { try { after(name, result) } catch (e) { console.error('[watchdog] announce', e) } }
      return result
    }
  }
  return tools
}

/**
 * Registers providers for `*_API_KEY` variables. On first start (no layer configured yet), NUONUO_MODEL puts the layers on
 * that model of the first provider found in the environment; without it, they go on a model picked from that provider's
 * live list, in the background so a slow provider never holds up startup.
 */
export async function bootstrapModels(hub: ModelHub, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  hub.syncEnvProviders()
  const model = env.NUONUO_MODEL?.trim()
  const provider = hub.listProviders().find(p => p.keyEnv && p.hasKey && !DECISION_KINDS.includes(p.kind))
  if (!provider) return
  if (model) {
    if (hub.applyDefaultModel(provider.id, model)) console.log(`已将各层模型设为 ${provider.name} 的 ${model}（NUONUO_MODEL）`)
    return
  }
  void hub.applyLiveDefault(provider.id).then(picked => {
    if (picked) console.log(`已将各层模型设为 ${provider.name} 的 ${picked}（从供应商的实时模型列表选出，可在「设置 → 分层模型」更改）`)
  }, () => {})
}
