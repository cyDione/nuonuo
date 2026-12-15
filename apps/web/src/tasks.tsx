/**
 * The work behind the conversation, shown the way a person would describe it:
 * - in the chat, only what needs the owner (a yes/no, a question, taking over the browser, a problem) and a quiet "working on…" line;
 * - everything else — what was done, step by step — is one click away in the lazy-loaded TaskDrawer, never in the conversation.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, CircleDot, Clock, Globe, Hand, Loader2, MessageCircleQuestion, OctagonX, Repeat, RotateCcw, ShieldAlert } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { api, ApiError, type ApprovalItem, type Stage, type Ticket, type TicketDetail } from './api'
import { getConnection } from './connection'
import { SurfaceView } from './surface'
import { openTask } from './live'
import { Button, cx } from './ui'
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

const TONE: Record<Stage, string> = {
  'person/approve': 'text-warn', 'person/answer': 'text-warn', 'person/blocked': 'text-warn', 'person/failed': 'text-danger',
  queued: 'text-muted', working: 'text-accent', idle: 'text-muted', ended: 'text-faint',
}

export function StateIcon({ t, size = 14 }: { t: Ticket; size?: number }) {
  const cls = cx('shrink-0', TONE[t.stage])
  if (t.stage === 'working') return <Loader2 size={size} className={cx(cls, 'animate-spin')} />
  if (t.stage === 'person/approve') return <ShieldAlert size={size} className={cls} />
  if (t.stage === 'person/answer') return <MessageCircleQuestion size={size} className={cls} />
  if (t.stage === 'person/blocked') return <Hand size={size} className={cls} />
  if (t.stage === 'person/failed') return <AlertTriangle size={size} className={cls} />
  if (t.stage === 'queued') return <Clock size={size} className={cls} />
  if (t.stage === 'ended') return t.ended?.outcome === 'completed' ? <CheckCircle2 size={size} className="shrink-0 text-ok" /> : <OctagonX size={size} className={cls} />
  return <CircleDot size={size} className={cls} />
}

/**
 * One thing the owner is asked for, as part of the conversation: plain words first, technical detail folded away.
 * Answers to questions are typed in the composer like any message (they reach the right work automatically).
 */
export function NeedsYou({ t, hideSurface, onAnswer, onEdit, onLearned }: { t: Ticket; hideSurface?: boolean; onAnswer(text: string, ticketId: string): void; onEdit?(text: string): void; onLearned?(l: Learned): void }) {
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
      <button onClick={() => setDetail(v => !v)} className="mt-1.5 flex items-center gap-0.5 text-xs text-faint hover:text-muted">{detail ? <ChevronDown size={12} /> : <ChevronRight size={12} />}{tx('具体操作')}</button>
      {detail && <pre className="anim-fade mt-1 overflow-x-auto rounded-xl bg-sunken px-3 py-2 font-mono text-xs whitespace-pre-wrap">{a.command}</pre>}
      <div className="mt-3 flex flex-wrap gap-1.5">
        <Button size="sm" variant="primary" disabled={decide.isPending} onClick={() => decide.mutate({ id: a.id, approve: true })}>{tx('同意这一次')}</Button>
        {a.risk !== 'destructive' && <Button size="sm" disabled={decide.isPending} title={tx('这件事做完之前，同类操作不再问你')} onClick={() => decide.mutate({ id: a.id, approve: true, scope: 'task' })}>{tx('这件事里都同意')}</Button>}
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
    return hideSurface ? null : <SurfaceView surface={t.attention.surface} />
  }
  if (t.attention?.options?.length) return shell(<div className="flex flex-wrap items-center gap-1.5">
    <span className="mr-1 flex items-center gap-2 text-sm font-semibold"><Tile><MessageCircleQuestion size={15} /></Tile>{tx('选一个：')}</span>
    {t.attention.options.map(o => <Button key={o} size="sm" onClick={() => onAnswer(o, t.id)}>{o}</Button>)}
  </div>)
  if (t.stage === 'person/blocked' || t.stage === 'person/failed') return shell(<div className="flex flex-wrap items-center gap-1.5">
    <Tile>{t.stage === 'person/failed' ? <AlertTriangle size={15} /> : <Hand size={15} />}</Tile>
    <span className="mr-auto text-sm text-pretty text-muted">「{t.title}」{t.stage === 'person/failed' ? tx('出了问题') : tx('卡住了')}{tx('——可以直接回复我，或者：')}</span>
    <Button size="sm" onClick={() => retry.mutate()} disabled={retry.isPending}><RotateCcw size={13} />{tx('再试一次')}</Button>
    <Button size="sm" variant="ghost" onClick={() => stop.mutate()} disabled={stop.isPending}>{tx('算了')}</Button>
  </div>)
  return null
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
export function LearnedNote({ l, name, onUndone }: { l: Learned; name: string; onUndone(): void }) {
  const qc = useQueryClient()
  const [undone, setUndone] = useState(false)
  const undo = useMutation({ mutationFn: () => api.del(`/grants/${l.grantId}`), onSuccess: () => { setUndone(true); qc.invalidateQueries({ queryKey: ['grants'] }); setTimeout(onUndone, 1200) } })
  return <div className="max-w-[min(100%,520px)]">
    <div className="flex items-center gap-2 rounded-[14px] border border-line bg-card px-3.5 py-2.5 text-sm">
      <CheckCircle2 size={15} className="shrink-0 text-ok" />
      <span className="min-w-0 flex-1 truncate">{l.title}<span className="text-faint"> · {undone ? tx('下次还会先问你') : tx('以后这类直接做')}</span></span>
      {!undone && <button onClick={() => undo.mutate()} disabled={undo.isPending} className="shrink-0 text-xs text-muted hover:text-fg">{tx('撤销')}</button>}
    </div>
    {!undone && <div className="mt-1.5 px-1 text-xs text-faint">{tx('以后这类{0}直接做。想改的话点{1}的头像，在「权限」里。', name, name)}</div>}
  </div>
}

const Tile = ({ children }: { children: React.ReactNode }) => <span className="flex size-7 shrink-0 items-center justify-center rounded-[10px] bg-warn-soft text-warn">{children}</span>

/** Work going on for this conversation, as small chips above the composer; each opens what was done. */
export function WorkingLine({ tickets }: { tickets: Ticket[] }) {
  if (!tickets.length) return null
  return <div className="flex flex-wrap gap-2">
    {tickets.map(t => <button key={t.id} onClick={() => openTask(t.id)} className="press anim-rise group flex max-w-full min-w-0 items-center gap-2 rounded-full border border-line bg-card py-1.5 pr-2.5 pl-2.5 text-xs text-muted shadow-[var(--shadow-sheet)] hover:text-fg">
      {t.stage === 'queued' ? <Clock size={14} className="shrink-0 text-accent" /> : <Loader2 size={14} className="shrink-0 animate-spin text-accent" />}
      <span className="truncate font-medium">{t.title}</span>
      <span className="progress hidden h-1 w-10 shrink-0 sm:block" />
      <ChevronRight size={13} className="shrink-0 text-faint transition-transform duration-200 ease-out group-hover:translate-x-0.5" />
    </button>)}
  </div>
}

export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)
