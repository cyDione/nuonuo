/**
 * P3 cross-phase simulated integration test (AC-01 ~ AC-12).
 *
 * One runtime + temp SQLite: a Gmail follow-up agreement goes through registration → mute → pause → restart → resume
 * → vacation receipt recommendation → accepted reschedule → single draft delivery → reply expiry; while multi-question
 * grouping, approval real-argument/attachment revalidation, payment once-only, least-privilege device isolation and
 * local browser preview/handoff isolation are exercised through the real /v1 API.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { generateOf, streamOf } from '@nuonuo/agent-runtime/src/testing'
import { classifyFollowupThread, type FollowupThreadMessage, type FollowupThreadSnapshot } from '@nuonuo/core'
import { kvSet, newId, schema } from '@nuonuo/db'
import { ModelHub } from '@nuonuo/models'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp } from './app'
import { FULL_ADMIN_SCOPES } from './auth-service'
import { resolveConfig } from './config'
import { createRuntime, type Runtime } from './runtime'

const LOCAL_KEY = 'p3-integration-local-key-123456'
const base = 'http://127.0.0.1:7421'

let rt: Runtime
let app: ReturnType<typeof createApp>
let home: string
let token = ''

const call = (path: string, init: RequestInit = {}, as = token) => app.request(`${base}${path}`, {
  ...init,
  headers: {
    host: '127.0.0.1:7421',
    authorization: `Bearer ${as}`,
    'content-type': 'application/json',
    ...(init.headers as object),
  },
})
const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

async function boot() {
  // createRuntime resolves its home from NUONUO_HOME (never the user's real ~/.nuonuo).
  process.env.NUONUO_HOME = home
  process.env.NUONUO_SECRETS = 'file'
  rt = await createRuntime(resolveConfig({ port: 7421 }), { lock: false })
  const script = (opts: any) => ({ text: 'ok' })
  const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
  rt.hub = new ModelHub(rt.store, rt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
  ;(rt.agents as any).hub = rt.hub
  token = rt.auth.issueDeviceSession({ name: 'p3-admin', kind: 'desktop' }, FULL_ADMIN_SCOPES, {}, 'test').accessToken
  app = createApp(rt, LOCAL_KEY)
}

const device = (scopes: any[], name: string) => {
  const t = rt.auth.issueDeviceSession({ name, kind: 'watch' }, scopes, {}, 'test').accessToken
  rt.store.sqlite.prepare('UPDATE auth_devices SET scopes = ? WHERE name = ?').run(JSON.stringify(scopes), name)
  return t
}

const seedFollowup = (opts: { title?: string } = {}) => {
  rt.followups.setSettings({ enabled: true })
  const cnv = rt.engine.mainConversation()
  rt.engine.ensureThread(cnv)
  const at = Date.now()
  const threadId = `webchat:${cnv}`
  const triggerId = newId('trg')
  rt.store.db.insert(schema.triggers).values({ id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: '跟进小林 https://mail.google.com/mail/u/0/#all/t-int', at }).run()
  const ticketId = newId('tkt')
  rt.store.db.insert(schema.sessions).values({ id: `ses_${ticketId.slice(4)}`, role: 'worker', modelRole: 'worker', ticketId, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
  rt.store.db.insert(schema.tickets).values({
    id: ticketId, name: 'followup', title: opts.title ?? '跟进小林报价', note: null, threadId,
    origin: { triggerIds: [triggerId] }, mandate: { by: 'owner', strength: 'explicit', triggerIds: [triggerId], at, purpose: 'followup' },
    directory: '/tmp', sessionId: `ses_${ticketId.slice(4)}`, createdAt: at, updatedAt: at,
  }).run()
  const f = rt.followups.register({
    ticketId, conversationId: cnv, originTriggerId: triggerId, idempotencyKey: `followup:${triggerId}`,
    accountEmail: 'me@example.com', threadId: 't-int', anchorMessageId: 'anchor-int', anchorSentAt: at - 60_000,
    targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单 #42', threadUrl: 'https://mail.google.com/mail/u/0/#all/t-int',
    dueAt: at + 3_600_000, timezone: 'Asia/Shanghai',
  }).followup
  return { cnv, threadId, ticketId, followupId: f.id, at }
}

const seedQuestionTicket = (cnv: string, title: string, attention: Record<string, unknown>) => {
  rt.engine.ensureThread(cnv)
  const at = Date.now()
  const threadId = `webchat:${cnv}`
  const id = newId('tkt')
  rt.store.db.insert(schema.sessions).values({ id: `ses_${id.slice(4)}`, role: 'worker', modelRole: 'worker', ticketId: id, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
  rt.store.db.insert(schema.tickets).values({
    id, name: 'q', title, note: null, threadId, origin: { triggerIds: [] }, mandate: { by: 'owner', strength: 'explicit', triggerIds: [], at },
    directory: '/tmp', sessionId: `ses_${id.slice(4)}`, attention: { ...attention, at }, createdAt: at, updatedAt: at,
  }).run()
  rt.store.db.insert(schema.subscriptions).values({ ticketId: id, threadId, kind: 'own', createdAt: at }).run()
  return id
}

afterEach(async () => { await rt?.close() })

describe('P3 cross-phase integration (AC-01 ~ AC-12)', () => {
  it('runs one agreement through create → mute → pause → restart → resume → vacation recommendation → reschedule → single draft → reply expiry', async () => {
    home = mkdtempSync(join(tmpdir(), 'nuonuo-p3-int-'))
    await boot()
    const s = seedFollowup()
    const before = await (await call('/v1/tickets')).json() as any
    expect(before.tickets.find((t: any) => t.id === s.ticketId).followup).toMatchObject({ status: 'waiting', targetLabel: '小林' })

    // Mute stops ordinary reminders; checks keep running; approvals still notify.
    expect((await call('/v1/settings/notifications', json('PUT', { muted: true }))).status).toBe(200)
    const notices: any[] = []
    const off = rt.bus.on(e => { if (e.type === 'notice') notices.push(e) })
    rt.feed.post({ title: '普通变化', card: { value: 10, unit: '¥' }, matterKey: 'm:int', checkedAt: Date.now(), eventAt: Date.now() })
    expect(notices.filter(n => n.kind === 'price')).toHaveLength(0)
    off()

    // Pause the follow-up scope, restart the runtime, pause persists, then resume verifies current state once.
    const paused = await call('/v1/pauses', json('POST', { scopes: [{ kind: 'followup', targetId: s.followupId }] }))
    expect(paused.status).toBe(200)
    expect(rt.followups.get(s.followupId)).toMatchObject({ status: 'waiting' })
    await rt.close()
    await boot()
    const attention = await (await call('/v1/attention')).json() as any
    expect(attention.pauses.some((p: any) => p.kind === 'followup' && p.targetId === s.followupId)).toBe(true)
    // Simulate an authorized Gmail source for the post-restart runtime (no real account/network).
    ;(rt.followups as any).options.sourceEnabled = () => true
    ;(rt.followups as any).options.accountMatches = () => true
    const resumed = await call('/v1/pauses/resume', json('POST', { scopes: [{ kind: 'followup', targetId: s.followupId }] }))
    expect(resumed.status).toBe(200)

    // Vacation receipt with an explicit return date → deterministic recommendation on row/summary/meta.
    // Anchor the return date to next UTC year so the expected due time stays in the future across calendar years.
    const returnYear = new Date().getUTCFullYear() + 1
    const returnDate = `${returnYear}-01-15`
    const expectedRecommendedDueAt = Date.UTC(returnYear, 0, 16, 2, 0) // 10:00 Asia/Shanghai the day after return
    const anchor: FollowupThreadMessage = {
      id: 'anchor-int', from: 'Me <me@example.com>', to: ['xiaolin@example.com'], recipients: [{ email: 'xiaolin@example.com', name: '小林' }],
      subject: '询价单 #42', sentAt: s.at - 60_000, labelIds: ['SENT'], isDraft: false, isSent: true, body: '请确认报价',
    }
    const vacation: FollowupThreadMessage = {
      id: 'r1', from: 'Xiao Lin <xiaolin@example.com>', to: ['me@example.com'], sentAt: s.at - 1_000, labelIds: ['INBOX'], isDraft: false, isSent: false, autoReply: true,
      body: `Out of office, I will be back on ${returnDate}.`,
    }
    const snap: FollowupThreadSnapshot = { status: 'ok', checkedAt: Date.now(), messages: [anchor, vacation] }
    const f = rt.followups.get(s.followupId)!
    const outcome = classifyFollowupThread(f, snap)
    expect(outcome).toMatchObject({ kind: 'needs_decision', reason: 'vacation' })
    expect((outcome as any).recommendedDueAt).toBe(expectedRecommendedDueAt)
    ;(rt.followups as any).options.runner = { run: async () => outcome }
    rt.store.db.update(schema.followups).set({ dueAt: Date.now() - 1_000 }).where(eq(schema.followups.id, f.id)).run()
    rt.effects.enqueue('followup.due', f.id, { followupId: f.id, version: f.version }, 0)
    await rt.effects.tick()
    const afterVacation = await (await call('/v1/tickets')).json() as any
    const summary = afterVacation.tickets.find((t: any) => t.id === s.ticketId).followup
    expect(summary).toMatchObject({ status: 'needs_decision', outcomeReason: 'vacation', recommendedDueAt: expectedRecommendedDueAt })
    expect(summary.recommendedReason).toContain(returnDate)
    const card = rt.store.db.select().from(schema.messages).all().find(m => m.conversationId === s.cnv && (m.meta as any)?.followup)
    expect((card?.meta as any).followup.recommendedDueAt).toBe(expectedRecommendedDueAt)

    // Accepting the recommendation = normal reschedule; recommendation clears.
    const accepted = await call(`/v1/tickets/${s.ticketId}/followup/reschedule`, json('POST', { version: summary.version, dueAt: summary.recommendedDueAt, timezone: summary.timezone }))
    expect(accepted.status).toBe(200)
    expect(((await accepted.json()) as any).followup).toMatchObject({ status: 'waiting', dueAt: expectedRecommendedDueAt })

    // Next check: no reply → exactly one in-chat draft card, never sent.
    ;(rt.followups as any).options.runner = { run: async (ff: any) => ({ kind: 'no_reply', checkedAt: Date.now(), draft: `给 ${ff.targetLabel} 的催信草稿` }) }
    const row = rt.followups.get(s.followupId)!
    rt.store.db.update(schema.followups).set({ dueAt: Date.now() - 1_000 }).where(eq(schema.followups.id, row.id)).run()
    rt.effects.enqueue('followup.due', row.id, { followupId: row.id, version: row.version }, 0)
    await rt.effects.tick()
    const delivered = rt.followups.get(s.followupId)!
    expect(delivered).toMatchObject({ status: 'draft_delivered' })
    const followupMessages = () => rt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === s.cnv && (m.meta as any)?.followup)
    expect(followupMessages()).toHaveLength(1)
    expect(followupMessages()[0]!.content).toContain('催信草稿')

    // Human reply arrives → expire the delivered card in place; no second reminder.
    const replied = classifyFollowupThread(delivered, { status: 'ok', checkedAt: Date.now(), messages: [anchor, vacation, { ...vacation, id: 'r2', autoReply: false, body: '收到，报价没问题' }] })
    expect(replied).toMatchObject({ kind: 'replied' })
    rt.followups.expireAfterReply(delivered.id, delivered.version, { checkedAt: Date.now() })
    expect(rt.followups.get(s.followupId)).toMatchObject({ status: 'replied_expired' })
    expect(followupMessages()).toHaveLength(1)
    expect((followupMessages()[0]!.meta as any).followup.expired).toBe(true)
  }, 30_000)

  it('groups multi-question answers, revalidates approval arguments/attachments, enforces payment once and isolates low-privilege devices', async () => {
    home = mkdtempSync(join(tmpdir(), 'nuonuo-p3-int-'))
    await boot()
    const cnv = rt.engine.mainConversation()
    const q1 = seedQuestionTicket(cnv, '格式', { question: '选格式？', options: ['A', 'B'], recommended: 'B', reason: 'B 更清晰' })
    const q2 = seedQuestionTicket(cnv, '颜色', { question: '选颜色？', options: ['红', '蓝'], recommended: '不存在', reason: '旧' })
    const handoff = seedQuestionTicket(cnv, '接管', { question: '请登录', kind: 'handoff' })
    // Single answer keeps the other question and handoff untouched.
    expect((await call(`/v1/tickets/${q1}/answer`, json('POST', { option: 'B' }))).status).toBe(200)
    const listed = await (await call('/v1/tickets')).json() as any
    expect(listed.tickets.find((t: any) => t.id === q1).attention).toBeNull()
    expect(listed.tickets.find((t: any) => t.id === q2).attention).toMatchObject({ question: '选颜色？' })
    expect(listed.tickets.find((t: any) => t.id === q2).attention.recommended).toBeUndefined()
    expect(listed.tickets.find((t: any) => t.id === handoff).attention).toMatchObject({ kind: 'handoff' })
    expect((await call(`/v1/tickets/${q2}/attention/defer`, json('POST', {}))).status).toBe(200)

    // Approval with a local attachment: real facts exposed, tampering after approval expires it.
    const ticketId = seedQuestionTicket(cnv, '外发', { question: '确认发送？', options: ['确认', '取消'] })
    const ticket = rt.engine.ticket(ticketId)
    kvSet(rt.store, 'settings:review', { mode: 'ask' })
    const dir = mkdtempSync(join(tmpdir(), 'p3-int-attach-'))
    const file = join(dir, 'report.pdf')
    writeFileSync(file, 'report-v1')
    const decision = await rt.reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"a@b.c"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c', attachments: [file], amount: 199 } })
    const apvId = (decision as { approvalId: string }).approvalId
    const views = await (await call('/v1/approvals')).json() as any
    expect(views.approvals.find((a: any) => a.id === apvId).details).toMatchObject({ object: 'mail.send', amount: '199' })
    rt.reviewer.enqueueApproval = () => {}
    expect((await call(`/v1/approvals/${apvId}`, json('POST', { approve: true }))).status).toBe(200)
    writeFileSync(file, 'report-tampered')
    await rt.reviewer.executeApproved(apvId)
    expect(rt.reviewer.get(apvId)?.status).toBe('expired')

    // Payment approval forces once-only.
    const pay = await rt.reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'shop.place_order {"amount":20}', { server: 'shop', tool: 'place_order', args: { amount: 20, currency: 'USD' } })
    const payId = (pay as { approvalId: string }).approvalId
    expect((await call(`/v1/approvals/${payId}`, json('POST', { approve: true, scope: 'always' }))).status).toBe(200)
    expect(rt.store.db.select().from(schema.grants).all()).toEqual([])
    expect(rt.store.db.select().from(schema.standingGrants).all()).toEqual([])

    // Low-privilege device with only `approvals` can answer approvals but cannot read chats/tickets/settings/browsers.
    const approvalsOnly = device(['approvals'], 'p3-approvals-only')
    expect((await call('/v1/approvals', {}, approvalsOnly)).status).toBe(200)
    expect((await call('/v1/tickets', {}, approvalsOnly)).status).toBe(403)
    expect((await call('/v1/conversations', {}, approvalsOnly)).status).toBe(403)
    expect((await call('/v1/settings/access', {}, approvalsOnly)).status).toBe(403)
    expect((await call('/v1/browsers', {}, approvalsOnly)).status).toBe(403)
    // A tasks:read observer cannot answer questions or decide approvals.
    const reader = device(['tasks:read'], 'p3-int-reader')
    expect((await call(`/v1/tickets/${q2}/answer`, json('POST', { option: '红' }), reader)).status).toBe(403)
    expect((await call(`/v1/approvals/${payId}`, json('POST', { approve: false }), reader)).status).toBe(403)
  }, 30_000)

  it('keeps local browser preview read-only and handoff isolation intact across return (AC-12 regression)', async () => {
    home = mkdtempSync(join(tmpdir(), 'nuonuo-p3-int-'))
    await boot()
    const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const cnv = rt.engine.mainConversation()
    const ticketId = seedQuestionTicket(cnv, '浏览器', { question: '需要你操作', kind: 'handoff' })
    const key = `local:${ticketId}`
    let handoffWakes = 0
    ;(rt.browser as any).hasPage = (id: string) => id === ticketId
    ;(rt.browser as any).listPages = async () => [{ id: ticketId, url: 'https://local.example/', title: '本地页', handoff: rt.browser.handoffs.has(ticketId) }]
    ;(rt.browser as any).state = async (id: string) => (id === ticketId ? { url: 'https://local.example/', title: '本地页', handoff: rt.browser.handoffs.has(id) } : null)
    ;(rt.browser as any).screenshot = async () => fakePng
    ;(rt.browser as any).input = async (_id: string, a: any) => ({ url: a.url ?? 'https://local.example/next', title: '本地页2' })
    ;(rt.browser as any).steps = () => [{ n: 0, at: 1, action: '打开', url: 'https://local.example/', title: '本地页', shot: true }]
    ;(rt.browser as any).stepShot = () => Buffer.from([255, 216, 255])
    ;(rt.browser as any).closePage = async (id: string) => { rt.browser.handoffs.delete(id) }
    const originalReceive = rt.engine.receiveMessage.bind(rt.engine) as (...args: any[]) => any
    ;(rt.engine as any).receiveMessage = (...args: any[]) => { handoffWakes++; return originalReceive(...args) }
    const reader = device(['tasks:read'], 'p3-int-observer')

    // Preview does not change control; observer can read while not handed off.
    expect((await call('/v1/browsers')).status).toBe(200)
    expect((await call(`/v1/browsers/screenshot?key=${encodeURIComponent(key)}`)).status).toBe(200)
    expect((await call(`/v1/browser/${ticketId}/state`, {}, reader)).status).toBe(200)
    expect(rt.browser.handoffs.has(ticketId)).toBe(false)
    // Input before handoff is refused.
    expect((await call('/v1/browsers/input', json('POST', { key, action: { type: 'reload' } }))).status).toBe(409)
    // Handoff: duplicate click is idempotent; observer is blocked from live state/frames/input/return.
    expect((await call('/v1/browsers/handoff', json('POST', { key }))).status).toBe(200)
    expect((await call('/v1/browsers/handoff', json('POST', { key }))).status).toBe(200)
    expect(rt.browser.handoffs.has(ticketId)).toBe(true)
    expect((await call(`/v1/browsers/screenshot?key=${encodeURIComponent(key)}`, {}, reader)).status).toBe(409)
    expect((await call(`/v1/browser/${ticketId}/state`, {}, reader)).status).toBe(409)
    expect((await call(`/v1/browser/${ticketId}/steps/0`, {}, reader)).status).toBe(409)
    expect((await call('/v1/browsers/input', json('POST', { key, action: { type: 'reload' } }), reader)).status).toBe(403)
    expect((await call('/v1/browsers/return', json('POST', { key }), reader)).status).toBe(403)
    expect((await call('/v1/browsers/input', json('POST', { key, action: { type: 'reload' } }))).status).toBe(200)
    // Return wakes the waiting task once; repeated return is idempotent.
    expect((await call('/v1/browsers/return', json('POST', { key, note: '好了' }))).status).toBe(200)
    expect(handoffWakes).toBe(1)
    expect((await call('/v1/browsers/return', json('POST', { key, note: '重复' }))).status).toBe(200)
    expect(handoffWakes).toBe(1)
    expect(rt.browser.handoffs.has(ticketId)).toBe(false)
    expect((await call(`/v1/browser/${ticketId}/state`, {}, reader)).status).toBe(200)
  }, 30_000)
})
