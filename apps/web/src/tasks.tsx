/**
 * The work behind the conversation, shown the way a person would describe it:
 * - in the chat, only what needs the owner (a yes/no, a question, taking over the browser, a problem) and a quiet "working on…" line;
 * - everything else — what was done, step by step — is one click away in the lazy-loaded TaskDrawer, never in the conversation.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Globe, Hand, MessageCircleQuestion, Repeat, RotateCcw, ShieldAlert } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { api, ApiError, type ApprovalDetails, type ApprovalItem, type FollowupResultMeta, type Stage, type Ticket, type TicketDetail, type TicketFollowupSummary } from './api'
import { getConnection } from './connection'
import { SurfaceView } from './surface'
import { Button } from './ui'
import { tx } from './i18n'

const LazyHandoffModal = lazy(() => import('./handoff').then(m => ({ default: m.HandoffModal })))

/** Synthesizes lightweight `Ticket` views from `/v1/approvals` when a paired client lacks `tasks:read`. */
export function approvalsToTickets(approvals: readonly ApprovalItem[]): Ticket[] {
  const byTicket = new Map<string, ApprovalItem[]>()
  for (const a of approvals) {
    const tid = a.ticketId || a.taskId
    if (!tid) continue
    const list = byTicket.get(tid) ?? []
    list.push(a)
    byTicket.set(tid, list)
  }
  const out: Ticket[] = []
  for (const [ticketId, list] of byTicket) {
    const first = list[0]!
    const createdAt = Math.min(...list.map(a => a.createdAt))
    const updatedAt = Math.max(...list.map(a => a.createdAt))
    out.push({
      id: ticketId,
      kind: 'ticket',
      title: first.task || first.action || STATE_TEXT['person/approve'],
      name: first.task || ticketId,
      note: null,
      stage: 'person/approve',
      stageLabel: STATE_TEXT['person/approve'],
      conversationId: first.conversationId ?? null,
      source: 'approvals',
      directory: '',
      latestReport: null,
      attention: null,
      approvals: list.map(a => {
        const card = a.card ?? a.input?.card ?? null
        const standing = a.standing ?? a.input?.standing
        return {
          id: a.id,
          command: a.command ?? a.input?.command ?? a.action ?? a.tool,
          reason: a.reason,
          risk: a.risk,
          createdAt: a.createdAt,
          ...(card ? { card } : {}),
          ...(typeof standing === 'boolean' ? { standing } : {}),
          ...(a.status ? { status: a.status } : {}),
          ...(a.details ? { details: a.details } : {}),
        }
      }),
      ended: null,
      createdAt,
      updatedAt,
      proactive: false,
      why: null,
    })
  }
  return out
}

export async function fetchTicketsWithFallback(
  scopes: readonly string[] = getConnection().scopes,
  fetcher: { get: typeof api.get } = api,
): Promise<{ tickets: Ticket[] }> {
  const canReadTasks = scopes.length === 0 || scopes.includes('admin') || scopes.includes('tasks:read')
  const canReadApprovals = scopes.includes('admin') || scopes.includes('approvals')
  if (!canReadTasks) {
    if (!canReadApprovals) return { tickets: [] }
    const { approvals } = await fetcher.get<{ approvals: ApprovalItem[] }>('/approvals')
    return { tickets: approvalsToTickets(approvals ?? []) }
  }
  try {
    return await fetcher.get<{ tickets: Ticket[] }>('/tickets')
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      if (!canReadApprovals) return { tickets: [] }
      const { approvals } = await fetcher.get<{ approvals: ApprovalItem[] }>('/approvals')
      return { tickets: approvalsToTickets(approvals ?? []) }
    }
    throw error
  }
}

export const useTickets = (enabled = true) => useQuery({ queryKey: ['tickets'], queryFn: () => fetchTicketsWithFallback(), enabled })

/** What a stage means to the owner, in plain words. */
export const STATE_TEXT: Record<Stage, string> = {
  'person/approve': tx('等你点头'), 'person/answer': tx('等你回复'), 'person/blocked': tx('卡住了'), 'person/failed': tx('出了问题'),
  queued: tx('马上开始'), working: tx('正在做'), idle: tx('在等后续'), ended: tx('已结束'),
}
export const endedText = (t: Ticket) => (t.ended?.outcome === 'completed' ? tx('完成了') : t.ended?.outcome === 'dropped' ? tx('不需要做') : tx('停下了'))
export const needsOwner = (t: Ticket) => t.stage.startsWith('person/')
/** Whether the current device scopes allow task-mutation endpoints such as `/tickets/:id/answer` and `/tickets/:id/attention/defer`. */
export const canWriteTaskScopes = (scopes: readonly string[]) =>
  scopes.length === 0 || scopes.includes('admin') || scopes.includes('tasks:write')

export interface ActivityGroups {
  /** Real approvals, questions, blockers: waiting for the owner. */
  waitingOwner: Ticket[]
  /** Gmail follow-ups waiting on the other side (no spinner, not counted as approvals). */
  waitingReply: Ticket[]
  /** Tasks actually running or queued. */
  running: Ticket[]
  /** Follow-up tasks whose agreement already ended (replied/cancelled/handled): quiet, never spinning. */
  dormantFollowup: Ticket[]
  history: Ticket[]
}

/** Splits the task list for the activity pane so waiting on a reply is its own quiet group. */
export function groupActivityTickets(tickets: readonly Ticket[]): ActivityGroups {
  const waitingOwner: Ticket[] = []
  const waitingReply: Ticket[] = []
  const running: Ticket[] = []
  const dormantFollowup: Ticket[] = []
  const history: Ticket[] = []
  for (const t of tickets) {
    if (t.stage === 'ended') { history.push(t); continue }
    if (needsOwner(t)) { waitingOwner.push(t); continue }
    if (t.followup) { waitingReply.push(t); continue }
    if (t.followupTask) { dormantFollowup.push(t); continue }
    running.push(t)
  }
  waitingReply.sort((a, b) => (a.followup!.dueAt - b.followup!.dueAt))
  history.sort((a, b) => (b.ended?.at ?? b.updatedAt) - (a.ended?.at ?? a.updatedAt))
  return { waitingOwner, waitingReply, running, dormantFollowup, history }
}

export interface OwnerAskGroups {
  /** Handoffs and approvals are never grouped or swallowed; rendered individually. */
  priority: Ticket[]
  /** Ordinary questions from the same conversation/task, grouped but each keeping its own target, version and state. */
  questions: Ticket[]
  /** Questions the owner chose 稍后处理 (kept in the activity list, hidden from chat interruptions). */
  deferred: Ticket[]
}

/** AC-11a: groups ordinary questions without hiding handoffs or approvals. */
export function groupOwnerAsks(tickets: readonly Ticket[]): OwnerAskGroups {
  const priority: Ticket[] = []
  const questions: Ticket[] = []
  const deferred: Ticket[] = []
  for (const t of tickets) {
    if (!needsOwner(t)) continue
    if (t.approvals.length > 0 || t.attention?.kind === 'handoff' || !t.attention) { priority.push(t); continue }
    if (t.attentionDeferredAt) { deferred.push(t); continue }
    questions.push(t)
  }
  return { priority, questions, deferred }
}

/** The recommendation shown for one ticket's question, only when it matches a real option (defensive client check). */
export function validRecommendation(attention: Ticket['attention']): { recommended: string; reason?: string } | undefined {
  if (!attention || attention.kind === 'handoff') return undefined
  const recommended = attention.recommended
  if (!recommended) return undefined
  const valid = attention.options?.includes(recommended)
    || Boolean(attention.surface?.components.some(c => (c.component === 'ChoiceGroup' && c.options.some(o => o.value === recommended)) || (c.component === 'ActionBar' && c.actions.some(a => a.id === recommended))))
  if (!valid) return undefined
  return { recommended, ...(attention.reason ? { reason: attention.reason } : {}) }
}

/** Deterministic approval facts shown in the card (AC-11b): never the model's summary text. */
export function ApprovalFacts({ details }: { details: ApprovalDetails | null | undefined }) {
  if (!details) return null
  return <div className="mt-2 rounded-xl border border-line/80 bg-sunken/45 px-3 py-2">
    <div className="mb-1 text-[11px] font-semibold text-muted">{tx('真实参数')}</div>
    <dl className="grid grid-cols-[3.5em_1fr] gap-x-2 gap-y-1 text-[12.5px]">
      {details.rows.map(r => <div key={r.label} className="contents"><dt className="text-faint">{r.label}</dt><dd className="min-w-0 break-words font-medium text-fg">{r.value}</dd></div>)}
    </dl>
    {details.attachments.length > 0 && <ul className="mt-1.5 space-y-0.5 text-[11.5px] text-muted">
      {details.attachments.map(a => <li key={a.path} className="break-all">{tx('附件')}：{a.name}{a.exists ? `（${a.size ?? 0} B · ${a.sha256?.slice(0, 12) ?? ''}）` : tx('（不存在）')}</li>)}
    </ul>}
    {details.amount && <div className="mt-1 text-[12.5px] font-semibold text-accent">{tx('金额')}：{details.amount}</div>}
  </div>
}

/** The wall-clock time in an IANA timezone as `YYYY-MM-DD HH:mm`. */
export function formatFollowupTime(at: number, timezone: string): string {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    const parts: Record<string, string> = {}
    for (const p of fmt.formatToParts(new Date(at))) if (p.type !== 'literal') parts[p.type] = p.value
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
  } catch {
    const d = new Date(at), pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
}

/** `datetime-local` input value for an instant in the follow-up's own timezone. */
export function toFollowupInput(at: number, timezone: string): string {
  return formatFollowupTime(at, timezone).replace(' ', 'T')
}

export type FollowupInputResolution = { ok: true; at: number } | { ok: false; reason: 'invalid' | 'nonexistent' | 'ambiguous' }

/** Resolves a naive wall-clock input in the follow-up's timezone; refuses DST gaps/overlaps instead of guessing. */
export function resolveFollowupInput(local: string, timezone: string): FollowupInputResolution {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(local.trim())
  if (!m) return { ok: false, reason: 'invalid' }
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]), hour = Number(m[4]), minute = Number(m[5])
  let fmt: Intl.DateTimeFormat
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    fmt.format(new Date(0))
  } catch { return { ok: false, reason: 'invalid' } }
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0)
  const candidates: number[] = []
  for (let offsetMin = -14 * 60; offsetMin <= 14 * 60; offsetMin += 15) {
    const at = wall - offsetMin * 60_000
    const map: Record<string, string> = {}
    for (const p of fmt.formatToParts(new Date(at))) if (p.type !== 'literal') map[p.type] = p.value
    if (Number(map.year) === year && Number(map.month) === month && Number(map.day) === day && Number(map.hour) === hour && Number(map.minute) === minute && Number(map.second) === 0) {
      if (!candidates.includes(at)) candidates.push(at)
    }
  }
  candidates.sort((a, b) => a - b)
  if (!candidates.length) return { ok: false, reason: 'nonexistent' }
  if (candidates.length > 1) return { ok: false, reason: 'ambiguous' }
  return { ok: true, at: candidates[0]! }
}

export type FollowupCardBranch = 'draft' | 'draft_failed' | 'expired' | 'handled' | 'cancelled' | 'waiting' | 'owner_resent' | 'needs_decision' | 'unverifiable'

/** Which body/actions a follow-up result card shows (AC-03/04/05 + handled/cancelled/rescheduled states). */
export function followupCardBranch(meta: FollowupResultMeta): FollowupCardBranch {
  if (meta.status === 'handled') return 'handled'
  if (meta.status === 'cancelled') return 'cancelled'
  if (meta.expired || meta.status === 'replied_expired') return 'expired'
  if (meta.status === 'waiting' || meta.status === 'checking') return 'waiting'
  if (meta.status === 'needs_decision') return meta.outcomeReason === 'owner_resent' ? 'owner_resent' : 'needs_decision'
  if (meta.status === 'unverifiable') return 'unverifiable'
  if (meta.kind === 'draft') return 'draft'
  if (meta.kind === 'draft_failed' || meta.draftFailed) return 'draft_failed'
  if (meta.kind === 'needs_decision') return meta.outcomeReason === 'owner_resent' ? 'owner_resent' : 'needs_decision'
  return 'unverifiable'
}

export type FollowupPhase = 'waiting' | 'attention' | 'delivered'

export function followupPhase(f: TicketFollowupSummary): FollowupPhase {
  if (f.status === 'waiting' || f.status === 'checking') return 'waiting'
  if (f.status === 'draft_delivered') return 'delivered'
  return 'attention'
}

/** Server-confirmed `ended` state always takes precedence over stale client-side `liveRunning`. */
export function computeTicketRunning(
  d: Pick<TicketDetail, 'ticket' | 'running'> | undefined,
  liveRunning: boolean,
): boolean {
  const t = d?.ticket
  if (!t) return Boolean(liveRunning || d?.running)
  if (t.stage === 'ended' || Boolean(t.ended)) return false
  return Boolean(liveRunning || d?.running || t.stage === 'working' || t.stage === 'queued')
}

/**
 * One thing the owner is asked for, as part of the conversation: plain words first, technical detail folded away.
 * Answers to questions are typed in the composer like any message (they reach the right work automatically).
 */
export function NeedsYou({ t, hideSurface, onAnswer, onEdit, onLearned, onDefer }: { t: Ticket; hideSurface?: boolean; onAnswer(text: string, ticketId: string): void; onEdit?(text: string): void; onLearned?(l: Learned): void; onDefer?: ((ticketId: string) => void) | undefined }) {
  const qc = useQueryClient()
  const refresh = () => { qc.invalidateQueries({ queryKey: ['tickets'] }); qc.invalidateQueries({ queryKey: ['approvals'] }) }
  const decide = useMutation({ mutationFn: (v: { id: string; approve: boolean; note?: string; scope?: Scope }) => api.post<Decided>(`/approvals/${v.id}`, { approve: v.approve, ...(v.note ? { note: v.note } : {}), ...(v.scope ? { scope: v.scope } : {}) }),
    onSuccess: (r, v) => {
      if (v.scope === 'always' && r.approval.grantId) onLearned?.({ id: v.id, grantId: r.approval.grantId, title: t.approvals[0]?.reason ?? tx('已同意') })
      refresh(); qc.invalidateQueries({ queryKey: ['grants'] })
    } })
  const retry = useMutation({ mutationFn: () => api.post(`/tickets/${t.id}/retry`), onSuccess: refresh })
  const stop = useMutation({ mutationFn: () => api.post(`/tickets/${t.id}/stop`), onSuccess: refresh })
  const [handoff, setHandoff] = useState<string | null>(null)
  const [detail, setDetail] = useState(false)

  const shell = (children: React.ReactNode) => <div className="ceramic-card max-w-xl rounded-[22px] px-5 py-4">{children}</div>

  if (t.approvals[0]?.card) return renderApprovalCard(t, { onEdit, onLearned })
  if (t.approvals.length) {
    const a = t.approvals[0]!
    return shell(<>
      <div className="flex items-center gap-2 text-sm font-semibold"><Tile><ShieldAlert size={15} /></Tile>{tx('这一步要你同意')}{a.risk === 'destructive' ? tx('（不可撤销）') : ''}</div>
      <div className="mt-2 text-sm text-pretty text-muted">{a.reason}</div>
      <ApprovalFacts details={a.details} />
      <button onClick={() => setDetail(v => !v)} className="mt-1.5 flex items-center gap-0.5 text-xs text-faint hover:text-muted">{detail ? <ChevronDown size={12} /> : <ChevronRight size={12} />}{tx('具体操作')}</button>
      {detail && <pre className="anim-fade mt-1 overflow-x-auto rounded-xl bg-sunken px-3 py-2 font-mono text-xs whitespace-pre-wrap">{a.command}</pre>}
      <div className="mt-3 flex flex-wrap gap-1.5">
        <Button size="sm" variant="primary" disabled={decide.isPending} onClick={() => decide.mutate({ id: a.id, approve: true })}>{tx('同意这一次')}</Button>
        {a.standing && <Button size="sm" disabled={decide.isPending} title={tx('这件事做完之前，同类操作不再问你')} onClick={() => decide.mutate({ id: a.id, approve: true, scope: 'task' })}>{tx('这件事里都同意')}</Button>}
        {a.standing && <Button size="sm" disabled={decide.isPending} title={tx('以后同类操作不再问你，可以在「权限」里撤销')} onClick={() => decide.mutate({ id: a.id, approve: true, scope: 'always' })}>{tx('以后这类直接做')}</Button>}
        <Button size="sm" disabled={decide.isPending} onClick={() => { const note = prompt(tx('不同意的原因（可留空）')) ?? undefined; decide.mutate({ id: a.id, approve: false, ...(note ? { note } : {}) }) }}>{tx('不同意')}</Button>
      </div>
      {t.approvals.length > 1 && <div className="mt-1.5 text-xs text-faint">{tx('还有')} {t.approvals.length - 1} {tx('步也在等你')}</div>}
    </>)
  }
  if (t.attention?.kind === 'handoff') return shell(<>
    <div className="flex items-center gap-2 text-sm font-semibold"><Tile><Globe size={15} /></Tile>{tx('需要你在浏览器里操作一下')}</div>
    <div className="mt-2 text-sm text-pretty text-muted">{t.attention.question}</div>
    <Button size="sm" variant="primary" className="mt-3" onClick={() => setHandoff(t.attention!.question)}>{tx('打开浏览器')}</Button>
    {handoff && <Suspense fallback={null}><LazyHandoffModal ticketId={t.id} reason={handoff} onClose={() => setHandoff(null)} /></Suspense>}
  </>)
  if (t.attention?.surface && t.attention.surface.status !== 'submitted') {
    return hideSurface ? null : <div className="space-y-1.5">
      <SurfaceView surface={t.attention.surface} />
      {onDefer && !t.attentionDeferredAt && <button type="button" onClick={() => onDefer(t.id)} className="text-xs text-faint hover:text-muted">{tx('稍后处理')}</button>}
    </div>
  }
  if (t.attention?.options?.length) {
    const rec = validRecommendation(t.attention)
    return shell(<>
      <div className="flex items-start gap-2 text-sm font-semibold"><Tile><MessageCircleQuestion size={15} /></Tile><span className="min-w-0 flex-1 break-words">{t.attention.question}</span></div>
      {rec?.reason && <div className="mt-1.5 text-xs leading-5 text-muted">{tx('建议：{0}', rec.reason)}</div>}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {t.attention.options.map(o => <Button key={o} size="sm" variant={rec?.recommended === o ? 'primary' : undefined} onClick={() => onAnswer(o, t.id)}>{o}{rec?.recommended === o ? ` · ${tx('建议')}` : ''}</Button>)}
        {onDefer && !t.attentionDeferredAt && <Button size="sm" variant="ghost" onClick={() => onDefer(t.id)}>{tx('稍后处理')}</Button>}
      </div>
    </>)
  }
  if (t.stage === 'person/blocked' || t.stage === 'person/failed') return shell(<div className="flex flex-wrap items-center gap-1.5">
    <Tile>{t.stage === 'person/failed' ? <AlertTriangle size={15} /> : <Hand size={15} />}</Tile>
    <span className="mr-auto text-sm text-pretty text-muted">「{t.title}」{t.stage === 'person/failed' ? tx('出了问题') : tx('卡住了')}{tx('——可以直接回复我，或者：')}</span>
    <Button size="sm" onClick={() => retry.mutate()} disabled={retry.isPending}><RotateCcw size={13} />{tx('再试一次')}</Button>
    <Button size="sm" variant="ghost" onClick={() => stop.mutate()} disabled={stop.isPending}>{tx('算了')}</Button>
  </div>)
  return null
}

/** AC-11a: several ordinary questions in one conversation/task, shown together while each submits independently. */
export function GroupedQuestions({ tickets, renderedSurfaceIds, onAnswer, onDefer, onEdit }: {
  tickets: Ticket[]
  renderedSurfaceIds?: ReadonlySet<string>
  onAnswer(text: string, ticketId: string, asOption?: boolean): void
  onDefer?: ((ticketId: string) => void) | undefined
  onEdit?(text: string): void
}) {
  const [customFor, setCustomFor] = useState<Record<string, string>>({})
  const [openCustom, setOpenCustom] = useState<Record<string, boolean>>({})
  if (!tickets.length) return null
  void onEdit
  return <div className="ceramic-card max-w-xl rounded-[22px] px-5 py-4">
    <div className="flex items-center gap-2 text-sm font-semibold"><Tile><MessageCircleQuestion size={15} /></Tile>{tx('等你回答')}（{tickets.length}）</div>
    <div className="mt-1 text-[11.5px] text-faint">{tx('同一对话里的问题集中展示；提交其中一项不会影响其他问题、接管或审批。')}</div>
    <div className="mt-3 space-y-3">
      {tickets.map(t => {
        const a = t.attention!
        const rec = validRecommendation(a)
        const options = a.options ?? []
        const hasPendingSurface = Boolean(a.surface && a.surface.status !== 'submitted')
        const surfaceInStream = Boolean(hasPendingSurface && renderedSurfaceIds?.has(a.surface!.surfaceId))
        const showCustom = (!hasPendingSurface && options.length === 0) || Boolean(openCustom[t.id])
        const draft = customFor[t.id] ?? ''
        const submitCustom = () => {
          const val = draft.trim()
          if (!val) return
          setCustomFor(prev => ({ ...prev, [t.id]: '' }))
          setOpenCustom(prev => ({ ...prev, [t.id]: false }))
          onAnswer(val, t.id, false)
        }
        return <div key={`${t.id}:${a.at}`} className="rounded-xl border border-line/80 bg-sunken/30 px-3 py-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12px] font-medium text-muted">{t.title}</div>
              <div className="mt-0.5 text-[13.5px] font-semibold text-fg break-words">{a.question}</div>
            </div>
            {onDefer && !t.attentionDeferredAt && <button type="button" onClick={() => onDefer(t.id)} className="shrink-0 rounded-full border border-line px-2.5 py-1 text-[11.5px] text-muted hover:border-faint">{tx('稍后处理')}</button>}
          </div>
          {rec?.reason && <div className="mt-1 text-xs leading-5 text-muted">{tx('建议：{0}', rec.reason)}</div>}
          {hasPendingSurface
            ? (surfaceInStream
                ? <div className="mt-1.5 text-xs text-faint">{tx('请在上方交互卡片中选择并提交。')}</div>
                : <div className="mt-2"><SurfaceView surface={a.surface!} /></div>)
            : options.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">
              {options.map(o => <Button key={o} size="sm" variant={rec?.recommended === o ? 'primary' : undefined} onClick={() => onAnswer(o, t.id, true)}>{o}{rec?.recommended === o ? ` · ${tx('建议')}` : ''}</Button>)}
              <Button size="sm" variant="ghost" onClick={() => setOpenCustom(prev => ({ ...prev, [t.id]: !prev[t.id] }))}>{tx('自己写')}</Button>
            </div>}
          {showCustom && <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <input
              value={draft}
              onChange={e => setCustomFor(prev => ({ ...prev, [t.id]: e.target.value }))}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitCustom() } }}
              placeholder={tx('输入你的回答…')}
              aria-label={tx('输入你的回答…')}
              className="h-8 min-w-0 flex-1 rounded-full border border-line bg-panel px-3 text-xs outline-none focus:border-faint"
            />
            <Button size="sm" variant="primary" disabled={!draft.trim()} onClick={submitCustom}>{tx('发送回答')}</Button>
          </div>}
        </div>
      })}
    </div>
  </div>
}

export function renderApprovalCard(
  t: Ticket,
  opts: { onEdit?: ((text: string) => void) | undefined; onLearned?: ((l: Learned) => void) | undefined } = {},
) {
  return <ApprovalCardView key={t.approvals[0]?.id ?? t.id} t={t} onEdit={opts.onEdit} onLearned={opts.onLearned} />
}

/**
 * The structured confirmation (Figma v6, 18a): before spending, sending or changing something that cannot be taken back,
 * a card with exactly what will happen. Only its button confirms: 「好」 in the chat does not. The button draws a check
 * when pressed, then the card goes.
 */
function ApprovalCardView({ t, onEdit, onLearned }: { t: Ticket; onEdit?: ((text: string) => void) | undefined; onLearned?: ((l: Learned) => void) | undefined }) {
  const qc = useQueryClient()
  const a = t.approvals[0]!
  const card = a.card!
  const [done, setDone] = useState(false)
  const decide = useMutation({
    mutationFn: (v: { approve: boolean; scope?: Scope }) => api.post<Decided>(`/approvals/${a.id}`, { approve: v.approve, ...(v.scope ? { scope: v.scope } : {}) }),
    onSuccess: (r, v) => {
      if (!v.approve) { qc.invalidateQueries({ queryKey: ['tickets'] }); qc.invalidateQueries({ queryKey: ['approvals'] }); return }
      setDone(true)
      setTimeout(() => {
        if (v.scope === 'always' && r.approval.grantId) onLearned?.({ id: a.id, grantId: r.approval.grantId, title: card.title })
        qc.invalidateQueries({ queryKey: ['tickets'] }); qc.invalidateQueries({ queryKey: ['approvals'] }); qc.invalidateQueries({ queryKey: ['grants'] })
      }, 750)
    },
  })
  const [detail, setDetail] = useState(false)
  return <div className="ceramic-card max-w-[min(100%,540px)] overflow-hidden rounded-[24px]">
    <div className="flex items-center gap-2.5 px-5 pt-4 pb-3">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent"><ShieldAlert size={15} /></span>
      <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-fg">{card.title}</span>
      {card.note && <span className="shrink-0 text-xs font-medium text-accent">{card.note}</span>}
    </div>
    <div className="px-5 pt-1 pb-4">
      <dl className="grid grid-cols-[4.5em_1fr] gap-x-3 gap-y-2 text-sm">
        {card.rows.map(r => <div key={r.label} className="contents"><dt className="text-faint">{r.label}</dt><dd className="min-w-0 break-words font-medium text-fg">{r.value}</dd></div>)}
      </dl>
      <ApprovalFacts details={a.details} />
      <button onClick={() => setDetail(v => !v)} className="mt-2.5 flex items-center gap-0.5 text-xs text-faint hover:text-muted">{detail ? <ChevronDown size={12} /> : <ChevronRight size={12} />}{tx('具体操作')}</button>
      {detail && <pre className="anim-fade mt-1.5 overflow-x-auto rounded-xl bg-sunken px-3 py-2 font-mono text-xs whitespace-pre-wrap">{a.command}</pre>}
      <div className="mt-4 flex items-center gap-2 border-t border-dashed border-line pt-3.5">
        <button onClick={() => decide.mutate({ approve: true })} disabled={decide.isPending || done}
          className="press flex h-9 items-center gap-1.5 rounded-full bg-accent px-5 text-[13px] font-semibold text-accent-fg shadow-xs hover:opacity-95 disabled:cursor-default">
          {done && <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden><path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" pathLength={1} className="check-draw" /></svg>}
          {done ? tx('好了') : card.confirm}
        </button>
        {!done && <button onClick={() => decide.mutate({ approve: false })} disabled={decide.isPending} className="press h-9 rounded-full bg-sunken px-4 text-[13px] font-medium text-muted hover:text-fg">{tx('先不要')}</button>}
        {!done && onEdit && <button onClick={() => onEdit(tx('这一步改一下：'))} className="ml-auto text-xs text-muted hover:text-fg">{tx('改一下')}</button>}
      </div>
      {!done && a.standing && <button onClick={() => decide.mutate({ approve: true, scope: 'always' })} disabled={decide.isPending}
        className="mt-2.5 flex items-center gap-1 text-xs text-muted hover:text-fg"><Repeat size={12} />{tx('{0}，以后这类直接做', card.confirm)}</button>}
    </div>
  </div>
}

type Scope = 'task' | 'always'
interface Decided { approval: { grantId?: string } }

/** An approval answered with 「以后这类直接做」: what was learned, kept in the conversation with a way to take it back. */
export interface Learned { id: string; grantId: string; title: string }

/** Figma v7 B2: the answered card folds to one line, and says where to change it later (糯糯's 权限). */
export function LearnedNote({ l, onUndone }: { l: Learned; name?: string; onUndone(): void }) {
  const qc = useQueryClient()
  const [undone, setUndone] = useState(false)
  const undo = useMutation({ mutationFn: () => api.del(`/grants/${l.grantId}`), onSuccess: () => { setUndone(true); qc.invalidateQueries({ queryKey: ['grants'] }); setTimeout(onUndone, 1200) } })
  return <div className="max-w-[min(100%,520px)]">
    <div className="flex items-center gap-2 rounded-[14px] border border-line bg-card px-3.5 py-2.5 text-sm">
      <CheckCircle2 size={15} className="shrink-0 text-ok" />
      <span className="min-w-0 flex-1 truncate">{l.title}<span className="text-faint"> · {undone ? tx('下次还会先问你') : tx('以后这类直接做')}</span></span>
      {!undone && <button onClick={() => undo.mutate()} disabled={undo.isPending} className="shrink-0 text-xs text-muted hover:text-fg">{tx('撤销')}</button>}
    </div>
  </div>
}

const Tile = ({ children }: { children: React.ReactNode }) => <span className="flex size-7 shrink-0 items-center justify-center rounded-[10px] bg-warn-soft text-warn">{children}</span>
