/**
 * 分层模型 (Figma 21 · 09, folded in §28 & §35): the main agent's model and thinking effort up front; every other layer
 * follows its model and uses its own role-matched thinking effort unless set under 高级选项.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Loader2, Plus, Settings2, Trash2, Undo2, XCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, type ModelReasoningInfo, type ModelRef, type Provider, type ReasoningLevel, type RoleConfig, type RoleId, type RoleSpec, type RolesResponse } from '../api'
import { fmtNum, fmtUsd } from '../ui'
import { Block, Btn, Foot, NumberInput, Page, Row, SaveBar, Section, SelectInput, Toggle } from './kit'
import { modelTag, useCatalog, useModelOptions, useProviders } from './hooks'
import { ModelPicker } from './ModelPicker'
import { tx } from '../i18n'

const EMPTY: RoleConfig = { chain: [], enabled: true }
type Resolved = RolesResponse['resolved'][keyof RolesResponse['resolved']]
const UI_LEVELS: ReasoningLevel[] = ['auto', 'none', 'low', 'medium', 'high', 'xhigh', 'provider-default']

function normalizeReasoning(r?: string): ReasoningLevel | undefined {
  if (!r) return undefined
  if (r === 'minimal') return 'low'
  if (r === 'max') return 'xhigh'
  return r as ReasoningLevel
}

function allowedLevels(info?: ModelReasoningInfo): ReasoningLevel[] {
  if (!info) return ['auto', 'none', 'low', 'medium', 'high', 'provider-default']
  const allowed = new Set(info.levels.map(l => normalizeReasoning(l) ?? l))
  return UI_LEVELS.filter(l => (l === 'none' ? info.canDisable && allowed.has('none') : allowed.has(l)))
}

function reasoningLabel(level: ReasoningLevel, isDefaultAuto = false): string {
  switch (normalizeReasoning(level) ?? level) {
    case 'auto': return isDefaultAuto ? tx('自动（默认）') : tx('自动')
    case 'none': return tx('不思考')
    case 'low': return tx('轻度')
    case 'medium': return tx('标准')
    case 'high': return tx('深度')
    case 'xhigh': return tx('超高')
    case 'provider-default': return tx('供应商默认')
    default: return level
  }
}

function reasoningDesc(level: ReasoningLevel): string {
  switch (normalizeReasoning(level) ?? level) {
    case 'auto': return tx('对话与任务分派直接响应，复杂分析时自动启用思考')
    case 'none': return tx('直接回答，延迟和 Token 消耗最低')
    case 'low': return tx('简短思考，适合日常快答与轻量判断')
    case 'medium': return tx('平衡思考深度与响应速度')
    case 'high': return tx('充分推演复杂逻辑、代码实现与多步规划')
    case 'xhigh': return tx('最高强度推理')
    case 'provider-default': return tx('不传思考参数，交由模型默认行为决定')
    default: return ''
  }
}

function roleDefaultOptionLabel(id: RoleId): string {
  switch (id) {
    case 'router': return tx('默认（自动）')
    case 'voice': return tx('默认（不思考）')
    case 'worker':
    case 'subagent': return tx('默认（深度思考）')
    case 'reviewer':
    case 'watchdog':
    case 'vision': return tx('默认（轻度思考）')
    case 'summarizer': return tx('默认（自动按任务）')
    case 'filter': return tx('默认（不思考）')
    default: return tx('默认')
  }
}

function roleDefaultDesc(id: RoleId): string {
  switch (id) {
    case 'router': return tx('对话与任务分派直接响应，复杂分析时自动启用思考')
    case 'voice': return tx('生成自然口语回复，默认不启用思考以降低延迟')
    case 'worker': return tx('后台执行具体任务，默认全力深度思考减少重试')
    case 'subagent': return tx('Worker 派生的子任务，默认延续深度推理')
    case 'reviewer':
    case 'watchdog':
    case 'vision': return tx('简短思考，适合日常快答与轻量判断')
    case 'summarizer': return tx('上下文压缩不思考，长记忆提炼轻度思考，点子与目标标准思考')
    case 'filter': return tx('直接回答，延迟和 Token 消耗最低')
    default: return ''
  }
}

function roleThinkingTag(s: RoleSpec, config: RoleConfig): string {
  const custom = normalizeReasoning(config.reasoning)
  if (custom) {
    switch (custom) {
      case 'auto': return tx('自动')
      case 'none': return tx('不思考')
      case 'low': return tx('轻度思考')
      case 'medium': return tx('标准思考')
      case 'high': return tx('深度思考')
      case 'xhigh': return tx('超高思考')
      case 'provider-default': return tx('供应商默认')
    }
  }
  switch (s.id) {
    case 'voice': return tx('不思考')
    case 'worker':
    case 'subagent': return tx('深度思考')
    case 'reviewer':
    case 'watchdog':
    case 'vision': return tx('轻度思考')
    case 'summarizer': return tx('自动按任务')
    case 'filter': return tx('不思考')
    default: return tx('自动')
  }
}

function roleSubFallback(id: RoleId): string {
  switch (id) {
    case 'voice': return tx('默认不启用思考，可单独配置对话模型')
    case 'worker': return tx('后台执行任务，默认使用深度思考以减少重试')
    case 'subagent': return tx('延续深度推理')
    case 'watchdog': return tx('快速巡检不阻塞主流程')
    case 'summarizer': return tx('上下文压缩不思考，长记忆提炼轻度思考')
    default: return ''
  }
}

export function Roles({ item }: { item?: string }) {
  const catalog = useCatalog()
  const providers = useProviders()
  const roles = useQuery({ queryKey: ['roles'], queryFn: () => api.get<RolesResponse>('/roles') })
  if (!catalog.data || !roles.data || !providers.data) return <Page title={tx('分层模型')}><div /></Page>
  if (!providers.data.providers.length) return <Page title={tx('分层模型')}><Section><Row label={tx('暂无模型供应商')} sub={tx('请先在「模型供应商」中添加。')} href="#/settings/providers" /></Section></Page>
  const specs = catalog.data.roles
  const labelOf = (id: string) => specs.find(s => s.id === id)?.label ?? id
  const usable = (spec: RoleSpec) => providers.data!.providers.filter(p => p.kind !== 'typesafe' || spec.id === 'reviewer')
  const spec = item ? specs.find(s => s.id === item) : undefined
  if (spec) return <div className="space-y-4">
    <div className="flex items-center gap-2.5">
      <a href="#/settings/roles" className="press inline-flex items-center gap-0.5 rounded-full bg-card px-2.5 py-1 text-xs font-medium text-fg hover:opacity-80"><ChevronLeft size={14} />{tx('分层模型')}</a>
      <span className="text-xs text-faint">{tx('设置 / 模型 / 分层模型 / {0}', short(spec.label))}</span>
    </div>
    <RoleDetail key={spec.id} spec={spec} labelOf={labelOf} config={roles.data.configs[spec.id] ?? EMPTY} resolved={roles.data.resolved[spec.id]} providers={usable(spec)} />
  </div>
  return <RoleList specs={specs} labelOf={labelOf} roles={roles.data} providers={usable(specs.find(s => s.id === 'router')!)} />
}

const ADVANCED_KEY = 'nuonuo.roles.advanced'
const readAdvanced = () => { try { return localStorage.getItem(ADVANCED_KEY) === '1' } catch { return false } }
const short = (label: string) => label.replace(/[（(].*[）)]$/, '').trim()

/**
 * Figma §28 & §35: the main agent's model and thinking effort are shown up front; every other layer follows its model and
 * uses its own default thinking strategy unless set under 高级选项, which opens in place (no motion) and is remembered.
 */
function RoleList({ specs, labelOf, roles, providers }: { specs: RoleSpec[]; labelOf(id: string): string; roles: RolesResponse; providers: Provider[] }) {
  const qc = useQueryClient()
  const [advanced, setAdvanced] = useState(readAdvanced)
  const toggle = () => { const next = !advanced; setAdvanced(next); try { localStorage.setItem(ADVANCED_KEY, next ? '1' : '0') } catch { /* private mode */ } }
  const rest = specs.filter(s => s.id !== 'router')
  const language = rest.filter(s => s.kind === 'language')
  const special = rest.filter(s => s.kind !== 'language')
  const configOf = (id: string) => roles.configs[id as keyof RolesResponse['configs']] ?? EMPTY
  const own = (s: RoleSpec) => configOf(s.id).chain.length > 0 && configOf(s.id).enabled
  const overridden = rest.filter(own)
  const reset = useMutation({
    mutationFn: () => Promise.all(language.filter(own).map(s => api.put(`/roles/${s.id}`, clean({ ...configOf(s.id), chain: [] })))),
    onSettled: () => qc.invalidateQueries({ queryKey: ['roles'] }),
  })
  const routerConfig = configOf('router')
  const routerResolved = roles.resolved.router
  const routerInfo = routerResolved?.reasoningInfo
  const routerLevels = allowedLevels(routerInfo)
  const rawRouterReasoning = normalizeReasoning(routerConfig.reasoning) ?? 'auto'
  const curRouterReasoning = routerLevels.includes(rawRouterReasoning) ? rawRouterReasoning : 'auto'
  const saveRouterReasoning = useMutation({
    mutationFn: (reasoning: ReasoningLevel) => api.put('/roles/router', clean({ ...routerConfig, reasoning })),
    onSettled: () => qc.invalidateQueries({ queryKey: ['roles'] }),
  })
  const extras = [
    routerConfig.chain.length > 1 && tx('备用 {0} 个', routerConfig.chain.length - 1),
    routerConfig.temperature !== undefined && tx('温度 {0}', routerConfig.temperature),
    (routerConfig.dailyTokenLimit || routerConfig.dailyCostLimitUsd) && tx('有上限'),
  ].filter(Boolean).join(' · ')

  const valueOf = (s: RoleSpec) => {
    const config = configOf(s.id)
    const resolved = roles.resolved[s.id]
    const model = config.enabled ? config.chain[0]?.model : undefined
    const thinking = s.kind === 'language' ? roleThinkingTag(s, config) : ''
    if (s.optional && (s.kind !== 'language' || s.id === 'voice') && !config.enabled) return <span className="text-[13px] text-faint">{tx('已关闭')}</span>
    if (model) {
      if (s.kind === 'language') {
        return <span className="inline-block max-w-[min(52vw,280px)] truncate text-[13px] text-faint"><span className="font-mono font-medium text-fg">{model}</span>{config.chain.length > 1 ? ` +${config.chain.length - 1}` : ''} · {thinking}</span>
      }
      return <span className="inline-block max-w-[min(52vw,280px)] truncate font-mono text-[13px] font-medium">{model}{config.chain.length > 1 ? <span className="font-sans font-normal text-faint"> +{config.chain.length - 1}</span> : null}</span>
    }
    if (s.optional && !s.inherits && s.kind === 'language') return <span className="inline-block max-w-[min(52vw,280px)] truncate text-[13px] text-faint">{`${tx('由主 Agent 处理')} · ${thinking}`}</span>
    if (resolved) {
      const followId = s.inherits ?? resolved.source
      const base = followId === 'router' ? tx('跟随主 Agent') : tx('跟随{0}', short(labelOf(followId)))
      return <span className="inline-block max-w-[min(52vw,280px)] truncate text-[13px] text-faint">{s.kind === 'language' ? `${base} · ${thinking}` : base}</span>
    }
    return <span className="text-[13px] text-faint">{s.optional ? tx('已关闭') : tx('未选择')}</span>
  }
  const layerSub = (s: RoleSpec) => {
    switch (s.id) {
      case 'voice': return <span className="line-clamp-1">{tx('将回复草稿转换为自然口语短消息 · 默认不启用思考，可单独配置对话模型')}</span>
      case 'worker': return <span className="line-clamp-1">{tx('执行具体任务 · 默认使用深度思考以减少重试')}</span>
      case 'subagent': return <span className="line-clamp-1">{tx('Worker 内部派生的子任务 · 延续深度推理')}</span>
      case 'filter': return <span className="line-clamp-1">{tx('筛选需要处理的外部事件 · 关闭时由主 Agent 处理')}</span>
      case 'reviewer': return <span className="line-clamp-1">{tx('审核高风险操作 · 建议使用与执行层不同的供应商')}</span>
      case 'watchdog': return <span className="line-clamp-1">{tx('检查任务是否有实质进展 · 快速巡检且不阻塞主流程')}</span>
      case 'summarizer': return <span className="line-clamp-1">{tx('上下文压缩不思考，长记忆提炼轻度思考')}</span>
      default: {
        const advice = s.advice || (!s.duty.includes('思考') ? roleSubFallback(s.id) : '')
        return <span className="line-clamp-1">{s.duty}{advice ? ` · ${advice}` : ''}</span>
      }
    }
  }
  const layerRow = (s: RoleSpec) => <Row key={s.id} href={`#/settings/roles/${s.id}`} label={s.label} sub={layerSub(s)}>{valueOf(s)}</Row>
  const overriddenNames = overridden.map(s => short(s.label)).join('、')

  return <Page title={tx('分层模型')}>
    <Section title={tx('主 Agent')} foot={tx('所有层默认都用这个模型，思考强度按各层职责自动匹配。')}>
      <MainModel config={routerConfig} providers={providers} />
      {routerConfig.chain.length > 0 && (routerInfo && !routerInfo.supported
        ? <Row label={tx('思考强度')} sub={tx('当前模型不支持调节思考强度')}>
          <span className="text-[13px] text-faint">{tx('由模型本身决定')}</span>
        </Row>
        : <Row label={tx('思考强度')} sub={reasoningDesc(curRouterReasoning)}>
          <SelectInput aria-label={tx('思考强度')} value={curRouterReasoning} disabled={saveRouterReasoning.isPending}
            onChange={e => saveRouterReasoning.mutate(e.target.value as ReasoningLevel)}>
            {routerLevels.map(l => <option key={l} value={l}>{reasoningLabel(l, true)}</option>)}
          </SelectInput>
        </Row>)}
      <Row href="#/settings/roles/router" label={tx('备用模型、温度、每天上限')} sub={tx('主模型失败时依次使用备用模型；未设置上限则不限制')}>
        <span className="inline-block max-w-[min(52vw,280px)] truncate text-[13px] text-faint">{extras || tx('未设置')}</span>
      </Row>
    </Section>
    <section>
      <div className="rounded-2xl bg-sunken px-4">
        <button type="button" onClick={toggle} aria-expanded={advanced} className="flex min-h-[52px] w-full items-center gap-3 py-2.5 text-left hover:opacity-80">
          <span className="flex size-5 shrink-0 items-center justify-center text-fg"><Settings2 size={16} /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm">{tx('高级选项')}</span>
            <span className="mt-0.5 block text-xs text-muted">
              {advanced
                ? (overridden.length ? tx('{0}已单独设置，其余跟随主 Agent · 收起后仍然生效', overriddenNames) : tx('收起后，单独设置的模型层仍然生效'))
                : overridden.length ? tx('{0}已单独设置，其余跟随主 Agent', overriddenNames)
                : tx('给执行、审核、摘要等层单独选模型；开启向量、听写、朗读')}
            </span>
          </span>
          {overridden.length
            ? <span className="shrink-0 rounded-full bg-panel px-2 py-0.5 text-[11px] text-muted">{tx('{0} 层单独设置', overridden.length)}</span>
            : <span className="shrink-0 text-[13px] text-faint">{tx('均跟随主 Agent')}</span>}
          {advanced ? <ChevronDown size={16} className="shrink-0 text-faint" /> : <ChevronRight size={16} className="shrink-0 text-faint" />}
        </button>
      </div>
    </section>
    {advanced && <>
      <section>
        <div className="mb-2 flex items-center gap-3">
          <h2 className="min-w-0 flex-1 text-[13px] text-muted">{tx('语言模型层')}</h2>
          {language.some(own) && <button type="button" disabled={reset.isPending} onClick={() => reset.mutate()} className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg disabled:opacity-50">
            <Undo2 size={13} />{tx('全部改回跟随主 Agent')}</button>}
        </div>
        <div className="rounded-2xl bg-sunken px-4">{language.map(layerRow)}</div>
        <Foot>{tx('打开模型层可单独配置模型、思考强度、备用模型、温度和每日上限。')}</Foot>
      </section>
      {special.length > 0 && <Section title={tx('需要独立模型的层')} foot={tx('这些功能需要配置对应的专用模型后才会启用。')}>{special.map(layerRow)}</Section>}
    </>}
  </Page>
}

/** The main agent's primary model, set in place; its backups, reasoning and limits stay on its own page. Saves once a model is named. */
function MainModel({ config, providers }: { config: RoleConfig; providers: Provider[] }) {
  const qc = useQueryClient()
  const first = config.chain[0] ?? { providerId: providers[0]?.id ?? '', model: '' }
  const [ref, setRef] = useState<ModelRef>(first)
  useEffect(() => setRef(first), [first.providerId, first.model])
  const provider = providers.find(p => p.id === ref.providerId)
  const options = useModelOptions(provider, 'router')
  const save = useMutation({
    mutationFn: (next: ModelRef) => api.put('/roles/router', clean({ ...config, chain: [next, ...config.chain.slice(1)] })),
    onSettled: () => qc.invalidateQueries({ queryKey: ['roles'] }),
  })
  const test = useMutation({ mutationFn: () => api.post<{ ok: boolean; latencyMs: number; error?: string }>('/models/test', { ...ref, kind: 'language' }) })
  const model = ref.model.trim()
  const dirty = Boolean(model) && (ref.providerId !== first.providerId || model !== first.model)
  // A model picked from the provider's list saves at once; one typed by hand waits for 保存 so a half-typed id never runs.
  useEffect(() => { if (dirty && options.models.includes(model)) save.mutate({ providerId: ref.providerId, model }) }, [ref.providerId, model])
  const change = (next: ModelRef) => { setRef(next); test.reset() }
  return <Block>
    <div className="flex flex-wrap items-center gap-2">
      <SelectInput value={ref.providerId} onChange={e => change({ providerId: e.target.value, model: '' })} className="w-[180px]" aria-label={tx('供应商')}>
        {providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </SelectInput>
      <ModelPicker className="min-w-48 flex-1" value={ref.model} onChange={model => change({ ...ref, model })} models={options.models} loading={options.loading}
        error={options.error} onRefresh={options.refresh} tag={m => modelTag(options.types[m])} />
      <Btn disabled={!ref.model || test.isPending} onClick={() => test.mutate()}>
        {test.isPending ? <Loader2 size={13} className="animate-spin" /> : test.data ? (test.data.ok ? <><CheckCircle2 size={13} className="text-ok" />{test.data.latencyMs}ms</> : <XCircle size={13} className="text-danger" />) : tx('测试')}
      </Btn>
      {dirty && !save.isPending && <Btn onClick={() => save.mutate({ providerId: ref.providerId, model })}>{tx('保存')}</Btn>}
    </div>
    {test.data && !test.data.ok && <div className="mt-1.5 text-xs whitespace-pre-line text-danger">{test.data.error?.slice(0, 400)}</div>}
    {save.error && <div className="mt-1.5 text-xs text-danger">{(save.error as Error).message}</div>}
  </Block>
}

function RoleDetail({ spec, labelOf, config, resolved, providers }: { spec: RoleSpec; labelOf(id: string): string; config: RoleConfig; resolved: Resolved; providers: Provider[] }) {
  const qc = useQueryClient()
  const [draft, setDraft] = useState<RoleConfig>(config)
  const { enabled: _dEn, ...draftRest } = draft
  const { enabled: _cEn, ...configRest } = config
  useEffect(() => setDraft(config), [JSON.stringify(configRest)])
  useEffect(() => setDraft(d => (d.enabled === config.enabled ? d : { ...d, enabled: config.enabled })), [config.enabled])
  const dirty = JSON.stringify(draftRest) !== JSON.stringify(configRest)
  const save = useMutation({ mutationFn: () => api.put(`/roles/${spec.id}`, clean(draft)), onSuccess: () => qc.invalidateQueries({ queryKey: ['roles'] }) })
  const toggleEnabled = useMutation({
    mutationFn: (enabled: boolean) => api.put(`/roles/${spec.id}`, clean({ ...config, enabled })),
    onMutate: enabled => {
      setDraft(d => ({ ...d, enabled }))
      qc.setQueryData<RolesResponse>(['roles'], old => old && {
        ...old,
        configs: { ...old.configs, [spec.id]: { ...(old.configs[spec.id] ?? EMPTY), enabled } },
      })
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['roles'] }),
  })
  const setChain = (chain: ModelRef[]) => setDraft(d => ({ ...d, chain }))
  const activeRef = (draft.chain[0]?.model.trim() ? draft.chain[0] : undefined) ?? resolved?.model
  const reasoningQuery = useQuery({
    queryKey: ['reasoning-info', activeRef?.providerId, activeRef?.model.trim()],
    queryFn: () => api.get<ModelReasoningInfo>(`/models/reasoning-info?providerId=${encodeURIComponent(activeRef!.providerId)}&model=${encodeURIComponent(activeRef!.model.trim())}`),
    enabled: spec.kind === 'language' && Boolean(activeRef?.providerId && activeRef?.model.trim()),
  })
  const info = reasoningQuery.data ?? (!draft.chain[0]?.model.trim() ? resolved?.reasoningInfo : undefined)
  const detailLevels = allowedLevels(info)
  const curReasoning = normalizeReasoning(draft.reasoning)
  const optNum = (k: 'temperature' | 'maxOutputTokens' | 'dailyTokenLimit' | 'dailyCostLimitUsd') => ({
    value: draft[k] ?? '', placeholder: k === 'temperature' ? (spec.id === 'voice' ? '0.88' : tx('默认')) : k === 'maxOutputTokens' ? tx('默认') : tx('不限'),
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft(d => ({ ...d, [k]: e.target.value === '' ? undefined : Number(e.target.value) })),
  })
  const detailSub = spec.id === 'voice'
    ? tx('负责把主 Agent 的回复意图转译成自然多泡口语；代码块与路径原样保留。')
    : `${spec.duty}${spec.advice ? ` · ${spec.advice}` : ''}`
  const modelFoot = spec.id === 'voice'
    ? tx('未单独指定时默认跟随主 Agent 模型；也可单配高语感对话模型（如 deepseek-chat / claude-sonnet-4-5）。')
    : draft.chain.length > 1 ? tx('主模型出错或超出上限时，按顺序换备用的。') : undefined
  const paramFoot = spec.id === 'voice'
    ? tx('声带层使用多轮样本续写（Multi-turn Few-Shot），默认关闭思考并将温度设为 0.88，以降低延迟并保持自然表达。')
    : spec.kind === 'language' && spec.id !== 'router'
      ? tx('未单独选模型时继承主 Agent 模型，但思考强度按本层职责默认使用「{0}」；也可手动固定为自动 / 不思考 / 轻度 / 标准 / 深度 / 超高。', roleThinkingTag(spec, EMPTY))
      : undefined
  const err = save.error ?? toggleEnabled.error
  return <Page title={spec.label}>
    <p className="-mt-3 text-[13px] text-muted">{detailSub}{resolved && resolved.today.tokens > 0 ? tx(' · 今天 {0} tokens{1}', fmtNum(resolved.today.tokens), resolved.today.costUsd ? `，${fmtUsd(resolved.today.costUsd)}` : '') : ''}</p>
    {spec.optional && <Section><Row label={spec.id === 'voice' ? tx('开启这一层') : tx('启用这一层')} sub={spec.id === 'voice' ? tx('关闭后跳过独立声带渲染，由主 Agent 直接发消息') : undefined}><Toggle label={spec.id === 'voice' ? tx('开启这一层') : tx('启用这一层')} checked={draft.enabled} disabled={toggleEnabled.isPending} onChange={enabled => toggleEnabled.mutate(enabled)} /></Row></Section>}
    <Section title={tx('首选模型')} foot={modelFoot}>
      {draft.chain.map((ref, i) => <ChainRow key={i} index={i} value={ref} role={spec.id} kind={spec.kind} providers={providers}
        onChange={v => setChain(draft.chain.map((r, j) => (j === i ? v : r)))} onRemove={() => setChain(draft.chain.filter((_, j) => j !== i))} />)}
      {!draft.chain.length && <Row label={spec.inherits ? (spec.inherits === 'router' && spec.id === 'voice' ? tx('跟随主 Agent') : tx('跟随{0}', labelOf(spec.inherits))) : tx('未选择模型')} sub={spec.optional && !spec.inherits ? tx('配置模型后启用此层') : tx('在下方选择独立模型')}>
        {(spec.inherits || !spec.optional) && resolved?.model.model && <span className="font-mono text-[13px] font-medium">{resolved.model.model}</span>}
      </Row>}
      {draft.chain.length < 5 && providers.length > 0 && <button type="button" onClick={() => setChain([...draft.chain, { providerId: providers[0]!.id, model: '' }])}
        className="flex min-h-[44px] w-full items-center gap-2 text-left text-sm text-muted hover:text-fg"><Plus size={16} />{draft.chain.length ? tx('添加备用模型') : tx('选择模型')}</button>}
    </Section>
    <Section title={tx('参数和上限')} foot={paramFoot}>
      {spec.kind === 'language' && <>
        {info && !info.supported
          ? <Row label={tx('思考强度')} sub={tx('当前模型不支持调节思考强度')}>
            <span className="text-[13px] text-faint">{tx('由模型本身决定')}</span>
          </Row>
          : <Row label={tx('思考强度')} sub={curReasoning ? reasoningDesc(curReasoning) : roleDefaultDesc(spec.id)}>
            <SelectInput aria-label={tx('思考强度')} className="w-[160px]" value={curReasoning ?? ''}
              onChange={e => setDraft(d => ({ ...d, reasoning: (e.target.value || undefined) as ReasoningLevel | undefined }))}>
              <option value="">{roleDefaultOptionLabel(spec.id)}</option>
              {detailLevels.map(l => <option key={l} value={l}>{reasoningLabel(l, false)}</option>)}
            </SelectInput>
          </Row>}
        <Row label={tx('温度')} sub={spec.id === 'voice' ? tx('默认温度 0.88，用于保持自然表达') : undefined}><NumberInput min={0} max={2} step={0.1} {...optNum('temperature')} aria-label={tx('温度')} /></Row>
        <Row label={tx('单次最大输出')} sub="token"><NumberInput min={1} className="w-[100px]" {...optNum('maxOutputTokens')} aria-label={tx('单次最大输出')} /></Row>
      </>}
      <Row label={tx('每天的 token 上限')}><NumberInput min={1} className="w-[120px]" {...optNum('dailyTokenLimit')} aria-label={tx('每天的 token 上限')} /></Row>
      <Row label={tx('每天的费用上限')} sub={tx('美元；需先在供应商中配置价格')}><NumberInput min={0} step="any" className="w-[100px]" {...optNum('dailyCostLimitUsd')} aria-label={tx('每天的费用上限')} /></Row>
    </Section>
    <SaveBar
      dirty={dirty}
      pending={save.isPending || draft.chain.some(r => !r.model.trim())}
      error={err}
      extra={!err && spec.optional ? <span className="mr-auto px-1 text-xs text-faint">{!dirty && (save.isSuccess || toggleEnabled.isSuccess) ? tx('已保存。') : tx('单独指定模型或调整参数后显示保存栏；开关即点即存。')}</span> : undefined}
      onReset={() => { setDraft(config); save.reset() }}
      onSave={() => save.mutate()}
    />
    {!spec.optional && !dirty && save.isSuccess && <Foot>{tx('已保存。')}</Foot>}
  </Page>
}

function ChainRow({ index, value, role, kind, providers, onChange, onRemove }: { index: number; value: ModelRef; role: string; kind: RoleSpec['kind']; providers: Provider[]; onChange(v: ModelRef): void; onRemove(): void }) {
  const provider = providers.find(p => p.id === value.providerId)
  const options = useModelOptions(provider, role)
  const test = useMutation({ mutationFn: () => api.post<{ ok: boolean; latencyMs: number; error?: string }>('/models/test', { ...value, kind }) })
  return <Block>
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-12 shrink-0 text-xs text-muted">{index === 0 ? tx('主模型') : tx('备用 {0}', index)}</span>
      <SelectInput value={value.providerId} onChange={e => onChange({ providerId: e.target.value, model: '' })} className="w-[180px]">
        {providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </SelectInput>
      <ModelPicker className="min-w-48 flex-1" value={value.model} onChange={model => onChange({ ...value, model })} models={options.models} loading={options.loading}
        error={options.error} onRefresh={options.refresh} tag={m => modelTag(options.types[m])} />
      <Btn disabled={!value.model || test.isPending} onClick={() => test.mutate()}>
        {test.isPending ? <Loader2 size={13} className="animate-spin" /> : test.data ? (test.data.ok ? <><CheckCircle2 size={13} className="text-ok" />{test.data.latencyMs}ms</> : <XCircle size={13} className="text-danger" />) : tx('测试')}
      </Btn>
      <button type="button" onClick={onRemove} className="text-faint hover:text-danger" aria-label={tx('移除')}><Trash2 size={14} /></button>
    </div>
    {test.data && !test.data.ok && <div className="mt-1.5 pl-14 text-xs whitespace-pre-line text-danger">{test.data.error?.slice(0, 400)}</div>}
  </Block>
}

function clean(c: RoleConfig): RoleConfig {
  return Object.fromEntries(Object.entries({ ...c, chain: c.chain.map(r => ({ ...r, model: r.model.trim() })) })
    .filter(([, v]) => v !== undefined && !(typeof v === 'number' && Number.isNaN(v)))) as unknown as RoleConfig
}
