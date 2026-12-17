/**
 * ModelHub: the one place that knows providers, keys and the per-layer configuration. Callers ask for a layer (`router`,
 * `worker`, ...) and get a model that applies the layer's settings, walks its fallback chain, enforces its daily budget and
 * records usage — so no other code ever handles an API key.
 */
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider'
import { APICallError } from '@ai-sdk/provider'
import { kvGet, kvSet, newId, schema, type Store } from '@nuonuo/db'
import { embed, generateSpeech, generateText, transcribe } from 'ai'
import { and, eq, gte, sql } from 'drizzle-orm'
import { DECISION_KINDS, DECISION_MODEL_SUGGESTIONS, isDecisionModel, KINDS, presetOf, type ProviderKind } from './catalog'
import type { EmbeddingModelV4 } from '@ai-sdk/provider'
import { defaultFactory, listProviderModels, type ModelFactory, type ProviderOptions, type ProviderRecord } from './factory'
import { ENV_PROVIDERS, ENV_REF, envVarOf } from './env'
import { DECISION_ROLES, defaultReasoningOf, resolveRole, roleSpec, ROLE_IDS, RoleConfigSchema, type ConcreteReasoning, type ModelRef, type ReasoningLevel, type ResolvedRole, type RoleConfig, type RoleId, type RoleKind } from './roles'
import type { SecretStore } from './secrets'
import { mergeCatalogs, MODEL_TYPES, pickDefaultModel, reasoningInfoOf, typeFromId, type LearnedReasoningCaps, type ModelInfo, type ModelPrice, type ModelReasoningInfo, type ModelType } from './discovery'
import { decisionEndpoints, systemOneClient, type SystemOneRequest, type SystemOneResponse } from './systemone'

export class ModelError extends Error {
  constructor(readonly code: 'no_model' | 'budget' | 'unknown_provider' | 'invalid', message: string) { super(message) }
}

export interface ProviderInput {
  kind: ProviderKind
  name: string
  baseUrl?: string | null
  /** `undefined` keeps the stored key, `null` or '' removes it. */
  apiKey?: string | null
  options?: ProviderOptions
}

export interface ProviderView extends Omit<ProviderRecord, 'secretRef'> { hasKey: boolean; keyHint?: string; keyEnv?: string }

export interface UsageSummaryRow { role: string; providerId: string; model: string; calls: number; failures: number
  inputTokens: number; outputTokens: number; cacheReadTokens: number; reasoningTokens: number; costUsd: number | null }

export type CallIntent = 'chat' | 'voice' | 'task' | 'triage' | 'distill' | 'ideas' | 'goals' | 'title' | 'compact' | 'filter' | 'review' | 'watchdog' | 'vision'
export interface CallContext { ref?: string; intent?: CallIntent }

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529])
export function isRetryable(error: unknown): boolean {
  if (APICallError.isInstance(error)) return error.isRetryable || (error.statusCode !== undefined && RETRYABLE.has(error.statusCode))
  const code = (error as { code?: string; cause?: { code?: string } })?.cause?.code ?? (error as { code?: string })?.code
  return ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'].includes(code ?? '')
    || (error instanceof Error && error.name === 'TimeoutError')
}

const REASONING_ERROR_FIELD = /reasoning_effort|reasoning|thinking|thinkingBudget|thinking_budget|budget_tokens|effort/i
const REASONING_ERROR_VALUE = /invalid.*value.*(none|minimal|xhigh|max)|unsupported.*parameter|unknown.*(field|parameter)|unrecognized.*argument|extra_forbidden/i
const RESPONSE_FORMAT_ERROR = /response_format|json_schema|json_object|structured output|responseMimeType|response_schema/i

export function isReasoningParamError(error: unknown): boolean {
  if (!APICallError.isInstance(error) || error.statusCode !== 400) return false
  const body = typeof error.responseBody === 'string' ? error.responseBody : ''
  const text = `${error.message} ${body}`
  if (RESPONSE_FORMAT_ERROR.test(text) && !REASONING_ERROR_FIELD.test(text)) return false
  return REASONING_ERROR_FIELD.test(text) || REASONING_ERROR_VALUE.test(text)
}

const DEEP_ANALYSIS_RE = /为什么|原理|对比|权衡|架构|方案|规划|排查|根因|设计|重构|优缺点|利弊|怎么选|深入|\b(why|trade-?off|architect|root cause|compare|design|analyze)\b/gi
const HIGH_COMPLEXITY_RE = /架构|根因|重构|权衡|排查|深入|\b(trade-?off|architect|root cause)\b/i
const CONDITIONAL_TIME_RE = /(?:如果|要是|假如|除非).*(?:就|那|否则|还是)|每隔|倒推|推算|时差|换算|下周[一二三四五六日天].*(?:之前|之后|前|后)/i

function extractLastUserText(options: LanguageModelV4CallOptions): string {
  const prompt = options.prompt
  if (!Array.isArray(prompt)) return ''
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (!msg || msg.role !== 'user') continue
    if (typeof (msg as { content?: unknown }).content === 'string') return (msg as unknown as { content: string }).content
    if (Array.isArray(msg.content)) {
      return msg.content.map(p => (p && typeof p === 'object' && 'text' in p && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n')
    }
  }
  return ''
}

/**
 * Maps `'auto'` reasoning to a concrete level in `< 1ms`: background calls use their explicit `context.intent`, while the
 * main `router` conversation classifies the latest user input / inbox batch locally with zero extra model calls.
 */
export function resolveAutoReasoning(role: RoleId, options: LanguageModelV4CallOptions, context: CallContext = {}): ConcreteReasoning {
  switch (context.intent) {
    case 'voice':
    case 'triage':
    case 'title':
    case 'compact':
    case 'filter':
      return 'none'
    case 'distill':
    case 'review':
    case 'watchdog':
    case 'vision':
      return 'low'
    case 'ideas':
    case 'goals':
      return 'medium'
    case 'task':
      return 'high'
    case 'chat':
    case undefined:
      break
  }

  if (role === 'worker' || role === 'subagent') return 'high'
  if (role === 'reviewer' || role === 'watchdog' || role === 'vision') return 'low'
  if (role === 'voice' || role === 'filter' || role === 'embedding' || role === 'transcribe' || role === 'speech') return 'none'

  const raw = extractLastUserText(options).replace(/\n*<now>[\s\S]*?<\/now>\s*$/i, '').trim()
  if (!raw) return 'none'

  const failedReports = (raw.match(/<report\b[^>]*\bstatus="(?:failed|blocked)"/gi) ?? []).length
    + (raw.match(/\bstatus:\s*(?:failed|blocked)\b/gi) ?? []).length
  if (failedReports >= 2) return 'high'

  let userText = raw
  if (/<(?:message|handback|proactive)\b/i.test(raw)) {
    const blocks = [...raw.matchAll(/<(?:message|handback|proactive)\b[^>]*>[\s\S]*?\ntext:\n([\s\S]*?)<\/(?:message|handback|proactive)>/gi)]
    userText = blocks.length ? blocks.map(m => m[1]!.trim()).join('\n') : raw
  } else if (/<(?:report|task_ended|recovery|retry|unsent|approval)\b/i.test(raw)) {
    if (failedReports === 1 || /<approval\b/i.test(raw)) return 'low'
    return 'none'
  }

  const cleaned = userText.replace(/\n*\[附件\][\s\S]*$/, '').trim()
  const withoutQuote = cleaned.replace(/^(?:>\s*.*\n?)+/, '').trim()
  const len = withoutQuote.length

  if (cleaned.includes('```') || len > 350) return 'high'

  const deepMatches = withoutQuote.match(DEEP_ANALYSIS_RE)
  if (deepMatches && len >= 14) {
    if (len > 40 || deepMatches.length >= 2 || HIGH_COMPLEXITY_RE.test(withoutQuote)) return 'high'
    return 'medium'
  }

  const hasQuoteCorrection = /^>\s+/m.test(cleaned) || /<(?:owner_recalled|regenerate)\b/i.test(raw)
  const openTasks = (raw.match(/^\s*-\s+tkt_[a-z0-9]+\b(?!.*\bended:)/gm) ?? []).length
  if (hasQuoteCorrection || openTasks >= 2 || (len >= 80 && len <= 350) || (len >= 12 && CONDITIONAL_TIME_RE.test(withoutQuote))) {
    return 'low'
  }

  return 'none'
}

interface CachedModels { at: number; models: ModelInfo[] }
const modelsKey = (providerId: string) => `models:${providerId}`
const reasoningCapsKey = (providerId: string, modelId: string) => `reasoning_caps:${providerId}:${modelId}`
const CATALOG_MAX_AGE = 24 * 3_600_000

const startOfDay = (now: number) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime() }

/** The origin a key would be sent to, or null for a missing or unparseable URL. */
function originOf(url: string | null | undefined): string | null {
  if (!url) return null
  try { return new URL(url).origin } catch { return null }
}

export class ModelHub {
  constructor(private store: Store, private secrets: SecretStore, private factory: ModelFactory = defaultFactory,
    private now: () => number = Date.now) {}

  // ── Providers ────────────────────────────────────────────────────────────

  listProviders(): ProviderView[] {
    return this.store.db.select().from(schema.providers).all().map(row => this.view(row as ProviderRecord))
  }

  getProvider(id: string): ProviderRecord {
    const row = this.store.db.select().from(schema.providers).where(eq(schema.providers.id, id)).get()
    if (!row) throw new ModelError('unknown_provider', `no provider ${id}`)
    return row as ProviderRecord
  }

  createProvider(input: ProviderInput): ProviderView {
    const id = newId('prv')
    const secretRef = input.apiKey ? `provider:${id}` : null
    if (secretRef) this.secrets.set(secretRef, input.apiKey!)
    this.store.db.insert(schema.providers).values({ id, kind: input.kind, name: input.name.trim(), baseUrl: input.baseUrl || null,
      secretRef, options: input.options ?? {} }).run()
    return this.view(this.getProvider(id))
  }

  updateProvider(id: string, input: Partial<ProviderInput>): ProviderView {
    const current = this.getProvider(id)
    let secretRef = current.secretRef
    if (input.apiKey !== undefined && secretRef?.startsWith(ENV_REF)) throw new ModelError('invalid', `这个供应商的密钥来自环境变量 ${secretRef.slice(ENV_REF.length)}，请修改环境变量`)
    // A stored key is only ever sent to the origin(s) the owner configured it for; moving the endpoint elsewhere requires a new key.
    if (secretRef && input.apiKey === undefined) this.assertKeyOrigin(current, input)
    if (input.apiKey !== undefined) {
      if (input.apiKey) { secretRef = `provider:${id}`; this.secrets.set(secretRef, input.apiKey) }
      else { if (secretRef) this.secrets.delete(secretRef); secretRef = null }
    }
    this.store.db.update(schema.providers).set({
      ...(input.kind ? { kind: input.kind } : {}), ...(input.name ? { name: input.name.trim() } : {}),
      ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl || null } : {}),
      ...(input.options ? { options: input.options } : {}), secretRef, updatedAt: this.now(),
    }).where(eq(schema.providers.id, id)).run()
    return this.view(this.getProvider(id))
  }

  private assertKeyOrigin(current: ProviderRecord, input: Partial<ProviderInput>): void {
    const kind = input.kind ?? current.kind
    const oldBase = current.baseUrl ?? KINDS[current.kind].baseUrl ?? null
    const nextBase = input.baseUrl !== undefined ? (input.baseUrl || null) : current.baseUrl
    const newBase = nextBase ?? KINDS[kind].baseUrl ?? null
    const oldOptions = current.options ?? {}
    const nextOptions = input.options ?? current.options ?? {}
    const oldDecisions = typeof oldOptions.decisionsUrl === 'string' && oldOptions.decisionsUrl.trim() ? oldOptions.decisionsUrl : null
    const newDecisions = typeof nextOptions.decisionsUrl === 'string' && nextOptions.decisionsUrl.trim() ? nextOptions.decisionsUrl : null
    const oldOrigins = new Set([originOf(oldBase), originOf(oldDecisions)].filter((origin): origin is string => origin !== null))
    const targets = [originOf(newBase), originOf(newDecisions)].filter((origin): origin is string => origin !== null)
    if (targets.some(origin => !oldOrigins.has(origin))) {
      if (current.secretRef?.startsWith(ENV_REF)) throw new ModelError('invalid', '不能将环境变量中的 API Key 发往新的地址，请另建供应商')
      throw new ModelError('invalid', '修改接口地址会把已保存的 API Key 发往新的域名；请同时重新填写 API Key 后再保存')
    }
  }

  /** Removes the provider, its key, and every layer chain entry that pointed at it. */
  deleteProvider(id: string): void {
    const current = this.getProvider(id)
    this.store.atomic(() => {
      for (const [role, config] of Object.entries(this.roleConfigs()) as [RoleId, RoleConfig][]) {
        const chain = config.chain.filter(ref => ref.providerId !== id)
        if (chain.length !== config.chain.length) this.saveRole(role, { ...config, chain })
      }
      this.store.db.delete(schema.providers).where(eq(schema.providers.id, id)).run()
      kvSet(this.store, modelsKey(id), null)
    })
    if (current.secretRef) this.secrets.delete(current.secretRef)
  }

  /**
   * Registers a provider for each known `*_API_KEY` variable that is set and not yet registered. Returns the ids created.
   * A provider whose variable was later unset stays, showing no key, so layer configuration survives a shell without it.
   */
  syncEnvProviders(env: NodeJS.ProcessEnv = process.env): string[] {
    const existing = new Set(this.store.db.select({ ref: schema.providers.secretRef }).from(schema.providers).all().map(r => r.ref))
    const created: string[] = []
    for (const spec of ENV_PROVIDERS) {
      const name = envVarOf(spec, env)
      if (!name || spec.env.some(n => existing.has(`${ENV_REF}${n}`))) continue
      const id = newId('prv')
      const baseUrl = (spec.baseUrlEnv && env[spec.baseUrlEnv]?.trim()) || spec.baseUrl || null
      this.store.db.insert(schema.providers).values({ id, kind: spec.kind, name: spec.name, baseUrl,
        secretRef: `${ENV_REF}${name}`, options: {} }).run()
      created.push(id)
    }
    return created
  }

  /** First start only: puts the main layer on `model` (the other layers inherit it); does nothing once any layer is configured. */
  applyDefaultModel(providerId: string, model: string): boolean {
    this.getProvider(providerId)
    if (this.configured()) return false
    this.saveRole('router', { enabled: true, chain: [{ providerId, model }] })
    return true
  }

  /**
   * Every model the provider serves, tagged by type, fetched live (newest first where the provider dates its models). Each
   * successful list is kept, so a provider that is briefly unreachable still offers what it served last time.
   */
  async listModels(id: string): Promise<ModelInfo[]> {
    const p = this.getProvider(id)
    const list = this.factory.listModels ? await this.factory.listModels(p, this.key(p)) : await listProviderModels(p, this.key(p))
    const models = mergeCatalogs(list.map(m => (typeof m === 'string' ? { id: m, type: typeFromId(m, p.kind) } : m)))
    kvSet(this.store, modelsKey(id), { at: this.now(), models } satisfies CachedModels)
    return models
  }

  /** The provider's last successful live list, if any. */
  cachedModels(id: string): { at: number; models: ModelInfo[] } | undefined {
    return kvGet<CachedModels>(this.store, modelsKey(id))
  }

  /**
   * First use only: when no layer has a model yet, puts the layers on a model picked from what the provider lists right
   * now (see {@link pickDefaultModel}), so a new install never starts on an id from an out-of-date table. Returns the model
   * set, or undefined when a layer is already configured, the provider serves decisions only or lists no chat model.
   */
  async applyLiveDefault(providerId: string): Promise<string | undefined> {
    const p = this.getProvider(providerId)
    if (DECISION_KINDS.includes(p.kind) || this.configured()) return undefined
    let models: ModelInfo[]
    try { models = await this.listModels(providerId) } catch { models = this.cachedModels(providerId)?.models ?? [] }
    const model = pickDefaultModel(models)
    return model && this.applyDefaultModel(providerId, model) ? model : undefined
  }

  /**
   * What the provider's list says about a model (context window, image input, price), from the last list fetched. When no
   * list was fetched in the last day, one is fetched in the background for next time. Undefined when nothing is known.
   */
  modelInfo(ref: ModelRef): ModelInfo | undefined {
    const cached = this.cachedModels(ref.providerId)
    if (!cached || this.now() - cached.at > CATALOG_MAX_AGE) this.refreshInBackground(ref.providerId)
    return cached?.models.find(m => m.id === ref.model)
  }

  private refreshing = new Map<string, number>()
  private refreshInBackground(providerId: string): void {
    const last = this.refreshing.get(providerId)
    if (last !== undefined && this.now() - last < 10 * 60_000) return
    this.refreshing.set(providerId, this.now())
    try { this.getProvider(providerId) } catch { return }
    void this.listModels(providerId).catch(() => { /* offline or no key: try again later */ })
  }

  /** Fetches every provider's list in the background (at start), so limits and prices are known before the first call. */
  refreshCatalogs(): void {
    for (const p of this.listProviders()) if (!DECISION_KINDS.includes(p.kind)) this.refreshInBackground(p.id)
  }

  /**
   * The smallest context window among the models a layer may run on (its chain after inheritance), when the provider lists
   * it for every one of them; undefined when any is unknown, so the caller keeps its own default.
   */
  contextWindow(role: RoleId): number | undefined {
    const chain = this.resolve(role)?.config.chain ?? []
    if (!chain.length) return undefined
    const windows = chain.map(ref => this.modelInfo(ref)?.context)
    return windows.every((w): w is number => w !== undefined) ? Math.min(...windows) : undefined
  }

  /** Whether a layer's primary model takes images: true or false where the provider says, undefined where it does not. */
  acceptsImages(role: RoleId): boolean | undefined {
    const ref = this.resolve(role)?.config.chain[0]
    return ref ? this.modelInfo(ref)?.vision : undefined
  }

  /** A model's price: what the owner set on the provider wins, else what the provider's list says. */
  priceOf(ref: ModelRef): ModelPrice | undefined {
    return this.getProvider(ref.providerId).options.prices?.[ref.model] ?? this.modelInfo(ref)?.price
  }

  private configured(): boolean {
    return Object.values(this.roleConfigs()).some(c => c.chain.length > 0)
  }

  /**
   * What the settings page offers for a provider: all its models (chat, embedding, rerank, Jev…) with each one's type,
   * newest first within a kind. With a layer, the models of the kind that layer runs come first: embedding models on the
   * embedding layer, decision models on the reviewer, chat models elsewhere. The reviewer is always offered Jev, since
   * gateways serve it without listing it, and a decision model is never offered on a layer that cannot use it. The list is
   * fetched live on every call; when that fails it falls back to the last list the provider gave, with the reason in `error` and the age of the fallback in `cachedAt`.
   */
  async modelOptions(id: string, role?: RoleId): Promise<{ models: string[]; types: Record<string, ModelType>; error?: string; cachedAt?: number }> {
    const p = this.getProvider(id)
    let live: ModelInfo[] = []
    let error: string | undefined
    let cachedAt: number | undefined
    try { live = await this.listModels(id) } catch (e) {
      error = describeError(e)
      const cached = this.cachedModels(id)
      if (cached) { live = cached.models; cachedAt = cached.at }
    }
    const decisionLayer = role !== undefined && DECISION_ROLES.includes(role)
    const typed = (m: string): ModelInfo => ({ id: m, type: typeFromId(m, p.kind) })
    const suggested = [
      ...(decisionLayer && !live.some(m => m.type === 'decision') ? DECISION_MODEL_SUGGESTIONS : []),
      ...(presetOf(p.kind, p.baseUrl)?.suggestedModels ?? []),
    ].map(typed)
    const seen = new Set<string>()
    let all = [...suggested, ...live].filter(m => !seen.has(m.id) && seen.add(m.id))
    if (role !== undefined && !decisionLayer) all = all.filter(m => m.type !== 'decision')
    const kind = role === undefined ? 'language' : roleSpec(role).kind
    const first: ModelType = decisionLayer ? 'decision' : kind === 'embedding' ? 'embedding' : kind === 'transcription' || kind === 'speech' ? 'audio' : 'chat'
    const rank = (t: ModelType) => (t === first ? -1 : t === 'chat' ? 0 : MODEL_TYPES.indexOf(t) + 1)
    all = all.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m.type) - rank(b.m.type) || a.i - b.i).map(({ m }) => m)
    const result = { models: all.map(m => m.id), types: Object.fromEntries(all.map(m => [m.id, m.type])) as Record<string, ModelType> }
    return error === undefined ? result : { ...result, error, ...(cachedAt === undefined ? {} : { cachedAt }) }
  }

  /**
   * Sends a tiny request through one provider/model, bypassing layers, budgets and the ledger. `kind: 'embedding'` calls the
   * embeddings endpoint: an embedding model sent to the chat endpoint is rejected by most providers as a missing model.
   * Without `kind` (the provider page's connection test) it is guessed from the model id.
   */
  async testModel(ref: ModelRef, kind: RoleKind = guessModelKind(ref.model)): Promise<{ ok: true; latencyMs: number; text: string } | { ok: false; latencyMs: number; error: string }> {
    const started = this.now()
    try {
      const p = this.getProvider(ref.providerId)
      if (isDecisionModel(p.kind, ref.model)) {
        const result = await this.systemOneClient(p)({ model: ref.model, state: 'The owner asked to list the files in the project directory.',
          questions: { ok: { type: 'noul', instructions: 'This is a harmless request.' } } }, { abortSignal: AbortSignal.timeout(30_000) })
        const answer = result.answers?.ok
        return { ok: true, latencyMs: this.now() - started, text: `${result.model ?? ref.model}${answer?.type === 'noul' ? ` · noul ${answer.noul.toFixed(2)}` : ''}` }
      }
      if (kind === 'speech') {
        const result = await generateSpeech({ model: this.audio(p, 'speech', ref.model), text: '你好', maxRetries: 0, abortSignal: AbortSignal.timeout(30_000) })
        return { ok: true, latencyMs: this.now() - started, text: `${Math.round(result.audio.uint8Array.byteLength / 1024)} KB ${result.audio.format}` }
      }
      if (kind === 'transcription') {
        await transcribe({ model: this.audio(p, 'transcription', ref.model), audio: SILENCE, maxRetries: 0, abortSignal: AbortSignal.timeout(30_000) })
        return { ok: true, latencyMs: this.now() - started, text: '能听写' }
      }
      if (kind === 'embedding') {
        const result = await embed({ model: this.factory.embedding(p, this.key(p), ref.model), value: 'ping', maxRetries: 0,
          abortSignal: AbortSignal.timeout(30_000) })
        return { ok: true, latencyMs: this.now() - started, text: `${result.embedding.length} 维向量` }
      }
      const result = await generateText({ model: this.factory.language(p, this.key(p), ref.model), prompt: 'Reply with the single word: OK',
        maxOutputTokens: 256, maxRetries: 0, abortSignal: AbortSignal.timeout(30_000) })
      return { ok: true, latencyMs: this.now() - started, text: result.text.trim().slice(0, 200) }
    } catch (error) {
      return { ok: false, latencyMs: this.now() - started, error: withHint(describeError(error), kind) }
    }
  }

  // ── Layers ───────────────────────────────────────────────────────────────

  roleConfigs(): Partial<Record<RoleId, RoleConfig>> {
    const out: Partial<Record<RoleId, RoleConfig>> = {}
    for (const row of this.store.db.select().from(schema.modelRoles).all()) {
      if ((ROLE_IDS as readonly string[]).includes(row.role)) out[row.role as RoleId] = RoleConfigSchema.parse(row.config)
    }
    return out
  }

  saveRole(role: RoleId, input: unknown): RoleConfig {
    if (!ROLE_IDS.includes(role)) throw new ModelError('invalid', `unknown layer ${role}`)
    const parsed = RoleConfigSchema.safeParse(input)
    if (!parsed.success) throw new ModelError('invalid', parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '))
    for (const ref of parsed.data.chain) {
      const p = this.getProvider(ref.providerId)
      if (isDecisionModel(p.kind, ref.model) && !DECISION_ROLES.includes(role)) {
        throw new ModelError('invalid', `${p.name} 的 ${ref.model} 是决策模型，只能用于${DECISION_ROLES.map(r => roleSpec(r).label).join('、')}，不能用于${roleSpec(role).label}`)
      }
    }
    this.store.db.insert(schema.modelRoles).values({ role, config: parsed.data, updatedAt: this.now() })
      .onConflictDoUpdate({ target: schema.modelRoles.role, set: { config: parsed.data, updatedAt: this.now() } }).run()
    return parsed.data
  }

  resolve(role: RoleId): ResolvedRole | undefined {
    return resolveRole(role, this.roleConfigs())
  }

  /** Reasoning capability descriptor for a provider/model pair (or the generic default when `ref` is omitted). */
  reasoningInfo(ref?: ModelRef): ModelReasoningInfo {
    if (!ref || !ref.providerId || !ref.model) return reasoningInfoOf()
    let kind: ProviderKind | undefined
    try { kind = this.getProvider(ref.providerId).kind } catch { /* unknown provider */ }
    const listed = this.modelInfo(ref)
    const learned = this.learnedReasoningCaps(ref)
    return reasoningInfoOf(kind, ref.model, listed, learned)
  }

  private learnedReasoningCaps(ref: ModelRef): LearnedReasoningCaps | undefined {
    return kvGet<LearnedReasoningCaps>(this.store, reasoningCapsKey(ref.providerId, ref.model))
  }

  private updateLearnedReasoningCaps(ref: ModelRef, patch: Partial<LearnedReasoningCaps>): LearnedReasoningCaps {
    const next: LearnedReasoningCaps = { ...(this.learnedReasoningCaps(ref) ?? {}), ...patch }
    kvSet(this.store, reasoningCapsKey(ref.providerId, ref.model), next)
    return next
  }

  /**
   * The model for a layer. It applies the layer's reasoning/temperature/max tokens unless the call sets them, refuses calls
   * past the daily budget, tries the chain in order on retryable failures (for streams, only before the first chunk),
   * self-heals on 400 reasoning parameter rejections (caching learned limits in SQLite), and writes one ledger row per attempt.
   */
  model(role: RoleId, context: CallContext = {}): LanguageModelV4 {
    const resolved = this.resolve(role)
    if (!resolved) throw new ModelError('no_model', `layer ${role} has no model configured`)
    const hub = this
    const first = resolved.config.chain[0]!

    const resolveCallReasoning = (ref: ModelRef, options: LanguageModelV4CallOptions): ConcreteReasoning | undefined => {
      const raw = (options.reasoning as ReasoningLevel | undefined) ?? resolved.config.reasoning ?? defaultReasoningOf(role)
      if (!raw || raw === 'provider-default') return undefined
      const info = hub.reasoningInfo(ref)
      if (!info.supported) return undefined
      let concrete: ConcreteReasoning = raw === 'auto' ? resolveAutoReasoning(role, options, context) : raw
      if (concrete === 'provider-default') return undefined
      if (concrete === 'minimal') concrete = 'low'
      if (concrete === 'none' && !info.canDisable) concrete = 'low'
      if ((concrete === 'xhigh' || concrete === 'max') && !info.levels.includes('xhigh')) concrete = 'high'
      return concrete
    }

    const buildOptions = (p: ProviderRecord, options: LanguageModelV4CallOptions, reasoning: ConcreteReasoning | undefined): LanguageModelV4CallOptions => {
      const maxOutputTokens = options.maxOutputTokens ?? resolved.config.maxOutputTokens
      const temperature = options.temperature ?? resolved.config.temperature
      const activeThinking = reasoning !== undefined && reasoning !== 'none'
      const omitTemp = p.kind === 'anthropic' && activeThinking
      const out: LanguageModelV4CallOptions = { ...options }
      if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens
      if (omitTemp) delete out.temperature
      else if (temperature !== undefined) out.temperature = temperature
      if (reasoning !== undefined) out.reasoning = reasoning as any
      else delete out.reasoning
      return out
    }

    const callWithHealing = async <T>(p: ProviderRecord, ref: ModelRef, options: LanguageModelV4CallOptions, invoke: (opts: LanguageModelV4CallOptions) => PromiseLike<T>): Promise<T> => {
      let opts = buildOptions(p, options, resolveCallReasoning(ref, options))
      for (;;) {
        try {
          return await invoke(opts)
        } catch (error) {
          const sentReasoning = opts.reasoning as string | undefined
          if (!sentReasoning || !isReasoningParamError(error)) throw error
          if (sentReasoning === 'none') {
            hub.updateLearnedReasoningCaps(ref, { minLevel: 'low' })
            opts = buildOptions(p, options, 'low')
            continue
          }
          if (sentReasoning === 'xhigh' || sentReasoning === 'max') {
            hub.updateLearnedReasoningCaps(ref, { maxLevel: 'high' })
            opts = buildOptions(p, options, 'high')
            continue
          }
          hub.updateLearnedReasoningCaps(ref, { unsupported: true })
          opts = buildOptions(p, options, undefined)
        }
      }
    }

    async function attempt<T>(run: (model: LanguageModelV4, ref: ModelRef, p: ProviderRecord) => Promise<T>): Promise<T> {
      hub.checkBudget(role, resolved!.config)
      let lastError: unknown
      for (const [index, ref] of resolved!.config.chain.entries()) {
        let model: LanguageModelV4
        let p: ProviderRecord
        try {
          p = hub.getProvider(ref.providerId)
          model = hub.factory.language(p, hub.key(p), ref.model)
        } catch (error) { lastError = error; continue }
        try {
          return await run(model, ref, p)
        } catch (error) {
          lastError = error
          hub.record(role, ref, undefined, context, error)
          const last = index === resolved!.config.chain.length - 1
          if (last || !isRetryable(error)) throw error
        }
      }
      throw lastError
    }

    return {
      specificationVersion: 'v4',
      provider: `nuonuo.${role}`,
      modelId: first.model,
      supportedUrls: {},
      doGenerate: options => attempt(async (model, ref, p) => {
        const result = await callWithHealing(p, ref, options, opts => model.doGenerate(opts))
        hub.record(role, ref, result.usage, context)
        return result
      }),
      doStream: options => attempt(async (model, ref, p) => {
        const result = await callWithHealing(p, ref, options, opts => model.doStream(opts))
        let recorded = false
        const stream = result.stream.pipeThrough(new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
          transform(part, controller) {
            if (part.type === 'finish' && !recorded) { recorded = true; hub.record(role, ref, part.usage, context) }
            if (part.type === 'error' && !recorded) { recorded = true; hub.record(role, ref, undefined, context, part.error) }
            controller.enqueue(part)
          },
          flush() { if (!recorded) hub.record(role, ref, undefined, context, new Error('stream ended without usage')) },
        }))
        return { ...result, stream }
      }),
    }
  }

  /** Whether a layer's primary model is a decision model (TypeSafe Jev) rather than a language model. */
  usesDecisionModel(role: RoleId): boolean {
    const ref = this.resolve(role)?.config.chain[0]
    if (!ref) return false
    try { return isDecisionModel(this.getProvider(ref.providerId).kind, ref.model) } catch { return false }
  }

  /**
   * Asks a layer's decision model (System One API). Like `model()`, it enforces the daily budget, tries the layer's
   * decision-model entries in order on retryable failures, and writes one ledger row per attempt.
   */
  async systemOne(role: RoleId, request: Omit<SystemOneRequest, 'model'>, context: CallContext = {}): Promise<SystemOneResponse> {
    const resolved = this.resolve(role)
    if (!resolved) throw new ModelError('no_model', `layer ${role} has no model configured`)
    const chain = resolved.config.chain.filter(ref => { try { return isDecisionModel(this.getProvider(ref.providerId).kind, ref.model) } catch { return false } })
    if (!chain.length) throw new ModelError('no_model', `layer ${role} has no decision model configured`)
    this.checkBudget(role, resolved.config)
    let lastError: unknown
    for (const [index, ref] of chain.entries()) {
      try {
        const result = await this.systemOneClient(this.getProvider(ref.providerId))({ ...request, model: ref.model })
        const input = result.usage?.input_tokens ?? 0
        const output = result.usage?.output_tokens ?? 0
        this.record(role, ref, { inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: output, text: output, reasoning: 0 } }, context)
        return result
      } catch (error) {
        lastError = error
        this.record(role, ref, undefined, context, error)
        if (index === chain.length - 1 || !isRetryable(error)) throw error
      }
    }
    throw lastError
  }

  /**
   * Speech to text through the `transcribe` layer: undefined when the owner set no model for it. Tries the chain in
   * order on retryable failures and writes a ledger row per attempt (no tokens; the provider bills by duration).
   */
  async transcribe(audio: Uint8Array, context: CallContext = {}): Promise<{ text: string; language?: string } | undefined> {
    return this.audioCall('transcribe', context, async ref => {
      const result = await transcribe({ model: this.audio(this.getProvider(ref.providerId), 'transcription', ref.model), audio, maxRetries: 0, abortSignal: AbortSignal.timeout(120_000) })
      return { text: result.text.trim(), ...(result.language ? { language: result.language } : {}) }
    })
  }

  /** Text to speech through the `speech` layer: undefined when the owner set no model for it. */
  async speak(text: string, options: { voice?: string; format?: string } = {}, context: CallContext = {}): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
    return this.audioCall('speech', context, async ref => {
      const result = await generateSpeech({ model: this.audio(this.getProvider(ref.providerId), 'speech', ref.model), text: text.slice(0, 4000),
        ...(options.voice ? { voice: options.voice } : {}), ...(options.format ? { outputFormat: options.format } : {}), maxRetries: 0, abortSignal: AbortSignal.timeout(120_000) })
      return { bytes: result.audio.uint8Array, mime: result.audio.mediaType || `audio/${result.audio.format}` }
    })
  }

  private async audioCall<T>(role: 'transcribe' | 'speech', context: CallContext, run: (ref: ModelRef) => Promise<T>): Promise<T | undefined> {
    const resolved = this.resolve(role)
    if (!resolved?.config.chain.length) return undefined
    this.checkBudget(role, resolved.config)
    const chain = resolved.config.chain
    let lastError: unknown
    for (const [index, ref] of chain.entries()) {
      try {
        const result = await run(ref)
        this.record(role, ref, undefined, context)
        return result
      } catch (error) {
        lastError = error
        this.record(role, ref, undefined, context, error)
        if (index === chain.length - 1 || !isRetryable(error)) throw error
      }
    }
    throw lastError
  }

  private audio(p: ProviderRecord, kind: 'transcription', model: string): ReturnType<NonNullable<ModelFactory['transcription']>>
  private audio(p: ProviderRecord, kind: 'speech', model: string): ReturnType<NonNullable<ModelFactory['speech']>>
  private audio(p: ProviderRecord, kind: 'transcription' | 'speech', model: string) {
    const make = (this.factory[kind] ?? defaultFactory[kind])!
    return make(p, this.key(p), model)
  }

  private systemOneClient(p: ProviderRecord) {
    return this.factory.systemOne?.(p, this.key(p)) ?? systemOneClient(decisionEndpoints(p.baseUrl, p.kind, p.options.decisionsUrl), this.key(p), p.options.headers)
  }

  // ── Usage ────────────────────────────────────────────────────────────────

  usageSince(since: number): UsageSummaryRow[] {
    return this.store.sqlite.prepare(`SELECT role, provider_id AS providerId, model, count(*) AS calls, sum(ok = 0) AS failures,
        sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens, sum(cache_read_tokens) AS cacheReadTokens,
        sum(reasoning_tokens) AS reasoningTokens, sum(cost_usd) AS costUsd
      FROM usage_ledger WHERE at >= ? GROUP BY role, provider_id, model ORDER BY role, model`).all(since) as UsageSummaryRow[]
  }

  usageToday(role: RoleId): { tokens: number; costUsd: number } {
    const row = this.store.db.select({
      tokens: sql<number>`coalesce(sum(${schema.usageLedger.inputTokens} + ${schema.usageLedger.outputTokens}), 0)`,
      cost: sql<number>`coalesce(sum(${schema.usageLedger.costUsd}), 0)`,
    }).from(schema.usageLedger).where(and(eq(schema.usageLedger.role, role), gte(schema.usageLedger.at, startOfDay(this.now())))).get()
    return { tokens: row?.tokens ?? 0, costUsd: row?.cost ?? 0 }
  }

  private checkBudget(role: RoleId, config: RoleConfig): void {
    if (config.dailyTokenLimit === undefined && config.dailyCostLimitUsd === undefined) return
    const today = this.usageToday(role)
    if (config.dailyTokenLimit !== undefined && today.tokens >= config.dailyTokenLimit) {
      throw new ModelError('budget', `layer ${role} reached its daily token limit (${today.tokens}/${config.dailyTokenLimit})`)
    }
    if (config.dailyCostLimitUsd !== undefined && today.costUsd >= config.dailyCostLimitUsd) {
      throw new ModelError('budget', `layer ${role} reached its daily cost limit ($${today.costUsd.toFixed(4)}/$${config.dailyCostLimitUsd})`)
    }
  }

  private record(role: RoleId, ref: ModelRef, usage: LanguageModelV4Usage | undefined, context: CallContext, error?: unknown): void {
    const input = usage?.inputTokens.total ?? 0
    const output = usage?.outputTokens.total ?? 0
    const cacheRead = usage?.inputTokens.cacheRead ?? 0
    const cacheWrite = usage?.inputTokens.cacheWrite ?? 0
    let cost: number | null = null
    try {
      const price = this.priceOf(ref)
      if (price && usage) {
        const noCache = usage.inputTokens.noCache ?? Math.max(0, input - cacheRead - cacheWrite)
        cost = (noCache * (price.input ?? 0) + output * (price.output ?? 0) + cacheRead * (price.cacheRead ?? price.input ?? 0)
          + cacheWrite * (price.cacheWrite ?? price.input ?? 0)) / 1_000_000
      }
    } catch { /* provider deleted meanwhile */ }
    this.store.db.insert(schema.usageLedger).values({
      at: this.now(), role, providerId: ref.providerId, model: ref.model, inputTokens: input, outputTokens: output,
      cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, reasoningTokens: usage?.outputTokens.reasoning ?? 0,
      costUsd: cost, ref: context.ref ?? null, ok: !error, error: error ? describeError(error).slice(0, 500) : null,
    }).run()
  }

  /** The embedding layer's model, when one is configured (memory search falls back to keywords without it). */
  embeddingModel(): EmbeddingModelV4 | undefined {
    const resolved = this.resolve('embedding')
    const ref = resolved?.config.chain[0]
    if (!resolved || !ref) return undefined
    try { const p = this.getProvider(ref.providerId); return this.factory.embedding(p, this.key(p), ref.model) } catch { return undefined }
  }

  private key(p: ProviderRecord): string | undefined {
    return p.secretRef ? this.secrets.get(p.secretRef) : undefined
  }

  private view(p: ProviderRecord): ProviderView {
    const { secretRef, ...rest } = p
    const key = secretRef ? this.secrets.get(secretRef) : undefined
    return { ...rest, hasKey: Boolean(key), ...(key ? { keyHint: `…${key.slice(-4)}` } : {}),
      ...(secretRef?.startsWith(ENV_REF) ? { keyEnv: secretRef.slice(ENV_REF.length) } : {}) }
  }
}

/** Half a second of 16 kHz mono silence (WAV), for testing a transcription model without a recording. */
const SILENCE = (() => {
  const samples = 8000
  const b = Buffer.alloc(44 + samples * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + samples * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples * 2, 40)
  return new Uint8Array(b)
})()

export function describeError(error: unknown): string {
  if (APICallError.isInstance(error)) {
    const body = typeof error.responseBody === 'string' ? error.responseBody.slice(0, 300) : ''
    return `${error.statusCode ?? ''} ${error.message}${body ? ` — ${body}` : ''}`.trim()
  }
  return error instanceof Error ? error.message : String(error)
}

/** Whether a model id names an embedding model (text-embedding-3-small, BAAI/bge-m3, nomic-embed-text, …). */
export function guessModelKind(model: string): 'language' | 'embedding' {
  return typeFromId(model) === 'embedding' ? 'embedding' : 'language'
}

/** Adds a hint to "model does not exist" style failures, the usual sign of a chat model on the embedding layer or the reverse. */
function withHint(message: string, kind: RoleKind): string {
  if (!/(model[^.]*(not exist|not found|does not exist)|unknown model|invalid model|模型不存在)/i.test(message)) return message
  return kind === 'embedding'
    ? `${message}\n提示：向量层需要 embedding 模型（例如 SiliconFlow 的 BAAI/bge-m3），对话模型不能用于向量；请核对模型 id 与供应商模型列表一致。`
    : `${message}\n提示：请核对模型 id 与供应商模型列表一致；embedding 模型只能用于向量层。`
}
