/**
 * SourceRegistry: owns the installed source kinds and their saved settings, starts and stops them, and serves the engine
 * (who may ask for work, outgoing messages through the `reply` effect) and the agents (tools, prompt text, environment).
 */
import { validateSurface, type AgentExtensions, type CalendarBackend, type Engine, type SourcePort, type Ticket, type ToolPolicy } from '@nuonuo/core'
import { kvGet, kvSet, schema, type Effects, type Store } from '@nuonuo/db'
import type { ToolSet } from 'ai'
import type { Health, OutgoingMessage, SavedFile, SourceContext, SourceKind } from './kind'

export interface SourceSettings { enabled: boolean; config: unknown }

export interface SecretPort { get(ref: string): string | undefined; set(ref: string, value: string): void; delete(ref: string): void }

/** What the settings form receives for a secret field. */
export const SECRET_SET = '••••••'

interface Instance { kind: SourceKind; ctx: SourceContext<any>; stop?: () => void | Promise<void>; abort: AbortController }

export class SourceRegistry implements SourcePort {
  private kinds = new Map<string, SourceKind>()
  /** Kinds from installed third-party plugins: they get the narrowed context (see `outsiderContext`). */
  private outsiders = new Set<string>()
  private instances = new Map<string, Instance>()
  private healths = new Map<string, Health>()
  private factsBy = new Map<string, Record<string, string>>()
  engine!: Engine
  /**
   * How an approval answered in a chat channel reaches the reviewer (wired by the daemon). The registry has already
   * checked that the source is a channel whose owner allowed approvals there; the hook checks the approval's task.
   */
  onApprovalAnswer?: (source: string, approvalId: string, approve: boolean, by: string) => void | Promise<void>

  /** Where `ctx.saveFile` keeps incoming files (the daemon's uploads folder). */
  files?: { save(input: { name: string; mime?: string; bytes: Uint8Array }): SavedFile | Promise<SavedFile> }

  /** Where secrets live, for the plugin sandbox (which keeps a sandboxed source's runtime secrets on its behalf). */
  get secretStore(): SecretPort | undefined { return this.secrets }

  /** P2 AC-10: whether a source is under an active server-side background pause (set by the daemon). */
  private isPaused: (sourceId: string) => boolean = () => false
  /** AbortControllers of instances stopped because of a pause: their late callbacks never write after resume either. */
  private pausedStops = new WeakSet<AbortController>()
  /** Sources stopped by a background pause; the next start after resume advances cursors instead of replaying backlog. */
  private pausedSources = new Set<string>()
  setPauseCheck(check: (sourceId: string) => boolean): void { this.isPaused = check }

  constructor(private store: Store, private effects: Effects, private secrets?: SecretPort) {
    effects.handle<OutgoingMessage & { source: string }>('reply', async payload => this.deliver(payload), { concurrency: 2, baseDelayMs: 5_000, maxDelayMs: 300_000 })
  }

  register(kind: SourceKind, opts: { thirdParty?: boolean } = {}): void {
    if (this.kinds.has(kind.id)) throw new Error(`source ${kind.id} already registered`)
    this.kinds.set(kind.id, kind)
    if (opts.thirdParty) this.outsiders.add(kind.id)
    else this.outsiders.delete(kind.id)
  }

  has(id: string): boolean { return this.kinds.has(id) }

  /** Server-side metadata for a credential input target: only a registered source's declared secret field. */
  credentialField(id: string, key: string): { sourceTitle: string; fieldLabel: string } | undefined {
    const kind = this.kinds.get(id)
    if (!kind) return undefined
    const field = kind.fields.find(f => f.key === key)
    if (!field || field.type !== 'secret') return undefined
    return { sourceTitle: kind.title, fieldLabel: field.label }
  }

  /** Removes a kind (a plugin being disabled), stopping it first. */
  async unregister(id: string): Promise<void> {
    await this.stop(id)
    this.kinds.delete(id)
    this.outsiders.delete(id)
  }

  /** Deletes a source's saved settings, state and secret fields (its plugin is being uninstalled). */
  forget(id: string, kind: SourceKind | undefined = this.kinds.get(id)): void {
    for (const key of this.secretKeys(kind)) this.secrets?.delete(`source:${id}:${key}`)
    for (const name of kvGet<string[]>(this.store, `source:${id}:__secrets`) ?? []) this.secrets?.delete(`source:${id}:runtime:${name}`)
    for (const { key } of this.store.db.select({ key: schema.kv.key }).from(schema.kv).all())
      if (key === `source:${id}` || key.startsWith(`source:${id}:`)) kvSet(this.store, key, null)
  }

  private secretKeys(kind: SourceKind | undefined): string[] {
    return kind?.fields.filter(f => f.type === 'secret').map(f => f.key) ?? []
  }

  /** Settings with secret values read back from the secret store (what the source itself sees). */
  private withSecrets(kind: SourceKind, config: Record<string, unknown>): Record<string, unknown> {
    const out = { ...config }
    for (const key of this.secretKeys(kind)) out[key] = this.secrets?.get(`source:${kind.id}:${key}`) ?? ''
    return out
  }

  list() {
    return [...this.kinds.values()].map(kind => {
      const saved = this.settings(kind.id)
      const config = { ...(saved.config as Record<string, unknown>) }
      for (const key of this.secretKeys(kind)) config[key] = this.secrets?.get(`source:${kind.id}:${key}`) ? SECRET_SET : ''
      const ctx = kind.authorized && (this.instances.get(kind.id)?.ctx ?? this.makeInstance(kind).ctx)
      const authorized = ctx ? kind.authorized!(ctx) : undefined
      const actions = (kind.actions ?? []).filter(a => !a.show || authorized === undefined || (a.show === 'authorized') === authorized)
      return { id: kind.id, title: kind.title, ...(kind.icon ? { icon: kind.icon } : {}), ...(kind.firstRun && !this.outsiders.has(kind.id) ? { firstRun: true } : {}), description: kind.description, fields: kind.fields, actions, authorized, enabled: saved.enabled, config,
        health: this.healths.get(kind.id) ?? { status: 'off', at: Date.now() }, facts: this.factsBy.get(kind.id) ?? {} }
    })
  }

  settings(id: string): SourceSettings {
    const kind = this.kinds.get(id)
    const saved = kvGet<SourceSettings>(this.store, `source:${id}`)
    const parsed = kind?.schema.safeParse(kind ? this.withSecrets(kind, (saved?.config ?? {}) as Record<string, unknown>) : {})
    return { enabled: saved?.enabled ?? kind?.defaultEnabled ?? false, config: parsed?.success ? parsed.data : kind?.schema.safeParse({}).data ?? {} }
  }

  /** Validates and saves a source's settings, then restarts it. */
  async save(id: string, input: SourceSettings): Promise<SourceSettings> {
    const kind = this.kinds.get(id)
    if (!kind) throw new Error(`没有来源 ${id}`)
    const config = { ...((input.config ?? {}) as Record<string, unknown>) }
    // Secret fields: a new value goes to the secret store; the masked placeholder keeps the stored one; empty clears it.
    for (const key of this.secretKeys(kind)) {
      const value = config[key]
      const ref = `source:${id}:${key}`
      if (typeof value === 'string' && value && value !== SECRET_SET) this.secrets?.set(ref, value)
      else if (value === '' || value === undefined) this.secrets?.delete(ref)
      config[key] = this.secrets?.get(ref) ?? ''
    }
    const parsed = kind.schema.safeParse(config)
    if (!parsed.success) throw new Error(parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '))
    const stored = { ...(parsed.data as Record<string, unknown>) }
    for (const key of this.secretKeys(kind)) delete stored[key]
    kvSet(this.store, `source:${id}`, { enabled: input.enabled, config: stored })
    // Still paused: keep the paused-source mark so the later resume advances cursors instead of replaying backlog.
    if (!this.isPaused(id)) this.pausedSources.delete(id)
    await this.stop(id)
    if (input.enabled) this.start(id)
    return this.settings(id)
  }

  /** Routes an HTTP request to a source's endpoint; undefined when it has none for this path. */
  async http(id: string, request: Request, path: string, info: { public: boolean; origin: string }): Promise<Response | undefined> {
    const kind = this.kinds.get(id)
    if (!kind?.http) return undefined
    const instance = this.instances.get(id) ?? this.makeInstance(kind)
    return kind.http(instance.ctx, request, path, info)
  }

  /** Stops one running source without changing its enabled setting (used when resume finds it unauthorized). */
  async stopSource(id: string): Promise<void> {
    await this.stop(id)
  }

  async pollNow(id: string): Promise<void> {
    const instance = this.instances.get(id)
    if (!instance) throw new Error(`来源 ${id} 未启用`)
    await instance.kind.poll?.(instance.ctx)
  }

  startAll(): void {
    for (const id of this.kinds.keys()) {
      if (!this.settings(id).enabled) continue
      if (this.isPaused(id)) {
        // Persisted pause across a restart: remember this source was paused so its later resume skips backlog.
        this.pausedSources.add(id)
        continue
      }
      this.start(id)
    }
  }

  /**
   * Stops running sources that are paused and starts enabled ones that are not (used after pause/resume/restart).
   * `skip` keeps blocked (unauthorized/disabled) sources stopped without even a transient start/pollOnce.
   */
  async syncPaused(opts: { skip?: Iterable<string>; resumed?: Iterable<string> } = {}): Promise<void> {
    const skip = new Set(opts.skip ?? [])
    const resumed = new Set(opts.resumed ?? [])
    for (const id of this.kinds.keys()) {
      if (this.isPaused(id)) {
        const running = this.instances.get(id)
        if (running) this.pausedStops.add(running.abort)
        this.pausedSources.add(id)
        await this.stop(id)
      } else if (this.settings(id).enabled && !this.instances.has(id) && !skip.has(id)) {
        const wasPaused = this.pausedSources.delete(id)
        this.start(id, wasPaused || resumed.has(id) ? { resumed: true } : undefined)
      }
    }
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.instances.keys()].map(id => this.stop(id)))
  }

  // ── SourcePort for the engine ──────────────────────────────────────────────

  allowed(source: string, actor: string): boolean {
    const instance = this.instances.get(source) ?? this.idleInstance(source)
    return instance?.kind.allowed?.(instance.ctx, actor) ?? false
  }

  isChannel(source: string): boolean {
    return Boolean(this.kinds.get(source)?.capabilities)
  }

  hasChannel(source: string): boolean {
    return Boolean(this.kinds.get(source)?.send)
  }

  send(message: OutgoingMessage & { source: string }): void {
    this.effects.enqueue('reply', message.messageId, message)
  }

  /** Running sources the owner asked to get notices in, with the thread each one starts them in. */
  noticeTargets(): { source: string; threadId: string }[] {
    return [...this.instances.values()].flatMap(i => {
      if (!i.kind.send || !i.kind.homeThread) return []
      try {
        const threadId = i.kind.homeThread(i.ctx)
        return threadId ? [{ source: i.kind.id, threadId }] : []
      } catch { return [] }
    })
  }

  /** Whether approvals for this source's tasks may be asked and answered in its chats (a channel, with the owner's switch on). */
  approvalsIn(source: string): boolean {
    const kind = this.kinds.get(source)
    return Boolean(kind?.capabilities && kind.send && this.settings(source).enabled && (this.settings(source).config as { approvals?: boolean })?.approvals === true)
  }

  // ── Extensions for the agents ──────────────────────────────────────────────

  /** The sources' prompts and tools for the agents; `toolPolicy` tells the permission gate what each tool does. */
  agentExtensions(): AgentExtensions {
    const running = () => [...this.instances.values()]
    const touches = (ticket: Ticket, kind: SourceKind) => this.engine.subscribersOfTicket(ticket.id).some(threadId => threadId.startsWith(`${kind.id}:`))
    return {
      routerPrompt: () => running().map(i => i.kind.routerPrompt?.(i.ctx)).filter(Boolean).join('\n\n'),
      routerTools: () => Object.assign({}, ...running().map(i => this.ownTools(i.kind, i.kind.routerTools?.(i.ctx) ?? {}))) as ToolSet,
      workerPrompt: ticket => running().filter(i => touches(ticket, i.kind)).map(i => i.kind.workerPrompt?.(i.ctx, ticket)).filter(Boolean).join('\n\n'),
      workerTools: (ticket, turn) => Object.assign({}, ...running().map(i => this.ownTools(i.kind, i.kind.workerTools?.(i.ctx, ticket, turn) ?? {}))) as ToolSet,
      toolPolicy: name => this.toolPolicy(name),
      workerEnv: ticket => Object.assign({}, ...running().filter(i => touches(ticket, i.kind)).map(i => i.kind.workerEnv?.(i.ctx, ticket) ?? {})),
      threadInfo: threadId => {
        const instance = this.instances.get(threadId.split(':')[0] ?? '')
        return instance?.kind.threadInfo?.(instance.ctx, threadId)
      },
    }
  }

  /** Calendars of the running sources that have one (Google Calendar through Gmail…), for the shared calendar tools. */
  calendars(): CalendarBackend[] {
    return [...this.instances.values()].flatMap(i => {
      if (!i.kind.calendar) return []
      try { return [{ ...i.kind.calendar(i.ctx), id: i.kind.id }] } catch { return [] }
    })
  }

  /**
   * What a source tool does, from its kind's declarations: `writes` act in the account (hidden at 只能看), `apps` reach
   * one of the owner's apps. A third-party source's writes are asked before each call, since the app cannot know what
   * they change.
   */
  toolPolicy(name: string): ToolPolicy | undefined {
    for (const kind of this.kinds.values()) {
      const write = kind.writes?.includes(name) ?? false
      const app = kind.apps?.[name]
      if (!write && !app) continue
      if (this.outsiders.has(kind.id) && !name.startsWith(`${kind.id}_`)) continue
      return { effect: write ? 'write' : 'read', source: kind.id, ...(app ? { app } : {}), ...(this.outsiders.has(kind.id) ? { thirdParty: true } : {}) }
    }
    return undefined
  }

  /** A third-party source's tools must be named `<id>_…`; others are dropped so they cannot pass for the app's own. */
  private ownTools(kind: SourceKind, tools: ToolSet): ToolSet {
    if (!this.outsiders.has(kind.id)) return tools
    const ok = Object.entries(tools).filter(([name]) => name.startsWith(`${kind.id}_`))
    if (ok.length < Object.keys(tools).length) console.warn(`[${kind.id}] 插件工具名必须以 ${kind.id}_ 开头，已忽略：${Object.keys(tools).filter(n => !n.startsWith(`${kind.id}_`)).join(', ')}`)
    return Object.fromEntries(ok)
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private start(id: string, opts?: { resumed?: boolean }): void {
    if (this.isPaused(id)) return
    const kind = this.kinds.get(id)!
    const instance = this.makeInstance(kind)
    this.instances.set(id, instance)
    instance.ctx.health('starting')
    try {
      const stop = kind.start(instance.ctx, opts)
      if (stop) instance.stop = stop
    } catch (error) {
      instance.ctx.health('error', error instanceof Error ? error.message : String(error))
    }
  }

  private async stop(id: string): Promise<void> {
    const instance = this.instances.get(id)
    if (!instance) return
    this.instances.delete(id)
    instance.abort.abort()
    await instance.stop?.()
    this.healths.set(id, { status: 'off', at: Date.now() })
  }

  /** A context for a configured but stopped source, so `allowed` and `send` keep working while it is off. */
  private idleInstance(id: string): Instance | undefined {
    const kind = this.kinds.get(id)
    return kind && this.settings(id).enabled ? this.makeInstance(kind) : undefined
  }

  private makeInstance(kind: SourceKind): Instance {
    const abort = new AbortController()
    const settings = this.settings(kind.id)
    const registry = this
    const outsider = this.outsiders.has(kind.id) ? outsiderContext(kind.id, this.engine) : undefined
    const blocked = () => registry.isPaused(kind.id) || registry.pausedStops.has(abort)
    // Late callbacks from a stopped/paused source must not write triggers or notices.
    const engineTarget = outsider ? outsider.engine : this.engine
    const engine = engineTarget
      ? new Proxy(engineTarget, {
          get: (target, prop) => {
            if (prop === 'receive') return (t: unknown) => blocked() ? { status: 'duplicate' as const, deliveredTo: [], routed: false } : (target as any).receive(t)
            const value = (target as any)[prop]
            return typeof value === 'function' ? value.bind(target) : value
          },
        }) as Engine
      : engineTarget
    const ctx: SourceContext<any> = {
      id: kind.id, config: settings.config, signal: abort.signal,
      engine, store: outsider ? outsider.store : this.store,
      state: {
        get: <T>(key: string) => kvGet<T>(registry.store, `source:${kind.id}:${key}`),
        set: (key: string, value: unknown) => kvSet(registry.store, `source:${kind.id}:${key}`, value),
      },
      facts: facts => { registry.factsBy.set(kind.id, { ...(registry.factsBy.get(kind.id) ?? {}), ...facts }) },
      health: (status, detail) => { registry.healths.set(kind.id, { status, ...(detail ? { detail } : {}), at: Date.now() }) },
      log: (...args) => console.log(`[${kind.id}]`, ...args),
      secret: {
        get: name => registry.secrets?.get(`source:${kind.id}:runtime:${name}`),
        set: (name, value) => { if (!registry.secrets) throw new Error('没有可用的密钥存储'); registry.secrets.set(`source:${kind.id}:runtime:${name}`, value) },
        delete: name => registry.secrets?.delete(`source:${kind.id}:runtime:${name}`),
      },
      approvals: {
        answer: async (id, approve, by) => {
          if (!registry.approvalsIn(kind.id)) throw new Error('这里没有开启回答确认')
          if (!registry.onApprovalAnswer) throw new Error('还不能在这里回答确认')
          await registry.onApprovalAnswer(kind.id, String(id), Boolean(approve), String(by).slice(0, 120))
        },
      },
      saveFile: async file => {
        if (!registry.files) throw new Error('没有附件文件夹')
        const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes as ArrayBufferLike)
        return registry.files.save({ name: String(file.name), ...(file.mime ? { mime: String(file.mime) } : {}), bytes })
      },
      notify: (text, opts) => {
        if (blocked()) return
        const conversationId = registry.engine.mirrorConversation(`${kind.id}:notices`, { title: opts?.title ?? `🔔 ${kind.title}` })
        const surface = opts?.surface ? validateSurface(opts.surface) : undefined
        registry.engine.reply({ conversationId, text, ...(surface ? { extra: { surface } } : {}) })
      },
    }
    return { kind, ctx, abort }
  }

  private async deliver(message: OutgoingMessage & { source: string }): Promise<void> {
    const instance = this.instances.get(message.source) ?? this.idleInstance(message.source)
    if (!instance?.kind.send) {
      this.engine.delivered(message.messageId, { ok: false, error: `来源 ${message.source} 未启用`, final: true })
      return
    }
    try {
      const result = await instance.kind.send(instance.ctx, message)
      if (result === 'gone') this.engine.delivered(message.messageId, { ok: false, error: '对方会话已不存在', final: true })
      else this.engine.delivered(message.messageId, { ok: true, ...(result.url ? { url: result.url } : {}) })
    } catch (error) {
      this.engine.delivered(message.messageId, { ok: false, error: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }
}

const ENGINE_FOR_PLUGINS = ['receive', 'followed', 'follow', 'threadClosed', 'mainConversation', 'conversationOfThread'] as const

/**
 * What a third-party plugin's source sees instead of the whole engine and database: it can report events and follow
 * threads only under its own `<id>:` prefix, see the threads it follows, and look up conversations. Anything else (the
 * database, ending tasks, writing memory, other sources' threads) throws, so a plugin cannot reach past its own channel.
 * Built-in sources keep the full context.
 */
export function outsiderContext(id: string, engine: Engine): { engine: Engine; store: Store } {
  const own = (threadId: string) => {
    if (typeof threadId !== 'string' || !threadId.startsWith(`${id}:`)) throw new Error(`插件来源 ${id} 只能使用以 "${id}:" 开头的线程，收到 ${String(threadId)}`)
  }
  const facade: Pick<Engine, typeof ENGINE_FOR_PLUGINS[number]> = {
    receive: t => {
      if (t.source !== id) throw new Error(`插件来源 ${id} 不能以 ${t.source} 的名义送来消息`)
      own(t.threadId)
      return engine.receive(t)
    },
    followed: () => engine.followed().filter(f => f.threadId.startsWith(`${id}:`)),
    follow: (ticketId, threadId, kind, info) => { own(threadId); engine.follow(ticketId, threadId, kind, info) },
    threadClosed: (threadId, outcome) => { own(threadId); engine.threadClosed(threadId, outcome) },
    mainConversation: () => engine.mainConversation(),
    conversationOfThread: threadId => engine.conversationOfThread(threadId),
  }
  const refuse = (what: string) => { throw new Error(`第三方插件不能使用 ${what}（见 docs/04-plugin-sdk.md 的「插件能用的接口」）`) }
  const narrowed = new Proxy(facade, {
    get: (target, prop) => (typeof prop === 'string' && prop in target ? (target as any)[prop] : typeof prop === 'string' ? refuse(`engine.${prop}`) : undefined),
  }) as unknown as Engine
  const store = new Proxy({}, { get: (_t, prop) => (typeof prop === 'string' && prop !== 'then' ? refuse('store') : undefined) }) as Store
  return { engine: narrowed, store }
}
