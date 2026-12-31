/**
 * The right pane (Figma v6, 81:1128 / 92:1057 / section 20): opened from 糯糯 in the sidebar. Its face and status line on
 * top, then an icon-only switch (Figma v7, section 23): 活动 (what waits for you, what it is doing, what comes next, what
 * it has done — the full history opens in place), 它是谁 (身份 · 灵魂 · 记忆 · 个性与心境) and 权限 (what it may do
 * on its own, where, and the rules). These live only here, never in settings. 目标 lives only on its page (更多 → 目标).
 * On narrower windows the same pane opens as a drawer, and on phones as a sheet from the bottom.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Ban, Brain, CalendarDays, CheckCircle2, ChevronDown, ChevronRight, Clock, Cloud, CreditCard, ExternalLink, FileText, Folder, GitBranch, Globe, Image, KeyRound, ListChecks, Loader2, Lock, Mail, Pencil, Plus, ScrollText, Send, ShieldCheck, SquareTerminal, Trash2, Upload, Users, X, XCircle } from 'lucide-react'
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { api, ApiError, safeExternalUrl, type AccessSettings, type AppLevel, type AttentionOverview, type AuditEntry, type ExecutionSettings, type FollowupSettingsResponse, type InstructionsState, type Level, type LocalApp, type MemoriesResponse, type PauseImpact, type PauseKind, type PauseResumeResult, type Persona, type ReviewSettings, type Routine, type SourceInfo, type Ticket } from './api'
import { BrowserWatch } from './watch'
import { SkillsSection } from './skills'
import { MoodSection } from './mood'
import { openActivity, openTask, useActivityOpen, useLive } from './live'
import { Avatar, isImageAvatar, isMascot, Mascot, MASCOT, statusLine, usePersona } from './persona'
import { go } from './route'
import { LiquidButton, pickHues } from './soul-button'
import { endedText, followupPhase, formatFollowupTime, groupActivityTickets, pendingCredentialRequests, resolveFollowupInput, STATE_TEXT, toFollowupInput, useTickets } from './tasks'
import { cx, Seg } from './ui'
import { returnFocusIfInside, useCollapsibleGroup } from './group-collapse'
import { usePresence } from './shell'
import { locale, tx } from './i18n'
import { getConnection } from './connection'

const BrowserPaneTab = lazy(() => import('./browser').then(m => ({ default: m.BrowserPaneTab })))
const SoulSheet = lazy(() => import('./soul').then(m => ({ default: m.SoulSheet })))
const MemorySheet = lazy(() => import('./soul').then(m => ({ default: m.MemorySheet })))

export type PaneTab = 'activity' | 'browser' | 'who' | 'permissions'
let tab: PaneTab = 'activity'
const tabListeners = new Set<() => void>()
export function setPaneTab(next: PaneTab) { tab = next; for (const l of tabListeners) l() }
const usePaneTab = () => useSyncExternalStore(l => { tabListeners.add(l); return () => tabListeners.delete(l) }, () => tab)

const ACTIVITY_TAB = { id: 'activity' as PaneTab, label: tx('活动') }
const BROWSER_TAB = { id: 'browser' as PaneTab, label: tx('浏览器') }
const WHO_TAB = { id: 'who' as PaneTab, label: tx('资料') }
const PERMISSIONS_TAB = { id: 'permissions' as PaneTab, label: tx('权限') }
const BROWSER_TABS = [ACTIVITY_TAB, BROWSER_TAB, WHO_TAB, PERMISSIONS_TAB]

const hm = (at: number) => new Date(at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
const WEEK = [tx('周日'), tx('周一'), tx('周二'), tx('周三'), tx('周四'), tx('周五'), tx('周六')]
function when(at: number) {
  const d = new Date(at), now = new Date()
  const days = Math.round((new Date(d.toDateString()).getTime() - new Date(now.toDateString()).getTime()) / 86_400_000)
  return `${days === 0 ? tx('今天') : days === 1 ? tx('明天') : days < 7 ? WEEK[d.getDay()] : `${d.getMonth() + 1}/${d.getDate()}`} ${hm(at)}`
}

function ago(at: number) {
  const days = Math.round((new Date(new Date().toDateString()).getTime() - new Date(new Date(at).toDateString()).getTime()) / 86_400_000)
  return `${days === 0 ? tx('今天') : days === 1 ? tx('昨天') : `${new Date(at).getMonth() + 1}/${new Date(at).getDate()}`} ${hm(at)}`
}

function activityTime(at: number) {
  const d = new Date(at), now = new Date()
  const days = Math.round((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000)
  if (days === 0) return hm(at)
  if (days === 1) return `${tx('昨天')} ${hm(at)}`
  return `${d.getMonth() + 1}/${d.getDate()} ${hm(at)}`
}

export function fmtElapsed(startAt: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - startAt) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [enabled])
  return now
}

export function RightPane({ onClose }: { onClose(): void }) {
  const persona = usePersona()
  const connected = useLive(s => s.connected)
  const routerState = useLive(s => s.routerState)
  const allTickets = useTickets().data?.tickets ?? []
  const groups = useMemo(() => groupActivityTickets(allTickets), [allTickets])
  const live = [...groups.waitingOwner, ...groups.running]
  const waiting = groups.waitingOwner
  const going = groups.running
  const status = statusLine(live, routerState)
  const activeTab = usePaneTab()
  const mood = !connected ? 'sleepy' : status.tone
  const statusDotCls = !connected
    ? 'bg-faint'
    : waiting.length > 0
      ? 'bg-warn'
      : going.length > 0 || status.tone === 'thinking'
        ? 'bg-accent'
        : 'bg-ok'
  const statusText = !connected
    ? tx('重连中…')
    : waiting.length > 0
      ? tx('{0} 项待确认', waiting.length)
      : going.length > 0
        ? tx('正在执行 {0} 项任务', going.length)
        : status.tone === 'thinking'
          ? tx('思考中…')
          : tx('在线')

  return <div className="flex h-full flex-col">
    <div className="flex shrink-0 items-center gap-3 px-5 pt-4 pb-2.5">
      <div className="relative shrink-0">
        <div className={cx('flex size-[44px] items-center justify-center overflow-hidden rounded-full border border-line', isMascot(persona) ? 'bg-avatar-well' : 'bg-sunken')}>
          {isMascot(persona) ? <Mascot color={persona.color} size={28} mood={mood} />
            : isImageAvatar(persona.avatar) ? <img src={persona.avatar} alt={persona.name} className="size-full rounded-full object-cover" />
            : <Avatar persona={persona} size={44} mood={mood} className="rounded-full!" />}
        </div>
        <button
          type="button"
          aria-label={tx('编辑资料')}
          title={tx('编辑资料')}
          onClick={() => {
            setPaneTab('who')
            requestAnimationFrame(() => {
              const el = document.getElementById('nuonuo-persona-name-input') as HTMLInputElement | null
              el?.focus()
              el?.select()
            })
          }}
          className="press absolute -right-1 -bottom-1 flex size-[20px] items-center justify-center rounded-full border border-line bg-panel text-muted shadow-2xs ring-2 ring-panel hover:text-fg"
        >
          <Pencil size={10} />
        </button>
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[15px] leading-tight font-semibold tracking-tight text-fg">{persona.name}</div>
        <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-muted tabular-nums">
          <span className={cx('size-[7px] shrink-0 rounded-full', statusDotCls)} />
          <span className="truncate">{statusText}</span>
        </div>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label={tx('收起')}
        className="press flex h-7 shrink-0 items-center gap-0.5 rounded-full border border-line bg-sunken/80 pr-2 pl-2.5 text-[11.5px] font-medium text-muted transition-colors hover:border-faint hover:text-fg"
      >
        {tx('收起')}<ChevronRight size={13} />
      </button>
    </div>
    <div className="px-3 pt-1.5 pb-1"><Seg label={tx('右侧栏')} value={activeTab} options={BROWSER_TABS} onChange={setPaneTab} className="bg-sunken/80 [&_button]:h-8 [&_button]:px-0.5 [&_button]:text-[12.5px]" /></div>
    <div key={activeTab} className={cx('anim-fade min-h-0 flex-1 px-5 pt-3.5', activeTab === 'activity' ? 'flex flex-col overflow-hidden pb-3.5' : 'overflow-y-auto pb-5')}>
      {activeTab === 'activity' ? <ActivityTab />
        : activeTab === 'browser' ? <Suspense fallback={null}><BrowserPaneTab /></Suspense>
        : activeTab === 'who' ? <WhoTab />
        : <PermissionsTab />}
    </div>
  </div>
}

function Head({ title, count, action }: { title: string; count?: number | string | undefined; action?: React.ReactNode }) {
  return <div className="mb-2 flex flex-wrap items-baseline gap-x-1.5 gap-y-1 text-[13px]">
    <span className="font-medium text-muted">{title}</span>{count != null && <span className="text-faint tabular-nums">{count}</span>}
    <span className="flex-1" />{action}
  </div>
}
const LinkBtn = ({ onClick, children }: { onClick(): void; children: React.ReactNode }) =>
  <button type="button" onClick={onClick} className="inline-flex min-h-8 items-center rounded-lg px-1.5 text-xs text-muted hover:bg-sunken hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none">{children}</button>

// ── 活动 ────────────────────────────────────────────────────────────────────

function activitySummary(t: Ticket): string {
  const raw = t.latestReport?.summary
    ? t.latestReport.summary.replace(/[#*`>]/g, '').replace(/\s+/g, ' ').trim()
    : ''
  if (raw) return raw
  if (t.currentStep?.label) return t.currentStep.label
  if (t.ended?.reason) return t.ended.reason
  return endedText(t)
}

function ActivityRowIcon({ t, isFailed }: { t: Ticket; isFailed: boolean }) {
  if (isFailed) return <XCircle size={17} className="mt-0.5 shrink-0 text-danger" />
  if (t.iconKind === 'file') return <FileText size={17} className="mt-0.5 shrink-0 text-muted" />
  if (t.iconKind === 'terminal') return <SquareTerminal size={17} className="mt-0.5 shrink-0 text-muted" />
  return <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-ok" />
}

function ActivityGroup({ id, title, count, defaultOpen, hint, children }: { id: string; title: string; count?: number; defaultOpen: boolean; hint?: React.ReactNode; children: React.ReactNode }) {
  const group = useCollapsibleGroup(id, defaultOpen)
  const panel = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLButtonElement>(null)
  return <div>
    <button ref={head} {...group.headerProps} onClick={() => { if (group.open) returnFocusIfInside(panel.current, head.current); group.toggle() }}
      className="flex w-full items-center gap-1.5 px-0.5 py-1 text-left text-xs font-medium text-muted hover:text-fg">
      <ChevronRight size={13} className={cx('shrink-0 transition-transform duration-150', group.open && 'rotate-90')} />
      <span>{title}</span>
      {count != null && <span className="font-normal text-faint tabular-nums">{count}</span>}
      <span className="flex-1" />
      {hint}
    </button>
    <div ref={panel} id={group.panelId} hidden={!group.open} className="mt-1 space-y-1.5">{children}</div>
  </div>
}

function ActivityTab() {
  const ticketsData = useTickets().data?.tickets
  const routinesData = useQuery({ queryKey: ['routines'], queryFn: () => api.get<{ routines: Routine[] }>('/routines') }).data?.routines
  const [all, setAll] = useState(false)
  const { waitingOwner: waiting, waitingReply, running: going, dormantFollowup, history } = useMemo(
    () => groupActivityTickets(ticketsData ?? []),
    [ticketsData],
  )
  const attentionFollowups = useMemo(
    () => waitingReply.filter(t => t.followup && followupPhase(t.followup) === 'attention'),
    [waitingReply],
  )
  const quietWaiting = useMemo(
    () => waitingReply.filter(t => !t.followup || followupPhase(t.followup) !== 'attention'),
    [waitingReply],
  )
  const failedHistory = useMemo(
    () => history.filter(t => Boolean(t.ended?.outcome && t.ended.outcome !== 'completed') || t.iconKind === 'error').length,
    [history],
  )
  const hasLive = waiting.length + waitingReply.length + going.length + dormantFollowup.length > 0
  const shownHistory = useMemo(() => (all ? history : history.slice(0, 25)), [all, history])
  const next = useMemo(
    () => (routinesData ?? []).filter(r => r.enabled && r.next).sort((a, b) => a.next! - b.next!).slice(0, 4),
    [routinesData],
  )
  const openWaiting = (t: Ticket) => { if (t.conversationId) go(`/c/${t.conversationId}`); else openTask(t.id) }

  return <div className="flex h-full min-h-0 flex-col gap-3">
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-0.5">
      {!hasLive && !next.length && !history.length && <div className="flex flex-col items-center gap-2 py-14 text-sm text-faint"><ShieldCheck size={20} />{tx('暂无活动')}</div>}
      {waiting.length > 0 && <div className="space-y-2">
        {waiting.map(t => {
          const detailLine = t.approvals[0]?.command
            ? `${tx('申请执行')} ${t.approvals[0].command}`
            : (t.approvals[0]?.reason ?? pendingCredentialRequests(t)[0]?.title ?? t.attention?.question ?? STATE_TEXT[t.stage])
          return <button
            key={t.id}
            type="button"
            onClick={() => openWaiting(t)}
            className="press block w-full rounded-[14px] bg-card px-3 py-2.5 text-left ring-1 ring-warn/30 transition-colors hover:ring-warn/55"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold text-fg">
                <AlertTriangle size={14} className="shrink-0 text-warn" />
                <span className="truncate">{tx('待确认')} · {t.title}</span>
              </span>
              <span className="shrink-0 text-[11.5px] font-medium text-accent">{tx('去确认')} &gt;</span>
            </div>
            <div className="mt-1 truncate text-[11.5px] text-muted">
              {detailLine}{t.conversationId ? tx(' · 在聊天里') : ''}
            </div>
          </button>
        })}
      </div>}

      {attentionFollowups.length > 0 && <div className="space-y-2">
        {attentionFollowups.map(t => <FollowupActivityCard key={t.id} t={t} />)}
      </div>}

      {going.length > 0 && <ActivityGroup id="activity:going" title={tx('正在执行')} count={going.length} defaultOpen>
        {going.map(t => {
          const stepText = t.currentStep?.label || t.latestReport?.summary?.replace(/[#*`>]/g, '').trim() || tx('正在准备执行步骤…')
          return <div key={t.id} className="space-y-1.5">
            <button
              type="button"
              onClick={() => openTask(t.id)}
              className="press block w-full rounded-[14px] bg-card px-3.5 py-3 text-left ring-1 ring-[var(--ceramic-border)] transition-colors hover:ring-faint/40"
            >
              <div className="flex items-start gap-2.5">
                <Loader2 size={15} className="mt-0.5 shrink-0 animate-spin text-accent" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-semibold text-fg">{t.title}</div>
                  <div className="mt-1 line-clamp-2 break-all text-[12px] leading-[17px] text-muted">{stepText}</div>
                </div>
                <span className="shrink-0 text-[11px] text-faint">{tx('进行中')}</span>
              </div>
            </button>
            <BrowserWatch t={t} />
          </div>
        })}
      </ActivityGroup>}

      {quietWaiting.length > 0 && <ActivityGroup id="activity:waiting-reply" title={tx('等对方回复')} count={quietWaiting.length} defaultOpen>
        {quietWaiting.map(t => <FollowupActivityCard key={t.id} t={t} />)}
      </ActivityGroup>}

      {(dormantFollowup.length > 0 || history.length > 0) && <ActivityGroup
        id="activity:history"
        title={tx('历史记录')}
        count={dormantFollowup.length + history.length}
        defaultOpen={false}
        hint={failedHistory > 0 ? <span className="flex shrink-0 items-center gap-1 text-[11px] font-normal text-danger"><XCircle size={12} />{tx('{0} 项异常', failedHistory)}</span> : undefined}
      >
        {dormantFollowup.length > 0 && <div className="space-y-1">
          {dormantFollowup.map(t => <button
            key={t.id}
            type="button"
            onClick={() => { if (t.conversationId) go(`/c/${t.conversationId}`); else openTask(t.id) }}
            className="group flex w-full items-center gap-2.5 rounded-[12px] px-2.5 py-2 text-left text-muted transition-colors hover:bg-card/85"
          >
            <CheckCircle2 size={15} className="shrink-0 text-ok" />
            <span className="min-w-0 flex-1 truncate text-[13px]">{t.title}</span>
            <span className="shrink-0 text-[11px] text-faint">{tx('已结束')}</span>
          </button>)}
        </div>}

        {shownHistory.length > 0 && <div className="space-y-1">
          {shownHistory.map(t => {
            const isFailed = Boolean(t.ended?.outcome && t.ended.outcome !== 'completed') || t.iconKind === 'error'
            const steps = t.stepCount ?? 0
            const ts = activityTime(t.ended?.at ?? t.updatedAt)
            return <button
              key={t.id}
              type="button"
              onClick={() => openTask(t.id)}
              className="group flex w-full items-start gap-2.5 rounded-[12px] px-2.5 py-2 text-left transition-colors hover:bg-card/85"
            >
              <ActivityRowIcon t={t} isFailed={isFailed} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13.5px] font-medium text-fg">{t.title}</span>
                  {isFailed ? (
                    <span className="shrink-0 text-[11px] font-medium text-danger">{tx('已停下')} &gt;</span>
                  ) : steps >= 2 && t.kind !== 'action' ? (
                    <span className="shrink-0 text-[11px] text-faint tabular-nums">{tx('{0} 步', steps)} &gt;</span>
                  ) : null}
                </div>
                <div className="mt-0.5 line-clamp-2 text-[12px] leading-[17px] text-muted">{activitySummary(t)}</div>
                <div className="mt-1 text-[11px] text-faint tabular-nums">
                  {ts}
                </div>
              </div>
            </button>
          })}
          {history.length > 25 && (
            <div className="pt-1 text-center">
              <LinkBtn onClick={() => setAll(v => !v)}>{all ? tx('收起早期记录') : tx('展开全部 {0} 条记录', history.length)}</LinkBtn>
            </div>
          )}
        </div>}
      </ActivityGroup>}
    </div>

    <AttentionControls />

    <FollowupTrialControl />

    {next.length > 0 && <a
      href={next[0]!.conversationId ? `#/c/${next[0]!.conversationId}` : '#/settings/routines'}
      className="flex shrink-0 items-center justify-between gap-2 rounded-[14px] bg-card px-3.5 py-2.5 text-[11.5px] text-muted ring-1 ring-[var(--ceramic-border)] transition-colors hover:text-fg"
    >
      <span className="flex min-w-0 items-center gap-2 truncate">
        <CalendarDays size={13} className="shrink-0 text-muted" />
        <span className="truncate tabular-nums">{tx('下次运行')} · {when(next[0]!.next!)} {next[0]!.name}</span>
      </span>
      <ChevronRight size={13} className="shrink-0 text-faint" />
    </a>}
  </div>
}

function FollowupActivityCard({ t }: { t: Ticket }) {
  const qc = useQueryClient()
  const f = t.followup!
  const phase = followupPhase(f)
  const [editing, setEditing] = useState<'reschedule' | 'restart' | null>(null)
  const [when, setWhen] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['tickets'] })
    void qc.invalidateQueries({ queryKey: ['ticket', t.id] })
  }
  const act = useMutation({
    mutationFn: (v: { path: string; body: Record<string, unknown> }) =>
      api.post(`/tickets/${encodeURIComponent(t.id)}/followup/${v.path}`, v.body),
    onSuccess: () => { setEditing(null); setNotice(null); refresh() },
    onError: error => {
      if (error instanceof ApiError && error.status === 409) {
        setNotice(tx('跟进已被更新，已刷新，请重试。'))
        refresh()
      } else {
        setNotice(error instanceof Error ? error.message : tx('操作失败'))
      }
    },
  })
  const open = (kind: 'reschedule' | 'restart') => {
    setNotice(null)
    setWhen(kind === 'restart' ? toFollowupInput(Date.now() + 24 * 3_600_000, f.timezone) : toFollowupInput(f.dueAt, f.timezone))
    setEditing(kind)
  }
  const submit = (kind: 'reschedule' | 'restart') => {
    const resolved = resolveFollowupInput(when, f.timezone)
    if (!resolved.ok) {
      setNotice(resolved.reason === 'ambiguous' ? tx('当地时间因夏令时回拨有两个可能，请换一个时间')
        : resolved.reason === 'nonexistent' ? tx('当地时间因夏令时切换不存在，请换一个时间') : tx('时间格式不对'))
      return
    }
    act.mutate({ path: kind, body: { version: f.version, dueAt: resolved.at, timezone: f.timezone } })
  }
  const target = f.targetLabel || f.targetEmail
  const url = safeExternalUrl(f.threadUrl)
  const btn = 'press inline-flex h-7 items-center gap-1 rounded-full border border-line bg-panel px-2.5 text-[11.5px] hover:border-faint disabled:opacity-50'
  return <div className="rounded-[14px] bg-card/80 px-3 py-2.5 ring-1 ring-[var(--ceramic-border)]">
    <div className="flex items-center gap-1.5">
      <Clock size={13} className="shrink-0 text-muted" />
      <button type="button" onClick={() => { if (t.conversationId) go(`/c/${t.conversationId}`); else openTask(t.id) }}
        className="min-w-0 flex-1 truncate text-left text-[13px] font-semibold text-fg hover:underline">
        {tx('等 {0} 回复', target)}
      </button>
    </div>
    <div className="mt-0.5 text-[11px] text-faint tabular-nums">{tx('{0} 检查（{1}）', formatFollowupTime(f.dueAt, f.timezone), f.timezone)}</div>
    <div className="mt-1 text-[11.5px] leading-5 break-words text-muted">
      {phase === 'waiting' ? tx('等待对方回复，到期只读核对一次；未回时只在原对话给草稿。')
        : phase === 'delivered' ? tx('草稿已备好，未发送；可在原对话查看或标为已处理。')
        : f.outcomeReason === 'owner_resent' ? tx('用户已在原线程补发邮件，可按补发时间重新计时。')
        : f.status === 'unverifiable' ? tx('无法核实：{0}', f.detail ?? f.outcomeReason ?? '')
        : tx('待决定：{0}', f.detail ?? f.outcomeReason ?? '')}
    </div>
    {f.paused && <div className="mt-1 break-words text-[11.5px] text-warn">{tx('已暂停后台检查，到期不会自动核实。')}</div>}
    {f.recommendedDueAt && f.recommendedReason && <div className="mt-1.5 rounded-xl border border-accent/40 bg-accent-soft/35 px-2.5 py-2 text-[11.5px] leading-5 text-muted break-words">
      <div>{tx('建议：{0}', f.recommendedReason)}</div>
      <div className="mt-0.5 font-medium text-fg">{tx('推荐时间：{0}（{1}）', formatFollowupTime(f.recommendedDueAt, f.timezone), f.timezone)}</div>
    </div>}
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {url && <a href={url} target="_blank" rel="noopener noreferrer" className={btn}><ExternalLink size={12} />{tx('查看原邮件')}</a>}
      {f.recommendedDueAt && f.recommendedReason && <button type="button" onClick={() => act.mutate({ path: 'reschedule', body: { version: f.version, dueAt: f.recommendedDueAt, timezone: f.timezone } })} disabled={act.isPending} className="press inline-flex h-7 items-center rounded-full bg-ink px-2.5 text-[11.5px] font-medium text-ink-fg disabled:opacity-50">{tx('采纳建议：{0}', formatFollowupTime(f.recommendedDueAt, f.timezone))}</button>}
      {f.canReschedule && <button type="button" onClick={() => open('reschedule')} disabled={act.isPending} className={btn}>{tx('改期')}</button>}
      {f.canRestartFromFollowupSent && <button type="button" onClick={() => open('restart')} disabled={act.isPending} className={btn}>{tx('按补发重新计时')}</button>}
      {f.canCancel && <button type="button" onClick={() => act.mutate({ path: 'cancel', body: { version: f.version } })} disabled={act.isPending} className={btn}>{tx('取消')}</button>}
    </div>
    {editing && <div className="mt-2 flex flex-wrap items-center gap-1.5">
      <input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} aria-label={tx('新的检查时间')}
        className="h-7 min-w-0 rounded-full border border-line bg-panel px-2.5 text-[12px] outline-none focus:border-faint" />
      <span className="text-[11px] text-faint">{f.timezone}</span>
      <button type="button" onClick={() => submit(editing)} disabled={act.isPending}
        className="press inline-flex h-7 items-center rounded-full bg-ink px-3 text-[11.5px] font-medium text-ink-fg disabled:opacity-50">
        {editing === 'restart' ? tx('确认重新计时') : tx('保存改期')}
      </button>
      <button type="button" onClick={() => { setEditing(null); setNotice(null) }} className={btn}>{tx('收起')}</button>
    </div>}
    {notice && <div className="mt-1.5 text-[11px] text-muted">{notice}</div>}
  </div>
}

/** P2 AC-10: pause background checks by scope with impact preview and safe resume (kept next to the activity list). */
function AttentionControls() {
  const qc = useQueryClient()
  const scopes = getConnection().scopes
  const canRead = scopes.includes('admin') || scopes.includes('tasks:read')
  const canWrite = scopes.includes('admin') || scopes.includes('tasks:write')
  const query = useQuery({ queryKey: ['attention'], queryFn: () => api.get<AttentionOverview>('/attention'), enabled: canRead, retry: false })
  const [kind, setKind] = useState<PauseKind>('source')
  const [target, setTarget] = useState('')
  const [preview, setPreview] = useState<PauseImpact | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const overview = query.data
  const agreements = overview?.agreements
  const options = useMemo(() => {
    if (kind === 'source') return (agreements?.sources ?? []).map(src => ({ id: src.id, label: src.title }))
    if (kind === 'followup') return (agreements?.followups ?? []).map(f => ({ id: f.id, label: `${f.targetLabel || f.targetEmail}${f.paused ? ` · ${tx('已暂停')}` : ''}` }))
    if (kind === 'routine') return (agreements?.routines ?? []).map(r => ({ id: r.id, label: `${r.name} · ${r.schedule}` }))
    if (kind === 'proactive') return [{ id: '*', label: tx('全部来源的主动筛查') }]
    if (kind === 'task') return (agreements?.tasks ?? []).map(t => ({ id: t.id, label: t.title }))
    return []
  }, [kind, agreements])
  const selectedTarget = options.some(o => o.id === target) ? target : (options[0]?.id ?? '')
  useEffect(() => { setPreview(null) }, [kind, selectedTarget])
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['attention'] })
    void qc.invalidateQueries({ queryKey: ['tickets'] })
    void qc.invalidateQueries({ queryKey: ['ticket'] })
  }
  const previewMut = useMutation({
    mutationFn: () => api.post<{ pause: PauseImpact }>('/attention/preview', { scopes: [{ kind, targetId: selectedTarget }] }),
    onSuccess: data => { setPreview(data.pause); setNotice(null) },
    onError: error => setNotice(error instanceof Error ? error.message : tx('操作失败')),
  })
  const pauseMut = useMutation({
    mutationFn: () => api.post<{ overview: AttentionOverview }>('/pauses', { scopes: [{ kind, targetId: selectedTarget }] }),
    onSuccess: data => { qc.setQueryData(['attention'], data.overview); setPreview(null); setNotice(tx('已暂停所选范围的后台检查。')); refresh() },
    onError: error => { setNotice(error instanceof Error ? error.message : tx('操作失败')); refresh() },
  })
  const resumeMut = useMutation({
    mutationFn: (scope: { kind: PauseKind; targetId: string }) => api.post<{ results: PauseResumeResult[]; overview: AttentionOverview }>('/pauses/resume', { scopes: [scope] }),
    onSuccess: data => {
      qc.setQueryData(['attention'], data.overview)
      const bad = data.results.filter(r => r.status === 'unverifiable' || r.status === 'cancelled' || r.status === 'disabled' || r.status === 'still_paused')
      setNotice(bad.length ? (bad[0]!.detail ?? tx('已恢复，但部分项无法核实或仍在暂停')) : tx('已恢复：只核实现状一次，不批量补报。'))
      refresh()
    },
    onError: error => { setNotice(error instanceof Error ? error.message : tx('操作失败')); refresh() },
  })
  if (!canRead || !overview) return null
  const btn = 'press inline-flex h-7 items-center rounded-full border border-line bg-panel px-2.5 text-[11.5px] hover:border-faint disabled:opacity-50'
  const kindLabel: Record<PauseKind, string> = { source: tx('来源'), followup: tx('跟进'), routine: tx('定时任务'), proactive: tx('主动筛查'), task: tx('任务') }
  const scopeText = (p: { kind: PauseKind; targetId: string; impact?: PauseImpact }) => {
    const title = p.kind === 'source' ? (p.impact?.sources[0]?.title ?? p.targetId)
      : p.kind === 'followup' ? (p.impact?.followups[0]?.targetLabel || p.impact?.followups[0]?.targetEmail || p.targetId)
      : p.kind === 'routine' ? (p.impact?.routines[0]?.name ?? p.targetId)
      : p.kind === 'task' ? (p.impact?.tasks[0]?.title ?? p.targetId)
      : p.kind === 'proactive' ? (p.targetId === '*' ? tx('全部来源的主动筛查') : tx('来源「{0}」的主动筛查', p.targetId))
      : p.targetId
    return `${kindLabel[p.kind]} · ${title}`
  }
  return <div className="shrink-0 rounded-[14px] bg-card/70 px-3 py-2.5 text-[11.5px] text-muted ring-1 ring-[var(--ceramic-border)]">
    <div className="flex flex-wrap items-center gap-1.5">
      <Clock size={13} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium text-fg">{overview.muted ? tx('普通提醒已静音（后台检查照常）') : tx('提醒与后台检查')}</span>
    </div>
    {overview.pauses.length > 0 && <div className="mt-1.5 space-y-1">
      {overview.pauses.map(p => <div key={p.id} className="flex flex-wrap items-center gap-1.5 rounded-lg bg-sunken px-2 py-1.5">
        <span className="min-w-0 flex-1 break-all text-fg">{tx('已暂停')} · {scopeText(p)}</span>
        {canWrite && <button type="button" onClick={() => resumeMut.mutate({ kind: p.kind, targetId: p.targetId })} disabled={resumeMut.isPending} className={btn}>{tx('恢复')}</button>}
      </div>)}
      <div className="text-[11px] text-faint">{tx('恢复后只按当前时间核实现状一次，不批量补报暂停期间的变化。')}</div>
    </div>}
    {canWrite && <div className="mt-2 space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <select aria-label={tx('暂停范围')} value={kind} onChange={e => { setKind(e.target.value as PauseKind); setTarget('') }} className="h-7 max-w-full min-w-0 rounded-full border border-line bg-panel px-2 text-[11.5px] outline-none">
          {(['source', 'followup', 'routine', 'task', 'proactive'] as PauseKind[]).map(k => <option key={k} value={k}>{kindLabel[k]}</option>)}
        </select>
        <select aria-label={tx('暂停对象')} value={selectedTarget} onChange={e => setTarget(e.target.value)} disabled={!options.length} className="h-7 max-w-full min-w-0 flex-1 rounded-full border border-line bg-panel px-2 text-[11.5px] outline-none disabled:opacity-50">
          {options.length ? options.map(o => <option key={o.id} value={o.id}>{o.label}</option>) : <option value="">{tx('没有可暂停的对象')}</option>}
        </select>
        <button type="button" onClick={() => previewMut.mutate()} disabled={!selectedTarget || previewMut.isPending} className={btn}>{tx('查看影响')}</button>
      </div>
      {preview && <div className="rounded-lg bg-sunken px-2 py-2 text-[11.5px] leading-5">
        <div className="break-words">{tx('将停止：选中范围的定时读取、事件复核、重试与模型调用，迟到结果不推送。')}</div>
        <div className="break-words">{tx('不受影响：其他来源、手动工作与审批。')}</div>
        {preview.followups.map(f => <div key={f.id} className="break-all">{tx('跟进：{0}', f.targetLabel || f.targetEmail)}</div>)}
        {preview.routines.map(r => <div key={r.id} className="break-all">{tx('定时任务：{0}（{1}）', r.name, r.schedule)}</div>)}
        {preview.sources.map(src => <div key={src.id} className="break-all">{tx('来源：{0}', src.title)}</div>)}
        {preview.tasks.map(t => <div key={t.id} className="break-all">{tx('任务：{0}', t.title)}</div>)}
        {preview.proactive && <div>{tx('主动筛查：暂停')}</div>}
        {!preview.followups.length && !preview.routines.length && !preview.sources.length && !preview.tasks.length && !preview.proactive && <div className="text-faint">{tx('没有受影响的约定')}</div>}
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <button type="button" onClick={() => pauseMut.mutate()} disabled={pauseMut.isPending} className="press inline-flex h-7 items-center rounded-full bg-ink px-3 text-[11.5px] font-medium text-ink-fg disabled:opacity-50">{tx('暂停后台检查')}</button>
          <button type="button" onClick={() => setPreview(null)} className={btn}>{tx('取消')}</button>
        </div>
      </div>}
    </div>}
    {notice && <div className="mt-1.5 break-words text-[11px] text-muted">{notice}</div>}
  </div>
}

/** Owner-only trial switch / kill switch for Gmail follow-ups (default off), placed in the activity pane. */
function FollowupTrialControl() {
  const qc = useQueryClient()
  const isAdmin = getConnection().scopes.includes('admin')
  const query = useQuery({
    queryKey: ['followups'],
    queryFn: () => api.get<FollowupSettingsResponse>('/followups/settings'),
    enabled: isAdmin,
    retry: false,
  })
  const save = useMutation({
    mutationFn: (patch: { enabled?: boolean; halted?: boolean }) => api.put<FollowupSettingsResponse>('/followups/settings', patch),
    onSuccess: data => { qc.setQueryData(['followups'], data); void qc.invalidateQueries({ queryKey: ['tickets'] }) },
    onError: () => { void qc.invalidateQueries({ queryKey: ['followups'] }) },
  })
  if (!isAdmin || !query.data) return null
  const { settings, stats } = query.data
  const registered = stats?.events.registered ?? 0
  const delivered = stats?.events.delivered ?? 0
  const btn = 'press inline-flex h-7 items-center rounded-full border border-line bg-panel px-2.5 text-[11.5px] hover:border-faint disabled:opacity-50'
  return <div className="shrink-0 rounded-[14px] bg-card/70 px-3 py-2.5 text-[11.5px] text-muted ring-1 ring-[var(--ceramic-border)]">
    <div className="flex flex-wrap items-center gap-1.5">
      <Mail size={13} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium text-fg">
        {settings.halted ? tx('Gmail 跟进试用已紧急停用') : settings.enabled ? tx('Gmail 跟进试用已开启') : tx('Gmail 跟进试用已关闭（默认关闭）')}
      </span>
      {settings.halted ? <button type="button" onClick={() => save.mutate({ halted: false })} disabled={save.isPending} className={btn}>{tx('恢复试用')}</button>
        : settings.enabled ? <>
            <button type="button" onClick={() => save.mutate({ enabled: false })} disabled={save.isPending} className={btn}>{tx('停用')}</button>
            <button type="button" onClick={() => save.mutate({ halted: true })} disabled={save.isPending} className={btn}>{tx('紧急停用')}</button>
          </>
        : <button type="button" onClick={() => save.mutate({ enabled: true })} disabled={save.isPending} className={btn}>{tx('开启试用')}</button>}
    </div>
    <div className="mt-1 leading-5 text-faint">{tx('已登记 {0} · 已交付 {1}。沿用已有模型配置；草稿只在原对话展示，不会自动发送或写入 Gmail 草稿箱。', registered, delivered)}</div>
  </div>
}

// ── 资料 ────────────────────────────────────────────────────────────────────

/** How many parts the 灵魂 document has: its ## sections, or 1 for a document without headings. */
const soulParts = (body: string) => body.trim() ? Math.max(1, (body.match(/^#{1,3}\s/gm) ?? []).length) : 0

function WhoTab() {
  const raw = useQuery({ queryKey: ['persona'], queryFn: () => api.get<{ persona: Persona }>('/persona') }).data?.persona
  const instructions = useQuery({ queryKey: ['instructions'], queryFn: () => api.get<InstructionsState>('/instructions') }).data
  const memories = useQuery({ queryKey: ['memories'], queryFn: () => api.get<MemoriesResponse>('/memories') }).data
  const [modal, setModal] = useState<'soul' | 'memory' | null>(null)
  // A new pair of colours each time 资料 opens (Figma section 24).
  const [hues] = useState(() => pickHues())
  const active = memories?.memories.filter(m => m.status === 'active') ?? []
  const soul = instructions?.current
  const parts = soulParts(soul?.body ?? '')
  return <div className="space-y-6">
    {raw && <Identity persona={raw} />}
    <section className="pt-1">
      <div className="flex gap-3">
        <LiquidButton hues={hues.soul} icon={<ScrollText size={18} />} title={tx('灵魂')} sub={soul?.version ? tx('第 {0} 版 · {1} 段', soul.version, parts) : tx('未填写')} onClick={() => setModal('soul')} />
        <LiquidButton hues={hues.memory} icon={<Brain size={18} />} title={tx('记忆')} sub={tx('{0} 件', active.length)} onClick={() => setModal('memory')} />
      </div>
    </section>
    <MoodSection Head={Head} />
    <SkillsSection Head={Head} LinkBtn={LinkBtn} />
    {modal === 'soul' && <Suspense fallback={null}><SoulSheet hues={hues.soul} onClose={() => setModal(null)} /></Suspense>}
    {modal === 'memory' && <Suspense fallback={null}><MemorySheet hues={hues.memory} count={active.length} onClose={() => setModal(null)} /></Suspense>}
  </div>
}

const ROLES: { id: Persona['role']; label: string }[] = [{ id: 'all', label: tx('通用助手') }, { id: 'life', label: tx('生活助理') }, { id: 'work', label: tx('工作助理') }, { id: 'study', label: tx('学习伙伴') }]
const AVATARS = ['🦊', '🐱', '🐼', '🦉', '🐙', '🌱']

function compressAvatarImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error)
    reader.onload = () => {
      const img = new window.Image()
      img.onerror = () => reject(new Error('Image load failed'))
      img.onload = () => {
        const size = 160
        const canvas = document.createElement('canvas')
        canvas.width = size
        canvas.height = size
        const ctx = canvas.getContext('2d')
        if (!ctx) { resolve(String(reader.result)); return }
        const minSide = Math.min(img.width, img.height) || 1
        const sx = (img.width - minSide) / 2
        const sy = (img.height - minSide) / 2
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size)
        const webp = canvas.toDataURL('image/webp', 0.86)
        resolve(webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.86))
      }
      img.src = String(reader.result)
    }
    reader.readAsDataURL(file)
  })
}

/** 资料 (Figma v7 D): identity details, edited where they are shown. Settings no longer has a copy. */
function Identity({ persona }: { persona: Persona }) {
  const qc = useQueryClient()
  const fileRef = useRef<HTMLInputElement>(null)
  const save = useMutation({
    mutationFn: (p: Partial<Persona>) => api.put('/persona', p),
    onMutate: p => qc.setQueryData<{ persona: Persona }>(['persona'], old => old && { persona: { ...old.persona, ...p } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['persona'] }),
  })
  const [name, setName] = useState(persona.name)
  useEffect(() => setName(persona.name), [persona.name])
  const field = 'h-8 w-[150px] max-w-full rounded-[10px] border border-line bg-card px-3 text-[13px] outline-none focus:border-faint focus-visible:ring-2 focus-visible:ring-accent'
  const row = 'flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1.5 py-1.5 text-sm'
  const label = 'w-16 shrink-0 text-muted'
  const value = 'flex min-w-0 flex-1 flex-wrap items-center justify-end gap-0.5'
  const customImg = isImageAvatar(persona.avatar)
  return <section>
    <Head title={tx('基本信息')} />
    <div className="rounded-2xl bg-sunken px-3.5 py-1.5">
      <label className={row}><span className={label}>{tx('名称')}</span>
        <span className="flex min-w-0 flex-1 justify-end">
          <input id="nuonuo-persona-name-input" value={name} maxLength={24} aria-label={tx('名称')} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
            onBlur={() => { if (name.trim() && name.trim() !== persona.name) save.mutate({ name: name.trim() }); else setName(persona.name) }} className={field} />
        </span>
      </label>
      <label className={row}><span className={label}>{tx('角色')}</span>
        <span className="relative flex min-w-0 flex-1 justify-end">
          <select value={persona.role} aria-label={tx('角色')} onChange={e => save.mutate({ role: e.target.value as Persona['role'] })} className={cx(field, 'cursor-pointer appearance-none pr-8')}>
            {ROLES.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
          <ChevronDown size={13} className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted" />
        </span>
      </label>
      <div className={row}><span className={label}>{tx('头像')}</span>
        <span className={value}>
          <button type="button" aria-label={tx('默认头像')} aria-pressed={isMascot(persona)} onClick={() => save.mutate({ avatar: MASCOT })}
            className={cx('flex size-7 items-center justify-center rounded-lg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none', isMascot(persona) ? 'bg-card ring-1 ring-line' : 'hover:bg-card')}><Mascot color={persona.color} size={20} /></button>
          {AVATARS.map(a => <button key={a} type="button" aria-pressed={persona.avatar === a} onClick={() => save.mutate({ avatar: a })}
            className={cx('size-7 rounded-lg text-sm focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none', persona.avatar === a ? 'bg-card ring-1 ring-line' : 'hover:bg-card')}>{a}</button>)}
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={async e => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (!f) return
              try {
                const dataUrl = await compressAvatarImage(f)
                save.mutate({ avatar: dataUrl })
              } catch { /* ignore invalid image */ }
            }}
          />
          <button
            type="button"
            aria-label={tx('上传自定义头像')}
            title={tx('上传自定义头像')}
            aria-pressed={customImg}
            onClick={() => fileRef.current?.click()}
            className={cx('flex size-7 items-center justify-center overflow-hidden rounded-lg text-muted hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none', customImg ? 'bg-card ring-1 ring-line' : 'hover:bg-card')}
          >
            {customImg ? <img src={persona.avatar} alt={persona.name} className="size-5 rounded-full object-cover" /> : <Upload size={13} />}
          </button>
        </span>
      </div>
    </div>
  </section>
}

// ── 权限 ────────────────────────────────────────────────────────────────────

const LEVEL_LABEL: Record<Level, string> = { allow: tx('允许'), review: tx('模型审核'), ask: tx('每次询问'), deny: tx('禁止') }

type Grant = { id: string; ticketId: string; label: string; title: string; createdAt: number; standing: boolean }
const lines = (v: string) => v.split('\n').map(x => x.trim()).filter(Boolean)
const DECISION: Record<string, { label: string; cls: string }> = {
  allow: { label: tx('已放行'), cls: 'text-ok' }, block: { label: tx('已阻止'), cls: 'text-danger' },
  escalate: { label: tx('已请求确认'), cls: 'text-warn' }, expired: { label: tx('已过期'), cls: 'text-muted' },
}

function PermissionsTab() {
  const qc = useQueryClient()
  const review = useQuery({ queryKey: ['review'], queryFn: () => api.get<{ settings: ReviewSettings; defaults: ReviewSettings }>('/settings/review') }).data?.settings
  const execution = useQuery({ queryKey: ['execution'], queryFn: () => api.get<{ settings: ExecutionSettings }>('/settings/execution') }).data?.settings
  const auditData = useQuery({ queryKey: ['audit', 1000], queryFn: () => api.get<{ entries: AuditEntry[] }>('/audit?limit=1000'), staleTime: 30_000 }).data?.entries
  const grants = useQuery({ queryKey: ['grants'], queryFn: () => api.get<{ grants: Grant[] }>('/grants') }).data?.grants ?? []
  const revoke = useMutation({
    mutationFn: (id: string) => api.del(`/grants/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['grants'] })
      void qc.invalidateQueries({ queryKey: ['credentials'] })
    },
  })
  const saveReview = useMutation({
    mutationFn: (patch: Partial<ReviewSettings>) => api.put('/settings/review', { ...review!, ...patch }),
    onMutate: patch => { qc.setQueryData<{ settings: ReviewSettings }>(['review'], old => old && { ...old, settings: { ...old.settings, ...patch } }) },
    onSettled: () => qc.invalidateQueries({ queryKey: ['review'] }),
  })
  const setRoots = useMutation({
    mutationFn: (workspaceRoots: string[]) => api.put('/settings/execution', { ...execution!, workspaceRoots }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['execution'] }),
  })
  const [rulesOpen, setRulesOpen] = useState(false)
  const [rules, setRules] = useState<string | null>(null)
  const rulesId = useId()
  const [log, setLog] = useState(false)
  const action = 'inline-flex min-h-9 items-center gap-1 rounded-lg px-1.5 text-[13px] text-muted hover:bg-sunken hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none'
  const { week, self, asked, refused } = useMemo(() => {
    const entries = auditData ?? []
    const cutoff = Date.now() - 7 * 86_400_000
    const week: AuditEntry[] = []
    let self = 0
    let asked = 0
    let refused = 0
    for (const e of entries) {
      if (e.at <= cutoff) continue
      week.push(e)
      if (e.action === 'review' && e.decision === 'allow' && e.actor !== 'owner') self++
      if (e.decision === 'escalate') asked++
      if (e.actor === 'owner' && e.action === 'approval' && e.decision === 'block') refused++
    }
    return { week, self, asked, refused }
  }, [auditData])
  if (!review) return null
  const standing = grants.filter(g => g.standing)
  const forTask = grants.filter(g => !g.standing)
  return <div className="space-y-6">
    <section>
      <Head title={tx('执行权限')} />
      <div className="space-y-1">
        <Row icon={<Globe size={16} />} label={tx('浏览网页和资料')}><span className="shrink-0 text-[13px] text-muted">{tx('允许')}</span></Row>
        <Row icon={<Send size={16} />} label={tx('对外操作')} sub={tx('推送、发布、邮件、外发数据或外部工具调用')}>
          <LevelPick value={review.external} options={['allow', 'review', 'ask', 'deny']} onChange={external => saveReview.mutate({ external })} label={tx('对外操作')} />
        </Row>
        <Row icon={<Trash2 size={16} />} label={tx('删除、强推与合并')}>
          <LevelPick value={review.destructive} options={['review', 'ask', 'deny']} onChange={destructive => saveReview.mutate({ destructive: destructive as ReviewSettings['destructive'] })} label={tx('删除、强推与合并')} />
        </Row>
        <Row icon={<CreditCard size={16} />} label={tx('付费操作')}>
          <span className="flex shrink-0 items-center gap-1 text-[13px] text-muted">{tx('每次询问')}<Lock size={12} /></span>
        </Row>
      </div>
      {standing.length > 0 && <div className="mt-3 space-y-1.5">{standing.map(g => <div key={g.id} className="anim-rise flex flex-wrap items-center gap-3 rounded-2xl bg-accent-soft px-3.5 py-2.5">
        <span className="min-w-0 flex-[1_1_10rem]">
          <span className="block text-sm font-medium [overflow-wrap:anywhere]">{tx('{0} · 长期授权', g.label)}</span>
          <span className="block text-[11px] text-muted [overflow-wrap:anywhere]">{tx('{0} · 审批卡授权', ago(g.createdAt))}</span>
        </span>
        <button type="button" onClick={() => revoke.mutate(g.id)} disabled={revoke.isPending} className="inline-flex min-h-8 shrink-0 items-center rounded-lg px-1.5 text-xs font-medium text-accent hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none">{tx('撤销授权')}</button>
      </div>)}</div>}
    </section>
    <FoldersSection execution={execution} onRoots={roots => setRoots.mutate(roots)} />
    <AppsSection />
    <AccountsSection />
    {forTask.length > 0 && <section className="pt-1">
      <Head title={tx('任务授权')} count={forTask.length} />
      <div className="space-y-1">{forTask.map(g => <div key={g.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-sm">
        <span className="min-w-0 flex-[1_1_10rem] [overflow-wrap:anywhere]">{g.label}<span className="text-faint"> · {g.title}</span></span>
        <button type="button" onClick={() => revoke.mutate(g.id)} disabled={revoke.isPending} className="inline-flex min-h-8 shrink-0 items-center rounded-lg px-1.5 text-xs text-muted hover:bg-sunken hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none">{tx('撤销授权')}</button>
      </div>)}</div>
    </section>}
    <section className="pt-1">
      <Head title={tx('审核规则')} count={review.rules.length} action={rules == null && <div className="flex flex-wrap items-center justify-end gap-1">
        <button type="button" className={action} aria-expanded={rulesOpen} aria-controls={rulesId} onClick={() => setRulesOpen(v => !v)}>
          {rulesOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{rulesOpen ? tx('收起原文') : tx('展开原文')}
        </button>
        <button type="button" className={action} onClick={() => setRules(review.rules.join('\n'))}><Pencil size={13} />{tx('编辑')}</button>
      </div>} />
      <div id={rulesId} hidden={!rulesOpen || rules != null}>
        {review.rules.length
          ? <ol className="list-decimal space-y-2 pl-6 text-sm leading-6 marker:text-muted">{review.rules.map((rule, i) => <li key={i} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{rule}</li>)}</ol>
          : <p className="text-xs text-muted">{tx('暂无审核规则')}</p>}
      </div>
      {rules != null && <div className="mt-2 space-y-2">
        <textarea autoFocus value={rules} onChange={e => setRules(e.target.value)} placeholder={tx('发邮件、发评论前需要审核。\n禁止删除文件。')} aria-label={tx('审核规则，每行一条')}
          className="min-h-24 w-full rounded-xl border border-line bg-panel px-3 py-2 text-sm leading-6 [overflow-wrap:anywhere] outline-none focus:border-faint focus-visible:ring-2 focus-visible:ring-accent" />
        <div className="flex flex-wrap justify-end gap-1.5">
          <button type="button" onClick={() => setRules(null)} className={action}>{tx('取消')}</button>
          <button type="button" onClick={() => saveReview.mutate({ rules: lines(rules) }, { onSuccess: () => setRules(null) })} disabled={saveReview.isPending || lines(rules).join() === review.rules.join()}
            className="press h-9 rounded-full bg-ink px-3.5 text-[13px] font-medium text-ink-fg focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50">{tx('保存')}</button>
        </div>
      </div>}
      <div className="mt-2 flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="mr-auto text-muted">{tx('审核方式')}</span>
        <Pick value={review.mode} label={tx('审核方式')} onChange={mode => saveReview.mutate({ mode })}
          options={[{ id: 'model', label: tx('模型审核') }, { id: 'ask', label: tx('每次询问') }]} />
      </div>
    </section>
    <section className="pt-1">
      <a href="#/settings/credentials" className="flex min-h-11 items-center gap-2.5 rounded-2xl bg-sunken/60 px-3.5 py-2.5 text-sm text-muted hover:bg-sunken hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none">
        <KeyRound size={15} className="shrink-0" />
        <span className="min-w-0 flex-1">{tx('已保存凭据')}</span>
        <ChevronRight size={15} className="shrink-0 text-faint" />
      </a>
    </section>
    <section className="pt-1">
      <Head title={tx('最近 7 天')} action={<button type="button" aria-expanded={log} onClick={() => setLog(v => !v)} className={action}>{log ? tx('收起记录') : tx('查看记录')}</button>} />
      <p className="text-sm tabular-nums">{tx('自动放行 {0} 次 · 请求确认 {1} 次 · 手动拒绝 {2} 次', self, asked, refused)}</p>
      {log && <div className="mt-3 space-y-0.5">
        {!week.length ? <p className="py-2 text-sm text-faint">{tx('近 7 天没有审核记录。')}</p> : week.slice(0, 40).map(e => <div key={e.id} className="flex gap-3 py-1.5 text-[13px]">
          <span className="w-[70px] shrink-0 text-xs text-faint tabular-nums">{ago(e.at)}</span>
          <span className="min-w-0 flex-1">
            <span className="block font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{e.input}</span>
            <span className={cx('text-xs', DECISION[e.decision]?.cls ?? 'text-muted')}>{DECISION[e.decision]?.label ?? e.decision}</span>{e.reason && <span className="text-xs text-faint [overflow-wrap:anywhere]"> · {e.reason}</span>}
          </span>
        </div>)}
        {week.length > 40 && <p className="pt-1 text-[11px] text-faint">{tx('完整记录见「设置 → 数据和隐私 → 原始记录」。')}</p>}
      </div>}
    </section>
  </div>
}

function Row({ icon, label, sub, children, tone }: { icon: React.ReactNode; label: React.ReactNode; sub?: React.ReactNode; children: React.ReactNode; tone?: 'danger' }) {
  return <div className="flex min-h-11 flex-wrap items-center justify-end gap-x-3 gap-y-1.5 py-1.5 max-sm:gap-x-2">
    <span className="flex min-w-0 flex-[1_1_5rem] items-center gap-2.5">
      <span className={cx('flex size-8 shrink-0 items-center justify-center rounded-lg bg-sunken', tone === 'danger' ? 'text-accent' : 'text-muted')}>{icon}</span>
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <span className="block text-sm">{label}</span>
        {sub && <span className="mt-0.5 block text-xs leading-5 text-muted">{sub}</span>}
      </span>
    </span>
    <span className="flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">{children}</span>
  </div>
}

/** A small select field for one value: the current choice with a chevron. */
function Pick<T extends string>({ value, options, onChange, label }: { value: T; options: { id: T; label: string }[]; onChange(v: T): void; label: string }) {
  return <span className="relative min-w-0 max-w-full">
    <select value={value} onChange={e => onChange(e.target.value as T)} aria-label={label}
      className="h-9 max-w-full min-w-0 cursor-pointer appearance-none rounded-[10px] border border-line bg-card pr-8 pl-3 text-[13px] outline-none focus:border-faint focus-visible:ring-2 focus-visible:ring-accent">
      {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
    <ChevronDown size={13} className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted" />
  </span>
}

function useAccess() {
  const qc = useQueryClient()
  const query = useQuery({ queryKey: ['access'], queryFn: () => api.get<{ settings: AccessSettings; platform: string }>('/settings/access') })
  const save = useMutation({
    mutationFn: (patch: Partial<AccessSettings>) => api.put<{ settings: AccessSettings }>('/settings/access', patch),
    onMutate: patch => { qc.setQueryData<{ settings: AccessSettings; platform: string }>(['access'], old => old && { ...old, settings: { ...old.settings, ...patch } }) },
    onSettled: () => qc.invalidateQueries({ queryKey: ['access'] }),
  })
  return { settings: query.data?.settings, platform: query.data?.platform, save }
}

/**
 * 文件夹权限 (Figma section 25, D): read-only, editable or blocked folders. Keys and credentials are always blocked
 * and locked. A folder that may be edited is also where work may start.
 */
function FoldersSection({ execution, onRoots }: { execution: ExecutionSettings | undefined; onRoots(roots: string[]): void }) {
  const { settings, save } = useAccess()
  const [adding, setAdding] = useState<{ path: string; kind: 'read' | 'write' | 'never' } | null>(null)
  // Folders that were allowed before 权限 had its own list (执行环境's work folders) show here as editable.
  useEffect(() => {
    if (!settings || !execution) return
    const missing = execution.workspaceRoots.filter(r => !settings.folders.some(f => f.path === r))
    if (missing.length) save.mutate({ folders: [...settings.folders, ...missing.map(path => ({ path, write: true }))] })
  }, [Boolean(settings), Boolean(execution)])
  if (!settings) return null
  const setFolders = (folders: AccessSettings['folders']) => {
    save.mutate({ folders })
    onRoots(folders.filter(f => f.write).map(f => f.path))
  }
  const add = () => {
    if (!adding) return
    const path = adding.path.trim()
    if (path) {
      if (adding.kind === 'never') { if (!settings.never.includes(path)) save.mutate({ never: [...settings.never, path] }) }
      else if (!settings.folders.some(f => f.path === path)) setFolders([...settings.folders, { path, write: adding.kind === 'write' }])
    }
    setAdding(null)
  }
  return <section className="pt-1">
    <Head title={tx('文件夹权限')} action={adding == null && <LinkBtn onClick={() => setAdding({ path: '', kind: 'read' })}><span className="flex items-center gap-0.5"><Plus size={12} />{tx('添加')}</span></LinkBtn>} />
    <div className="space-y-1">
      {!settings.folders.length && !settings.never.length && adding == null && <p className="py-1 text-xs text-muted">{tx('尚未添加文件夹')}</p>}
      {settings.folders.map(f => <Row key={f.path} icon={<Folder size={16} />} label={f.path}>
        <Pick value={f.write ? 'write' : 'read'} label={tx('{0} 的权限', f.path)} onChange={v => v === 'remove' ? setFolders(settings.folders.filter(x => x.path !== f.path)) : setFolders(settings.folders.map(x => x.path === f.path ? { ...x, write: v === 'write' } : x))}
          options={[{ id: 'read', label: tx('只读') }, { id: 'write', label: tx('可修改') }, { id: 'remove', label: tx('移除') }]} />
      </Row>)}
      {settings.never.map(p => <Row key={p} icon={<Ban size={16} />} tone="danger" label={p}>
        <span className="flex items-center gap-1 text-xs text-muted">{tx('禁止访问')}
          <button type="button" onClick={() => save.mutate({ never: settings.never.filter(x => x !== p) })} aria-label={tx('解除对 {0} 的访问限制', p)} className="press flex size-8 items-center justify-center rounded-full text-faint hover:bg-sunken hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"><X size={14} /></button>
        </span>
      </Row>)}
    </div>
    <details className="group mt-2 text-xs text-muted">
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-lg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none">
        <Lock size={14} className="shrink-0" />{tx('始终禁止访问密钥和凭据')}<ChevronRight size={14} className="ml-auto shrink-0 group-open:rotate-90" />
      </summary>
      <ul className="space-y-1 pl-5 font-mono [overflow-wrap:anywhere]">{settings.locked.map(path => <li key={path}>{path}</li>)}</ul>
    </details>
    {adding != null && <form className="anim-rise mt-2 space-y-1.5" onSubmit={e => { e.preventDefault(); add() }}>
      <input autoFocus value={adding.path} onChange={e => setAdding({ ...adding, path: e.target.value })} placeholder={tx('~/Documents/工作')} aria-label={tx('文件夹路径')}
        className="h-8 w-full rounded-full border border-line bg-panel px-3 font-mono text-[13px] outline-none focus:border-faint focus-visible:ring-2 focus-visible:ring-accent" />
      <div className="flex flex-wrap items-center gap-1.5">
        <Pick value={adding.kind} label={tx('文件夹权限')} onChange={kind => setAdding({ ...adding, kind })} options={[{ id: 'read', label: tx('只读') }, { id: 'write', label: tx('可修改') }, { id: 'never', label: tx('禁止访问') }]} />
        <span className="flex-1" />
        <button type="button" onClick={() => setAdding(null)} className="press inline-flex min-h-9 items-center rounded-full px-3 text-[13px] text-muted hover:bg-sunken focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none">{tx('取消')}</button>
        <button type="submit" className="press inline-flex min-h-9 items-center rounded-full bg-ink px-3 text-[13px] font-medium text-ink-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none">{tx('添加')}</button>
      </div>
    </form>}
  </section>
}

const APPS: { id: LocalApp; label: string; icon: React.ReactNode }[] = [
  { id: 'calendar', label: tx('日历'), icon: <CalendarDays size={16} /> }, { id: 'reminders', label: tx('提醒事项'), icon: <ListChecks size={16} /> },
  { id: 'notes', label: tx('备忘录'), icon: <FileText size={16} /> }, { id: 'contacts', label: tx('通讯录'), icon: <Users size={16} /> }, { id: 'photos', label: tx('照片'), icon: <Image size={16} /> },
]
const APP_LEVELS: { id: AppLevel; label: string }[] = [
  { id: 'auto', label: tx('允许读写') }, { id: 'ask', label: tx('修改时确认') }, { id: 'read', label: tx('只读') }, { id: 'off', label: tx('禁止访问') },
]

/** 电脑上的 App: each app has one access level. Off a Mac only Google Calendar is available. */
function AppsSection() {
  const { settings, platform, save } = useAccess()
  if (!settings) return null
  const mac = platform === 'darwin'
  const apps = mac ? APPS : APPS.filter(a => a.id === 'calendar')
  return <section className="pt-1">
    <Head title={tx('应用权限')} />
    <div className="space-y-1">{apps.map(a => <Row key={a.id} icon={a.icon} label={mac ? a.label : tx('Google 日历')} sub={mac ? undefined : tx('需在「设置 → 来源」连接 Gmail')}>
      <Pick value={settings.apps[a.id]} label={mac ? a.label : tx('Google 日历')} options={APP_LEVELS} onChange={level => save.mutate({ apps: { ...settings.apps, [a.id]: level } })} />
    </Row>)}</div>
    {mac && <p className="mt-2 text-[11px] leading-5 text-faint">{tx('首次使用 App 时，macOS 会请求系统权限。')}</p>}
  </section>
}

const SOURCE_ICON: Record<string, React.ReactNode> = { gmail: <Mail size={16} />, github: <GitBranch size={16} />, gdrive: <Cloud size={16} /> }

/** 连接的账号: what it may do in each account the owner connected (connecting happens in 设置 · 来源). */
function AccountsSection() {
  const { settings, save } = useAccess()
  const sources = (useQuery({ queryKey: ['sources'], queryFn: () => api.get<{ sources: SourceInfo[] }>('/sources') }).data?.sources ?? []).filter(x => x.enabled && x.id !== 'cron')
  if (!settings || !sources.length) return null
  return <section className="pt-1">
    <Head title={tx('已连接账号')} />
    <div className="space-y-1">{sources.map(x => <Row key={x.id} icon={SOURCE_ICON[x.id] ?? <Globe size={16} />} label={x.title} sub={x.id === 'gmail' && settings.sources.gmail !== 'read' ? tx('邮件仅保存为草稿，需手动发送') : undefined}>
      <Pick value={settings.sources[x.id] ?? 'act'} label={x.title} options={[{ id: 'read', label: tx('只读') }, { id: 'act', label: tx('可操作') }]}
        onChange={v => save.mutate({ sources: { ...settings.sources, [x.id]: v } })} />
    </Row>)}</div>
  </section>
}

function LevelPick({ value, options, onChange, label }: { value: Level; options: Level[]; onChange(v: Level): void; label: string }) {
  return <span className="relative min-w-0 max-w-full">
    <select value={value} onChange={e => onChange(e.target.value as Level)} aria-label={label}
      className="h-9 max-w-full min-w-0 cursor-pointer appearance-none rounded-[10px] border border-line bg-card pr-8 pl-3 text-[13px] outline-none focus:border-faint focus-visible:ring-2 focus-visible:ring-accent">
      {options.map(o => <option key={o} value={o}>{LEVEL_LABEL[o]}</option>)}
    </select>
    <ChevronDown size={13} className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted" />
  </span>
}

// ── Narrow windows ──────────────────────────────────────────────────────────

/** Narrow windows: the pane as a drawer (tablets) or a bottom sheet (phones). */
export function PaneDrawer() {
  const open = useActivityOpen()
  const [phone, setPhone] = useState(() => matchMedia('(max-width: 767px)').matches)
  useEffect(() => {
    const mq = matchMedia('(max-width: 767px)')
    const on = () => setPhone(mq.matches)
    mq.addEventListener('change', on)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') openActivity(false) }
    addEventListener('keydown', onKey)
    return () => { mq.removeEventListener('change', on); removeEventListener('keydown', onKey) }
  }, [])
  const { shown, leaving } = usePresence(open)
  if (!shown) return null
  const close = () => openActivity(false)
  return <div className={cx('anim-fade fixed inset-0 z-30 flex bg-[var(--scrim)]', phone ? 'items-end' : 'justify-end', leaving && 'out-fade pointer-events-none')} onMouseDown={e => { if (e.target === e.currentTarget) close() }}>
    <div role="dialog" aria-modal="true" aria-label={tx('糯糯')} className={phone
      ? cx('anim-sheet bg-panel flex h-[86dvh] w-full flex-col overflow-hidden rounded-t-[28px] pb-[env(safe-area-inset-bottom)] shadow-2xl', leaving && 'out-sheet')
      : cx('anim-drawer-r bg-panel flex h-full w-[376px] flex-col overflow-hidden rounded-l-[26px] shadow-2xl', leaving && 'out-r')}>
      <RightPane onClose={close} />
    </div>
  </div>
}
