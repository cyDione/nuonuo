/**
 * Server-persisted background pause scopes (P2 AC-10).
 *
 * A pause is scoped (one source, one follow-up agreement, one routine, proactive screening, or one task) and versioned
 * by a monotonic epoch persisted in KV. Scheduling, incoming review, retries, model calls and delivery all consult this
 * registry; late callbacks compare the pause state/epoch before writing anything. Pauses survive restarts and are
 * never auto-resumed. Mute is a separate notification-layer setting (see daemon notices), not stored here.
 */
import { kvGet, kvSet, newId, schema, type Store } from '@nuonuo/db'
import { and, eq, inArray } from 'drizzle-orm'

export type PauseKind = 'source' | 'followup' | 'routine' | 'proactive' | 'task'
export const PAUSE_KINDS: readonly PauseKind[] = ['source', 'followup', 'routine', 'proactive', 'task']
export const PAUSE_EPOCH_KEY = 'background:pause:epoch'

export interface BackgroundPause {
  id: string
  kind: PauseKind
  targetId: string
  scopeKey: string
  reason: string | null
  pausedAt: number
  pausedBy: string
  resumedAt: number | null
  active: boolean
  version: number
  createdAt: number
  updatedAt: number
}

export interface PauseScope { kind: PauseKind; targetId: string; reason?: string }

export const pauseScopeKey = (kind: PauseKind, targetId: string) => `${kind}:${targetId}`

function normalizeScope(input: PauseScope): PauseScope | undefined {
  if (!PAUSE_KINDS.includes(input.kind)) return undefined
  const raw = String(input.targetId ?? '').trim()
  const targetId = input.kind === 'proactive' && !raw ? '*' : raw
  if (!targetId) return undefined
  return { kind: input.kind, targetId, ...(input.reason ? { reason: input.reason } : {}) }
}

export class PauseRegistry {
  constructor(private store: Store, private now: () => number = Date.now) {}

  epoch(): number {
    return kvGet<number>(this.store, PAUSE_EPOCH_KEY) ?? 0
  }

  active(): BackgroundPause[] {
    return this.store.db.select().from(schema.backgroundPauses).where(eq(schema.backgroundPauses.active, true)).all() as BackgroundPause[]
  }

  activeKeys(): Set<string> {
    return new Set(this.active().map(p => p.scopeKey))
  }

  /** Pauses one or more scopes; bumps the global pause epoch and records each active row's version. */
  pause(scopes: PauseScope[], by = 'owner'): BackgroundPause[] {
    const normalized = scopes.map(normalizeScope).filter((s): s is PauseScope => Boolean(s))
    if (!normalized.length) return []
    const at = this.now()
    return this.store.atomic(() => {
      const version = this.epoch() + 1
      kvSet(this.store, PAUSE_EPOCH_KEY, version)
      const out: BackgroundPause[] = []
      for (const scope of normalized) {
        const scopeKey = pauseScopeKey(scope.kind, scope.targetId)
        const existing = this.store.db.select().from(schema.backgroundPauses)
          .where(and(eq(schema.backgroundPauses.scopeKey, scopeKey), eq(schema.backgroundPauses.active, true))).get()
        if (existing) {
          this.store.db.update(schema.backgroundPauses).set({
            reason: scope.reason ?? existing.reason, pausedAt: at, pausedBy: by, version, updatedAt: at,
          }).where(eq(schema.backgroundPauses.id, existing.id)).run()
          out.push(this.store.db.select().from(schema.backgroundPauses).where(eq(schema.backgroundPauses.id, existing.id)).get() as BackgroundPause)
        } else {
          const id = newId('psc')
          this.store.db.insert(schema.backgroundPauses).values({
            id, kind: scope.kind, targetId: scope.targetId, scopeKey, reason: scope.reason ?? null,
            pausedAt: at, pausedBy: by, active: true, version, createdAt: at, updatedAt: at,
          }).run()
          out.push(this.store.db.select().from(schema.backgroundPauses).where(eq(schema.backgroundPauses.id, id)).get() as BackgroundPause)
        }
      }
      return out
    })
  }

  /** Resumes the given scopes (or every active scope when omitted); bumps the epoch once. */
  resume(scopes?: { kind: PauseKind; targetId: string }[]): BackgroundPause[] {
    const at = this.now()
    return this.store.atomic(() => {
      const active = this.active()
      const wanted = scopes?.length
        ? new Set(scopes.map(s => pauseScopeKey(s.kind, s.kind === 'proactive' && !s.targetId.trim() ? '*' : s.targetId.trim())))
        : undefined
      const rows = active.filter(p => !wanted || wanted.has(p.scopeKey))
      if (!rows.length) return []
      const version = this.epoch() + 1
      kvSet(this.store, PAUSE_EPOCH_KEY, version)
      const ids = rows.map(r => r.id)
      this.store.db.update(schema.backgroundPauses).set({ active: false, resumedAt: at, version, updatedAt: at })
        .where(inArray(schema.backgroundPauses.id, ids)).run()
      return rows.map(r => ({ ...r, active: false, resumedAt: at, version, updatedAt: at }))
    })
  }

  isPaused(kind: PauseKind, targetId: string): boolean {
    const id = kind === 'proactive' && !targetId ? '*' : targetId
    const row = this.store.db.select({ id: schema.backgroundPauses.id }).from(schema.backgroundPauses)
      .where(and(eq(schema.backgroundPauses.scopeKey, pauseScopeKey(kind, id)), eq(schema.backgroundPauses.active, true))).get()
    return Boolean(row)
  }

  isSourcePaused(sourceId: string): boolean {
    return this.isPaused('source', sourceId)
  }

  isFollowupPaused(f: { id: string; source: string; ticketId: string }): boolean {
    return this.isPaused('followup', f.id) || this.isPaused('source', f.source) || this.isPaused('task', f.ticketId)
  }

  isRoutinePaused(r: { id: string }): boolean {
    return this.isPaused('routine', r.id) || this.isPaused('source', 'cron')
  }

  isProactivePaused(source?: string): boolean {
    return this.isPaused('proactive', '*') || Boolean(source && this.isPaused('proactive', source))
  }

  isTicketPaused(ticketId: string): boolean {
    return this.isPaused('task', ticketId)
  }
}
