/**
 * 通知 (设置 → 通知): which changes become a system notification, and how. The service decides once and sends a `notice`
 * event; the desktop app shows it natively, a browser tab shows it when it is in the background and notifications are on.
 * Things waiting for the owner's OK always notify. Quiet hours (设置 → 助理 → 安静时间) hold back everything else.
 *
 * Where a notice goes is a list of sinks: the app (desktop, browser tab and paired devices, all through the `notice`
 * event) and the chat apps the owner turned 「把通知也发到这里」 on for. A new outlet is one more sink, not a new path.
 */
import type { Bus } from '@nuonuo/agent-runtime'
import { kvGet, kvSet, schema, type Store } from '@nuonuo/db'
import { Matters, type Feed, type Ideas, type Matter, type Reviewer } from '@nuonuo/core'
import type { SourceRegistry } from '@nuonuo/sources'
import { persona } from '@nuonuo/core'
import { approvalNeedsClient } from './channel-approvals'
import { z } from 'zod'
import { eq } from 'drizzle-orm'

const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
export const NotifySettingsSchema = z.object({
  /** What it says to the owner (a reply, a finished task, a routine's result). */
  message: z.boolean(),
  /** A number it watches moved (a price, stock): 动态 items with a big number card. */
  price: z.boolean(),
  /** Any other new 动态 item. */
  feed: z.boolean(),
  /** A new batch of 点子. */
  ideas: z.boolean(),
  /** Off: no banners at all, except what waits for the owner's OK. */
  banner: z.boolean(),
  sound: z.boolean(),
  /** 糯糯's own chime (played by the app), or the system's notification sound. */
  tone: z.enum(['nuonuo', 'system']),
  /** The number on the Dock / taskbar icon (desktop app). */
  badge: z.boolean(),
  /** P2 AC-10 mute: silences ordinary reminders only; checks, reviews, model calls and in-site results continue. */
  muted: z.boolean(),
  quiet: z.object({ on: z.boolean(), from: Time, to: Time }),
})
export type NotifySettings = z.infer<typeof NotifySettingsSchema>
export const DEFAULT_NOTIFY: NotifySettings = { message: true, price: true, feed: true, ideas: true, banner: true, sound: false, tone: 'nuonuo', badge: true, muted: false, quiet: { on: false, from: '23:00', to: '08:00' } }
const KEY = 'settings:notify'

export function notifySettings(store: Store): NotifySettings {
  const saved = kvGet<Partial<NotifySettings>>(store, KEY) ?? {}
  return { ...DEFAULT_NOTIFY, ...saved, quiet: { ...DEFAULT_NOTIFY.quiet, ...saved.quiet } }
}
export function saveNotifySettings(store: Store, patch: Partial<NotifySettings>): NotifySettings {
  const next = NotifySettingsSchema.parse({ ...notifySettings(store), ...patch })
  kvSet(store, KEY, next)
  return next
}

/** Whether `at` (local time) falls in the quiet hours; a range like 23:00–08:00 runs over midnight. */
export function isQuiet(q: NotifySettings['quiet'], at: Date): boolean {
  if (!q.on || q.from === q.to) return false
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
  const now = at.getHours() * 60 + at.getMinutes(), from = minutes(q.from), to = minutes(q.to)
  return from < to ? now >= from && now < to : now >= from || now < to
}

export type NoticeKind = 'message' | 'price' | 'feed' | 'ideas' | 'approval' | 'test'
/** Independent notification categories (reused by P3): approvals never merge; explicit agreements stay on P1's path. */
export type NoticeCategory = 'approval' | 'agreement' | 'ordinary'
export function noticeCategory(kind: NoticeKind, agreement = false): NoticeCategory {
  if (kind === 'approval') return 'approval'
  if (kind === 'test') return 'ordinary'
  return agreement ? 'agreement' : 'ordinary'
}
export interface Notice {
  type: 'notice'; id: string; kind: NoticeKind; title: string; body: string; hash: string; silent: boolean; chime: boolean
  /** The source the message or the waiting task belongs to (`telegram`, `webchat`…), when known. */
  origin?: string
  /** In-app only: never forwarded to chat-app sinks (used for sanitized follow-up notices that carry no mail body). */
  localOnly?: boolean
  /** Approval / explicit agreement / ordinary change (P2/P3 classification). */
  category?: NoticeCategory
  /** For digest notices: when the reported fact was verified. */
  checkedAt?: number
}

/** One outlet for notices. `deliver` gets every notice that passed the settings; it must not throw. */
export interface NoticeSink { id: string; deliver(notice: Notice): void }

/** The app: the desktop shows it natively, a browser tab in the background and paired devices get the event. */
export const appSink = (bus: Bus): NoticeSink => ({ id: 'app', deliver: notice => bus.emit(notice as unknown as { type: string }) })

/**
 * Chat apps with 「把通知也发到这里」 on: a message in the owner's own chat there. What already reached that chat is not
 * repeated: a reply in one of its conversations, or a question it asked there because approvals are allowed in it.
 */
export function channelSink(sources: SourceRegistry): NoticeSink {
  return {
    id: 'channels',
    deliver(notice) {
      if (notice.localOnly) return
      for (const { source, threadId } of sources.noticeTargets()) {
        if (notice.origin === source && (notice.kind === 'message' || (notice.kind === 'approval' && sources.approvalsIn(source)))) continue
        const text = notice.kind === 'approval' ? `${notice.title}：${notice.body}\n（在糯糯里确认）` : notice.title ? `${notice.title}\n${notice.body}` : notice.body
        sources.send({ messageId: `notice:${notice.id}:${source}`, source, threadId, text })
      }
    },
  }
}

/** Whether a notice of this kind goes out now under these settings. Mute stops ordinary reminders, never approvals/tests. */
export function allowed(s: NotifySettings, kind: NoticeKind, at: Date): boolean {
  if (kind === 'approval' || kind === 'test') return true
  if (s.muted) return false
  if (!s.banner || isQuiet(s.quiet, at)) return false
  return s[kind]
}

const CONVERSATION_ACTIVE_MS = 90_000

/** Human-readable local time for a verified fact (MM-DD HH:mm). */
export function formatCheckedAt(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** One line with the latest fact and when it was verified (never an old value). */
export function matterBody(m: Pick<Matter, 'card' | 'text' | 'title' | 'checkedAt'>): string {
  const card = m.card
  const fact = card
    ? `${card.label ? `${card.label} · ` : ''}${card.unit === '¥' ? '¥' : ''}${card.value}${card.unit && card.unit !== '¥' ? card.unit : ''}${card.note ? ` · ${card.note}` : ''}`
    : (m.text || m.title)
  return `${fact}（核实于 ${formatCheckedAt(m.checkedAt)}）`
}

export interface NoticePauseHooks {
  isSourcePaused?(source: string): boolean
  isFollowupPaused?(followupId: string): boolean
  isTicketPaused?(ticketId: string): boolean
}

interface Parts {
  feed: Feed; ideas: Ideas; reviewer: Reviewer
  ticketConversation(id: string): string | null
  /** The source a task came from (where its replies go). */
  ticketSource?(id: string): string | null
  /** Where notices go; the app alone when left out. */
  sinks?: NoticeSink[]
  /** P2 digest references; an internal one is created when left out (keeps existing callers/tests simple). */
  matters?: Matters
  /** P2 background pause hooks: late results of paused sources/agreements are never pushed. */
  pauses?: NoticePauseHooks
}

export class Notices {
  private feedSince: number
  private ideasSince: number
  private approvals = new Set<string>()
  private sinks: NoticeSink[]
  private matters: Matters
  /** Feed ids already processed (survives same-millisecond posts, so no update is skipped or replayed). */
  private feedSeen = new Set<string>()
  /** Last ordinary conversation activity; ordinary digest notices defer while a conversation is active. */
  private lastActivityAt = 0

  constructor(private store: Store, private bus: Bus, private parts: Parts, private now: () => number = Date.now) {
    this.sinks = parts.sinks ?? [appSink(bus)]
    this.matters = parts.matters ?? new Matters(store, now)
    this.feedSince = now()
    this.feedSeen = new Set(parts.feed.list().map(i => i.id))
    this.ideasSince = parts.ideas.batch()?.at ?? 0
    for (const a of parts.reviewer.pending()) this.approvals.add(a.id)
  }

  /** Pending digest references (latest valid fact + verified time) for the in-site summary entry. */
  pendingDigest(): Matter[] {
    return this.matters.pending(this.now()).filter(m => !this.matterPaused(m))
  }

  /** Mute/switch-off: mark pending digest references as suppressed so they are never replayed later. */
  suppressPending(channel = 'suppressed'): number {
    return this.matters.suppress(this.now(), channel)
  }

  private conversationActive(): boolean {
    return this.lastActivityAt > 0 && this.now() - this.lastActivityAt < CONVERSATION_ACTIVE_MS
  }

  private pausedSource(source: string | undefined | null): boolean {
    return Boolean(source && this.parts.pauses?.isSourcePaused?.(source))
  }

  private pausedFollowup(id: string): boolean {
    return Boolean(this.parts.pauses?.isFollowupPaused?.(id))
  }

  /** Paused check for a feed item: its task pause and its real source (ticket thread source, not the generic `feed`). */
  private feedItemPaused(item: { ticketId?: string | null; source?: string | null }): boolean {
    if (item.ticketId && this.parts.pauses?.isTicketPaused?.(item.ticketId)) return true
    const realSource = item.ticketId ? this.parts.ticketSource?.(item.ticketId) : null
    const source = item.source && item.source !== 'feed' ? item.source : realSource
    return this.pausedSource(source)
  }

  private matterPaused(m: Pick<Matter, 'feedId' | 'source'>): boolean {
    if (m.feedId) {
      const item = this.store.db.select().from(schema.feed).where(eq(schema.feed.id, m.feedId)).get()
      if (item && this.feedItemPaused(item)) return true
    }
    return this.pausedSource(m.source)
  }

  /**
   * Consumes pending ordinary matters at a conversation pause or the morning/summary entry. Filters to the latest
   * valid, unread, unresolved, unexpired fact; suppresses paused sources / switched-off kinds; emits one notice per
   * matter (never merging different matters) and nothing at all when no valid fact remains.
   */
  consumeDigest(reason: 'pause' | 'morning' | 'manual' = 'morning'): Matter[] {
    return this.consumeDigestResult(reason).delivered
  }

  /**
   * Consumes pending matters with an explicit result. Manual consumption (「现在汇总」) always consumes valid pending
   * matters in-site, even during quiet hours / active conversation / mute / banner off; only the system popup banner is
   * suppressed in those cases. Automatic consumption (pause/morning) keeps deferring/suppressing as before.
   */
  consumeDigestResult(reason: 'pause' | 'morning' | 'manual' = 'morning'): { delivered: Matter[]; bannerSuppressed: boolean; reason?: 'muted' | 'banner_off' | 'quiet' | 'kind_off' } {
    const now = this.now()
    const s = notifySettings(this.store)
    const at = new Date(now)
    const quiet = isQuiet(s.quiet, at)
    if (reason === 'manual') {
      const delivered = this.matters.consume({
        now, channel: 'manual',
        decide: m => this.matterPaused(m) ? 'suppress' : 'deliver',
      })
      let bannerSuppressed = false
      let why: 'muted' | 'banner_off' | 'quiet' | 'kind_off' | undefined
      for (const m of delivered) {
        if (!allowed(s, m.kind, at)) {
          bannerSuppressed = true
          why ??= s.muted ? 'muted' : !s.banner ? 'banner_off' : quiet ? 'quiet' : 'kind_off'
        }
        this.sendMatter(m, 'manual')
      }
      return { delivered, bannerSuppressed, ...(why ? { reason: why } : {}) }
    }
    // Mute / banner off / quiet / active conversation only hold back the popup; pending references stay available
    // for the in-site manual summary (「现在汇总」) instead of being silently swallowed.
    if (s.muted) return { delivered: [], bannerSuppressed: true, reason: 'muted' }
    if (!s.banner) return { delivered: [], bannerSuppressed: true, reason: 'banner_off' }
    if (quiet) return { delivered: [], bannerSuppressed: true, reason: 'quiet' }
    if (reason !== 'pause' && this.conversationActive()) return { delivered: [], bannerSuppressed: false }
    const delivered = this.matters.consume({
      now, channel: reason,
      decide: m => {
        if (this.matterPaused(m)) return 'suppress'
        if (!s[m.kind]) return 'keep'
        return 'deliver'
      },
    })
    for (const m of delivered) this.sendMatter(m, reason)
    return { delivered, bannerSuppressed: false }
  }

  register(): () => void {
    return this.bus.on(event => {
      try {
        if (event.type === 'message.created') this.message(String(event.messageId))
        else if (event.type === 'feed.updated') this.feed()
        else if (event.type === 'ideas.updated') this.ideas()
        else if (event.type === 'approval.updated') this.approval()
      } catch (error) { console.error('[notices]', error) }
    })
  }

  /** 试一下: a sample banner, whatever the settings. */
  test(): Notice { return this.send('test', `${persona(this.store).name}`, '通知是这个样子的。', '/settings/notifications') ?? this.sample() }

  private sample(): Notice { return { type: 'notice', id: 'test', kind: 'test', title: '', body: '', hash: '/', silent: true, chime: false } }

  private send(kind: NoticeKind, title: string, body: string, hash: string, id = `${kind}:${this.now()}`, origin?: string | null, opts: { appOnly?: boolean; category?: NoticeCategory; checkedAt?: number } = {}): Notice | undefined {
    const s = notifySettings(this.store)
    if (!allowed(s, kind, new Date(this.now()))) return undefined
    const notice: Notice = {
      type: 'notice', id, kind, title, body: body.slice(0, 200), hash, silent: !s.sound || s.tone === 'nuonuo', chime: s.sound && s.tone === 'nuonuo',
      ...(origin ? { origin } : {}), ...(opts.appOnly ? { localOnly: true } : {}),
      ...(opts.category ? { category: opts.category } : {}), ...(opts.checkedAt !== undefined ? { checkedAt: opts.checkedAt } : {}),
    }
    for (const sink of this.sinks) {
      if (opts.appOnly && sink.id !== 'app') continue
      try { sink.deliver(notice) } catch (error) { console.error(`[notices] ${sink.id}`, error) }
    }
    return notice
  }

  private sendMatter(m: Matter, channel: string): void {
    this.send(m.kind, m.title, matterBody(m), '/activity', `matter:${m.id}:v${m.version}`, undefined, {
      category: 'ordinary', checkedAt: m.checkedAt,
    })
    void channel
  }

  private message(id: string) {
    const row = this.store.sqlite.prepare("SELECT m.conversation_id AS c, m.role, m.content, json_extract(m.meta, '$.delivery') AS d, json_extract(m.meta, '$.followup') AS f, c.source FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ?")
      .get(id) as { c: string; role: string; content: string; d: unknown; f: unknown; source: string | null } | undefined
    if (row && row.source !== 'watchdog') this.lastActivityAt = this.now()
    // What 糯糯 says; not the owner's own words, incoming events, internal watchdog diagnostics, or delivery receipts.
    if (!row || row.role !== 'assistant' || row.d || row.source === 'watchdog') return
    // Follow-up results carry mail-derived draft text: the banner only says a result is ready, never the body or address,
    // and never goes out through chat-app sinks. Quiet hours and the banner switch still apply; the in-chat card stays.
    if (row.f) {
      let followupId = ''
      if (typeof row.f === 'string') {
        try { followupId = String((JSON.parse(row.f) as { id?: unknown }).id ?? '') } catch { followupId = '' }
      } else if (row.f && typeof row.f === 'object') {
        followupId = String((row.f as { id?: unknown }).id ?? '')
      }
      if (followupId && this.pausedFollowup(followupId)) return
      this.send('message', persona(this.store).name, '跟进有结果，回原对话查看。', `/c/${row.c}`, `followup:${id}`, row.source, { appOnly: true, category: 'agreement' })
      return
    }
    this.send('message', persona(this.store).name, row.content, `/c/${row.c}`, `message:${id}`, row.source, { category: 'ordinary' })
    // The reply ends a turn: consume deferred ordinary changes (conversation pause), never an empty digest.
    this.consumeDigest('pause')
  }

  private feed() {
    const fresh = this.parts.feed.list().filter(i => i.at >= this.feedSince && !this.feedSeen.has(i.id)).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    if (!fresh.length) return
    for (const i of fresh) this.feedSeen.add(i.id)
    this.feedSince = Math.max(this.feedSince, ...fresh.map(i => i.at))
    const now = this.now()
    const s = notifySettings(this.store)
    const deferred = isQuiet(s.quiet, new Date(now)) || this.conversationActive()
    // Record every fresh change under its stable matter identity, in event order (latest wins; stale/replay rejected).
    const touched = new Map<string, Matter>()
    for (const item of fresh) {
      const rec = this.matters.record({
        matterKey: item.matterKey,
        feedId: item.id,
        source: item.source || 'feed',
        scope: item.scope || '',
        title: item.title,
        text: item.text,
        card: item.card,
        kind: item.card ? 'price' : 'feed',
        checkedAt: item.checkedAt ?? item.at,
        eventAt: item.eventAt ?? item.at,
        eventSeq: item.eventSeq ?? 0,
        qualify: item.qualify,
        validUntil: item.validUntil,
      })
      if (rec.accepted) touched.set(rec.matter.id, rec.matter)
    }
    if (!touched.size) return
    const byChannel = new Map<string, string[]>()
    const immediate: Matter[] = []
    for (const m of touched.values()) {
      if (!m.qualifies || m.status !== 'valid') { byChannel.set('resolved', [...(byChannel.get('resolved') ?? []), m.id]); continue }
      if (this.matterPaused(m)) { byChannel.set('paused', [...(byChannel.get('paused') ?? []), m.id]); continue }
      // Mute / banner off / kind off / quiet / active conversation defer to the in-site digest; they never pop a banner.
      if (s.muted || !s.banner || !s[m.kind]) continue
      if (deferred) continue
      immediate.push(m)
    }
    for (const [channel, ids] of byChannel) this.matters.markDelivered(ids, channel, now)
    for (const m of immediate) {
      this.sendMatter(m, 'immediate')
      this.matters.markDelivered([m.id], 'immediate', now)
    }
  }

  private ideas() {
    const batch = this.parts.ideas.batch()
    if (!batch || batch.at <= this.ideasSince) return
    this.ideasSince = batch.at
    const cards = batch.cards.filter(c => !c.dismissed && !c.done)
    if (!cards.length) return
    this.send('ideas', `${persona(this.store).name}想到 ${cards.length} 个点子`, cards[0]!.text, '/ideas', `ideas:${batch.at}`, undefined, { category: 'ordinary' })
  }

  private approval() {
    for (const a of this.parts.reviewer.pending()) {
      if (this.approvals.has(a.id)) continue
      this.approvals.add(a.id)
      const input = a.input as { card?: { title?: string }; command?: string; _details?: { rows?: { label: string; value: string }[] } }
      const facts = input._details?.rows?.slice(0, 3).map(r => `${r.label}：${r.value}`).join('；')
      const base = facts ? `${input.card?.title ?? '需要你确认'}：${facts}` : (input.card?.title ?? input.command ?? a.reason)
      const body = approvalNeedsClient(a) ? `${base}（含附件或较多参数，请在糯糯客户端核对后确认）` : base
      const conversation = this.parts.ticketConversation(a.ticketId)
      this.send('approval', '等你确认', body, conversation ? `/c/${conversation}` : '/waiting', `approval:${a.id}`, this.parts.ticketSource?.(a.ticketId), { category: 'approval' })
    }
  }
}
