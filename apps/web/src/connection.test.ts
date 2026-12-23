import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation, Message } from './api'
import { pendingReplyPollInterval, upsertConversationMessage } from './live'

class FakeStorage implements Storage {
  private map = new Map<string, string>()
  get length() { return this.map.size }
  clear() { this.map.clear() }
  getItem(key: string) { return this.map.get(key) ?? null }
  key(index: number) { return [...this.map.keys()][index] ?? null }
  removeItem(key: string) { this.map.delete(key) }
  setItem(key: string, value: string) { this.map.set(key, String(value)) }
}

/** Realistic async in-memory BroadcastChannel bus simulating multi-tab IPC delivery. */
class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>()
  static onDeliverWrapper: ((ch: FakeBroadcastChannel, run: () => void) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  closed = false

  constructor(readonly name: string) {
    let set = FakeBroadcastChannel.channels.get(name)
    if (!set) { set = new Set(); FakeBroadcastChannel.channels.set(name, set) }
    set.add(this)
  }

  postMessage(data: unknown) {
    if (this.closed) return
    const peers = FakeBroadcastChannel.channels.get(this.name)
    if (!peers) return
    const payload = structuredClone(data)
    for (const peer of peers) {
      if (peer === this || peer.closed) continue
      setTimeout(() => {
        if (peer.closed) return
        const deliver = () => peer.onmessage?.({ data: structuredClone(payload) } as MessageEvent)
        if (FakeBroadcastChannel.onDeliverWrapper) FakeBroadcastChannel.onDeliverWrapper(peer, deliver)
        else deliver()
      }, 2)
    }
  }

  close() {
    this.closed = true
    FakeBroadcastChannel.channels.get(this.name)?.delete(this)
  }

  static reset() {
    for (const set of FakeBroadcastChannel.channels.values()) {
      for (const ch of set) ch.closed = true
    }
    FakeBroadcastChannel.channels.clear()
    FakeBroadcastChannel.onDeliverWrapper = null
  }
}

/** Realistic FIFO async exclusive LockManager matching `navigator.locks.request`. */
function createFakeLocks() {
  const queues = new Map<string, Promise<unknown>>()
  return {
    request<T>(name: string, callback: () => Promise<T> | T): Promise<T> {
      const prev = queues.get(name) ?? Promise.resolve()
      const next = prev.catch(() => {}).then(() => callback())
      const tail = next.then(() => undefined, () => undefined)
      queues.set(name, tail)
      return next
    },
  }
}

/** Strict single-use rotating auth server mirroring `AuthService` replay detection & accessVersion bumps. */
function createStrictRotatingServer() {
  let activeRefresh = 'nnr_initial'
  const retiredRefreshes = new Set<string>()
  let accessVersion = 0
  let minValidAccessVersion = 1
  let revoked = false
  let refreshCalls = 0
  let replayRevocations = 0
  const messageStatuses: number[] = []

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

    if (url.endsWith('/v1/auth/methods')) {
      return new Response(JSON.stringify({
        protocol: '2.0',
        server: { name: 'nuonuo', version: '0.3.12' },
        webUi: true,
        methods: { pairing: true, password: false, passkey: false },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    if (url.endsWith('/v1/auth/refresh')) {
      refreshCalls++
      // Capture the shared browser cookie as it existed when the request left the tab.
      const sentCookie = activeRefresh
      await new Promise(r => setTimeout(r, 15))
      if (revoked || retiredRefreshes.has(sentCookie) || sentCookie !== activeRefresh) {
        revoked = true
        replayRevocations++
        return new Response(JSON.stringify({ error: { code: 'token_reused', message: '检测到旧刷新令牌被重放' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      }
      retiredRefreshes.add(sentCookie)
      accessVersion++
      minValidAccessVersion = accessVersion
      activeRefresh = `nnr_v${accessVersion}`
      const now = Date.now()
      return new Response(JSON.stringify({
        protocol: '2.0',
        accessToken: `nna_v${accessVersion}`,
        expiresIn: 900,
        expiresAt: now + 900_000,
        refreshToken: activeRefresh,
        refreshExpiresAt: now + 30 * 86_400_000,
        device: { id: 'dev_1', name: 'Web', kind: 'web', scopes: ['chat', 'admin'] },
        session: { id: 'asess_1', familyId: 'afam_1' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    if (url.endsWith('/v1/auth/logout')) {
      revoked = true
      return new Response(null, { status: 204 })
    }

    if (url.endsWith('/v1/messages')) {
      const authHeader = new Headers(init?.headers).get('authorization') ?? ''
      const expected = `Bearer nna_v${minValidAccessVersion}`
      const ok = !revoked && accessVersion >= minValidAccessVersion && authHeader === expected
      const status = ok ? 200 : 401
      messageStatuses.push(status)
      return new Response(JSON.stringify(ok ? { messages: [] } : { error: { code: 'unauthorized' } }), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    }

    return new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 })
  })

  return {
    fetchMock,
    expireCurrentAccessTokens() { minValidAccessVersion = accessVersion + 1 },
    stats: () => ({ refreshCalls, replayRevocations, accessVersion, revoked, messageStatuses: [...messageStatuses] }),
  }
}

type ConnectionModule = typeof import('./connection')

async function loadTabModule(): Promise<ConnectionModule> {
  vi.resetModules()
  return import('./connection')
}

describe('multi-tab auth sync & refresh serialization (connection.ts)', () => {
  const originalGlobals = {
    location: globalThis.location,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    BroadcastChannel: globalThis.BroadcastChannel,
    navigator: globalThis.navigator,
    fetch: globalThis.fetch,
  }

  let localStore: FakeStorage
  let server: ReturnType<typeof createStrictRotatingServer>

  beforeEach(() => {
    FakeBroadcastChannel.reset()
    localStore = new FakeStorage()
    server = createStrictRotatingServer()
    vi.stubGlobal('location', {
      protocol: 'http:',
      origin: 'http://localhost:5173',
      host: 'localhost:5173',
    })
    vi.stubGlobal('localStorage', localStore)
    vi.stubGlobal('sessionStorage', new FakeStorage())
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      locks: createFakeLocks(),
    })
    vi.stubGlobal('fetch', server.fetchMock)
  })

  afterEach(() => {
    FakeBroadcastChannel.reset()
    vi.unstubAllGlobals()
    // Restore original globals cleanly when running in node env.
    if (!originalGlobals.BroadcastChannel) delete (globalThis as Record<string, unknown>).BroadcastChannel
  })

  it('reuses a live peer tab access token on second tab boot without rotating refresh token or storing secrets in localStorage', async () => {
    const tabA = await loadTabModule()
    await tabA.bootstrapConnection()
    expect(tabA.getConnection().status).toBe('ready')
    expect(tabA.getConnection().accessToken).toBe('nna_v1')
    expect(server.stats().refreshCalls).toBe(1)

    // Opening Tab B while Tab A is already authenticated must adopt `nna_v1` via BroadcastChannel (0 extra /auth/refresh calls).
    const tabB = await loadTabModule()
    await tabB.bootstrapConnection()
    expect(tabB.getConnection().status).toBe('ready')
    expect(tabB.getConnection().accessToken).toBe('nna_v1')
    expect(server.stats().refreshCalls).toBe(1)

    // Both tabs succeed with zero 401 ping-pong.
    const [resA, resB] = await Promise.all([tabA.authedFetch('/messages'), tabB.authedFetch('/messages')])
    expect(resA.status).toBe(200)
    expect(resB.status).toBe(200)
    expect(server.stats().refreshCalls).toBe(1)
    expect(server.stats().messageStatuses).toEqual([200, 200])

    // Security invariant: neither accessToken nor refreshToken is ever written to localStorage.
    for (let i = 0; i < localStore.length; i++) {
      const k = localStore.key(i)!
      const v = localStore.getItem(k) ?? ''
      expect(v).not.toContain('nna_v')
      expect(v).not.toContain('nnr_')
    }
  })

  it('serializes simultaneous 401 refreshes across two tabs into a single rotation with zero replay revocation', async () => {
    const tabA = await loadTabModule()
    await tabA.bootstrapConnection()
    const tabB = await loadTabModule()
    await tabB.bootstrapConnection()
    expect(server.stats().refreshCalls).toBe(1)

    // Simulate access token expiry across both tabs simultaneously (e.g. wake from sleep / TTL expiry).
    server.expireCurrentAccessTokens()

    const [resA, resB] = await Promise.all([tabA.authedFetch('/messages'), tabB.authedFetch('/messages')])
    expect(resA.status).toBe(200)
    expect(resB.status).toBe(200)

    // Strictly ONE rotation occurred (v1 -> v2), zero replay revocations, both tabs hold `nna_v2`.
    expect(server.stats().refreshCalls).toBe(2)
    expect(server.stats().replayRevocations).toBe(0)
    expect(server.stats().revoked).toBe(false)
    expect(tabA.getConnection().accessToken).toBe('nna_v2')
    expect(tabB.getConnection().accessToken).toBe('nna_v2')
  })

  it('serializes simultaneous cold boots of two tabs into a single /v1/auth/refresh call', async () => {
    const tabA = await loadTabModule()
    const tabB = await loadTabModule()
    expect(tabA).not.toBe(tabB)
    await Promise.all([tabA.bootstrapConnection(), tabB.bootstrapConnection()])

    expect(tabA.getConnection().status).toBe('ready')
    expect(tabB.getConnection().status).toBe('ready')
    expect(tabA.getConnection().accessToken).toBe('nna_v1')
    expect(tabB.getConnection().accessToken).toBe('nna_v1')
    expect(server.stats().refreshCalls).toBe(1)
    expect(server.stats().replayRevocations).toBe(0)
  })

  it('propagates logout across tabs so peer tabs immediately clear in-memory tokens', async () => {
    const tabA = await loadTabModule()
    await tabA.bootstrapConnection()
    const tabB = await loadTabModule()
    await tabB.bootstrapConnection()
    expect(tabB.getConnection().status).toBe('ready')

    await tabA.disconnectCurrent(true)
    await new Promise(r => setTimeout(r, 20))

    expect(tabA.getConnection().status).toBe('unauthenticated')
    expect(tabB.getConnection().status).toBe('unauthenticated')
    expect(tabB.getConnection().accessToken).toBe('')
  })

  it('keeps authenticated session ready on Failed to fetch during refresh (preserving Shell & Composer draft) and auto-recovers on online / visibilitychange', async () => {
    const winTarget = new EventTarget()
    const docTarget = new EventTarget() as EventTarget & {
      visibilityState: string
      documentElement: {
        lang: string
        dataset: Record<string, string>
        classList: { toggle: () => void }
        style: { setProperty: () => void }
      }
    }
    docTarget.visibilityState = 'visible'
    docTarget.documentElement = { lang: 'zh', dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {} } }
    vi.stubGlobal('window', winTarget)
    vi.stubGlobal('document', docTarget)

    let failRefresh = false
    const baseFetch = server.fetchMock
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/auth/refresh') && failRefresh) {
        throw new TypeError('Failed to fetch')
      }
      return baseFetch(input, init)
    }))

    const tab = await loadTabModule()
    await tab.bootstrapConnection()
    expect(tab.getConnection().status).toBe('ready')
    expect(tab.getConnection().accessToken).toBe('nna_v1')

    // Simulate laptop wake before Wi-Fi is back: token refresh throws TypeError('Failed to fetch')
    failRefresh = true
    const failed = await tab.refreshSession(undefined, { staleToken: 'nna_v1' })
    expect(failed).toBeNull()
    // CRITICAL (User Decision A3): MUST stay 'ready' so <Shell> & half-typed Composer draft stay mounted!
    expect(tab.getConnection().status).toBe('ready')
    expect(tab.getConnection().networkError).toContain('Failed to fetch')

    // Network returns and browser fires `online` -> immediately retries and rotates to `nna_v2`!
    failRefresh = false
    winTarget.dispatchEvent(new Event('online'))
    await new Promise(r => setTimeout(r, 90))

    expect(tab.getConnection().status).toBe('ready')
    expect(tab.getConnection().accessToken).toBe('nna_v2')
    expect(tab.getConnection().networkError).toBeNull()

    // Simulate a second transient 503 failure, then recover via `visibilitychange` -> `visible`
    const prevFetch = globalThis.fetch
    let fail503 = true
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/auth/refresh') && fail503) {
        return new Response('Bad Gateway', { status: 503 })
      }
      return prevFetch(input, init)
    }))
    await tab.refreshSession(undefined, { staleToken: 'nna_v2' })
    expect(tab.getConnection().status).toBe('ready')
    expect(tab.getConnection().networkError).toContain('503')

    fail503 = false
    docTarget.visibilityState = 'visible'
    docTarget.dispatchEvent(new Event('visibilitychange'))
    await new Promise(r => setTimeout(r, 90))
    expect(tab.getConnection().status).toBe('ready')
    expect(tab.getConnection().accessToken).toBe('nna_v3')
    expect(tab.getConnection().networkError).toBeNull()

    // Cleanup timers so nothing fires after test completes
    await tab.disconnectCurrent(false)
  })

  it('auto-recovers transient refresh failure via jittered backoff timer while staying ready', async () => {
    vi.useFakeTimers()
    try {
      let failRefresh = false
      const baseFetch = server.fetchMock
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/v1/auth/refresh') && failRefresh) {
          throw new TypeError('Failed to fetch')
        }
        return baseFetch(input, init)
      }))

      const tab = await loadTabModule()
      const bootP = tab.bootstrapConnection()
      await vi.advanceTimersByTimeAsync(500)
      await bootP
      expect(tab.getConnection().status).toBe('ready')
      expect(tab.getConnection().accessToken).toBe('nna_v1')

      // Transient network error keeps status === 'ready' and schedules backoff retry (~1s..1.25s)
      failRefresh = true
      await tab.refreshSession(undefined, { staleToken: 'nna_v1' })
      expect(tab.getConnection().status).toBe('ready')
      expect(tab.getConnection().networkError).toContain('Failed to fetch')

      // Network recovers before backoff timer fires -> backoff auto-refreshes to `nna_v2`!
      failRefresh = false
      await vi.advanceTimersByTimeAsync(2_000)
      expect(tab.getConnection().status).toBe('ready')
      expect(tab.getConnection().accessToken).toBe('nna_v2')
      expect(tab.getConnection().networkError).toBeNull()

      await tab.disconnectCurrent(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still transitions immediately to unauthenticated on hard 401/403 during refresh', async () => {
    const tab = await loadTabModule()
    await tab.bootstrapConnection()
    expect(tab.getConnection().status).toBe('ready')

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'revoked', message: '会话已被吊销' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })))

    const res = await tab.refreshSession(undefined, { staleToken: 'nna_v1' })
    expect(res).toBeNull()
    expect(tab.getConnection().status).toBe('unauthenticated')
    expect(tab.getConnection().accessToken).toBe('')
  })

  it('auto-recovers cold-boot offline status when server becomes reachable on online event', async () => {
    const winTarget = new EventTarget()
    const docTarget = new EventTarget() as EventTarget & {
      visibilityState: string
      documentElement: {
        lang: string
        dataset: Record<string, string>
        classList: { toggle: () => void }
        style: { setProperty: () => void }
      }
    }
    docTarget.visibilityState = 'visible'
    docTarget.documentElement = { lang: 'zh', dataset: {}, classList: { toggle: () => {} }, style: { setProperty: () => {} } }
    vi.stubGlobal('window', winTarget)
    vi.stubGlobal('document', docTarget)

    // Pre-populate a saved profile (cold start with saved server)
    localStore.setItem('nuonuo:profiles:v1', JSON.stringify([{
      id: 'srv_1',
      name: 'Home',
      baseUrl: 'http://localhost:5173',
      createdAt: 1,
    }]))
    localStore.setItem('nuonuo:active-profile:v1', 'srv_1')

    let offline = true
    const baseFetch = server.fetchMock
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (offline) throw new TypeError('Failed to fetch')
      return baseFetch(input, init)
    }))

    const tab = await loadTabModule()
    await tab.bootstrapConnection()
    expect(tab.getConnection().status).toBe('offline')

    // Wi-Fi / daemon comes back online -> `online` event auto-recovers to 'ready'
    offline = false
    winTarget.dispatchEvent(new Event('online'))
    await new Promise(r => setTimeout(r, 90))

    expect(tab.getConnection().status).toBe('ready')
    expect(tab.getConnection().accessToken).toBe('nna_v1')
    expect(tab.getConnection().error).toBeNull()
    await tab.disconnectCurrent(false)
  })

  it('parses SSE id field and sends Last-Event-ID header in streamAuthedSSE', async () => {
    const tab = await loadTabModule()
    await tab.bootstrapConnection()

    let seenLastEventId: string | null = null
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenLastEventId = new Headers(init?.headers).get('last-event-id')
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: ready\nid: deadbeef:5\ndata: {"cursor":"deadbeef:5","replayed":true}\n\n'))
          controller.enqueue(encoder.encode('event: message\nid: deadbeef:6\ndata: {"type":"session.state","role":"router","sessionId":"ses_router","state":"running"}\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }))

    const received: Array<{ event: string; data: string; id?: string }> = []
    const ctrl = new AbortController()
    await tab.streamAuthedSSE('/events', (event, data, id) => {
      received.push({ event, data, ...(id !== undefined ? { id } : {}) })
    }, ctrl.signal, { lastEventId: 'deadbeef:4' })

    expect(seenLastEventId).toBe('deadbeef:4')
    expect(received).toEqual([
      { event: 'ready', id: 'deadbeef:5', data: '{"cursor":"deadbeef:5","replayed":true}' },
      { event: 'message', id: 'deadbeef:6', data: '{"type":"session.state","role":"router","sessionId":"ses_router","state":"running"}' },
    ])
    await tab.disconnectCurrent(false)
  })

  it('switches same-origin profile to sessionStorage refresh when login returns cookieSet: false, surviving F5 reload with zero localStorage secrets', async () => {
    const sessionStore = new FakeStorage()
    vi.stubGlobal('sessionStorage', sessionStore)

    let activeRefresh = 'nnr_login_1'
    const refreshBodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/auth/password/login')) {
        return new Response(JSON.stringify({
          protocol: '2.0',
          accessToken: 'nna_login_1',
          expiresIn: 900,
          expiresAt: Date.now() + 900_000,
          refreshToken: activeRefresh,
          refreshExpiresAt: Date.now() + 30 * 86_400_000,
          cookieSet: false,
          device: { id: 'dev_p', name: 'Web', kind: 'web', scopes: ['chat', 'admin'] },
          session: { id: 'asess_p', familyId: 'afam_p' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/v1/auth/refresh')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        refreshBodies.push(body)
        if (body.refreshToken !== activeRefresh) {
          return new Response(JSON.stringify({ error: { code: 'missing_refresh', message: '缺少刷新令牌' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
        activeRefresh = 'nnr_login_2'
        return new Response(JSON.stringify({
          protocol: '2.0',
          accessToken: 'nna_login_2',
          expiresIn: 900,
          expiresAt: Date.now() + 900_000,
          refreshToken: activeRefresh,
          refreshExpiresAt: Date.now() + 30 * 86_400_000,
          cookieSet: false,
          device: { id: 'dev_p', name: 'Web', kind: 'web', scopes: ['chat', 'admin'] },
          session: { id: 'asess_p', familyId: 'afam_p' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200 })
    }))

    const tab = await loadTabModule()
    await tab.loginWithPassword('', 'owner-pass')
    expect(tab.getConnection().status).toBe('ready')
    const profileId = tab.getConnection().activeProfileId!
    expect(tab.getConnection().profiles[0]?.cookieAuth).toBe(false)
    expect(sessionStore.getItem(`nuonuo:refresh:${profileId}`)).toBe('nnr_login_1')

    // Simulate F5 reload in the same tab (FakeBroadcastChannel reset so no peer tab exists; localStorage + sessionStorage persist).
    FakeBroadcastChannel.reset()
    const reloadedTab = await loadTabModule()
    await reloadedTab.bootstrapConnection()
    expect(reloadedTab.getConnection().status).toBe('ready')
    expect(reloadedTab.getConnection().accessToken).toBe('nna_login_2')
    expect(refreshBodies).toEqual([{ refreshToken: 'nnr_login_1', cookie: false }])
    expect(sessionStore.getItem(`nuonuo:refresh:${profileId}`)).toBe('nnr_login_2')

    for (let i = 0; i < localStore.length; i++) {
      const v = localStore.getItem(localStore.key(i)!) ?? ''
      expect(v).not.toContain('nna_')
      expect(v).not.toContain('nnr_')
    }
    await reloadedTab.disconnectCurrent(false)
  })

  it('self-heals via single-shot body fallback on 403 origin_mismatch / 401 missing_refresh without losing ready state, and never retries real auth rejections', async () => {
    for (const unconsumed of [
      { status: 403, code: 'origin_mismatch' },
      { status: 401, code: 'missing_refresh' },
    ] as const) {
      FakeBroadcastChannel.reset()
      localStore.clear()
      const sessionStore = new FakeStorage()
      vi.stubGlobal('sessionStorage', sessionStore)

      const calls: Array<{ cookie?: boolean; refreshToken?: string }> = []
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/v1/auth/password/login')) {
          return new Response(JSON.stringify({
            protocol: '2.0',
            accessToken: 'nna_initial',
            expiresIn: 900,
            expiresAt: Date.now() + 900_000,
            refreshToken: 'nnr_fallback_1',
            refreshExpiresAt: Date.now() + 30 * 86_400_000,
            cookieSet: true, // e.g. server set cookie, but intermediate proxy/WebView stripped Set-Cookie
            device: { id: 'dev_f', name: 'Web', kind: 'web', scopes: ['chat', 'admin'] },
            session: { id: 'asess_f', familyId: 'afam_f' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/v1/auth/refresh')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { cookie?: boolean; refreshToken?: string }
          calls.push(body)
          if (!body.refreshToken) {
            return new Response(JSON.stringify({ error: { code: unconsumed.code, message: 'Cookie 未送达或源失配' } }), {
              status: unconsumed.status,
              headers: { 'content-type': 'application/json' },
            })
          }
          expect(body.refreshToken).toBe('nnr_fallback_1')
          return new Response(JSON.stringify({
            protocol: '2.0',
            accessToken: 'nna_recovered_2',
            expiresIn: 900,
            expiresAt: Date.now() + 900_000,
            refreshToken: 'nnr_recovered_2',
            refreshExpiresAt: Date.now() + 30 * 86_400_000,
            cookieSet: false,
            device: { id: 'dev_f', name: 'Web', kind: 'web', scopes: ['chat', 'admin'] },
            session: { id: 'asess_f', familyId: 'afam_f' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200 })
      }))

      const tab = await loadTabModule()
      await tab.loginWithPassword('', 'owner-pass')
      const profileId = tab.getConnection().activeProfileId!
      expect(sessionStore.getItem(`nuonuo:refresh:${profileId}`)).toBeNull()

      // First refresh tries cookie, gets unconsumed 403/401, immediately retries once with in-memory token and downgrades to sessionStorage!
      const nextAccess = await tab.refreshSession(undefined, { staleToken: 'nna_initial' })
      expect(nextAccess).toBe('nna_recovered_2')
      expect(tab.getConnection().status).toBe('ready')
      expect(tab.getConnection().profiles[0]?.cookieAuth).toBe(false)
      expect(sessionStore.getItem(`nuonuo:refresh:${profileId}`)).toBe('nnr_recovered_2')
      expect(calls).toEqual([
        { cookie: true },
        { refreshToken: 'nnr_fallback_1', cookie: false },
      ])
      await tab.disconnectCurrent(false)
    }

    // Real auth rejections MUST NOT trigger fallback retry:
    for (const fatalCode of ['invalid_refresh', 'token_reused', 'refresh_expired', 'device_revoked'] as const) {
      FakeBroadcastChannel.reset()
      localStore.clear()
      vi.stubGlobal('sessionStorage', new FakeStorage())
      let refreshCount = 0
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/v1/auth/password/login')) {
          return new Response(JSON.stringify({
            protocol: '2.0',
            accessToken: 'nna_init',
            expiresIn: 900,
            expiresAt: Date.now() + 900_000,
            refreshToken: 'nnr_init',
            refreshExpiresAt: Date.now() + 30 * 86_400_000,
            cookieSet: true,
            device: { id: 'dev_x', name: 'Web', kind: 'web', scopes: ['chat'] },
            session: { id: 'asess_x', familyId: 'afam_x' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/v1/auth/refresh')) {
          refreshCount++
          return new Response(JSON.stringify({ error: { code: fatalCode, message: '令牌已失效' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('{}', { status: 200 })
      }))

      const tab = await loadTabModule()
      await tab.loginWithPassword('', 'owner-pass')
      const res = await tab.refreshSession(undefined, { staleToken: 'nna_init' })
      expect(res).toBeNull()
      expect(refreshCount, `${fatalCode} must not retry fallback`).toBe(1)
      expect(tab.getConnection().status).toBe('unauthenticated')
    }
  })

  it('clears stale in-memory fallback token upon peer tab auth-sync so it never triggers replay_detected', async () => {
    let cookieCleared = false
    const baseFetch = server.fetchMock
    const refreshPayloads: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/auth/refresh')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        refreshPayloads.push(body)
        if (cookieCleared && !body.refreshToken) {
          return new Response(JSON.stringify({ error: { code: 'missing_refresh', message: '缺少刷新令牌' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
      }
      return baseFetch(input, init)
    }))

    // Tab A boots and gets v1 (`nnr_v1` in Tab A's inMemoryRefreshFallback).
    const tabA = await loadTabModule()
    await tabA.bootstrapConnection()
    expect(tabA.getConnection().accessToken).toBe('nna_v1')

    // Tab B boots (adopts `nna_v1`), then rotates shared cookie to `nna_v2` (`nnr_v1` is now retired!) and broadcasts `auth-sync`.
    const tabB = await loadTabModule()
    await tabB.bootstrapConnection()
    server.expireCurrentAccessTokens()
    const rotated = await tabB.refreshSession(undefined, { staleToken: 'nna_v1' })
    expect(rotated).toBe('nna_v2')
    await new Promise(r => setTimeout(r, 25))
    expect(tabA.getConnection().accessToken).toBe('nna_v2')

    // If cookies are later cleared (`401 missing_refresh`), Tab A MUST NOT replay retired `nnr_v1`!
    cookieCleared = true
    refreshPayloads.length = 0
    const afterClear = await tabA.refreshSession(undefined, { staleToken: 'nna_v2' })
    expect(afterClear).toBeNull()
    expect(refreshPayloads).toEqual([{ cookie: true }])
    expect(server.stats().replayRevocations).toBe(0)
    expect(tabA.getConnection().status).toBe('unauthenticated')
  })

  it('keeps second same-origin tab rotatable across 13-minute refresh in cookieSet: false mode (with isolated per-tab sessionStorage & legacy cookieSet: undefined compatibility)', async () => {
    // Simulate genuine per-tab HTML5 sessionStorage instances while sharing localStorage & BroadcastChannel!
    const tabASessionStore = new FakeStorage()
    const tabBSessionStore = new FakeStorage()
    let currentSessionStore = tabASessionStore
    const channelToStore = new Map<FakeBroadcastChannel, FakeStorage>()
    FakeBroadcastChannel.onDeliverWrapper = (ch, run) => {
      const prev = currentSessionStore
      currentSessionStore = channelToStore.get(ch) ?? prev
      try { run() } finally { currentSessionStore = prev }
    }
    const perTabSessionStorage: Storage = {
      get length() { return currentSessionStore.length },
      clear() { currentSessionStore.clear() },
      getItem(k) { return currentSessionStore.getItem(k) },
      key(i) { return currentSessionStore.key(i) },
      removeItem(k) { currentSessionStore.removeItem(k) },
      setItem(k, v) { currentSessionStore.setItem(k, v) },
    }
    vi.stubGlobal('sessionStorage', perTabSessionStorage)

    let activeRefresh = 'nnr_mt_1'
    let ver = 1
    let replayCount = 0
    const retired = new Set<string>()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/auth/password/login')) {
        return new Response(JSON.stringify({
          protocol: '2.0',
          accessToken: `nna_mt_${ver}`,
          expiresIn: 900,
          expiresAt: Date.now() + 900_000,
          refreshToken: activeRefresh,
          refreshExpiresAt: Date.now() + 30 * 86_400_000,
          cookieSet: false,
          device: { id: 'dev_mt', name: 'Web', kind: 'web', scopes: ['chat', 'admin'] },
          session: { id: 'asess_mt', familyId: 'afam_mt' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/v1/auth/refresh')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { refreshToken?: string; cookie?: boolean }
        if (!body.refreshToken || retired.has(body.refreshToken) || body.refreshToken !== activeRefresh) {
          if (body.refreshToken && retired.has(body.refreshToken)) replayCount++
          return new Response(JSON.stringify({ error: { code: body.refreshToken ? 'token_reused' : 'missing_refresh' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
        retired.add(activeRefresh)
        ver++
        activeRefresh = `nnr_mt_${ver}`
        return new Response(JSON.stringify({
          protocol: '2.0',
          accessToken: `nna_mt_${ver}`,
          expiresIn: 900,
          expiresAt: Date.now() + 900_000,
          refreshToken: activeRefresh,
          refreshExpiresAt: Date.now() + 30 * 86_400_000,
          // Also omit `cookieSet` (`undefined`) here to verify backward-compat preservation of `cookieAuth: false`!
          device: { id: 'dev_mt', name: 'Web', kind: 'web', scopes: ['chat', 'admin'] },
          session: { id: 'asess_mt', familyId: 'afam_mt' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200 })
    }))

    // 1. Tab A logs in (`cookieSet: false`) -> `nnr_mt_1` in Tab A's sessionStorage.
    currentSessionStore = tabASessionStore
    const tabA = await loadTabModule()
    await tabA.loginWithPassword('', 'owner-pass')
    for (const ch of FakeBroadcastChannel.channels.get('nuonuo:auth-sync:v1') ?? []) {
      if (!channelToStore.has(ch)) channelToStore.set(ch, tabASessionStore)
    }
    const profileId = tabA.getConnection().activeProfileId!
    expect(tabASessionStore.getItem(`nuonuo:refresh:${profileId}`)).toBe('nnr_mt_1')
    expect(tabBSessionStore.getItem(`nuonuo:refresh:${profileId}`)).toBeNull()

    // 2. Tab B opens fresh (empty tabBSessionStore!) and adopts session from Tab A over same-origin BroadcastChannel.
    currentSessionStore = tabBSessionStore
    const tabB = await loadTabModule()
    const bootP = tabB.bootstrapConnection()
    for (const ch of FakeBroadcastChannel.channels.get('nuonuo:auth-sync:v1') ?? []) {
      if (!channelToStore.has(ch)) channelToStore.set(ch, tabBSessionStore)
    }
    await bootP
    expect(tabB.getConnection().status).toBe('ready')
    expect(tabB.getConnection().accessToken).toBe('nna_mt_1')
    expect(tabBSessionStore.getItem(`nuonuo:refresh:${profileId}`)).toBe('nnr_mt_1')

    // 3. Tab B (visible foreground tab) hits minute-13 proactive refresh FIRST -> rotates `nnr_mt_1 -> nnr_mt_2` cleanly
    //    and syncs `nnr_mt_2` back to Tab A's sessionStorage via BroadcastChannel!
    const nextB = await tabB.refreshSession(undefined, { staleToken: 'nna_mt_1' })
    expect(nextB).toBe('nna_mt_2')
    expect(tabB.getConnection().status).toBe('ready')
    await new Promise(r => setTimeout(r, 25))

    currentSessionStore = tabASessionStore
    expect(tabA.getConnection().accessToken).toBe('nna_mt_2')
    expect(tabASessionStore.getItem(`nuonuo:refresh:${profileId}`)).toBe('nnr_mt_2')

    // 4. Even after Tab B is closed, Tab A refreshes cleanly at minute 26 (`nnr_mt_2 -> nnr_mt_3`) with zero replay!
    for (const [ch, store] of channelToStore) {
      if (store === tabBSessionStore) ch.close()
    }
    const nextA = await tabA.refreshSession(undefined, { staleToken: 'nna_mt_2' })
    expect(nextA).toBe('nna_mt_3')
    expect(replayCount).toBe(0)

    // Security invariant: localStorage still contains ZERO access or refresh tokens!
    for (let i = 0; i < localStore.length; i++) {
      const v = localStore.getItem(localStore.key(i)!) ?? ''
      expect(v).not.toContain('nna_')
      expect(v).not.toContain('nnr_')
    }
  })
})

describe('SSE instant message cache upsert (live.ts)', () => {
  const conv: Conversation = {
    id: 'cnv_1',
    title: '测试',
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    source: 'owner',
    origin: 'owner',
    threadId: null,
    meta: {},
  }
  const msg = (id: string, content: string): Message => ({
    id,
    conversationId: 'cnv_1',
    role: 'assistant',
    content,
    meta: {},
    ticketId: null,
    triggerId: null,
    createdAt: 100,
  })

  it('appends new SSE messages and updates existing ones in place without duplicating', () => {
    expect(upsertConversationMessage(undefined, msg('m1', 'hi'))).toBeUndefined()

    const initial = { conversation: conv, messages: [msg('m1', 'hello')] }
    const appended = upsertConversationMessage(initial, msg('m2', 'world'))!
    expect(appended.messages.map(m => `${m.id}:${m.content}`)).toEqual(['m1:hello', 'm2:world'])
    expect(initial.messages).toHaveLength(1)

    const updated = upsertConversationMessage(appended, msg('m2', 'world (edited)'))!
    expect(updated.messages.map(m => `${m.id}:${m.content}`)).toEqual(['m1:hello', 'm2:world (edited)'])
  })

  it('polls only while waiting for a reply and stops immediately once answered or idle', () => {
    const now = 1_700_000_050_000
    const userMsg = (createdAt: number): Message => ({ ...msg('u1', 'hi'), role: 'user', createdAt })
    const assistantMsg = (createdAt: number): Message => ({ ...msg('a1', 'hello'), role: 'assistant', createdAt })

    // Idle conversation (assistant already replied) -> zero polling.
    expect(pendingReplyPollInterval({
      messages: [userMsg(now - 5_000), assistantMsg(now - 2_000)],
      routerBusy: false,
      working: false,
      awaitingDelivery: false,
      connected: true,
      lastSentAt: now - 5_000,
      now,
    })).toBe(false)

    // User just sent a message and assistant has not replied yet -> gentle safety poll (faster if SSE disconnected).
    expect(pendingReplyPollInterval({
      messages: [userMsg(now - 3_000)],
      routerBusy: false,
      working: false,
      awaitingDelivery: false,
      connected: true,
      lastSentAt: now - 3_000,
      now,
    })).toBe(3_500)

    expect(pendingReplyPollInterval({
      messages: [userMsg(now - 3_000)],
      routerBusy: false,
      working: false,
      awaitingDelivery: false,
      connected: false,
      lastSentAt: now - 3_000,
      now,
    })).toBe(1_500)

    // Newly sent message before thread query hydrated (`messages: undefined`) still polls until settled.
    expect(pendingReplyPollInterval({
      messages: undefined,
      routerBusy: false,
      working: false,
      awaitingDelivery: false,
      connected: true,
      lastSentAt: now - 1_000,
      now,
    })).toBe(3_500)

    // Old unanswered message (> 2 min ago) -> zero idle polling.
    expect(pendingReplyPollInterval({
      messages: [userMsg(now - 180_000)],
      routerBusy: false,
      working: false,
      awaitingDelivery: false,
      connected: true,
      lastSentAt: 0,
      now,
    })).toBe(false)
  })
})

describe('connection generation guard & cache reset callbacks (connection.ts)', () => {
  it('fires onConnectionReset on disconnect and discards stale in-flight refresh results after switching/logging out', async () => {
    const localStore = new FakeStorage()
    const sessionStore = new FakeStorage()
    vi.stubGlobal('localStorage', localStore)
    vi.stubGlobal('sessionStorage', sessionStore)
    vi.stubGlobal('location', { origin: 'http://127.0.0.1:7420', protocol: 'http:', hash: '#/', href: 'http://127.0.0.1:7420/#/' })
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel' })

    let resolveSlowRefresh!: (res: Response) => void
    let callCount = 0
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/auth/refresh')) {
        callCount += 1
        if (callCount === 1) {
          return Promise.resolve(new Response(JSON.stringify({
            accessToken: 'nna_initial',
            expiresAt: Date.now() + 60_000,
            refreshToken: 'nnr_initial',
            refreshExpiresAt: Date.now() + 86_400_000,
            device: { id: 'dev_a', name: 'A', kind: 'web', scopes: ['admin'] },
            session: { id: 'ses_a' },
          }), { status: 200, headers: { 'content-type': 'application/json' } }))
        }
        return new Promise<Response>(resolve => { resolveSlowRefresh = resolve })
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }))
    }))

    vi.resetModules()
    const conn = await import('./connection')
    let resetCount = 0
    const off = conn.onConnectionReset(() => { resetCount += 1 })
    try {
      await conn.bootstrapConnection()
      expect(conn.getConnection().status).toBe('ready')
      expect(conn.getConnection().accessToken).toBe('nna_initial')

      // Start an in-flight refresh, then disconnect BEFORE it resolves.
      const slowRefreshP = conn.refreshSession(undefined, { staleToken: 'nna_initial' })
      await new Promise(r => setTimeout(r, 10))
      await conn.disconnectCurrent(false)
      expect(resetCount).toBeGreaterThanOrEqual(1)
      expect(conn.getConnection().status).toBe('unauthenticated')

      // Even when the stale in-flight refresh eventually resolves with a token, generation mismatch MUST discard it!
      resolveSlowRefresh(new Response(JSON.stringify({
        accessToken: 'nna_zombie_from_old_server',
        expiresAt: Date.now() + 60_000,
        refreshToken: 'nnr_zombie',
        refreshExpiresAt: Date.now() + 86_400_000,
        device: { id: 'dev_a', name: 'A', kind: 'web', scopes: ['admin'] },
        session: { id: 'ses_a' },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      const result = await slowRefreshP
      expect(result).toBeNull()
      expect(conn.getConnection().status).toBe('unauthenticated')
      expect(conn.getConnection().accessToken).toBe('')
    } finally {
      off()
      vi.unstubAllGlobals()
    }
  })
})
