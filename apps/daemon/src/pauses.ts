/**
 * P2 background pause orchestration (AC-10): preview impact, persist pause scopes, cancel queued work, abort in-flight
 * checks/model turns/network requests, stop source scans and verify current state once on resume without catching up
 * missed periods. Delivered result cards are always preserved.
 */
import type { AgentRuntime, Bus } from '@nuonuo/agent-runtime'
import {
  ACTIVE_FOLLOWUP_STATUSES, cancelFollowupEffect, DomainError, followupSummary, PauseRegistry, pauseScopeKey,
  type BackgroundPause, type Engine, type Followup, type Followups, type PauseKind, type PauseScope, type TicketFollowupSummary,
} from '@nuonuo/core'
import { schema, type Store } from '@nuonuo/db'
import { and, eq, inArray } from 'drizzle-orm'
import type { Routines, SourceRegistry } from '@nuonuo/sources'
import { notifySettings } from './notices'

export interface PauseServiceDeps {
  store: Store
  bus: Bus
  registry: PauseRegistry
  followups: Followups
  routines: Routines
  sources: SourceRegistry
  agents: AgentRuntime
  engine: Engine
  now?: () => number
}

export interface PauseAgreementView {
  id: string
  ticketId: string
  source: string
  status: string
  version: number
  targetLabel: string
  targetEmail: string
  dueAt: number
  timezone: string
  paused: boolean
  threadUrl?: string
}

export interface PauseRoutineView { id: string; name: string; schedule: string; enabled: boolean; next: number | null }

export interface PauseSourceView { id: string; title: string; enabled: boolean; authorized?: boolean }

export interface PauseTaskView { id: string; title: string; source: string; stage: string }

export interface PauseImpact {
  scopes: { kind: PauseKind; targetId: string; scopeKey: string }[]
  sources: PauseSourceView[]
  followups: PauseAgreementView[]
  routines: PauseRoutineView[]
  tasks: PauseTaskView[]
  proactive: boolean
  unaffected: { otherSources: PauseSourceView[]; manualWork: true; approvals: true }
}

export interface MuteImpact {
  muted: boolean
  ordinaryReminders: boolean
  checksContinue: true
  siteResultsContinue: true
  approvalsUnaffected: true
  agreements: { followups: PauseAgreementView[]; routines: PauseRoutineView[]; sources: PauseSourceView[]; tasks: PauseTaskView[] }
}

export interface PauseResumeResult {
  scopeKey?: string
  id?: string
  status: 'resumed' | 'unverifiable' | 'cancelled' | 'still_paused' | 'disabled' | 'rescheduled' | 'preserved'
  detail?: string
}

export interface AttentionOverview {
  epoch: number
  muted: boolean
  pauses: (BackgroundPause & { impact: PauseImpact })[]
  muteImpact: MuteImpact
  agreements: MuteImpact['agreements']
}

function normalizeScopes(scopes: { kind: PauseKind; targetId?: string; reason?: string }[]): PauseScope[] {
  const out: PauseScope[] = []
  for (const s of scopes) {
    if (!['source', 'followup', 'routine', 'proactive', 'task'].includes(s.kind)) throw new DomainError('invalid', `无效的暂停范围 ${String(s.kind)}`)
    const targetId = String(s.targetId ?? '').trim() || (s.kind === 'proactive' ? '*' : '')
    if (!targetId) throw new DomainError('invalid', '暂停范围缺少目标')
    out.push({ kind: s.kind, targetId, ...(s.reason ? { reason: s.reason } : {}) })
  }
  return out
}

export class PauseService {
  private readonly now: () => number
  constructor(private deps: PauseServiceDeps) {
    this.now = deps.now ?? Date.now
  }

  private get registry(): PauseRegistry { return this.deps.registry }

  private agreement(f: Followup, opts: { includeThreadUrl?: boolean } = {}): PauseAgreementView {
    const s: TicketFollowupSummary = followupSummary(f, { includeThreadUrl: opts.includeThreadUrl })
    return {
      id: f.id, ticketId: f.ticketId, source: f.source, status: f.status, version: f.version,
      targetLabel: f.targetLabel, targetEmail: f.targetEmail, dueAt: f.dueAt, timezone: f.timezone,
      paused: this.registry.isFollowupPaused(f),
      ...(s.threadUrl ? { threadUrl: s.threadUrl } : {}),
    }
  }

  private taskView(t: ReturnType<Engine['ticket']>): PauseTaskView {
    return { id: t.id, title: t.title, source: t.threadId.split(':')[0] ?? 'webchat', stage: this.deps.engine.stage(t) }
  }

  private openTasks(): PauseTaskView[] {
    return this.deps.engine.tickets({ open: true }).filter(t => !t.ended).map(t => this.taskView(t))
  }

  private agreements(opts: { includeThreadUrl?: boolean } = {}): MuteImpact['agreements'] {
    const followups = this.deps.followups.list({ statuses: ACTIVE_FOLLOWUP_STATUSES }).map(f => this.agreement(f, opts))
    const routines = this.deps.routines.list().filter(r => r.enabled)
      .map(r => ({ id: r.id, name: r.name, schedule: r.schedule, enabled: r.enabled, next: r.next }))
    const sources = this.deps.sources.list().filter(s => s.enabled)
      .map(s => ({ id: s.id, title: s.title, enabled: s.enabled, ...(s.authorized !== undefined ? { authorized: s.authorized } : {}) }))
    return { followups, routines, sources, tasks: this.openTasks() }
  }

  private sourceView(id: string): PauseSourceView | undefined {
    const s = this.deps.sources.list().find(x => x.id === id)
    return s ? { id: s.id, title: s.title, enabled: s.enabled, ...(s.authorized !== undefined ? { authorized: s.authorized } : {}) } : undefined
  }

  impact(scopes: PauseScope[], opts: { includeThreadUrl?: boolean } = {}): PauseImpact {
    const sourceMap = new Map<string, PauseSourceView>()
    const followupMap = new Map<string, PauseAgreementView>()
    const routineMap = new Map<string, PauseRoutineView>()
    const taskMap = new Map<string, PauseTaskView>()
    let proactive = false
    const activeFollowups = this.deps.followups.list({ statuses: ACTIVE_FOLLOWUP_STATUSES })
    const enabledRoutines = this.deps.routines.list().filter(r => r.enabled)
    const addTask = (id: string) => {
      try { const t = this.deps.engine.ticket(id); if (!t.ended) taskMap.set(t.id, this.taskView(t)) } catch { /* missing */ }
    }
    for (const scope of scopes) {
      if (scope.kind === 'source') {
        const src = this.sourceView(scope.targetId)
        if (src) sourceMap.set(src.id, src)
        for (const f of activeFollowups.filter(x => x.source === scope.targetId)) followupMap.set(f.id, this.agreement(f, opts))
        if (scope.targetId === 'cron') for (const r of enabledRoutines) routineMap.set(r.id, { id: r.id, name: r.name, schedule: r.schedule, enabled: r.enabled, next: r.next })
        if (scope.targetId !== 'cron') proactive = true
      } else if (scope.kind === 'followup') {
        const f = this.deps.followups.get(scope.targetId)
        if (f) followupMap.set(f.id, this.agreement(f, opts))
      } else if (scope.kind === 'routine') {
        const r = this.deps.routines.get(scope.targetId)
        if (r) routineMap.set(r.id, { id: r.id, name: r.name, schedule: r.schedule, enabled: r.enabled, next: r.enabled ? (this.deps.routines.list().find(x => x.id === r.id)?.next ?? null) : null })
      } else if (scope.kind === 'task') {
        addTask(scope.targetId)
        for (const f of activeFollowups.filter(x => x.ticketId === scope.targetId)) followupMap.set(f.id, this.agreement(f, opts))
      } else if (scope.kind === 'proactive') {
        proactive = true
        if (scope.targetId !== '*') {
          const src = this.sourceView(scope.targetId)
          if (src) sourceMap.set(src.id, src)
        }
      }
    }
    const pausedSourceIds = new Set(scopes.filter(s => s.kind === 'source').map(s => s.targetId))
    const otherSources = this.deps.sources.list().filter(s => s.enabled && !pausedSourceIds.has(s.id))
      .map(s => ({ id: s.id, title: s.title, enabled: s.enabled, ...(s.authorized !== undefined ? { authorized: s.authorized } : {}) }))
    return {
      scopes: scopes.map(s => ({ kind: s.kind, targetId: s.targetId, scopeKey: pauseScopeKey(s.kind, s.targetId) })),
      sources: [...sourceMap.values()],
      followups: [...followupMap.values()],
      routines: [...routineMap.values()],
      tasks: [...taskMap.values()],
      proactive,
      unaffected: { otherSources, manualWork: true, approvals: true },
    }
  }

  muteImpact(opts: { includeThreadUrl?: boolean } = {}): MuteImpact {
    const muted = notifySettings(this.deps.store).muted
    return {
      muted, ordinaryReminders: !muted, checksContinue: true, siteResultsContinue: true, approvalsUnaffected: true,
      agreements: this.agreements(opts),
    }
  }

  overview(opts: { includeThreadUrl?: boolean } = {}): AttentionOverview {
    const active = this.registry.active()
    return {
      epoch: this.registry.epoch(),
      muted: notifySettings(this.deps.store).muted,
      pauses: active.map(p => ({ ...p, impact: this.impact([{ kind: p.kind, targetId: p.targetId }], opts) })),
      muteImpact: this.muteImpact(opts),
      agreements: this.agreements(opts),
    }
  }

  private validate(scopes: PauseScope[]): void {
    for (const s of scopes) {
      if (s.kind === 'source' && !this.deps.sources.has(s.targetId)) throw new DomainError('missing', `没有来源 ${s.targetId}`)
      if (s.kind === 'followup') {
        const f = this.deps.followups.get(s.targetId)
        if (!f) throw new DomainError('missing', `没有跟进 ${s.targetId}`)
        if (!(ACTIVE_FOLLOWUP_STATUSES as readonly string[]).includes(f.status)) throw new DomainError('conflict', '跟进已结束')
      }
      if (s.kind === 'routine' && !this.deps.routines.get(s.targetId)) throw new DomainError('missing', `没有定时任务 ${s.targetId}`)
      if (s.kind === 'task') {
        const t = this.deps.store.db.select({ id: schema.tickets.id, ended: schema.tickets.ended }).from(schema.tickets).where(eq(schema.tickets.id, s.targetId)).get()
        if (!t) throw new DomainError('missing', `没有任务 ${s.targetId}`)
        if (t.ended) throw new DomainError('conflict', '任务已结束')
      }
      if (s.kind === 'proactive' && s.targetId !== '*' && !this.deps.sources.has(s.targetId)) throw new DomainError('missing', `没有来源 ${s.targetId}`)
    }
  }

  private affectedFollowups(scopes: PauseScope[]): Followup[] {
    const active = this.deps.followups.list({ statuses: ACTIVE_FOLLOWUP_STATUSES })
    const ids = new Set<string>()
    for (const s of scopes) {
      if (s.kind === 'followup') ids.add(s.targetId)
      if (s.kind === 'source') for (const f of active) if (f.source === s.targetId) ids.add(f.id)
      if (s.kind === 'task') for (const f of active) if (f.ticketId === s.targetId) ids.add(f.id)
    }
    return active.filter(f => ids.has(f.id))
  }

  private cancelProactiveEffects(scopes: PauseScope[]): void {
    const pauseAll = scopes.some(s => s.kind === 'proactive' && s.targetId === '*')
    const sources = new Set(scopes.filter(s => s.kind === 'source').map(s => s.targetId))
    for (const s of scopes) if (s.kind === 'proactive' && s.targetId !== '*') sources.add(s.targetId)
    if (pauseAll) {
      this.deps.store.db.delete(schema.effects).where(eq(schema.effects.kind, 'proactive.screen')).run()
      return
    }
    if (!sources.size) return
    const rows = this.deps.store.db.select({ id: schema.triggers.id }).from(schema.triggers)
      .where(inArray(schema.triggers.source, [...sources])).all()
    const ids = rows.map(r => r.id)
    if (!ids.length) return
    this.deps.store.db.delete(schema.effects).where(and(eq(schema.effects.kind, 'proactive.screen'), inArray(schema.effects.key, ids))).run()
  }

  /** Persists the pause, cancels queued work in scope, aborts in-flight turns/checks and stops source scans. */
  async pause(input: { scopes: { kind: PauseKind; targetId?: string; reason?: string }[] }): Promise<{ pauses: BackgroundPause[]; impact: PauseImpact }> {
    const scopes = normalizeScopes(input.scopes)
    if (!scopes.length) throw new DomainError('invalid', '请选择要暂停的范围')
    this.validate(scopes)
    const at = this.now()
    const affectedTickets = new Set<string>()
    const affectedFollowups = this.affectedFollowups(scopes)
    const taskTickets = scopes.filter(s => s.kind === 'task').map(s => s.targetId)
    const taskSessions = new Map<string, string[]>()
    for (const ticketId of taskTickets) {
      try {
        const ticket = this.deps.engine.ticket(ticketId)
        taskSessions.set(ticketId, [ticket.sessionId, ...this.deps.agents.children(ticket.sessionId)])
      } catch { /* missing handled in validate */ }
    }
    const rows = this.deps.store.atomic(() => {
      const paused = this.registry.pause(scopes, 'owner')
      for (const f of affectedFollowups) {
        if (f.status === 'checking') {
          this.deps.store.db.update(schema.followups).set({ status: 'waiting', claimedAt: null, updatedAt: at }).where(eq(schema.followups.id, f.id)).run()
        }
        cancelFollowupEffect(this.deps.store, f.id)
        affectedTickets.add(f.ticketId)
      }
      for (const ticketId of taskTickets) {
        affectedTickets.add(ticketId)
        for (const sessionId of taskSessions.get(ticketId) ?? []) {
          this.deps.agents.discardPending(sessionId)
          this.deps.store.db.update(schema.sessions).set({ state: 'idle', updatedAt: at }).where(eq(schema.sessions.id, sessionId)).run()
        }
      }
      this.cancelProactiveEffects(scopes)
      return paused
    })
    // Abort in-flight follow-up reads/drafts, running worker turns/commands and paused source scans.
    this.deps.followups.abortInFlight(f => this.registry.isFollowupPaused(f))
    for (const ticketId of taskTickets) {
      for (const sessionId of taskSessions.get(ticketId) ?? []) this.deps.agents.cancel(sessionId)
    }
    await this.deps.sources.syncPaused()
    this.emitChanged([...affectedTickets])
    return { pauses: rows, impact: this.impact(scopes) }
  }

  /** Resumes scopes (all active when omitted), checks source authorization/task state, verifies current state once. */
  async resume(input: { scopes?: { kind: PauseKind; targetId?: string }[] } = {}): Promise<{ resumed: BackgroundPause[]; results: PauseResumeResult[]; impact: PauseImpact }> {
    // Explicit empty array is a client error; only omitting `scopes` means "resume all active pauses".
    if (input.scopes !== undefined && input.scopes.length === 0) throw new DomainError('invalid', '请指定要恢复的范围')
    const scopes = input.scopes !== undefined ? normalizeScopes(input.scopes) : undefined
    const rows = this.registry.resume(scopes?.map(s => ({ kind: s.kind, targetId: s.targetId })))
    if (!rows.length) return { resumed: [], results: [], impact: this.impact(scopes ?? []) }
    const now = this.now()
    const affectedTickets = new Set<string>()
    const results: PauseResumeResult[] = []
    // Sources whose authorization was revoked (or that were disabled) while paused stay stopped and report unverifiable.
    const blockedSources = new Map<string, 'source_disabled' | 'auth_revoked'>()
    for (const row of rows) {
      if (row.kind !== 'source') continue
      const src = this.sourceView(row.targetId)
      if (!src || src.enabled === false) {
        blockedSources.set(row.targetId, 'source_disabled')
        results.push({ scopeKey: row.scopeKey, status: 'unverifiable', detail: '来源已停用，无法核实' })
      } else if (src.authorized === false) {
        blockedSources.set(row.targetId, 'auth_revoked')
        results.push({ scopeKey: row.scopeKey, status: 'unverifiable', detail: '来源未授权或授权已失效，已保持停读' })
      } else {
        results.push({ scopeKey: row.scopeKey, status: 'resumed' })
      }
    }
    const followupIds = new Set<string>()
    for (const row of rows) {
      if (row.kind === 'followup') followupIds.add(row.targetId)
      if (row.kind === 'source') for (const f of this.deps.followups.list({ statuses: ACTIVE_FOLLOWUP_STATUSES })) if (f.source === row.targetId) followupIds.add(f.id)
      if (row.kind === 'task') for (const f of this.deps.followups.list({ statuses: ACTIVE_FOLLOWUP_STATUSES })) if (f.ticketId === row.targetId) followupIds.add(f.id)
    }
    // Agreements of a blocked source: only undelivered waiting/checking rows become unverifiable; delivered cards are preserved.
    for (const id of followupIds) {
      const f = this.deps.followups.get(id)
      if (!f) continue
      affectedTickets.add(f.ticketId)
      const failure = blockedSources.get(f.source)
      if (!failure) continue
      if (f.status === 'waiting' || f.status === 'checking') {
        const detail = failure === 'source_disabled' ? '来源已停用，无法核实' : '来源未授权或授权已失效，无法核实'
        this.deps.followups.markUnverifiable(f.id, failure, detail)
        results.push({ id: f.id, status: 'unverifiable', detail })
        followupIds.delete(id)
      } else {
        // Already delivered result card (draft_delivered / needs_decision / unverifiable): keep body, meta, status, version.
        cancelFollowupEffect(this.deps.store, f.id)
        results.push({ id: f.id, status: 'preserved', detail: '已交付结果已保留' })
        followupIds.delete(id)
      }
    }
    const resumedFollowups = this.deps.followups.resumeAfterPause([...followupIds])
    for (const r of resumedFollowups) results.push({ id: r.id, status: r.status })
    // Tasks: resume once for the current state when still open; ended tickets are cancelled; no backlog replay.
    for (const row of rows) {
      if (row.kind !== 'task') continue
      affectedTickets.add(row.targetId)
      try {
        const r = this.deps.engine.resumeAfterPause(row.targetId)
        results.push({ id: row.targetId, status: r === 'cancelled' ? 'cancelled' : 'resumed', ...(r === 'already_running' ? { detail: '任务仍在运行' } : {}) })
      } catch (error) {
        if (error instanceof DomainError && error.code === 'missing') results.push({ id: row.targetId, status: 'cancelled', detail: '任务不存在' })
        else throw error
      }
    }
    // Routines: never catch up missed periods; keep only the future schedule.
    const routineIds = new Set<string>()
    for (const row of rows) {
      if (row.kind === 'routine') routineIds.add(row.targetId)
      if (row.kind === 'source' && row.targetId === 'cron') for (const r of this.deps.routines.list()) routineIds.add(r.id)
    }
    for (const id of routineIds) {
      const r = this.deps.routines.get(id)
      if (!r || !r.enabled) continue
      if (this.registry.isRoutinePaused(r)) continue
      this.deps.routines.skipMissed(id, now)
      results.push({ id, status: 'rescheduled' })
    }
    // Blocked sources are skipped: no transient start / pollOnce while unauthorized or disabled.
    // Sources resumed in this call are explicit so a freshly restarted registry skips paused-period backlog too.
    const resumedSourceIds = rows.filter(r => r.kind === 'source' && !blockedSources.has(r.targetId)).map(r => r.targetId)
    await this.deps.sources.syncPaused({ skip: blockedSources.keys(), resumed: resumedSourceIds })
    for (const sourceId of blockedSources.keys()) await this.deps.sources.stopSource(sourceId)
    this.emitChanged([...affectedTickets])
    return { resumed: rows, results, impact: this.impact(scopes ?? []) }
  }

  private emitChanged(ticketIds: string[]): void {
    for (const ticketId of [...new Set(ticketIds)]) this.deps.bus.emit({ type: 'ticket.updated', ticketId })
    this.deps.bus.emit({ type: 'pause.updated' })
    this.deps.bus.emit({ type: 'activity.updated' })
    // Admin web clients invalidate their attention query from settings.updated; light devices rely on pause.updated + refetch.
    this.deps.bus.emit({ type: 'settings.updated', keys: ['attention', 'pause', 'notify'] })
  }
}
