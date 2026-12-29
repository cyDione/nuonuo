/** One EventSource per tab: keeps react-query caches fresh and holds the transient state (streaming replies, live worker text). */
import { useQueryClient } from '@tanstack/react-query'
import { playChime } from './sounds'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { Conversation, Message, Notice, ServerEvent, V1StateSnapshot } from './api'
import { authedFetch, getConnection, isSameOriginUrl, streamAuthedSSE, useConnection } from './connection'
import { setUiLanguage, uiLanguage, type UiLanguage } from './i18n'
import { ACCENTS, getPrefs, setPrefs, type AccentId, type Prefs } from './prefs'
import { desktop, type DesktopPrefs } from './shell'
import { speak } from './voice'

interface LiveState {
  connected: boolean
  routerState: string
  /** Streaming router replies by conversation. */
  drafts: Record<string, { callId: string; text: string }>
  /** Text the worker is writing in its current step, by ticket. */
  workerText: Record<string, string>
  workerState: Record<string, string>
}

let state: LiveState = { connected: false, routerState: 'idle', drafts: {}, workerText: {}, workerState: {} }
const listeners = new Set<() => void>()
const pendingDeltaClearers = new Set<() => void>()
const clearAllPendingDeltas = () => {
  for (const clear of pendingDeltaClearers) clear()
}
const set = (patch: Partial<LiveState> | ((s: LiveState) => Partial<LiveState>)) => {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l) }

export function useLive<T>(select: (s: LiveState) => T): T {
  const cacheRef = useRef<{ state: LiveState; select: (s: LiveState) => T; value: T; hasValue: boolean }>({
    state,
    select,
    value: undefined as T,
    hasValue: false,
  })
  const selectRef = useRef(select)
  selectRef.current = select
  return useSyncExternalStore(subscribe, () => {
    const cache = cacheRef.current
    const fn = selectRef.current
    if (cache.hasValue && cache.state === state && cache.select === fn) {
      return cache.value
    }
    const next = fn(state)
    cache.state = state
    cache.select = fn
    if (cache.hasValue && Object.is(cache.value, next)) {
      return cache.value
    }
    cache.value = next
    cache.hasValue = true
    return next
  })
}

export function getLiveState(): LiveState {
  return state
}

export function resetLiveState(): void {
  clearAllPendingDeltas()
  set({ connected: false, routerState: 'idle', drafts: {}, workerText: {}, workerState: {} })
}

const CURSOR_RE = /^([^:\s]+):(\d+)$/

export function isValidEventCursor(id: string | undefined | null): id is string {
  return typeof id === 'string' && CURSOR_RE.test(id)
}

function parseCursor(cursor: string | undefined | null): { bootId: string; seq: number } | null {
  if (!cursor) return null
  const m = CURSOR_RE.exec(cursor)
  if (!m) return null
  const seq = Number(m[2])
  return Number.isSafeInteger(seq) && seq >= 0 ? { bootId: m[1]!, seq } : null
}

/**
 * Atomically replaces live `routerState` and `workerState` from a `/v1/state` snapshot,
 * wiping any stale zombie running entries (and their `workerText`) left over from missed SSE events.
 */
export function applyStateSnapshot(snap: V1StateSnapshot): void {
  clearAllPendingDeltas()
  const nextWorkerState: Record<string, string> = {}
  const nextWorkerText: Record<string, string> = {}
  for (const ticket of snap.activeTickets ?? []) {
    if (ticket.sessionState === 'running') {
      nextWorkerState[ticket.id] = 'running'
      if (state.workerText[ticket.id]) {
        nextWorkerText[ticket.id] = state.workerText[ticket.id]!
      }
    }
  }
  const routerState = snap.router?.state === 'running' ? 'running' : 'idle'
  set({
    routerState,
    ...(routerState !== 'running' ? { drafts: {} } : {}),
    workerState: nextWorkerState,
    workerText: nextWorkerText,
  })
}

export function clearDraft(conversationId: string, callId?: string) {
  if (!state.drafts[conversationId] || (callId && state.drafts[conversationId]!.callId !== callId)) return
  set(s => { const drafts = { ...s.drafts }; delete drafts[conversationId]; return { drafts } })
}

const ENTRY_ASSET_RE = /(?:\.?\/)?(assets\/index-[^"']+\.js)/
export function normalizeEntryAsset(input: string | null | undefined): string | undefined {
  if (!input) return undefined
  const m = input.match(ENTRY_ASSET_RE)
  return m?.[1] ? `/${m[1]}` : undefined
}
const currentAsset = () => {
  if (typeof document === 'undefined') return undefined
  const el =
    document.querySelector('script[type="module"][src*="assets/index-"]')
    ?? document.querySelector('script[type="module"][src*="/assets/"]')
  return normalizeEntryAsset(el?.getAttribute('src'))
}
let bootVersion: string | undefined
let checkingFresh = false

function reloadOnce(target: string) {
  try {
    if (sessionStorage.getItem('nuonuo:reloaded-for') === target) return
    sessionStorage.setItem('nuonuo:reloaded-for', target)
  } catch {
    return
  }
  void fetch(location.pathname + location.search, { cache: 'reload', credentials: 'same-origin' })
    .catch(() => {})
    .finally(() => location.reload())
}

/** Checks daemon version across reconnects; in same-origin `--web` mode reloads once when the served JS bundle hash changed. */
async function checkFreshUi() {
  if (checkingFresh || desktop) return
  const base = getConnection().baseUrl
  if (!isSameOriginUrl(base)) return
  checkingFresh = true
  try {
    const res = await authedFetch('/health', { cache: 'no-store' })
    if (res.ok) {
      const health = await res.json() as { version?: string; webUi?: boolean }
      if (health.version) {
        if (bootVersion === undefined) bootVersion = health.version
        else if (bootVersion !== health.version && health.webUi) { reloadOnce(health.version); return }
      }
    }
    const asset = currentAsset()
    if (asset) {
      const entryUrl = new URL('./', location.href).toString()
      const html = await fetch(entryUrl, { cache: 'no-store', headers: { pragma: 'no-cache' } })
      if (html.ok) {
        const nextAsset = normalizeEntryAsset(await html.text())
        if (nextAsset && nextAsset !== asset) reloadOnce(nextAsset)
      }
    }
  } catch { /* offline or restarting */ } finally {
    checkingFresh = false
  }
}

const MODULE_EPOCH = Symbol('live')
const HEARTBEAT_TIMEOUT_MS = 45_000
const HEARTBEAT_CHECK_MS = 10_000
const CONNECT_TIMEOUT_MS = 15_000
const VISIBLE_FRESH_MS = 5_000
const VISIBLE_STALE_MS = 25_000
const DEFAULT_WORKER_FLUSH_MS = 48
const REPLY_POLL_CONNECTED_MS = 3_500
const REPLY_POLL_OFFLINE_MS = 1_500
const REPLY_WAIT_WINDOW_MS = 120_000

/**
 * Pure helper deciding whether a chat view should run a temporary safety-net poll for a pending reply.
 * Returns `false` (zero polling) once the assistant has replied or the conversation is idle.
 */
export function pendingReplyPollInterval(input: {
  messages: readonly Message[] | undefined
  routerBusy: boolean
  working: boolean
  awaitingDelivery: boolean
  connected: boolean
  lastSentAt: number
  now?: number
}): number | false {
  const now = input.now ?? Date.now()
  const said = (input.messages ?? []).filter(m =>
    (m.role === 'user' && !m.meta?.edited) || (m.role === 'assistant' && !m.meta?.superseded),
  )
  const last = said.at(-1)
  const waitingOnUserMsg = Boolean(last?.role === 'user' && now - last.createdAt < REPLY_WAIT_WINDOW_MS)
  const recentlySent = Boolean(input.lastSentAt > 0 && now - input.lastSentAt < REPLY_WAIT_WINDOW_MS && (!last || last.role === 'user' || last.createdAt < input.lastSentAt))
  const pending = input.routerBusy || input.working || input.awaitingDelivery || waitingOnUserMsg || recentlySent
  if (!pending) return false
  return input.connected ? REPLY_POLL_CONNECTED_MS : REPLY_POLL_OFFLINE_MS
}

/** Upserts a message carried in an SSE event directly into the React Query thread cache for instant UI updates. */
export function upsertConversationMessage(
  old: { conversation: Conversation; messages: Message[] } | undefined,
  message: Message | undefined,
): { conversation: Conversation; messages: Message[] } | undefined {
  if (!old || !message) return old
  const idx = old.messages.findIndex(m => m.id === message.id)
  if (idx >= 0) {
    const next = old.messages.slice()
    next[idx] = message
    return { ...old, messages: next }
  }
  return { ...old, messages: [...old.messages, message] }
}

export interface LiveQueryClient {
  setQueryData: <T>(queryKey: readonly unknown[], updater: (old: T | undefined) => T | undefined) => unknown
  getQueryState: (queryKey: readonly unknown[]) => { fetchStatus?: string; data?: unknown } | undefined
  cancelQueries: (filters: { queryKey: readonly unknown[] }) => Promise<void>
  invalidateQueries: (filters?: { queryKey?: readonly unknown[]; refetchType?: 'active' | 'inactive' | 'all' | 'none' }) => Promise<void>
}

export interface LiveControllerDeps {
  qc: LiveQueryClient
  isReady?: () => boolean
  streamSSE?: typeof streamAuthedSSE
  fetchState?: () => Promise<V1StateSnapshot | null>
  onReadySideEffects?: () => void
  workerFlushMs?: number
}

async function defaultFetchState(): Promise<V1StateSnapshot | null> {
  const res = await authedFetch('/state', { cache: 'no-store' })
  if (!res.ok) return null
  return (await res.json()) as V1StateSnapshot
}

function defaultReadySideEffects(): void {
  void checkFreshUi()
  if (!getConnection().scopes.includes('admin')) return
  const p = getPrefs()
  void authedFetch('/settings/client-prefs', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      theme: p.theme,
      accent: p.accent,
      uiLanguage,
      text: p.text,
      reduceMotion: p.reduceMotion,
      voiceInput: p.voiceInput,
      voiceLang: p.voiceLang,
      autoSend: p.autoSend,
      readAloud: p.readAloud,
      voiceRate: p.voiceRate,
      broadcast: false,
    }),
  }).catch(() => {})
}

/**
 * Stateful SSE lifecycle + `<bootId>:<seq>` cursor tracking + `/v1/state` reconciliation controller.
 * Instantiated per active session/profile by `useLiveEvents` (so switching servers resets `lastCursor`).
 */
export function createLiveController(deps: LiveControllerDeps) {
  const {
    qc,
    isReady = () => getConnection().status === 'ready',
    streamSSE = streamAuthedSSE,
    fetchState = defaultFetchState,
    onReadySideEffects = defaultReadySideEffects,
    workerFlushMs = DEFAULT_WORKER_FLUSH_MS,
  } = deps

  let active = true
  let ctrl: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let lastEventAt = Date.now()
  let connectStartedAt = Date.now()
  let isConnected = false
  let inFlight = false
  let reconnectImmediately = false
  let lastCursor: string | null = null
  let needsStateSync = false
  let reconciledCursor: string | null = null
  let reconcileSeq = 0
  let reconciling = false
  let bufferedSessionEvents: Array<{
    cursor: { bootId: string; seq: number } | null
    event: Extract<ServerEvent, { type: 'session.state' }>
  }> = []

  const pendingWorkerDeltas = new Map<string, string>()
  let workerFlushTimer: ReturnType<typeof setTimeout> | undefined

  const cancelWorkerFlushTimer = () => {
    if (workerFlushTimer !== undefined) {
      clearTimeout(workerFlushTimer)
      workerFlushTimer = undefined
    }
  }

  const clearPendingWorkerDeltas = (ticketId?: string) => {
    if (ticketId !== undefined) {
      pendingWorkerDeltas.delete(ticketId)
      if (pendingWorkerDeltas.size === 0) cancelWorkerFlushTimer()
      return
    }
    pendingWorkerDeltas.clear()
    cancelWorkerFlushTimer()
  }

  const flushWorkerDeltas = () => {
    workerFlushTimer = undefined
    if (!active || pendingWorkerDeltas.size === 0) {
      pendingWorkerDeltas.clear()
      return
    }
    const batch = Array.from(pendingWorkerDeltas.entries())
    pendingWorkerDeltas.clear()
    set(s => {
      const nextWorkerText = { ...s.workerText }
      for (const [ticketId, delta] of batch) {
        nextWorkerText[ticketId] = (nextWorkerText[ticketId] ?? '') + delta
      }
      return { workerText: nextWorkerText }
    })
  }

  const queueWorkerDelta = (ticketId: string, delta: string) => {
    if (!delta) return
    pendingWorkerDeltas.set(ticketId, (pendingWorkerDeltas.get(ticketId) ?? '') + delta)
    if (workerFlushMs <= 0) {
      flushWorkerDeltas()
      return
    }
    if (workerFlushTimer === undefined) {
      workerFlushTimer = setTimeout(flushWorkerDeltas, workerFlushMs)
    }
  }

  const clearAllPending = () => clearPendingWorkerDeltas()
  pendingDeltaClearers.add(clearAllPending)

  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const soon = (key: string, fn: () => void, ms = 300) => {
    if (timers.has(key)) return
    timers.set(key, setTimeout(() => { timers.delete(key); fn() }, ms))
  }

  const refreshThread = (conversationId: string, message?: Message) => {
    const key = ['messages', conversationId] as const
    if (message) {
      qc.setQueryData<{ conversation: Conversation; messages: Message[] }>(
        key,
        old => upsertConversationMessage(old, message),
      )
    }
    const qState = qc.getQueryState(key)
    if (qState?.fetchStatus === 'fetching' && qState.data === undefined) {
      // TanStack Query v5 skips cancelRefetch when cached data is still undefined;
      // cancel the stale initial fetch explicitly so it cannot overwrite the newly arrived message.
      return qc.cancelQueries({ queryKey: key }).finally(() => qc.invalidateQueries({ queryKey: key }))
    }
    return qc.invalidateQueries({ queryKey: key })
  }

  const applySessionStateEvent = (e: Extract<ServerEvent, { type: 'session.state' }>) => {
    if (e.role === 'router') {
      const wasRunning = state.routerState === 'running'
      set({ routerState: e.state, ...(e.state !== 'running' ? { drafts: {} } : {}) })
      // When the router finishes a turn, ensure any active chat thread reconciles with persisted replies.
      if (wasRunning && e.state !== 'running') {
        soon('router-idle-sync', () => {
          void qc.invalidateQueries({ queryKey: ['messages'] })
          void qc.invalidateQueries({ queryKey: ['conversations'] })
        }, 120)
      }
    } else if (e.ticketId) {
      if (e.state !== 'running') clearPendingWorkerDeltas(e.ticketId)
      set(s => ({
        workerState: { ...s.workerState, [e.ticketId!]: e.state },
        ...(e.state !== 'running' ? { workerText: { ...s.workerText, [e.ticketId!]: '' } } : {}),
      }))
      soon(`ticket:${e.ticketId}`, () => {
        void qc.invalidateQueries({ queryKey: ['tickets'] })
        void qc.invalidateQueries({ queryKey: ['ticket', e.ticketId] })
      }, 150)
    }
  }

  const reconcileState = async (cursorAtTrigger: string | null) => {
    const token = ++reconcileSeq
    reconciledCursor = cursorAtTrigger
    needsStateSync = false
    reconciling = true
    bufferedSessionEvents = []
    try {
      const snap = await fetchState()
      if (!active || token !== reconcileSeq) return
      if (snap) {
        if (isValidEventCursor(snap.cursor)) {
          const parsedSnap = parseCursor(snap.cursor)
          const parsedLast = parseCursor(lastCursor)
          if (!parsedLast || !parsedSnap || parsedSnap.bootId !== parsedLast.bootId || parsedSnap.seq >= parsedLast.seq) {
            lastCursor = snap.cursor
          }
        }
        applyStateSnapshot(snap)
        const parsedSnap = parseCursor(snap.cursor)
        for (const item of bufferedSessionEvents) {
          if (!parsedSnap || !item.cursor || (item.cursor.bootId === parsedSnap.bootId && item.cursor.seq > parsedSnap.seq)) {
            applySessionStateEvent(item.event)
          }
        }
      }
    } catch {
      // Ignore transient /state error; still invalidate queries below.
    } finally {
      if (token === reconcileSeq) {
        reconciling = false
        bufferedSessionEvents = []
        if (active) void qc.invalidateQueries({ refetchType: 'active' })
      }
    }
  }

  const handle = (e: ServerEvent, eventId?: string) => {
    switch (e.type) {
      case 'message.created':
        clearDraft(e.conversationId)
        void readAloud(e.conversationId, e.messageId)
        void refreshThread(e.conversationId, e.message).then(() => clearDraft(e.conversationId))
        soon('conversations', () => { void qc.invalidateQueries({ queryKey: ['conversations'] }) })
        break
      case 'message.updated':
        void refreshThread(e.conversationId, e.message)
        break
      case 'conversation.updated':
        void qc.invalidateQueries({ queryKey: ['conversations'] })
        break
      case 'notice':
        showNotice(e)
        break
      case 'persona.updated':
        void qc.invalidateQueries({ queryKey: ['persona'] })
        break
      case 'settings.updated':
        for (const k of e.keys ?? []) {
          void qc.invalidateQueries({ queryKey: [k] })
        }
        break
      case 'prefs.updated': {
        const raw = (e.patch ?? {}) as Record<string, unknown>
        const webPatch: Partial<Prefs> = {}
        if (raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system') webPatch.theme = raw.theme
        if (typeof raw.accent === 'string' && ACCENTS.some(a => a.id === raw.accent)) webPatch.accent = raw.accent as AccentId
        const nextText = raw.text ?? raw.text_size
        if (nextText === 'small' || nextText === 'normal' || nextText === 'large') webPatch.text = nextText
        const nextMotion = raw.reduceMotion ?? raw.reduce_motion
        if (typeof nextMotion === 'boolean') webPatch.reduceMotion = nextMotion
        const nextVoiceInput = raw.voiceInput ?? raw.voice_input
        if (typeof nextVoiceInput === 'boolean') webPatch.voiceInput = nextVoiceInput
        const nextVoiceLang = raw.voiceLang ?? raw.voice_lang
        if (typeof nextVoiceLang === 'string' && nextVoiceLang) webPatch.voiceLang = nextVoiceLang
        const nextAutoSend = raw.autoSend ?? raw.auto_send
        if (typeof nextAutoSend === 'boolean') webPatch.autoSend = nextAutoSend
        const nextReadAloud = raw.readAloud ?? raw.read_aloud
        if (typeof nextReadAloud === 'boolean') webPatch.readAloud = nextReadAloud
        const nextVoiceRate = raw.voiceRate ?? raw.voice_rate
        if (nextVoiceRate === 'slow' || nextVoiceRate === 'normal' || nextVoiceRate === 'fast') webPatch.voiceRate = nextVoiceRate
        if (Object.keys(webPatch).length > 0) setPrefs(webPatch, { fromServer: true })

        const desktopPatch: Partial<Omit<DesktopPrefs, 'registered'>> = {}
        const nextOpenAtLogin = raw.openAtLogin ?? raw.open_at_login
        if (typeof nextOpenAtLogin === 'boolean') desktopPatch.openAtLogin = nextOpenAtLogin
        if (typeof raw.tray === 'boolean') desktopPatch.tray = raw.tray
        const nextClose = raw.close ?? raw.close_action
        if (nextClose === 'hide' || nextClose === 'quit') desktopPatch.close = nextClose
        if (Object.keys(desktopPatch).length > 0 && desktop?.prefs) {
          void desktop.prefs.set(desktopPatch).then(d => qc.setQueryData(['desktop-prefs'], () => d)).catch(() => {})
        }

        const nextLang = (raw.uiLanguage ?? raw.ui_language) as UiLanguage | undefined
        if ((nextLang === 'zh' || nextLang === 'en' || nextLang === 'system') && nextLang !== uiLanguage) {
          setUiLanguage(nextLang)
        }
        break
      }
      case 'goals.updated':
        void qc.invalidateQueries({ queryKey: ['goals'] })
        break
      case 'ideas.updated':
        void qc.invalidateQueries({ queryKey: ['ideas'] })
        break
      case 'feed.updated':
        void qc.invalidateQueries({ queryKey: ['feed'] })
        void qc.invalidateQueries({ queryKey: ['digest'] })
        break
      case 'pause.updated':
        void qc.invalidateQueries({ queryKey: ['attention'] })
        void qc.invalidateQueries({ queryKey: ['tickets'] })
        void qc.invalidateQueries({ queryKey: ['digest'] })
        void qc.invalidateQueries({ queryKey: ['notify'] })
        break
      case 'activity.updated':
        soon('activity', () => { void qc.invalidateQueries({ queryKey: ['activity'] }) }, 500)
        break
      case 'reply.delta':
        // Streaming partial chat bubbles are disabled; replies appear only once saved (message.created).
        break
      case 'ticket.updated':
        soon(`ticket:${e.ticketId}`, () => {
          void qc.invalidateQueries({ queryKey: ['tickets'] })
          void qc.invalidateQueries({ queryKey: ['ticket', e.ticketId] })
          void qc.invalidateQueries({ queryKey: ['inbox'] })
          void qc.invalidateQueries({ queryKey: ['activity'] })
          void qc.invalidateQueries({ queryKey: ['artifacts'] })
          void qc.invalidateQueries({ queryKey: ['grants'] })
        }, 150)
        break
      case 'session.state':
        if (reconciling) {
          bufferedSessionEvents.push({ cursor: parseCursor(eventId), event: e })
        }
        applySessionStateEvent(e)
        break
      case 'worker.part': {
        const { part, ticketId } = e
        if (part.kind === 'text' || part.kind === 'reasoning') queueWorkerDelta(ticketId, part.delta ?? '')
        if (part.kind === 'step-start') {
          clearPendingWorkerDeltas(ticketId)
          set(s => ({ workerText: { ...s.workerText, [ticketId]: '' } }))
        }
        if (part.kind === 'tool-call' || part.kind === 'tool-result' || part.kind === 'step-start') soon(`transcript:${ticketId}`, () => { void qc.invalidateQueries({ queryKey: ['ticket', ticketId] }) }, 400)
        break
      }
    }
  }

  const onEvent = (event: string, data: string, id?: string) => {
    if (!active) return
    lastEventAt = Date.now()
    if (isValidEventCursor(id)) lastCursor = id

    if (event === 'reset') {
      let payload: { bootId?: string; cursor?: string; reason?: string } | undefined
      try { payload = data ? (JSON.parse(data) as { bootId?: string; cursor?: string; reason?: string }) : undefined } catch { /* ignore */ }
      if (isValidEventCursor(payload?.cursor)) lastCursor = payload.cursor
      needsStateSync = true
      void reconcileState(lastCursor)
      return
    }

    if (event === 'ready') {
      let payload: { cursor?: string; replayed?: boolean } | undefined
      try { payload = data ? (JSON.parse(data) as { cursor?: string; replayed?: boolean }) : undefined } catch { /* ignore */ }
      if (isValidEventCursor(payload?.cursor)) lastCursor = payload.cursor
      attempt = 0
      isConnected = true
      set({ connected: true })
      onReadySideEffects()
      const replayed = payload?.replayed === true
      if (!replayed || needsStateSync) {
        if (!needsStateSync && reconciledCursor !== null && reconciledCursor === lastCursor) {
          reconciledCursor = null
        } else {
          void reconcileState(lastCursor)
        }
      } else {
        // Clean incremental replay caught us up without a full query storm.
        reconciledCursor = null
      }
      return
    }

    if (event === 'approval') {
      soon('approvals', () => {
        void qc.invalidateQueries({ queryKey: ['tickets'] })
        void qc.invalidateQueries({ queryKey: ['approvals'] })
        void qc.invalidateQueries({ queryKey: ['grants'] })
      }, 150)
      return
    }

    if (event === 'message' && data) {
      try { handle(JSON.parse(data) as ServerEvent, id) } catch { /* ignore */ }
    }
  }

  const scheduleReconnect = () => {
    if (!active || retry) return
    if (!isReady()) return
    const delay = Math.min(10_000, 1_000 * 2 ** Math.min(attempt, 3))
    attempt++
    retry = setTimeout(() => {
      retry = undefined
      connect()
    }, delay)
  }

  const connect = () => {
    if (!active || inFlight || !isReady()) return
    inFlight = true
    reconciledCursor = null
    connectStartedAt = Date.now()
    lastEventAt = connectStartedAt
    const currentCtrl = new AbortController()
    ctrl = currentCtrl
    const onDone = () => {
      if (ctrl === currentCtrl) ctrl = undefined
      const immediate = reconnectImmediately
      reconnectImmediately = false
      inFlight = false
      isConnected = false
      if (!active) return
      set({ connected: false })
      if (!isReady()) return
      if (immediate) { attempt = 0; connect() } else scheduleReconnect()
    }
    void streamSSE(
      '/events',
      onEvent,
      currentCtrl.signal,
      lastCursor ? { lastEventId: lastCursor } : undefined,
    ).then(onDone, onDone)
  }

  const reconnectNow = () => {
    if (!active || !isReady()) return
    if (retry) { clearTimeout(retry); retry = undefined }
    attempt = 0
    if (inFlight) {
      reconnectImmediately = true
      ctrl?.abort()
      return
    }
    connect()
  }

  const tickWatchdog = (now = Date.now()) => {
    if (!active || !isReady()) return
    if (isConnected && now - lastEventAt > HEARTBEAT_TIMEOUT_MS) {
      reconnectNow()
    } else if (inFlight && !isConnected && now - connectStartedAt > CONNECT_TIMEOUT_MS) {
      // Recover wedged pre-`ready` SSE connections (e.g., half-open socket after sleep or proxy drop).
      reconnectNow()
    } else if (!inFlight && !retry) {
      connect()
    }
  }

  const onOnline = () => {
    if (!isConnected) reconnectNow()
  }

  const onVisible = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    const age = Date.now() - lastEventAt
    if (!isConnected || age > VISIBLE_STALE_MS) {
      reconnectNow()
    } else if (age >= VISIBLE_FRESH_MS) {
      void qc.invalidateQueries({ queryKey: ['messages'], refetchType: 'active' })
      void qc.invalidateQueries({ queryKey: ['conversations'], refetchType: 'active' })
    }
  }

  const stop = () => {
    active = false
    reconcileSeq++
    reconciling = false
    bufferedSessionEvents = []
    clearPendingWorkerDeltas()
    pendingDeltaClearers.delete(clearAllPending)
    ctrl?.abort()
    if (retry) { clearTimeout(retry); retry = undefined }
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
    set({ connected: false })
  }

  return {
    start: connect,
    stop,
    reconnectNow,
    tickWatchdog,
    onOnline,
    onVisible,
    onEvent,
    getCursor: () => lastCursor,
  }
}

export function useLiveEvents() {
  const qc = useQueryClient()
  const { status, baseUrl, activeProfileId, sessionId } = useConnection()
  useEffect(() => {
    if (status !== 'ready') {
      resetLiveState()
      return
    }
    const controller = createLiveController({ qc })
    const watchdog = setInterval(() => controller.tickWatchdog(), HEARTBEAT_CHECK_MS)
    window.addEventListener('online', controller.onOnline)
    document.addEventListener('visibilitychange', controller.onVisible)
    controller.start()
    return () => {
      clearInterval(watchdog)
      window.removeEventListener('online', controller.onOnline)
      document.removeEventListener('visibilitychange', controller.onVisible)
      controller.stop()
    }
  }, [qc, status, baseUrl, activeProfileId, sessionId, MODULE_EPOCH])
}

// ── UI state shared across components ──────────────────────────────────────
let activityOpen = false
const activityListeners = new Set<() => void>()
/** The activity panel (Muse: tap the avatar to see what it is doing and what you allowed). */
export function openActivity(open: boolean) { activityOpen = open; for (const l of activityListeners) l() }
export function getActivityOpen(): boolean { return activityOpen }
export function useActivityOpen(): boolean {
  return useSyncExternalStore(l => { activityListeners.add(l); return () => activityListeners.delete(l) }, () => activityOpen)
}

let openTaskId: string | null = null
const uiListeners = new Set<() => void>()
export function openTask(id: string | null) { openTaskId = id; for (const l of uiListeners) l() }
export function useOpenTask(): string | null {
  return useSyncExternalStore(l => { uiListeners.add(l); return () => uiListeners.delete(l) }, () => openTaskId)
}

// ── Desktop notifications for what the agent says while the tab is hidden ──
export const notificationsEnabled = () => { try { return localStorage.getItem('sa-notify') === '1' } catch { return false } }
export async function setNotifications(on: boolean): Promise<boolean> {
  if (on && typeof Notification !== 'undefined' && Notification.permission !== 'granted') {
    if ((await Notification.requestPermission()) !== 'granted') return false
  }
  try { localStorage.setItem('sa-notify', on ? '1' : '0') } catch { /* private mode */ }
  return on
}
/** The service decided this is worth a banner (设置 → 通知). A browser tab shows it while in the background; the desktop app shows its own. */
function showNotice(n: Notice) {
  if ((window as { nuonuoDesktop?: unknown }).nuonuoDesktop) return
  if (!notificationsEnabled() || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  if (n.kind !== 'test' && document.visibilityState === 'visible') return
  try {
    const note = new Notification(n.title || 'Nuonuo', { body: n.body, tag: n.id, silent: n.silent })
    if (n.chime) playChime(n.kind)
    note.onclick = () => { window.focus(); location.hash = n.hash; note.close() }
  } catch { /* best effort */ }
}

/** 设置 → 语音 → 把回复读出来: what it says in the chat on screen. */
async function readAloud(conversationId: string, messageId: string) {
  if (!getPrefs().readAloud || document.visibilityState !== 'visible' || typeof speechSynthesis === 'undefined') return
  const hash = location.hash.replace(/^#\/?/, '')
  const here = hash.match(/^c\/([^/]+)/)?.[1]
  if (!here && hash !== '') return
  try {
    if (here && here !== conversationId) return
    const res = await authedFetch(`/messages/${messageId}`)
    const { message } = await res.json() as { message: { role: string; content: string; conversationId: string; meta: Record<string, any> } }
    if (message.role !== 'assistant' || message.meta.delivery) return
    if (!here) { const main = await authedFetch('/conversations/main').then(r => r.json()) as { id: string }; if (main.id !== conversationId) return }
    speak(message.content)
  } catch { /* best effort */ }
}
