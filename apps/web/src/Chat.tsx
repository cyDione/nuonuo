/**
 * A conversation, the way you message a person (Figma v6): the owner's messages in the theme colour, 糯糯's replies in grey
 * bubbles, several short ones in a row. 糯糯 may put a tapback on a message when it fits (👍 认同, 😂 好笑), its own choice; while it works, only
 * a typing bubble shows. No status or process lines ever appear here: what it is doing lives in the right pane. What
 * needs the owner (a yes/no, a question, the browser) arrives as a card.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { MotionGrid, MotionGridCells } from '@animate-ui/react/primitives/motion-grid'
import { Particles, ParticlesEffect } from '@animate-ui/react/primitives/effects/particles'
import { SplittingText } from '@animate-ui/react/primitives/texts/splitting'
import { AlarmClock, AlertTriangle, ArrowDown, ArrowUp, ArrowUpRight, Bell, Check, ChevronDown, ChevronLeft, Copy, ExternalLink, FileText, Layers, Mic, Paperclip, Pencil, Plane, Plus, Reply, RotateCcw, Scale, Square, Tag, Undo2, Upload as UploadIcon, type LucideIcon } from 'lucide-react'
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getConnection, useConnection } from './connection'
import { getPrefs, usePrefs } from './prefs'
import { api, ApiError, safeExternalUrl, upload, type Artifact, type Conversation, type CredentialRequestView, type Message, type NuonuoSurface, type RolesResponse, type Upload } from './api'
import { computeAwaitingDelivery, filterVisibleMessages, INITIAL_VISIBLE_MESSAGES, LOAD_MORE_STEP, MemoMarkdown, sliceMessageWindow } from './chat-perf'
import { ChatCard, Compacted, FindBar, FollowupCard, OpenChip, PendingFiles, QuoteBar, QuoteInBubble, SentFiles, type Pending } from './chatparts'
import { SurfaceView } from './surface'
import { getLiveState, pendingReplyPollInterval, useLive } from './live'
import { Avatar, usePersona } from './persona'
import { go } from './route'
import { togglePane, usePanes } from './shell'
import { Onboarding, useOnboarding } from './onboarding'
import { CredentialRequestCard, GroupedQuestions, LearnedNote, NeedsYou, canWriteTaskScopes, groupOwnerAsks, needsOwner, useTickets, type Learned } from './tasks'
import { SourceIcon, SourceName } from './icons'
import { cx } from './ui'
import { locale, tx } from './i18n'

/** Text to put in the main conversation's input bar (a new goal starts as 「我想」), taken once the main chat shows. */
let pendingPrefill: string | undefined
/** ⌘K's 「在当前对话里找」 opens the find bar of whichever conversation is on screen. */
export const FIND_EVENT = 'sa-find'

export interface ComposerHandle {
  setDraft(value: string, focus?: boolean): void
  focus(): void
}

export function prefillComposer(text: string) { pendingPrefill = text; dispatchEvent(new Event('sa-prefill')) }

export function Chat({ id, main }: { id?: string; main?: boolean }) {
  const qc = useQueryClient()
  const persona = usePersona()
  const roles = useQuery({ queryKey: ['roles'], queryFn: () => api.get<RolesResponse>('/roles') })
  const [lastSentAt, setLastSentAt] = useState(0)
  const workingRef = useRef(false)
  const awaitingDeliveryRef = useRef(false)
  const thread = useQuery({
    queryKey: ['messages', id], enabled: Boolean(id),
    queryFn: ({ signal }) => api.get<{ conversation: Conversation; messages: Message[] }>(`/conversations/${id}/messages`, { signal }),
    refetchInterval: query => {
      const live = getLiveState()
      return pendingReplyPollInterval({
        messages: query.state.data?.messages,
        routerBusy: live.routerState === 'running',
        working: workingRef.current,
        awaitingDelivery: awaitingDeliveryRef.current,
        connected: live.connected,
        lastSentAt,
      })
    },
  })
  const list = useQuery({ queryKey: ['conversations'], queryFn: () => api.get<{ conversations: Conversation[] }>('/conversations') })
  const tickets = useTickets()
  const current = list.data?.conversations.find(c => c.id === id)
  const title = current?.title ?? thread.data?.conversation.title
  const routerBusy = useLive(s => s.routerState === 'running')
  const [error, setError] = useState<string | null>(null)
  const [learned, setLearned] = useState<Learned[]>([])
  const [files, setFiles] = useState<Pending[]>([])
  const [quote, setQuote] = useState<Message | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [finding, setFinding] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [showDeferred, setShowDeferred] = useState(false)
  const [windowState, setWindowState] = useState<{ id: string | undefined; limit: number }>({ id, limit: INITIAL_VISIBLE_MESSAGES })
  const visibleLimit = windowState.id === id ? windowState.limit : INITIAL_VISIBLE_MESSAGES
  const composerRef = useRef<ComposerHandle>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  // Only messages that arrive while the page is open animate in; history appears at once.
  const [mountedAt] = useState(() => Date.now() - 1500)
  const noRouter = roles.data && !roles.data.resolved.router
  const onboarding = useOnboarding()

  // Edited messages give way to the corrected one; answers asked again give way to the new answer.
  const messages = useMemo(() => filterVisibleMessages(thread.data?.messages ?? []), [thread.data?.messages])
  const msgWindow = useMemo(() => sliceMessageWindow(messages, visibleLimit, finding), [messages, visibleLimit, finding])
  const hiddenCountRef = useRef(0)
  hiddenCountRef.current = msgWindow.hiddenCount
  const said = useMemo(() => messages.filter(m => m.role !== 'system'), [messages])
  const { all, asks, working, ended } = useMemo(() => {
    const all = (tickets.data?.tickets ?? []).filter(t => t.conversationId === id)
    const mine = all.filter(t => t.stage !== 'ended')
    const asks = mine.filter(needsOwner)
    const working = mine.filter(t => t.stage === 'working' || t.stage === 'queued')
    const ended = all.filter(t => t.stage === 'ended').sort((a, b) => (b.ended?.at ?? 0) - (a.ended?.at ?? 0))[0]
    return { all, asks, working, ended }
  }, [tickets.data?.tickets, id])
  const connScopes = useConnection().scopes
  const canWriteTasks = canWriteTaskScopes(connScopes)
  const askGroups = useMemo(() => groupOwnerAsks(asks), [asks])
  const deferAsk = async (ticketId: string) => {
    if (!canWriteTaskScopes(getConnection().scopes)) return
    try {
      await api.post(`/tickets/${encodeURIComponent(ticketId)}/attention/defer`, {})
      qc.invalidateQueries({ queryKey: ['tickets'] })
      qc.invalidateQueries({ queryKey: ['ticket', ticketId] })
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e))
    }
  }
  const answerAsk = async (text: string, ticketId: string, asOption = false) => {
    if (!id || !canWriteTaskScopes(getConnection().scopes)) {
      await send(text, ticketId)
      return
    }
    setError(null)
    try {
      await api.post(`/tickets/${encodeURIComponent(ticketId)}/answer`, asOption ? { option: text } : { text })
      atBottom.current = true
      setLastSentAt(Date.now())
      void qc.invalidateQueries({ queryKey: ['tickets'] })
      void qc.invalidateQueries({ queryKey: ['ticket', ticketId] })
      void qc.invalidateQueries({ queryKey: ['messages', id] })
      void qc.invalidateQueries({ queryKey: ['conversations'] })
    } catch (e) {
      setError(e instanceof ApiError ? e.message : tx('发送失败：{0}', (e as Error).message))
    }
  }
  const renderedSurfaceIds = useMemo(
    () =>
      new Set(
        messages
          .map(m => (m.surface ?? (m.meta?.surface as NuonuoSurface | undefined))?.surfaceId)
          .filter((s): s is string => Boolean(s)),
      ),
    [messages],
  )
  // One secure credential card per `crq_*`: the first message carrying it renders the card, and NeedsYou skips it.
  const credentialByMessage = useMemo(() => {
    const seen = new Set<string>()
    const byMessage = new Map<string, CredentialRequestView>()
    for (const m of messages) {
      const r = m.credentialRequest
      if (!r || seen.has(r.id)) continue
      seen.add(r.id)
      byMessage.set(m.id, r)
    }
    return byMessage
  }, [messages])
  const renderedCredentialIds = useMemo(
    () => new Set([...credentialByMessage.values()].map(r => r.id)),
    [credentialByMessage],
  )
  const last = said.at(-1)
  const [deliveryTick, setDeliveryTick] = useState(0)
  const deliveryState = useMemo(() => computeAwaitingDelivery(all, messages), [all, messages, deliveryTick])
  const awaitingDelivery = deliveryState.awaiting
  useEffect(() => {
    if (deliveryState.expiresAt === null) return
    const waitMs = Math.max(50, deliveryState.expiresAt - Date.now() + 50)
    const timer = setTimeout(() => setDeliveryTick(n => n + 1), waitMs)
    return () => clearTimeout(timer)
  }, [deliveryState.expiresAt])
  workingRef.current = working.length > 0
  awaitingDeliveryRef.current = awaitingDelivery
  const thinking = routerBusy && (last?.role === 'user' || awaitingDelivery)
  // While it works, only the typing bubble shows (never a status line or partial streaming bubble).
  const busy = thinking || working.length > 0

  // Follows new messages while you are at the bottom; if you scrolled up to read, a 新消息 button appears instead.
  const atBottom = useRef(true)
  const [behind, setBehind] = useState(false)
  const toBottom = (smooth?: boolean) => { atBottom.current = true; const el = scrollRef.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' }); setBehind(false) }
  const toBottomRef = useRef(toBottom)
  toBottomRef.current = toBottom
  useLayoutEffect(() => {
    if (prependAnchorRef.current) return
    if (atBottom.current || last?.role === 'user') toBottom()
    else setBehind(true)
  }, [messages.length, last?.id, last?.content.length, busy, asks.length])
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current
    if (!anchor) return
    prependAnchorRef.current = null
    const el = scrollRef.current
    if (!el) return
    const delta = el.scrollHeight - anchor.scrollHeight
    if (delta > 0) {
      el.scrollTop = anchor.scrollTop + delta
      atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    }
  }, [msgWindow.startIndex])
  useEffect(() => { prependAnchorRef.current = null; atBottom.current = true; toBottom() }, [id])
  const onScroll = () => { const el = scrollRef.current; if (!el) return; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; if (atBottom.current) setBehind(false) }

  const capturePrependAnchor = () => {
    const el = scrollRef.current
    if (el) prependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
  }
  const loadEarlier = () => {
    capturePrependAnchor()
    setWindowState({ id, limit: visibleLimit + LOAD_MORE_STEP })
  }
  const expandAllMessages = () => {
    capturePrependAnchor()
    setWindowState({ id, limit: Number.POSITIVE_INFINITY })
  }

  const filesRef = useRef(files)
  filesRef.current = files
  useEffect(() => () => {
    for (const f of filesRef.current) if (f.preview) URL.revokeObjectURL(f.preview)
  }, [])

  async function send(content: string, replyTo?: string) {
    setError(null)
    if (files.some(f => !f.upload && !f.error)) { setError(tx('附件仍在上传，完成后可发送')); return }
    const attachments = files.filter(f => f.upload).map(f => f.upload!.id)
    const payload = {
      content,
      ...(replyTo ? { replyTo } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(quote ? { quote: quote.id } : {}),
    }
    if (!id) {
      try {
        const { conversation } = await api.post<{ conversation: Conversation }>('/conversations')
        const { message } = await api.post<{ message: Message }>(`/conversations/${conversation.id}/messages`, payload)
        for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview)
        setFiles([]); setQuote(null)
        qc.setQueryData<{ conversation: Conversation; messages: Message[] }>(['messages', conversation.id], {
          conversation,
          messages: [message],
        })
        qc.invalidateQueries({ queryKey: ['conversations'] })
      if (replyTo) {
        void qc.invalidateQueries({ queryKey: ['tickets'] })
        void qc.invalidateQueries({ queryKey: ['ticket', replyTo] })
      }
        go(`/c/${conversation.id}`)
      } catch (e) {
        setError(e instanceof ApiError ? e.message : tx('发送失败：{0}', (e as Error).message))
      }
      return
    }
    try {
      const { message } = await api.post<{ message: Message }>(`/conversations/${id}/messages`, payload)
      for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview)
      setFiles([]); setQuote(null)
      atBottom.current = true
      setLastSentAt(Date.now())
      const key = ['messages', id] as const
      const existing = qc.getQueryData<{ conversation: Conversation; messages: Message[] }>(key)
      if (existing) {
        if (!existing.messages.some(m => m.id === message.id)) {
          qc.setQueryData<{ conversation: Conversation; messages: Message[] }>(key, { ...existing, messages: [...existing.messages, message] })
        }
      } else {
        void qc.cancelQueries({ queryKey: key }).finally(() => qc.invalidateQueries({ queryKey: key }))
      }
      qc.invalidateQueries({ queryKey: ['conversations'] })
      if (replyTo) {
        void qc.invalidateQueries({ queryKey: ['tickets'] })
        void qc.invalidateQueries({ queryKey: ['ticket', replyTo] })
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : tx('发送失败：{0}', (e as Error).message))
    }
  }

  /** + 添加文件, a drop on the chat or a paste: each file uploads at once and waits in the input bar as a chip. */
  function addFiles(list: FileList | File[]) {
    for (const file of Array.from(list).slice(0, 20)) {
      const key = `${file.name}-${file.size}-${Math.random()}`
      const preview = /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? URL.createObjectURL(file) : undefined
      setFiles(v => [...v, { key, name: file.name, mime: file.type, size: file.size, ...(preview ? { preview } : {}) }])
      if (file.size > 50 * 1024 * 1024) { setFiles(v => v.map(f => f.key === key ? { ...f, error: tx('超过 50MB') } : f)); continue }
      upload(file, id).then(u => setFiles(v => v.map(f => f.key === key ? { ...f, upload: u } : f)), e => setFiles(v => v.map(f => f.key === key ? { ...f, error: (e as Error).message } : f)))
    }
    requestAnimationFrame(() => composerRef.current?.focus())
  }
  function removeFile(key: string) {
    const f = files.find(x => x.key === key)
    if (f?.preview) URL.revokeObjectURL(f.preview)
    if (f?.upload) void api.del(`/uploads/${f.upload.id}`).catch(() => {})
    setFiles(v => v.filter(x => x.key !== key))
  }
  const refresh = () => qc.invalidateQueries({ queryKey: ['messages', id] })
  async function act(path: string, body?: unknown) {
    setError(null)
    try { await api.post(path, body); await refresh() } catch (e) { setError((e as Error).message) }
  }
  const actRef = useRef(act)
  actRef.current = act
  async function compact() {
    if (!id) return
    setError(null)
    try {
      const r = await api.post<{ compacted: boolean; note?: string }>(`/conversations/${id}/compact`)
      if (!r.compacted) { setNote(r.note ?? tx('消息较少，无需整理')); setTimeout(() => setNote(null), 2_500) }
      await refresh()
    } catch (e) { setError((e as Error).message) }
  }
  const recalled = useRef(new Map<string, string>())

  const onMessageAction = useCallback((action: MessageAction, m: Message) => {
    if (action === 'quote') {
      setQuote(m)
      composerRef.current?.focus()
    } else if (action === 'edit') {
      setEditing(m.id)
    } else if (action === 'recall') {
      recalled.current.set(m.id, m.content)
      void actRef.current(`/messages/${m.id}/recall`)
    } else if (action === 'regenerate') {
      void actRef.current(`/messages/${m.id}/regenerate`)
    } else if (action === 'reedit') {
      const t = recalled.current.get(m.id)
      if (t) composerRef.current?.setDraft(t, true)
    }
  }, [])
  const onCancelEdit = useCallback(() => setEditing(null), [])
  const onSaveEdit = useCallback((m: Message, content: string) => {
    setEditing(null)
    void actRef.current(`/messages/${m.id}/edit`, { content })
  }, [])
  const onBubbleStep = useCallback(() => {
    if (atBottom.current) toBottomRef.current(true)
  }, [])

  // ⌘F finds in this conversation. Keyboard-opened, so it appears without animation.
  useEffect(() => {
    if (!id) return
    const openFind = () => {
      if (hiddenCountRef.current > 0) {
        const el = scrollRef.current
        if (el) prependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
        setWindowState({ id, limit: Number.POSITIVE_INFINITY })
      }
      setFinding(true)
    }
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); openFind() } }
    addEventListener('keydown', onKey)
    addEventListener(FIND_EVENT, openFind)
    return () => { removeEventListener('keydown', onKey); removeEventListener(FIND_EVENT, openFind) }
  }, [id])

  // Seen: mark the conversation read while it is on screen, including when returning from a background tab.
  useEffect(() => {
    if (!id) return
    const markRead = () => {
      if (document.visibilityState !== 'visible') return
      if ((current?.unread ?? 0) > 0 || messages.length) {
        void api.post(`/conversations/${id}/read`).then(() => qc.invalidateQueries({ queryKey: ['conversations'] })).catch(() => {})
      }
    }
    markRead()
    document.addEventListener('visibilitychange', markRead)
    return () => document.removeEventListener('visibilitychange', markRead)
  }, [id, messages.length, current?.unread, qc])

  useEffect(() => {
    if (!main) return
    const take = () => {
      if (pendingPrefill == null) return
      const t = pendingPrefill
      pendingPrefill = undefined
      composerRef.current?.setDraft(t, true)
    }
    take()
    addEventListener('sa-prefill', take)
    return () => removeEventListener('sa-prefill', take)
  }, [main])

  const empty = !id || (thread.isSuccess && said.length === 0)
  const sideStatus = asks.length ? tx('待确认') : working.length ? tx('进行中') : ended?.ended ? tx('{0}.{1} 已完成', new Date(ended.ended.at).getMonth() + 1, new Date(ended.ended.at).getDate()) : ''
  const artifactsQuery = useQuery({ queryKey: ['artifacts'], queryFn: () => api.get<{ artifacts: Artifact[] }>('/artifacts'), enabled: Boolean(id) && !main })
  const made = useMemo(() => (artifactsQuery.data?.artifacts ?? []).filter(a => a.conversationId === id).length, [artifactsQuery.data?.artifacts, id])
  const external = current && current.source !== 'webchat'

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files')
  const { leftOpen } = usePanes()
  return <div className="relative flex h-full flex-col"
    onDragEnter={e => { if (hasFiles(e) && !noRouter) { e.preventDefault(); setDragging(true) } }}
    onDragOver={e => { if (hasFiles(e) && !noRouter) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' } }}
    onDragLeave={e => { if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false) }}
    onDrop={e => { if (!hasFiles(e)) return; e.preventDefault(); setDragging(false); if (!noRouter) addFiles(e.dataTransfer.files) }}>
    {dragging && <div className="anim-fade pointer-events-none absolute inset-2 z-30 flex flex-col items-center justify-center gap-2 rounded-[28px] border-2 border-dashed border-accent bg-accent-soft/80 text-sm font-medium text-accent">
      <UploadIcon size={22} />{tx('松开即可发送给{0}', persona.name)}</div>}
    {main && <div className="chat-column px-3.5 pt-1 pb-1 sm:px-6 lg:px-8 max-md:hidden">
      <div className="flex h-11 items-center gap-3 pb-1">
        <button
          type="button"
          onClick={() => togglePane('left')}
          aria-expanded={leftOpen}
          className="press flex h-8 items-center gap-1.5 rounded-full border border-[var(--ceramic-border)] bg-card/90 px-3.5 text-[14px] font-semibold text-fg shadow-2xs transition-colors hover:bg-card"
        >
          <span>{tx('主聊')}</span>
          <ChevronDown size={14} className={cx('text-muted transition-transform duration-150', leftOpen && 'rotate-180')} />
        </button>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => go('/new')}
          className="press flex h-8 shrink-0 items-center gap-1 rounded-full border border-[var(--ceramic-border)] bg-card/90 px-3.5 text-xs font-medium text-fg shadow-2xs transition-colors hover:bg-card"
        >
          <Plus size={13} />{tx('新侧聊')}
        </button>
      </div>
    </div>}
    {!main && thread.data && <div className="chat-column px-3.5 pt-1 pb-1 sm:px-6 lg:px-8">
      <div className="flex h-11 items-center gap-2 pb-1">
        <button onClick={() => go('/')} aria-label={tx('回主聊')} title={tx('回主聊')} className="press flex size-8 shrink-0 items-center justify-center rounded-full text-muted hover:bg-card/80 hover:text-fg md:-ml-1.5"><ChevronLeft size={18} /></button>
        {external && <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-card text-muted shadow-2xs"><SourceIcon source={current!.source} size={13} /></span>}
        <h1 className="min-w-0 shrink truncate font-display text-[15px] font-semibold">{title}</h1>
        <span className="min-w-0 flex-1 truncate text-xs text-faint">{external ? <SourceName source={current!.source} /> : [tx('侧聊'), sideStatus].filter(Boolean).join(' · ')}</span>
        {safeExternalUrl(current?.meta.url) ? <a href={safeExternalUrl(current?.meta.url)!} target="_blank" rel="noopener noreferrer" className="press flex shrink-0 items-center gap-1 rounded-full border border-line bg-card/90 px-3 py-1 text-xs text-muted hover:text-fg"> {tx('在')} <SourceName source={current!.source} /> {tx('打开')} <ExternalLink size={12} /></a>
          : !external && made > 0 && <a href="#/library" className="shrink-0 text-xs text-muted hover:text-fg">{tx('{0} 个文件 ›', made)}</a>}
      </div>
    </div>}
    {noRouter && !(main && empty && onboarding.step) && <div className="chat-column mt-4 px-3.5 sm:px-6 lg:px-8"><div className="anim-rise flex items-center gap-3 rounded-2xl bg-sunken px-4 py-3 text-sm">
      <AlertTriangle size={16} className="shrink-0 text-warn" />
      <span className="flex-1">{tx('未配置模型')}</span>
      <a className="press shrink-0 rounded-full bg-ink px-3 py-1.5 text-xs font-medium text-ink-fg" href="#/settings/providers">{tx('去设置')}</a>
    </div></div>}
    <div className="relative min-h-0 flex-1">
    {finding && <FindBar root={scrollRef} deps={msgWindow.visible.length} onClose={() => setFinding(false)} />}
    <div ref={scrollRef} data-chat-scroll onScroll={onScroll} className="h-full overflow-y-auto">
      {main && empty && onboarding.step ? <Onboarding step={onboarding.step} next={onboarding.next} /> : empty ? <Welcome onSend={t => void send(t)} disabled={Boolean(noRouter)} main={Boolean(main)} /> :
        <div className="chat-column px-3.5 pt-5 pb-5 sm:px-6 lg:px-8">
          {msgWindow.hiddenCount > 0 && <div className="mb-3 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={loadEarlier}
              className="press flex h-8 items-center gap-1.5 rounded-full border border-[var(--ceramic-border)] bg-card/90 px-3.5 text-xs font-medium text-muted shadow-2xs transition-colors hover:bg-card hover:text-fg"
            >
              {tx('查看更早的 {0} 条消息', Math.min(msgWindow.hiddenCount, LOAD_MORE_STEP))}
            </button>
            {msgWindow.hiddenCount > LOAD_MORE_STEP && <button
              type="button"
              onClick={expandAllMessages}
              className="press flex h-8 items-center rounded-full border border-line/80 bg-panel/80 px-3 text-xs text-faint transition-colors hover:border-faint hover:text-fg"
            >
              {tx('展开全部（还有 {0} 条）', msgWindow.hiddenCount)}
            </button>}
          </div>}
          {msgWindow.visible.map((m, i) => {
            const absIdx = msgWindow.startIndex + i
            const prev = absIdx > 0 ? messages[absIdx - 1] : undefined
            return <MessageRow
              key={m.id}
              m={m}
              credentialRequest={credentialByMessage.get(m.id) ?? null}
              prevCreatedAt={prev?.createdAt}
              prevRole={prev?.role}
              name={persona.name}
              isEditing={editing === m.id}
              fresh={m.createdAt > mountedAt}
              canReedit={recalled.current.has(m.id)}
              onAction={onMessageAction}
              onCancelEdit={onCancelEdit}
              onSaveEdit={onSaveEdit}
              onBubbleStep={onBubbleStep}
            />
          })}
          {busy && <div className="mt-4"><Bubble fresh><Typing /></Bubble></div>}
          {learned.map(l => <div key={l.id} className="anim-rise mt-2"><LearnedNote l={l} name={persona.name} onUndone={() => setLearned(v => v.filter(x => x.id !== l.id))} /></div>)}
          {askGroups.priority.map(t => {
            const hideSurface = Boolean(t.attention?.surface && renderedSurfaceIds.has(t.attention.surface.surfaceId))
            return <div key={t.id} className="anim-rise mt-2 max-w-[min(100%,580px)]"><NeedsYou t={t} hideSurface={hideSurface} hideCredentialIds={renderedCredentialIds} onLearned={l => setLearned(v => [...v, l])} onAnswer={(text, ticketId) => void answerAsk(text, ticketId, true)} onEdit={v => composerRef.current?.setDraft(v, true)} /></div>
          })}
          {askGroups.questions.length > 0 && <div className="anim-rise mt-2 max-w-[min(100%,580px)]">
            <GroupedQuestions tickets={askGroups.questions} renderedSurfaceIds={renderedSurfaceIds} onAnswer={(text, ticketId, asOption) => void answerAsk(text, ticketId, asOption)} {...(canWriteTasks ? { onDefer: deferAsk } : {})} onEdit={v => composerRef.current?.setDraft(v, true)} />
          </div>}
          {askGroups.deferred.length > 0 && <div className="anim-rise mt-2 max-w-[min(100%,580px)] rounded-2xl bg-sunken/70 px-4 py-2.5 text-xs text-muted">
            <button type="button" onClick={() => setShowDeferred(v => !v)} className="press hover:text-fg">{tx('已稍后处理 {0} 项，活动栏里仍可查看', askGroups.deferred.length)} · {showDeferred ? tx('收起') : tx('显示')}</button>
            {showDeferred && <div className="mt-2"><GroupedQuestions tickets={askGroups.deferred} renderedSurfaceIds={renderedSurfaceIds} onAnswer={(text, ticketId, asOption) => void answerAsk(text, ticketId, asOption)} onEdit={v => composerRef.current?.setDraft(v, true)} /></div>}
          </div>}
        </div>}
    </div>
    {behind && <button onClick={() => toBottom(true)} className="anim-pop press absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-ink px-3.5 py-1.5 text-xs font-medium text-ink-fg shadow-lg"><ArrowDown size={13} />{tx('新消息')}</button>}
    </div>
    {error && <div className="chat-column px-3.5 sm:px-6 lg:px-8"><div className="anim-rise rounded-2xl bg-danger/10 px-4 py-2.5 text-sm text-danger">{error}</div></div>}
    {note && <div className="chat-column px-3.5 sm:px-6 lg:px-8"><div className="anim-rise rounded-2xl bg-sunken px-4 py-2.5 text-sm text-muted">{note}</div></div>}
    <Composer ref={composerRef} onSend={value => send(value)} disabled={Boolean(noRouter)} placeholder={files.length ? tx('添加补充说明…') : tx('输入消息…')}
      files={files} onFiles={addFiles} onRemoveFile={removeFile} onCompact={id && said.length ? () => void compact() : undefined}
      top={quote ? <QuoteBar m={quote} name={persona.name} onClear={() => setQuote(null)} /> : undefined} />
  </div>
}

const TYPING: [number, number][][] = [[[0, 0]], [[1, 0]], [[2, 0]], []]
/** The typing bubble's three dots light up in turn. */
function Typing() {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches
  return <div role="status" aria-label={tx('正在输入')} className="flex h-[18px] items-center">
    <MotionGrid gridSize={[3, 1]} frames={TYPING} duration={220} animate={!still} className="gap-1"><MotionGridCells className="typing-cell" /></MotionGrid>
  </div>
}

/** "今天 14:02" over a message that follows a pause; "· 糯糯先开口" when it spoke first. */
function When({ m, prevCreatedAt, name }: { m: Message; prevCreatedAt?: number | undefined; name: string }) {
  if (prevCreatedAt !== undefined && m.createdAt - prevCreatedAt < 15 * 60_000) return null
  const d = new Date(m.createdAt), now = new Date()
  const time = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  const days = Math.round((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000)
  const date = days === 0 ? tx('今天') : days === 1 ? tx('昨天') : d.getFullYear() === now.getFullYear() ? tx('{0} 月 {1} 日', d.getMonth() + 1, d.getDate()) : d.toLocaleDateString(locale)
  const first = prevCreatedAt !== undefined && m.role === 'assistant' && !m.meta.source
  return <div className="pt-2 pb-3 text-center text-[11px] text-faint tabular-nums">{date} {time}{first && tx(' · 由{0}发起', name)}</div>
}

const FIRST: [LucideIcon, string][] = [[Tag, tx('帮我盯一个东西的价格')], [Bell, tx('每周五提醒我写周报')], [Plane, tx('帮我规划一次旅行')]]
const SIDE: [LucideIcon, string][] = [[Plane, tx('规划一次旅行')], [FileText, tx('写一份报告')], [Scale, tx('比较几款降噪耳机')]]

/**
 * An empty conversation (Figma v6, 20c). The main chat's first open: 糯糯 hops in, its hello writes itself in one
 * character at a time, three suggestions fade in after; pressing one sends it. A new side chat gets the same, quieter.
 */
function Welcome({ onSend, disabled, main }: { onSend(text: string): void; disabled: boolean; main: boolean }) {
  const persona = usePersona()
  return <div className="flex min-h-full flex-col items-center justify-center px-4 py-10 text-center md:px-6">
    <Avatar persona={persona} size={main ? 96 : 76} mood="idle" track className="welcome-hop text-fg" />
    <h2 className="mt-5 font-display text-[clamp(26px,4vw,32px)] leading-tight font-semibold">
      <SplittingText type="chars" text={main ? tx('欢迎使用{0}', persona.name) : tx('新侧聊')} stagger={0.06} delay={250}
        initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease: [0.23, 1, 0.32, 1] }} />
    </h2>
    <div className="mt-7 flex max-w-xl flex-wrap justify-center gap-2.5">
      {(main ? FIRST : SIDE).map(([Icon, t], i) => <button key={t} disabled={disabled} onClick={() => onSend(t)} style={{ animationDelay: `${800 + i * 90}ms` }}
        className="feed-in press flex items-center gap-2 rounded-full border border-[var(--ceramic-border)] bg-card/92 px-4 py-2 text-sm hover:bg-card disabled:opacity-50">
        <Icon size={15} className="text-muted" />{t}</button>)}
    </div>
  </div>
}


/** 糯糯's messages: crisp porcelain pillows floating directly on the daylight sky. */
function Bubble({ fresh, aside, children }: { fresh?: boolean; aside?: React.ReactNode; children: React.ReactNode }) {
  return <div className={cx('flex items-center gap-2', fresh && 'anim-rise')}>
    <div className="selectable min-w-0 max-w-[88%] rounded-[22px] bg-bubble px-4 py-2.5 shadow-[var(--shadow-bubble)] sm:max-w-[82%]">{children}</div>
    {aside}
  </div>
}

type MessageAction = 'quote' | 'edit' | 'recall' | 'regenerate' | 'reedit'
const RECALL_MS = 10 * 60_000
/** Remembers multi-bubble assistant messages that have already appeared or finished their staggered typing sequence so re-renders never replay the animation. */
const staggeredDoneIds = new Set<string>()
const isReducedMotion = () =>
  (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) ||
  getPrefs().reduceMotion

function sameUploads(a?: Upload[], b?: Upload[]): boolean {
  if (a === b) return true
  const al = a?.length ?? 0
  const bl = b?.length ?? 0
  if (al !== bl) return false
  for (let i = 0; i < al; i++) {
    if (a![i]!.id !== b![i]!.id) return false
  }
  return true
}

function sameStringArray(a?: string[], b?: string[]): boolean {
  if (a === b) return true
  const al = a?.length ?? 0
  const bl = b?.length ?? 0
  if (al !== bl) return false
  for (let i = 0; i < al; i++) {
    if (a![i] !== b![i]) return false
  }
  return true
}

function sameCredentialRequest(a?: CredentialRequestView | null, b?: CredentialRequestView | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.id === b.id && a.status === b.status && a.resolvedSummary === b.resolvedSummary &&
    a.grantScope === b.grantScope && a.canSubmit === b.canSubmit && a.accountPreset === b.accountPreset
}

function sameMessageRender(a: Message, b: Message): boolean {
  if (a === b) return true
  if (a.id !== b.id || a.role !== b.role || a.content !== b.content || a.createdAt !== b.createdAt) return false
  if (a.surface !== b.surface || a.meta?.surface !== b.meta?.surface) return false
  if (!sameCredentialRequest(a.credentialRequest, b.credentialRequest)) return false
  if (!sameUploads(a.attachments, b.attachments)) return false
  const am = a.meta ?? {}
  const bm = b.meta ?? {}
  if (am === bm) return true
  return (
    am.tapback === bm.tapback &&
    am.recalled === bm.recalled &&
    am.source === bm.source &&
    am.actor === bm.actor &&
    am.human === bm.human &&
    am.url === bm.url &&
    am.error === bm.error &&
    am.via === bm.via &&
    am.delivery === bm.delivery &&
    am.deliveryError === bm.deliveryError &&
    am.summary === bm.summary &&
    am.count === bm.count &&
    am.quote?.messageId === bm.quote?.messageId &&
    am.quote?.text === bm.quote?.text &&
    am.card?.type === bm.card?.type &&
    am.card?.app === bm.card?.app &&
    am.followup?.version === bm.followup?.version &&
    am.followup?.status === bm.followup?.status &&
    am.followup?.kind === bm.followup?.kind &&
    am.followup?.expired === bm.followup?.expired &&
    am.followup?.lastVerifiedAt === bm.followup?.lastVerifiedAt &&
    am.followup?.detail === bm.followup?.detail &&
    am.followup?.dueAt === bm.followup?.dueAt &&
    am.followup?.timezone === bm.followup?.timezone &&
    am.followup?.outcomeReason === bm.followup?.outcomeReason &&
    am.open?.route === bm.open?.route &&
    am.open?.label === bm.open?.label &&
    sameStringArray(am.bubbles, bm.bubbles) &&
    sameUploads(am.attachments as Upload[] | undefined, bm.attachments as Upload[] | undefined)
  )
}

interface MessageRowProps {
  m: Message
  credentialRequest?: CredentialRequestView | null
  prevCreatedAt?: number | undefined
  prevRole?: Message['role'] | undefined
  name: string
  isEditing: boolean
  fresh: boolean
  canReedit: boolean
  onAction(action: MessageAction, m: Message): void
  onCancelEdit(): void
  onSaveEdit(m: Message, content: string): void
  onBubbleStep(): void
}

const MessageRow = memo(function MessageRow({
  m,
  credentialRequest,
  prevCreatedAt,
  prevRole,
  name,
  isEditing,
  fresh,
  canReedit,
  onAction,
  onCancelEdit,
  onSaveEdit,
  onBubbleStep,
}: MessageRowProps) {
  if (m.role === 'system') return <Compacted m={m} />
  const tapback = m.role !== 'user' || (m.meta.source && m.meta.source !== 'webchat') ? undefined : m.meta.tapback
  return <div className={cx(prevRole !== undefined && (prevRole === m.role ? 'mt-2' : 'mt-6'))}>
    <When m={m} prevCreatedAt={prevCreatedAt} name={name} />
    {isEditing
      ? <EditBox m={m} onCancel={onCancelEdit} onSave={content => onSaveEdit(m, content)} />
      : <Item m={m} credentialRequest={credentialRequest} fresh={fresh} name={name} tapback={tapback} canReedit={canReedit} onAction={onAction} onBubbleStep={onBubbleStep} />}
  </div>
}, (a, b) => (
  a.prevCreatedAt === b.prevCreatedAt &&
  a.prevRole === b.prevRole &&
  a.name === b.name &&
  a.isEditing === b.isEditing &&
  a.fresh === b.fresh &&
  a.canReedit === b.canReedit &&
  sameCredentialRequest(a.credentialRequest, b.credentialRequest) &&
  a.onAction === b.onAction &&
  a.onCancelEdit === b.onCancelEdit &&
  a.onSaveEdit === b.onSaveEdit &&
  a.onBubbleStep === b.onBubbleStep &&
  sameMessageRender(a.m, b.m)
))

function Item({ m, credentialRequest, fresh, tapback, name, canReedit, onAction, onBubbleStep }: { m: Message; credentialRequest?: CredentialRequestView | null; fresh: boolean; tapback?: string | undefined; name: string; canReedit: boolean; onAction(action: MessageAction, m: Message): void; onBubbleStep?: (() => void) | undefined }) {
  const bubbles = m.role === 'assistant' && Array.isArray(m.meta.bubbles)
    ? m.meta.bubbles.filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
    : []
  const [visibleCount, setVisibleCount] = useState(() => {
    if (!fresh || bubbles.length <= 1 || isReducedMotion() || staggeredDoneIds.has(m.id)) {
      if (bubbles.length > 1) staggeredDoneIds.add(m.id)
      return Math.max(1, bubbles.length)
    }
    return 1
  })
  useEffect(() => {
    if (bubbles.length <= 1) return
    if (!fresh || isReducedMotion() || staggeredDoneIds.has(m.id)) {
      staggeredDoneIds.add(m.id)
      if (visibleCount < bubbles.length) setVisibleCount(bubbles.length)
      return
    }
    if (visibleCount >= bubbles.length) {
      staggeredDoneIds.add(m.id)
      return
    }
    const delayMs = Math.min(780, Math.max(320, Array.from(bubbles[visibleCount]!).length * 38))
    const timer = setTimeout(() => {
      setVisibleCount(c => {
        const next = Math.min(bubbles.length, c + 1)
        if (next >= bubbles.length) staggeredDoneIds.add(m.id)
        return next
      })
    }, delayMs)
    return () => clearTimeout(timer)
  }, [m.id, fresh, bubbles.length, visibleCount])
  useLayoutEffect(() => {
    if (bubbles.length > 1 && visibleCount > 1 && fresh && !isReducedMotion()) onBubbleStep?.()
  }, [visibleCount, bubbles.length, fresh])

  const external = m.role === 'user' && m.meta.source && m.meta.source !== 'webchat'
  // A routine firing is the owner's own standing request: a quiet line, not a message from someone.
  if (external && m.meta.source === 'cron') return <div className={cx('flex items-center justify-center gap-1.5 py-2.5 text-xs text-faint', fresh && 'anim-fade')}>
    <AlarmClock size={12} />{m.content.split('\n')[0]!.replace(/^⏰\s*/, '').replace(/（.*?）：?$/, '')}
  </div>
  if (external) return <div className={cx('flex gap-2.5', fresh && 'anim-rise')}>
    <div className="mt-0.5 flex size-[30px] shrink-0 items-center justify-center rounded-xl bg-sunken text-muted"><SourceIcon source={m.meta.source} size={14} /></div>
    <div className="min-w-0 flex-1 rounded-[22px] rounded-tl-md bg-card px-4 py-2.5">
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
        <span className="font-medium text-fg">{m.meta.source === 'cron' ? tx('定时任务') : m.meta.actor}</span>
        {m.meta.human === false && <span className="rounded-full bg-sunken px-1.5 text-[10px]">bot</span>}
        <span className="text-faint tabular-nums">{new Date(m.createdAt).toLocaleString()}</span>
        {safeExternalUrl(m.meta.url) && <a href={safeExternalUrl(m.meta.url)!} target="_blank" rel="noopener noreferrer" className="text-accent" aria-label={tx('打开原文')}><ExternalLink size={12} /></a>}
      </div>
      <MemoMarkdown content={m.content} className="prose-chat text-sm" />
    </div>
  </div>
  if (m.role === 'user' && m.meta.recalled) return <div className="anim-fade py-1 text-center text-xs text-faint"> {tx('你撤回了一条消息')}{canReedit && <> · <button onClick={() => onAction('reedit', m)} className="text-muted hover:text-fg">{tx('重新编辑')}</button></>}
  </div>
  const msgFiles = m.attachments?.length ? m.attachments : (m.meta.attachments ?? [])
  if (m.role === 'user') return <div className={cx('msg flex flex-col items-end', fresh && 'anim-send')}>
    {msgFiles.length > 0 && <SentFiles files={msgFiles} align="end" />}
    {(m.content || m.meta.quote) && <div className="flex items-center justify-end gap-2 self-stretch">
      <MsgActions m={m} onAction={onAction} />
      <div className="relative max-w-[88%] sm:max-w-[82%]">
        <div className="selectable rounded-[22px] bg-ink px-4 py-2.5 text-[15px] whitespace-pre-wrap text-ink-fg shadow-xs">
          {m.meta.quote && <QuoteInBubble quote={m.meta.quote} name={name} />}{m.content}</div>
        {tapback && <Tapback key={tapback} emoji={tapback} />}
      </div>
    </div>}
  </div>
  if (m.meta?.followup) return <div className={cx('msg', fresh && 'anim-rise')}><FollowupCard m={m} /></div>
  const surface = m.surface ?? (m.meta?.surface as NuonuoSurface | undefined)
  return <div className="msg space-y-1.5">
    {m.content.trim().length > 0 && (bubbles.length > 1 ? <div className="space-y-1.5">
      {bubbles.slice(0, visibleCount).map((b, idx) => <Bubble key={idx} fresh={fresh} aside={visibleCount >= bubbles.length && idx === bubbles.length - 1 ? <MsgActions m={m} onAction={onAction} /> : undefined}><MemoMarkdown content={b} className="prose-chat text-[15px]" /></Bubble>)}
      {visibleCount < bubbles.length && <div className="mt-1.5"><Bubble><Typing /></Bubble></div>}
    </div> : <Bubble fresh={fresh} aside={<MsgActions m={m} onAction={onAction} />}><MemoMarkdown content={m.content} className="prose-chat text-[15px]" /></Bubble>)}
    {msgFiles.length > 0 && <div className={cx(fresh && 'anim-rise')}><SentFiles files={msgFiles} align="start" /></div>}
    {surface && <div className={cx(fresh && 'anim-rise')}><SurfaceView surface={surface} /></div>}
    {credentialRequest && <div className={cx(fresh && 'anim-rise')}><CredentialRequestCard request={credentialRequest} /></div>}
    {m.meta.card?.type === 'mac_permission' && <div className={cx(fresh && 'anim-rise')}><ChatCard card={m.meta.card} /></div>}
    {m.meta.open && <OpenChip open={m.meta.open} />}
    {m.meta.error && <div className="flex items-center gap-1 text-xs text-danger"><AlertTriangle size={12} />{m.meta.error}</div>}
    {m.meta.via && <div className="flex items-center gap-1 text-[11px] text-faint">
      <SourceIcon source={m.meta.via} size={11} />
      {m.meta.delivery === 'sent' ? <>{tx('已发到')} <SourceName source={m.meta.via} />{safeExternalUrl(m.meta.url) && <a href={safeExternalUrl(m.meta.url)!} target="_blank" rel="noopener noreferrer" className="text-accent" aria-label={tx('打开')}><ArrowUpRight size={11} /></a>}</>
        : m.meta.delivery === 'pending' ? tx('发送中…')
        : <span className="text-danger">{m.meta.delivery === 'dropped' ? tx('发送失败') : tx('发送失败，稍后重试')}{m.meta.deliveryError ? `：${m.meta.deliveryError}` : ''}</span>}
    </div>}
  </div>
}

const TAPBACK_LABEL: Record<string, string> = { '👌': tx('收到'), '👀': tx('在看'), '😂': tx('哈哈'), '❤️': tx('谢谢'), '👍': tx('好') }
const PAGE_OPENED = Date.now()
/** 糯糯's reaction, chosen by the model, sitting on the bottom-right corner (the end) of the owner's bubble. It zooms in, with a small burst when it lands live. */
function Tapback({ emoji }: { emoji: string }) {
  const [live] = useState(() => Date.now() - PAGE_OPENED > 1500)
  return <Particles key={emoji} animate={live} style={{ position: 'absolute' }} className="-right-2 -bottom-3.5">
    <span title={TAPBACK_LABEL[emoji]} aria-label={TAPBACK_LABEL[emoji]}
      className="tapback relative flex h-7 min-w-9 items-center justify-center rounded-full border-2 border-bg bg-bubble px-1.5 text-[14px] leading-none select-none">{emoji}</span>
    {live && <ParticlesEffect count={7} radius={24} spread={360} duration={0.7} sideOffset={-14} className="size-1.5 rounded-full bg-accent" />}
  </Particles>
}

/**
 * Beside a message on hover (Figma section 25, B): the owner's own can be edited or taken back for ten minutes; any
 * message can be answered (quoted) or copied; 糯糯's can be answered again.
 */
function MsgActions({ m, onAction }: { m: Message; onAction(action: MessageAction, m: Message): void }) {
  const [copied, setCopied] = useState(false)
  const copy = () => { void navigator.clipboard?.writeText(m.content).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200) }) }
  const mine = m.role === 'user' && (!m.meta.source || m.meta.source === 'webchat')
  const recent = mine && Date.now() - m.createdAt < RECALL_MS
  const btn = (label: string, icon: React.ReactNode, run: () => void) => <button onClick={run} aria-label={label} title={label}
    className="press flex size-6 items-center justify-center rounded-md hover:bg-sunken hover:text-fg">{icon}</button>
  const time = <span className="px-0.5 tabular-nums">{new Date(m.createdAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</span>
  return <div className="msg-actions flex h-6 shrink-0 items-center gap-0.5 text-[11px] text-faint">
    {mine && time}
    {recent && m.content && btn(tx('编辑'), <Pencil size={13} />, () => onAction('edit', m))}
    {btn(tx('回复这条'), <Reply size={13} />, () => onAction('quote', m))}
    {m.content && btn(tx('复制'), copied ? <Check size={13} className="text-ok" /> : <Copy size={13} />, copy)}
    {recent && btn(tx('撤回'), <Undo2 size={13} />, () => onAction('recall', m))}
    {m.role === 'assistant' && btn(tx('重新回答'), <RotateCcw size={13} />, () => onAction('regenerate', m))}
    {!mine && time}
  </div>
}

/** Editing a sent message in place: 改好了，发 takes the old one back and sends the corrected text. */
function EditBox({ m, onCancel, onSave }: { m: Message; onCancel(): void; onSave(text: string): void }) {
  const [value, setValue] = useState(m.content)
  const ref = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => { const el = ref.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 220)}px` }, [value])
  useEffect(() => { const el = ref.current; if (el) { el.focus(); el.setSelectionRange(value.length, value.length) } }, [])
  const ok = value.trim() && value.trim() !== m.content
  return <div className="ml-auto max-w-[88%] sm:max-w-[82%]">
    <div className="rounded-[20px] border-2 border-accent bg-panel px-4 pt-2.5 pb-2">
      <textarea ref={ref} value={value} onChange={e => setValue(e.target.value)} aria-label={tx('改这条消息')} rows={1}
        onKeyDown={e => { if (e.key === 'Escape') onCancel(); else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (ok) onSave(value.trim()) } }}
        className="w-full min-w-[260px] resize-none bg-transparent text-[15px] outline-none" />
      <div className="mt-1 flex justify-end gap-1.5">
        <button onClick={onCancel} className="press h-8 rounded-full border border-line px-3.5 text-[13px] hover:border-faint">{tx('取消')}</button>
        <button onClick={() => ok && onSave(value.trim())} disabled={!ok} className="press h-8 rounded-full bg-ink px-3.5 text-[13px] font-medium text-ink-fg disabled:opacity-40">{tx('保存')}</button>
      </div>
    </div>
  </div>
}

/** Conservative upper-bound single-line width estimate (px at 15px font) to skip unnecessary scrollHeight reads on short inputs. */
function estimateSingleLinePx(value: string): number {
  let width = 0
  for (let i = 0; i < value.length; i++) {
    width += value.charCodeAt(i) <= 0x7f ? 14 : 16
  }
  return width
}

/**
 * The input bar (Figma v6): one rounded line with + on the left and the mic on the right; once there is text, the mic
 * becomes the send button. Never blocks on a message in flight: the owner may type several in a row.
 * Draft state lives inside Composer so keystrokes never re-render the parent message list.
 */
function Composer({ ref, onSend, disabled, placeholder, files, onFiles, onRemoveFile, onCompact, top }: {
  ref?: React.Ref<ComposerHandle>
  onSend(text: string): void
  disabled: boolean
  placeholder: string
  files: Pending[]
  onFiles(files: FileList | File[]): void
  onRemoveFile(key: string): void
  onCompact?: (() => void) | undefined
  top?: React.ReactNode
}) {
  const prefs = usePrefs()
  const [text, setText] = useState('')
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const widthRef = useRef(0)
  const expandedRef = useRef(false)

  useImperativeHandle(ref, () => ({
    setDraft(value: string, focus = true) {
      setText(value)
      if (focus) {
        requestAnimationFrame(() => {
          const el = inputRef.current
          if (el) {
            el.focus()
            el.setSelectionRange(value.length, value.length)
          }
        })
      }
    },
    focus() {
      inputRef.current?.focus()
    },
  }), [])

  useEffect(() => {
    const el = inputRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(entries => {
      const entry = entries[0]
      if (entry) widthRef.current = entry.contentRect.width
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 设置 → 语音 → 说完自动发送: a pause of 1.5 s sends what was heard.
  const voice = useVoice(heard => setText(heard), heard => {
    if (!prefs.autoSend || !heard.trim() || disabled) return
    voice.stop(); onSend(heard.trim()); setText('')
  })
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    if (!text) {
      if (expandedRef.current || el.style.height) {
        el.style.height = ''
        expandedRef.current = false
      }
      return
    }
    const singleLineCandidate = !text.includes('\n')
    const boxWidth = widthRef.current
    if (singleLineCandidate && boxWidth > 32 && estimateSingleLinePx(text) < boxWidth - 24) {
      if (expandedRef.current || el.style.height) {
        el.style.height = ''
        expandedRef.current = false
      }
      return
    }
    if (!boxWidth) widthRef.current = el.clientWidth
    el.style.height = 'auto'
    const next = Math.min(el.scrollHeight, 200)
    if (next <= 38) {
      el.style.height = ''
      expandedRef.current = false
    } else {
      el.style.height = `${next}px`
      expandedRef.current = true
    }
  }, [text])
  const sendable = files.some(f => f.upload) && files.every(f => f.upload || f.error)
  const submit = () => {
    const value = text.trim()
    if ((!value && !sendable) || disabled) return
    voice.stop()
    onSend(value)
    setText('')
  }
  const ready = (Boolean(text.trim()) || sendable) && !disabled
  const picker = useRef<HTMLInputElement>(null)
  const prefill = (t: string) => { setText(t); requestAnimationFrame(() => { const el = inputRef.current; if (el) { el.focus(); el.setSelectionRange(t.length, t.length) } }) }
  return <div className="chat-column px-3 pt-3 pb-[max(14px,env(safe-area-inset-bottom))] sm:px-6 md:pb-6 lg:px-8">
    <input ref={picker} type="file" multiple hidden onChange={e => { if (e.target.files?.length) onFiles(e.target.files); e.target.value = '' }} />
    <div className={cx('rounded-[28px] border bg-card/95 p-1.5 shadow-[var(--shadow-composer)] backdrop-blur-xl transition-[border-color] duration-200',
      voice.listening ? 'border-accent' : 'border-[var(--ceramic-border)] focus-within:border-faint/60')}>
      {top}
      <PendingFiles files={files} onRemove={onRemoveFile} />
    <div className="flex items-end gap-1.5">
      {voice.listening ? <Wave /> : <PlusMenu onPick={prefill} onFile={() => picker.current?.click()} onCompact={onCompact} />}
      <textarea ref={inputRef} value={text} rows={1} autoFocus placeholder={disabled ? tx('请先配置模型') : voice.listening ? tx('在听…') : placeholder}
        disabled={disabled} onChange={e => setText(e.target.value)} aria-label={tx('消息')}
        onPaste={e => { const pasted = Array.from(e.clipboardData.files); if (pasted.length) { e.preventDefault(); onFiles(pasted) } }}
        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() } }}
        className="max-h-[200px] min-h-[36px] flex-1 resize-none bg-transparent px-1 py-[7px] text-[15px] leading-[22px] outline-none placeholder:text-faint focus-visible:outline-none" />
      {voice.listening && <Elapsed />}
      {voice.listening ? <button onClick={voice.stop} aria-label={tx('停止')} title={tx('停止')} className="anim-pop press flex size-9 shrink-0 items-center justify-center rounded-full bg-accent text-accent-fg"><Square size={13} fill="currentColor" /></button>
        : ready ? <button onClick={submit} aria-label={tx('发送')} className="anim-pop press flex size-9 shrink-0 items-center justify-center rounded-full bg-ink text-ink-fg shadow-xs"><ArrowUp size={18} /></button>
        : !prefs.voiceInput ? <button disabled aria-label={tx('发送')} className="flex size-9 shrink-0 items-center justify-center rounded-full bg-sunken text-faint opacity-70"><ArrowUp size={18} /></button>
        : <button onClick={voice.toggle} disabled={disabled || !voice.supported} aria-label={voice.listening ? tx('停止') : tx('语音输入')} aria-pressed={voice.listening}
          title={voice.supported ? (voice.listening ? tx('停止') : tx('语音输入')) : tx('当前环境不支持语音输入')}
          className={cx('press relative flex h-9 shrink-0 items-center justify-center gap-1 rounded-full px-3 text-xs font-medium disabled:opacity-40', voice.listening ? 'bg-accent text-accent-fg' : 'bg-sunken text-muted hover:text-fg')}>
          {voice.listening && <span className="ping-soft absolute inset-0 rounded-full bg-accent" aria-hidden />}
          <Mic size={15} className="relative" /><span className="relative max-sm:hidden">{tx('语音')}</span></button>}
    </div>
    </div>
  </div>
}

/** While you speak: sound bars that move on the left of the input (where + was). */
function Wave() {
  return <span aria-hidden className="flex h-9 shrink-0 items-center gap-[3px] pr-1 pl-3 text-accent">
    {[0.45, 0.8, 1, 0.6, 0.9, 0.5, 0.7].map((h, i) => <span key={i} className="wave-bar w-[2.5px] rounded-full bg-current" style={{ height: `${Math.round(h * 18)}px`, animationDelay: `${i * 90}ms` }} />)}
  </span>
}

/** How long you have been speaking, 0:04. */
function Elapsed() {
  const [start] = useState(Date.now)
  const [now, setNow] = useState(start)
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t) }, [])
  const s = Math.floor((now - start) / 1000)
  return <span className="flex h-9 shrink-0 items-center px-2 text-xs text-faint tabular-nums">{Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}</span>
}

/** + in the input bar: begin a reminder or a watch in your own words. A new side chat has one button, at the bottom of the sidebar. */
function PlusMenu({ onPick, onFile, onCompact }: { onPick(text: string): void; onFile(): void; onCompact?: (() => void) | undefined }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    addEventListener('mousedown', close); addEventListener('keydown', esc)
    return () => { removeEventListener('mousedown', close); removeEventListener('keydown', esc) }
  }, [open])
  const item = (icon: React.ReactNode, label: string, run: () => void) => <button role="menuitem" onClick={() => { setOpen(false); run() }}
    className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm hover:bg-sunken">{icon}{label}</button>
  return <div ref={ref} className="relative">
    <button onClick={() => setOpen(v => !v)} aria-label={tx('更多')} aria-expanded={open}
      className={cx('press flex size-9 shrink-0 items-center justify-center rounded-full text-muted hover:bg-sunken hover:text-fg', open && 'bg-sunken text-fg')}>
      <Plus size={19} className={cx('transition-transform duration-200 ease-out', open && 'rotate-45')} /></button>
    {open && <div role="menu" className="anim-menu absolute bottom-11 left-0 z-20 w-48 rounded-2xl border border-line bg-panel p-1 shadow-xl [transform-origin:bottom_left]">
      {item(<Paperclip size={15} className="text-muted" />, tx('添加文件…'), onFile)}
      {item(<AlarmClock size={15} className="text-muted" />, tx('创建定时提醒…'), () => onPick(tx('每天早上 9 点提醒我')))}
      {item(<ArrowUpRight size={15} className="text-muted" />, tx('帮我盯着…'), () => onPick(tx('帮我盯着')))}
      {onCompact && <><div className="mx-2 my-1 h-px bg-line" />{item(<Layers size={15} className="text-muted" />, tx('整理早期消息'), onCompact)}</>}
    </div>}
  </div>
}

type Recognition = { lang: string; interimResults: boolean; continuous: boolean; start(): void; stop(): void; onresult: ((e: any) => void) | null; onend: (() => void) | null; onerror: (() => void) | null }
/** Voice input through the browser's speech recognition, where there is one. */
function useVoice(onText: (text: string) => void, onPause?: (text: string) => void) {
  const Impl = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition as (new () => Recognition) | undefined
  const rec = useRef<Recognition | null>(null)
  const [listening, setListening] = useState(false)
  const latest = useRef(onText)
  latest.current = onText
  const paused = useRef(onPause)
  paused.current = onPause
  const pause = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => rec.current?.stop(), [])
  const stop = () => { rec.current?.stop() }
  const toggle = () => {
    if (!Impl) return
    if (listening) return stop()
    const r: Recognition = new Impl()
    r.lang = getPrefs().voiceLang; r.interimResults = true; r.continuous = true
    r.onresult = e => {
      const heard = Array.from(e.results as ArrayLike<any>).map(x => x[0].transcript).join('')
      latest.current(heard)
      clearTimeout(pause.current)
      pause.current = setTimeout(() => paused.current?.(heard), 1_500)
    }
    r.onend = () => { clearTimeout(pause.current); setListening(false); rec.current = null }
    r.onerror = () => { setListening(false); rec.current = null }
    rec.current = r
    try { r.start(); setListening(true) } catch { setListening(false) }
  }
  return { supported: Boolean(Impl), listening, toggle, stop }
}
