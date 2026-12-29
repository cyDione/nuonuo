/**
 * Unified Nuonuo Generative UI renderer (`Surface` v1 — wire-compatible with A2UI v1.0 JSON).
 *
 * Zero `@a2ui/*` or `@nuonuo/*` runtime dependencies: renders all 14 semantic catalog components natively in React 19
 * with Nuonuo's porcelain aesthetic, reactive `@path` two-way bindings, 4 deterministic client functions
 * (`count`, `sum`, `daysBetween`, `currency`), and atomic one-shot action submission (`POST /v1/surfaces/:id/action`).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, CalendarDays, Check, CheckCircle2, Loader2, MapPin } from 'lucide-react'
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

  useEffect(() => {
    setModel(surface.dataModel ?? {})
    setLocalResolution(null)
    setSubmitError(null)
  }, [surface.surfaceId, surface.status, surface.resolution?.at])

  const submitted = surface.status === 'submitted' || Boolean(localResolution)
  const effectiveResolution = surface.resolution ?? localResolution ?? undefined
  const effectiveModel = model

  const submit = useMutation({
    mutationFn: (actionId: string) =>
      api.post<{ surface: NuonuoSurface; deliveredTo: string[]; messageIds: string[]; ticketId?: string }>(
        `/surfaces/${encodeURIComponent(surface.surfaceId)}/action`,
        { actionId, values: model },
      ),
    onSuccess: res => {
      setSubmitError(null)
      if (res.surface?.dataModel) setModel(res.surface.dataModel)
      if (res.surface?.resolution) setLocalResolution(res.surface.resolution)
      qc.invalidateQueries({ queryKey: ['messages'] })
      qc.invalidateQueries({ queryKey: ['tickets'] })
      qc.invalidateQueries({ queryKey: ['ticket'] })
    },
    onError: err => {
      if (err instanceof ApiError && err.status === 409) {
        setSubmitError(null)
        qc.invalidateQueries({ queryKey: ['messages'] })
        qc.invalidateQueries({ queryKey: ['tickets'] })
        return
      }
      setSubmitError(err instanceof Error ? err.message : String(err))
    },
  })

  const byId = new Map<string, SurfaceComponent>()
  for (const c of surface.components) byId.set(c.id, c)
  const root = byId.get(surface.root)
  if (!root || root.component !== 'Card') return null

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
          <div key={comp.id} className="divide-y divide-line/70">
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
        const val = String(getSurfaceValue(effectiveModel, comp.bind) ?? '')
        return (
          <label key={comp.id} className={cx('block space-y-1', submitted && 'pointer-events-none opacity-80')}>
            {comp.label && <span className="block text-xs font-medium text-muted">{evaluateSurfaceText(comp.label, effectiveModel)}</span>}
            {comp.multiline ? (
              <textarea
                rows={2}
                value={val}
                placeholder={comp.placeholder}
                disabled={submitted || submit.isPending}
                onChange={e => updateBind(comp.bind, e.target.value)}
                className="w-full resize-none rounded-xl border border-line bg-sunken/50 px-3 py-2 text-[13.5px] text-fg outline-none placeholder:text-faint focus:border-accent"
              />
            ) : (
              <input
                type="text"
                value={val}
                placeholder={comp.placeholder}
                disabled={submitted || submit.isPending}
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
          <div key={comp.id} className="flex flex-wrap items-center gap-2 border-t border-line/70 pt-3">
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
    <div className="ceramic-card mt-1.5 w-full max-w-[min(100%,580px)] overflow-hidden rounded-[22px]">
      <div className="flex items-start justify-between gap-2.5 border-b border-line/70 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {formattedTitle.isDate && <CalendarDays size={15} className="shrink-0 text-accent" />}
            <span className="truncate text-[14px] font-semibold text-fg">{formattedTitle.text}</span>
          </div>
          {subtitle && <div className="mt-0.5 text-xs text-muted text-pretty">{subtitle}</div>}
        </div>
        {submitted ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-ok-soft px-2.5 py-0.5 text-[11.5px] font-medium text-ok">
            <Check size={11} strokeWidth={2.6} />
            {tx('已确认')}
          </span>
        ) : badge ? (
          <span className={cx('shrink-0 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium tabular-nums', toneBadgeClass(root.tone))}>
            {badge}
          </span>
        ) : null}
      </div>

      <div className="space-y-3 px-4 py-3.5">
        {root.children.map(childId => renderNode(childId, 1, false))}

        {submitted && (
          <div className="flex items-center gap-2 rounded-xl bg-ok-soft/65 px-3 py-2 text-[12.5px] text-fg">
            <CheckCircle2 size={15} className="shrink-0 text-ok" />
            <span className="min-w-0 flex-1 break-words font-medium">
              {effectiveResolution?.summary ?? effectiveResolution?.label ?? tx('已确认')}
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
