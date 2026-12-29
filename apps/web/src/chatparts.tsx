/**
 * Pieces of a conversation added with the Muse features (Figma section 25, boards A–C and K2): files the owner attaches,
 * the cards under 糯糯's messages (a day's schedule, a reminder, a place, a macOS permission), the 带你去 chip, the
 * 「前面已整理」 divider and find-in-chat (⌘F).
 */
import { ArrowUpRight, CalendarDays, Check, ChevronDown, ChevronUp, Copy, ExternalLink, FileSpreadsheet, FileText, Layers, Mail, RefreshCw, Search, Settings2, Shield, X, File as FileIcon } from 'lucide-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api, ApiError, safeExternalUrl, type FollowupResultMeta, type LocalApp, type Message, type Upload } from './api'
import { AuthedImage, openAuthedLink } from './AuthedMedia'
import { setPaneTab, type PaneTab } from './RightPane'
import { go } from './route'
import { openPane } from './Sidebar'
import { cx, fmtSize } from './ui'
import { tx } from './i18n'
import { followupCardBranch, formatFollowupTime, resolveFollowupInput, toFollowupInput } from './tasks'

const isImage = (mime: string, name = '') => /^image\/(png|jpeg|gif|webp|svg\+xml)$/i.test(mime) || /\.(png|jpe?g|gif|webp|svg)$/i.test(name)
const fileResourcePath = (id: string) => id.startsWith('art_') ? `/artifacts/${id}` : `/uploads/${id}`
const KIND: [RegExp, string][] = [[/pdf/, 'PDF'], [/sheet|excel|csv/, tx('表格')], [/word|document/, tx('文档')], [/presentation|powerpoint/, tx('幻灯片')], [/^text\//, tx('文本')], [/zip|compressed/, tx('压缩包')], [/^audio\//, tx('音频')], [/^video\//, tx('视频')]]
const kindOf = (mime: string, name: string) => KIND.find(([re]) => re.test(mime) || re.test(name.toLowerCase()))?.[1] ?? (name.split('.').pop()?.toUpperCase() ?? tx('文件'))
const iconOf = (mime: string, name: string) => /sheet|excel|csv/.test(mime) || /\.(xlsx?|csv)$/i.test(name) ? FileSpreadsheet : /pdf|text|word|document/.test(mime) ? FileText : FileIcon

/** A file waiting in the input bar: a thumbnail for pictures, a card for the rest, × to take it out. */
export type Pending = { key: string; name: string; mime: string; size: number; preview?: string; upload?: Upload; error?: string }

export function PendingFiles({ files, onRemove }: { files: Pending[]; onRemove(key: string): void }) {
  if (!files.length) return null
  return <div className="flex flex-wrap gap-2 px-2 pt-1.5 pb-1">
    {files.map(f => <div key={f.key} className="anim-pop relative">
      {f.preview ? <img src={f.preview} alt={f.name} className={cx('size-14 rounded-xl object-cover', !f.upload && !f.error && 'opacity-60')} />
        : <FileChip name={f.name} mime={f.mime} size={f.size} dim={!f.upload && !f.error} />}
      {f.error && <span className="absolute inset-x-0 -bottom-4 truncate text-[10px] text-danger" title={f.error}>{f.error}</span>}
      <button onClick={() => onRemove(f.key)} aria-label={tx('去掉 {0}', f.name)} className="press absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full bg-ink text-ink-fg"><X size={11} strokeWidth={3} /></button>
    </div>)}
  </div>
}

function FileChip({ name, mime, size, dim, href }: { name: string; mime: string; size: number; dim?: boolean; href?: string }) {
  const Icon = iconOf(mime, name)
  const body = <>
    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent"><Icon size={17} /></span>
    <span className="min-w-0">
      <span className="block truncate text-[13px] font-medium">{name}</span>
      <span className="block text-[11px] text-faint tabular-nums">{kindOf(mime, name)} · {fmtSize(size)}</span>
    </span>
  </>
  const cls = cx('flex h-14 w-[190px] items-center gap-2.5 rounded-xl border border-line bg-card px-2.5 text-left', dim && 'opacity-60')
  return href ? <button type="button" onClick={() => void openAuthedLink(href)} className={cx(cls, 'press hover:border-faint')}>{body}</button> : <div className={cls}>{body}</div>
}

/** Files on a message: pictures as thumbnails, other files as cards that open or download (`/uploads/*` or `/artifacts/*`). */
export function SentFiles({ files, align = 'end' }: { files: Upload[]; align?: 'start' | 'end' }) {
  return <div className={cx(align === 'end' ? 'mb-1.5 flex flex-col items-end gap-1.5' : 'mt-1.5 flex flex-wrap items-start gap-2')}>
    {files.map(f => {
      const href = fileResourcePath(f.id)
      return isImage(f.mime, f.name)
        ? <button type="button" key={f.id} onClick={() => void openAuthedLink(href)} className="press block overflow-hidden rounded-2xl border border-line bg-card"><AuthedImage src={href} alt={f.name} loading="lazy" className="max-h-56 max-w-[260px] object-contain" /></button>
        : <FileChip key={f.id} name={f.name} mime={f.mime} size={f.size} href={href} />
    })}
  </div>
}

/** The message being answered, inside the owner's bubble. */
export function QuoteInBubble({ quote, name }: { quote: { messageId: string; text: string }; name: string }) {
  return <div className="mb-1.5 border-l-2 border-accent-fg/70 pl-2 text-[12px] leading-5 opacity-85">
    <div className="font-medium">{name}</div>
    <div className="line-clamp-2">{quote.text}</div>
  </div>
}

/** Over the input bar while answering one message: 回复 糯糯：… with × to drop it. */
export function QuoteBar({ m, name, onClear }: { m: Message; name: string; onClear(): void }) {
  return <div className="mx-1 mt-0.5 mb-1 flex items-center gap-2 rounded-xl bg-sunken py-1.5 pr-1.5 pl-2.5 text-[12px] text-muted">
    <span className="h-4 w-0.5 shrink-0 rounded-full bg-accent" />
    <span className="min-w-0 flex-1 truncate">{tx('回复')} {m.role === 'user' ? tx('自己') : name}：{m.content}</span>
    <button onClick={onClear} aria-label={tx('不回复这条了')} className="press flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-hero-2 hover:text-fg"><X size={13} /></button>
  </div>
}

// ── 带你去 and cards ──────────────────────────────────────────────────────────

const PANE: Record<string, PaneTab> = { 'pane/activity': 'activity', 'pane/who': 'who', 'pane/permissions': 'permissions' }
const OPEN_ICON = (route: string) => route === 'pane/permissions' ? Shield : route.startsWith('settings') ? Settings2 : ArrowUpRight

/** A place in the app 糯糯 points to: the right pane's tabs open in place, the rest are pages. */
export function openRoute(route: string) {
  const tab = PANE[route]
  if (tab) { setPaneTab(tab); openPane(true); return }
  go(`/${route}`)
}

export function OpenChip({ open }: { open: { route: string; label: string } }) {
  const Icon = OPEN_ICON(open.route)
  return <button onClick={() => openRoute(open.route)} className="press mt-1.5 flex items-center gap-1.5 rounded-full border border-line bg-panel py-1.5 pr-2.5 pl-3 text-[13px] hover:border-faint">
    <Icon size={14} />{open.label}<span className="text-faint">›</span>
  </button>
}

type Card = { type: 'mac_permission'; app: LocalApp }

const APP_LABEL: Record<string, string> = { calendar: tx('日历'), reminders: tx('提醒事项'), notes: tx('备忘录'), contacts: tx('通讯录'), photos: tx('照片') }
const PRIVACY: Record<string, string> = { calendar: 'Privacy_Calendars', reminders: 'Privacy_Reminders', notes: 'Privacy_Automation', contacts: 'Privacy_Contacts', photos: 'Privacy_Photos' }

export function ChatCard({ card }: { card: Card }) {
  const [gone, setGone] = useState(false)
  if (card.type !== 'mac_permission' || gone) return null
  const shell = 'mt-1.5 w-full max-w-[min(100%,520px)] overflow-hidden rounded-2xl border border-line bg-card'
  const app = APP_LABEL[card.app] ?? card.app
  return <div className={shell}>
    <div className="flex items-center gap-2 border-b border-line px-4 py-3 text-[13px] font-semibold">
      <CalendarDays size={15} /><span className="min-w-0 flex-1 truncate">{tx('要看你的{0}，macOS 得先同意', app)}</span>
    </div>
    <p className="px-4 pt-3 text-sm leading-6 text-pretty">{tx('点下面的按钮会打开「系统设置 › 隐私与安全性 › {0}」，把 nuonuo 打开就行，回到这里不用重启。', app)}</p>
    <div className="flex flex-wrap items-center gap-2 px-4 pt-3 pb-4">
      <a href={`x-apple.systempreferences:com.apple.preference.security?${PRIVACY[card.app]}`} className="press h-9 rounded-full bg-ink px-4 text-[13px] leading-9 font-medium text-ink-fg">{tx('去系统设置打开')}</a>
      <button onClick={() => setGone(true)} className="press h-9 rounded-full border border-line px-4 text-[13px] hover:border-faint">{tx('先不用')}</button>
    </div>
  </div>
}

/** 「前面 128 条整理好了 · 看摘要」: where the assistant compacted what came before. */
export function Compacted({ m }: { m: Message }) {
  const [open, setOpen] = useState(false)
  const summary = String(m.meta.summary ?? '')
  return <div className="py-2">
    <div className="flex items-center gap-3 text-xs text-faint">
      <span className="h-px flex-1 bg-line" />
      <button onClick={() => summary && setOpen(v => !v)} className="press flex items-center gap-1.5 rounded-full border border-line px-3 py-1 hover:text-fg">
        <Layers size={12} />{tx('前面')} {m.meta.count ?? ''} {tx('条整理好了')}{summary && <> · {open ? tx('收起') : tx('看摘要')}</>}
      </button>
      <span className="h-px flex-1 bg-line" />
    </div>
    {open && <div className="anim-rise mx-auto mt-2 max-w-[min(100%,600px)] rounded-2xl bg-sunken px-4 py-3 text-[13px] leading-6 whitespace-pre-wrap text-muted">{summary}</div>}
  </div>
}

// ── Gmail follow-up result card (AC-03/04/05) ───────────────────────────────

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true }
  } catch { /* fall through */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch { return false }
}

/**
 * The single in-chat result card of a Gmail follow-up. It only ever shows a draft for the owner to copy — there is no
 * send button and no "save to Gmail drafts" button. Status changes update this same card in place.
 */
export function FollowupCard({ m }: { m: Message }) {
  const qc = useQueryClient()
  const meta = m.meta?.followup as FollowupResultMeta | undefined
  const [copied, setCopied] = useState(false)
  const [editing, setEditing] = useState<'reschedule' | 'restart' | null>(null)
  const [when, setWhen] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['messages'] })
    void qc.invalidateQueries({ queryKey: ['tickets'] })
    if (m.ticketId) void qc.invalidateQueries({ queryKey: ['ticket', m.ticketId] })
  }
  const action = useMutation({
    mutationFn: (v: { path: string; body: Record<string, unknown> }) =>
      api.post(`/tickets/${encodeURIComponent(m.ticketId ?? '')}/followup/${v.path}`, v.body),
    onSuccess: () => { setNotice(null); setEditing(null); refresh() },
    onError: error => {
      if (error instanceof ApiError && error.status === 409) {
        setNotice(tx('跟进已被更新，已刷新，请重试。'))
        refresh()
      } else {
        setNotice(error instanceof Error ? error.message : tx('操作失败'))
      }
    },
  })
  if (!meta) return null
  const branch = followupCardBranch(meta)
  const target = meta.targetLabel || meta.targetEmail
  const verified = formatFollowupTime(meta.lastVerifiedAt, meta.timezone)
  const threadUrl = safeExternalUrl(meta.threadUrl)
  const openEditor = (kind: 'reschedule' | 'restart') => {
    setNotice(null)
    setWhen(kind === 'restart' ? toFollowupInput(Date.now() + 24 * 3_600_000, meta.timezone) : toFollowupInput(meta.dueAt, meta.timezone))
    setEditing(kind)
  }
  const submitWhen = (kind: 'reschedule' | 'restart') => {
    const resolved = resolveFollowupInput(when, meta.timezone)
    if (!resolved.ok) {
      setNotice(resolved.reason === 'ambiguous' ? tx('当地时间因夏令时回拨有两个可能，请换一个时间')
        : resolved.reason === 'nonexistent' ? tx('当地时间因夏令时切换不存在，请换一个时间') : tx('时间格式不对'))
      return
    }
    action.mutate({ path: kind, body: { version: meta.version, dueAt: resolved.at, timezone: meta.timezone } })
  }
  const copy = async () => {
    if (await copyToClipboard(m.content)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } else setNotice(tx('复制失败，请手动选择草稿文本'))
  }
  const btn = 'press inline-flex h-8 items-center gap-1 rounded-full border border-line px-3 text-[12.5px] hover:border-faint disabled:opacity-50'
  const primary = 'press inline-flex h-8 items-center gap-1 rounded-full bg-ink px-3 text-[12.5px] font-medium text-ink-fg disabled:opacity-50'
  const shell = 'mt-1.5 w-full max-w-[min(100%,560px)] overflow-hidden rounded-2xl border border-line bg-card'
  const head = (text: string) => <div className="flex items-start gap-2 border-b border-line px-4 py-3 text-[13px] font-semibold">
    <Mail size={15} className="mt-0.5 shrink-0" /><span className="min-w-0 flex-1 break-words leading-5">{text}</span>
  </div>
  const actions = (children: React.ReactNode) => <div className="flex flex-wrap items-center gap-2 px-4 pt-3 pb-4">{children}</div>
  const threadLink = threadUrl
    ? <a href={threadUrl} target="_blank" rel="noopener noreferrer" className={btn}><ExternalLink size={13} />{tx('查看原邮件')}</a>
    : null
  const editor = editing
    ? <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-4 py-3">
        <input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} aria-label={tx('新的检查时间')}
          className="h-8 min-w-0 rounded-full border border-line bg-panel px-3 text-[13px] outline-none focus:border-faint" />
        <span className="text-[11px] text-faint">{meta.timezone}</span>
        <button onClick={() => submitWhen(editing)} disabled={action.isPending} className={primary}>{editing === 'restart' ? tx('确认重新计时') : tx('保存改期')}</button>
        <button onClick={() => { setEditing(null); setNotice(null) }} className={btn}>{tx('取消')}</button>
      </div>
    : null

  if (branch === 'handled') {
    const hadDraft = meta.kind === 'draft' && !meta.draftFailed
    return <div className={shell}>
      {head(tx('已处理'))}
      <div className="px-4 pt-3 text-sm text-muted">{tx('已标为已处理，不再跟进。')}</div>
      {hadDraft && <div className="px-4 pt-3">
        <div className="selectable max-h-48 overflow-y-auto rounded-xl bg-sunken px-3 py-2 text-sm leading-6 whitespace-pre-wrap break-words opacity-80">{m.content}</div>
      </div>}
      {actions(<>
        {threadLink}
        {hadDraft && <button onClick={() => void copy()} className={btn}>{copied ? <><Check size={13} />{tx('已复制')}</> : <><Copy size={13} />{tx('复制草稿')}</>}</button>}
      </>)}
      {notice && <div className="px-4 pb-3 text-xs text-muted">{notice}</div>}
    </div>
  }

  if (branch === 'cancelled') {
    return <div className={shell}>
      {head(tx('已结束'))}
      <div className="px-4 pt-3 text-sm text-muted">{tx('这次跟进已结束，不再检查。')}</div>
      {actions(<>{threadLink}</>)}
    </div>
  }

  if (branch === 'waiting') {
    return <div className={shell}>
      {head(tx('已改期'))}
      <div className="px-4 pt-3 text-sm text-muted">{tx('将在 {0}（{1}）再次检查。', formatFollowupTime(meta.dueAt, meta.timezone), meta.timezone)}</div>
      {actions(<>{threadLink}</>)}
    </div>
  }

  if (branch === 'expired') {
    return <div className={shell}>
      {head(tx('已回复，草稿已过期'))}
      <div className="px-4 pt-3 text-sm text-muted">{tx('这组邮件已经收到回复，之前的草稿已过期，无需再发。')}</div>
      <details className="mx-4 mt-2 rounded-xl bg-sunken px-3 py-2 text-sm text-muted">
        <summary className="cursor-pointer text-[12px]">{tx('查看已过期的草稿')}</summary>
        <div className="mt-2 max-h-48 overflow-y-auto leading-6 whitespace-pre-wrap break-words opacity-70">{m.content}</div>
      </details>
      <div className="flex flex-wrap items-center gap-2 px-4 pt-3 pb-4">{threadLink}</div>
    </div>
  }

  if (branch === 'draft') {
    return <div className={shell}>
      {head(tx('截至 {0}（{1}），这组邮件里还没看到 {2} 的回复。已拟好，未发送。', verified, meta.timezone, target))}
      <div className="px-4 pt-3">
        <div className="selectable max-h-64 overflow-y-auto rounded-xl bg-sunken px-3 py-2 text-sm leading-6 whitespace-pre-wrap break-words">{m.content}</div>
      </div>
      {actions(<>
        {threadLink}
        <button onClick={() => void copy()} className={btn}>{copied ? <><Check size={13} />{tx('已复制')}</> : <><Copy size={13} />{tx('复制草稿')}</>}</button>
        <button onClick={() => action.mutate({ path: 'handled', body: { version: meta.version } })} disabled={action.isPending} className={btn}>{tx('标为已处理')}</button>
      </>)}
      {notice && <div className="px-4 pb-3 text-xs text-muted">{notice}</div>}
    </div>
  }

  if (branch === 'draft_failed') {
    return <div className={shell}>
      {head(tx('截至 {0}（{1}），还没看到 {2} 的回复，但草稿生成失败：{3}', verified, meta.timezone, target, meta.detail ?? ''))}
      {actions(<>
        <button onClick={() => action.mutate({ path: 'redraft', body: { version: meta.version } })} disabled={action.isPending} className={primary}><RefreshCw size={13} />{tx('重拟')}</button>
        {threadLink}
        <button onClick={() => action.mutate({ path: 'handled', body: { version: meta.version } })} disabled={action.isPending} className={btn}>{tx('标为已处理')}</button>
      </>)}
      {notice && <div className="px-4 pb-3 text-xs text-muted">{notice}</div>}
    </div>
  }

  if (branch === 'owner_resent') {
    return <div className={shell}>
      {head(tx('主人已在原线程补发邮件'))}
      <div className="px-4 pt-3 text-sm leading-6 text-muted break-words">{meta.detail ?? tx('旧约定已停用，可以按补发的那封邮件重新计时。')}</div>
      {actions(<>
        <button onClick={() => openEditor('restart')} disabled={action.isPending} className={primary}>{tx('按补发重新计时')}</button>
        <button onClick={() => action.mutate({ path: 'cancel', body: { version: meta.version } })} disabled={action.isPending} className={btn}>{tx('结束')}</button>
        {threadLink}
      </>)}
      {editor}
      {notice && <div className="px-4 py-2 text-xs text-muted">{notice}</div>}
    </div>
  }

  if (branch === 'needs_decision') {
    const rec = meta.outcomeReason === 'vacation' && meta.recommendedDueAt && meta.recommendedReason
      ? { dueAt: meta.recommendedDueAt, reason: meta.recommendedReason } : undefined
    return <div className={shell}>
      {head(tx('需要你决定'))}
      <div className="px-4 pt-3 text-sm leading-6 text-muted break-words">{meta.detail ?? tx('线程里有新变化，暂不拟催信。')}</div>
      {rec && <div className="mx-4 mt-2 rounded-xl border border-accent/40 bg-accent-soft/40 px-3 py-2.5">
        <div className="text-xs leading-5 text-muted break-words">{tx('建议：{0}', rec.reason)}</div>
        <div className="mt-1 text-[12.5px] font-medium text-fg">{tx('推荐时间：{0}（{1}）', formatFollowupTime(rec.dueAt, meta.timezone), meta.timezone)}</div>
      </div>}
      {actions(<>
        {rec && <button onClick={() => action.mutate({ path: 'reschedule', body: { version: meta.version, dueAt: rec.dueAt, timezone: meta.timezone } })} disabled={action.isPending} className={primary}>{tx('采纳建议：{0}', formatFollowupTime(rec.dueAt, meta.timezone))}</button>}
        <button onClick={() => openEditor('reschedule')} disabled={action.isPending} className={rec ? btn : primary}>{tx('改期')}</button>
        <button onClick={() => action.mutate({ path: 'cancel', body: { version: meta.version } })} disabled={action.isPending} className={btn}>{tx('结束')}</button>
        {threadLink}
      </>)}
      {editor}
      {notice && <div className="px-4 py-2 text-xs text-muted">{notice}</div>}
    </div>
  }

  return <div className={shell}>
    {head(tx('无法核实'))}
    <div className="px-4 pt-3 text-sm leading-6 text-muted break-words">{tx('无法核实对方是否回复：{0}', meta.detail ?? meta.outcomeReason ?? '')}</div>
    {actions(<>
      <button onClick={() => openEditor('reschedule')} disabled={action.isPending} className={primary}>{tx('改期')}</button>
      <button onClick={() => action.mutate({ path: 'cancel', body: { version: meta.version } })} disabled={action.isPending} className={btn}>{tx('结束')}</button>
      {threadLink}
    </>)}
    {editor}
    {notice && <div className="px-4 py-2 text-xs text-muted">{notice}</div>}
  </div>
}

// ── ⌘F ────────────────────────────────────────────────────────────────────────

type HighlightRegistry = { set(name: string, h: unknown): void; delete(name: string): void }
const highlights = () => (CSS as unknown as { highlights?: HighlightRegistry }).highlights
const Highlight = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight

/** Find in this conversation: matches light up (CSS highlights, the text is untouched); ↑↓ or Enter step through them. */
export function FindBar({ root, deps, onClose }: { root: React.RefObject<HTMLElement | null>; deps: unknown; onClose(): void }) {
  const [q, setQ] = useState('')
  const [ranges, setRanges] = useState<Range[]>([])
  const [at, setAt] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { input.current?.focus() }, [])
  useLayoutEffect(() => {
    const el = root.current
    const needle = q.trim().toLowerCase()
    if (!el || !needle) { setRanges([]); return }
    const found: Range[] = []
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = (n.textContent ?? '').toLowerCase()
      for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) {
        const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + needle.length); found.push(r)
      }
    }
    setRanges(found)
    setAt(found.length ? found.length - 1 : 0)
  }, [q, deps])
  useEffect(() => {
    const reg = highlights()
    if (!reg || !Highlight) return
    reg.set('find', new Highlight(...ranges))
    const current = ranges[at]
    if (current) {
      reg.set('find-current', new Highlight(current))
      const rect = current.getBoundingClientRect(), box = root.current?.getBoundingClientRect()
      if (box && (rect.top < box.top + 40 || rect.bottom > box.bottom - 40)) root.current!.scrollBy({ top: rect.top - box.top - box.height / 2 })
    } else reg.delete('find-current')
    return () => { reg.delete('find'); reg.delete('find-current') }
  }, [ranges, at])
  const step = (d: number) => { if (ranges.length) setAt(i => (i + d + ranges.length) % ranges.length) }
  return <div role="search" className="absolute top-2 right-3 z-20 flex h-10 w-[min(320px,calc(100%-24px))] items-center gap-1 rounded-full border border-line bg-panel pr-1.5 pl-3 shadow-lg">
    <Search size={15} className="shrink-0 text-faint" />
    <input ref={input} value={q} onChange={e => setQ(e.target.value)} placeholder={tx('在这段聊天里找')} aria-label={tx('在这段聊天里找')}
      onKeyDown={e => { if (e.key === 'Escape') onClose(); else if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? 1 : -1) } }}
      className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-faint" />
    {q && <span className="shrink-0 px-1 text-xs text-faint tabular-nums">{ranges.length ? `${at + 1} / ${ranges.length}` : tx('没有')}</span>}
    <button onClick={() => step(-1)} aria-label={tx('上一个')} className="press flex size-7 items-center justify-center rounded-full text-muted hover:bg-sunken hover:text-fg"><ChevronUp size={15} /></button>
    <button onClick={() => step(1)} aria-label={tx('下一个')} className="press flex size-7 items-center justify-center rounded-full text-muted hover:bg-sunken hover:text-fg"><ChevronDown size={15} /></button>
    <span className="mx-0.5 h-4 w-px bg-line" />
    <button onClick={onClose} aria-label={tx('关闭查找')} className="press flex size-7 items-center justify-center rounded-full text-muted hover:bg-sunken hover:text-fg"><X size={15} /></button>
  </div>
}
