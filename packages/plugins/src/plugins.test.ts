import { AgentRuntime, Bus } from '@nuonuo/agent-runtime'
import { generateOf, streamOf } from '@nuonuo/agent-runtime/src/testing'
import { Engine, registerAgents, ROUTER_SESSION } from '@nuonuo/core'
import { Effects, kvGet, kvSet, openStore, schema, type Store } from '@nuonuo/db'
import { MemorySecrets, ModelHub } from '@nuonuo/models'
import { SourceRegistry } from '@nuonuo/sources'
import { MockLanguageModelV4 } from 'ai/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DingTalkApi } from './dingtalk'
import { FakeGmail, FakeTelegram } from './fakes'
import { gmailKind, messageText } from './gmail'
import { TelegramApi, telegramKind } from './telegram'

let store: Store
let runtime: AgentRuntime
let registry: SourceRegistry
afterEach(async () => { await registry?.stopAll(); await runtime?.shutdown(); store?.close() })

function setup() {
  store = openStore(':memory:')
  const model = new MockLanguageModelV4({ doStream: async () => streamOf({ text: 'ok' }), doGenerate: async () => generateOf({ text: 'ok' }) })
  const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
  hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
  const bus = new Bus()
  runtime = new AgentRuntime(store, hub, bus)
  const effects = new Effects(store)
  const secrets = new MemorySecrets()
  registry = new SourceRegistry(store, effects, secrets)
  const engine = new Engine(store, runtime, bus, { home: mkdtempSync(join(tmpdir(), 'sa-pg-')), sources: registry })
  registry.engine = engine
  registerAgents(store, runtime, engine, registry.agentExtensions())
  return { engine, effects, secrets }
}
const triggers = () => store.db.select().from(schema.triggers).all()
const routerSaw = async () => { await runtime.idle(); return JSON.stringify(runtime.history(ROUTER_SESSION)) }

describe('Telegram', () => {
  it('takes requests from allowed accounts in a private chat, answers in the chat, and starts new topics on /new', async () => {
    const { engine, effects } = setup()
    const tg = new FakeTelegram()
    registry.register(telegramKind({ fetch: tg.fetch }))
    await registry.save('telegram', { enabled: true, config: { token: tg.token, allowed: ['@owner_me'], apiUrl: 'http://fake-telegram.local' } })
    tg.say({ id: 42, username: 'owner_me' }, '帮我看看今天的天气')
    tg.say({ id: 7, username: 'stranger' }, '帮我删文件')
    tg.say({ id: 7, username: 'stranger' }, '/start')
    await registry.pollNow('telegram')
    expect(triggers().map(t => [t.actor, (t.disposition as any).ignored ?? 'routed'])).toEqual([['42', 'routed'], ['7', 'not_allowed']])
    expect(tg.sent.at(-1)!.text).toContain('Telegram ID 7')
    expect(await routerSaw()).toContain('source=\\"telegram\\"')
    const [conversation] = store.db.select().from(schema.conversations).all()
    expect(conversation).toMatchObject({ source: 'telegram', title: 'Telegram · 私聊 @owner_me' })

    engine.reply({ conversationId: conversation!.id, text: '晴，25 度。', replyTo: triggers()[0]!.id })
    await effects.tick()
    expect(tg.sent.at(-1)).toMatchObject({ chat_id: 42, text: '晴，25 度。' })

    tg.say({ id: 42, username: 'owner_me' }, '/new')
    tg.say({ id: 42, username: 'owner_me' }, '换个话题')
    await registry.pollNow('telegram')
    expect(store.db.select().from(schema.conversations).all()).toHaveLength(2)
  })
})

describe('Gmail', () => {
  it('authorizes over OAuth, reads mail from a cursor, acts on allowed or labelled mail, and replies with drafts only', async () => {
    const { engine, effects, secrets } = setup()
    const gm = new FakeGmail()
    registry.register(gmailKind({ fetch: gm.fetch }))
    const base = 'http://fake-google.local'
    await registry.save('gmail', { enabled: false, config: { clientId: 'cid', clientSecret: 'csecret', allowedSenders: ['boss@work.com'], apiUrl: base, authUrl: `${base}/auth`, tokenUrl: `${base}/token` } })

    const origin = 'http://127.0.0.1:7420'
    const start = await registry.http('gmail', new Request(`${origin}/api/sources/gmail/http/oauth/start`), 'oauth/start', { public: false, origin })
    const { url } = await start!.json() as { url: string }
    const state = new URL(url).searchParams.get('state')!
    expect(new URL(url).searchParams.get('code_challenge_method')).toBe('S256')
    expect(registry.list().find(s => s.id === 'gmail')).toMatchObject({ authorized: false, actions: [{ id: 'authorize' }] })
    expect(new URL(url).searchParams.get('redirect_uri')).toBe(`${origin}/plugin/gmail/oauth/callback`)
    expect((await registry.http('gmail', new Request(`${origin}/plugin/gmail/oauth/callback?code=x&state=forged`), 'oauth/callback', { public: true, origin }))!.status).toBe(400)
    const done = await registry.http('gmail', new Request(`${origin}/plugin/gmail/oauth/callback?code=${gm.issuedCode}&state=${state}`), 'oauth/callback', { public: true, origin })
    expect(done!.status).toBe(302)
    expect(secrets.get('source:gmail:runtime:refresh_token')).toBe(gm.refreshToken)
    expect(registry.list().find(s => s.id === 'gmail')!.actions.map(a => a.id)).toEqual(['reauthorize', 'disconnect'])

    await registry.save('gmail', { enabled: true, config: { clientId: 'cid', clientSecret: '••••••', allowedSenders: ['boss@work.com'], apiUrl: base, calendarUrl: `${base}/calendar/v3`, authUrl: `${base}/auth`, tokenUrl: `${base}/token` } })
    await registry.pollNow('gmail') // remembers the account and the cursor
    gm.receive('Boss <boss@work.com>', '周报', '请把本周的周报整理一下发我')
    const spam = gm.receive('Shop <deals@shop.com>', '大促', '全场五折')
    gm.receive('Me <me@example.com>', '提醒自己', '帮我查下航班')
    await registry.pollNow('gmail')
    expect(triggers().map(t => [t.actor, (t.disposition as any).ignored ?? 'routed'])).toEqual([
      ['boss@work.com', 'routed'], ['deals@shop.com', 'not_allowed'], ['me@example.com', 'routed']])
    gm.label(spam.id, 'Label_7') // the owner labels a mail "nuonuo"
    await registry.pollNow('gmail')
    expect(await routerSaw()).toContain('主题：大促')

    const conversationId = engine.conversationOfThread('gmail:t1')!
    engine.reply({ conversationId, text: '好的，周报周五前给您。', replyTo: triggers()[0]!.id })
    await effects.tick()
    expect(gm.drafts).toHaveLength(1)
    expect(gm.drafts[0]).toMatchObject({ threadId: 't1' })
    expect(gm.drafts[0]!.raw).toContain('In-Reply-To: <m1@mail>')
    expect(Buffer.from(gm.drafts[0]!.raw.split('\r\n\r\n')[1]!, 'base64').toString()).toBe('好的，周报周五前给您。')
    const sent = store.db.select().from(schema.messages).all().find(m => m.content.startsWith('好的，周报'))
    expect(sent!.meta).toMatchObject({ via: 'gmail', delivery: 'sent' })

    // Google Calendar is a backend of the shared calendar tools, not tools of Gmail's own.
    const [google] = registry.calendars()
    expect(google).toMatchObject({ id: 'gmail', label: 'Google 日历' })
    expect(Object.keys(registry.agentExtensions().workerTools!({ id: 'tkt_1' } as any, {} as any)).filter(n => n.startsWith('gcal'))).toEqual([])
    expect(await google!.list({ from: '2026-11-12T00:00:00Z', to: '2026-11-15T00:00:00Z' })).toEqual([
      { id: 'e1', title: '周会', start: '2026-11-12T02:00:00Z', end: '2026-11-12T03:00:00Z' },
      { id: 'e2', title: '年假', start: '2026-11-13', end: '2026-11-14', allDay: true },
    ])
    expect(await google!.add!({ title: '体检', start: '2026-11-14T09:00:00+08:00', end: '2026-11-14T10:00:00+08:00' })).toEqual({ id: 'e3', url: 'https://calendar.google.com/event?eid=e3' })
    await google!.add!({ title: '出差', start: '2026-11-20T00:00:00+08:00', end: '2026-11-22T00:00:00+08:00', allDay: true })
    expect(gm.events.slice(2).map(e => [e.summary, e.start])).toEqual([['体检', { dateTime: '2026-11-14T01:00:00.000Z' }], ['出差', { date: '2026-11-20' }]])

    await registry.http('gmail', new Request(`${origin}/api/sources/gmail/http/oauth/disconnect`, { method: 'POST' }), 'oauth/disconnect', { public: false, origin })
    expect(secrets.get('source:gmail:runtime:refresh_token')).toBeUndefined()
    expect(gm.revoked).toEqual([gm.refreshToken])
    expect(registry.list().find(s => s.id === 'gmail')!.authorized).toBe(false)
    await expect(registry.pollNow('gmail')).rejects.toThrow('还没有授权 Gmail')
  })

  it('reads text out of html-only mail', () => {
    const html = Buffer.from('<html><style>x{}</style><p>你好<br>世界</p></html>').toString('base64url')
    expect(messageText({ id: '1', threadId: 't', payload: { mimeType: 'text/html', body: { data: html } } })).toBe('你好\n世界')
  })

  it('reads one bound thread read-only through the follow-up bridge with SENT/DRAFT, auto-reply and bounce markers', async () => {
    setup()
    const gm = new FakeGmail()
    const base = 'http://fake-google.local'
    const origin = 'http://127.0.0.1:7420'
    registry.register(gmailKind({ fetch: gm.fetch }))
    await registry.save('gmail', { enabled: false, config: { clientId: 'cid', clientSecret: 'csecret', allowedSenders: [], apiUrl: base, authUrl: `${base}/auth`, tokenUrl: `${base}/token` } })
    const start = await registry.http('gmail', new Request(`${origin}/api/sources/gmail/http/oauth/start`), 'oauth/start', { public: false, origin })
    const state = new URL((await start!.json() as { url: string }).url).searchParams.get('state')!
    expect((await registry.http('gmail', new Request(`${origin}/plugin/gmail/oauth/callback?code=${gm.issuedCode}&state=${state}`), 'oauth/callback', { public: true, origin }))!.status).toBe(302)
    await registry.save('gmail', { enabled: true, config: { clientId: 'cid', clientSecret: '••••••', allowedSenders: [], apiUrl: base, authUrl: `${base}/auth`, tokenUrl: `${base}/token` } })
    await registry.pollNow('gmail')

    const bridge = (body: unknown, info: { public?: boolean } = {}) => registry.http('gmail', new Request(`${origin}/followup/read`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), 'followup/read', { public: info.public === true, origin })
    // Public access is refused outright.
    expect(await bridge({ op: 'account' }, { public: true })).toBeUndefined()
    expect(await (await bridge({ op: 'account' }))!.json()).toMatchObject({ status: 'ok', account: gm.email })

    const anchor = gm.sent('Xiao Lin <xiaolin@example.com>', '询价单 #42', '请确认报价', { threadId: 't-follow', date: 1_000 })
    gm.draft('t-follow', 'xiaolin@example.com', 'Re: 询价单 #42', '未发送草稿')
    const reply = gm.receive('Xiao Lin <xiaolin@example.com>', 'Re: 询价单 #42', '收到，稍后确认', { threadId: 't-follow', date: 2_000 })
    gm.receive('Xiao Lin <xiaolin@example.com>', '自动回复：休假中', 'Out of office', { threadId: 't-follow', date: 3_000, headers: { 'Auto-Submitted': 'auto-replied' } })
    gm.receive('Mail Delivery Subsystem <mailer-daemon@googlemail.com>', 'Delivery Status Notification', 'failed', { threadId: 't-follow', date: 4_000, headers: { 'Content-Type': 'multipart/report' } })

    const before = gm.requests.length
    const res = await bridge({ op: 'thread', accountEmail: gm.email, threadId: 't-follow', includeBodies: true })
    expect(res!.status).toBe(200)
    const snap = await res!.json() as any
    expect(snap).toMatchObject({ status: 'ok', account: gm.email })
    expect(snap.messages).toHaveLength(5)
    expect(snap.messages[0]).toMatchObject({ id: anchor.id, isSent: true, isDraft: false, from: 'me@example.com' })
    expect(snap.messages[0].recipients).toEqual([{ email: 'xiaolin@example.com', name: 'Xiao Lin' }])
    expect(snap.messages[1]).toMatchObject({ isDraft: true, isSent: false })
    expect(snap.messages[1].body).toBeUndefined()
    expect(snap.messages[2]).toMatchObject({ id: reply.id, isSent: false, isDraft: false, from: 'xiaolin@example.com' })
    expect(snap.messages[2].body).toContain('稍后确认')
    expect(snap.messages[3]).toMatchObject({ autoReply: true })
    expect(snap.messages[4]).toMatchObject({ bounce: true })
    // Read-only: only GETs on profile/threads/messages, never drafts or send.
    expect(gm.drafts).toHaveLength(0)
    expect(gm.requests.slice(before).every(r => r.startsWith('GET ') && !r.includes('/drafts') && !r.includes('/send'))).toBe(true)

    // Missing thread → thread_missing; transient 503 → network retryable; network failure → network retryable.
    expect(await (await bridge({ op: 'thread', accountEmail: gm.email, threadId: 'nope' }))!.json()).toMatchObject({ status: 'thread_missing' })
    gm.threadFailures = [503]
    expect(await (await bridge({ op: 'thread', accountEmail: gm.email, threadId: 't-follow' }))!.json()).toMatchObject({ status: 'network', retryable: true })
    gm.threadFailures = [0]
    expect(await (await bridge({ op: 'thread', accountEmail: gm.email, threadId: 't-follow' }))!.json()).toMatchObject({ status: 'network', retryable: true })
    expect(await (await bridge({ op: 'thread', accountEmail: gm.email, threadId: 't-follow' }))!.json()).toMatchObject({ status: 'ok' })
  })

  it('stops reading on account switch or revoked authorization without issuing a thread request', async () => {
    setup()
    const gm = new FakeGmail()
    const base = 'http://fake-google.local'
    const origin = 'http://127.0.0.1:7420'
    registry.register(gmailKind({ fetch: gm.fetch }))
    await registry.save('gmail', { enabled: false, config: { clientId: 'cid', clientSecret: 'csecret', allowedSenders: [], apiUrl: base, authUrl: `${base}/auth`, tokenUrl: `${base}/token` } })
    const start = await registry.http('gmail', new Request(`${origin}/api/sources/gmail/http/oauth/start`), 'oauth/start', { public: false, origin })
    const state = new URL((await start!.json() as { url: string }).url).searchParams.get('state')!
    await registry.http('gmail', new Request(`${origin}/plugin/gmail/oauth/callback?code=${gm.issuedCode}&state=${state}`), 'oauth/callback', { public: true, origin })
    await registry.save('gmail', { enabled: true, config: { clientId: 'cid', clientSecret: '••••••', allowedSenders: [], apiUrl: base, authUrl: `${base}/auth`, tokenUrl: `${base}/token` } })
    await registry.pollNow('gmail')
    const bridge = (body: unknown) => registry.http('gmail', new Request(`${origin}/followup/read`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), 'followup/read', { public: false, origin })

    gm.sent('Xiao Lin <xiaolin@example.com>', '询价单', '正文', { threadId: 't1', date: 1_000 })
    // Account switched: account_changed with zero thread reads.
    gm.switchAccount('other@example.com')
    let before = gm.requests.length
    expect(await (await bridge({ op: 'thread', accountEmail: 'me@example.com', threadId: 't1' }))!.json()).toMatchObject({ status: 'account_changed' })
    expect(gm.requests.slice(before).filter(r => r.includes('/threads'))).toEqual([])
    expect(gm.requests.slice(before).every(r => r.startsWith('GET '))).toBe(true)

    // API 401 (OAuth revoked upstream): auth_revoked with zero thread reads.
    gm.switchAccount('me@example.com')
    gm.apiStatus = 401
    before = gm.requests.length
    expect(await (await bridge({ op: 'thread', accountEmail: 'me@example.com', threadId: 't1' }))!.json()).toMatchObject({ status: 'auth_revoked' })
    expect(gm.requests.slice(before).filter(r => r.includes('/threads'))).toEqual([])
    gm.apiStatus = undefined

    // Disconnect (撤权): auth_revoked with zero requests at all.
    await registry.http('gmail', new Request(`${origin}/api/sources/gmail/http/oauth/disconnect`, { method: 'POST' }), 'oauth/disconnect', { public: false, origin })
    before = gm.requests.length
    expect(await (await bridge({ op: 'thread', accountEmail: 'me@example.com', threadId: 't1' }))!.json()).toMatchObject({ status: 'auth_revoked' })
    expect(gm.requests.length).toBe(before)
  })

  it('never reads attachment parts as message text', () => {
    const text = Buffer.from('正文').toString('base64url')
    const attach = Buffer.from('secret attachment').toString('base64url')
    const m = {
      id: '1', threadId: 't',
      payload: { mimeType: 'multipart/mixed', parts: [
        { mimeType: 'text/plain', body: { data: text } },
        { mimeType: 'text/plain', filename: 'notes.txt', body: { data: attach, attachmentId: 'att1' } },
      ] },
    }
    expect(messageText(m)).toBe('正文')
  })
})

describe('channel API safeguards', () => {
  it('refreshes a cached DingTalk access token once after an auth failure', async () => {
    let issued = 0
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/v1.0/oauth2/accessToken') return Response.json({ accessToken: `token-${++issued}`, expireIn: 7200 })
      if (path === '/v1.0/test') {
        const sent = new Headers(init?.headers).get('x-acs-dingtalk-access-token')
        return sent === 'token-2' ? Response.json({ ok: true }) : Response.json({ code: '40014', message: 'token expired' }, { status: 401 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch
    const api = new DingTalkApi('https://fake-dingtalk.local', 'id', 'secret', fetchImpl)
    expect(await api.call('/v1.0/test', {})).toEqual({ ok: true })
    expect(issued).toBe(2)
  })

  it('redacts the Telegram bot token from API errors', async () => {
    const token = '123456:secret-token'
    const api = new TelegramApi('https://api.telegram.org', token, (async () => {
      throw new Error(`request failed: https://api.telegram.org/bot${token}/getMe`)
    }) as unknown as typeof fetch)
    let message = ''
    try { await api.call('getMe') } catch (error) { message = (error as Error).message }
    expect(message).toContain('bot***')
    expect(message).not.toContain(token)
  })
})


describe('Gmail background pause/resume (B3/N3/AbortSignal)', () => {
  const config = (base: string) => ({ clientId: 'cid', clientSecret: 'csecret', allowedSenders: ['boss@work.com'], triggerLabel: 'nuonuo', pollSeconds: 3600, apiUrl: base, calendarUrl: `${base}/calendar/v3`, authUrl: `${base}/auth`, tokenUrl: `${base}/token` })

  it('advances the history cursor on resume without replaying paused-period backlog mail', async () => {
    const { secrets } = setup()
    const gm = new FakeGmail()
    registry.register(gmailKind({ fetch: gm.fetch }))
    const base = 'http://fake-google.local'
    await registry.save('gmail', { enabled: false, config: config(base) })
    secrets.set('source:gmail:runtime:refresh_token', gm.refreshToken)
    kvSet(store, 'source:gmail:email', 'me@example.com')
    kvSet(store, 'source:gmail:historyId', '100')
    let paused = true
    registry.setPauseCheck(id => paused && id === 'gmail')
    await registry.save('gmail', { enabled: true, config: config(base) })
    await registry.syncPaused() // paused: no start, no network
    expect(gm.requests).toEqual([])
    // Mail arrives during the pause: this backlog must not be replayed after resume.
    gm.receive('Boss <boss@work.com>', '暂停期间积压', '不该补报')
    gm.receive('Boss <boss@work.com>', '暂停期间积压2', '不该补报2')
    paused = false
    await registry.syncPaused()
    for (let i = 0; i < 60; i++) {
      if (gm.requests.some(r => r.startsWith('GET /history'))) break
      await new Promise(r => setTimeout(r, 20))
    }
    await new Promise(r => setTimeout(r, 60))
    expect(gm.requests).toContain('GET /profile')
    expect(gm.requests.filter(r => r.includes('/messages/'))).toEqual([])
    expect(triggers()).toEqual([])
    expect(kvGet(store, 'source:gmail:historyId')).toBe('102')
    // A new mail arriving after resume is processed normally.
    gm.receive('Boss <boss@work.com>', '恢复后的新邮件', '这封要处理')
    await registry.pollNow('gmail')
    expect(triggers().map(t => t.text)).toEqual([expect.stringContaining('恢复后的新邮件')])
    await registry.stopAll()
  })

  it('aborts an in-flight follow-up bridge request and issues zero further network requests', async () => {
    setup()
    const gm = new FakeGmail()
    const ctx = (signal: AbortSignal, extraState: Record<string, unknown> = {}) => {
      const map = new Map<string, unknown>(Object.entries(extraState))
      return {
        id: 'gmail', config: config('http://fake-google.local'), signal,
        state: { get: (k: string) => map.get(k), set: (k: string, v: unknown) => { map.set(k, v) } },
        facts() {}, health() {}, log() {},
        secret: { get: (n: string) => n === 'refresh_token' ? gm.refreshToken : undefined, set() {}, delete() {} },
        engine: { receive: () => ({ status: 'stored', deliveredTo: [], routed: false }) },
      } as any
    }
    let hang = (_url: string) => false
    let started: (() => void) | undefined
    const startedPromise = () => new Promise<void>(resolve => { started = resolve })
    let calls = 0
    const signals: AbortSignal[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls++
      if (init?.signal) signals.push(init.signal)
      if (hang(url)) {
        started?.()
        return await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal
          const fail = () => reject(sig?.reason ?? new Error('aborted'))
          if (sig?.aborted) fail(); else sig?.addEventListener('abort', fail, { once: true })
        })
      }
      return gm.fetch(input, init)
    }
    const kind = gmailKind({ fetch: fetchImpl })

    // 1) followupBridge: abort while threads.get is in flight.
    hang = url => url.includes('/threads/t-hang')
    const ctrl = new AbortController()
    const p = startedPromise()
    const req = new Request('http://nuonuo.local/followup/read', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'thread', accountEmail: gm.email, threadId: 't-hang' }), signal: ctrl.signal,
    })
    const pending = kind.http!(ctx(ctrl.signal), req, 'followup/read', { public: false, origin: 'http://nuonuo.local' })
    await p
    const beforeAbort = calls
    ctrl.abort()
    const result = await (await pending)!.json() as any
    expect(result.status).toBe('network')
    expect(signals.at(-1)!.aborted).toBe(true)
    await new Promise(r => setTimeout(r, 40))
    expect(calls).toBe(beforeAbort) // zero further requests after abort
    expect(gm.requests.filter(r => r.includes('/messages/'))).toEqual([])

    // 2) pollOnce loop: abort while history is in flight; no further requests or triggers.
    let received = 0
    const ctrl2 = new AbortController()
    const ctx2 = ctx(ctrl2.signal, { email: 'me@example.com', historyId: '100' })
    ctx2.engine = { receive: () => { received++; return { status: 'stored', deliveredTo: [], routed: false } } }
    hang = url => url.includes('/history')
    const p2 = startedPromise()
    const stop = kind.start!(ctx2)
    await p2
    const callsBefore = calls
    ctrl2.abort()
    await new Promise(r => setTimeout(r, 60))
    expect(signals.at(-1)!.aborted).toBe(true)
    expect(calls).toBe(callsBefore)
    expect(received).toBe(0)
    stop?.()
  })

  it('R2-2: keeps the pending resume cursor sync across /profile failure and never polls the old history cursor', async () => {
    setup()
    const gm = new FakeGmail()
    const map = new Map<string, unknown>([['email', 'me@example.com'], ['historyId', '100']])
    const state = { get: (k: string) => map.get(k), set: (k: string, v: unknown) => { map.set(k, v) } }
    let profileCalls = 0
    let failProfile = true
    let historyCalls = 0
    const historyStarts: string[] = []
    let received = 0
    const healths: string[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/profile')) { profileCalls++; if (failProfile) throw new Error('temporary profile failure') }
      if (url.includes('/history')) { historyCalls++; historyStarts.push(new URL(url, 'http://x').searchParams.get('startHistoryId') ?? '') }
      return gm.fetch(input, init)
    }
    const kind = gmailKind({ fetch: fetchImpl })
    const ctrl = new AbortController()
    const ctx: any = {
      id: 'gmail',
      config: { clientId: 'cid', clientSecret: 'csecret', allowedSenders: ['boss@work.com'], triggerLabel: 'nuonuo', pollSeconds: 30, apiUrl: 'http://fake-google.local', calendarUrl: 'http://fake-google.local/calendar/v3', authUrl: 'http://fake-google.local/auth', tokenUrl: 'http://fake-google.local/token' },
      signal: ctrl.signal, state, facts() {}, health(status: string, detail?: string) { healths.push(`${status}:${detail ?? ''}`) }, log() {},
      secret: { get: (n: string) => n === 'refresh_token' ? gm.refreshToken : undefined, set() {}, delete() {} },
      engine: { receive: () => { received++; return { status: 'stored', deliveredTo: [], routed: false } } },
    }
    // Backlog arrives during the pause.
    gm.receive('Boss <boss@work.com>', '暂停期间积压', '不该补报')
    const stop = kind.start!(ctx, { resumed: true })
    for (let i = 0; i < 60 && profileCalls < 1; i++) await new Promise(r => setTimeout(r, 20))
    expect(profileCalls).toBe(1)
    expect(historyCalls).toBe(0)
    expect(received).toBe(0)
    expect(map.get('pendingResumeSync')).toBe(true)
    expect(healths.some(h => h.startsWith('error:') && h.includes('恢复游标推进失败'))).toBe(true)
    // Retry succeeds: cursor advances to 101 before any /history poll; backlog is not replayed.
    failProfile = false
    for (let i = 0; i < 120 && historyCalls < 1; i++) await new Promise(r => setTimeout(r, 30))
    expect(map.get('pendingResumeSync')).toBeNull()
    expect(map.get('historyId')).toBe('101')
    expect(historyStarts).toEqual(['101'])
    expect(received).toBe(0)
    // New mail after resume is processed normally on the next poll (cursor 101 -> 102).
    gm.receive('Boss <boss@work.com>', '恢复后的新邮件', '这封要处理')
    await kind.poll!(ctx)
    expect(received).toBe(1)
    expect(map.get('historyId')).toBe('102')
    stop?.()
  })
})
