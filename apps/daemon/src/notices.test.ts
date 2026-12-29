import { Bus } from '@nuonuo/agent-runtime'
import { Feed, type Ideas, type Reviewer } from '@nuonuo/core'
import { newId, openStore, schema, type Store } from '@nuonuo/db'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { clearChats, exportAll, privacySettings, pruneChats, pruneRuntime, savePrivacySettings } from './data'
import type { SourceRegistry } from '@nuonuo/sources'
import { allowed, appSink, channelSink, DEFAULT_NOTIFY, isQuiet, type Notice, Notices, notifySettings, saveNotifySettings } from './notices'

let store: Store
afterEach(() => store?.close())

const at = (h: number, m = 0) => new Date(2026, 10, 10, h, m)

describe('notification settings', () => {
  it('quiet hours run over midnight, and only what waits for an OK gets through them', () => {
    const q = { on: true, from: '23:00', to: '08:00' }
    expect(isQuiet(q, at(23, 30))).toBe(true)
    expect(isQuiet(q, at(7, 59))).toBe(true)
    expect(isQuiet(q, at(8))).toBe(false)
    expect(isQuiet({ ...q, from: '13:00', to: '14:00' }, at(13, 30))).toBe(true)
    expect(isQuiet({ ...q, on: false }, at(23, 30))).toBe(false)
    const s = { ...DEFAULT_NOTIFY, quiet: q }
    expect(allowed(s, 'feed', at(2))).toBe(false)
    expect(allowed(s, 'approval', at(2))).toBe(true)
    expect(allowed({ ...DEFAULT_NOTIFY, feed: false }, 'feed', at(12))).toBe(false)
    expect(allowed({ ...DEFAULT_NOTIFY, banner: false }, 'message', at(12))).toBe(false)
    expect(allowed({ ...DEFAULT_NOTIFY, banner: false }, 'approval', at(12))).toBe(true)
  })

  it('keeps old saved settings compatible: mute defaults off and an old partial save preserves it', () => {
    store = openStore(':memory:')
    // Simulate an old client that never sent `muted`.
    store.sqlite.prepare("INSERT INTO kv (key, value) VALUES ('settings:notify', ?)").run(JSON.stringify({ message: true, price: true, feed: true, ideas: true, banner: true, sound: false, tone: 'nuonuo', badge: true, quiet: { on: false, from: '23:00', to: '08:00' } }))
    expect(notifySettings(store).muted).toBe(false)
    saveNotifySettings(store, { muted: true })
    saveNotifySettings(store, { feed: false })
    expect(notifySettings(store)).toMatchObject({ muted: true, feed: false })
  })

  it('turns new 动态 into notices by kind, once, and leaves out what is switched off', () => {
    store = openStore(':memory:')
    const bus = new Bus()
    const sent: Notice[] = []
    bus.on(e => { if (e.type === 'notice') sent.push(e as unknown as Notice) })
    let now = at(12).getTime()
    const feed = new Feed(store, () => now, () => bus.emit({ type: 'feed.updated' }))
    const ideas = { batch: () => null } as unknown as Ideas
    const reviewer = { pending: () => [] } as unknown as Reviewer
    new Notices(store, bus, { feed, ideas, reviewer, ticketConversation: () => null }, () => now).register()
    now += 1_000
    feed.post({ title: '机票便宜了 ¥180', card: { value: 1999, was: 2179, unit: '¥' } })
    expect(sent.map(n => [n.kind, n.title, n.hash])).toEqual([['price', '机票便宜了 ¥180', '/activity']])
    saveNotifySettings(store, { feed: false })
    now += 1_000
    feed.post({ title: 'issue 有新回复' })
    expect(sent).toHaveLength(1)
    bus.emit({ type: 'feed.updated' })
    expect(sent).toHaveLength(1)
  })
})

describe('notice sinks', () => {
  it('sends notices to every sink, and to a chat app only what did not already reach that chat', () => {
    const out: { source: string; threadId: string; text: string }[] = []
    const sources = {
      noticeTargets: () => [{ source: 'telegram', threadId: 'telegram:42:0' }],
      approvalsIn: (s: string) => s === 'telegram',
      send: (m: { source: string; threadId: string; text: string }) => out.push({ source: m.source, threadId: m.threadId, text: m.text }),
    } as unknown as SourceRegistry
    const sink = channelSink(sources)
    const n = (kind: Notice['kind'], origin?: string): Notice => ({ type: 'notice', id: `${kind}:1`, kind, title: '糯糯', body: '好了', hash: '/', silent: true, chime: false, ...(origin ? { origin } : {}) })
    sink.deliver(n('message', 'webchat'))
    sink.deliver(n('message', 'telegram'))
    sink.deliver(n('approval', 'telegram'))
    sink.deliver(n('approval', 'github'))
    expect(out).toEqual([
      { source: 'telegram', threadId: 'telegram:42:0', text: '糯糯\n好了' },
      { source: 'telegram', threadId: 'telegram:42:0', text: '糯糯：好了\n（在糯糯里确认）' },
    ])

    store = openStore(':memory:')
    const bus = new Bus()
    const got: string[] = []
    const failing = { id: 'broken', deliver: () => { throw new Error('down') } }
    const notices = new Notices(store, bus, { feed: new Feed(store), ideas: { batch: () => null } as unknown as Ideas, reviewer: { pending: () => [] } as unknown as Reviewer,
      ticketConversation: () => null, sinks: [failing, { id: 'a', deliver: x => got.push(x.kind) }] })
    notices.test()
    expect(got).toEqual(['test'])

    // Internal watchdog conversation messages must never emit user notices.
    store.db.insert(schema.conversations).values({ id: 'watchdog', title: 'watchdog', source: 'watchdog', createdAt: 1, updatedAt: 1 }).run()
    const wdMsgId = newId('msg')
    store.db.insert(schema.messages).values({ id: wdMsgId, conversationId: 'watchdog', role: 'assistant', content: 'internal probe', createdAt: 2 }).run()
    bus.emit({ type: 'message.created', conversationId: 'watchdog', messageId: wdMsgId })
    expect(got).toEqual(['test'])
  })
})

describe('data and privacy', () => {
  const chat = (id: string, createdAt: number, source = 'webchat') => {
    store.db.insert(schema.conversations).values({ id, title: id, source, createdAt, updatedAt: createdAt }).run()
    store.db.insert(schema.messages).values({ id: newId('msg'), conversationId: id, role: 'user', content: `hi ${id}`, createdAt }).run()
  }

  it('prunes chats past the kept period, keeping the main chat and chats with open work', () => {
    store = openStore(':memory:')
    const now = Date.now(), old = now - 100 * 86_400_000
    chat('main', old); chat('side-old', old); chat('side-busy', old); chat('side-new', now)
    expect(pruneChats(store, 'main', () => false, now)).toBe(0)
    savePrivacySettings(store, { keep: '90' })
    expect(privacySettings(store).keep).toBe('90')
    expect(pruneChats(store, 'main', id => id === 'side-busy', now)).toBe(3)
    const left = (store.sqlite.prepare('SELECT id FROM conversations ORDER BY id').all() as { id: string }[]).map(r => r.id)
    expect(left).toEqual(['main', 'side-busy', 'side-new'])
  })

  it('trims the runtime\'s own leftovers and keeps what is recent or still in use', () => {
    store = openStore(':memory:')
    const now = Date.now(), old = now - 100 * 86_400_000
    const q = (sql: string, ...args: unknown[]) => store.sqlite.prepare(sql).run(...args)
    q("INSERT INTO sessions (id, role, model_role, state, meta, created_at, updated_at) VALUES ('s1','worker','worker','idle','{}',?,?), ('s2','worker','worker','running','{}',?,?)", old, old, old, old)
    q("INSERT INTO session_inbox (session_id, payload, created_at, taken_at) VALUES ('s1','{}',?,?), ('s1','{}',?,NULL), ('s1','{}',?,?)", old, old, old, now, now)
    q("INSERT INTO jobs (id, session_id, command, cwd, status, output, started_at, ended_at) VALUES ('j1','s1','ls','/','exited','x',?,?), ('j2','s1','ls','/','running','',?,NULL), ('j3','s1','ls','/','exited','',?,?)", old, old, old, now, now)
    const marker = (sid: string, type: string, at: number) => q("INSERT INTO session_events (session_id, kind, payload, at) VALUES (?, 'marker', ?, ?)", sid, JSON.stringify({ type }), at)
    marker('s1', 'tool-start', old); marker('s1', 'tool-end', old); marker('s1', 'compacted', old); marker('s2', 'tool-start', old); marker('s1', 'tool-start', now)
    q("INSERT INTO session_events (session_id, kind, payload, at) VALUES ('s1','message','{}',?)", old)
    q("INSERT INTO blobs (id, kind, content, meta, created_at) VALUES ('blob_old','x','a','{}',?), ('blob_new','x','b','{}',?)", old, now)
    expect(pruneRuntime(store, now)).toEqual({ inbox: 1, jobs: 1, markers: 2, blobs: 1, authSessions: 0, uploads: 0 })
    expect((store.sqlite.prepare('SELECT id FROM blobs').all() as { id: string }[]).map(r => r.id)).toEqual(['blob_new'])
    expect((store.sqlite.prepare('SELECT id FROM jobs ORDER BY id').all() as { id: string }[]).map(r => r.id)).toEqual(['j2', 'j3'])
    expect(store.sqlite.prepare('SELECT COUNT(*) AS n FROM session_events').get()).toEqual({ n: 4 })
  })

  it('exports rows without embeddings, and clearing chats empties the main chat and drops side chats only', () => {
    store = openStore(':memory:')
    chat('main', 1); chat('side', 2); chat('gh', 3, 'github')
    const out = exportAll(store, { app: 'x' }) as { messages: unknown[]; conversations: unknown[]; app: string }
    expect(out.app).toBe('x')
    expect(out.messages).toHaveLength(3)
    expect(clearChats(store, ['main'])).toBe(3)
    const left = (store.sqlite.prepare('SELECT id FROM conversations ORDER BY id').all() as { id: string }[]).map(r => r.id)
    expect(left).toEqual(['gh', 'main'])
  })
})

describe('Gmail follow-up notices (AC-07/AC-08)', () => {
  it('sends only a sanitized in-app banner, never the draft body or address, never to chat channels, and obeys quiet hours/banner', () => {
    store = openStore(':memory:')
    const bus = new Bus()
    const appNotices: Notice[] = []
    bus.on(e => { if (e.type === 'notice') appNotices.push(e as unknown as Notice) })
    const out: { source: string; threadId: string; text: string }[] = []
    const sources = {
      noticeTargets: () => [{ source: 'telegram', threadId: 'telegram:42:0' }],
      approvalsIn: () => true,
      send: (m: { source: string; threadId: string; text: string }) => out.push({ source: m.source, threadId: m.threadId, text: m.text }),
    } as unknown as SourceRegistry
    let now = at(12).getTime()
    const notices = new Notices(store, bus, {
      feed: new Feed(store), ideas: { batch: () => null } as unknown as Ideas, reviewer: { pending: () => [] } as unknown as Reviewer,
      ticketConversation: () => null, sinks: [appSink(bus), channelSink(sources)],
    }, () => now)
    notices.register()
    store.db.insert(schema.conversations).values({ id: 'cnv_f', title: '主对话', source: 'webchat', createdAt: now, updatedAt: now }).run()
    const followupMsg = (id: string, content: string) => {
      store.db.insert(schema.messages).values({
        id, conversationId: 'cnv_f', role: 'assistant', content, createdAt: now,
        meta: { followup: { id: 'fup_1', version: 2, kind: 'draft', status: 'draft_delivered', targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单', threadUrl: 'https://mail.google.com/mail/u/0/#all/t-1', dueAt: now, timezone: 'Asia/Shanghai', lastVerifiedAt: now, outcomeReason: null, detail: null } },
      }).run()
      bus.emit({ type: 'message.created', conversationId: 'cnv_f', messageId: id })
    }

    // 1) Normal hours: one sanitized in-app banner; no draft body, target email or subject; zero chat-channel forwarding.
    followupMsg('msg_follow_1', '机密草稿正文：报价可以再谈，xiaolin@example.com')
    expect(appNotices).toHaveLength(1)
    expect(appNotices[0]).toMatchObject({ type: 'notice', kind: 'message', hash: '/c/cnv_f', localOnly: true })
    expect(appNotices[0]!.body).toContain('跟进有结果')
    const banner = JSON.stringify(appNotices[0])
    expect(banner).not.toContain('机密草稿')
    expect(banner).not.toContain('xiaolin@example.com')
    expect(banner).not.toContain('询价单')
    expect(out).toEqual([])

    // 2) Quiet hours suppress the banner, but the in-chat card itself is unaffected (the message row is already committed).
    saveNotifySettings(store, { quiet: { on: true, from: '11:00', to: '13:00' } })
    followupMsg('msg_follow_2', '第二封草稿')
    expect(appNotices).toHaveLength(1)
    expect(out).toEqual([])

    // 3) Quiet off but banner switch off: still suppressed.
    saveNotifySettings(store, { quiet: { on: false, from: '11:00', to: '13:00' }, banner: false })
    followupMsg('msg_follow_3', '第三封草稿')
    expect(appNotices).toHaveLength(1)

    // 4) A channel sink handed a localOnly notice directly still drops it.
    channelSink(sources).deliver({ type: 'notice', id: 'x', kind: 'message', title: '糯糯', body: '跟进有结果', hash: '/c/cnv_f', silent: true, chime: false, localOnly: true })
    expect(out).toEqual([])

    // 5) Ordinary assistant messages keep their existing banner + channel behaviour.
    saveNotifySettings(store, { banner: true })
    now += 1_000
    store.db.insert(schema.messages).values({ id: 'msg_normal_1', conversationId: 'cnv_f', role: 'assistant', content: '普通回复', createdAt: now }).run()
    bus.emit({ type: 'message.created', conversationId: 'cnv_f', messageId: 'msg_normal_1' })
    expect(appNotices).toHaveLength(2)
    expect(appNotices[1]).toMatchObject({ kind: 'message', body: '普通回复' })
    expect(appNotices[1]!.localOnly).toBeUndefined()
    expect(out).toEqual([{ source: 'telegram', threadId: 'telegram:42:0', text: '糯糯\n普通回复' }])
  })
})

describe('P2 AC-09 matter digest, mute and independent approvals', () => {
  const seedConversation = (id: string, at: number) => {
    store.db.insert(schema.conversations).values({ id, title: id, source: 'webchat', createdAt: at, updatedAt: at }).run()
  }
  const addMessage = (id: string, conversationId: string, role: 'user' | 'assistant', content: string, at: number, meta: Record<string, unknown> = {}) => {
    store.db.insert(schema.messages).values({ id, conversationId, role, content, meta, createdAt: at }).run()
    bus.emit({ type: 'message.created', conversationId, messageId: id })
  }
  let bus: Bus
  const setupNotices = (opts: { quiet?: boolean; muted?: boolean; approval?: boolean } = {}) => {
    store = openStore(':memory:')
    bus = new Bus()
    const sent: Notice[] = []
    bus.on(e => { if (e.type === 'notice') sent.push(e as unknown as Notice) })
    let now = at(12).getTime()
    const feed = new Feed(store, () => now, () => bus.emit({ type: 'feed.updated' }))
    const ideas = { batch: () => null } as unknown as Ideas
    let pendingApprovals = opts.approval ? [{ id: 'apv_1', ticketId: 'tkt_1', input: { command: 'rm -rf build' }, reason: '需要确认清理' }] : []
    const reviewer = { pending: () => pendingApprovals } as unknown as Reviewer
    if (opts.quiet) saveNotifySettings(store, { quiet: { on: true, from: '23:00', to: '08:00' } })
    if (opts.muted) saveNotifySettings(store, { muted: true })
    const notices = new Notices(store, bus, { feed, ideas, reviewer, ticketConversation: () => null }, () => now)
    notices.register()
    return {
      sent, feed, notices, now: () => now,
      setNow: (v: number) => { now = v },
      advance: (ms: number) => { now += ms },
      setApprovals: (list: typeof pendingApprovals) => { pendingApprovals = list },
    }
  }

  it('merges same-flight drops at night and reports only the latest valid price with its verified time at morning', () => {
    const ctx = setupNotices({ quiet: true })
    ctx.setNow(Date.UTC(2026, 11, 29, 18, 0)) // 02:00 local (Asia/Shanghai if host; quiet uses local hours — set local 02:00)
    ctx.setNow(new Date(2026, 11, 29, 2, 0).getTime())
    ctx.advance(1_000)
    const t1 = ctx.now()
    ctx.feed.post({ title: '去京都机票降价', text: '东航 MU529', icon: 'plane', card: { value: 1880, was: 2100, unit: '¥' }, matterKey: 'flight:MU529:11-28', source: 'travel', checkedAt: t1, eventAt: t1, eventSeq: 1 })
    ctx.advance(10 * 60_000)
    const t2 = ctx.now()
    ctx.feed.post({ title: '去京都机票降价', text: '东航 MU529', icon: 'plane', card: { value: 1799, was: 1880, unit: '¥' }, matterKey: 'flight:MU529:11-28', source: 'travel', checkedAt: t2, eventAt: t2, eventSeq: 2 })
    expect(ctx.sent).toHaveLength(0)
    // Morning: quiet ended; one merged notice shows the latest price and verified time, never the old price.
    ctx.setNow(new Date(2026, 11, 30, 8, 5).getTime())
    const delivered = ctx.notices.consumeDigest('morning')
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({ kind: 'price', title: '去京都机票降价', checkedAt: t2, version: 2 })
    expect(ctx.sent).toHaveLength(1)
    expect(ctx.sent[0]).toMatchObject({ kind: 'price', title: '去京都机票降价', category: 'ordinary', checkedAt: t2 })
    expect(ctx.sent[0]!.body).toContain('¥1799')
    expect(ctx.sent[0]!.body).toContain('核实于')
    expect(ctx.sent[0]!.body).not.toContain('1880')
    // Replay/restart: no duplicate push of the same result.
    expect(ctx.notices.consumeDigest('morning')).toEqual([])
    const restarted = new Notices(store, bus, { feed: ctx.feed, ideas: { batch: () => null } as unknown as Ideas, reviewer: { pending: () => [] } as unknown as Reviewer, ticketConversation: () => null }, () => ctx.now())
    expect(restarted.consumeDigest('morning')).toEqual([])
    expect(ctx.sent).toHaveLength(1)
  })

  it('does not report an old price when the latest fact rose back above budget before morning, and emits no empty digest', () => {
    const ctx = setupNotices({ quiet: true })
    ctx.setNow(new Date(2026, 11, 29, 2, 0).getTime())
    ctx.advance(1_000)
    const t1 = ctx.now()
    ctx.feed.post({ title: '去京都机票降价', card: { value: 1799, was: 2100, unit: '¥' }, matterKey: 'flight:MU529:11-28', source: 'travel', checkedAt: t1, eventAt: t1, eventSeq: 1 })
    ctx.advance(10 * 60_000)
    const t2 = ctx.now()
    // Price rose back above the owner's budget: latest fact no longer qualifies.
    ctx.feed.post({ title: '去京都机票涨回预算外', text: '现在 ¥2200', icon: 'plane', card: { value: 2200, was: 1799, unit: '¥' }, matterKey: 'flight:MU529:11-28', source: 'travel', checkedAt: t2, eventAt: t2, eventSeq: 2, qualify: false })
    ctx.setNow(new Date(2026, 11, 30, 8, 5).getTime())
    expect(ctx.notices.consumeDigest('morning')).toEqual([])
    expect(ctx.sent).toEqual([])
    expect(JSON.stringify(ctx.sent)).not.toContain('1799')
  })

  it('keeps different matters (and items without a reliable identifier) separate and filters read/resolved/expired/out-of-order', () => {
    const ctx = setupNotices({ quiet: true })
    ctx.setNow(new Date(2026, 11, 29, 2, 0).getTime())
    ctx.advance(1_000)
    const t = ctx.now()
    ctx.feed.post({ title: '航班 A 降价', card: { value: 1000, unit: '¥' }, matterKey: 'flight:A', source: 'travel', checkedAt: t, eventAt: t, eventSeq: 1 })
    ctx.feed.post({ title: '航班 B 降价', card: { value: 2000, unit: '¥' }, matterKey: 'flight:B', source: 'travel', checkedAt: t, eventAt: t, eventSeq: 1 })
    ctx.feed.post({ title: '没有标识的变化', text: '独立条目', icon: 'bell', checkedAt: t, eventAt: t })
    // Read / resolved / expired are filtered out; an out-of-order stale event cannot overwrite the newer price.
    const readItem = ctx.feed.post({ title: '已读的变化', card: { value: 3000, unit: '¥' }, matterKey: 'flight:C', checkedAt: t, eventAt: t })
    const resolvedItem = ctx.feed.post({ title: '已解决的变化', card: { value: 4000, unit: '¥' }, matterKey: 'flight:D', checkedAt: t, eventAt: t })
    ctx.feed.post({ title: '已过期的变化', card: { value: 5000, unit: '¥' }, matterKey: 'flight:E', checkedAt: t, eventAt: t, validUntil: t + 1_000 })
    // Explicit thumbs-down / dismiss resolves the matter; merely opening 动态 (seen) does not.
    ctx.feed.react(readItem.id, 'down')
    ctx.feed.dismiss(resolvedItem.id)
    ctx.advance(2_000)
    const tLate = ctx.now()
    // Stale out-of-order event for flight A (older timestamp) is ignored.
    ctx.feed.post({ title: '旧价格', card: { value: 9999, unit: '¥' }, matterKey: 'flight:A', source: 'travel', checkedAt: t - 5_000, eventAt: t - 5_000, eventSeq: 0 })
    ctx.setNow(new Date(2026, 11, 30, 8, 5).getTime())
    const delivered = ctx.notices.consumeDigest('morning')
    expect(delivered.map(m => m.matterKey).sort()).toEqual(['feed:' + delivered.find(m => m.matterKey.startsWith('feed:'))!.feedId, 'flight:A', 'flight:B'].sort())
    expect(delivered.find(m => m.matterKey === 'flight:A')!.card?.value).toBe(1000)
    expect(ctx.sent).toHaveLength(3)
    const bodies = ctx.sent.map(n => n.body).join('\n')
    expect(bodies).not.toContain('9999')
    expect(bodies).not.toContain('3000')
    expect(bodies).not.toContain('4000')
    expect(bodies).not.toContain('5000')
    void tLate
  })

  it('keeps pending matters after feed.seeAll (opening 动态 clears only the navigation dot) and consumes on manual summary', () => {
    const ctx = setupNotices({ quiet: true })
    ctx.setNow(new Date(2026, 11, 29, 2, 0).getTime())
    ctx.advance(1_000)
    const t = ctx.now()
    ctx.feed.post({ title: '动态页看到的变化', card: { value: 1799, unit: '¥' }, matterKey: 'flight:SEEN', checkedAt: t, eventAt: t })
    ctx.feed.seeAll() // Activity mount POST /v1/feed/seen
    expect(ctx.feed.unseen()).toBe(0)
    expect(ctx.notices.pendingDigest()).toHaveLength(1)
    ctx.setNow(new Date(2026, 11, 30, 8, 5).getTime())
    const delivered = ctx.notices.consumeDigest('morning')
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.card?.value).toBe(1799)
    expect(ctx.notices.pendingDigest()).toEqual([])
  })

  it('defers ordinary changes while a conversation is active and consumes them at the conversation pause', () => {
    const ctx = setupNotices()
    ctx.setNow(new Date(2026, 11, 29, 14, 0).getTime())
    seedConversation('cnv_p2', ctx.now())
    ctx.advance(1_000)
    addMessage('msg_u1', 'cnv_p2', 'user', '你好', ctx.now())
    const t = ctx.now()
    ctx.advance(1_000)
    ctx.feed.post({ title: '对话中的变化', text: '稍后汇总', icon: 'bell', matterKey: 'm:conv', checkedAt: ctx.now(), eventAt: ctx.now() })
    expect(ctx.sent).toHaveLength(0)
    ctx.advance(1_000)
    addMessage('msg_a1', 'cnv_p2', 'assistant', '好的', ctx.now())
    expect(ctx.sent.filter(n => n.id.startsWith('matter:'))).toHaveLength(1)
    expect(ctx.sent.find(n => n.id.startsWith('matter:'))).toMatchObject({ title: '对话中的变化', body: expect.stringContaining('核实于') })
    expect(ctx.notices.consumeDigest('pause')).toEqual([])
    void t
  })

  it('mute stops ordinary reminders only: in-site feed updates and approvals still work; digest stays silent', () => {
    const ctx = setupNotices({ muted: true, approval: true })
    ctx.setNow(new Date(2026, 11, 29, 14, 0).getTime())
    ctx.advance(1_000)
    const t = ctx.now()
    const item = ctx.feed.post({ title: '静音时的变化', card: { value: 1234, unit: '¥' }, matterKey: 'm:muted', checkedAt: t, eventAt: t })
    expect(ctx.sent.filter(n => n.kind === 'price' || n.kind === 'feed')).toHaveLength(0)
    // In-site result is still recorded and updated.
    expect(ctx.feed.list().map(i => i.id)).toContain(item.id)
    expect(ctx.notices.consumeDigest('morning')).toEqual([])
    // Approvals always notify immediately, even when muted.
    ctx.setApprovals([{ id: 'apv_2', ticketId: 'tkt_2', input: { command: 'rm -rf build' }, reason: '需要确认清理' }])
    bus.emit({ type: 'approval.updated', approvalId: 'apv_2', ticketId: 'tkt_2' })
    expect(ctx.sent.filter(n => n.kind === 'approval').map(n => n.category)).toEqual(['approval'])
  })

  it('delivers approvals through quiet hours and keeps explicit follow-up notices on their own agreement channel', () => {
    const ctx = setupNotices({ quiet: true, approval: true })
    ctx.setNow(new Date(2026, 11, 29, 14, 0).getTime())
    seedConversation('cnv_fu', ctx.now())
    ctx.advance(1_000)
    // Follow-up result notice carries the agreement category and is app-only (never merged into ordinary digest).
    addMessage('msg_fu1', 'cnv_fu', 'assistant', '跟进有结果', ctx.now(), { followup: { id: 'fup_1', version: 2, kind: 'draft', status: 'draft_delivered' } })
    expect(ctx.sent.filter(n => n.id === 'followup:msg_fu1')).toMatchObject([{ kind: 'message', localOnly: true, category: 'agreement' }])
    expect(ctx.notices.consumeDigest('morning')).toEqual([])
    // Approval still arrives during quiet hours.
    ctx.setNow(new Date(2026, 11, 29, 2, 0).getTime())
    ctx.setApprovals([{ id: 'apv_3', ticketId: 'tkt_3', input: { command: 'rm -rf build' }, reason: '需要确认清理' }])
    bus.emit({ type: 'approval.updated', approvalId: 'apv_3', ticketId: 'tkt_3' })
    expect(ctx.sent.filter(n => n.kind === 'approval')).toHaveLength(1)
  })
})

describe('P2-R2 N1: manual in-site digest bypasses deferral and only suppresses the popup banner', () => {
  const at = (h: number, m = 0) => new Date(2026, 11, 29, h, m).getTime()
  const setup = (opts: { quiet?: boolean; muted?: boolean; banner?: boolean } = {}) => {
    store = openStore(':memory:')
    const bus = new Bus()
    const sent: Notice[] = []
    bus.on(e => { if (e.type === 'notice') sent.push(e as unknown as Notice) })
    let now = at(2, 0)
    const feed = new Feed(store, () => now, () => bus.emit({ type: 'feed.updated' }))
    if (opts.quiet) saveNotifySettings(store, { quiet: { on: true, from: '23:00', to: '08:00' } })
    if (opts.muted) saveNotifySettings(store, { muted: true })
    if (opts.banner === false) saveNotifySettings(store, { banner: false })
    const notices = new Notices(store, bus, { feed, ideas: { batch: () => null } as unknown as Ideas, reviewer: { pending: () => [] } as unknown as Reviewer, ticketConversation: () => null }, () => now)
    notices.register()
    const post = (key: string, value: number) => {
      now += 1_000
      const t = now
      feed.post({ title: `变化 ${key}`, card: { value, unit: '¥' }, matterKey: key, checkedAt: t, eventAt: t })
    }
    return { sent, feed, notices, post, bus, now: () => now }
  }

  it('consumes valid pending matters during quiet hours in-site, suppresses only the system popup, and never re-delivers', () => {
    const ctx = setup({ quiet: true })
    ctx.post('flight:QUIET', 1799)
    expect(ctx.sent).toHaveLength(0)
    expect(ctx.notices.pendingDigest()).toHaveLength(1)
    const result = ctx.notices.consumeDigestResult('manual')
    expect(result.delivered).toHaveLength(1)
    expect(result.delivered[0]!.card?.value).toBe(1799)
    expect(result).toMatchObject({ bannerSuppressed: true, reason: 'quiet' })
    expect(ctx.sent).toHaveLength(0) // popup suppressed; in-site summary still consumed
    expect(ctx.notices.pendingDigest()).toEqual([])
    const again = ctx.notices.consumeDigestResult('manual')
    expect(again).toMatchObject({ delivered: [], bannerSuppressed: false })
  })

  it('consumes during mute and with banner off, reporting the suppression reason while keeping in-site delivery', () => {
    const muted = setup({ muted: true })
    muted.post('flight:MUTED', 1880)
    expect(muted.notices.pendingDigest()).toHaveLength(1)
    const r1 = muted.notices.consumeDigestResult('manual')
    expect(r1.delivered).toHaveLength(1)
    expect(r1).toMatchObject({ bannerSuppressed: true, reason: 'muted' })
    expect(muted.sent).toHaveLength(0)

    const bannerOff = setup({ banner: false })
    bannerOff.post('flight:BANNER', 1999)
    const r2 = bannerOff.notices.consumeDigestResult('manual')
    expect(r2.delivered).toHaveLength(1)
    expect(r2).toMatchObject({ bannerSuppressed: true, reason: 'banner_off' })
    expect(bannerOff.sent).toHaveLength(0)
  })

  it('does not empty-block manual summary while a conversation is active', () => {
    const ctx = setup()
    store.db.insert(schema.conversations).values({ id: 'cnv_manual', title: 'c', source: 'webchat', createdAt: ctx.now(), updatedAt: ctx.now() }).run()
    store.db.insert(schema.messages).values({ id: 'msg_manual_u', conversationId: 'cnv_manual', role: 'user', content: 'hi', meta: {}, createdAt: ctx.now() }).run()
    ctx.bus.emit({ type: 'message.created', conversationId: 'cnv_manual', messageId: 'msg_manual_u' })
    ctx.post('flight:ACTIVE', 1777)
    expect(ctx.sent).toHaveLength(0)
    const result = ctx.notices.consumeDigestResult('manual')
    expect(result.delivered).toHaveLength(1)
    expect(result.delivered[0]!.card?.value).toBe(1777)
  })
})

describe('P2-R3: pendingDigest filters paused matters', () => {
  it('hides pending matters from a paused task/source while keeping them for after resume', () => {
    store = openStore(':memory:')
    const bus = new Bus()
    let paused = false
    let now = new Date(2026, 11, 29, 2, 0).getTime()
    const feed = new Feed(store, () => now, () => bus.emit({ type: 'feed.updated' }))
    saveNotifySettings(store, { quiet: { on: true, from: '23:00', to: '08:00' } })
    const notices = new Notices(store, bus, {
      feed, ideas: { batch: () => null } as unknown as Ideas, reviewer: { pending: () => [] } as unknown as Reviewer,
      ticketConversation: () => null, ticketSource: () => 'gmail',
      pauses: {
        isSourcePaused: s => paused && s === 'gmail',
        isFollowupPaused: () => false,
        isTicketPaused: id => paused && id === 'tkt_pending',
      },
    }, () => now)
    notices.register()
    now += 1_000
    const t = now
    feed.post({ title: '暂停任务的待汇总', card: { value: 1799, unit: '¥' }, matterKey: 'r3:pending', ticketId: 'tkt_pending', source: 'feed', checkedAt: t, eventAt: t })
    expect(notices.pendingDigest()).toHaveLength(1)
    paused = true
    expect(notices.pendingDigest()).toEqual([])
    paused = false
    expect(notices.pendingDigest()).toHaveLength(1)
  })
})

describe('P3 AC-11b approval notices carry deterministic facts and client guidance', () => {
  it('uses review.ts rows instead of the model card and guides attachments back to the client', () => {
    store = openStore(':memory:')
    const bus = new Bus()
    const sent: Notice[] = []
    bus.on(e => { if (e.type === 'notice') sent.push(e as unknown as Notice) })
    let pending: any[] = []
    const reviewer = { pending: () => pending } as unknown as Reviewer
    const notices = new Notices(store, bus, { feed: new Feed(store), ideas: { batch: () => null } as unknown as Ideas, reviewer, ticketConversation: () => null })
    notices.register()
    pending = [{
      id: 'apv_facts', ticketId: 'tkt_1', tool: 'shell', reason: '外发',
      input: {
        command: 'curl -X POST https://x.example -d @quote.pdf',
        card: { title: '模型标题', rows: [{ label: '模型行', value: '不可替代实参' }] },
        _details: { object: '工作目录 /tmp', action: '向外部地址发送数据', content: 'curl -X POST https://x.example -d @quote.pdf', attachments: [], amount: '¥199', rows: [{ label: '对象', value: '工作目录 /tmp' }, { label: '动作', value: '向外部地址发送数据' }, { label: '金额', value: '¥199' }], truncated: false },
      },
    }]
    bus.emit({ type: 'approval.updated', approvalId: 'apv_facts', ticketId: 'tkt_1' })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.body).toContain('对象：工作目录 /tmp')
    expect(sent[0]!.body).toContain('金额：¥199')
    expect(sent[0]!.body).not.toContain('模型行')

    // Attachment / complex args: guide back to an authorized client.
    pending = [{
      id: 'apv_file', ticketId: 'tkt_1', tool: 'mcp', reason: '发送邮件',
      input: {
        command: 'mail.send {}',
        _details: { object: 'mail.send', action: '调用外部工具', content: '{}', attachments: [{ path: '/tmp/a.pdf', name: 'a.pdf', exists: true, size: 1, sha256: 'x' }], amount: null, rows: [{ label: '对象', value: 'mail.send' }], truncated: false },
      },
    }]
    bus.emit({ type: 'approval.updated', approvalId: 'apv_file', ticketId: 'tkt_1' })
    expect(sent).toHaveLength(2)
    expect(sent[1]!.body).toContain('请在糯糯客户端核对后确认')
  })
})
