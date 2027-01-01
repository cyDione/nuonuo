/**
 * Unified Nuonuo Generative UI renderer (`Surface` v1 — wire-compatible with A2UI v1.0 JSON).
 *
 * Zero `@a2ui/*` or `@nuonuo/*` runtime dependencies: renders all 14 semantic catalog components natively in React 19
 * with Nuonuo's porcelain aesthetic, reactive `@path` two-way bindings, 4 deterministic client functions
 * (`count`, `sum`, `daysBetween`, `currency`), and atomic one-shot action submission (`POST /v1/surfaces/:id/action`).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, CalendarDays, Check, Loader2, MapPin } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, ApiError } from './api'
import { locale, tx } from './i18n'
import { cx } from './ui'

export type SurfaceTone = 'default' | 'accent' | 'muted' | 'ok' | 'warn'

export type SurfaceComponent =
  | {
      id: string
      component: 'Card'
      title: string
      subtitle?: string
      badge?: string
      tone?: SurfaceTone
      children: string[]
    }
  | { id: string; component: 'Column'; gap?: 'sm' | 'md'; children: string[] }
  | { id: string; component: 'Row'; align?: 'start' | 'center' | 'between'; wrap?: boolean; children: string[] }
  | { id: string; component: 'Divider' }
  | { id: string; component: 'Text'; text: string; variant?: 'title' | 'body' | 'caption' | 'mono'; tone?: SurfaceTone }
  | {
      id: string
      component: 'KeyValue'
      label: string
      value: string
      sublabel?: string
      tone?: SurfaceTone
      mono?: boolean
    }
  | {
      id: string
      component: 'Timeline'
      emptyText?: string
      items: { time: string; end?: string; title: string; subtitle?: string; highlight?: boolean }[]
    }
  | { id: string; component: 'PlaceItem'; name: string; address?: string; note?: string; url?: string }
  | {
      id: string
      component: 'ChoiceGroup'
      bind: string
      label?: string
      multiple?: boolean
      variant?: 'chips' | 'list'
      options: { value: string; label: string; description?: string; meta?: string; price?: number }[]
    }
  | { id: string; component: 'ToggleRow'; bind: string; label: string; description?: string }
  | {
      id: string
      component: 'SliderField'
      bind: string
      label: string
      min: number
      max: number
      step?: number
      unit?: string
      prefix?: string
    }
  | { id: string; component: 'DateTimeField'; bind: string; label: string; mode?: 'date' | 'time' | 'datetime' }
  | { id: string; component: 'TextField'; bind: string; label?: string; placeholder?: string; multiline?: boolean }
  | {
      id: string
      component: 'ActionBar'
      actions: { id: string; label: string; style?: 'primary' | 'secondary' | 'ghost' }[]
    }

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
  recommended?: string
  reason?: string
}

// ── Sensitive Secret Collection Guard (mirror of @nuonuo/core surface.ts) ────

const SECRET_EN_WORDS = new Set([
  'password', 'passwd', 'pwd', 'passphrase', 'passcode', 'secret', 'secrets', 'token', 'tokens',
  'bearer', 'mnemonic', 'otp', 'apikey', 'pin',
])
const SECRET_EN_PAIRS = new Set([
  'api key', 'private key', 'ssh key', 'signing key', 'secret key', 'access token', 'refresh token',
  'auth token', 'id token', 'client secret', 'app secret', 'seed phrase', 'pin code', 'verification code',
  'access key', 'app key', 'auth key', 'master key',
])
const SECRET_EN_FLAT = new Set([
  'apikey', 'accesstoken', 'refreshtoken', 'authtoken', 'idtoken', 'privatekey', 'sshkey', 'signingkey',
  'clientsecret', 'appsecret', 'secretkey', 'accesskey', 'appkey', 'masterkey', 'password', 'passwd',
  'passphrase', 'passcode', 'verificationcode', 'seedphrase', 'pincode', 'mnemonic', 'otp', 'pin',
])
const SECRET_ZH_RE = /密码|口令|密钥|秘钥|私钥|令牌|助记词|授权码|验证码|动态码/
const NON_SECRET_FLAT = new Set([
  'username', 'account', 'loginname', 'email', 'nickname', 'remark', 'note', 'title', 'city',
  'keyword', 'keywords', 'tokenlimit', 'maxtokens', 'maxtoken', 'name', 'address', 'description',
  'reason', 'service', 'domain', 'host', 'hosts', 'url', 'endpoint', 'purpose', 'selected', 'pick',
  'choice', 'option', 'options', 'date', 'startdate', 'enddate', 'enabled', 'quantity', 'count',
])
const NON_SECRET_ZH_RE = /用户名|账号|邮箱|昵称|备注|说明|标题|城市|关键词|名称|名字|地址|描述|原因|用途|服务|域名/

function fieldTokens(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/g)
    .filter(Boolean)
}

export function containsSecretSignal(raw: string): boolean {
  const text = String(raw ?? '').trim()
  if (!text) return false
  if (SECRET_ZH_RE.test(text)) return true
  const tokens = fieldTokens(text)
  if (!tokens.length) return false
  const flat = tokens.join('')
  if (NON_SECRET_FLAT.has(flat)) return false
  if (SECRET_EN_FLAT.has(flat)) return true
  if (tokens.length === 1 && (tokens[0] === 'token' || tokens[0] === 'tokens')
    && /数量|上限|限制|用量|配额|预算|长度|最大|最多|模型|limit|count|usage|max|budget/i.test(text)) return false
  const tokenUsage = (i: number) => {
    const word = tokens[i]
    if (word !== 'token' && word !== 'tokens') return false
    const next = tokens[i + 1]
    const prev = tokens[i - 1]
    return (Boolean(next) && ['limit', 'count', 'length', 'budget', 'price', 'cost', 'usage'].includes(next!))
      || (Boolean(prev) && ['max', 'min', 'total'].includes(prev!))
  }
  for (let i = 0; i < tokens.length; i++) {
    if (SECRET_EN_WORDS.has(tokens[i]!) && !tokenUsage(i)) return true
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    if (SECRET_EN_PAIRS.has(`${tokens[i]} ${tokens[i + 1]}`)) return true
  }
  return false
}

function containsNonSecretSignal(raw: string): boolean {
  const text = String(raw ?? '').trim()
  if (!text) return false
  if (NON_SECRET_ZH_RE.test(text)) return true
  const tokens = fieldTokens(text)
  const flat = tokens.join('')
  if (!flat) return false
  if (NON_SECRET_FLAT.has(flat)) return true
  return tokens.some(t => ['username', 'account', 'email', 'nickname', 'remark', 'keyword', 'keywords', 'city', 'title', 'note', 'name', 'address', 'description', 'reason', 'service', 'domain', 'host', 'hosts', 'url', 'endpoint', 'purpose', 'selected', 'pick', 'choice', 'option', 'options', 'date', 'enabled'].includes(t))
}

function isNonSecretFieldName(raw: string): boolean {
  const key = String(raw ?? '').replace(/^@/, '')
  if (!key || containsSecretSignal(key)) return false
  return containsNonSecretSignal(key)
}

export interface SensitiveSurfaceDetection {
  hasSensitiveInput: boolean
  sensitiveBinds: string[]
  sensitiveComponents: string[]
}

export function detectSensitiveSurface(
  surface: Pick<NuonuoSurface, 'components'> & { root?: string; dataModel?: Record<string, unknown>; resolution?: { summary?: string; label?: string; values?: Record<string, unknown> } },
  submittedValues?: Record<string, unknown>,
): SensitiveSurfaceDetection {
  const sensitiveBinds: string[] = []
  const sensitiveComponents: string[] = []
  const components = Array.isArray(surface?.components) ? surface.components : []
  const cardTexts: string[] = []
  for (const comp of components) {
    if (comp.component === 'Card') {
      cardTexts.push(comp.title)
      if (comp.subtitle) cardTexts.push(comp.subtitle)
      if (comp.badge) cardTexts.push(comp.badge)
    } else if (comp.component === 'Text') {
      cardTexts.push(comp.text)
    } else if (comp.component === 'KeyValue') {
      cardTexts.push(comp.label, comp.value)
    }
  }
  const summarySensitive = containsSecretSignal(surface?.resolution?.summary ?? '') || containsSecretSignal(surface?.resolution?.label ?? '')
  const contextSensitive = summarySensitive || cardTexts.some(t => containsSecretSignal(t))
  const fieldSensitive = (spec: { bind?: string; id?: string; label?: string; placeholder?: string }): boolean => {
    const candidates: string[] = []
    if (spec.bind) {
      const segs = normalizeBindPath(spec.bind)
      if (segs.length) candidates.push(...segs)
      candidates.push(spec.bind.replace(/^@/, ''))
    }
    if (spec.id) candidates.push(spec.id)
    if (spec.label) candidates.push(spec.label)
    if (spec.placeholder) candidates.push(spec.placeholder)
    return candidates.some(c => containsSecretSignal(c))
  }
  const explicitNonSecret = (spec: { bind?: string; id?: string; label?: string; placeholder?: string }): boolean => {
    if (fieldSensitive(spec)) return false
    return [spec.bind, spec.id, spec.label, spec.placeholder].some(v => Boolean(v) && containsNonSecretSignal(String(v)))
  }
  for (const comp of components) {
    if (comp.component !== 'TextField') continue
    const spec = { bind: comp.bind, id: comp.id, ...(comp.label ? { label: comp.label } : {}), ...(comp.placeholder ? { placeholder: comp.placeholder } : {}) }
    if (fieldSensitive(spec) || (contextSensitive && !explicitNonSecret(spec))) {
      if (!sensitiveBinds.includes(comp.bind)) sensitiveBinds.push(comp.bind)
      if (!sensitiveComponents.includes(comp.id)) sensitiveComponents.push(comp.id)
    }
  }
  const addBind = (bind: string) => { if (!sensitiveBinds.includes(bind)) sensitiveBinds.push(bind) }
  const scanKeys = (value: unknown, depth: number): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 4) return
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (containsSecretSignal(key) || (summarySensitive && !isNonSecretFieldName(key))) {
        addBind(key.startsWith('@') ? key : `@${key}`)
      }
      if (child && typeof child === 'object') scanKeys(child, depth + 1)
    }
  }
  scanKeys(surface?.dataModel, 0)
  scanKeys(surface?.resolution?.values, 0)
  scanKeys(submittedValues, 0)
  return { hasSensitiveInput: sensitiveBinds.length > 0 || summarySensitive, sensitiveBinds, sensitiveComponents }
}

// ── Safe @path Binding & 4 Deterministic Pure Functions ──────────────────────

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function normalizeBindPath(bind: string): string[] {
  const trimmed = bind.trim()
  if (!trimmed.startsWith('@')) return []
  const body = trimmed.slice(1).replace(/^\/+/, '')
  if (!body) return []
  const parts = body.split(/[./]/).map(s => s.trim()).filter(Boolean)
  if (!parts.length || parts.some(p => UNSAFE_KEYS.has(p) || !/^[a-zA-Z0-9_-]{1,40}$/.test(p))) return []
  return parts
}

export function getSurfaceValue(dataModel: Record<string, unknown>, bind: string): unknown {
  const parts = normalizeBindPath(bind)
  if (!parts.length) return undefined
  let cur: unknown = dataModel
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    cur = Object.prototype.hasOwnProperty.call(cur, part) ? (cur as Record<string, unknown>)[part] : undefined
  }
  return cur
}

export function setSurfaceValue(
  dataModel: Record<string, unknown>,
  bind: string,
  value: unknown,
): Record<string, unknown> {
  const parts = normalizeBindPath(bind)
  if (!parts.length) return dataModel
  const cloneObj = (obj: unknown): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        if (!UNSAFE_KEYS.has(k)) out[k] = v
      }
    }
    return out
  }
  const root = cloneObj(dataModel)
  let cur = root
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]!
    const next = cloneObj(cur[seg])
    cur[seg] = next
    cur = next
  }
  cur[parts[parts.length - 1]!] = value
  return root
}

function splitArgs(raw: string): string[] {
  const args: string[] = []
  let depth = 0
  let quote: '"' | "'" | null = null
  let cur = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      cur += ch
      if (ch === quote && raw[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
    if (ch === '(') { depth++; cur += ch; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); cur += ch; continue }
    if (ch === ',' && depth === 0) { args.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) args.push(cur.trim())
  return args
}

function unquoteArg(raw: string): string {
  const t = raw.trim()
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1)
  return t
}

export function evaluateSurfaceExpr(expr: string, dataModel: Record<string, unknown>): unknown {
  const t = expr.trim()
  if (!t) return ''
  if (t.startsWith('@')) return getSurfaceValue(dataModel, t)
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t)
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return unquoteArg(t)

  const fnMatch = /^([a-zA-Z]+)\(([\s\S]*)\)$/.exec(t)
  if (!fnMatch) return t
  const [, fn, rawArgs = ''] = fnMatch
  const args = splitArgs(rawArgs)

  switch (fn) {
    case 'count': {
      const val = args[0] ? evaluateSurfaceExpr(args[0], dataModel) : undefined
      if (Array.isArray(val)) return val.length
      if (typeof val === 'string') return val.trim() ? 1 : 0
      return val ? 1 : 0
    }
    case 'sum': {
      if (args.length === 1) {
        const val = evaluateSurfaceExpr(args[0]!, dataModel)
        if (Array.isArray(val)) return val.reduce((acc, item) => acc + (typeof item === 'number' && Number.isFinite(item) ? item : Number(item) || 0), 0)
        return typeof val === 'number' && Number.isFinite(val) ? val : Number(val) || 0
      }
      const items = args[0] ? evaluateSurfaceExpr(args[0], dataModel) : []
      const selected = args[1] ? evaluateSurfaceExpr(args[1], dataModel) : undefined
      const field = args[2] ? unquoteArg(args[2]) : 'price'
      if (!Array.isArray(items) || UNSAFE_KEYS.has(field)) return 0
      const selectedSet = Array.isArray(selected)
        ? new Set(selected.map(String))
        : selected !== undefined && selected !== null && selected !== ''
          ? new Set([String(selected)])
          : null
      let total = 0
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const key = String(rec.value ?? rec.id ?? '')
        if (selectedSet && !selectedSet.has(key)) continue
        const num = Number(rec[field])
        if (Number.isFinite(num)) total += num
      }
      return Math.round(total * 100) / 100
    }
    case 'daysBetween': {
      const a = String(args[0] ? evaluateSurfaceExpr(args[0], dataModel) ?? '' : '').slice(0, 10)
      const b = String(args[1] ? evaluateSurfaceExpr(args[1], dataModel) ?? '' : '').slice(0, 10)
      const start = Date.parse(`${a}T00:00:00Z`)
      const end = Date.parse(`${b}T00:00:00Z`)
      if (Number.isNaN(start) || Number.isNaN(end)) return 0
      return Math.max(0, Math.round((end - start) / 86_400_000))
    }
    case 'currency': {
      const rawNum = args[0] ? evaluateSurfaceExpr(args[0], dataModel) : 0
      const symbol = args[1] !== undefined ? unquoteArg(args[1]) : '¥'
      const num = typeof rawNum === 'number' && Number.isFinite(rawNum) ? rawNum : Number(rawNum) || 0
      const formatted = Number.isInteger(num)
        ? num.toLocaleString('en-US')
        : num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
      return `${symbol}${formatted}`
    }
    default:
      return ''
  }
}

export function evaluateSurfaceText(template: string, dataModel: Record<string, unknown>): string {
  if (!template || (!template.includes('${') && !template.includes('@{'))) return template
  return template
    .replace(/\$\{([^}]{1,160})\}/g, (_m, expr: string) => {
      const val = evaluateSurfaceExpr(expr, dataModel)
      if (val === undefined || val === null) return ''
      if (Array.isArray(val)) return val.join(', ')
      return String(val)
    })
    .replace(/@\{([^}]{1,80})\}/g, (_m, path: string) => {
      const val = getSurfaceValue(dataModel, path.startsWith('@') ? path : `@${path}`)
      if (val === undefined || val === null) return ''
      if (Array.isArray(val)) return val.join(', ')
      return String(val)
    })
}

// ── Display Formatting Helpers ───────────────────────────────────────────────

const WEEK = [tx('周日'), tx('周一'), tx('周二'), tx('周三'), tx('周四'), tx('周五'), tx('周六')]

function formatCardTitle(rawTitle: string): { text: string; isDate: boolean } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rawTitle)) return { text: rawTitle, isDate: false }
  const d = new Date(`${rawTitle}T00:00:00`)
  if (Number.isNaN(d.getTime())) return { text: rawTitle, isDate: false }
  const days = Math.round((d.getTime() - new Date(new Date().toDateString()).getTime()) / 86_400_000)
  const rel = days === 0 ? tx('今天') : days === 1 ? tx('明天') : days === 2 ? tx('后天') : days === -1 ? tx('昨天') : ''
  return {
    text: tx('{0}{1} 月 {2} 日 {3}', rel ? `${rel} · ` : '', d.getMonth() + 1, d.getDate(), WEEK[d.getDay()]),
    isDate: true,
  }
}

function formatTimelineSlot(time: string, end?: string): string {
  if (/^\d{4}-\d{2}-\d{2}T/.test(time)) {
    const d = new Date(time)
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString(locale, {
        month: 'numeric',
        day: 'numeric',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    }
  }
  return end ? `${time} – ${end}` : time
}

function toneTextClass(tone?: SurfaceTone, fallback = 'text-fg'): string {
  if (tone === 'accent') return 'text-accent'
  if (tone === 'muted') return 'text-muted'
  if (tone === 'ok') return 'text-ok'
  if (tone === 'warn') return 'text-warn'
  return fallback
}

function toneBadgeClass(tone?: SurfaceTone): string {
  if (tone === 'accent') return 'bg-accent-soft text-accent'
  if (tone === 'ok') return 'bg-ok-soft text-ok'
  if (tone === 'warn') return 'bg-warn-soft text-warn'
  return 'bg-sunken text-muted'
}

// ── Unified Surface Renderer ─────────────────────────────────────────────────

export function SurfaceView({ surface }: { surface: NuonuoSurface }) {
  const qc = useQueryClient()
  const [model, setModel] = useState<Record<string, unknown>>(() => surface.dataModel ?? {})
  const [localResolution, setLocalResolution] = useState<SurfaceResolution | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [conflictLocked, setConflictLocked] = useState(false)

  useEffect(() => {
    setModel(surface.dataModel ?? {})
    setLocalResolution(null)
    setSubmitError(null)
    setConflictLocked(false)
  }, [surface.surfaceId, surface.status, surface.resolution?.at])

  const submitted = surface.status === 'submitted' || Boolean(localResolution) || conflictLocked
  const effectiveResolution = surface.resolution ?? localResolution ?? undefined
  const detection = detectSensitiveSurface(surface)
  const textBinds = surface.components.filter(c => c.component === 'TextField').map(c => c.bind)
  const hasTextField = textBinds.length > 0
  const sensitive = detection.hasSensitiveInput
  const hideTextInputs = submitted && hasTextField

  const blankTextBinds = (source: Record<string, unknown>): Record<string, unknown> => {
    let next = source
    for (const bind of textBinds) next = setSurfaceValue(next, bind, '')
    return next
  }
  const effectiveModel = hideTextInputs ? blankTextBinds(model) : model

  useEffect(() => {
    if (hideTextInputs) setModel(prev => blankTextBinds(prev))
  }, [surface.surfaceId, surface.status, surface.resolution?.at])

  const submit = useMutation({
    mutationFn: (actionId: string) =>
      api.post<{ surface: NuonuoSurface; deliveredTo: string[]; messageIds: string[]; ticketId?: string }>(
        `/surfaces/${encodeURIComponent(surface.surfaceId)}/action`,
        { actionId, values: model },
      ),
    onSuccess: res => {
      setSubmitError(null)
      if (res.surface?.dataModel) setModel(blankTextBinds(res.surface.dataModel))
      if (res.surface?.resolution) setLocalResolution(res.surface.resolution)
      qc.invalidateQueries({ queryKey: ['messages'] })
      qc.invalidateQueries({ queryKey: ['tickets'] })
      qc.invalidateQueries({ queryKey: ['ticket'] })
    },
    onError: err => {
      if (err instanceof ApiError && err.status === 409) {
        setSubmitError(null)
        // Lock and unmount the form before the refetch settles, then sync the real server state.
        setConflictLocked(true)
        setModel(prev => blankTextBinds(prev))
        qc.invalidateQueries({ queryKey: ['messages'] })
        qc.invalidateQueries({ queryKey: ['tickets'] })
        qc.invalidateQueries({ queryKey: ['ticket'] })
        return
      }
      setSubmitError(err instanceof Error ? err.message : String(err))
    },
  })

  const byId = new Map<string, SurfaceComponent>()
  for (const c of surface.components) byId.set(c.id, c)
  const root = byId.get(surface.root)
  if (!root || root.component !== 'Card') return null

  if (sensitive) {
    const safeTitle = evaluateSurfaceText(root.title, {})
    return (
      <div className="mt-1.5 w-full max-w-[min(100%,580px)] overflow-hidden rounded-[22px] bg-card">
        <div className="flex items-center gap-2 px-4 pt-4 pb-1">
          <span className="truncate text-[14px] font-semibold text-fg">{safeTitle}</span>
        </div>
        <div className="space-y-2 px-4 py-3.5 text-[13px] leading-relaxed text-muted">
          {submitted
            ? <div>{tx('此旧表单包含敏感字段，内容已隐藏且未存入凭据库；请在「设置 → 凭据」中重新配置。')}</div>
            : <div>{tx('普通表单不能填写密码、API Key 或令牌。')}</div>}
          <a href="#/settings/credentials" className="inline-flex items-center gap-1 text-accent hover:underline">
            {submitted ? tx('打开凭据设置') : tx('前往凭据设置')}
          </a>
        </div>
      </div>
    )
  }

  const updateBind = (bind: string, value: unknown) => {
    if (submitted || submit.isPending) return
    setModel(prev => setSurfaceValue(prev, bind, value))
  }

  const renderNode = (id: string, depth: number, inRow = false): React.ReactNode => {
    if (depth > 4) return null
    const comp = byId.get(id)
    if (!comp || comp.component === 'Card') return null

    switch (comp.component) {
      case 'Column':
        return (
          <div key={comp.id} className={cx('min-w-0', inRow && 'flex-1', comp.gap === 'sm' ? 'space-y-2' : 'space-y-3')}>
            {comp.children.map(childId => renderNode(childId, depth + 1, false))}
          </div>
        )

      case 'Row':
        return (
          <div
            key={comp.id}
            className={cx(
              'flex gap-2.5',
              comp.wrap !== false && 'flex-wrap',
              comp.align === 'start' ? 'items-start' : comp.align === 'between' ? ' items-center justify-between' : 'items-center',
            )}
          >
            {comp.children.map(childId => renderNode(childId, depth + 1, true))}
          </div>
        )

      case 'Divider':
        return <hr key={comp.id} className="border-t border-line/80" />

      case 'Text': {
        const text = evaluateSurfaceText(comp.text, effectiveModel)
        if (!text) return null
        if (comp.variant === 'mono') {
          return (
            <div key={comp.id} className={cx('rounded-xl bg-sunken px-3 py-2 font-mono text-xs tabular-nums', toneTextClass(comp.tone, 'text-fg'))}>
              {text}
            </div>
          )
        }
        const variantCls = comp.variant === 'title'
          ? 'text-[14px] font-semibold leading-snug'
          : comp.variant === 'caption'
            ? 'text-xs leading-5'
            : 'text-[13.5px] leading-relaxed text-pretty'
        const defaultTone = comp.variant === 'caption' ? 'text-muted' : 'text-fg'
        return <div key={comp.id} className={cx(inRow && 'min-w-0', variantCls, toneTextClass(comp.tone, defaultTone))}>{text}</div>
      }

      case 'KeyValue': {
        const label = evaluateSurfaceText(comp.label, effectiveModel)
        const value = evaluateSurfaceText(comp.value, effectiveModel)
        const sublabel = comp.sublabel ? evaluateSurfaceText(comp.sublabel, effectiveModel) : undefined
        if (inRow) {
          return (
            <div key={comp.id} className="min-w-[112px] flex-1 rounded-xl bg-sunken/70 px-3 py-2">
              <div className="truncate text-[11.5px] text-muted">{label}</div>
              <div className={cx('mt-0.5 truncate text-[15px] font-semibold tabular-nums', comp.mono && 'font-mono text-[13.5px]', toneTextClass(comp.tone, 'text-fg'))}>
                {value}
              </div>
              {sublabel && <div className="mt-0.5 truncate text-[11px] text-faint">{sublabel}</div>}
            </div>
          )
        }
        return (
          <div key={comp.id} className="flex items-baseline justify-between gap-3 py-0.5 text-[13.5px]">
            <div className="min-w-0">
              <span className="text-muted">{label}</span>
              {sublabel && <span className="block truncate text-xs text-faint">{sublabel}</span>}
            </div>
            <span className={cx('shrink-0 font-semibold tabular-nums', comp.mono && 'font-mono text-xs', toneTextClass(comp.tone, 'text-fg'))}>
              {value}
            </span>
          </div>
        )
      }

      case 'Timeline': {
        if (!comp.items.length) {
          return (
            <p key={comp.id} className="py-1 text-sm text-faint">
              {comp.emptyText ? evaluateSurfaceText(comp.emptyText, effectiveModel) : tx('这天没有安排。')}
            </p>
          )
        }
        return (
          <div key={comp.id} className="space-y-1">
            {comp.items.map((item, idx) => (
              <div key={idx} className="flex gap-3 py-2 first:pt-0.5 last:pb-0.5">
                <span className={cx('w-0.5 shrink-0 rounded-full', item.highlight || idx === 0 ? 'bg-accent' : 'bg-faint/45')} />
                <span className="w-[92px] shrink-0 pt-px text-xs text-muted tabular-nums">
                  {formatTimelineSlot(evaluateSurfaceText(item.time, effectiveModel), item.end ? evaluateSurfaceText(item.end, effectiveModel) : undefined)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] font-medium text-fg">
                    {evaluateSurfaceText(item.title, effectiveModel)}
                  </span>
                  {item.subtitle && (
                    <span className="block truncate text-xs text-faint">
                      {evaluateSurfaceText(item.subtitle, effectiveModel)}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        )
      }

      case 'PlaceItem': {
        const name = evaluateSurfaceText(comp.name, effectiveModel)
        const address = comp.address ? evaluateSurfaceText(comp.address, effectiveModel) : undefined
        const note = comp.note ? evaluateSurfaceText(comp.note, effectiveModel) : undefined
        const safeUrl = comp.url && /^https?:\/\//i.test(comp.url) ? comp.url : undefined
        const href = safeUrl || `https://www.openstreetmap.org/search?query=${encodeURIComponent(`${name} ${address ?? ''}`.trim())}`
        return (
          <div key={comp.id} className="overflow-hidden rounded-xl border border-line/80 bg-sunken/35">
            <div className="relative h-14 bg-sunken" aria-hidden>
              <span className="absolute inset-x-0 top-5 h-1.5 bg-hero-2" />
              <span className="absolute inset-y-0 left-[38%] w-1.5 bg-hero-2" />
              <span className="absolute inset-y-0 left-[70%] w-1.5 bg-hero-2" />
              <span className="absolute top-2.5 left-[50%] flex size-7 -translate-x-1/2 items-center justify-center rounded-full bg-accent text-accent-fg shadow-xs">
                <MapPin size={14} />
              </span>
            </div>
            <div className="flex items-center gap-3 px-3.5 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px] font-semibold text-fg">{name}</span>
                {(address || note) && (
                  <span className="block truncate text-xs text-muted">{[address, note].filter(Boolean).join(' · ')}</span>
                )}
              </span>
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                aria-label={tx('在地图上打开')}
                className="press flex size-8 shrink-0 items-center justify-center rounded-full border border-line bg-card hover:border-faint"
              >
                <ArrowUpRight size={14} />
              </a>
            </div>
          </div>
        )
      }

      case 'ChoiceGroup': {
        const rawVal = getSurfaceValue(effectiveModel, comp.bind)
        const selectedList = comp.multiple
          ? (Array.isArray(rawVal) ? rawVal.map(String) : rawVal ? [String(rawVal)] : [])
          : (rawVal !== undefined && rawVal !== null ? [String(rawVal)] : [])
        const selectedSet = new Set(selectedList)
        const useList = comp.variant === 'list' || (!comp.variant && comp.options.some(o => o.description || o.price !== undefined || o.meta))
        const toggleOption = (val: string) => {
          if (comp.multiple) {
            const next = selectedSet.has(val) ? selectedList.filter(v => v !== val) : [...selectedList, val]
            updateBind(comp.bind, next)
          } else {
            updateBind(comp.bind, val)
          }
        }
        return (
          <div key={comp.id} className={cx('space-y-1.5', submitted && 'pointer-events-none opacity-80')}>
            {comp.label && (
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-muted">
                <span>{evaluateSurfaceText(comp.label, effectiveModel)}</span>
                {comp.multiple && <span className="text-[11px] text-faint">{tx('可多选')}</span>}
              </div>
            )}
            {useList ? (
              <div className="space-y-1.5">
                {comp.options.map(opt => {
                  const active = selectedSet.has(opt.value)
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={submitted || submit.isPending}
                      onClick={() => toggleOption(opt.value)}
                      className={cx(
                        'press flex w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors',
                        active ? 'border-accent bg-accent-soft/45' : 'border-line bg-sunken/35 hover:border-faint',
                        surface.recommended === opt.value && !active && 'border-accent/55',
                      )}
                    >
                      <span
                        className={cx(
                          'mt-0.5 flex size-4 shrink-0 items-center justify-center border transition-colors',
                          comp.multiple ? 'rounded-[5px]' : 'rounded-full',
                          active ? 'border-accent bg-accent text-accent-fg' : 'border-faint/70 bg-card',
                        )}
                      >
                        {active && <Check size={10} strokeWidth={3} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[13.5px] font-medium text-fg">{opt.label}{surface.recommended === opt.value && <span className="ml-1.5 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-medium text-accent">{tx('建议')}</span>}</span>
                        {opt.description && <span className="mt-0.5 block text-xs text-muted">{opt.description}</span>}
                        {surface.recommended === opt.value && surface.reason && <span className="mt-0.5 block text-xs text-muted">{surface.reason}</span>}
                      </span>
                      {(opt.meta || opt.price !== undefined) && (
                        <span className="shrink-0 text-xs font-semibold text-fg tabular-nums">
                          {opt.meta ?? `¥${opt.price}`}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {comp.options.map(opt => {
                  const active = selectedSet.has(opt.value)
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={submitted || submit.isPending}
                      onClick={() => toggleOption(opt.value)}
                      className={cx(
                        'press rounded-full border px-3.5 py-1.5 text-[13px] transition-colors',
                        active
                          ? 'border-accent bg-accent font-medium text-accent-fg'
                          : 'border-line bg-sunken/55 text-fg hover:border-faint',
                      )}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            )}
            {surface.recommended && surface.reason && comp.options.some(o => o.value === surface.recommended) && !useList && (
              <div className="text-xs text-muted">{tx('建议')}：{surface.reason}</div>
            )}
          </div>
        )
      }

      case 'ToggleRow': {
        const checked = Boolean(getSurfaceValue(effectiveModel, comp.bind))
        return (
          <button
            key={comp.id}
            type="button"
            role="switch"
            aria-checked={checked}
            disabled={submitted || submit.isPending}
            onClick={() => updateBind(comp.bind, !checked)}
            className={cx(
              'press flex w-full items-center justify-between gap-3 rounded-xl border border-line/80 bg-sunken/35 px-3.5 py-2.5 text-left',
              submitted && 'pointer-events-none opacity-80',
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-medium text-fg">{evaluateSurfaceText(comp.label, effectiveModel)}</span>
              {comp.description && (
                <span className="mt-0.5 block text-xs text-muted">{evaluateSurfaceText(comp.description, effectiveModel)}</span>
              )}
            </span>
            <span className={cx('relative h-6 w-10 shrink-0 rounded-full transition-colors', checked ? 'bg-accent' : 'bg-line')}>
              <span
                className={cx(
                  'absolute top-0.5 left-0.5 size-5 rounded-full bg-white shadow-xs transition-transform',
                  checked && 'translate-x-4',
                )}
              />
            </span>
          </button>
        )
      }

      case 'SliderField': {
        const raw = Number(getSurfaceValue(effectiveModel, comp.bind))
        const val = Number.isFinite(raw) ? Math.min(comp.max, Math.max(comp.min, raw)) : comp.min
        return (
          <div key={comp.id} className={cx('space-y-1.5', submitted && 'pointer-events-none opacity-80')}>
            <div className="flex items-baseline justify-between gap-2 text-[13px]">
              <span className="font-medium text-muted">{evaluateSurfaceText(comp.label, effectiveModel)}</span>
              <span className="font-semibold text-accent tabular-nums">
                {comp.prefix ?? ''}{val.toLocaleString('en-US')}{comp.unit ? ` ${comp.unit}` : ''}
              </span>
            </div>
            <input
              type="range"
              min={comp.min}
              max={comp.max}
              step={comp.step ?? 1}
              value={val}
              disabled={submitted || submit.isPending}
              onChange={e => updateBind(comp.bind, Number(e.target.value))}
              className="h-1.5 w-full cursor-pointer accent-[var(--accent)]"
            />
          </div>
        )
      }

      case 'DateTimeField': {
        const val = String(getSurfaceValue(effectiveModel, comp.bind) ?? '')
        const inputType = comp.mode === 'time' ? 'time' : comp.mode === 'datetime' ? 'datetime-local' : 'date'
        return (
          <label key={comp.id} className={cx('block space-y-1', inRow && 'min-w-[136px] flex-1', submitted && 'pointer-events-none opacity-80')}>
            <span className="block text-xs font-medium text-muted">{evaluateSurfaceText(comp.label, effectiveModel)}</span>
            <input
              type={inputType}
              value={val}
              disabled={submitted || submit.isPending}
              onChange={e => updateBind(comp.bind, e.target.value)}
              className="h-9 w-full rounded-xl border border-line bg-sunken/50 px-3 text-[13px] text-fg tabular-nums outline-none focus:border-accent"
            />
          </label>
        )
      }

      case 'TextField': {
        if (submitted) {
          if (!comp.label) return null
          return (
            <div key={comp.id} className="flex items-center justify-between gap-3 rounded-xl border border-line/80 bg-sunken/35 px-3.5 py-2.5">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-muted">
                {evaluateSurfaceText(comp.label, effectiveModel)}
              </span>
            </div>
          )
        }
        const val = String(getSurfaceValue(effectiveModel, comp.bind) ?? '')
        return (
          <label key={comp.id} className={cx('block space-y-1')}>
            {comp.label && <span className="block text-xs font-medium text-muted">{evaluateSurfaceText(comp.label, effectiveModel)}</span>}
            {comp.multiline ? (
              <textarea
                rows={2}
                value={val}
                placeholder={comp.placeholder}
                disabled={submit.isPending}
                onChange={e => updateBind(comp.bind, e.target.value)}
                className="w-full resize-none rounded-xl border border-line bg-sunken/50 px-3 py-2 text-[13.5px] text-fg outline-none placeholder:text-faint focus:border-accent"
              />
            ) : (
              <input
                type="text"
                value={val}
                placeholder={comp.placeholder}
                disabled={submit.isPending}
                onChange={e => updateBind(comp.bind, e.target.value)}
                className="h-9 w-full rounded-xl border border-line bg-sunken/50 px-3 text-[13.5px] text-fg outline-none placeholder:text-faint focus:border-accent"
              />
            )}
          </label>
        )
      }

      case 'ActionBar': {
        if (submitted) return null
        return (
          <div key={comp.id} className="flex flex-wrap items-center gap-2 pt-1">
            {comp.actions.map((act, idx) => {
              const style = act.style ?? (idx === 0 ? 'primary' : 'secondary')
              const label = evaluateSurfaceText(act.label, effectiveModel)
              const pendingThis = submit.isPending && submit.variables === act.id
              return (
                <button
                  key={act.id}
                  type="button"
                  disabled={submit.isPending}
                  onClick={() => submit.mutate(act.id)}
                  className={cx(
                    'press inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[13px] transition-opacity disabled:opacity-55',
                    surface.recommended === act.id && style !== 'primary' && 'ring-1 ring-accent',
                    style === 'primary'
                      ? 'bg-accent font-semibold text-accent-fg shadow-2xs hover:opacity-95'
                      : style === 'ghost'
                        ? 'px-3 font-medium text-muted hover:text-fg'
                        : 'border border-line bg-sunken/70 font-medium text-fg hover:border-faint',
                  )}
                >
                  {pendingThis && <Loader2 size={13} className="animate-spin" />}
                  {pendingThis ? tx('处理中…') : label}
                </button>
              )
            })}
          </div>
        )
      }
    }
  }

  const rawCardTitle = evaluateSurfaceText(root.title, effectiveModel)
  const formattedTitle = formatCardTitle(rawCardTitle)
  const subtitle = root.subtitle ? evaluateSurfaceText(root.subtitle, effectiveModel) : undefined
  const badge = root.badge ? evaluateSurfaceText(root.badge, effectiveModel) : undefined

  return (
    <div className="mt-1.5 w-full max-w-[min(100%,580px)] overflow-hidden rounded-[22px] bg-card">
      <div className="flex items-start justify-between gap-2.5 px-4 pt-4 pb-1">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {formattedTitle.isDate && <CalendarDays size={15} className="shrink-0 text-accent" />}
            <span className="truncate text-[14px] font-semibold text-fg">{formattedTitle.text}</span>
          </div>
          {subtitle && <div className="mt-0.5 text-xs text-muted text-pretty">{subtitle}</div>}
        </div>
        {!submitted && badge ? (
          <span className={cx('shrink-0 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium tabular-nums', toneBadgeClass(root.tone))}>
            {badge}
          </span>
        ) : null}
      </div>

      <div className="space-y-3 px-4 py-3.5">
        {root.children.map(childId => renderNode(childId, 1, false))}

        {submitted && (
          <div className="flex items-center gap-2 rounded-xl bg-sunken px-3 py-2 text-[12.5px] text-fg">
            <Check size={15} strokeWidth={2.4} className="shrink-0 text-ok" />
            <span className="min-w-0 flex-1 break-words font-medium">
              {hideTextInputs || conflictLocked ? tx('已提交') : (effectiveResolution?.summary ?? effectiveResolution?.label ?? tx('已确认'))}
            </span>
          </div>
        )}

        {submitError && (
          <div className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
            {tx('提交失败：{0}', submitError)}
          </div>
        )}
      </div>
    </div>
  )
}
