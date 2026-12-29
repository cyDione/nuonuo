/**
 * Nuonuo Generative UI Surface — wire-compatible with A2UI v1.0 JSON (`surfaceId`, `catalogId`, flat `components`
 * by id, `dataModel` with `@path` two-way bindings, and `action`), validated with Nuonuo's Zod v4 guardrails.
 *
 * Security & aesthetic invariants (enforced here in code, never left to prompt goodwill):
 * - Approval tear-tickets (`/v1/approvals`) and OS privacy grants (`mac_permission`) NEVER pass through Surfaces.
 * - Zero raw CSS/hex/margin props exist in the schema; renderers own 100% of typography, spacing, and radii.
 * - Root must be a single `Card`; nested `Card`s, cycles, dangling child ids, depth > 3, or > 24 nodes are rejected.
 * - Client-side reactive functions (`count`, `sum`, `daysBetween`, `currency`) are evaluated by a deterministic
 *   parser with zero `eval` / `Function` execution and prototype-pollution-safe `@path` lookups.
 */
import { newId } from '@nuonuo/db'
import type { ModelHub, RoleId } from '@nuonuo/models'
import { z } from 'zod'
import { generateStructured } from './structured'

export const SURFACE_PROTOCOL_VERSION = '1.0' as const
export const NUONUO_CATALOG_ID = 'https://nuonuo.ai/catalogs/core/v1/catalog.json' as const
export const MAX_SURFACE_COMPONENTS = 24
export const MAX_SURFACE_DEPTH = 3

export const SURFACE_TONES = ['default', 'accent', 'muted', 'ok', 'warn'] as const
export type SurfaceTone = typeof SURFACE_TONES[number]
export const SurfaceToneSchema = z.enum(SURFACE_TONES)

export const SURFACE_COMPONENT_KINDS = [
  'Card',
  'Column',
  'Row',
  'Divider',
  'Text',
  'KeyValue',
  'Timeline',
  'PlaceItem',
  'ChoiceGroup',
  'ToggleRow',
  'SliderField',
  'DateTimeField',
  'TextField',
  'ActionBar',
] as const

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/

const ComponentIdSchema = z.string().regex(ID_RE, 'Invalid component id')
const BindPathSchema = z.string().min(2).max(80).refine(v => {
  if (!v.startsWith('@')) return false
  const segs = normalizeBindPath(v)
  return segs.length >= 1 && segs.length <= 4
}, 'Bind path must start with @ and use 1–4 safe segments')

export const CardComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('Card'),
  title: z.string().trim().min(1).max(160),
  subtitle: z.string().trim().max(240).optional(),
  badge: z.string().trim().max(120).optional(),
  tone: SurfaceToneSchema.optional(),
  children: z.array(ComponentIdSchema).min(1).max(16),
})

export const ColumnComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('Column'),
  gap: z.enum(['sm', 'md']).optional(),
  children: z.array(ComponentIdSchema).min(1).max(16),
})

export const RowComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('Row'),
  align: z.enum(['start', 'center', 'between']).optional(),
  wrap: z.boolean().optional(),
  children: z.array(ComponentIdSchema).min(1).max(12),
})

export const DividerComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('Divider'),
})

export const TextComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('Text'),
  text: z.string().min(1).max(500),
  variant: z.enum(['title', 'body', 'caption', 'mono']).optional(),
  tone: SurfaceToneSchema.optional(),
})

export const KeyValueComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('KeyValue'),
  label: z.string().trim().min(1).max(140),
  value: z.string().trim().min(1).max(240),
  sublabel: z.string().trim().max(200).optional(),
  tone: SurfaceToneSchema.optional(),
  mono: z.boolean().optional(),
})

export const TimelineItemSchema = z.object({
  time: z.string().trim().min(1).max(40),
  end: z.string().trim().max(40).optional(),
  title: z.string().trim().min(1).max(80),
  subtitle: z.string().trim().max(120).optional(),
  highlight: z.boolean().optional(),
})

export const TimelineComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('Timeline'),
  items: z.array(TimelineItemSchema).max(12),
  emptyText: z.string().trim().max(80).optional(),
})

export const PlaceItemComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('PlaceItem'),
  name: z.string().trim().min(1).max(60),
  address: z.string().trim().max(120).optional(),
  note: z.string().trim().max(100).optional(),
  url: z.string().url().max(400).refine(u => /^https?:\/\//i.test(u), 'URL must use http or https').optional(),
})

export const ChoiceOptionSchema = z.object({
  value: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().max(140).optional(),
  meta: z.string().trim().max(40).optional(),
  price: z.number().finite().optional(),
})

export const ChoiceGroupComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('ChoiceGroup'),
  bind: BindPathSchema,
  label: z.string().trim().max(80).optional(),
  multiple: z.boolean().optional(),
  variant: z.enum(['chips', 'list']).optional(),
  options: z.array(ChoiceOptionSchema).min(1).max(12),
})

export const ToggleRowComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('ToggleRow'),
  bind: BindPathSchema,
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().max(140).optional(),
})

export const SliderFieldComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('SliderField'),
  bind: BindPathSchema,
  label: z.string().trim().min(1).max(80),
  min: z.number().finite(),
  max: z.number().finite(),
  step: z.number().positive().finite().optional(),
  unit: z.string().trim().max(16).optional(),
  prefix: z.string().trim().max(8).optional(),
})

export const DateTimeFieldComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('DateTimeField'),
  bind: BindPathSchema,
  label: z.string().trim().min(1).max(80),
  mode: z.enum(['date', 'time', 'datetime']).optional(),
})

export const TextFieldComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('TextField'),
  bind: BindPathSchema,
  label: z.string().trim().max(80).optional(),
  placeholder: z.string().trim().max(100).optional(),
  multiline: z.boolean().optional(),
})

export const SurfaceActionItemSchema = z.object({
  id: ComponentIdSchema,
  label: z.string().trim().min(1).max(120),
  style: z.enum(['primary', 'secondary', 'ghost']).optional(),
})

export const ActionBarComponentSchema = z.object({
  id: ComponentIdSchema,
  component: z.literal('ActionBar'),
  actions: z.array(SurfaceActionItemSchema).min(1).max(3),
})

export const SurfaceComponentSchema = z.discriminatedUnion('component', [
  CardComponentSchema,
  ColumnComponentSchema,
  RowComponentSchema,
  DividerComponentSchema,
  TextComponentSchema,
  KeyValueComponentSchema,
  TimelineComponentSchema,
  PlaceItemComponentSchema,
  ChoiceGroupComponentSchema,
  ToggleRowComponentSchema,
  SliderFieldComponentSchema,
  DateTimeFieldComponentSchema,
  TextFieldComponentSchema,
  ActionBarComponentSchema,
])
export type SurfaceComponent = z.infer<typeof SurfaceComponentSchema>

export const SurfaceResolutionSchema = z.object({
  actionId: z.string().min(1).max(48),
  label: z.string().min(1).max(120),
  values: z.record(z.string(), z.unknown()),
  summary: z.string().min(1).max(240),
  at: z.number(),
})
export type SurfaceResolution = z.infer<typeof SurfaceResolutionSchema>

export const NuonuoSurfaceSchema = z.object({
  version: z.literal(SURFACE_PROTOCOL_VERSION).default(SURFACE_PROTOCOL_VERSION),
  surfaceId: z.string().regex(/^srf_[a-zA-Z0-9_-]{4,48}$/).optional(),
  catalogId: z.string().min(1).max(200).default(NUONUO_CATALOG_ID),
  root: ComponentIdSchema.default('root'),
  components: z.array(SurfaceComponentSchema).min(1).max(MAX_SURFACE_COMPONENTS),
  dataModel: z.record(z.string(), z.unknown()).default({}),
  interactive: z.boolean().optional(),
  status: z.enum(['pending', 'submitted']).optional(),
  resolution: SurfaceResolutionSchema.optional(),
  /** AC-11a: optional recommended ChoiceGroup option value / ActionBar action id (validated against real controls). */
  recommended: z.string().trim().min(1).max(80).optional(),
  /** One-sentence reason for the recommendation. */
  reason: z.string().trim().max(160).optional(),
})

export interface NuonuoSurface {
  version: typeof SURFACE_PROTOCOL_VERSION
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

/** Every selectable value a surface really offers (ChoiceGroup options and ActionBar action ids). */
export function surfaceChoiceValues(surface: Pick<NuonuoSurface, 'components'>): string[] {
  const values: string[] = []
  for (const comp of surface.components) {
    if (comp.component === 'ChoiceGroup') for (const o of comp.options) values.push(o.value)
    else if (comp.component === 'ActionBar') for (const a of comp.actions) values.push(a.id)
  }
  return values
}

export const SurfaceBriefSchema = z.object({
  goal: z.string().trim().min(2).max(300)
    .describe('What card to show the owner (e.g. "Show tomorrow\'s 3 schedule events", "Let the owner pick which subscriptions to cancel and see total savings", "Compare 3 headphones and choose one")'),
  data: z.record(z.string(), z.unknown()).optional()
    .describe('Concrete structured facts/items/defaults to display or bind in the card (dates, prices, options, address)'),
  interactive: z.boolean().optional()
    .describe('True ONLY when the card needs input/choice from the owner with submit button(s); false for display-only cards (schedule, reminder, place, comparison summary)'),
})
export type SurfaceBrief = z.infer<typeof SurfaceBriefSchema>

// ── Safe @path Binding & 4 Pure Reactive Functions ───────────────────────────

/** Normalizes `@/trip/start` or `@trip.start` into safe path segments; returns `[]` on invalid/unsafe input. */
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

export function setSurfaceValue(dataModel: Record<string, unknown>, bind: string, value: unknown): Record<string, unknown> {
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
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1)
  }
  return t
}

/**
 * Evaluates a single pure expression:
 * - `@path` -> bound value in `dataModel`
 * - `count(@path)` -> array length (or 1/0)
 * - `sum(@path)` or `sum(@items, @selected, 'price')` -> numeric sum
 * - `daysBetween(@start, @end)` -> non-negative integer day difference between YYYY-MM-DD dates
 * - `currency(expr, '¥')` -> formatted currency string (`¥1,420`)
 */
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

/** Resolves `${...}` and `@{path}` placeholders in a display string against `dataModel`. */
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

// ── Structural Validator & Sanitizer ─────────────────────────────────────────

export class SurfaceValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SurfaceValidationError'
  }
}

function childrenOf(c: SurfaceComponent): string[] {
  if (c.component === 'Card' || c.component === 'Column' || c.component === 'Row') return c.children
  return []
}

function sanitizeDataObject(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) {
    if (UNSAFE_KEYS.has(k)) continue
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = sanitizeDataObject(v as Record<string, unknown>)
    else out[k] = v
  }
  return out
}

/**
 * Validates raw JSON into a canonical `NuonuoSurface`. Throws `SurfaceValidationError` if any schema or structural
 * guardrail fails (missing root Card, nested Card, cycle, depth > 3, dangling child id, invalid Slider bounds, etc.).
 */
export function validateSurface(raw: unknown, opts: { fallbackId?: string } = {}): NuonuoSurface {
  const parsed = NuonuoSurfaceSchema.safeParse(raw)
  if (!parsed.success) {
    throw new SurfaceValidationError(parsed.error.issues.map(i => `${i.path.join('.') || 'surface'}: ${i.message}`).join('; '))
  }
  const data = parsed.data
  const byId = new Map<string, SurfaceComponent>()
  for (const comp of data.components) {
    if (UNSAFE_KEYS.has(comp.id)) throw new SurfaceValidationError(`Unsafe component id "${comp.id}"`)
    if (byId.has(comp.id)) throw new SurfaceValidationError(`Duplicate component id "${comp.id}"`)
    if (comp.component === 'SliderField' && comp.max <= comp.min) {
      throw new SurfaceValidationError(`SliderField "${comp.id}" must have max > min`)
    }
    byId.set(comp.id, comp)
  }

  const rootComp = byId.get(data.root)
  if (!rootComp) throw new SurfaceValidationError(`Root component "${data.root}" not found`)
  if (rootComp.component !== 'Card') throw new SurfaceValidationError(`Root component "${data.root}" must be a Card`)

  const reachable = new Set<string>()
  const visiting = new Set<string>()

  const walk = (id: string, depth: number): void => {
    if (visiting.has(id)) throw new SurfaceValidationError(`Cycle detected at component "${id}"`)
    const comp = byId.get(id)
    if (!comp) throw new SurfaceValidationError(`Dangling child component id "${id}"`)
    if (id !== data.root && comp.component === 'Card') {
      throw new SurfaceValidationError(`Nested Card "${id}" is forbidden; only root may be Card`)
    }
    if (depth > MAX_SURFACE_DEPTH) {
      throw new SurfaceValidationError(`Surface exceeds maximum nesting depth of ${MAX_SURFACE_DEPTH} at "${id}"`)
    }
    visiting.add(id)
    reachable.add(id)
    for (const childId of childrenOf(comp)) walk(childId, depth + 1)
    visiting.delete(id)
  }
  walk(data.root, 0)

  const prunedComponents = data.components.filter(c => reachable.has(c.id))
  let model = sanitizeDataObject(data.dataModel)

  // AC-11a: a recommendation must hit a real option/action; otherwise drop it (legacy/stale suggestions degrade).
  const validRecommended = data.recommended && surfaceChoiceValues({ components: prunedComponents }).includes(data.recommended)
    ? data.recommended : undefined
  const recommended = validRecommended
  const recommendedReason = recommended && data.reason ? data.reason.trim().slice(0, 160) : undefined

  // Seed sensible defaults for any bound interactive control whose path is missing in `dataModel`.
  let hasActionBar = false
  for (const comp of prunedComponents) {
    if (comp.component === 'ActionBar') {
      hasActionBar = true
      const primaries = comp.actions.filter(a => (a.style ?? 'primary') === 'primary')
      if (primaries.length > 1) {
        // Normalize extra primaries to secondary rather than failing a good card.
        comp.actions.forEach((a, idx) => { if (idx > 0 && (a.style ?? 'primary') === 'primary') a.style = 'secondary' })
      }
    } else if (comp.component === 'ChoiceGroup') {
      const cur = getSurfaceValue(model, comp.bind)
      if (cur === undefined) {
        // A recommendation only preselects the default; it never submits the surface.
        const preferred = recommended && comp.options.some(o => o.value === recommended) ? recommended : comp.options[0]!.value
        model = setSurfaceValue(model, comp.bind, comp.multiple ? [] : preferred)
      }
      // Also expose `<id>_options` if options carry `price` and user expressions reference them, when not present.
    } else if (comp.component === 'ToggleRow') {
      if (getSurfaceValue(model, comp.bind) === undefined) model = setSurfaceValue(model, comp.bind, false)
    } else if (comp.component === 'SliderField') {
      if (getSurfaceValue(model, comp.bind) === undefined) model = setSurfaceValue(model, comp.bind, comp.min)
    } else if (comp.component === 'DateTimeField' || comp.component === 'TextField') {
      if (getSurfaceValue(model, comp.bind) === undefined) model = setSurfaceValue(model, comp.bind, '')
    }
  }

  const interactive = data.interactive ?? hasActionBar
  const surfaceId = data.surfaceId ?? opts.fallbackId ?? newId('srf')
  const status = data.status ?? (interactive ? 'pending' : undefined)

  return {
    version: SURFACE_PROTOCOL_VERSION,
    surfaceId,
    catalogId: data.catalogId || NUONUO_CATALOG_ID,
    root: data.root,
    components: prunedComponents,
    dataModel: model,
    interactive,
    ...(status ? { status } : {}),
    ...(data.resolution ? { resolution: data.resolution } : {}),
    ...(recommended ? { recommended } : {}),
    ...(recommendedReason ? { reason: recommendedReason } : {}),
  }
}

/** Helper for first-party & plugin code to construct a validated `NuonuoSurface`. */
export function createSurface(input: {
  surfaceId?: string
  root?: string
  components: SurfaceComponent[]
  dataModel?: Record<string, unknown>
  interactive?: boolean
}): NuonuoSurface {
  return validateSurface({
    version: SURFACE_PROTOCOL_VERSION,
    catalogId: NUONUO_CATALOG_ID,
    root: input.root ?? 'root',
    components: input.components,
    dataModel: input.dataModel ?? {},
    ...(input.surfaceId ? { surfaceId: input.surfaceId } : {}),
    ...(input.interactive !== undefined ? { interactive: input.interactive } : {}),
  })
}

// ── Legacy Static Card (`schedule` / `reminder` / `place`) Migration ─────────

export function legacyCardToSurface(card: unknown, seedId = 'legacy'): NuonuoSurface | undefined {
  if (!card || typeof card !== 'object') return undefined
  const c = card as Record<string, unknown>
  const cleanSeed = seedId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-24) || 'card'
  const surfaceId = `srf_${cleanSeed}`

  if (c.type === 'schedule' && typeof c.date === 'string' && Array.isArray(c.events)) {
    const events = c.events as { start?: string; end?: string; title?: string; location?: string }[]
    return validateSurface({
      version: SURFACE_PROTOCOL_VERSION,
      surfaceId,
      catalogId: NUONUO_CATALOG_ID,
      root: 'root',
      interactive: false,
      dataModel: { date: c.date },
      components: [
        {
          id: 'root',
          component: 'Card',
          title: c.date,
          badge: events.length ? `${events.length} 件` : undefined,
          children: ['timeline'],
        },
        {
          id: 'timeline',
          component: 'Timeline',
          emptyText: '这天没有安排。',
          items: events.slice(0, 12).map((e, idx) => ({
            time: String(e.start ?? ''),
            ...(e.end ? { end: String(e.end) } : {}),
            title: String(e.title ?? '日程'),
            ...(e.location ? { subtitle: String(e.location) } : {}),
            highlight: idx === 0,
          })),
        },
      ],
    })
  }

  if (c.type === 'reminder' && typeof c.title === 'string' && typeof c.at === 'string') {
    return validateSurface({
      version: SURFACE_PROTOCOL_VERSION,
      surfaceId,
      catalogId: NUONUO_CATALOG_ID,
      root: 'root',
      interactive: false,
      dataModel: {},
      components: [
        {
          id: 'root',
          component: 'Card',
          title: '提醒已设好',
          tone: 'accent',
          children: ['item'],
        },
        {
          id: 'item',
          component: 'Timeline',
          items: [{
            time: c.at,
            title: c.title,
            ...(typeof c.note === 'string' && c.note ? { subtitle: c.note } : {}),
            highlight: true,
          }],
        },
      ],
    })
  }

  if (c.type === 'place' && typeof c.name === 'string') {
    return validateSurface({
      version: SURFACE_PROTOCOL_VERSION,
      surfaceId,
      catalogId: NUONUO_CATALOG_ID,
      root: 'root',
      interactive: false,
      dataModel: {},
      components: [
        {
          id: 'root',
          component: 'Card',
          title: c.name,
          children: ['place'],
        },
        {
          id: 'place',
          component: 'PlaceItem',
          name: c.name,
          ...(typeof c.address === 'string' && c.address ? { address: c.address } : {}),
          ...(typeof c.note === 'string' && c.note ? { note: c.note } : {}),
          ...(typeof c.url === 'string' && c.url ? { url: c.url } : {}),
        },
      ],
    })
  }

  // `mac_permission` intentionally returns undefined so it continues using the hardcoded OS permission card.
  return undefined
}

// ── Action Submission Sanitizer & Summary ────────────────────────────────────

export function summarizeSurfaceResolution(
  surface: NuonuoSurface,
  actionId: string,
  submittedValues: Record<string, unknown>,
): { label: string; summary: string; sanitizedValues: Record<string, unknown>; mergedDataModel: Record<string, unknown> } {
  const actionBars = surface.components.filter((c): c is z.infer<typeof ActionBarComponentSchema> => c.component === 'ActionBar')
  if (!actionBars.length) throw new SurfaceValidationError('Surface has no ActionBar to submit')
  const action = actionBars.flatMap(b => b.actions).find(a => a.id === actionId)
  if (!action) throw new SurfaceValidationError(`Unknown actionId "${actionId}" on surface "${surface.surfaceId}"`)

  let merged = sanitizeDataObject(surface.dataModel)
  const sanitizedValues: Record<string, unknown> = {}
  const pieces: string[] = []

  for (const comp of surface.components) {
    if (
      comp.component !== 'ChoiceGroup' &&
      comp.component !== 'ToggleRow' &&
      comp.component !== 'SliderField' &&
      comp.component !== 'DateTimeField' &&
      comp.component !== 'TextField'
    ) {
      continue
    }
    const incoming = getSurfaceValue(submittedValues, comp.bind)
    const rawVal = incoming !== undefined ? incoming : getSurfaceValue(merged, comp.bind)

    if (comp.component === 'ChoiceGroup') {
      const validSet = new Set(comp.options.map(o => o.value))
      if (comp.multiple) {
        const arr = Array.isArray(rawVal) ? rawVal.map(String).filter(v => validSet.has(v)) : []
        merged = setSurfaceValue(merged, comp.bind, arr)
        sanitizedValues[comp.bind] = arr
        const labels = arr.map(v => comp.options.find(o => o.value === v)?.label ?? v)
        pieces.push(labels.length ? labels.join('、') : '未选')
      } else {
        const str = typeof rawVal === 'string' && validSet.has(rawVal) ? rawVal : comp.options[0]!.value
        merged = setSurfaceValue(merged, comp.bind, str)
        sanitizedValues[comp.bind] = str
        const optLabel = comp.options.find(o => o.value === str)?.label ?? str
        pieces.push(optLabel)
      }
    } else if (comp.component === 'ToggleRow') {
      const bool = Boolean(rawVal)
      merged = setSurfaceValue(merged, comp.bind, bool)
      sanitizedValues[comp.bind] = bool
      pieces.push(`${comp.label}: ${bool ? '开' : '关'}`)
    } else if (comp.component === 'SliderField') {
      const n = Number(rawVal)
      const clamped = Number.isFinite(n) ? Math.min(comp.max, Math.max(comp.min, n)) : comp.min
      merged = setSurfaceValue(merged, comp.bind, clamped)
      sanitizedValues[comp.bind] = clamped
      pieces.push(`${comp.label}: ${comp.prefix ?? ''}${clamped}${comp.unit ?? ''}`)
    } else if (comp.component === 'DateTimeField') {
      const str = typeof rawVal === 'string' ? rawVal.trim().slice(0, 40) : ''
      merged = setSurfaceValue(merged, comp.bind, str)
      sanitizedValues[comp.bind] = str
      if (str) pieces.push(`${comp.label}: ${str}`)
    } else if (comp.component === 'TextField') {
      const str = typeof rawVal === 'string' ? rawVal.trim().slice(0, 500) : ''
      merged = setSurfaceValue(merged, comp.bind, str)
      sanitizedValues[comp.bind] = str
      if (str) pieces.push(comp.label ? `${comp.label}: ${str}` : str)
    }
  }

  const evaluatedLabel = evaluateSurfaceText(action.label, merged).trim() || action.label
  const detail = pieces.filter(Boolean).join(' · ')
  const summary = detail ? `${evaluatedLabel}（${detail}）` : evaluatedLabel
  return {
    label: evaluatedLabel.slice(0, 120),
    summary: summary.slice(0, 240),
    sanitizedValues,
    mergedDataModel: merged,
  }
}

export function describeSurfaceCatalog() {
  return {
    protocolVersion: SURFACE_PROTOCOL_VERSION,
    catalogId: NUONUO_CATALOG_ID,
    limits: { maxComponents: MAX_SURFACE_COMPONENTS, maxDepth: MAX_SURFACE_DEPTH },
    components: SURFACE_COMPONENT_KINDS,
    functions: ['count', 'sum', 'daysBetween', 'currency'],
  }
}

// ── Two-Step On-Demand LLM Synthesis ─────────────────────────────────────────

const SYNTHESIS_SYSTEM = `You compose clean, native A2UI v1.0 surfaces for Nuonuo's Core Catalog (${NUONUO_CATALOG_ID}).
Follow these strict rules:
1. Root MUST be id "root" with component "Card". NEVER nest another Card inside children.
2. Maximum nesting depth is 3, maximum 24 components total. Every id in children MUST exist in components.
3. Prefer high-signal domain components over verbose stacks:
   - Schedule or reminders -> Timeline (items with time, optional end, title, optional subtitle, highlight).
   - Map/venue/location -> PlaceItem (name, address, note, optional url).
   - Spec/price/metric rows -> KeyValue (label, value, optional sublabel, mono: true for prices/numbers).
   - Single or multi-choice -> ChoiceGroup (bind: "@selected", multiple: true/false, variant: "chips" or "list", options: [{ value, label, description?, meta?, price? }]).
   - Switches, numeric ranges, dates/times, short notes -> ToggleRow, SliderField, DateTimeField, TextField (all with bind starting with "@").
4. Dynamic reactive strings may use "@{path}" or pure functions: "\${count(@selected)}", "\${currency(sum(@items, @selected, 'price'), '¥')}", "\${daysBetween(@startDate, @endDate)}". If using sum(@items, ...), include that array in dataModel.items!
5. Include ActionBar ONLY when interactive=true (1 primary submit action + optional secondary cancel/skip action). Never invent spending/payment/shell approval cards.`

const SynthesisOutputSchema = z.object({
  root: z.literal('root'),
  components: z.array(SurfaceComponentSchema).min(2).max(MAX_SURFACE_COMPONENTS),
  dataModel: z.record(z.string(), z.unknown()),
})

const SYNTHESIS_FIELDS = `- root: string, always "root"
- components: array of catalog components (each has unique "id" and "component" in [${SURFACE_COMPONENT_KINDS.join(', ')}]; root "Card" lists child ids in "children")
- dataModel: JSON object holding initial values for every "@..." bind path and any arrays referenced by sum()/count()`

const SYNTHESIS_EXAMPLE: z.infer<typeof SynthesisOutputSchema> = {
  root: 'root',
  dataModel: {
    selected: ['cloud_a', 'cloud_b'],
    items: [
      { value: 'cloud_a', price: 820 },
      { value: 'cloud_b', price: 600 },
    ],
  },
  components: [
    {
      id: 'root',
      component: 'Card',
      title: '闲置订阅清查',
      subtitle: '勾选需要草拟退订邮件的服务',
      badge: '省 ${currency(sum(@items, @selected, "price"), "¥")}/年',
      tone: 'accent',
      children: ['choices', 'actions'],
    },
    {
      id: 'choices',
      component: 'ChoiceGroup',
      bind: '@selected',
      multiple: true,
      variant: 'list',
      options: [
        { value: 'cloud_a', label: '闲置测试云主机', description: '近 60 天零流量', meta: '¥820/年', price: 820 },
        { value: 'cloud_b', label: '旧团队白板订阅', description: '上次登录 4 个月前', meta: '¥600/年', price: 600 },
      ],
    },
    {
      id: 'actions',
      component: 'ActionBar',
      actions: [
        { id: 'confirm', label: '草拟退订（${count(@selected)} 项）', style: 'primary' },
        { id: 'skip', label: '暂不处理', style: 'secondary' },
      ],
    },
  ],
}

/**
 * Synthesizes and validates a `NuonuoSurface` on demand from a lightweight `SurfaceBrief`.
 * Returns `undefined` on model/validation failure so the caller's text reply or report still succeeds gracefully.
 */
export async function synthesizeSurface(
  hub: ModelHub | undefined,
  role: RoleId,
  brief: SurfaceBrief,
  opts: { ref?: string } = {},
): Promise<NuonuoSurface | undefined> {
  if (!hub) return undefined
  const interactive = Boolean(brief.interactive)
  const prompt = [
    `Goal: ${brief.goal}`,
    `Interactive (needs owner input + ActionBar): ${interactive ? 'YES' : 'NO (display-only, do NOT include ActionBar)'}`,
    brief.data ? `Structured data:\n${JSON.stringify(brief.data, null, 2)}` : '',
  ].filter(Boolean).join('\n\n')

  try {
    const raw = await generateStructured(hub, role, {
      system: SYNTHESIS_SYSTEM,
      prompt,
      schema: SynthesisOutputSchema,
      fields: SYNTHESIS_FIELDS,
      example: SYNTHESIS_EXAMPLE,
      ...(opts.ref ? { ref: opts.ref } : {}),
      maxOutputTokens: 2_048,
    })
    return validateSurface({
      version: SURFACE_PROTOCOL_VERSION,
      catalogId: NUONUO_CATALOG_ID,
      root: raw.root,
      components: raw.components,
      dataModel: raw.dataModel,
      interactive,
    })
  } catch (error) {
    console.warn(`[surface] synthesis skipped (${role}):`, error instanceof Error ? error.message : String(error))
    return undefined
  }
}
