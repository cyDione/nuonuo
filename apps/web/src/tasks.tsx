/**
 * The work behind the conversation, shown the way a person would describe it:
 * - in the chat, only what needs the owner (a yes/no, a question, taking over the browser, a problem) and a quiet "working on…" line;
 * - everything else — what was done, step by step — is one click away in the lazy-loaded TaskDrawer, never in the conversation.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Eye, EyeOff, Globe, Hand, KeyRound, MessageCircleQuestion, Repeat, RotateCcw, ShieldAlert } from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'
import {
  api,
  ApiError,
  credentialApprovalScopes,
  credentialRequestGrantOptions,
  credentialTargetHosts,
  hasAdminScope,
  isConflictError,
  isCredentialApprovalItem,
  isCredentialRequestPending,
  isCredentialRequestSubmittable,
  type ApprovalDetails,
  type ApprovalItem,
  type CredentialGrantScope,
  type CredentialRequestView,
  type CredentialTarget,
  type FollowupResultMeta,
  type Stage,
  type Ticket,
  type TicketDetail,
  type TicketFollowupSummary,
} from './api'
import { getConnection, useConnection } from './connection'
import { SurfaceView } from './surface'
import { Button } from './ui'
import { tx } from './i18n'

const LazyHandoffModal = lazy(() => import('./handoff').then(m => ({ default: m.HandoffModal })))

/** Reactive connection scopes in the browser; server-side rendering falls back to the current snapshot. */
function useDeviceScopes(): readonly string[] {
  if (typeof window === 'undefined') return getConnection().scopes
  return useConnection().scopes
}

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
        const credentialUse = Boolean(a.credentialUse || a.input?.credentialUse || a.input?.credentialWrite || a.input?.credentialException
          || a.input?.credentialId || a.input?.credential_id || a.tool === 'credential_fetch' || a.tool === 'browser_fill_credential')
        const credentialWrite = Boolean(a.credentialWrite || a.input?.credentialWrite)
        const credentialException = Boolean(a.credentialException || a.input?.credentialException)
        const adminOnly = Boolean(a.adminOnly || credentialUse || credentialWrite || credentialException)
        return {
          id: a.id,
          command: a.command ?? a.input?.command ?? a.action ?? a.tool,
          reason: a.reason,
          risk: a.risk,
          createdAt: a.createdAt,
          ...(card ? { card } : {}),
          ...(typeof standing === 'boolean' ? { standing } : {}),
          ...(credentialUse ? { credentialUse: true } : {}),
          ...(credentialWrite ? { credentialWrite: true } : {}),
          ...(credentialException ? { credentialException: true } : {}),
          ...(adminOnly ? { adminOnly: true } : {}),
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
  'person/approve': tx('待确认'), 'person/answer': tx('待回复'), 'person/blocked': tx('已阻塞'), 'person/failed': tx('执行失败'),
  queued: tx('排队中'), working: tx('进行中'), idle: tx('等待后续'), ended: tx('已结束'),
}
export const endedText = (t: Ticket) => (t.ended?.outcome === 'completed' ? tx('已完成') : t.ended?.outcome === 'dropped' ? tx('已取消') : tx('已停止'))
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
    if (t.approvals.length > 0 || pendingCredentialRequests(t).length > 0 || t.attention?.kind === 'handoff' || !t.attention) { priority.push(t); continue }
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
  return <div className="mt-2 rounded-xl bg-sunken px-3 py-2.5">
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

/** Pending credential input cards for a ticket, de-duplicated by `crq_*` and skipping ids already shown in the chat stream. */
export function pendingCredentialRequests(
  t: Pick<Ticket, 'credentialRequests'>,
  hiddenIds?: ReadonlySet<string>,
): CredentialRequestView[] {
  const out: CredentialRequestView[] = []
  const seen = new Set<string>()
  for (const r of t.credentialRequests ?? []) {
    if (!isCredentialRequestPending(r) || seen.has(r.id) || hiddenIds?.has(r.id)) continue
    seen.add(r.id)
    out.push(r)
  }
  return out
}

const credentialTargetKind = (t: CredentialTarget): string =>
  t.type === 'vault' ? tx('凭据库') : t.type === 'source' ? tx('来源') : t.type === 'plugin' ? tx('插件') : tx('MCP 工具')

const credentialTargetService = (t: CredentialTarget): string =>
  t.type === 'vault' ? t.service : t.type === 'source' ? t.sourceTitle : t.type === 'plugin' ? t.pluginName : t.serverName

const credentialTargetField = (t: CredentialTarget): string =>
  t.type === 'vault'
    ? (t.kind === 'login' ? tx('密码') : tx('API Key'))
    : t.type === 'source' || t.type === 'plugin'
      ? t.fieldLabel
      : `${t.slot === 'env' ? tx('环境变量') : tx('请求头')} ${t.key}`

const credentialTargetConnection = (t: CredentialTarget): string => {
  if (t.type === 'source') return tx('将保存到来源「{0}」的「{1}」。', t.sourceTitle, t.fieldLabel)
  if (t.type === 'plugin') return tx('将保存到插件「{0}」的「{1}」。', t.pluginName, t.fieldLabel)
  if (t.type === 'mcp') return tx('将保存到 MCP 服务「{0}」的{1} {2}。', t.serverName, t.slot === 'env' ? tx('环境变量') : tx('请求头'), t.key)
  return ''
}

const credentialStatusLabel = (status: string): string =>
  status === 'submitted' ? tx('已安全保存') : status === 'cancelled' ? tx('已取消') : status === 'expired' ? tx('已过期') : tx('待填写')

/**
 * A hard-coded secure credential input card, physically separate from `SurfaceView` and chat Markdown. It submits only
 * to `/v1/credential-requests/:id/{submit,cancel}`; the secret never enters a chat message or the model context.
 */
export function CredentialRequestCard({ request }: { request: CredentialRequestView }) {
  const qc = useQueryClient()
  const scopes = useDeviceScopes()
  const [resolved, setResolved] = useState<CredentialRequestView | null>(null)
  const [secret, setSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [account, setAccount] = useState(request.accountPreset ?? '')
  const [grant, setGrant] = useState<CredentialGrantScope>('once')
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const view = resolved ?? request

  useEffect(() => {
    setResolved(null)
    setSecret('')
    setShowSecret(false)
    setAccount(request.accountPreset ?? '')
    setGrant('once')
    setError(null)
    setConflict(false)
  }, [request.id])
  useEffect(() => {
    if (!isCredentialRequestPending(view)) {
      setSecret('')
      setAccount('')
      setShowSecret(false)
      setConflict(false)
    }
  }, [view.status])

  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: ['messages'] })
    void qc.invalidateQueries({ queryKey: ['tickets'] })
    void qc.invalidateQueries({ queryKey: ['approvals'] })
    void qc.invalidateQueries({ queryKey: ['credentials'] })
    void qc.invalidateQueries({ queryKey: ['grants'] })
  }
  const onError = (e: unknown) => {
    if (isConflictError(e)) {
      // Another device already submitted or the request expired: drop the typed secret and sync to the server state.
      setSecret('')
      setAccount('')
      setShowSecret(false)
      setError(null)
      setConflict(true)
      refreshAll()
      return
    }
    setError(e instanceof Error ? e.message : String(e))
  }
  const submit = useMutation({
    mutationFn: (body: { account?: string; secret: string; grant: CredentialGrantScope }) =>
      api.post<{ request: CredentialRequestView }>(`/credential-requests/${encodeURIComponent(request.id)}/submit`, body),
    onSuccess: r => {
      setResolved(r.request)
      setSecret('')
      setAccount('')
      setShowSecret(false)
      refreshAll()
    },
    onError,
  })
  const cancel = useMutation({
    mutationFn: () => api.post<{ request: CredentialRequestView }>(`/credential-requests/${encodeURIComponent(request.id)}/cancel`, {}),
    onSuccess: r => {
      setResolved(r.request)
      setSecret('')
      setAccount('')
      setShowSecret(false)
      refreshAll()
    },
    onError,
  })

  if (!isCredentialRequestPending(view)) {
    return <div className="max-w-xl rounded-[22px] bg-card px-5 py-4">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <Tile>{view.status === 'submitted' ? <CheckCircle2 size={15} /> : <KeyRound size={15} />}</Tile>
        <span className="min-w-0 flex-1 break-words">{view.title}</span>
        {view.status !== 'submitted' && <span className="shrink-0 text-xs font-medium text-muted">{credentialStatusLabel(view.status)}</span>}
      </div>
      <div className="mt-1.5 text-sm break-words text-muted">
        {view.status === 'submitted' ? tx('已安全保存') : view.reason}
      </div>
      {view.target.type === 'vault' && view.grantScope && <div className="mt-1 text-xs text-faint">
        {tx('授权范围：{0}', view.grantScope === 'always' ? tx('永久允许') : tx('仅本次'))}
      </div>}
    </div>
  }

  const target = view.target
  const hosts = credentialTargetHosts(target)
  const facts = <div className="mt-2 rounded-xl bg-sunken px-3 py-2.5">
    <dl className="grid grid-cols-[5.5em_1fr] gap-x-2 gap-y-1 text-[12.5px]">
      <dt className="text-faint">{tx('用途')}</dt><dd className="min-w-0 break-words font-medium text-fg">{view.reason}</dd>
      <dt className="text-faint">{tx('服务')}</dt><dd className="min-w-0 break-words font-medium text-fg">{credentialTargetService(target)}</dd>
      <dt className="text-faint">{tx('绑定域名')}</dt><dd className="min-w-0 break-words font-medium text-fg">{hosts.length ? hosts.join('、') : '—'}</dd>
      <dt className="text-faint">{tx('目标类型')}</dt><dd className="min-w-0 break-words font-medium text-fg">{credentialTargetKind(target)}</dd>
    </dl>
  </div>

  if (conflict) {
    return <div className="max-w-xl rounded-[22px] bg-card px-5 py-4">
      <div className="flex items-center gap-2 text-sm font-semibold"><Tile><KeyRound size={15} /></Tile><span className="min-w-0 flex-1 break-words">{view.title}</span></div>
      {facts}
      <div className="mt-3 rounded-xl bg-sunken px-3 py-2.5 text-xs text-muted">{tx('正在同步最新状态…')}</div>
    </div>
  }

  if (!isCredentialRequestSubmittable(view, scopes)) {
    return <div className="max-w-xl rounded-[22px] bg-card px-5 py-4">
      <div className="flex items-center gap-2 text-sm font-semibold"><Tile><KeyRound size={15} /></Tile><span className="min-w-0 flex-1 break-words">{view.title}</span></div>
      {facts}
      <div className="mt-3 rounded-xl bg-sunken px-3 py-2.5 text-xs text-muted">{tx('请在管理员设备填写此凭据')}</div>
    </div>
  }

  const grantOptions = credentialRequestGrantOptions(target)
  const submitNow = () => {
    if (!secret) { setError(tx('请填写密钥')); return }
    setError(null)
    submit.mutate({
      ...(target.type === 'vault' && account.trim() ? { account: account.trim() } : {}),
      secret,
      grant: target.type === 'vault' ? grant : 'once',
    })
  }

  return <div className="max-w-xl rounded-[22px] bg-card px-5 py-4">
    <div className="flex items-center gap-2 text-sm font-semibold">
      <Tile><KeyRound size={15} /></Tile>
      <span className="min-w-0 flex-1 break-words">{view.title}</span>
      <span className="shrink-0 text-xs font-medium text-muted">{credentialTargetKind(target)}</span>
    </div>
    {facts}
    {target.type !== 'vault' && <div className="mt-2 text-xs leading-5 text-muted">{credentialTargetConnection(target)}</div>}
    {target.type === 'vault' && <div className="mt-2">
      <label className="block text-xs text-muted">{target.kind === 'login' ? tx('账号') : tx('账号（可选）')}</label>
      <input value={account} onChange={e => setAccount(e.target.value)} autoComplete="off"
        placeholder={target.kind === 'login' ? 'name@example.com' : tx('可留空')} aria-label={target.kind === 'login' ? tx('账号') : tx('账号（可选）')}
        className="mt-1 h-9 w-full rounded-xl border border-line bg-panel px-3 text-sm outline-none focus:border-faint" />
    </div>}
    <div className="mt-2">
      <label className="block text-xs text-muted">{credentialTargetField(target)}</label>
      <div className="mt-1 flex items-center gap-1.5">
        <input type={showSecret ? 'text' : 'password'} autoComplete="off" spellCheck={false} value={secret}
          onChange={e => setSecret(e.target.value)} aria-label={credentialTargetField(target)} placeholder={credentialTargetField(target)}
          className="h-9 min-w-0 flex-1 rounded-xl border border-line bg-panel px-3 font-mono text-sm outline-none focus:border-faint" />
        <Button size="sm" variant="ghost" onClick={() => setShowSecret(v => !v)} aria-label={showSecret ? tx('隐藏') : tx('显示')}>
          {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}{showSecret ? tx('隐藏') : tx('显示')}
        </Button>
      </div>
    </div>
    {target.type === 'vault' && <div className="mt-3">
      <div className="text-xs text-muted">{tx('授权范围')}</div>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {grantOptions.map(opt => <Button key={opt} size="sm" variant={grant === opt ? 'primary' : undefined} aria-pressed={grant === opt}
          onClick={() => setGrant(opt)}>{opt === 'always' ? tx('永久允许') : tx('仅本次')}</Button>)}
      </div>
      <div className="mt-1.5 text-xs leading-5 text-faint">{tx('永久允许仅限绑定域名，外部写操作与付款仍需确认。')}</div>
    </div>}
    {error && <div className="mt-2 text-xs text-danger">{error}</div>}
    <div className="mt-3 flex flex-wrap items-center gap-1.5">
      <Button size="sm" variant="primary" disabled={submit.isPending} onClick={submitNow}>{tx('保存')}</Button>
      <Button size="sm" variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate()}>{tx('取消')}</Button>
    </div>
  </div>
}

/** Credential-use confirmation: 「仅本次」 / 「永久允许」 (hidden for external writes and spending) / 「取消」. */
function CredentialUseCard({ a, onLearned }: { a: Ticket['approvals'][number]; onLearned?: ((l: Learned) => void) | undefined }) {
  const qc = useQueryClient()
  const deviceScopes = useDeviceScopes()
  const isAdmin = hasAdminScope(deviceScopes)
  const adminBlocked = isCredentialApprovalItem(a) ? !isAdmin : Boolean(a.adminOnly) && !isAdmin
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scopes = credentialApprovalScopes(a)
  const canAlways = scopes.includes('always')
  const decide = useMutation({
    mutationFn: (v: { approve: boolean; scope?: 'once' | 'always' }) =>
      api.post<Decided>(`/approvals/${a.id}`, { approve: v.approve, ...(v.scope ? { scope: v.scope } : {}) }),
    onSuccess: (r, v) => {
      if (v.approve) setDone(true)
      if (v.approve && v.scope === 'always' && r.approval.grantId) onLearned?.({ id: a.id, grantId: r.approval.grantId, title: tx('使用已保存的凭据') })
      void qc.invalidateQueries({ queryKey: ['tickets'] })
      void qc.invalidateQueries({ queryKey: ['approvals'] })
      void qc.invalidateQueries({ queryKey: ['grants'] })
      if (v.scope === 'always') void qc.invalidateQueries({ queryKey: ['credentials'] })
    },
    onError: e => {
      if (isConflictError(e)) {
        void qc.invalidateQueries({ queryKey: ['tickets'] })
        void qc.invalidateQueries({ queryKey: ['approvals'] })
        void qc.invalidateQueries({ queryKey: ['grants'] })
        void qc.invalidateQueries({ queryKey: ['credentials'] })
      }
      setError(e instanceof Error ? e.message : String(e))
    },
  })
  return <div className="max-w-xl rounded-[22px] bg-card px-5 py-4">
    <div className="flex items-center gap-2 text-sm font-semibold"><Tile><KeyRound size={15} /></Tile>{tx('凭据使用确认')}</div>
    <div className="mt-2 text-sm text-pretty text-muted">{a.reason}</div>
    <ApprovalFacts details={a.details} />
    {!a.details && <pre className="mt-2 overflow-x-auto rounded-xl bg-sunken px-3 py-2 font-mono text-xs whitespace-pre-wrap">{a.command}</pre>}
    {error && <div className="mt-2 text-xs text-danger">{error}</div>}
    {adminBlocked
      ? <div className="mt-3 rounded-xl bg-sunken px-3 py-2.5 text-xs text-muted">{tx('请在管理员设备确认此凭据操作')}</div>
      : <div className="mt-3 flex flex-wrap gap-1.5">
        <Button size="sm" variant="primary" disabled={decide.isPending || done} onClick={() => decide.mutate({ approve: true, scope: 'once' })}>{done ? tx('已提交') : tx('仅本次')}</Button>
        {canAlways && !done && <Button size="sm" disabled={decide.isPending} title={tx('仅限绑定域名，外部写操作与付款仍需确认')} onClick={() => decide.mutate({ approve: true, scope: 'always' })}>{tx('永久允许')}</Button>}
        {!done && <Button size="sm" variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate({ approve: false })}>{tx('取消')}</Button>}
      </div>}
    {!adminBlocked && canAlways && !done && <div className="mt-1.5 text-xs leading-5 text-faint">{tx('永久允许仅限绑定域名读取或登录填表，外部写操作与付款仍需确认。')}</div>}
  </div>
}

/**
 * One thing the owner is asked for, as part of the conversation: plain words first, technical detail folded away.
 * Answers to questions are typed in the composer like any message (they reach the right work automatically).
 */
export function NeedsYou({ t, hideSurface, hideCredentialIds, onAnswer, onEdit, onLearned, onDefer }: { t: Ticket; hideSurface?: boolean; hideCredentialIds?: ReadonlySet<string>; onAnswer(text: string, ticketId: string): void; onEdit?(text: string): void; onLearned?(l: Learned): void; onDefer?: ((ticketId: string) => void) | undefined }) {
  const qc = useQueryClient()
  const deviceScopes = useDeviceScopes()
  const isAdmin = hasAdminScope(deviceScopes)
  const refresh = () => { qc.invalidateQueries({ queryKey: ['tickets'] }); qc.invalidateQueries({ queryKey: ['approvals'] }) }
  const decide = useMutation({ mutationFn: (v: { id: string; approve: boolean; note?: string; scope?: Scope }) => api.post<Decided>(`/approvals/${v.id}`, { approve: v.approve, ...(v.note ? { note: v.note } : {}), ...(v.scope ? { scope: v.scope } : {}) }),
    onSuccess: (r, v) => {
      if (v.scope === 'always' && r.approval.grantId) onLearned?.({ id: v.id, grantId: r.approval.grantId, title: t.approvals[0]?.reason ?? tx('已同意') })
      refresh(); qc.invalidateQueries({ queryKey: ['grants'] })
      if (v.scope === 'always') void qc.invalidateQueries({ queryKey: ['credentials'] })
    } })
  const retry = useMutation({ mutationFn: () => api.post(`/tickets/${t.id}/retry`), onSuccess: refresh })
  const stop = useMutation({ mutationFn: () => api.post(`/tickets/${t.id}/stop`), onSuccess: refresh })
  const [handoff, setHandoff] = useState<string | null>(null)
  const [detail, setDetail] = useState(false)

  const shell = (children: React.ReactNode) => <div className="max-w-xl rounded-[22px] bg-card px-5 py-4">{children}</div>
  const cards = pendingCredentialRequests(t, hideCredentialIds)
  const withCards = (node: React.ReactNode) => cards.length
    ? <div className="space-y-2">{cards.map(r => <CredentialRequestCard key={r.id} request={r} />)}{node}</div>
    : node

  const firstApproval = t.approvals[0]
  if (firstApproval && isCredentialApprovalItem(firstApproval)) {
    return withCards(<CredentialUseCard a={firstApproval} onLearned={onLearned} />)
  }
  if (firstApproval?.card) return withCards(renderApprovalCard(t, { onEdit, onLearned }))
  if (t.approvals.length) {
    const a = t.approvals[0]!
    if (a.adminOnly && !isAdmin) return withCards(shell(<>
      <div className="flex items-center gap-2 text-sm font-semibold"><Tile><ShieldAlert size={15} /></Tile>{tx('此操作需要确认')}</div>
      <div className="mt-2 text-sm text-pretty text-muted">{a.reason}</div>
      <ApprovalFacts details={a.details} />
      <div className="mt-3 rounded-xl bg-sunken px-3 py-2.5 text-xs text-muted">{tx('请在管理员设备确认此凭据操作')}</div>
    </>))
    return withCards(shell(<>
      <div className="flex items-center gap-2 text-sm font-semibold"><Tile><ShieldAlert size={15} /></Tile>{tx('此操作需要确认')}{a.risk === 'destructive' ? tx('（不可撤销）') : ''}</div>
      <div className="mt-2 text-sm text-pretty text-muted">{a.reason}</div>
      <ApprovalFacts details={a.details} />
      <button onClick={() => setDetail(v => !v)} className="mt-1.5 flex items-center gap-0.5 text-xs text-faint hover:text-muted">{detail ? <ChevronDown size={12} /> : <ChevronRight size={12} />}{tx('具体操作')}</button>
      {detail && <pre className="anim-fade mt-1 overflow-x-auto rounded-xl bg-sunken px-3 py-2 font-mono text-xs whitespace-pre-wrap">{a.command}</pre>}
      <div className="mt-3 flex flex-wrap gap-1.5">
        <Button size="sm" variant="primary" disabled={decide.isPending} onClick={() => decide.mutate({ id: a.id, approve: true })}>{tx('本次允许')}</Button>
        {a.standing && <Button size="sm" disabled={decide.isPending} title={tx('本任务完成前，同类操作无需再次确认')} onClick={() => decide.mutate({ id: a.id, approve: true, scope: 'task' })}>{tx('本任务内允许')}</Button>}
        {a.standing && <Button size="sm" disabled={decide.isPending} title={tx('同类操作将不再询问，可在「权限」中撤销')} onClick={() => decide.mutate({ id: a.id, approve: true, scope: 'always' })}>{tx('始终允许同类操作')}</Button>}
        <Button size="sm" disabled={decide.isPending} onClick={() => { const note = prompt(tx('不同意的原因（可留空）')) ?? undefined; decide.mutate({ id: a.id, approve: false, ...(note ? { note } : {}) }) }}>{tx('不同意')}</Button>
      </div>
      {t.approvals.length > 1 && <div className="mt-1.5 text-xs text-faint">{tx('还有')} {t.approvals.length - 1} {tx('项待确认')}</div>}
    </>))
  }
  if (t.attention?.kind === 'handoff') return withCards(shell(<>
    <div className="flex items-center gap-2 text-sm font-semibold"><Tile><Globe size={15} /></Tile>{tx('需要浏览器手动操作')}</div>
    <div className="mt-2 text-sm text-pretty text-muted">{t.attention.question}</div>
    <Button size="sm" variant="primary" className="mt-3" onClick={() => setHandoff(t.attention!.question)}>{tx('打开浏览器')}</Button>
    {handoff && <Suspense fallback={null}><LazyHandoffModal ticketId={t.id} reason={handoff} onClose={() => setHandoff(null)} /></Suspense>}
  </>))
  if (t.attention?.surface && t.attention.surface.status !== 'submitted') {
    return withCards(hideSurface ? null : <div className="space-y-1.5">
      <SurfaceView surface={t.attention.surface} />
      {onDefer && !t.attentionDeferredAt && <button type="button" onClick={() => onDefer(t.id)} className="text-xs text-faint hover:text-muted">{tx('稍后处理')}</button>}
    </div>)
  }
  if (t.attention?.options?.length) {
    const rec = validRecommendation(t.attention)
    return withCards(shell(<>
      <div className="flex items-start gap-2 text-sm font-semibold"><Tile><MessageCircleQuestion size={15} /></Tile><span className="min-w-0 flex-1 break-words">{t.attention.question}</span></div>
      {rec?.reason && <div className="mt-1.5 text-xs leading-5 text-muted">{tx('建议：{0}', rec.reason)}</div>}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {t.attention.options.map(o => <Button key={o} size="sm" variant={rec?.recommended === o ? 'primary' : undefined} onClick={() => onAnswer(o, t.id)}>{o}{rec?.recommended === o ? ` · ${tx('建议')}` : ''}</Button>)}
        {onDefer && !t.attentionDeferredAt && <Button size="sm" variant="ghost" onClick={() => onDefer(t.id)}>{tx('稍后处理')}</Button>}
      </div>
    </>))
  }
  if (t.stage === 'person/blocked' || t.stage === 'person/failed') return withCards(shell(<div className="flex flex-wrap items-center gap-1.5">
    <Tile>{t.stage === 'person/failed' ? <AlertTriangle size={15} /> : <Hand size={15} />}</Tile>
    <span className="mr-auto text-sm text-pretty text-muted">「{t.title}」{t.stage === 'person/failed' ? tx('执行失败') : tx('已阻塞')}{tx('。可直接回复，或选择：')}</span>
    <Button size="sm" onClick={() => retry.mutate()} disabled={retry.isPending}><RotateCcw size={13} />{tx('重试')}</Button>
    <Button size="sm" variant="ghost" onClick={() => stop.mutate()} disabled={stop.isPending}>{tx('停止')}</Button>
  </div>))
  return withCards(null)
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
  return <div className="max-w-xl rounded-[22px] bg-card px-5 py-4">
    <div className="flex items-center gap-2 text-sm font-semibold"><Tile><MessageCircleQuestion size={15} /></Tile>{tx('待回答')}（{tickets.length}）</div>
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
        return <div key={`${t.id}:${a.at}`} className="rounded-xl bg-sunken/50 px-3 py-2.5">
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
  const a = t.approvals[0]!
  if (isCredentialApprovalItem(a)) return <CredentialUseCard a={a} onLearned={onLearned} />
  return <PlainApprovalCardView t={t} onEdit={onEdit} onLearned={onLearned} />
}

function PlainApprovalCardView({ t, onEdit, onLearned }: { t: Ticket; onEdit?: ((text: string) => void) | undefined; onLearned?: ((l: Learned) => void) | undefined }) {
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
        if (v.scope === 'always') void qc.invalidateQueries({ queryKey: ['credentials'] })
      }, 750)
    },
  })
  const [detail, setDetail] = useState(false)
  return <div className="max-w-[min(100%,540px)] overflow-hidden rounded-[24px] bg-card">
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
      <div className="mt-4 flex items-center gap-2">
        <button onClick={() => decide.mutate({ approve: true })} disabled={decide.isPending || done}
          className="press flex h-9 items-center gap-1.5 rounded-full bg-accent px-5 text-[13px] font-semibold text-accent-fg shadow-xs hover:opacity-95 disabled:cursor-default">
          {done && <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden><path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" pathLength={1} className="check-draw" /></svg>}
          {done ? tx('已提交') : card.confirm}
        </button>
        {!done && <button onClick={() => decide.mutate({ approve: false })} disabled={decide.isPending} className="press h-9 rounded-full bg-sunken px-4 text-[13px] font-medium text-muted hover:text-fg">{tx('暂不')}</button>}
        {!done && onEdit && <button onClick={() => onEdit(tx('修改此步骤：'))} className="ml-auto text-xs text-muted hover:text-fg">{tx('修改')}</button>}
      </div>
      {!done && a.standing && <button onClick={() => decide.mutate({ approve: true, scope: 'always' })} disabled={decide.isPending}
        className="mt-2.5 flex items-center gap-1 text-xs text-muted hover:text-fg"><Repeat size={12} />{tx('{0}，以后始终允许同类操作', card.confirm)}</button>}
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
  const undo = useMutation({ mutationFn: () => api.del(`/grants/${l.grantId}`), onSuccess: () => { setUndone(true); qc.invalidateQueries({ queryKey: ['grants'] }); void qc.invalidateQueries({ queryKey: ['credentials'] }); setTimeout(onUndone, 1200) } })
  return <div className="max-w-[min(100%,520px)]">
    <div className="flex items-center gap-2 rounded-[14px] bg-sunken/60 px-3.5 py-2.5 text-sm">
      <CheckCircle2 size={15} className="shrink-0 text-ok" />
      <span className="min-w-0 flex-1 truncate">{l.title}<span className="text-faint"> · {undone ? tx('下次仍需确认') : tx('始终允许同类操作')}</span></span>
      {!undone && <button onClick={() => undo.mutate()} disabled={undo.isPending} className="shrink-0 text-xs text-muted hover:text-fg">{tx('撤销')}</button>}
    </div>
  </div>
}

const Tile = ({ children }: { children: React.ReactNode }) => <span className="flex size-7 shrink-0 items-center justify-center rounded-[10px] bg-warn-soft text-warn">{children}</span>
