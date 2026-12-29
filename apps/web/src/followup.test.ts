import { describe, expect, it } from 'vitest'
import type { FollowupResultMeta, Ticket, TicketFollowupSummary } from './api'
import { canWriteTaskScopes, followupCardBranch, followupPhase, formatFollowupTime, groupActivityTickets, groupOwnerAsks, resolveFollowupInput, toFollowupInput, validRecommendation } from './tasks'

const baseTicket = (over: Partial<Ticket>): Ticket => ({
  id: 'tkt_1', title: '任务', name: 't', note: null, stage: 'idle', stageLabel: '在等后续', conversationId: 'cnv_1', source: 'webchat',
  directory: '', latestReport: null, attention: null, approvals: [], ended: null, createdAt: 1, updatedAt: 1, proactive: false, why: null,
  ...over,
})
const summary = (over: Partial<TicketFollowupSummary> = {}): TicketFollowupSummary => ({
  id: 'fup_1', version: 1, status: 'waiting', targetEmail: 'xiaolin@example.com', targetLabel: '小林',
  dueAt: Date.UTC(2026, 11, 30, 7, 0), timezone: 'Asia/Shanghai', lastVerifiedAt: null, detail: null, outcomeReason: null,
  canReschedule: true, canCancel: true, canRedraft: false, canRestartFromFollowupSent: false, threadUrl: 'https://mail.google.com/mail/u/0/#all/t-1',
  ...over,
})
const meta = (over: Partial<FollowupResultMeta> = {}): FollowupResultMeta => ({
  id: 'fup_1', version: 2, kind: 'draft', status: 'draft_delivered', targetEmail: 'xiaolin@example.com', targetLabel: '小林',
  subject: '询价单', threadUrl: 'https://mail.google.com/mail/u/0/#all/t-1', dueAt: Date.UTC(2026, 11, 30, 7, 0), timezone: 'Asia/Shanghai',
  lastVerifiedAt: Date.UTC(2026, 11, 30, 7, 0), outcomeReason: null, detail: null,
  ...over,
})

describe('activity pane grouping (AC-02)', () => {
  it('puts waiting follow-ups in their own quiet group, never as running or as approvals', () => {
    const approval = baseTicket({ id: 'tkt_apv', stage: 'person/approve', followup: summary({ status: 'waiting' }) })
    const waitingLater = baseTicket({ id: 'tkt_later', followup: summary({ id: 'fup_2', dueAt: Date.UTC(2026, 11, 31, 7, 0) }) })
    const waitingSooner = baseTicket({ id: 'tkt_sooner', followup: summary({ id: 'fup_3', dueAt: Date.UTC(2026, 11, 29, 7, 0) }) })
    const anomaly = baseTicket({ id: 'tkt_anom', followup: summary({ id: 'fup_4', status: 'unverifiable', outcomeReason: 'network', canReschedule: true }) })
    const running = baseTicket({ id: 'tkt_run', stage: 'working' })
    const dormant = baseTicket({ id: 'tkt_done', followupTask: true })
    const ended = baseTicket({ id: 'tkt_ended', stage: 'ended', ended: { at: 10, by: 'worker', outcome: 'completed' }, followupTask: true })
    const groups = groupActivityTickets([ended, running, dormant, anomaly, waitingLater, waitingSooner, approval])
    expect(groups.waitingOwner.map(t => t.id)).toEqual(['tkt_apv'])
    expect(groups.waitingReply.map(t => t.id)).toEqual(['tkt_sooner', 'tkt_anom', 'tkt_later'])
    expect(groups.running.map(t => t.id)).toEqual(['tkt_run'])
    expect(groups.dormantFollowup.map(t => t.id)).toEqual(['tkt_done'])
    expect(groups.history.map(t => t.id)).toEqual(['tkt_ended'])
    // Waiting follow-ups never leak into the running group even without an approval.
    expect(groupActivityTickets([waitingSooner]).running).toEqual([])
  })

  it('classifies follow-up phases for activity status text', () => {
    expect(followupPhase(summary({ status: 'waiting' }))).toBe('waiting')
    expect(followupPhase(summary({ status: 'checking' }))).toBe('waiting')
    expect(followupPhase(summary({ status: 'draft_delivered' }))).toBe('delivered')
    expect(followupPhase(summary({ status: 'needs_decision' }))).toBe('attention')
    expect(followupPhase(summary({ status: 'unverifiable' }))).toBe('attention')
  })
})

describe('follow-up time helpers (AC-01)', () => {
  it('formats the actual local date/time in the agreement timezone', () => {
    const at = Date.UTC(2026, 11, 30, 7, 0)
    expect(formatFollowupTime(at, 'Asia/Shanghai')).toBe('2026-12-30 15:00')
    expect(formatFollowupTime(at, 'America/New_York')).toBe('2026-12-30 02:00')
    expect(formatFollowupTime(at, 'Not/AZone')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })

  it('round-trips a datetime-local value and refuses DST gaps/overlaps', () => {
    const at = Date.UTC(2026, 11, 30, 7, 0)
    const local = toFollowupInput(at, 'Asia/Shanghai')
    expect(local).toBe('2026-12-30T15:00')
    expect(resolveFollowupInput(local, 'Asia/Shanghai')).toEqual({ ok: true, at })
    // US spring-forward gap: 2026-03-08 02:30 does not exist in New York.
    expect(resolveFollowupInput('2026-03-08T02:30', 'America/New_York')).toEqual({ ok: false, reason: 'nonexistent' })
    // US fall-back overlap: 2026-11-01 01:30 happens twice in New York.
    expect(resolveFollowupInput('2026-11-01T01:30', 'America/New_York')).toEqual({ ok: false, reason: 'ambiguous' })
    expect(resolveFollowupInput('not-a-time', 'Asia/Shanghai')).toEqual({ ok: false, reason: 'invalid' })
    expect(resolveFollowupInput('2026-12-30T15:00', 'Not/AZone')).toEqual({ ok: false, reason: 'invalid' })
  })
})

describe('follow-up result card branches (AC-03/04/05)', () => {
  it('maps draft, draft_failed, expired, owner_resent, needs_decision and unverifiable', () => {
    expect(followupCardBranch(meta())).toBe('draft')
    expect(followupCardBranch(meta({ kind: 'draft_failed', status: 'draft_delivered', outcomeReason: 'draft_failed', draftFailed: true }))).toBe('draft_failed')
    expect(followupCardBranch(meta({ kind: 'draft_failed', draftFailed: undefined, outcomeReason: 'draft_failed' }))).toBe('draft_failed')
    expect(followupCardBranch(meta({ expired: true, status: 'replied_expired' }))).toBe('expired')
    expect(followupCardBranch(meta({ status: 'replied_expired' }))).toBe('expired')
    expect(followupCardBranch(meta({ kind: 'needs_decision', status: 'needs_decision', outcomeReason: 'owner_resent', resentAnchorMessageId: 'm2' }))).toBe('owner_resent')
    expect(followupCardBranch(meta({ kind: 'needs_decision', status: 'needs_decision', outcomeReason: 'auto_reply' }))).toBe('needs_decision')
    expect(followupCardBranch(meta({ kind: 'unverifiable', status: 'unverifiable', outcomeReason: 'network' }))).toBe('unverifiable')
    // Card convergence after owner actions / reschedule (M1).
    expect(followupCardBranch(meta({ status: 'handled', version: 3 }))).toBe('handled')
    expect(followupCardBranch(meta({ kind: 'needs_decision', status: 'cancelled', version: 3 }))).toBe('cancelled')
    expect(followupCardBranch(meta({ kind: 'needs_decision', status: 'waiting', dueAt: Date.UTC(2026, 11, 31, 1, 0) }))).toBe('waiting')
    expect(followupCardBranch(meta({ status: 'checking' }))).toBe('waiting')
    expect(followupCardBranch(meta({ status: 'handled', expired: true }))).toBe('handled')
  })
})

describe('AC-11a grouped questions and recommendation guard (web)', () => {
  it('groups ordinary questions while keeping handoffs and approvals separate and deferred items visible in state', () => {
    const q1 = baseTicket({ id: 'q1', stage: 'person/answer', attention: { question: '选格式？', options: ['A', 'B'], recommended: 'B', reason: 'B 更清晰', at: 1 } })
    const q2 = baseTicket({ id: 'q2', stage: 'person/answer', attention: { question: '选颜色？', options: ['红', '蓝'], at: 2 }, attentionDeferredAt: 99 })
    const handoff = baseTicket({ id: 'h1', stage: 'person/answer', attention: { question: '请登录', kind: 'handoff', at: 3 } })
    const approval = baseTicket({ id: 'a1', stage: 'person/approve', attention: { question: '确认？', options: ['好'], at: 4 }, approvals: [{ id: 'apv', command: 'git push', reason: '推送', risk: 'external', createdAt: 1 }] })
    const blocked = baseTicket({ id: 'b1', stage: 'person/blocked', attention: null })
    const failed = baseTicket({ id: 'f1', stage: 'person/failed', attention: null })
    const done = baseTicket({ id: 'd1', stage: 'ended', ended: { at: 5, by: 'worker', outcome: 'completed' } })
    const groups = groupOwnerAsks([q1, q2, handoff, approval, blocked, failed, done])
    expect(groups.priority.map(t => t.id)).toEqual(['h1', 'a1', 'b1', 'f1'])
    expect(groups.questions.map(t => t.id)).toEqual(['q1'])
    expect(groups.deferred.map(t => t.id)).toEqual(['q2'])
    // Deferring never cancels the ticket or drops its question/state.
    expect(q2.ended).toBeNull()
    expect(q2.attention?.question).toBe('选颜色？')
  })

  it('only surfaces a recommendation that matches a real option or surface control', () => {
    expect(validRecommendation({ question: 'q', options: ['A', 'B'], recommended: 'B', reason: '理由', at: 1 })).toEqual({ recommended: 'B', reason: '理由' })
    expect(validRecommendation({ question: 'q', options: ['A', 'B'], recommended: 'C', reason: '无效', at: 1 })).toBeUndefined()
    expect(validRecommendation({ question: 'q', kind: 'handoff', options: ['A'], recommended: 'A', at: 1 })).toBeUndefined()
    const surface = {
      version: '1.0' as const, surfaceId: 'srf_test', catalogId: 'c', root: 'root', interactive: true, dataModel: {},
      components: [
        { id: 'root', component: 'Card' as const, title: 't', children: ['c'] },
        { id: 'c', component: 'ChoiceGroup' as const, bind: '@x', options: [{ value: 'v1', label: 'V1' }, { value: 'v2', label: 'V2' }] },
      ],
    }
    expect(validRecommendation({ question: 'q', surface, recommended: 'v2', reason: '选 v2', at: 1 })).toEqual({ recommended: 'v2', reason: '选 v2' })
    expect(validRecommendation({ question: 'q', surface, recommended: 'v9', at: 1 })).toBeUndefined()
  })

  it('exposes vacation recommendation fields on the follow-up summary/meta shapes', () => {
    const s = summary({ status: 'needs_decision', outcomeReason: 'vacation', recommendedDueAt: 123, recommendedReason: '返岗次日再跟进' })
    expect(s.recommendedDueAt).toBe(123)
    expect(s.recommendedReason).toContain('返岗次日')
    const m = meta({ kind: 'needs_decision', status: 'needs_decision', outcomeReason: 'vacation', recommendedDueAt: 123, recommendedReason: '返岗次日再跟进' })
    expect(followupCardBranch(m)).toBe('needs_decision')
  })

  it('OBS-R1-1: canWriteTaskScopes gates defer actions to admin or tasks:write while excluding chat+tasks:read devices', () => {
    expect(canWriteTaskScopes([])).toBe(true)
    expect(canWriteTaskScopes(['admin'])).toBe(true)
    expect(canWriteTaskScopes(['chat', 'tasks:read', 'tasks:write'])).toBe(true)
    expect(canWriteTaskScopes(['tasks:write'])).toBe(true)
    expect(canWriteTaskScopes(['chat', 'tasks:read'])).toBe(false)
    expect(canWriteTaskScopes(['tasks:read'])).toBe(false)
    expect(canWriteTaskScopes(['chat'])).toBe(false)
    expect(canWriteTaskScopes(['approvals'])).toBe(false)
  })
})
