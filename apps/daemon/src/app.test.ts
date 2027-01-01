import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { generateOf, lastUserText, streamOf, systemText } from '@nuonuo/agent-runtime/src/testing'
import { formatZonedTime, followupStats, followupUsage, resolveZonedTime, ROUTER_SESSION, saveProactiveSettings, Screener, VoiceRenderer, Reviewer } from '@nuonuo/core'
import { EventHub, EventMapper, partialString } from './events'
import { eventAllowedForScopes, requiredScopeFor } from './v1-rbac'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { ModelHub } from '@nuonuo/models'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { kvGet, kvSet, newId, schema } from '@nuonuo/db'
import { createApp } from './app'
import { approvalNeedsClient } from './channel-approvals'
import { exportAll } from './data'
import { transcript } from './views'
import { FULL_ADMIN_SCOPES } from './auth-service'
import { resolveConfig } from './config'
import { createRuntime, type Runtime } from './runtime'
import { FakeGmail } from '../../../packages/plugins/src/fakes'

let rt: Runtime
let app: ReturnType<typeof createApp>
let accessToken = ''
const LOCAL_KEY = 'test-local-admin-key-123456'
const base = 'http://127.0.0.1:7420'
const call = (path: string, init: RequestInit = {}) => app.request(`${base}${path}`, {
  ...init,
  headers: {
    host: '127.0.0.1:7420',
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
    ...(init.headers as object),
  },
})

async function waitForGmailReady(localRt: Runtime): Promise<void> {
  for (;;) {
    const health = localRt.sources.list().find(source => source.id === 'gmail')?.health
    if (health?.status === 'ok') return
    if (health?.status === 'error') throw new Error(`Fake Gmail source failed to start: ${health.detail ?? 'unknown error'}`)
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
}

beforeEach(async () => {
  process.env.NUONUO_HOME = mkdtempSync(join(tmpdir(), 'sa-home-'))
  process.env.NUONUO_SECRETS = 'file'
  delete process.env.NUONUO_WEB
  rt = await createRuntime(resolveConfig({ port: 7420 }), { lock: false })
  // Swap in a hub whose models are scripted mocks, keeping the runtime's store and secrets.
  const script = (opts: any) => {
    if (!systemText(opts).includes("You are the owner's personal assistant")) return { text: '问候' }
    if (opts.prompt.at(-1).role === 'tool') return { text: 'done' }
    const cnv = /conversation_id="([a-z]+_[a-z0-9]+)"/.exec(lastUserText(opts))?.[1]
    return { calls: [{ name: 'reply', input: { conversation_id: cnv, text: '你好，我在。' } }] }
  }
  const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
  rt.hub = new ModelHub(rt.store, rt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
  ;(rt.agents as any).hub = rt.hub
  ;(rt.engine as any).runtime = rt.agents
  accessToken = rt.auth.issueDeviceSession({ name: 'test-admin', kind: 'desktop' }, FULL_ADMIN_SCOPES, {}, 'test').accessToken
  app = createApp(rt, LOCAL_KEY)
})
afterEach(async () => { await rt.close() })

describe('access control & headless WebUI gate', () => {
  it('requires Bearer auth on /v1 endpoints, allows CORS for decoupled clients, and blocks WebUI unless --web is on', async () => {
    expect((await app.request(`${base}/v1/health`)).status).toBe(401)
    expect((await app.request(`${base}/v1/auth/methods`)).status).toBe(200)
    const ok = await call('/v1/health', { headers: { origin: 'app://nuonuo' } })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('access-control-allow-origin')).toBe('*')
    expect(ok.headers.get('access-control-allow-credentials')).toBeNull()
    expect(ok.headers.get('x-nuonuo-protocol')).toBe('2.0')
    // Legacy /api and /auth routes no longer exist; root WebUI is disabled by default.
    expect((await app.request(`${base}/`)).status).toBe(404)
    expect((await app.request(`${base}/api/health`)).status).toBe(404)
  })
  it('enforces RBAC scope isolation between light devices and admin devices', async () => {
    const chatOnly = rt.auth.issueDeviceSession({ name: 'Watch', kind: 'watch' }, ['chat'], {}, 'test')
    const res1 = await app.request(`${base}/v1/conversations`, { headers: { authorization: `Bearer ${chatOnly.accessToken}` } })
    expect(res1.status).toBe(200)
    const res2 = await app.request(`${base}/v1/providers`, { headers: { authorization: `Bearer ${chatOnly.accessToken}` } })
    expect(res2.status).toBe(403)
    const res3 = await app.request(`${base}/v1/approvals`, { headers: { authorization: `Bearer ${chatOnly.accessToken}` } })
    expect(res3.status).toBe(403)
  })
  it('saves host, port, and web toggle for the next start and reports restartNeeded', async () => {
    const before = await (await call('/v1/system/access')).json() as any
    expect(before).toMatchObject({ running: { host: '127.0.0.1', port: 7420, web: false }, restartNeeded: false, canRestart: false })
    const after = await (await call('/v1/system/access', { method: 'PUT', body: JSON.stringify({ host: '0.0.0.0', port: 7500, web: true }) })).json() as any
    expect(after).toMatchObject({ saved: { host: '0.0.0.0', port: 7500, web: true }, restartNeeded: true })
    expect((await call('/v1/system/access', { method: 'PUT', body: JSON.stringify({ host: 'not a host' }) })).status).toBe(400)
    expect((await call('/v1/system/restart', { method: 'POST' })).status).toBe(409)
  })
  it('issues 30s single-path resource tickets for protected uploads without exposing bearer tokens in URLs', async () => {
    const form = new FormData()
    form.set('file', new File(['hello'], 'hi.txt', { type: 'text/plain' }))
    const up = await app.request(`${base}/v1/uploads`, { method: 'POST', headers: { authorization: `Bearer ${accessToken}` }, body: form })
    expect(up.status).toBe(201)
    const { upload } = (await up.json()) as { upload: { id: string } }
    const ticketRes = await call('/v1/auth/resource-ticket', { method: 'POST', body: JSON.stringify({ path: `/v1/uploads/${upload.id}` }) })
    expect(ticketRes.status).toBe(201)
    const { ticket } = (await ticketRes.json()) as { ticket: string }
    expect((await app.request(`${base}/v1/uploads/${upload.id}?ticket=${encodeURIComponent(ticket)}`)).status).toBe(200)
    // Reject ticket on a different path.
    expect((await app.request(`${base}/v1/health?ticket=${encodeURIComponent(ticket)}`)).status).toBe(401)
  })
})

describe('providers and layers', () => {
  it('creates a provider without echoing its key, configures the router layer, and validates input', async () => {
    const created = await (await call('/v1/providers', { method: 'POST', body: JSON.stringify({ kind: 'anthropic', name: 'Claude', apiKey: 'sk-ant-abcd9876' }) })).json() as any
    expect(created.provider).toMatchObject({ name: 'Claude', hasKey: true, keyHint: '…9876' })
    expect(JSON.stringify(created)).not.toContain('sk-ant')
    const bad = await call('/v1/providers', { method: 'POST', body: JSON.stringify({ kind: 'openai-compatible', name: 'x' }) })
    expect(bad.status).toBe(400)
    const put = await call('/v1/roles/router', { method: 'PUT', body: JSON.stringify({ chain: [{ providerId: created.provider.id, model: 'claude-sonnet-5-5' }] }) })
    expect(put.status).toBe(200)
    const roles = await (await call('/v1/roles')).json() as any
    expect(roles.defaults).toMatchObject({ router: 'auto', voice: 'none', worker: 'high', subagent: 'high', reviewer: 'low', watchdog: 'low', summarizer: 'auto', filter: 'none' })
    expect(roles.resolved.router).toMatchObject({ source: 'router', effectiveReasoning: 'auto', defaultReasoning: 'auto', reasoningInfo: { supported: true, canDisable: true } })
    expect(roles.resolved.voice).toMatchObject({ source: 'router', model: { model: 'claude-sonnet-5-5' }, effectiveReasoning: 'none', defaultReasoning: 'none' })
    expect(roles.resolved.worker).toMatchObject({ source: 'router', model: { model: 'claude-sonnet-5-5' }, effectiveReasoning: 'high', defaultReasoning: 'high' })
    expect(roles.resolved.filter).toBeNull()
    const rInfo = await (await call(`/v1/models/reasoning-info?providerId=${created.provider.id}&model=gemini-4-argon-high`)).json() as any
    expect(rInfo).toEqual({ supported: false, fixedById: true, canDisable: false, levels: [] })
    expect((await call('/v1/roles/nope', { method: 'PUT', body: '{}' })).status).toBe(404)
  })
  it('lists a provider\'s models for a layer without caching, and keeps the suggestions when the list fails', async () => {
    const gw = (await (await call('/v1/providers', { method: 'POST', body: JSON.stringify({ kind: 'openai-compatible', name: 'gw', baseUrl: 'http://127.0.0.1:9/v1' }) })).json() as any).provider
    const res = await call(`/v1/providers/${gw.id}/models?role=reviewer`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json() as any
    expect(body.models[0]).toBe('jev-latest')
    expect(body.error).toBeTruthy()
    expect((await (await call(`/v1/providers/${gw.id}/models?role=router`)).json() as any).models).not.toContain('jev-latest')
    expect((await call(`/v1/providers/${gw.id}/models?role=nope`)).status).toBe(400)
    expect((await call('/v1/providers/missing/models')).status).toBe(404)
  })
})

describe('conversations', () => {
  it('asks for a router model before chatting', async () => {
    const { conversation } = await (await call('/v1/conversations', { method: 'POST', body: '{}' })).json() as any
    const res = await call(`/v1/conversations/${conversation.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'hi' }) })
    expect(res.status).toBe(409)
    expect(((await res.json()) as any).error.code).toBe('no_model')
  })

  it('stores the message as a trigger, lets the router answer it, names the conversation and serves tasks', async () => {
    const { provider } = await (await call('/v1/providers', { method: 'POST', body: JSON.stringify({ kind: 'openai', name: 'O', apiKey: 'k' }) })).json() as any
    await call('/v1/roles/router', { method: 'PUT', body: JSON.stringify({ chain: [{ providerId: provider.id, model: 'm' }] }) })
    const { conversation } = await (await call('/v1/conversations', { method: 'POST', body: '{}' })).json() as any
    const res = await call(`/v1/conversations/${conversation.id}/messages`, { method: 'POST', body: JSON.stringify({ content: '在吗' }) })
    expect(res.status).toBe(201)
    for (let i = 0; i < 5; i++) { await new Promise(r => setTimeout(r, 40)); await rt.agents.idle() }
    const { messages } = await (await call(`/v1/conversations/${conversation.id}/messages`)).json() as any
    expect(messages.map((m: any) => [m.role, m.content])).toEqual([['user', '在吗'], ['assistant', '你好，我在。']])
    const usage = await (await call('/v1/usage?days=1')).json() as any
    expect(usage.rows[0]).toMatchObject({ role: 'router' })
    const list = await (await call('/v1/conversations')).json() as any
    expect(list.conversations.find((c: any) => c.id === conversation.id)).toMatchObject({ title: '问候' })
    expect((await (await call('/v1/tickets')).json() as any).tickets).toEqual([])
    expect((await call('/v1/tickets/tkt_nope')).status).toBe(404)
  })

  it('serves 点子 and their cadence, and refuses to think them up without a model', async () => {
    expect(await (await call('/v1/ideas')).json()).toEqual({ batch: null, settings: { cadence: 'daily', hour: 7 } })
    const put = await call('/v1/settings/ideas', { method: 'PUT', body: JSON.stringify({ cadence: 'weekly' }) })
    expect(((await put.json()) as any).settings.cadence).toBe('weekly')
    expect((await call('/v1/settings/ideas', { method: 'PUT', body: JSON.stringify({ cadence: 'hourly' }) })).status).toBe(400)
    expect((await call('/v1/ideas/ida_nope/dismiss', { method: 'POST' })).status).toBe(400)
    expect((await call('/v1/ideas/refresh', { method: 'POST' })).status).toBe(409)
  })

  it('searches the conversations and what it remembers, taking % literally', async () => {
    const { conversation } = await (await call('/v1/conversations', { method: 'POST', body: '{}' })).json() as any
    rt.store.db.insert(schema.messages).values([
      { id: 'msg_a', conversationId: conversation.id, role: 'user', content: '那帮我盯着 XM6 耳机，降到 2000 以下告诉我', createdAt: 1 },
      { id: 'msg_b', conversationId: conversation.id, role: 'assistant', content: '折扣 100% 是假的', createdAt: 2 },
    ]).run()
    rt.memory.add({ kind: 'profile', text: '你更喜欢头戴式耳机，通勤用', trust: 'user', createdBy: 'owner' })
    const found = await (await call(`/v1/search?q=${encodeURIComponent('耳机')}`)).json() as any
    expect(found.messages.map((m: any) => m.id)).toEqual(['msg_a'])
    expect(found.memories[0].text).toContain('头戴式')
    expect(found.artifacts).toEqual([])
    const pct = await (await call(`/v1/search?q=${encodeURIComponent('0%')}`)).json() as any
    expect(pct.messages.map((m: any) => m.id)).toEqual(['msg_b'])
    expect((await (await call('/v1/search?q=%20')).json() as any).messages).toEqual([])
  })
})

describe('attachments and folder access', () => {
  it('uploads a file, sends it with a quoted message, serves it and lists it for the agent', async () => {
    const { provider } = await (await call('/v1/providers', { method: 'POST', body: JSON.stringify({ kind: 'openai', name: 'O', apiKey: 'k' }) })).json() as any
    await call('/v1/roles/router', { method: 'PUT', body: JSON.stringify({ chain: [{ providerId: provider.id, model: 'm' }] }) })
    const { conversation } = await (await call('/v1/conversations', { method: 'POST', body: '{}' })).json() as any
    rt.store.db.insert(schema.messages).values({ id: 'msg_q', conversationId: conversation.id, role: 'assistant', content: '周五前要交报告', createdAt: 1 }).run()
    const form = new FormData()
    form.set('file', new File([new Uint8Array([137, 80, 78, 71])], '../收据 1.png', { type: 'image/png' }))
    form.set('conversation', conversation.id)
    const up = await app.request(`${base}/v1/uploads`, { method: 'POST', body: form, headers: { host: "127.0.0.1:7420", authorization: `Bearer ${accessToken}` } })
    expect(up.status).toBe(201)
    const { upload } = await up.json() as any
    expect(upload).toMatchObject({ name: '收据 1.png', mime: 'image/png', size: 4 })
    const file = await call(`/v1/uploads/${upload.id}`)
    expect(file.headers.get('content-type')).toBe('image/png')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]))
    expect((await call(`/v1/conversations/${conversation.id}/messages`, { method: 'POST', body: JSON.stringify({ content: '' }) })).status).toBe(400)
    const res = await call(`/v1/conversations/${conversation.id}/messages`, { method: 'POST', body: JSON.stringify({ content: '看看这个', attachments: [upload.id], quote: 'msg_q' }) })
    expect(res.status).toBe(201)
    const { message } = await res.json() as any
    expect(message.meta.attachments).toEqual([{ id: upload.id, name: '收据 1.png', mime: 'image/png', size: 4 }])
    expect(message.meta.quote).toMatchObject({ messageId: 'msg_q' })
    const trigger = rt.store.db.select().from(schema.triggers).all().at(-1)!
    expect(trigger.text).toContain('> 周五前要交报告')
    expect(trigger.text).toContain(`[附件]\n- 收据 1.png（image/png，4B）：${join(rt.uploadsDir, upload.id, '收据 1.png')}`)
    // Sent once: a second send and deleting it are refused.
    expect((await call(`/v1/conversations/${conversation.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'again', attachments: [upload.id] }) })).status).toBe(400)
    expect((await call(`/v1/uploads/${upload.id}`, { method: 'DELETE' })).status).toBe(409)

    // Historical or delivered assistant messages with meta.result.files also expose enriched attachments[] with inferred MIME.
    rt.store.db.insert(schema.messages).values({
      id: 'msg_art_delivery',
      conversationId: conversation.id,
      role: 'assistant',
      content: '图标做好了',
      meta: { result: { ticketId: 'tkt_demo', title: '图标', summary: 'ok', files: [{ id: 'art_svg1', name: 'nuonuo-icon.svg', size: 128 }, { id: 'art_png1', name: 'nuonuo-icon-256.png', size: 1024 }] } },
      createdAt: Date.now() + 10,
    }).run()
    const listed = await (await call(`/v1/conversations/${conversation.id}/messages`)).json() as any
    const deliveredMsg = listed.messages.find((m: any) => m.id === 'msg_art_delivery')
    expect(deliveredMsg.attachments).toEqual([
      { id: 'art_svg1', name: 'nuonuo-icon.svg', mime: 'image/svg+xml', size: 128 },
      { id: 'art_png1', name: 'nuonuo-icon-256.png', mime: 'image/png', size: 1024 },
    ])
    await rt.agents.idle()
  })

  it('binds an image uploaded before #/new creates a conversation to its first message', async () => {
    const provider = rt.hub.createProvider({ kind: 'openai', name: 'O', apiKey: 'k' })
    rt.hub.saveRole('router', { chain: [{ providerId: provider.id, model: 'm' }] })
    const form = new FormData()
    form.set('file', new File([new Uint8Array([137, 80, 78, 71])], 'first.png', { type: 'image/png' }))
    const up = await app.request(`${base}/v1/uploads`, { method: 'POST', body: form, headers: { authorization: `Bearer ${accessToken}` } })
    expect(up.status).toBe(201)
    const { upload } = await up.json() as { upload: { id: string } }
    const created = await call('/v1/conversations', { method: 'POST', body: '{}' })
    const { conversation } = await created.json() as { conversation: { id: string } }
    const sent = await call(`/v1/conversations/${conversation.id}/messages`, {
      method: 'POST', body: JSON.stringify({ content: '', attachments: [upload.id] }),
    })
    expect(sent.status).toBe(201)
    const { message } = await sent.json() as { message: { id: string; attachments: unknown[] } }
    expect(message.attachments).toEqual([upload])
    expect(rt.store.db.select().from(schema.uploads).all()).toMatchObject([
      { id: upload.id, conversationId: conversation.id, messageId: message.id },
    ])
    await rt.agents.idle()
  })

  it('saves folder and app permissions, keeping the locked never-touch folders', async () => {
    const got = await (await call('/v1/settings/access')).json() as any
    expect(got.settings.locked).toEqual(expect.arrayContaining(['~/.ssh', '~/.nuonuo/env', join(rt.config.home, 'env')]))
    const put = await call('/v1/settings/access', { method: 'PUT', body: JSON.stringify({ folders: [{ path: '~/Documents', write: true }], never: ['~/.ssh', '~/Taxes'], apps: { calendar: 'auto' } }) })
    const { settings } = await put.json() as any
    expect(settings).toMatchObject({ folders: [{ path: '~/Documents', write: true }], never: ['~/Taxes'], apps: { calendar: 'auto', photos: 'off' } })
    expect((await call('/v1/settings/access', { method: 'PUT', body: JSON.stringify({ apps: { mail: 'auto' } }) })).status).toBe(400)
  })
})

describe('Muse features (backend)', () => {
  const withModel = async () => {
    const { provider } = await (await call('/v1/providers', { method: 'POST', body: JSON.stringify({ kind: 'openai', name: 'O', apiKey: 'k' }) })).json() as any
    await call('/v1/roles/router', { method: 'PUT', body: JSON.stringify({ chain: [{ providerId: provider.id, model: 'm' }] }) })
  }
  const json = (method: string, b: unknown) => ({ method, body: JSON.stringify(b) })

  it('keeps 👍/👎/收藏 on 动态 and tells the agent the taste', async () => {
    const item = rt.feed.post({ title: 'XM6 降价了' })
    const up = await (await call(`/v1/feed/${item.id}/react`, json('POST', { reaction: 'up' }))).json() as any
    expect(up.item.reaction).toBe('up')
    expect((await (await call(`/v1/feed/${item.id}/save`, json('POST', { saved: true }))).json() as any).item.saved).toBe(true)
    expect(rt.feed.taste()).toContain('👍 XM6 降价了')
    const other = rt.feed.post({ title: '天气' })
    await call(`/v1/feed/${other.id}/react`, json('POST', { reaction: 'down' }))
    expect(rt.feed.list().map(i => i.id)).toEqual([item.id])
    // 撤销 a 👎 brings the item back.
    await call(`/v1/feed/${other.id}/react`, json('POST', { reaction: null }))
    expect(rt.feed.list().map(i => i.id).sort()).toEqual([item.id, other.id].sort())
  })

  it('adds steps under a goal and keeps the dragged order', async () => {
    const a = rt.goals.create({ title: '攒钱买相机', target: 12000, unit: '元' })
    const b = rt.goals.create({ title: '睡得更早', style: 'days', target: 21 })
    const step = await call('/v1/goals', json('POST', { title: '每月存 2000', target: 6, unit: '次', parentId: a.id }))
    expect(step.status).toBe(201)
    const { goal } = await step.json() as any
    expect((await call('/v1/goals', json('POST', { title: 'x', target: 1, parentId: goal.id }))).status).toBe(400)
    const order = await (await call('/v1/goals/order', json('PUT', { ids: [b.id, a.id] }))).json() as any
    expect(order.goals.map((g: any) => g.title)).toEqual(['睡得更早', '攒钱买相机', '每月存 2000'])
    expect(rt.goals.describe()).toMatch(/攒钱买相机.*\n  └ .*每月存 2000/)
    rt.goals.remove(a.id)
    expect(rt.goals.list().map(g => g.title)).toEqual(['睡得更早'])
  })

  it('takes back, edits and regenerates messages', async () => {
    await withModel()
    const { conversation } = await (await call('/v1/conversations', { method: 'POST', body: '{}' })).json() as any
    const { message } = await (await call(`/v1/conversations/${conversation.id}/messages`, json('POST', { content: '订明天的票' }))).json() as any
    const edited = await call(`/v1/messages/${message.id}/edit`, json('POST', { content: '订后天的票' }))
    expect(edited.status).toBe(201)
    const old = rt.store.db.select().from(schema.messages).all().find(m => m.id === message.id)!
    expect(old).toMatchObject({ content: '', meta: { recalled: true, edited: true } })
    expect((await call(`/v1/messages/${message.id}/recall`, { method: 'POST' })).status).toBe(409)
    for (let i = 0; i < 5; i++) { await new Promise(r => setTimeout(r, 40)); await rt.agents.idle() }
    const reply = rt.store.db.select().from(schema.messages).all().find(m => m.role === 'assistant')!
    expect((await call(`/v1/messages/${reply.id}/regenerate`, { method: 'POST' })).status).toBe(200)
    expect(rt.store.db.select().from(schema.messages).all().find(m => m.id === reply.id)!.meta).toMatchObject({ superseded: true })
    await rt.agents.idle()
  })

  it('puts 带你去 links and cards on the assistant\'s message', () => {
    const cnv = rt.engine.mainConversation()
    const id = rt.engine.reply({ conversationId: cnv, text: '在这里改', extra: { open: { route: 'pane/permissions', label: '打开权限' } } })
    expect(rt.store.db.select().from(schema.messages).all().find(m => m.id === id)!.meta).toMatchObject({ open: { route: 'pane/permissions' } })
  })

  it('lists a routine\'s runs', async () => {
    const routine = rt.routines.create({ name: '早报', schedule: '0 8 * * *', prompt: '说说今天' })
    await call(`/v1/routines/${routine.id}/run`, { method: 'POST' })
    const { runs } = await (await call(`/v1/routines/${routine.id}/runs`)).json() as any
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ ok: true })
    await rt.agents.idle()
  })

  it('keeps 会做的事: the owner\'s are on, the assistant\'s wait to be switched on', async () => {
    const res = await call('/v1/skills', json('POST', { name: '整理周报', when: '主人说写周报', steps: '- 看日历\n- 看提交' }))
    expect(res.status).toBe(201)
    const { skill } = await res.json() as any
    expect(skill).toMatchObject({ enabled: true, by: 'owner' })
    const proposed = rt.skills.create({ name: '订餐', when: '订外卖', steps: '- 先问忌口' }, 'assistant')
    expect(proposed.enabled).toBe(false)
    expect((await (await call(`/v1/skills/${proposed.id}`, json('PATCH', { enabled: true }))).json() as any).skill.enabled).toBe(true)
    expect((await call('/v1/skills', json('POST', { name: '整理周报', when: 'x', steps: 'y' }))).status).toBe(400)
  })

  it('imports memories from another assistant after a preview', async () => {
    const text = '以下是我记得的关于你的内容：\n- 住在杭州\n- 喜欢简短的回答\n\n## 工作方式\n1. 先给结论'
    const { items } = await (await call('/v1/memories/import/preview', json('POST', { text }))).json() as any
    expect(items).toEqual([{ kind: 'profile', text: '住在杭州' }, { kind: 'profile', text: '喜欢简短的回答' }, { kind: 'lesson', text: '先给结论' }])
    const done = await (await call('/v1/memories/import', json('POST', { items: items.slice(0, 2) }))).json() as any
    expect(done).toEqual({ added: 2, existing: 0, skipped: 0 })
  })

  it('serves memory pendingGroup classifications, enforces RBAC, rejects stale confirm/reject/edit/markdown conflicts with 409, and clears atomically', async () => {
    // 1) Seed active, observing, external, heated, and legacy unknown rows
    const act = rt.memory.add({ kind: 'profile', text: '住在上海', trust: 'user', createdBy: 'owner' }) as { id: string }
    const obs = rt.memory.add({ kind: 'profile', text: '周报先看结论', trust: 'user', confidence: 0.7, createdBy: 'distiller' }) as { id: string }
    const ext = rt.memory.add({ kind: 'profile', text: '希望每晚收到进度邮件', trust: 'external', confidence: 0.95, createdBy: 'tkt_mail' }) as { id: string }
    const hot = rt.memory.add({ kind: 'profile', text: '以后再也不开会了', trust: 'user', confidence: 0.9, heated: true, createdBy: 'distiller' }) as { id: string }
    rt.store.db.insert(schema.memories).values({
      id: 'mem_legacy_pnd',
      kind: 'profile',
      scope: null,
      text: '升级前的旧待确认项',
      status: 'pending',
      trust: 'user',
      confidence: 0.65,
      pendingReason: 'unknown',
      evidence: [],
      sourceRefs: [],
      supersedes: [],
      createdBy: 'distiller',
      validFrom: 10,
      createdAt: 10,
      updatedAt: 10,
    }).run()

    // 2) RBAC: chat-only device gets 403; tasks:read device can read but cannot mutate; tasks:write can mutate
    const chatOnly = rt.auth.issueDeviceSession({ name: 'Watch', kind: 'watch' }, ['chat'], {}, 'test')
    const readOnly = rt.auth.issueDeviceSession({ name: 'Reader', kind: 'phone' }, ['tasks:read'], {}, 'test')
    expect((await app.request(`${base}/v1/memories`, { headers: { authorization: `Bearer ${chatOnly.accessToken}` } })).status).toBe(403)
    const readRes = await app.request(`${base}/v1/memories`, { headers: { authorization: `Bearer ${readOnly.accessToken}` } })
    expect(readRes.status).toBe(200)
    expect((await app.request(`${base}/v1/memories/${obs.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${readOnly.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'confirm' }),
    })).status).toBe(403)

    const listed = await readRes.json() as any
    const byId = Object.fromEntries(listed.memories.map((m: any) => [m.id, m]))
    expect(byId[act.id].pendingGroup).toBeNull()
    expect(byId[obs.id].pendingGroup).toBe('observing')
    expect(byId[ext.id].pendingGroup).toBe('review_only')
    expect(byId[hot.id].pendingGroup).toBe('review_only')
    expect(byId.mem_legacy_pnd.pendingGroup).toBe('review_only')

    // 3) Confirming obs succeeds once (also via X-HTTP-Method-Override: PATCH); stale repeat confirm/reject returns 409
    const confirmRes = await call(`/v1/memories/${obs.id}`, {
      method: 'POST',
      headers: { 'x-http-method-override': 'PATCH' },
      body: JSON.stringify({ action: 'confirm' }),
    })
    expect(confirmRes.status).toBe(200)
    expect((await confirmRes.json() as any).memory).toMatchObject({ id: obs.id, status: 'active', pendingGroup: null })

    const staleConfirm = await call(`/v1/memories/${obs.id}`, json('PATCH', { action: 'confirm' }))
    expect(staleConfirm.status).toBe(409)
    expect(((await staleConfirm.json()) as any).error.code).toBe('conflict')

    const staleReject = await call(`/v1/memories/${obs.id}`, json('PATCH', { action: 'reject' }))
    expect(staleReject.status).toBe(409)

    // Rejecting external row succeeds; editing an already-rejected row returns 409; missing row returns 404
    expect((await call(`/v1/memories/${ext.id}`, json('PATCH', { action: 'reject' }))).status).toBe(200)
    expect((await call(`/v1/memories/${ext.id}`, json('PATCH', { action: 'edit', text: '试图编辑已忽略记录' }))).status).toBe(409)
    expect((await call('/v1/memories/mem_nonexistent', json('PATCH', { action: 'confirm' }))).status).toBe(404)

    // 4) Markdown versioned PUT returns 409 when active memories changed concurrently, while legacy PUT (no version) stays compatible
    const mdSnap = await (await call('/v1/memories/markdown')).json() as { markdown: string; version: string }
    expect(mdSnap.version).toBeTruthy()
    expect(mdSnap.markdown).toContain('- 周报先看结论')
    expect(mdSnap.markdown).not.toContain('升级前的旧待确认项')

    // Simulate background promotion changing active snapshot
    rt.memory.add({ kind: 'profile', text: '后台刚生效的偏好', trust: 'user', createdBy: 'distiller' })
    const conflictPut = await call('/v1/memories/markdown', json('PUT', {
      markdown: `${mdSnap.markdown.trimEnd()}\n- 用户草稿新增的一行\n`,
      version: mdSnap.version,
    }))
    expect(conflictPut.status).toBe(409)
    expect(((await conflictPut.json()) as any).error.code).toBe('conflict')
    // Background preference was preserved!
    const freshSnap = await (await call('/v1/memories/markdown')).json() as { markdown: string; version: string }
    expect(freshSnap.markdown).toContain('- 后台刚生效的偏好')

    // Saving with refreshed version succeeds
    const okPut = await call('/v1/memories/markdown', json('PUT', {
      markdown: `${freshSnap.markdown.trimEnd()}\n- 用户核对后新增的一行\n`,
      version: freshSnap.version,
    }))
    expect(okPut.status).toBe(200)

    // Legacy client omitting `version` continues to work
    const legacyPut = await call('/v1/memories/markdown', json('PUT', {
      markdown: '## 关于你\n- 住在上海\n- 旧客户端兼容保存\n',
    }))
    expect(legacyPut.status).toBe(200)

    // 5) Bulk clear deletes all active and pending entries
    const cleared = await (await call('/v1/memories', { method: 'DELETE' })).json() as { removed: number }
    expect(cleared.removed).toBeGreaterThanOrEqual(4)
    expect(((await (await call('/v1/memories')).json()) as any).memories).toEqual([])
  })

  it('has mood on by default, records stopping a task as a faint mood signal, and stays quiet when switched off', async () => {
    const before = ((await (await call('/v1/mood')).json()) as any).mood
    expect(before.enabled).toBe(true)
    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '帮我查一下')
    const ticket = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '查机票' })
    const stopRes = await call(`/v1/tickets/${ticket.id}/stop`, { method: 'POST' })
    expect(stopRes.status).toBe(200)
    const after = ((await (await call('/v1/mood')).json()) as any).mood
    expect(after.patience).toBe(before.patience - 2)
    expect(after.mood).toBeLessThan(before.mood)
    expect(after.history.at(-1)).toMatchObject({ attitude: 'stopped', note: '停下「查机票」' })

    await call('/v1/mood', json('PUT', { enabled: false }))
    expect(((await (await call('/v1/mood')).json()) as any).mood.enabled).toBe(false)
    const trig2 = rt.engine.receiveMessage(cnv, '再查一下')
    const ticket2 = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig2.triggerId], title: '订酒店' })
    await call(`/v1/tickets/${ticket2.id}/stop`, { method: 'POST' })
    expect(((await (await call('/v1/mood')).json()) as any).mood.history).toHaveLength(after.history.length)
  })

  it('persists 2D voice tone via PUT /v1/mood with origin snapping and exposes cleaned multi-bubble replies on /v1/conversations/:id/messages', async () => {
    const initial = ((await (await call('/v1/mood')).json()) as any).mood
    expect(initial.tone).toEqual({ x: 0, y: 0, id: 'natural', label: '自然', strength: 0 })

    // Four corners: 温和 (-1, +1), 风趣 (+1, +1), 沉静 (-1, -1), 犀利 (+1, -1)
    const warm = ((await (await call('/v1/mood', json('PUT', { tone: { x: -0.8, y: 0.6 } }))).json()) as any).mood
    expect(warm.tone).toEqual({ x: -0.8, y: 0.6, id: 'warm', label: '温和', strength: 100 })

    const witty = ((await (await call('/v1/mood', json('PUT', { tone: { x: 0.6, y: 0.8 } }))).json()) as any).mood
    expect(witty.tone).toEqual({ x: 0.6, y: 0.8, id: 'witty', label: '风趣', strength: 100 })

    const calm = ((await (await call('/v1/mood', json('PUT', { tone: { x: -0.6, y: -0.8 } }))).json()) as any).mood
    expect(calm.tone).toEqual({ x: -0.6, y: -0.8, id: 'calm', label: '沉静', strength: 100 })

    const sharp = ((await (await call('/v1/mood', json('PUT', { tone: { x: 0.8, y: -0.6 } }))).json()) as any).mood
    expect(sharp.tone).toEqual({ x: 0.8, y: -0.6, id: 'sharp', label: '犀利', strength: 100 })

    // Snap near origin (< 0.06) to (0, 0) 自然
    const snapped = ((await (await call('/v1/mood', json('PUT', { tone: { x: 0.03, y: -0.04 } }))).json()) as any).mood
    expect(snapped.tone).toEqual({ x: 0, y: 0, id: 'natural', label: '自然', strength: 0 })

    // Multi-bubble reply is cleaned and exposed in Message.meta.bubbles
    const cnv = rt.engine.mainConversation()
    const msgId = rt.engine.reply({ conversationId: cnv, bubbles: ['搞定了。', '（微笑）测试也全过了。'] })
    const codeSnippet = '```ts\nconst status = 200;\n```'
    const codeMsgId = rt.engine.reply({ conversationId: cnv, bubbles: ['（叹气）配置漏了一行。', codeSnippet] })
    const { messages } = await (await call(`/v1/conversations/${cnv}/messages`)).json() as any
    const bubbleMsg = messages.find((m: any) => m.id === msgId)
    expect(bubbleMsg).toMatchObject({
      content: '搞定了\n测试也全过了',
      meta: { bubbles: ['搞定了', '测试也全过了'] },
    })
    const codeMsg = messages.find((m: any) => m.id === codeMsgId)
    expect(codeMsg).toMatchObject({
      content: `配置漏了一行\n${codeSnippet}`,
      meta: { bubbles: ['配置漏了一行', codeSnippet] },
    })
  })
})

describe('non-streaming complete replies', () => {
  it('reads partial JSON strings', () => {
    expect(partialString('{"conversation_id":"cnv_1","text":"你好\\n世', 'text')).toBe('你好\n世')
    expect(partialString('{"conversation_id":"cnv_1","text":"a\\u4e16b"}', 'text')).toBe('a世b')
    expect(partialString('{"conversation_id":"cn', 'text')).toBeUndefined()
  })
  it('does not emit reply.delta events while the router streams reply tool input, showing only complete saved replies', () => {
    const mapper = new EventMapper()
    const part = (p: any) => mapper.map({ type: 'session.part', role: 'router', sessionId: 's', part: p } as any)
    expect(part({ kind: 'tool-input-start', id: 'c1', tool: 'reply' })).toEqual([])
    expect(part({ kind: 'tool-input-delta', id: 'c1', delta: '{"conversation_id":"cnv_a' })).toEqual([])
    expect(part({ kind: 'tool-input-delta', id: 'c1', delta: '","text":"Hel' })).toEqual([])
    expect(part({ kind: 'tool-input-delta', id: 'c1', delta: 'lo"}' })).toEqual([])
    expect(mapper.map({ type: 'session.state', role: 'router', sessionId: 's', ticketId: null, state: 'running' })).toEqual([
      { type: 'session.state', role: 'router', sessionId: 's', ticketId: null, state: 'running' },
    ])
    expect(mapper.map({ type: 'message.created', conversationId: 'cnv_a', messageId: 'msg_1' })).toEqual([
      { type: 'message.created', conversationId: 'cnv_a', messageId: 'msg_1' },
    ])
  })
  it('returns strictly one complete reply without duplicate bubbles for the 13:42 更新情况 scenario', async () => {
    const cnv = rt.engine.mainConversation()
    const finalText = 'nuonuo 两天连发 5 版，重心全在「浏览器 + 图形云电脑」：\n\n- **v0.3.4**（今天 12:24）：切到原生桌面 Chromium。'
    const id1 = rt.engine.reply({ conversationId: cnv, text: finalText, callId: 'chatcmpl-tool-910cd5b7241f962a' })
    const id2 = rt.engine.reply({ conversationId: cnv, text: finalText, callId: 'chatcmpl-tool-910cd5b7241f962a' })
    const id3 = rt.engine.reply({ conversationId: cnv, text: finalText, callId: 'chatcmpl-tool-another' })
    expect(id2).toBe(id1)
    expect(id3).toBe(id1)
    const { messages } = await (await call(`/v1/conversations/${cnv}/messages`)).json() as any
    expect(messages.filter((m: any) => m.role === 'assistant' && m.content === finalText)).toHaveLength(1)
  })
})

describe('unified browsers & cloud desktop endpoints', () => {
  const json = (method: string, b: unknown) => ({ method, body: JSON.stringify(b) })

  it('drives native cloud desktop Chromium Web Browser, desktop stream, screenshots, takeover input, and ticket resume on return', async () => {
    const controls: string[] = []
    const browserCalls: Record<string, unknown>[] = []
    const openDesktopCalls: Array<{ url?: string; owner?: boolean }> = []
    const desktopInputs: unknown[] = []
    let desktopRunning = true
    let desktopTitle = '登录页'
    let desktopUrl = 'https://example.com/login'
    let handoffActive = false
    const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '登录后台看看')
    rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '查看后台' })

    const fakeComp = {
      id: 'instabox',
      title: 'Instabox 云电脑',
      pluginId: 'instabox',
      capabilities: {
        sudo: true,
        docker: true,
        sleeps: true,
        dataDir: '/data',
        maxExecSeconds: 600,
        desktop: { display: ':1', width: 1280, height: 800 },
      },
      status: async () => ({ state: 'ready' as const, name: 'box-1' }),
      wake: async () => ({ state: 'ready' as const }),
      exec: async (req: { command: string }) => ({
        exitCode: 0,
        stdout: req.command.includes('__nuonuo_ok__') ? '__nuonuo_ok__\n' : '',
        stderr: '',
      }),
      startDesktop: async () => {},
      desktopUrl: async (opts?: { viewOnly?: boolean }) => ({
        url: `https://stream.instabox.test/s1?ro=${Boolean(opts?.viewOnly)}`,
        expiresAt: '2099-01-01T00:00:00Z',
      }),
      desktopControl: async (action: 'takeover' | 'handback') => { controls.push(action) },
    }
    ;(rt.computers as any).list = () => [fakeComp]
    ;(rt.computers as any).ready = async () => {}
    ;(rt.computers as any).ensureDesktop = async () => {}
    ;(rt.computers as any).focusBrowserWindow = async () => {}
    ;(rt.computers as any).setDesktopHandoff = (_c: unknown, active: boolean) => { handoffActive = active }
    ;(rt.computers as any).desktopBrowserStatus = async () => ({
      running: desktopRunning,
      title: desktopRunning ? desktopTitle : '',
      url: desktopRunning ? desktopUrl : '',
      handoff: handoffActive,
    })
    ;(rt.computers as any).openDesktopBrowser = async (_c: unknown, url?: string, opts?: { owner?: boolean }) => {
      openDesktopCalls.push({ ...(url !== undefined ? { url } : {}), ...(opts?.owner !== undefined ? { owner: opts.owner } : {}) })
      desktopRunning = true
      if (url && url !== 'about:blank') {
        desktopUrl = url
        desktopTitle = 'Opened'
      }
      return { running: true, title: desktopTitle, url: desktopUrl }
    }
    ;(rt.computers as any).closeDesktopBrowser = async () => {
      desktopRunning = false
      desktopTitle = ''
      desktopUrl = ''
      handoffActive = false
      return true
    }
    ;(rt.computers as any).desktopScreenshot = async () => fakePng
    ;(rt.computers as any).desktopInput = async (_c: unknown, action: unknown) => { desktopInputs.push(action) }
    ;(rt.computers as any).browser = async (_c: unknown, req: Record<string, any>) => {
      browserCalls.push(req)
      return {}
    }

    // 1. Desktop stream & desktop screenshot
    const deskStream = await (await call('/v1/computers/instabox/desktop', json('POST', { viewOnly: true }))).json() as any
    expect(deskStream).toEqual({ ok: true, url: 'https://stream.instabox.test/s1?ro=true', expiresAt: '2099-01-01T00:00:00Z' })
    const deskShot = await call('/v1/computers/instabox/desktop/screenshot')
    expect(deskShot.status).toBe(200)
    expect(deskShot.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await deskShot.arrayBuffer()).equals(fakePng)).toBe(true)

    // 2. List browsers (via native desktopBrowserStatus, never calling browserd)
    const listed = await (await call('/v1/browsers')).json() as any
    const tabKey = 'cloud:instabox:desktop:browser'
    expect(listed).toEqual({
      available: true,
      computer: { id: 'instabox', title: 'Instabox 云电脑', state: 'ready', hasDesktop: true },
      pages: [{
        key: tabKey,
        kind: 'cloud',
        computerId: 'instabox',
        browser: 'desktop',
        tab: 'browser',
        title: '登录页',
        url: 'https://example.com/login',
        handoff: false,
        hasDesktop: true,
      }],
    })
    const compBrowsers = await (await call('/v1/computers/instabox/browsers')).json() as any
    expect(compBrowsers).toEqual({
      asleep: false,
      browsers: [{ name: 'desktop', idleSeconds: 0, tabs: [{ name: 'browser', title: '登录页', url: 'https://example.com/login', handoff: false }] }],
    })
    expect(browserCalls).toEqual([])

    // 3. Open URL (auto-prepending https://) and blank default browser activation
    const openedBlank = await (await call('/v1/browsers/open', json('POST', {}))).json() as any
    expect(openedBlank).toEqual({
      key: tabKey,
      url: '',
      hasDesktop: true,
      computerId: 'instabox',
    })
    expect(openDesktopCalls.at(-1)).toEqual({ owner: true })

    const opened = await (await call('/v1/browsers/open', json('POST', { url: 'example.org/path' }))).json() as any
    expect(opened).toEqual({
      key: tabKey,
      url: 'https://example.org/path',
      hasDesktop: true,
      computerId: 'instabox',
    })
    expect(openDesktopCalls.at(-1)).toEqual({ url: 'https://example.org/path', owner: true })

    // 4. Page screenshot returns desktop PNG screenshot
    const pageShot = await call(`/v1/browsers/screenshot?key=${encodeURIComponent(tabKey)}`)
    expect(pageShot.status).toBe(200)
    expect(pageShot.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await pageShot.arrayBuffer()).equals(fakePng)).toBe(true)

    // 5. Handoff -> page input & desktop input -> return (resumes ticket!)
    const ho = await (await call('/v1/browsers/handoff', json('POST', { key: tabKey }))).json() as any
    expect(ho).toEqual({ ok: true, url: 'https://example.org/path', title: 'Opened', hasDesktop: true, computerId: 'instabox' })
    expect(handoffActive).toBe(true)
    expect(controls).toEqual(['takeover'])

    const inpPage = await (await call('/v1/browsers/input', json('POST', {
      key: tabKey, mode: 'page', action: { type: 'goto', url: 'example.com/dashboard' },
    }))).json() as any
    expect(inpPage).toEqual({ ok: true, url: 'https://example.com/dashboard', title: 'Opened', key: tabKey })

    // desktop:root handoff, goto (opens native desktop browser), and return
    const hoRoot = await (await call('/v1/browsers/handoff', json('POST', { key: 'cloud:instabox:desktop:root' }))).json() as any
    expect(hoRoot).toEqual({ ok: true, url: '', title: 'Instabox 云电脑', hasDesktop: true, computerId: 'instabox' })
    const gotoRoot = await (await call('/v1/browsers/input', json('POST', {
      key: 'cloud:instabox:desktop:root', mode: 'desktop', action: { type: 'goto', url: 'baidu.com' },
    }))).json() as any
    expect(gotoRoot).toEqual({ ok: true, url: 'https://baidu.com/', title: 'Opened', key: tabKey })
    const retRoot = await (await call('/v1/browsers/return', json('POST', { key: 'cloud:instabox:desktop:root' }))).json() as any
    expect(retRoot).toEqual({ ok: true })
    // goto migrated desktop:root to desktop:browser; the retired old key is now a no-op.
    expect(controls).toEqual(['takeover', 'takeover'])

    const inpDesk = await (await call('/v1/browsers/input', json('POST', {
      key: tabKey, mode: 'desktop', action: { type: 'key', key: 'Control+a' },
    }))).json() as any
    expect(inpDesk).toEqual({ ok: true })
    expect(desktopInputs).toEqual([{ type: 'key', key: 'Control+a' }])

    const ret = await (await call('/v1/browsers/return', json('POST', { key: tabKey, note: '已登录完成' }))).json() as any
    expect(ret).toEqual({ ok: true })
    expect(handoffActive).toBe(false)
    expect(controls).toEqual(['takeover', 'takeover', 'handback'])
    const msgs = rt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv)
    expect(msgs.at(-1)?.content).toBe('已登录完成')

    // 6. Close native desktop browser
    expect(await (await call('/v1/browsers/close', json('POST', { key: tabKey }))).json()).toEqual({ ok: true })
    expect(desktopRunning).toBe(false)
    expect(browserCalls).toEqual([])
  })

  it('handles local browser keys and rejects desktop stream when computer has no desktop', async () => {
    const fakePng = Buffer.from([137, 80, 78, 71])
    ;(rt.browser as any).listPages = async () => [{ id: 'web_1', url: 'https://local.example/', title: '本地页', handoff: rt.browser.handoffs.has('web_1') }]
    ;(rt.browser as any).hasPage = (id: string) => id === 'web_1'
    ;(rt.browser as any).state = async (id: string) => (id === 'web_1' ? { url: 'https://local.example/', title: '本地页', handoff: rt.browser.handoffs.has(id) } : null)
    ;(rt.browser as any).screenshot = async () => fakePng
    ;(rt.browser as any).input = async (_id: string, a: any) => ({ url: a.url ?? 'https://local.example/', title: '本地页2' })
    let closedId = ''
    ;(rt.browser as any).closePage = async (id: string) => { closedId = id; rt.browser.handoffs.delete(id) }

    const listed = await (await call('/v1/browsers')).json() as any
    expect(listed.pages).toEqual([{
      key: 'local:web_1', kind: 'local', browser: 'local', tab: 'web_1', title: '本地页', url: 'https://local.example/', handoff: false, hasDesktop: false,
    }])
    const ho = await (await call('/v1/browsers/handoff', json('POST', { key: 'local:web_1' }))).json() as any
    expect(ho).toEqual({ ok: true, url: 'https://local.example/', title: '本地页', hasDesktop: false })
    expect(rt.browser.handoffs.has('web_1')).toBe(true)

    const shot = await call('/v1/browsers/screenshot?key=local%3Aweb_1')
    expect(shot.status).toBe(200)
    expect(shot.headers.get('content-type')).toBe('image/png')

    const inp = await (await call('/v1/browsers/input', json('POST', { key: 'local:web_1', action: { type: 'reload' } }))).json() as any
    expect(inp).toEqual({ ok: true, url: 'https://local.example/', title: '本地页2' })

    await call('/v1/browsers/return', json('POST', { key: 'local:web_1' }))
    expect(rt.browser.handoffs.has('web_1')).toBe(false)

    await call('/v1/browsers/close', json('POST', { key: 'local:web_1' }))
    expect(closedId).toBe('web_1')

    ;(rt.computers as any).list = () => [{
      id: 'headlessbox', title: '无桌面机', pluginId: 'x',
      capabilities: { sudo: false, docker: false, sleeps: false, dataDir: '/data', maxExecSeconds: 60 },
      status: async () => ({ state: 'ready' as const }),
      wake: async () => ({ state: 'ready' as const }),
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    }]
    expect((await call('/v1/computers/headlessbox/desktop', { method: 'POST' })).status).toBe(400)
  })
})

describe('Section 38 activity stream & step inspector (backend)', () => {
  it('1) returns real-time stepCount, currentStep, iconKind, and runningJobs for a running and completed Worker ticket on GET /v1/tickets', async () => {
    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '帮我编辑角色设计池并排查登录接口超时')
    rt.agents.discardPending('router')
    rt.agents.cancel('router')
    const ticket = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '排查登录接口 504 超时' })
    const sessionId = ticket.sessionId
    rt.agents.discardPending(sessionId)
    rt.agents.cancel(sessionId)

    // Mark worker session running
    rt.store.db.update(schema.sessions).set({ state: 'running', updatedAt: Date.now() }).where(schema.sessions.id as any).run()

    // Step 1: failed edit_file
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call_edit_1',
          toolName: 'edit_file',
          input: { path: `${ticket.directory}/memory/2026-11-18.md`, old_text: 'foo', new_text: 'bar' },
        },
      ],
    })
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_edit_1',
          toolName: 'edit_file',
          output: { type: 'error-text', value: 'old_text 在文件中不存在' },
        },
      ],
    })

    // Check failed step state
    const afterStep1 = await (await call('/v1/tickets')).json() as any
    const t1 = afterStep1.tickets.find((x: any) => x.id === ticket.id)
    expect(t1).toMatchObject({
      id: ticket.id,
      kind: 'ticket',
      stage: 'working',
      stepCount: 1,
      currentStep: {
        tool: 'edit_file',
        label: '编辑 memory/2026-11-18.md 失败',
        status: 'failed',
      },
      iconKind: 'error',
      runningJobs: 0,
    })

    // Step 2: succeeded edit_file
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call_edit_2',
          toolName: 'edit_file',
          input: { path: `${ticket.directory}/novelai-follow-image/character-design-pool.md`, old_text: 'a', new_text: 'b' },
        },
      ],
    })
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_edit_2',
          toolName: 'edit_file',
          output: { type: 'text', value: '已修改 novelai-follow-image/character-design-pool.md（替换 1 处）' },
        },
      ],
    })

    // Step 3: in-flight shell command (via tool-start marker before tool-end)
    const startMarkerId = rt.agents.appendEvent(sessionId, 'marker', {
      type: 'tool-start',
      tool: 'shell',
      callId: 'call_shell_3',
      input: JSON.stringify({ command: 'curl -I https://api.nuonuo.dev/v1/auth/login' }),
    })

    const duringStep3 = await (await call('/v1/tickets')).json() as any
    const t3 = duringStep3.tickets.find((x: any) => x.id === ticket.id)
    expect(t3).toMatchObject({
      id: ticket.id,
      kind: 'ticket',
      stage: 'working',
      stepCount: 3,
      currentStep: {
        tool: 'shell',
        label: '正在运行 curl -I https://api.nuonuo.dev/v1/auth/login',
        status: 'running',
      },
      iconKind: 'terminal',
      runningJobs: 0,
    })

    // Detail endpoint also exposes the in-flight tool-call in transcript
    const detailDuring = await (await call(`/v1/tickets/${ticket.id}`)).json() as any
    const duringToolCalls = detailDuring.transcript.filter((i: any) => i.kind === 'tool-call')
    expect(duringToolCalls).toHaveLength(3)
    expect(duringToolCalls.at(-1)).toMatchObject({
      kind: 'tool-call',
      callId: 'call_shell_3',
      tool: 'shell',
      input: { command: 'curl -I https://api.nuonuo.dev/v1/auth/login' },
    })

    // Finish Step 3 and report task completion
    rt.agents.appendEvent(sessionId, 'marker', { type: 'tool-end', start: startMarkerId })
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call_shell_3',
          toolName: 'shell',
          input: { command: 'curl -I https://api.nuonuo.dev/v1/auth/login' },
        },
      ],
    })
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_shell_3',
          toolName: 'shell',
          output: { type: 'text', value: '[job_1 退出码 0，用时 0.2s]\nHTTP/2 200' },
        },
      ],
    })
    rt.engine.report(ticket.id, { status: 'ready', summary: 'Updated ninth draw entry in character design pool' })
    rt.store.db.update(schema.sessions).set({ state: 'idle', updatedAt: Date.now() }).where(schema.sessions.id as any).run()

    const afterDone = await (await call('/v1/tickets')).json() as any
    const tDone = afterDone.tickets.find((x: any) => x.id === ticket.id)
    expect(tDone).toMatchObject({
      id: ticket.id,
      kind: 'ticket',
      stage: 'ended',
      stepCount: 3,
      currentStep: {
        tool: 'shell',
        label: '已运行 curl -I https://api.nuonuo.dev/v1/auth/login',
        status: 'done',
      },
      iconKind: 'file',
      runningJobs: 0,
    })
  })

  it('2) exposes Router update_my_settings action as「修改助理名字与语调」in GET /v1/tickets and returns full TicketDetail transcript on GET /v1/tickets/act_...', async () => {
    let routerStep = 0
    const scriptedRouter = new MockLanguageModelV4({
      doStream: async o => {
        const last = lastUserText(o)
        const cnv = /conversation_id="([a-z]+_[a-z0-9]+)"/.exec(last)?.[1] ?? rt.engine.mainConversation()
        routerStep++
        if (routerStep === 1) {
          return streamOf({
            calls: [
              {
                name: 'update_my_settings',
                input: {
                  persona: { name: '千绪' },
                  mood: { tone_preset: 'warm' },
                },
              },
            ],
          })
        }
        if (routerStep === 2) {
          return streamOf({
            calls: [
              {
                name: 'reply',
                input: {
                  conversation_id: cnv,
                  text: '好呀，以后就叫我千绪，语调也换成温和啦。',
                },
              },
            ],
          })
        }
        return streamOf({ text: 'done' })
      },
      doGenerate: async o => generateOf({ text: systemText(o) || '改名语调' }),
    })

    rt.hub = new ModelHub(rt.store, rt.secrets, {
      language: () => scriptedRouter,
      embedding: () => { throw new Error('unused') },
    })
    ;(rt.agents as any).hub = rt.hub
    ;(rt.engine as any).runtime = rt.agents
    const { provider } = await (await call('/v1/providers', { method: 'POST', body: JSON.stringify({ kind: 'openai', name: 'O', apiKey: 'k' }) })).json() as any
    await call('/v1/roles/router', { method: 'PUT', body: JSON.stringify({ chain: [{ providerId: provider.id, model: 'm' }] }) })

    const mapper = new EventMapper()
    const sseEvents: any[] = []
    const off = rt.bus.on(ev => {
      sseEvents.push(...mapper.map(ev))
    })

    try {
      const cnv = rt.engine.mainConversation()
      const sendRes = await call(`/v1/conversations/${cnv}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: '把你的名字改成千绪，语调切成温和' }),
      })
      expect(sendRes.status).toBe(201)
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 30))
        await rt.agents.idle()
      }

      // Check GET /v1/tickets includes the virtual ActionRun
      const listRes = await (await call('/v1/tickets')).json() as any
      const actionItem = listRes.tickets.find((t: any) => t.kind === 'action')
      expect(actionItem).toBeDefined()
      expect(actionItem.id).toMatch(/^act_/)
      expect(actionItem).toMatchObject({
        kind: 'action',
        title: '修改助理名字与语调',
        stage: 'ended',
        conversationId: cnv,
        latestReport: {
          status: 'ready',
          summary: '已将名字改为「千绪」，语调切换至温和',
        },
        ended: {
          by: 'router',
          outcome: 'completed',
        },
        stepCount: 1,
        currentStep: {
          tool: 'update_my_settings',
          label: '修改助理名字与语调',
          status: 'done',
        },
        iconKind: 'check',
        runningJobs: 0,
        cardSummary: '已将名字改为「千绪」，语调切换至温和',
      })

      // Also exposed in `actions` array
      expect(listRes.actions).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: actionItem.id, title: '修改助理名字与语调' })]),
      )

      // Check GET /v1/tickets/:id for act_... returns full TicketDetail with transcript
      const detailRes = await call(`/v1/tickets/${actionItem.id}`)
      expect(detailRes.status).toBe(200)
      const detail = await detailRes.json() as any
      expect(detail).toMatchObject({
        ticket: expect.objectContaining({
          id: actionItem.id,
          kind: 'action',
          title: '修改助理名字与语调',
        }),
        running: false,
        jobs: [],
        approvals: [],
        browser: false,
        project: null,
        usage: { tokens: 0, costUsd: 0 },
        files: [],
        reports: [
          expect.objectContaining({
            ticketId: actionItem.id,
            status: 'ready',
            summary: '已将名字改为「千绪」，语调切换至温和',
          }),
        ],
      })
      const toolCall = detail.transcript.find((i: any) => i.kind === 'tool-call' && i.tool === 'update_my_settings')
      const toolResult = detail.transcript.find((i: any) => i.kind === 'tool-result' && i.tool === 'update_my_settings')
      expect(toolCall).toMatchObject({
        kind: 'tool-call',
        tool: 'update_my_settings',
        input: {
          persona: { name: '千绪' },
          mood: { tone_preset: 'warm' },
        },
      })
      expect(toolResult).toBeDefined()
      expect(toolResult.output).toContain('"ok": true')
      expect(detail.summaryHeadline).toBe('已将名字改为「千绪」，语调切换至温和')
      expect(detail.steps).toEqual([
        expect.objectContaining({
          tool: 'update_my_settings',
          title: '修改助理名字与语调',
          brief: '已将名字改为「千绪」，语调切换至温和',
          status: 'done',
        }),
      ])

      // Check SSE events notified the frontend about the router action
      expect(sseEvents).toEqual(
        expect.arrayContaining([
          { type: 'ticket.updated', ticketId: actionItem.id },
          { type: 'activity.updated' },
        ]),
      )

      // Unknown act_ id returns 404
      expect((await call('/v1/tickets/act_nope')).status).toBe(404)
    } finally {
      off()
    }
  })

  it('3) advertises tickets.timeline in GET /v1/hello and returns structured steps, thoughts, summaryHeadline, and cardSummary on /v1/tickets*', async () => {
    const hello = await (await call('/v1/hello')).json() as any
    expect(hello.features).toContain('tickets.timeline')

    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '检查磁盘与网络健康状态')
    rt.agents.discardPending('router')
    rt.agents.cancel('router')
    const ticket = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '检查服务器健康状态' })
    const sessionId = ticket.sessionId
    rt.agents.discardPending(sessionId)
    rt.agents.cancel(sessionId)

    // Reasoning + banner shell diagnostic (succeeds)
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: '先检查磁盘空间和网关连通性，再整理总结。' },
        {
          type: 'tool-call',
          toolCallId: 'call_diag_1',
          toolName: 'shell',
          input: {
            command: 'echo "=== 磁盘空间 ==="\ndf -h\necho "=== 网关连通 ==="\nping -c 1 127.0.0.1',
          },
        },
      ],
    })
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_diag_1',
          toolName: 'shell',
          output: { type: 'text', value: '=== 磁盘空间 ===\n磁盘可用空间充足，当前使用率 42%。' },
        },
      ],
    })
    // Follow-up text note + failing shell command
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'assistant',
      content: [
        { type: 'text', text: '磁盘正常，接着尝试探测外部健康接口。' },
        {
          type: 'tool-call',
          toolCallId: 'call_diag_2',
          toolName: 'shell',
          input: { command: 'curl -fsS https://unreachable.local/health' },
        },
        {
          type: 'tool-call',
          toolCallId: 'call_poll_noise',
          toolName: 'job_status',
          input: { job: 'job_1' },
        },
        {
          type: 'tool-call',
          toolCallId: 'call_report_progress',
          toolName: 'report',
          input: { status: 'progress', summary: '已完成第 1 步，继续检查外部接口。' },
        },
      ],
    })
    rt.agents.appendEvent(sessionId, 'message', {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_diag_2',
          toolName: 'shell',
          output: { type: 'text', value: '[job_2 退出码 7，用时 0.1s]\ncurl: Failed to connect' },
        },
        {
          type: 'tool-result',
          toolCallId: 'call_poll_noise',
          toolName: 'job_status',
          output: { type: 'text', value: 'running' },
        },
        {
          type: 'tool-result',
          toolCallId: 'call_report_progress',
          toolName: 'report',
          output: { type: 'text', value: '{"ok":true}' },
        },
      ],
    })
    rt.engine.report(ticket.id, {
      status: 'ready',
      summary: '```json\n{"noise": true}\n```\n### 健康巡检结果\n磁盘与本地网关均正常，仅外部健康接口连接失败。\n更多细节见日志。',
    })

    const listRes = await (await call('/v1/tickets')).json() as any
    const item = listRes.tickets.find((x: any) => x.id === ticket.id)
    expect(item).toBeDefined()
    expect(item.cardSummary).toBe('健康巡检结果')
    expect(item.stepCount).toBe(2)
    expect(item.currentStep?.command).toBe('curl -fsS https://unreachable.local/health')

    const detail = await (await call(`/v1/tickets/${ticket.id}`)).json() as any
    expect(detail.summaryHeadline).toBe('健康巡检结果')
    expect(detail.fullSummary).toContain('磁盘与本地网关均正常')
    expect(detail.thoughts).toEqual([
      expect.objectContaining({ kind: 'reasoning', text: '先检查磁盘空间和网关连通性，再整理总结。' }),
      expect.objectContaining({ kind: 'text', text: '磁盘正常，接着尝试探测外部健康接口。' }),
    ])
    // Pure polling housekeeping (`job_status`) is filtered out of L2 timeline steps
    expect(detail.steps).toHaveLength(2)
    expect(detail.steps[0]).toMatchObject({
      callId: 'call_diag_1',
      tool: 'shell',
      iconKind: 'terminal',
      title: '诊断：磁盘空间、网关连通',
      brief: '磁盘可用空间充足，当前使用率 42%。',
      status: 'done',
      note: '磁盘正常，接着尝试探测外部健康接口。',
    })
    expect(detail.steps[0].commandOrInput).toContain('df -h')
    expect(detail.steps[1]).toMatchObject({
      callId: 'call_diag_2',
      tool: 'shell',
      iconKind: 'error',
      title: '请求外部接口失败',
      status: 'failed',
    })
    expect(detail.steps[1].commandOrInput).toBe('curl -fsS https://unreachable.local/health')
  })

  it('advertises chat.stop and stops open conversation tickets and pending router turns', async () => {
    const hello = await (await call('/v1/hello')).json() as any
    expect(hello.features).toContain('chat.stop')

    expect((await call('/v1/conversations/conv_missing/stop', { method: 'POST' })).status).toBe(404)

    const { conversation } = await (await call('/v1/conversations', { method: 'POST', body: '{}' })).json() as any
    const trigger = rt.engine.receiveMessage(conversation.id, '帮我跑个长任务')
    const ticket = rt.engine.startTask({
      conversationId: conversation.id,
      triggerIds: [trigger.triggerId],
      title: '测试长任务',
    })

    const res = await call(`/v1/conversations/${conversation.id}/stop`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.ok).toBe(true)
    expect(body.stoppedTickets).toEqual([ticket.id])
    expect(typeof body.cancelledRouter).toBe('boolean')

    expect(rt.engine.tickets({ threadId: rt.engine.threadOf(conversation.id), open: true })).toEqual([])
    expect(rt.engine.ticket(ticket.id).ended).toBeTruthy()
    expect(rt.agents.pending('router').length).toBe(0)
  })
})

describe('PR2: <bootId>:<seq> SSE EventHub, Last-Event-ID replay/reset, RBAC & GET /v1/state', () => {
  async function readSseUntil(
    res: Response,
    predicate: (frames: Array<{ event: string; id?: string; data: any }>) => boolean,
    abort: AbortController,
    timeoutMs = 3_000,
  ): Promise<Array<{ event: string; id?: string; data: any }>> {
    const frames: Array<{ event: string; id?: string; data: any }> = []
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const timer = setTimeout(() => abort.abort(), timeoutMs)
    try {
      while (!predicate(frames)) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n')
        let cut: number
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          let event = 'message'
          let id: string | undefined
          const dataLines: string[] = []
          for (const line of block.split('\n')) {
            if (!line || line.startsWith(':')) continue
            const colon = line.indexOf(':')
            const field = colon < 0 ? line : line.slice(0, colon)
            const val = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
            if (field === 'event') event = val
            else if (field === 'id') id = val
            else if (field === 'data') dataLines.push(val)
          }
          const rawData = dataLines.join('\n')
          let parsed: any = rawData
          try { parsed = rawData ? JSON.parse(rawData) : undefined } catch { /* keep raw */ }
          frames.push({ event, ...(id !== undefined ? { id } : {}), data: parsed })
          if (predicate(frames)) break
        }
      }
    } finally {
      clearTimeout(timer)
      abort.abort()
      await reader.cancel().catch(() => {})
    }
    return frames
  }

  it('assigns global <bootId>:<seq> cursors, replays RBAC-filtered deltas on Last-Event-ID, and emits event: reset on stale/wrong bootId', async () => {
    // 1. Initial connection establishes bootId & starting cursor (`replayed: false`)
    const ctrl1 = new AbortController()
    const res1 = await call('/v1/events', { signal: ctrl1.signal })
    expect(res1.status).toBe(200)
    const initial = await readSseUntil(res1, fs => fs.some(f => f.event === 'ready'), ctrl1)
    expect(initial).toHaveLength(1)
    const ready1 = initial[0]!
    expect(ready1.event).toBe('ready')
    expect(ready1.data.replayed).toBe(false)
    expect(ready1.data.bootId).toMatch(/^[0-9a-f]{8}$/)
    const bootId: string = ready1.data.bootId
    expect(ready1.id).toBe(ready1.data.cursor)
    const startSeq = Number(ready1.data.cursor.split(':')[1])

    // 2. Emit mixed bus events while disconnected:
    //    - router session.state (allowed for `chat` & `admin`)
    //    - worker session.state (requires `tasks:read` — must be filtered out for `['chat', 'approvals']`)
    //    - settings.updated (admin only — must be filtered out for `['chat', 'approvals']`)
    //    - approval.updated (produces ticket.updated [tasks:read] + approval [approvals])
    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '需要确认一下')
    rt.agents.discardPending('ses_router')
    rt.agents.cancel('ses_router')
    await rt.agents.idle()
    const ticket = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '部署任务' })
    rt.agents.discardPending(ticket.sessionId)
    rt.agents.cancel(ticket.sessionId)
    await rt.agents.idle()
    rt.store.db.insert(schema.approvals).values({
      id: 'apv_replay_1',
      ticketId: ticket.id,
      sessionId: ticket.sessionId,
      tool: 'shell',
      input: { command: 'rm -rf ./tmp-cache', summary: '清理缓存' },
      risk: 'destructive',
      reason: '清理临时目录',
      status: 'pending',
      createdAt: Date.now(),
    }).run()

    // Capture current cursor right before our controlled delta sequence
    const snapBefore = await (await call('/v1/state')).json() as any
    expect(snapBefore.bootId).toBe(bootId)
    const baseCursor: string = snapBefore.cursor
    const baseSeq = Number(baseCursor.split(':')[1])
    expect(baseSeq).toBeGreaterThanOrEqual(startSeq)

    rt.bus.emit({ type: 'session.state', role: 'router', sessionId: 'ses_router', ticketId: null, state: 'running' })
    rt.bus.emit({ type: 'session.state', role: 'worker', sessionId: ticket.sessionId, ticketId: ticket.id, state: 'running' })
    rt.bus.emit({ type: 'settings.updated', keys: ['review'] })
    rt.bus.emit({ type: 'approval.updated', ticketId: ticket.id, approvalId: 'apv_replay_1', status: 'pending' })

    // 3. Reconnect as lightweight `['chat', 'approvals']` client with `Last-Event-ID: <bootId>:<baseSeq>`
    const light = rt.auth.issueDeviceSession({ name: 'Phone', kind: 'phone' }, ['chat', 'approvals'], {}, 'test')
    const ctrl2 = new AbortController()
    const res2 = await app.request(`${base}/v1/events`, {
      signal: ctrl2.signal,
      headers: {
        host: '127.0.0.1:7420',
        authorization: `Bearer ${light.accessToken}`,
        'last-event-id': baseCursor,
      },
    })
    expect(res2.status).toBe(200)
    const lightReplay = await readSseUntil(res2, fs => fs.some(f => f.event === 'ready'), ctrl2)

    // Light client MUST receive router session.state + approval requested + ready(replayed: true),
    // and MUST NOT receive worker session.state, ticket.updated, or settings.updated!
    const lightReady = lightReplay.at(-1)!
    expect(lightReady.event).toBe('ready')
    expect(lightReady.data.replayed).toBe(true)
    expect(lightReady.data.bootId).toBe(bootId)

    const replayedItems = lightReplay.slice(0, -1)
    expect(replayedItems.map(f => ({ event: f.event, type: f.data?.type, role: f.data?.role, op: f.data?.op }))).toEqual([
      { event: 'message', type: 'session.state', role: 'router', op: undefined },
      { event: 'approval', type: undefined, role: undefined, op: 'requested' },
    ])
    const endCursor: string = lightReady.data.cursor
    const endSeq = Number(endCursor.split(':')[1])
    expect(endSeq).toBeGreaterThanOrEqual(baseSeq + 5)
    expect(replayedItems[0]!.id).toBe(`${bootId}:${baseSeq + 1}`)
    expect(replayedItems[1]!.id).toBe(endCursor)
    expect(replayedItems[1]!.data.approval).toMatchObject({ id: 'apv_replay_1', ticketId: ticket.id, conversationId: cnv })

    // 4. Reconnect as admin via `?lastEventId=` query param -> receives ALL delta frames in exact monotonic seq order
    const ctrl3 = new AbortController()
    const res3 = await call(`/v1/events?lastEventId=${encodeURIComponent(baseCursor)}`, { signal: ctrl3.signal })
    const adminReplay = await readSseUntil(res3, fs => fs.some(f => f.event === 'ready'), ctrl3)
    expect(adminReplay.at(-1)).toMatchObject({ event: 'ready', data: { replayed: true, cursor: endCursor } })
    const expectedIds = Array.from({ length: endSeq - baseSeq }, (_, idx) => `${bootId}:${baseSeq + 1 + idx}`)
    expect(adminReplay.slice(0, -1).map(f => f.id)).toEqual(expectedIds)

    // 5. Wrong bootId cursor -> immediately receives `event: reset` followed by `event: ready (replayed: false)`
    const ctrl4 = new AbortController()
    const res4 = await call('/v1/events', {
      signal: ctrl4.signal,
      headers: { 'last-event-id': '00000000:1' },
    })
    const resetFrames = await readSseUntil(res4, fs => fs.some(f => f.event === 'ready'), ctrl4)
    expect(resetFrames).toHaveLength(2)
    expect(resetFrames[0]).toMatchObject({
      event: 'reset',
      id: endCursor,
      data: { bootId, cursor: endCursor, reason: 'stale_cursor' },
    })
    expect(resetFrames[1]).toMatchObject({
      event: 'ready',
      id: endCursor,
      data: { bootId, cursor: endCursor, replayed: false },
    })
  })

  it('evicts old cursors past the ring buffer boundary and triggers event: reset', () => {
    const listeners = new Set<(e: any) => void>()
    const fakeBus = {
      on: (fn: (e: any) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      emit: (e: any) => { for (const fn of listeners) fn(e) },
    }
    const hub = new EventHub(fakeBus, { maxBuffer: 3, bootId: 'a1b2c3d4' })
    for (let i = 1; i <= 5; i++) {
      fakeBus.emit({ type: 'conversation.updated', conversationId: `cnv_${i}` })
    }
    // Buffer holds seq [3, 4, 5]. Cursor seq=2 (oldest - 1) can replay 3, 4, 5 cleanly!
    const exactBoundary = hub.subscribe({
      rawLastEventId: 'a1b2c3d4:2',
      readyMeta: { protocol: '2.0', device: 'd1', sessionId: 's1' },
      allow: () => true,
      onFrame: () => {},
    })
    expect(exactBoundary.initial.map(f => `${f.event}:${f.id}`)).toEqual([
      'message:a1b2c3d4:3',
      'message:a1b2c3d4:4',
      'message:a1b2c3d4:5',
      'ready:a1b2c3d4:5',
    ])
    expect((exactBoundary.initial.at(-1)!.data as any).replayed).toBe(true)
    exactBoundary.unsubscribe()

    // Cursor seq=1 (< oldest - 1) lost seq 2 -> must emit reset + ready(replayed: false)
    const evicted = hub.subscribe({
      rawLastEventId: 'a1b2c3d4:1',
      readyMeta: { protocol: '2.0', device: 'd1', sessionId: 's1' },
      allow: () => true,
      onFrame: () => {},
    })
    expect(evicted.initial.map(f => f.event)).toEqual(['reset', 'ready'])
    expect(evicted.initial[0]!.data).toEqual({ bootId: 'a1b2c3d4', cursor: 'a1b2c3d4:5', reason: 'stale_cursor' })
    expect((evicted.initial[1]!.data as any).replayed).toBe(false)
    evicted.unsubscribe()
    hub.close()
  })

  it('serves GET /v1/state with chat scope, exposing pendingApprovals for lightweight [chat, approvals] clients and hiding approvals without approvals scope', async () => {
    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '准备发布')
    rt.agents.discardPending('ses_router')
    rt.agents.cancel('ses_router')
    await rt.agents.idle()
    const ticket = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '发布版本' })
    rt.agents.discardPending(ticket.sessionId)
    rt.agents.cancel(ticket.sessionId)
    await rt.agents.idle()
    rt.store.db.insert(schema.approvals).values({
      id: 'apv_state_1',
      ticketId: ticket.id,
      sessionId: ticket.sessionId,
      tool: 'shell',
      input: { command: 'npm publish', summary: '发布到 npm' },
      risk: 'external',
      reason: '对外发布包',
      status: 'pending',
      createdAt: Date.now(),
    }).run()

    // Lightweight client with ['chat', 'approvals'] (NO tasks:read!) gets 200 on /v1/state with pendingApprovals and non-watchdog tickets
    const light = rt.auth.issueDeviceSession({ name: 'Phone', kind: 'phone' }, ['chat', 'approvals'], {}, 'test')
    const resLight = await app.request(`${base}/v1/state`, {
      headers: { host: '127.0.0.1:7420', authorization: `Bearer ${light.accessToken}` },
    })
    expect(resLight.status).toBe(200)
    const snapLight = (await resLight.json()) as any
    expect(snapLight.bootId).toMatch(/^[0-9a-f]{8}$/)
    expect(snapLight.cursor).toMatch(/^[0-9a-f]{8}:\d+$/)
    expect(typeof snapLight.serverTime).toBe('number')
    expect(snapLight.router).toEqual({ state: 'idle' })
    expect(snapLight.activeTickets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: ticket.id,
          conversationId: cnv,
          title: '发布版本',
          stage: 'person/approve',
          sessionState: 'idle',
        }),
      ]),
    )
    expect(snapLight.pendingApprovals).toEqual([
      expect.objectContaining({
        id: 'apv_state_1',
        ticketId: ticket.id,
        conversationId: cnv,
        command: 'npm publish',
      }),
    ])

    // Chat-only client (no approvals) gets 200 on /v1/state with empty pendingApprovals
    const chatOnly = rt.auth.issueDeviceSession({ name: 'Speaker', kind: 'speaker' }, ['chat'], {}, 'test')
    const resChat = await app.request(`${base}/v1/state`, {
      headers: { host: '127.0.0.1:7420', authorization: `Bearer ${chatOnly.accessToken}` },
    })
    expect(resChat.status).toBe(200)
    expect(((await resChat.json()) as any).pendingApprovals).toEqual([])

    // RBAC scope matrix checks for /state and router vs worker session.state
    expect(requiredScopeFor('/state', 'GET')).toBe('chat')
    expect(requiredScopeFor('/state', 'POST')).toBe('admin')
    expect(eventAllowedForScopes({ type: 'session.state', role: 'router', sessionId: 'ses_router', state: 'running' }, ['chat'])).toBe(true)
    expect(eventAllowedForScopes({ type: 'session.state', role: 'worker', sessionId: 'ses_1', ticketId: 'tkt_1', state: 'running' }, ['chat'])).toBe(false)
    expect(eventAllowedForScopes({ type: 'session.state', role: 'worker', sessionId: 'ses_1', ticketId: 'tkt_1', state: 'running' }, ['tasks:read'])).toBe(true)

    // Unauthenticated GET /v1/state returns 401; non-admin POST /v1/state returns 403
    expect((await app.request(`${base}/v1/state`)).status).toBe(401)
    const resPostDenied = await app.request(`${base}/v1/state`, {
      method: 'POST',
      headers: { host: '127.0.0.1:7420', authorization: `Bearer ${chatOnly.accessToken}` },
    })
    expect(resPostDenied.status).toBe(403)
  })
})

describe('PR3: surgical POST /v1/conversations/:id/stop isolation', () => {
  it('stopping side conversation B drops only B items and preserves main conversation A queued router inbox items', async () => {
    const mainCnv = rt.engine.mainConversation()
    const { conversation: sideB } = await (await call('/v1/conversations', { method: 'POST', body: '{}' })).json() as any

    // Push pending Router inbox items for both Main A and Side B without waking (no model configured in daemon test)
    rt.engine.ensureThread(mainCnv)
    rt.engine.ensureThread(sideB.id)
    const now = Date.now()
    rt.store.db.insert(schema.triggers).values([
      { id: 'trg_main_keep', threadId: `webchat:${mainCnv}`, source: 'webchat', actor: 'owner', human: true, text: '主聊保留消息', at: now },
      { id: 'trg_side_drop', threadId: `webchat:${sideB.id}`, source: 'webchat', actor: 'owner', human: true, text: '侧聊要停掉的消息', at: now + 1 },
    ]).run()
    rt.store.atomic(() => {
      rt.agents.push('ses_router', { type: 'trigger', triggerId: 'trg_main_keep' }, { wake: false, human: true })
      rt.agents.push('ses_router', { type: 'trigger', triggerId: 'trg_side_drop' }, { wake: false, human: true })
    })

    const res = await call(`/v1/conversations/${sideB.id}/stop`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.ok).toBe(true)
    expect(body.cancelledRouter).toBe(true)

    // Side B's pending trigger was surgically discarded while Main A's trigger stays intact!
    const remaining = rt.agents.pending('ses_router').map(i => i.payload.triggerId)
    expect(remaining).toContain('trg_main_keep')
    expect(remaining).not.toContain('trg_side_drop')
  })
})

describe('Track B security hardening, RBAC, isolation & cleanup regressions', () => {
  it('enforces admin scope on destructive/global routes and requires currentPassword for DELETE /v1/auth/password', async () => {
    const chatOnly = rt.auth.issueDeviceSession({ name: 'Speaker', kind: 'speaker' }, ['chat'], {}, 'test')
    const chatHeaders = { host: '127.0.0.1:7420', authorization: `Bearer ${chatOnly.accessToken}`, 'content-type': 'application/json' }

    expect((await app.request(`${base}/v1/conversations`, { method: 'DELETE', headers: chatHeaders })).status).toBe(403)
    expect((await app.request(`${base}/v1/settings/client-prefs`, { method: 'PUT', headers: chatHeaders, body: JSON.stringify({ theme: 'dark' }) })).status).toBe(403)
    expect((await app.request(`${base}/v1/instructions`, { method: 'PUT', headers: chatHeaders, body: JSON.stringify({ content: 'hack' }) })).status).toBe(403)
    expect((await app.request(`${base}/v1/instructions/append`, { method: 'POST', headers: chatHeaders, body: JSON.stringify({ line: 'hack' }) })).status).toBe(403)
    expect((await app.request(`${base}/v1/instructions/edit`, { method: 'POST', headers: chatHeaders, body: JSON.stringify({ find: 'a', replace: 'b' }) })).status).toBe(403)
    // Read-only client-prefs remains allowed for chat scope.
    expect((await app.request(`${base}/v1/settings/client-prefs`, { method: 'GET', headers: chatHeaders })).status).toBe(200)

    // DELETE /v1/auth/password via admin bearer token requires currentPassword.
    await rt.auth.setPassword('trackb-strong-pass-1')
    expect((await call('/v1/auth/password', { method: 'DELETE', body: JSON.stringify({}) })).status).toBe(401)
    expect((await call('/v1/auth/password', { method: 'DELETE', body: JSON.stringify({ currentPassword: 'wrong-password' }) })).status).toBe(401)
    expect((await call('/v1/auth/password', { method: 'DELETE', body: JSON.stringify({ currentPassword: 'trackb-strong-pass-1' }) })).status).toBe(200)
    expect(rt.auth.hasPassword()).toBe(false)
  })

  it('enforces bodyLimit 413, isolates watchdog conversations/search, returns enriched edited message, and handles malformed plugin URLs safely', async () => {
    // 1. JSON body exceeding 2 MiB limit returns 413 Payload Too Large.
    const huge = JSON.stringify({ text: 'a'.repeat(2 * 1024 * 1024 + 4096) })
    const overLimit = await call('/v1/conversations', { method: 'POST', body: huge })
    expect(overLimit.status).toBe(413)

    // 2. Watchdog conversation is protected from delete and excluded from /v1/search.
    const watchdogId = 'watchdog'
    const now = Date.now()
    rt.store.db.insert(schema.conversations).values({ id: watchdogId, title: 'watchdog', source: 'watchdog', createdAt: now, updatedAt: now }).onConflictDoNothing().run()
    rt.store.db.insert(schema.messages).values({ id: 'msg_wd_probe', conversationId: watchdogId, role: 'assistant', content: 'secret-watchdog-sentinel-991', createdAt: now }).run()

    const delWdAdmin = await call(`/v1/conversations/${watchdogId}`, { method: 'DELETE' })
    expect(delWdAdmin.status).toBe(409)

    const chatOnly = rt.auth.issueDeviceSession({ name: 'Phone', kind: 'phone' }, ['chat'], {}, 'test')
    const delWdChat = await app.request(`${base}/v1/conversations/${watchdogId}`, {
      method: 'DELETE',
      headers: { host: '127.0.0.1:7420', authorization: `Bearer ${chatOnly.accessToken}` },
    })
    expect(delWdChat.status).toBe(404)

    const reader = rt.auth.issueDeviceSession({ name: 'Reader', kind: 'tablet' }, ['chat', 'tasks:read'], {}, 'test')
    const searchRes = await app.request(`${base}/v1/search?q=secret-watchdog-sentinel-991`, {
      headers: { host: '127.0.0.1:7420', authorization: `Bearer ${reader.accessToken}` },
    })
    expect(searchRes.status).toBe(200)
    const searchBody = await searchRes.json() as { messages: unknown[] }
    expect(searchBody.messages).toEqual([])

    // 3. POST /v1/messages/:id/edit returns enriched message (with text/content/attachments).
    const cnv = rt.engine.mainConversation()
    const { messageId } = rt.engine.receiveMessage(cnv, 'original text')
    const editRes = await call(`/v1/messages/${messageId}/edit`, {
      method: 'POST',
      body: JSON.stringify({ content: 'updated text' }),
    })
    expect(editRes.status).toBe(201)
    const editedBody = await editRes.json() as { message: { text: string; content: string; attachments: unknown[] } }
    expect(editedBody.message.text).toBe('updated text')
    expect(editedBody.message.content).toBe('updated text')
    expect(Array.isArray(editedBody.message.attachments)).toBe(true)

    // 4. Malformed percent encoding in /plugin-window does not throw 500, and regex chars in /plugin/:id do not crash.
    const badWin = await app.request(`${base}/v1/plugin-window/test-plugin/nonce/%E0%A4%A`)
    expect([400, 401, 403, 404]).toContain(badWin.status)
    const regexPlugin = await call('/v1/plugin/foo[bar/hello')
    expect(regexPlugin.status).toBe(404)
  })

  it('distinguishes forbidden and missing artifacts and sandboxes SVG downloads', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const cnv = rt.engine.mainConversation()
    const trg = rt.engine.receiveMessage(cnv, 'make artifacts')
    const ticket = rt.engine.startTask({ conversationId: cnv, triggerIds: [trg.triggerId], title: 'Artifact safety' })
    fs.mkdirSync(ticket.directory, { recursive: true })

    // Legitimate SVG inside ticket.directory -> must be served as attachment with sandbox CSP.
    const svgPath = path.join(ticket.directory, 'diagram.svg')
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const svgId = 'art_svg_safe'
    rt.store.db.insert(schema.artifacts).values({
      id: svgId,
      ticketId: ticket.id,
      name: 'diagram.svg',
      path: 'diagram.svg',
      size: 76,
      createdAt: Date.now(),
    }).run()

    const svgRes = await call(`/v1/artifacts/${svgId}`)
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers.get('content-disposition')).toContain('attachment;')
    expect(svgRes.headers.get('content-security-policy')).toContain('sandbox')

    // Symlink inside ticket.directory pointing outside -> must be blocked with 403.
    const outsideFile = path.join(rt.config.home, 'outside-secret.txt')
    fs.writeFileSync(outsideFile, 'TOP-SECRET')
    const linkPath = path.join(ticket.directory, 'escape.txt')
    fs.symlinkSync(outsideFile, linkPath)
    const escapeId = 'art_symlink_escape'
    rt.store.db.insert(schema.artifacts).values({
      id: escapeId,
      ticketId: ticket.id,
      name: 'escape.txt',
      path: 'escape.txt',
      size: 10,
      createdAt: Date.now(),
    }).run()

    const escapeRes = await call(`/v1/artifacts/${escapeId}`)
    expect(escapeRes.status).toBe(403)
    expect(await escapeRes.json()).toMatchObject({ error: { code: 'forbidden' } })

    fs.unlinkSync(linkPath)
    const missing = await call(`/v1/artifacts/${escapeId}`)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ error: { code: 'missing' } })
  })

  it('deletes upload files and database records on conversation removal', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const { conversation: side } = await (await call('/v1/conversations', { method: 'POST', body: '{}' })).json() as { conversation: { id: string } }
    const form = new FormData()
    form.append('file', new Blob(['hello upload'], { type: 'text/plain' }), 'note.txt')
    form.append('conversation', side.id)
    const upRes = await app.request(`${base}/v1/uploads`, {
      method: 'POST',
      headers: { host: '127.0.0.1:7420', authorization: `Bearer ${accessToken}` },
      body: form,
    })
    expect(upRes.status).toBe(201)
    const { upload } = await upRes.json() as { upload: { id: string } }
    const uploadDir = path.join(rt.config.home, 'uploads', upload.id)
    expect(fs.existsSync(uploadDir)).toBe(true)

    const delSide = await call(`/v1/conversations/${side.id}`, { method: 'DELETE' })
    expect(delSide.status).toBe(204)
    expect(fs.existsSync(uploadDir)).toBe(false)
    expect((await call(`/v1/uploads/${upload.id}`)).status).toBe(404)
  })
})

describe('AC-12 browser and cloud desktop handoff isolation', () => {
  const json = (method: string, b: unknown) => ({ method, body: JSON.stringify(b) })
  const callAs = (token: string, path: string, init: RequestInit = {}) => app.request(`${base}${path}`, {
    ...init,
    headers: {
      host: '127.0.0.1:7420',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(init.headers as object),
    },
  })
  const messageCount = (cnv: string) => rt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv).length
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  it('local browser: preview never grants control, input needs handoff, observers cannot read handed-off state, and return wakes once', async () => {
    const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '打开本地页面')
    const task = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '本地浏览器' })
    const pageId = task.id
    const key = `local:${pageId}`
    let shotCalls = 0
    ;(rt.browser as any).listPages = async () => [{ id: pageId, url: 'https://local.example/', title: '本地页', handoff: rt.browser.handoffs.has(pageId) }]
    ;(rt.browser as any).hasPage = (id: string) => id === pageId
    ;(rt.browser as any).state = async (id: string) => (id === pageId ? { url: 'https://local.example/', title: '本地页', handoff: rt.browser.handoffs.has(id) } : null)
    ;(rt.browser as any).screenshot = async () => { shotCalls++; return fakePng }
    ;(rt.browser as any).input = async (_id: string, a: any) => ({ url: a.url ?? 'https://local.example/', title: '本地页2' })
    ;(rt.browser as any).steps = () => [{ n: 0, at: 1, action: '打开', url: 'https://local.example/', title: '本地页', shot: true }]
    ;(rt.browser as any).stepShot = () => Buffer.from([255, 216, 255])
    ;(rt.browser as any).closePage = async (id: string) => { rt.browser.handoffs.delete(id) }

    const reader = rt.auth.issueDeviceSession({ name: 'Watch', kind: 'watch' }, ['tasks:read'], {}, 'test').accessToken

    // Preview reads and open do not grant or clear control.
    expect((await call('/v1/browsers')).status).toBe(200)
    expect((await call(`/v1/browsers/screenshot?key=${encodeURIComponent(key)}`)).status).toBe(200)
    expect((await call(`/v1/browser/${pageId}/screenshot`)).status).toBe(200)
    expect((await callAs(reader, `/v1/browser/${pageId}/state`)).status).toBe(200)
    expect((await callAs(reader, `/v1/browser/${pageId}/steps/0`)).status).toBe(200)
    expect(rt.browser.handoffs.has(pageId)).toBe(false)
    expect((await call('/v1/browsers/input', json('POST', { key, action: { type: 'reload' } }))).status).toBe(409)

    const ho = await call('/v1/browsers/handoff', json('POST', { key }))
    expect(ho.status).toBe(200)
    expect(rt.browser.handoffs.has(pageId)).toBe(true)
    expect((await call('/v1/browsers/handoff', json('POST', { key }))).status).toBe(200)
    expect(rt.browser.handoffs.has(pageId)).toBe(true)

    // Ordinary tasks:read observers cannot see handed-off live state or frames, even with forged query/body markers.
    expect((await callAs(reader, `/v1/browsers/screenshot?key=${encodeURIComponent(key)}&owner=true`)).status).toBe(409)
    expect((await callAs(reader, `/v1/browser/${pageId}/screenshot`)).status).toBe(409)
    expect((await callAs(reader, `/v1/browser/${pageId}/state`)).status).toBe(409)
    expect((await callAs(reader, `/v1/browser/${pageId}/steps/0`)).status).toBe(409)
    expect((await callAs(reader, '/v1/browsers/input', json('POST', { key, action: { type: 'reload' }, owner: true }))).status).toBe(403)
    expect((await callAs(reader, '/v1/browsers/return', json('POST', { key }))).status).toBe(403)
    expect(rt.browser.handoffs.has(pageId)).toBe(true)

    // Trusted admin/owner context can still view and operate the handed-off page.
    expect((await call(`/v1/browsers/screenshot?key=${encodeURIComponent(key)}`)).status).toBe(200)
    expect((await call(`/v1/browser/${pageId}/screenshot`)).status).toBe(200)
    expect(shotCalls).toBeGreaterThanOrEqual(2)
    const inp = await call('/v1/browsers/input', json('POST', { key, action: { type: 'reload' }, owner: true, principal: { scopes: ['admin'] } }))
    expect(inp.status).toBe(200)

    const before = messageCount(cnv)
    expect((await call('/v1/browsers/return', json('POST', { key, note: '本地完成' }))).status).toBe(200)
    expect(rt.browser.handoffs.has(pageId)).toBe(false)
    expect(messageCount(cnv)).toBe(before + 1)
    expect((await call('/v1/browsers/return', json('POST', { key, note: '重复' }))).status).toBe(200)
    expect(messageCount(cnv)).toBe(before + 1)
    expect((await callAs(reader, `/v1/browser/${pageId}/screenshot`)).status).toBe(200)
  })

  it('cloud desktop: input needs handoff, return failure keeps protection, success wakes once, observers stay blocked', async () => {
    const fakePng = Buffer.from([137, 80, 78, 71])
    const controls: string[] = []
    const desktopInputs: unknown[] = []
    let failHandback = false
    const fakeComp = {
      id: 'deskbox',
      title: '桌面云电脑',
      pluginId: 'test',
      capabilities: { sudo: false, docker: false, sleeps: false, dataDir: '/data', maxExecSeconds: 60, desktop: { display: ':1', width: 1280, height: 800 } },
      status: async () => ({ state: 'ready' as const }),
      wake: async () => ({ state: 'ready' as const }),
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      startDesktop: async () => {},
      desktopControl: async (action: 'takeover' | 'handback') => {
        if (action === 'handback' && failHandback) throw new Error('cloud offline')
        controls.push(action)
      },
    }
    ;(rt.computers as any).list = () => [fakeComp]
    ;(rt.computers as any).ready = async () => {}
    ;(rt.computers as any).ensureDesktop = async () => {}
    ;(rt.computers as any).focusBrowserWindow = async () => {}
    ;(rt.computers as any).desktopBrowserStatus = async () => ({ running: true, title: '登录页', url: 'https://example.com/login', handoff: rt.computers.hasDesktopHandoff(fakeComp as any) })
    ;(rt.computers as any).desktopScreenshot = async () => fakePng
    ;(rt.computers as any).desktopInput = async (_c: unknown, action: unknown) => { desktopInputs.push(action) }
    ;(rt.computers as any).openDesktopBrowser = async () => ({ running: true, title: 'Opened', url: 'https://example.com' })

    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '登录云桌面')
    rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '云桌面登录' })
    const key = 'cloud:deskbox:desktop:browser'
    const reader = rt.auth.issueDeviceSession({ name: 'Watch', kind: 'watch' }, ['tasks:read'], {}, 'test').accessToken

    expect((await call('/v1/browsers/input', json('POST', { key, mode: 'page', action: { type: 'reload' } }))).status).toBe(409)
    expect((await call('/v1/computers/deskbox/desktop', json('POST', { viewOnly: true }))).status).toBe(200)
    expect((await call('/v1/computers/deskbox/desktop', json('POST', { viewOnly: false }))).status).toBe(409)
    const ho = await call('/v1/browsers/handoff', json('POST', { key }))
    expect(ho.status).toBe(200)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(true)
    expect(controls).toEqual(['takeover'])
    expect((await call('/v1/computers/deskbox/desktop', json('POST', { viewOnly: false }))).status).toBe(200)
    // Duplicate handoff keeps the existing lock and does not re-notify takeover.
    expect((await call('/v1/browsers/handoff', json('POST', { key }))).status).toBe(200)
    expect(controls).toEqual(['takeover'])

    expect((await call('/v1/browsers/input', json('POST', { key, mode: 'page', action: { type: 'reload' } }))).status).toBe(200)
    expect(desktopInputs).toHaveLength(1)

    expect((await callAs(reader, `/v1/browsers/screenshot?key=${encodeURIComponent(key)}`)).status).toBe(409)
    expect((await callAs(reader, '/v1/computers/deskbox/desktop/screenshot')).status).toBe(403)
    expect((await callAs(reader, '/v1/computers/deskbox/browsers')).status).toBe(403)
    expect((await callAs(reader, '/v1/browsers/handoff', json('POST', { key }))).status).toBe(403)
    expect((await call(`/v1/browsers/screenshot?key=${encodeURIComponent(key)}`)).status).toBe(200)
    expect((await call('/v1/computers/deskbox/desktop/screenshot')).status).toBe(200)

    const before = messageCount(cnv)
    failHandback = true
    expect((await call('/v1/browsers/return', json('POST', { key, note: '已登录完成' }))).status).toBe(409)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(true)
    expect(messageCount(cnv)).toBe(before)
    expect((await call('/v1/browsers/input', json('POST', { key, mode: 'page', action: { type: 'reload' } }))).status).toBe(200)

    failHandback = false
    expect((await call('/v1/browsers/return', json('POST', { key, note: '已登录完成' }))).status).toBe(200)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(false)
    expect(messageCount(cnv)).toBe(before + 1)
    expect(controls).toEqual(['takeover', 'handback'])
    expect((await call('/v1/browsers/return', json('POST', { key, note: '重复' }))).status).toBe(200)
    expect(messageCount(cnv)).toBe(before + 1)
    expect(controls).toEqual(['takeover', 'handback'])
  })

  it('cloud browserd: server tracks handoff keys, passes owner only from trusted context, keeps lock on release failure, and wakes once', async () => {
    const fakePng = Buffer.from([137, 80, 78, 71])
    const calls: Record<string, any>[] = []
    const controls: string[] = []
    let handoffActive = false
    let failRelease = false
    const fakeComp = {
      id: 'webbox',
      title: '浏览器云电脑',
      pluginId: 'test',
      capabilities: { sudo: false, docker: false, sleeps: false, dataDir: '/data', maxExecSeconds: 60 },
      status: async () => ({ state: 'ready' as const }),
      wake: async () => ({ state: 'ready' as const }),
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      desktopControl: async (action: 'takeover' | 'handback') => { controls.push(action) },
    }
    ;(rt.computers as any).list = () => [fakeComp]
    ;(rt.computers as any).ready = async () => {}
    ;(rt.computers as any).browser = async (_c: unknown, req: Record<string, any>) => {
      calls.push(req)
      if (req.op === 'list') return { browsers: [{ name: 'main', tabs: [{ name: tabName, url: 'https://cloud.example/', title: '云端页', handoff: handoffActive }] }] }
      if (req.op === 'handoff') { handoffActive = true; return { url: 'https://cloud.example/', title: '云端页', handoff: true } }
      if (req.op === 'release') {
        if (failRelease) throw new Error('cloud unreachable')
        const released = handoffActive
        handoffActive = false
        return { ok: true, released }
      }
      if (req.op === 'input') return { url: 'https://cloud.example/next', title: '云端页2' }
      if (req.op === 'screenshot') {
        if (!req.owner && handoffActive) throw new Error('主人正在接管这个页面，等交还后再继续')
        return { image: fakePng.toString('base64'), mediaType: 'image/jpeg', url: 'https://cloud.example/', title: '云端页' }
      }
      if (req.op === 'close') { handoffActive = false; return { closed: true } }
      return {}
    }

    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '打开云端页面')
    const task = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '云端浏览器' })
    const tabName = task.id
    const key = `cloud:webbox:main:${tabName}`
    const reader = rt.auth.issueDeviceSession({ name: 'Watch', kind: 'watch' }, ['tasks:read'], {}, 'test').accessToken

    // Preview listing uses trusted owner context and does not change control.
    expect((await call('/v1/browsers')).status).toBe(200)
    expect(calls.find(c => c.op === 'list')).toMatchObject({ op: 'list', owner: true })
    expect(handoffActive).toBe(false)
    expect((await callAs(reader, `/v1/browsers/screenshot?key=${encodeURIComponent(key)}`)).status).toBe(200)
    expect(calls.at(-1)).toMatchObject({ op: 'screenshot', owner: false })
    expect((await call('/v1/browsers/input', json('POST', { key, action: { type: 'reload' } }))).status).toBe(409)
    expect(calls.some(c => c.op === 'input')).toBe(false)

    expect((await call('/v1/browsers/handoff', json('POST', { key }))).status).toBe(200)
    expect(handoffActive).toBe(true)
    expect(controls).toEqual(['takeover'])
    expect((await call('/v1/browsers/input', json('POST', { key, action: { type: 'reload' } }))).status).toBe(200)
    expect(calls.find(c => c.op === 'input')).toMatchObject({ op: 'input', owner: true })

    expect((await callAs(reader, `/v1/browsers/screenshot?key=${encodeURIComponent(key)}`)).status).toBe(409)
    expect((await callAs(reader, '/v1/browsers/handoff', json('POST', { key }))).status).toBe(403)
    expect((await call('/v1/browsers/screenshot?key=' + encodeURIComponent(key))).status).toBe(200)
    expect(calls.at(-1)).toMatchObject({ op: 'screenshot', owner: true })

    const before = messageCount(cnv)
    failRelease = true
    expect((await call('/v1/browsers/return', json('POST', { key, note: '云端完成' }))).status).toBe(409)
    expect(handoffActive).toBe(true)
    expect(messageCount(cnv)).toBe(before)
    expect((await call('/v1/browsers/input', json('POST', { key, action: { type: 'reload' } }))).status).toBe(200)

    failRelease = false
    const releaseCallsBefore = calls.filter(c => c.op === 'release').length
    expect((await call('/v1/browsers/return', json('POST', { key, note: '云端完成' }))).status).toBe(200)
    expect(handoffActive).toBe(false)
    expect(messageCount(cnv)).toBe(before + 1)
    expect(calls.filter(c => c.op === 'release')).toHaveLength(releaseCallsBefore + 1)
    expect(controls).toEqual(['takeover', 'handback'])
    expect((await call('/v1/browsers/return', json('POST', { key, note: '重复' }))).status).toBe(200)
    expect(messageCount(cnv)).toBe(before + 1)
    expect(calls.filter(c => c.op === 'release')).toHaveLength(releaseCallsBefore + 1)
    expect((await call('/v1/browsers/close', json('POST', { key }))).status).toBe(200)
    expect(calls.at(-1)).toMatchObject({ op: 'close', owner: true })
  })

  it('B1: desktop:root goto migrates to desktop:browser and returning the new key releases the desktop lock', async () => {
    const fakePng = Buffer.from([137, 80, 78, 71])
    const controls: string[] = []
    const fakeComp = {
      id: 'migratebox',
      title: '迁移桌面',
      pluginId: 'test',
      capabilities: { sudo: false, docker: false, sleeps: false, dataDir: '/data', maxExecSeconds: 60, desktop: { display: ':1', width: 1280, height: 800 } },
      status: async () => ({ state: 'ready' as const }),
      wake: async () => ({ state: 'ready' as const }),
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      startDesktop: async () => {},
      desktopControl: async (action: 'takeover' | 'handback') => { controls.push(action) },
    }
    ;(rt.computers as any).list = () => [fakeComp]
    ;(rt.computers as any).ready = async () => {}
    ;(rt.computers as any).ensureDesktop = async () => {}
    ;(rt.computers as any).focusBrowserWindow = async () => {}
    ;(rt.computers as any).desktopBrowserStatus = async () => ({ running: true, title: '登录页', url: 'https://example.com/login', handoff: rt.computers.hasDesktopHandoff(fakeComp as any) })
    ;(rt.computers as any).desktopScreenshot = async () => fakePng
    ;(rt.computers as any).desktopInput = async () => {}
    ;(rt.computers as any).openDesktopBrowser = async () => ({ running: true, title: 'Opened', url: 'https://example.com/next' })

    const rootKey = 'cloud:migratebox:desktop:root'
    const nextKey = 'cloud:migratebox:desktop:browser'
    expect((await call('/v1/browsers/handoff', json('POST', { key: rootKey }))).status).toBe(200)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(true)
    const goto = await (await call('/v1/browsers/input', json('POST', { key: rootKey, mode: 'desktop', action: { type: 'goto', url: 'example.com/next' } }))).json() as any
    expect(goto).toMatchObject({ ok: true, key: nextKey })

    // The old key is retired and cannot release the migrated handoff.
    expect((await call('/v1/browsers/return', json('POST', { key: rootKey }))).status).toBe(200)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(true)
    expect(controls).toEqual(['takeover'])

    expect((await call('/v1/browsers/return', json('POST', { key: nextKey }))).status).toBe(200)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(false)
    expect(controls).toEqual(['takeover', 'handback'])
    const listed = await (await call('/v1/browsers')).json() as any
    expect(listed.pages.find((p: any) => p.key === nextKey)).toMatchObject({ handoff: false })
    expect((await call('/v1/browsers/input', json('POST', { key: nextKey, mode: 'page', action: { type: 'reload' } }))).status).toBe(409)
  })

  it('B1: non-desktop desktop:root goto migrates to main:main, syncs browserd handoff, and retires the old key', async () => {
    const calls: Record<string, any>[] = []
    const controls: string[] = []
    let handoffTab: string | null = null
    const fakeComp = {
      id: 'migratebox2',
      title: '迁移无桌面',
      pluginId: 'test',
      capabilities: { sudo: false, docker: false, sleeps: false, dataDir: '/data', maxExecSeconds: 60 },
      status: async () => ({ state: 'ready' as const }),
      wake: async () => ({ state: 'ready' as const }),
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      desktopControl: async (action: 'takeover' | 'handback') => { controls.push(action) },
    }
    ;(rt.computers as any).list = () => [fakeComp]
    ;(rt.computers as any).ready = async () => {}
    ;(rt.computers as any).ensureDesktop = async () => {}
    ;(rt.computers as any).browser = async (_c: unknown, req: Record<string, any>) => {
      calls.push(req)
      if (req.op === 'open') return { page: { url: req.url, title: 'Opened', items: [], text: 'x' } }
      if (req.op === 'handoff') {
        handoffTab = `${req.browser}/${req.tab}`
        return { url: 'https://example.com/next', title: 'Opened', handoff: true }
      }
      if (req.op === 'release') {
        const was = handoffTab === `${req.browser}/${req.tab}`
        if (was) handoffTab = null
        return { ok: true, released: was }
      }
      if (req.op === 'list') {
        return {
          browsers: [{
            name: 'main',
            tabs: handoffTab ? [{ name: handoffTab.split('/')[1], url: 'https://example.com/next', title: 'Opened', handoff: true }] : [],
          }],
        }
      }
      return {}
    }

    const rootKey = 'cloud:migratebox2:desktop:root'
    const nextKey = 'cloud:migratebox2:main:main'
    expect((await call('/v1/browsers/handoff', json('POST', { key: rootKey }))).status).toBe(200)
    const goto = await (await call('/v1/browsers/input', json('POST', { key: rootKey, action: { type: 'goto', url: 'example.com/next' } }))).json() as any
    expect(goto).toMatchObject({ ok: true, key: nextKey })
    expect(calls.some(c => c.op === 'handoff' && c.browser === 'main' && c.tab === 'main')).toBe(true)
    expect(handoffTab).toBe('main/main')

    expect((await call('/v1/browsers/return', json('POST', { key: rootKey }))).status).toBe(200)
    expect(handoffTab).toBe('main/main')
    expect((await call('/v1/browsers/return', json('POST', { key: nextKey }))).status).toBe(200)
    expect(handoffTab).toBeNull()
    expect((await call('/v1/browsers/input', json('POST', { key: nextKey, action: { type: 'reload' } }))).status).toBe(409)
  })

  it('N2: local observer screenshot/state reads discard in-flight results when handoff starts or advances, while admin previews still succeed', async () => {
    const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, 'N2 本地')
    const task = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: 'N2 本地' })
    const pageId = task.id
    const key = `local:${pageId}`
    let shotGate: Promise<Buffer> | null = null
    let stateGate: Promise<{ url: string; title: string; handoff: boolean }> | null = null
    ;(rt.browser as any).hasPage = (id: string) => id === pageId
    ;(rt.browser as any).listPages = async () => [{ id: pageId, url: 'https://local.example/', title: '本地页', handoff: rt.browser.handoffs.has(pageId) }]
    ;(rt.browser as any).screenshot = async () => {
      if (shotGate) { const g = shotGate; shotGate = null; return g }
      return fakePng
    }
    ;(rt.browser as any).state = async (id: string) => {
      if (stateGate) { const g = stateGate; stateGate = null; return g }
      return { url: 'https://local.example/', title: '本地页', handoff: rt.browser.handoffs.has(id) }
    }
    ;(rt.browser as any).steps = () => []
    ;(rt.browser as any).stepShot = () => Buffer.from([255, 216, 255])
    const reader = rt.auth.issueDeviceSession({ name: 'Watch', kind: 'watch' }, ['tasks:read'], {}, 'test').accessToken

    // Reader /browser/:ticket/screenshot in-flight; handoff starts before the frame returns.
    const shot1 = deferred<Buffer>()
    shotGate = shot1.promise
    const pendingShot = callAs(reader, `/v1/browser/${pageId}/screenshot`)
    await new Promise(r => setTimeout(r, 0))
    expect((await call('/v1/browsers/handoff', json('POST', { key }))).status).toBe(200)
    shot1.resolve(fakePng)
    const shotRes = await pendingShot
    expect(shotRes.status).toBe(409)
    expect((await shotRes.text())).not.toContain('PNG')

    // Reader /browsers/screenshot (local branch): enter+exit during await still discards via epoch.
    expect((await call('/v1/browsers/return', json('POST', { key }))).status).toBe(200)
    const shot2 = deferred<Buffer>()
    shotGate = shot2.promise
    const pendingShot2 = callAs(reader, `/v1/browsers/screenshot?key=${encodeURIComponent(key)}`)
    await new Promise(r => setTimeout(r, 0))
    expect((await call('/v1/browsers/handoff', json('POST', { key }))).status).toBe(200)
    expect((await call('/v1/browsers/return', json('POST', { key }))).status).toBe(200)
    shot2.resolve(fakePng)
    expect((await pendingShot2).status).toBe(409)

    // Reader /browser/:ticket/state in-flight; handoff starts before state returns.
    const state1 = deferred<{ url: string; title: string; handoff: boolean }>()
    stateGate = state1.promise
    const pendingState = callAs(reader, `/v1/browser/${pageId}/state`)
    await new Promise(r => setTimeout(r, 0))
    expect((await call('/v1/browsers/handoff', json('POST', { key }))).status).toBe(200)
    state1.resolve({ url: 'https://local.example/', title: '本地页', handoff: false })
    expect((await pendingState).status).toBe(409)

    // Admin previews still return 200 even when handoff starts during the await.
    const shot3 = deferred<Buffer>()
    shotGate = shot3.promise
    const pendingAdmin = call(`/v1/browser/${pageId}/screenshot`)
    await new Promise(r => setTimeout(r, 0))
    shot3.resolve(fakePng)
    expect((await pendingAdmin).status).toBe(200)
    expect((await call('/v1/browsers/return', json('POST', { key }))).status).toBe(200)
  })

  it('N2: cloud desktop/browserd observer reads discard in-flight results and map handoff errors to 409, while admin previews succeed', async () => {
    const fakePng = Buffer.from([137, 80, 78, 71])
    let desktopShotGate: Promise<Buffer> | null = null
    let browserShotGate: Promise<{ image: string; mediaType: string }> | null = null
    let browserShotRejectGate: Promise<{ image: string; mediaType: string }> | null = null
    let browserHandoff = false
    const desktopComp = {
      id: 'n2desk',
      title: 'N2 桌面',
      pluginId: 'test',
      capabilities: { sudo: false, docker: false, sleeps: false, dataDir: '/data', maxExecSeconds: 60, desktop: { display: ':1', width: 1280, height: 800 } },
      status: async () => ({ state: 'ready' as const }),
      wake: async () => ({ state: 'ready' as const }),
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      startDesktop: async () => {},
      desktopControl: async () => {},
    }
    const browserComp = {
      id: 'n2web',
      title: 'N2 云端',
      pluginId: 'test',
      capabilities: { sudo: false, docker: false, sleeps: false, dataDir: '/data', maxExecSeconds: 60 },
      status: async () => ({ state: 'ready' as const }),
      wake: async () => ({ state: 'ready' as const }),
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    }
    ;(rt.computers as any).list = () => [desktopComp, browserComp]
    ;(rt.computers as any).ready = async () => {}
    ;(rt.computers as any).ensureDesktop = async () => {}
    ;(rt.computers as any).focusBrowserWindow = async () => {}
    ;(rt.computers as any).desktopBrowserStatus = async () => ({ running: true, title: '登录页', url: 'https://example.com/login', handoff: rt.computers.hasDesktopHandoff(desktopComp as any) })
    ;(rt.computers as any).desktopScreenshot = async () => {
      if (desktopShotGate) { const g = desktopShotGate; desktopShotGate = null; return g }
      return fakePng
    }
    ;(rt.computers as any).desktopInput = async () => {}
    ;(rt.computers as any).openDesktopBrowser = async () => ({ running: true, title: 'Opened', url: 'https://example.com/' })
    ;(rt.computers as any).browser = async (_c: unknown, req: Record<string, any>) => {
      if (req.op === 'handoff') { browserHandoff = true; return { url: 'https://cloud.example/', title: '云端页', handoff: true } }
      if (req.op === 'release') { const was = browserHandoff; browserHandoff = false; return { ok: true, released: was } }
      if (req.op === 'screenshot') {
        if (browserShotRejectGate) { const g = browserShotRejectGate; browserShotRejectGate = null; return g }
        if (browserShotGate) { const g = browserShotGate; browserShotGate = null; return g }
        return { image: fakePng.toString('base64'), mediaType: 'image/jpeg' }
      }
      if (req.op === 'list') return { browsers: [] }
      return {}
    }
    const reader = rt.auth.issueDeviceSession({ name: 'Watch', kind: 'watch' }, ['tasks:read'], {}, 'test').accessToken
    const deskKey = 'cloud:n2desk:desktop:browser'
    const webKey = 'cloud:n2web:main:t1'

    // /computers/:id/desktop/screenshot stays admin-only per the unchanged RBAC baseline.
    expect((await callAs(reader, '/v1/computers/n2desk/desktop/screenshot')).status).toBe(403)
    // Admin preview still succeeds when handoff starts during the await.
    const desk1 = deferred<Buffer>()
    desktopShotGate = desk1.promise
    const pendingDesk = call('/v1/computers/n2desk/desktop/screenshot')
    await new Promise(r => setTimeout(r, 0))
    expect((await call('/v1/browsers/handoff', json('POST', { key: deskKey }))).status).toBe(200)
    desk1.resolve(fakePng)
    expect((await pendingDesk).status).toBe(200)
    expect((await call('/v1/browsers/screenshot?key=' + encodeURIComponent(deskKey))).status).toBe(200)
    expect((await call('/v1/browsers/return', json('POST', { key: deskKey }))).status).toBe(200)

    // Cloud desktop observer in-flight: enter+exit during await still 409 via desktop epoch.
    const desk2 = deferred<Buffer>()
    desktopShotGate = desk2.promise
    const pendingDesk2 = callAs(reader, `/v1/browsers/screenshot?key=${encodeURIComponent(deskKey)}`)
    await new Promise(r => setTimeout(r, 0))
    expect((await call('/v1/browsers/handoff', json('POST', { key: deskKey }))).status).toBe(200)
    expect((await call('/v1/browsers/return', json('POST', { key: deskKey }))).status).toBe(200)
    desk2.resolve(fakePng)
    expect((await pendingDesk2).status).toBe(409)

    // Cloud browserd observer in-flight: handoff starts before screenshot resolves -> 409.
    const web1 = deferred<{ image: string; mediaType: string }>()
    browserShotGate = web1.promise
    const pendingWeb = callAs(reader, `/v1/browsers/screenshot?key=${encodeURIComponent(webKey)}`)
    await new Promise(r => setTimeout(r, 0))
    expect((await call('/v1/browsers/handoff', json('POST', { key: webKey }))).status).toBe(200)
    web1.resolve({ image: fakePng.toString('base64'), mediaType: 'image/jpeg' })
    expect((await pendingWeb).status).toBe(409)
    expect((await call('/v1/browsers/return', json('POST', { key: webKey }))).status).toBe(200)

    // Cloud browserd observer in-flight: underlying handoff guard error maps to 409 for non-admin.
    const web2 = deferred<{ image: string; mediaType: string }>()
    browserShotRejectGate = web2.promise
    const pendingWeb2 = callAs(reader, `/v1/browsers/screenshot?key=${encodeURIComponent(webKey)}`)
    await new Promise(r => setTimeout(r, 0))
    expect((await call('/v1/browsers/handoff', json('POST', { key: webKey }))).status).toBe(200)
    web2.reject(new Error('主人正在接管这个页面，等交还后再继续'))
    expect((await pendingWeb2).status).toBe(409)

    // Admin browserd preview still succeeds during handoff.
    expect((await call('/v1/browsers/screenshot?key=' + encodeURIComponent(webKey))).status).toBe(200)
    expect((await call('/v1/browsers/return', json('POST', { key: webKey }))).status).toBe(200)
  })
})

describe('P1 Gmail follow-up wiring (start_task → Worker → daemon)', () => {
  const attr = (text: string, name: string) => new RegExp(`${name}="([^"]+)"`).exec(text)?.[1]

  async function connectFakeGmail(gm: FakeGmail, localRt: Runtime) {
    const server = await gm.listen(0)
    const port = (server.address() as AddressInfo).port
    const base = `http://127.0.0.1:${port}`
    const origin = base
    await localRt.sources.save('gmail', { enabled: false, config: { clientId: 'cid', clientSecret: 'csecret', allowedSenders: [], apiUrl: base, authUrl: `${base}/auth`, tokenUrl: `${base}/token` } })
    const start = await localRt.sources.http('gmail', new Request(`${origin}/api/sources/gmail/http/oauth/start`), 'oauth/start', { public: false, origin })
    const state = new URL((await start!.json() as { url: string }).url).searchParams.get('state')!
    expect((await localRt.sources.http('gmail', new Request(`${origin}/plugin/gmail/oauth/callback?code=${gm.issuedCode}&state=${state}`), 'oauth/callback', { public: true, origin }))!.status).toBe(302)
    await localRt.sources.save('gmail', { enabled: true, config: { clientId: 'cid', clientSecret: '••••••', allowedSenders: [], apiUrl: base, authUrl: `${base}/auth`, tokenUrl: `${base}/token` } })
    await waitForGmailReady(localRt)
    return { server, base, config: { clientId: 'cid', clientSecret: '••••••', allowedSenders: [], apiUrl: base, authUrl: `${base}/auth`, tokenUrl: `${base}/token` } }
  }

  it('registers through the real Worker tool, verifies the bound thread read-only, delivers one in-chat draft, expires it on a later reply and keeps metrics sanitized', async () => {
    const localRt = rt
    const gm = new FakeGmail()
    const { server, config } = await connectFakeGmail(gm, localRt)
    try {
      const dueLocal = formatZonedTime(Date.now() + 24 * 3_600_000, 'Asia/Shanghai')
      const anchor = gm.sent('Xiao Lin <xiaolin@example.com>', '询价单 #42', '请确认报价', { threadId: 't-follow', date: Date.now() - 3_600_000 })
      const link = 'https://mail.google.com/mail/u/0/#all/t-follow'
      let draftCalls = 0
      let registerCalls = 0
      const script = (o: any) => {
        const system = systemText(o)
        const last = lastUserText(o)
        const lastRole = o.prompt.at(-1)?.role
        if (system.includes('负责替主人起草')) {
          draftCalls++
          return { text: '您好，想确认一下询价单 #42 是否方便回复？' }
        }
        if (system.includes("You are the owner's personal assistant")) {
          if (lastRole === 'tool') return { text: 'done' }
          if (last.includes('<report')) {
            const cnv = attr(last, 'conversation_id') ?? localRt.engine.mainConversation()
            const ticketId = attr(last, 'ticket_id')
            const summary = /已登记[^\n]*/.exec(last)?.[0] ?? '已登记跟进'
            return { calls: [{ name: 'reply', input: { conversation_id: cnv, ticket_id: ticketId, text: summary } }] }
          }
          const cnv = attr(last, 'conversation_id')
          const trg = attr(last, 'trigger_id')
          return { calls: [{ name: 'start_task', input: { conversation_id: cnv, trigger_ids: [trg], title: '跟进小林报价', ack: '好，我核实一下原信。', purpose: 'followup' } }] }
        }
        // Worker: call the registered follow-up tool on the first step, then report based on its result.
        if (lastRole === 'tool') {
          const content = JSON.stringify(o.prompt.at(-1).content)
          if (content.includes('Recorded. End your turn') || content.includes('Work ended. Finish your turn now.')) return { text: 'done' }
          if (content.includes('needs_clarification')) return { calls: [{ name: 'report', input: { status: 'waiting', summary: '需要确认', human_action: { question: '请确认' } } }] }
          if (content.includes('"ok":true')) return { calls: [{ name: 'report', input: { status: 'waiting', summary: `已登记：${dueLocal}（Asia/Shanghai）` } }] }
          return { calls: [{ name: 'report', input: { status: 'failed', summary: '登记失败' } }] }
        }
        registerCalls++
        return { calls: [{ name: 'followup_register', input: { thread: link, due_local: dueLocal, timezone: 'Asia/Shanghai' } }] }
      }
      const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
      const hub = new ModelHub(localRt.store, localRt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
      const provider = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
      hub.saveRole('router', { chain: [{ providerId: provider.id, model: 'm' }] })
      localRt.hub = hub
      ;(localRt.agents as any).hub = hub
      localRt.followups.setSettings({ enabled: true })

      const cnv = localRt.engine.mainConversation()
      localRt.engine.ensureThread(cnv)
      localRt.engine.receiveMessage(cnv, `明天下午三点小林还没回就写一封催信给我看，别发 ${link}`)
      await localRt.agents.idle()

      // The real Router → start_task → Worker → followup_register chain produced one waiting agreement.
      expect(registerCalls).toBe(1)
      expect(draftCalls).toBe(0)
      const followups = localRt.followups.list()
      expect(followups).toHaveLength(1)
      const f = followups[0]!
      const parts = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(dueLocal)!
      const expectedDueAt = (resolveZonedTime({ year: +parts[1]!, month: +parts[2]!, day: +parts[3]!, hour: +parts[4]!, minute: +parts[5]! }, 'Asia/Shanghai') as any).at as number
      expect(f).toMatchObject({
        accountEmail: gm.email, threadId: 't-follow', anchorMessageId: anchor.id, anchorSentAt: anchor.date,
        targetEmail: 'xiaolin@example.com', targetLabel: 'Xiao Lin', dueAt: expectedDueAt, timezone: 'Asia/Shanghai',
        status: 'waiting', version: 1,
      })
      const ticket = localRt.engine.ticket(f.ticketId)
      expect(ticket.ended).toBeNull()
      expect(localRt.engine.stage(ticket)).toBe('idle')
      expect(localRt.engine.isFollowupTask(ticket)).toBe(true)
      // Echo of actual local date/time and timezone reached the owner's chat; no Gmail draft/send happened.
      const assistantTexts = localRt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv && m.role === 'assistant').map(m => m.content)
      expect(assistantTexts.join('\n')).toContain(dueLocal)
      expect(assistantTexts.join('\n')).toContain('Asia/Shanghai')
      expect(gm.drafts).toHaveLength(0)
      expect(gm.requests.filter(r => r.includes('/drafts') || r.includes('/send'))).toEqual([])
      // Restart recovery finds the waiting agreement and re-ensures its due effect.
      expect(localRt.followups.recover()).toMatchObject({ requeued: 1 })

      // Due check through the real Effects queue: read-only verify → draft → second read → in-chat result card.
      localRt.followups.reschedule(f.id, { expectedVersion: 1, dueAt: Date.now() + 60 })
      await new Promise(r => setTimeout(r, 90))
      await localRt.effects.tick()
      expect(draftCalls).toBe(1)
      const delivered = localRt.followups.get(f.id)!
      expect(delivered).toMatchObject({ status: 'draft_delivered', version: 3 })
      expect(delivered.resultMessageId).toBeTruthy()
      expect(delivered.lastVerifiedAt).toBeGreaterThan(0)
      const resultMessages = () => localRt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv && (m.meta as any).followup)
      expect(resultMessages()).toHaveLength(1)
      expect(resultMessages()[0]).toMatchObject({ id: delivered.resultMessageId, role: 'assistant', content: '您好，想确认一下询价单 #42 是否方便回复？', ticketId: f.ticketId })
      expect((resultMessages()[0]!.meta as any).followup).toMatchObject({ kind: 'draft', status: 'draft_delivered', targetEmail: 'xiaolin@example.com', lastVerifiedAt: delivered.lastVerifiedAt })
      expect(gm.drafts).toHaveLength(0)
      expect(localRt.store.db.select().from(schema.memories).all()).toEqual([])
      // Model usage is linked through the ledger ref; metrics carry no mail/draft bodies or addresses.
      expect(followupUsage(localRt.store, f.id)).toMatchObject({ calls: 1 })
      expect(followupUsage(localRt.store, f.id).tokens).toBeGreaterThanOrEqual(15)
      const stats = JSON.stringify(followupStats(localRt.store))
      expect(stats).not.toContain('xiaolin@example.com')
      expect(stats).not.toContain('询价单')
      expect(stats).not.toContain('方便回复')

      // A later reply arrives as a Gmail clue: the original card expires in place, with no second message.
      gm.receive('Xiao Lin <xiaolin@example.com>', 'Re: 询价单 #42', '收到，马上看', { threadId: 't-follow', date: Date.now() })
      await localRt.sources.pollNow('gmail')
      for (let i = 0; i < 40 && localRt.followups.get(f.id)!.status !== 'replied_expired'; i++) await new Promise(r => setTimeout(r, 25))
      expect(localRt.followups.get(f.id)).toMatchObject({ status: 'replied_expired', version: delivered.version + 1 })
      expect(resultMessages()).toHaveLength(1)
      expect((resultMessages()[0]!.meta as any).followup).toMatchObject({ expired: true, status: 'replied_expired' })
      expect(gm.drafts).toHaveLength(0)
    } finally {
      await localRt.sources.save('gmail', { enabled: false, config })
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('keeps source disabled and account changed out of "no reply" and shows them as unverifiable (activity only when quiet)', async () => {
    const localRt = rt
    const gm = new FakeGmail()
    const { server, config } = await connectFakeGmail(gm, localRt)
    try {
      localRt.followups.setSettings({ enabled: true })
      const cnv = localRt.engine.mainConversation()
      localRt.engine.ensureThread(cnv)
      const trg = localRt.engine.receiveMessage(cnv, '明天下午三点小林还没回就写一封催信给我看，别发 https://mail.google.com/mail/u/0/#all/t-x')
      const ticket = localRt.engine.startTask({ conversationId: cnv, triggerIds: [trg.triggerId], title: '跟进' })
      const register = (threadId: string, anchor: string, quietAnomaly = false) => localRt.followups.register({
        ticketId: ticket.id, conversationId: cnv, originTriggerId: trg.triggerId, idempotencyKey: `followup:${trg.triggerId}:${anchor}`,
        accountEmail: gm.email, threadId, anchorMessageId: anchor, anchorSentAt: Date.now() - 3_600_000,
        targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单', dueAt: Date.now() + 60_000,
        timezone: 'Asia/Shanghai', quietAnomaly,
      })
      const f = register('t-x', 'anchor-x').followup
      // Source disabled at due time: unverifiable, never a draft.
      await localRt.sources.save('gmail', { enabled: false, config })
      localRt.followups.reschedule(f.id, { expectedVersion: 1, dueAt: Date.now() + 60 })
      await new Promise(r => setTimeout(r, 90))
      await localRt.effects.tick()
      expect(localRt.followups.get(f.id)).toMatchObject({ status: 'unverifiable', outcomeReason: 'source_disabled' })
      const resultMsgs = localRt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv && (m.meta as any).followup)
      expect(resultMsgs).toHaveLength(1)
      expect((resultMsgs[0]!.meta as any).followup).toMatchObject({ kind: 'unverifiable', outcomeReason: 'source_disabled' })
      expect(gm.drafts).toHaveLength(0)

      // Account switched while the source is enabled: claim stops with account_changed, no thread read.
      await localRt.sources.save('gmail', { enabled: true, config })
      await waitForGmailReady(localRt)
      const trg2 = localRt.engine.receiveMessage(cnv, '明天下午三点小林还没回就写一封催信给我看，别发 https://mail.google.com/mail/u/0/#all/t-y')
      const ticket2 = localRt.engine.startTask({ conversationId: cnv, triggerIds: [trg2.triggerId], title: '跟进2' })
      const f2 = localRt.followups.register({
        ticketId: ticket2.id, conversationId: cnv, originTriggerId: trg2.triggerId, idempotencyKey: `followup:${trg2.triggerId}`,
        accountEmail: gm.email, threadId: 't-y', anchorMessageId: 'anchor-y', anchorSentAt: Date.now() - 3_600_000,
        targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单', dueAt: Date.now() + 60_000,
        timezone: 'Asia/Shanghai', quietAnomaly: true,
      }).followup
      // Simulate a switched bound account (state email) before the due claim.
      localRt.store.sqlite.prepare("UPDATE kv SET value = ? WHERE key = 'source:gmail:email'").run(JSON.stringify('other@example.com'))
      const before = gm.requests.length
      localRt.followups.reschedule(f2.id, { expectedVersion: 1, dueAt: Date.now() + 60 })
      await new Promise(r => setTimeout(r, 90))
      await localRt.effects.tick()
      expect(localRt.followups.get(f2.id)).toMatchObject({ status: 'unverifiable', outcomeReason: 'account_changed' })
      expect(gm.requests.slice(before).filter(r => r.includes('/threads'))).toEqual([])
      // quietAnomaly kept the anomaly out of chat (only the activity bar would show it).
      expect(localRt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv && (m.meta as any).followup)).toHaveLength(1)
    } finally {
      await localRt.sources.save('gmail', { enabled: false, config })
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
  it('ends silently when an early Gmail clue shows the target human replied before the due time', async () => {
    const localRt = rt
    const gm = new FakeGmail()
    const { server, config } = await connectFakeGmail(gm, localRt)
    try {
      localRt.followups.setSettings({ enabled: true })
      gm.sent('Xiao Lin <xiaolin@example.com>', '询价单 #42', '请确认报价', { threadId: 't-early', date: Date.now() - 3_600_000 })
      const cnv = localRt.engine.mainConversation()
      localRt.engine.ensureThread(cnv)
      const trg = localRt.engine.receiveMessage(cnv, '明天下午三点小林还没回就写一封催信给我看，别发 https://mail.google.com/mail/u/0/#all/t-early')
      const ticketId = 'tkt_early'; const at = Date.now()
      localRt.store.db.insert(schema.tickets).values({
        id: ticketId, name: 'early', title: '跟进', note: null, threadId: `webchat:${cnv}`,
        origin: { triggerIds: [trg.triggerId] }, mandate: { by: 'owner', strength: 'explicit', triggerIds: [trg.triggerId], at, purpose: 'followup' },
        directory: '/tmp', sessionId: 'ses_early', createdAt: at, updatedAt: at,
      }).run()
      const f = localRt.followups.register({
        ticketId, conversationId: cnv, originTriggerId: trg.triggerId, idempotencyKey: `followup:${trg.triggerId}`,
        accountEmail: gm.email, threadId: 't-early', anchorMessageId: 'm1', anchorSentAt: Date.now() - 3_600_000,
        targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单 #42', dueAt: Date.now() + 3_600_000,
        timezone: 'Asia/Shanghai',
      }).followup
      expect(localRt.engine.stage(localRt.engine.ticket(ticketId))).toBe('idle')
      gm.receive('Xiao Lin <xiaolin@example.com>', 'Re: 询价单 #42', '收到', { threadId: 't-early', date: Date.now() })
      await localRt.sources.pollNow('gmail')
      for (let i = 0; i < 40 && localRt.followups.get(f.id)!.status !== 'replied_silent'; i++) await new Promise(r => setTimeout(r, 25))
      expect(localRt.followups.get(f.id)).toMatchObject({ status: 'replied_silent', version: 2 })
      expect(localRt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'followup.due')).toEqual([])
      expect(localRt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv && (m.meta as any).followup)).toEqual([])
      expect(gm.drafts).toHaveLength(0)
    } finally {
      await localRt.sources.save('gmail', { enabled: false, config })
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('P1-S3 Gmail follow-up protocol, RBAC, settings, notices and compatibility', () => {
  const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const asDevice = (token: string, path: string, init: RequestInit = {}) => app.request(`${base}${path}`, {
    ...init,
    headers: { host: '127.0.0.1:7420', authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers as object) },
  })
  const device = (scopes: any[], name = 'device') => {
    const token = rt.auth.issueDeviceSession({ name, kind: 'watch' }, scopes, {}, 'test').accessToken
    // Pairing normalizes every device to include `chat`; pin the exact scope set to exercise least-privilege devices too.
    rt.store.sqlite.prepare('UPDATE auth_devices SET scopes = ? WHERE name = ?').run(JSON.stringify(scopes), name)
    return token
  }

  const seed = (opts: {
    enable?: boolean
    title?: string
    status?: 'waiting' | 'checking' | 'draft_delivered' | 'needs_decision' | 'unverifiable'
    anchor?: string
    version?: number
    outcomeReason?: string | null
    detail?: string | null
    result?: { content: string; meta: Record<string, unknown> } | null
    dueAt?: number
    quietAnomaly?: boolean
  } = {}) => {
    if (opts.enable !== false) rt.followups.setSettings({ enabled: true })
    const cnv = rt.engine.mainConversation()
    rt.engine.ensureThread(cnv)
    const at = Date.now()
    const threadId = `webchat:${cnv}`
    const triggerId = newId('trg')
    rt.store.db.insert(schema.triggers).values({ id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: '明天下午三点小林还没回就写一封催信给我看，别发 https://mail.google.com/mail/u/0/#all/t-proto', at }).run()
    const ticketId = newId('tkt')
    rt.store.db.insert(schema.sessions).values({
      id: `ses_${ticketId.slice(4)}`, role: 'worker', modelRole: 'worker', state: 'idle', meta: {}, createdAt: at, updatedAt: at,
    }).run()
    rt.store.db.insert(schema.tickets).values({
      id: ticketId, name: 'followup', title: opts.title ?? '跟进小林报价', note: null, threadId,
      origin: { triggerIds: [triggerId] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [triggerId], at, purpose: 'followup' },
      directory: '/tmp', sessionId: `ses_${ticketId.slice(4)}`, createdAt: at, updatedAt: at,
    }).run()
    const dueAt = opts.dueAt ?? at + 3_600_000
    const f = rt.followups.register({
      ticketId, conversationId: cnv, originTriggerId: triggerId, idempotencyKey: `followup:${triggerId}`,
      accountEmail: 'me@example.com', threadId: 't-proto', anchorMessageId: opts.anchor ?? `anchor-${triggerId}`, anchorSentAt: at - 3_600_000,
      targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单 #42',
      threadUrl: 'https://mail.google.com/mail/u/0/#all/t-proto', dueAt, timezone: 'Asia/Shanghai', quietAnomaly: opts.quietAnomaly,
    }).followup
    let resultMessageId: string | null = null
    if (opts.result) {
      resultMessageId = newId('msg')
      rt.store.db.insert(schema.messages).values({
        id: resultMessageId, conversationId: cnv, role: 'assistant', content: opts.result.content, ticketId, createdAt: at,
        meta: {
          followup: {
            id: f.id, version: opts.version ?? 2, kind: 'draft', status: 'draft_delivered',
            targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单 #42',
            threadUrl: 'https://mail.google.com/mail/u/0/#all/t-proto', dueAt, timezone: 'Asia/Shanghai',
            lastVerifiedAt: at, outcomeReason: opts.outcomeReason ?? null, detail: opts.detail ?? null,
            ...opts.result.meta,
          },
        },
      }).run()
    }
    if (opts.status || opts.version || opts.outcomeReason !== undefined || opts.detail !== undefined || resultMessageId) {
      rt.store.db.update(schema.followups).set({
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.version ? { version: opts.version } : {}),
        ...(opts.outcomeReason !== undefined ? { outcomeReason: opts.outcomeReason } : {}),
        ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
        ...(resultMessageId ? { resultMessageId, lastVerifiedAt: at } : {}),
      }).where(eq(schema.followups.id, f.id)).run()
    }
    return { cnv, triggerId, ticketId, followupId: f.id, resultMessageId, dueAt }
  }

  it('serves follow-up summaries by scope, hides draft bodies/thread links from task-read-only devices, filters search and keeps the internal bridge closed', async () => {
    const seeded = seed({
      status: 'draft_delivered', version: 2,
      result: { content: '机密草稿内容：报价可以再谈', meta: { kind: 'draft', status: 'draft_delivered' } },
    })
    // Admin sees the summary + original-mail link, never the draft body or the bound Gmail account address.
    const adminTickets = await (await call('/v1/tickets')).json() as any
    const adminTicket = adminTickets.tickets.find((t: any) => t.id === seeded.ticketId)
    expect(adminTicket.followup).toMatchObject({
      id: seeded.followupId, version: 2, status: 'draft_delivered', targetEmail: 'xiaolin@example.com', targetLabel: '小林',
      timezone: 'Asia/Shanghai', canReschedule: false, canCancel: true, canRedraft: false, canRestartFromFollowupSent: false,
      threadUrl: 'https://mail.google.com/mail/u/0/#all/t-proto',
    })
    expect(adminTicket.followupTask).toBe(true)
    const adminListJson = JSON.stringify(adminTickets)
    expect(adminListJson).not.toContain('机密草稿内容')
    expect(adminListJson).not.toContain('me@example.com')
    const adminDetail = await (await call(`/v1/tickets/${seeded.ticketId}`)).json() as any
    expect(adminDetail.ticket.followup).toMatchObject({ id: seeded.followupId, version: 2 })

    // tasks:read only: summary visible, no threadUrl, no draft/message access, no mutations, no internal bridge, no settings.
    const reader = device(['tasks:read'], 'reader')
    const readerRes = await asDevice(reader, '/v1/tickets')
    expect(readerRes.status).toBe(200)
    const readerJson = await readerRes.json() as any
    const readerTicket = readerJson.tickets.find((t: any) => t.id === seeded.ticketId)
    expect(readerTicket.followup).toMatchObject({ id: seeded.followupId, version: 2, status: 'draft_delivered' })
    expect(readerTicket.followup.threadUrl).toBeUndefined()
    expect(JSON.stringify(readerJson)).not.toContain('机密草稿内容')
    expect(JSON.stringify(readerJson)).not.toContain('me@example.com')
    expect((await asDevice(reader, `/v1/messages/${seeded.resultMessageId}`)).status).toBe(403)
    expect((await asDevice(reader, `/v1/conversations/${seeded.cnv}/messages`)).status).toBe(403)
    const readerDetail = await asDevice(reader, `/v1/tickets/${seeded.ticketId}`)
    expect(readerDetail.status).toBe(200)
    const readerDetailJson = JSON.stringify(await readerDetail.json())
    expect(readerDetailJson).not.toContain('mail.google.com')
    expect(readerDetailJson).not.toContain('机密草稿内容')
    const readerSearch = await asDevice(reader, `/v1/search?q=${encodeURIComponent('机密草稿内容')}`)
    expect(readerSearch.status).toBe(200)
    expect((await readerSearch.json() as any).messages).toEqual([])
    expect((await asDevice(reader, `/v1/tickets/${seeded.ticketId}/followup/cancel`, json('POST', { version: 2 }))).status).toBe(403)
    expect((await asDevice(reader, '/v1/followups/settings')).status).toBe(403)
    expect((await asDevice(reader, '/v1/sources/gmail/http/followup/read', json('POST', { op: 'account' }))).status).toBe(403)

    // chat + tasks:read: sees the original-mail link, the message meta and search hits; still cannot mutate without tasks:write.
    const chatter = device(['chat', 'tasks:read'], 'phone')
    const chatTicket = (await (await asDevice(chatter, '/v1/tickets')).json() as any).tickets.find((t: any) => t.id === seeded.ticketId)
    expect(chatTicket.followup.threadUrl).toBe('https://mail.google.com/mail/u/0/#all/t-proto')
    const chatMsg = await asDevice(chatter, `/v1/messages/${seeded.resultMessageId}`)
    expect(chatMsg.status).toBe(200)
    expect((await chatMsg.json() as any).message.meta.followup).toMatchObject({ kind: 'draft', status: 'draft_delivered' })
    const chatSearch = await (await asDevice(chatter, `/v1/search?q=${encodeURIComponent('机密草稿内容')}`)).json() as any
    expect(chatSearch.messages.map((m: any) => m.id)).toContain(seeded.resultMessageId)
    expect((await asDevice(chatter, `/v1/tickets/${seeded.ticketId}/followup/cancel`, json('POST', { version: 2 }))).status).toBe(403)

    // approvals-only device: no task list, no message, no search, no follow-up details in the reconnect snapshot.
    const approver = device(['approvals'], 'approver')
    expect((await asDevice(approver, '/v1/tickets')).status).toBe(403)
    expect((await asDevice(approver, `/v1/messages/${seeded.resultMessageId}`)).status).toBe(403)
    expect((await asDevice(approver, '/v1/search?q=机密')).status).toBe(403)
    expect((await asDevice(approver, '/v1/followups/settings')).status).toBe(403)
    expect((await asDevice(approver, '/v1/state')).status).toBe(403)
    // A lightweight chat + approvals device (the usual paired client) reconnects to /v1/state without any follow-up details.
    const light = device(['chat', 'approvals'], 'light')
    const stateRes = await asDevice(light, '/v1/state')
    expect(stateRes.status).toBe(200)
    const stateJson = JSON.stringify(await stateRes.json())
    expect(stateJson).not.toContain('机密草稿内容')
    expect(stateJson).not.toContain('xiaolin@example.com')
    expect(stateJson).not.toContain('mail.google.com')
    expect(stateJson).not.toContain(seeded.followupId)

    // The public plugin route never exposes the internal read-only bridge.
    const publicBridge = await app.request(`${base}/plugin/gmail/followup/read`, { method: 'POST', headers: { host: '127.0.0.1:7420', 'content-type': 'application/json' }, body: '{"op":"account"}' })
    expect(publicBridge.status).toBe(404)
    // A plain chat device cannot reach the internal bridge through the authenticated source route either.
    expect((await asDevice(chatter, '/v1/sources/gmail/http/followup/read', json('POST', { op: 'account' }))).status).toBe(403)

    // /v1/inbox stays person/* only: a waiting follow-up is not an approval item; a real pending approval on it stays visible.
    const waiting = seed({ title: '等小林回复', enable: false })
    expect((await (await call('/v1/inbox')).json() as any).items.map((t: any) => t.id)).not.toContain(waiting.ticketId)
    rt.store.db.insert(schema.approvals).values({
      id: newId('apv'), ticketId: waiting.ticketId, sessionId: `ses_${waiting.ticketId.slice(4)}`, tool: 'shell',
      input: { command: 'echo hi' }, risk: 'external', reason: '需要同意', status: 'pending', createdAt: Date.now(), decidedAt: null,
    }).run()
    const inbox = await (await call('/v1/inbox')).json() as any
    const inboxItem = inbox.items.find((t: any) => t.id === waiting.ticketId)
    expect(inboxItem.stage).toBe('person/approve')
    expect(inboxItem.followup).toMatchObject({ status: 'waiting' })
  })

  it('filters follow-up message and ticket events on reconnect by device scopes', async () => {
    const seeded = seed({
      status: 'draft_delivered', version: 2,
      result: { content: '草稿X', meta: { kind: 'draft', status: 'draft_delivered' } },
    })
    const snap = await (await call('/v1/state')).json() as any
    const baseCursor = snap.cursor
    rt.bus.emit({ type: 'message.created', conversationId: seeded.cnv, messageId: seeded.resultMessageId! })
    rt.bus.emit({ type: 'message.updated', conversationId: seeded.cnv, messageId: seeded.resultMessageId! })
    rt.bus.emit({ type: 'ticket.updated', ticketId: seeded.ticketId })
    const collect = async (token: string) => {
      const ctrl = new AbortController()
      const res = await app.request(`${base}/v1/events`, {
        signal: ctrl.signal,
        headers: { host: '127.0.0.1:7420', authorization: `Bearer ${token}`, 'last-event-id': baseCursor },
      })
      expect(res.status).toBe(200)
      const frames: any[] = []
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      const timer = setTimeout(() => ctrl.abort(), 2_000)
      try {
        while (!frames.some(f => f.event === 'ready')) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n')
          let cut: number
          while ((cut = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, cut)
            buf = buf.slice(cut + 2)
            let event = 'message'
            const data: string[] = []
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim()
              else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
            }
            let parsed: any
            try { parsed = JSON.parse(data.join('\n')) } catch { parsed = undefined }
            frames.push({ event, data: parsed })
          }
        }
      } finally {
        clearTimeout(timer)
        ctrl.abort()
        await reader.cancel().catch(() => {})
      }
      return frames.slice(0, -1)
    }
    expect((await collect(device(['approvals'], 'approver'))).map(f => f.data?.type)).toEqual([])
    expect((await collect(device(['tasks:read'], 'reader'))).map(f => f.data?.type)).toEqual(['ticket.updated'])
    expect((await collect(device(['chat', 'tasks:read'], 'phone'))).map(f => f.data?.type)).toEqual(['message.created', 'message.updated', 'ticket.updated'])
    expect(eventAllowedForScopes({ type: 'message.created', conversationId: 'c', messageId: 'm' }, ['tasks:read'])).toBe(false)
    expect(eventAllowedForScopes({ type: 'message.created', conversationId: 'c', messageId: 'm' }, ['chat'])).toBe(true)
  })

  it('lets only admin toggle the default-off trial, and disabling or halting invalidates active versions while keeping history', async () => {
    const initial = await (await call('/v1/followups/settings')).json() as any
    expect(initial.settings).toMatchObject({ enabled: false, halted: false })
    const reader = device(['tasks:read'], 'reader')
    expect((await asDevice(reader, '/v1/followups/settings')).status).toBe(403)
    expect((await asDevice(reader, '/v1/followups/settings', json('PUT', { enabled: true }))).status).toBe(403)

    const enabled = await (await call('/v1/followups/settings', json('PUT', { enabled: true }))).json() as any
    expect(enabled.settings).toMatchObject({ enabled: true, halted: false })
    const seeded = seed({ enable: false })
    expect(rt.followups.get(seeded.followupId)).toMatchObject({ status: 'waiting', version: 1 })
    expect(rt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'followup.due')).toHaveLength(1)

    const off = await (await call('/v1/followups/settings', json('PUT', { enabled: false }))).json() as any
    expect(off.settings).toMatchObject({ enabled: false })
    expect(rt.followups.get(seeded.followupId)).toMatchObject({ status: 'waiting', version: 2 })
    expect(rt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'followup.due')).toEqual([])
    expect(rt.followups.list()).toHaveLength(1)
    expect(rt.followups.recover()).toMatchObject({ requeued: 0, skipped: 1 })

    // Re-enable: the owner can reschedule manually from history; the halt switch then bumps again and cancels the queue.
    await call('/v1/followups/settings', json('PUT', { enabled: true }))
    const resumed = await call(`/v1/tickets/${seeded.ticketId}/followup/reschedule`, json('POST', { version: 2, dueAt: Date.now() + 7_200_000 }))
    expect(resumed.status).toBe(200)
    expect((await resumed.json() as any).followup).toMatchObject({ version: 3, status: 'waiting' })
    const halted = await (await call('/v1/followups/settings', json('PUT', { halted: true }))).json() as any
    expect(halted.settings).toMatchObject({ enabled: true, halted: true })
    expect(rt.followups.get(seeded.followupId)).toMatchObject({ status: 'waiting', version: 4 })
    expect(rt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'followup.due')).toEqual([])
    const stats = JSON.stringify(halted.stats)
    expect(stats).not.toContain('xiaolin@example.com')
    expect(stats).not.toContain('me@example.com')
    expect(stats).not.toContain('询价单')
    expect(halted.stats.events.registered).toBe(1)
  })

  it('enforces version-fenced 409 conflicts on reschedule/cancel/redraft/restart and resolves owner-local times', async () => {
    // draft_failed -> redraft needs chat + tasks:write, then handled ends the agreement (no longer in the summary).
    const failed = seed({
      status: 'draft_delivered', version: 2, outcomeReason: 'draft_failed', detail: '模型超时',
      result: { content: '已核实对方尚未回复，但草稿生成失败。', meta: { kind: 'draft_failed', status: 'draft_delivered', draftFailed: true } },
    })
    const writer = device(['tasks:read', 'tasks:write'], 'writer')
    expect((await asDevice(writer, `/v1/tickets/${failed.ticketId}/followup/redraft`, json('POST', { version: 2 }))).status).toBe(403)
    expect((await call(`/v1/tickets/${failed.ticketId}/followup/redraft`, json('POST', { version: 1 }))).status).toBe(409)
    const redrafted = await call(`/v1/tickets/${failed.ticketId}/followup/redraft`, json('POST', { version: 2 }))
    expect(redrafted.status).toBe(200)
    expect((await redrafted.json() as any).followup).toMatchObject({ status: 'waiting', version: 3 })
    expect(rt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'followup.due' && e.key === failed.followupId)).toHaveLength(1)
    expect((await call(`/v1/tickets/${failed.ticketId}/followup/handled`, json('POST', { version: 2 }))).status).toBe(409)
    const handled = await call(`/v1/tickets/${failed.ticketId}/followup/handled`, json('POST', { version: 3 }))
    expect(handled.status).toBe(200)
    expect((await handled.json() as any).followup).toMatchObject({ status: 'handled', version: 4 })
    const afterHandled = (await (await call('/v1/tickets')).json() as any).tickets.find((t: any) => t.id === failed.ticketId)
    expect(afterHandled.followup).toBeUndefined()
    expect(afterHandled.followupTask).toBe(true)
    expect((await call(`/v1/tickets/${failed.ticketId}/followup/cancel`, json('POST', { version: 4 }))).status).toBe(409)

    // Reschedule with owner-local time + timezone; stale version 409; DST ambiguity 400; cancel stale 409.
    const pending = seed({ enable: false, title: '改期测试' })
    const timezone = 'Asia/Shanghai'
    const local = formatZonedTime(Date.now() + 24 * 3_600_000, timezone)
    const [date, clock] = local.split(' ')
    const [year, month, day] = date!.split('-').map(Number) as [number, number, number]
    const [hour, minute] = clock!.split(':').map(Number) as [number, number]
    const resched = await call(`/v1/tickets/${pending.ticketId}/followup/reschedule`, json('POST', { version: 1, dueLocal: local, timezone }))
    expect(resched.status).toBe(200)
    const reschedBody = await resched.json() as any
    expect(reschedBody.followup).toMatchObject({ status: 'waiting', version: 2, timezone })
    expect(reschedBody.followup.dueAt).toBe((resolveZonedTime({ year, month, day, hour, minute }, timezone) as any).at)
    expect((await call(`/v1/tickets/${pending.ticketId}/followup/reschedule`, json('POST', { version: 1, dueAt: Date.now() + 60_000 }))).status).toBe(409)
    expect((await call(`/v1/tickets/${pending.ticketId}/followup/reschedule`, json('POST', { version: 2, dueLocal: '2026-11-01 01:30', timezone: 'America/New_York' }))).status).toBe(400)
    expect((await call(`/v1/tickets/${pending.ticketId}/followup/cancel`, json('POST', { version: 1 }))).status).toBe(409)
    const cancelled = await call(`/v1/tickets/${pending.ticketId}/followup/cancel`, json('POST', { version: 2 }))
    expect(cancelled.status).toBe(200)
    expect((await cancelled.json() as any).followup).toMatchObject({ status: 'cancelled', version: 3 })
    expect((await call('/v1/tickets/tkt_missing/followup/cancel', json('POST', { version: 1 }))).status).toBe(404)
    expect((await call('/v1/tickets/cnv_missing/followup/cancel', json('POST', { version: 1 }))).status).toBe(404)

    // owner_resent -> restart from the resent anchor stored on the result message meta; missing meta -> 409.
    const resent = seed({
      enable: false, title: '补发测试', status: 'needs_decision', version: 2, outcomeReason: 'owner_resent', detail: '主人已在原线程补发邮件',
      result: {
        content: '主人已在原线程补发邮件',
        meta: { kind: 'needs_decision', status: 'needs_decision', outcomeReason: 'owner_resent', resentAnchorMessageId: 'anchor-2', resentAnchorSentAt: Date.now() - 1_000 },
      },
    })
    expect((await call(`/v1/tickets/${resent.ticketId}/followup/restart`, json('POST', { version: 1, dueAt: Date.now() + 7_200_000 }))).status).toBe(409)
    const restarted = await call(`/v1/tickets/${resent.ticketId}/followup/restart`, json('POST', { version: 2, dueAt: Date.now() + 7_200_000 }))
    expect(restarted.status).toBe(200)
    expect((await restarted.json() as any).followup).toMatchObject({ status: 'waiting', version: 3 })
    expect(rt.followups.get(resent.followupId)).toMatchObject({ anchorMessageId: 'anchor-2', status: 'waiting', version: 3 })
    expect(rt.store.db.select().from(schema.effects).all().find(e => e.kind === 'followup.due' && e.key === resent.followupId)?.payload).toMatchObject({ version: 3 })
    const noAnchor = seed({ enable: false, title: '无补发', status: 'needs_decision', version: 2, outcomeReason: 'owner_resent', result: { content: '补发', meta: { kind: 'needs_decision', status: 'needs_decision', outcomeReason: 'owner_resent' } } })
    expect((await call(`/v1/tickets/${noAnchor.ticketId}/followup/restart`, json('POST', { version: 2, dueAt: Date.now() + 7_200_000 }))).status).toBe(409)
  })

  it('continues a clarification answer into a successful registration through Router attach and the restricted Worker', async () => {
    const localRt = rt
    const gm = new FakeGmail()
    const server = await gm.listen(0)
    const port = (server.address() as AddressInfo).port
    const gmBase = `http://127.0.0.1:${port}`
    try {
      await localRt.sources.save('gmail', { enabled: false, config: { clientId: 'cid', clientSecret: 'csecret', allowedSenders: [], apiUrl: gmBase, authUrl: `${gmBase}/auth`, tokenUrl: `${gmBase}/token` } })
      const start = await localRt.sources.http('gmail', new Request(`${gmBase}/api/sources/gmail/http/oauth/start`), 'oauth/start', { public: false, origin: gmBase })
      const state = new URL((await start!.json() as { url: string }).url).searchParams.get('state')!
      expect((await localRt.sources.http('gmail', new Request(`${gmBase}/plugin/gmail/oauth/callback?code=${gm.issuedCode}&state=${state}`), 'oauth/callback', { public: true, origin: gmBase }))!.status).toBe(302)
      const config = { clientId: 'cid', clientSecret: '••••••', allowedSenders: [], apiUrl: gmBase, authUrl: `${gmBase}/auth`, tokenUrl: `${gmBase}/token` }
      await localRt.sources.save('gmail', { enabled: true, config })
      await waitForGmailReady(localRt)

      const link = 'https://mail.google.com/mail/u/0/#all/t-clarify'
      const dueLocal = formatZonedTime(Date.now() + 24 * 3_600_000, 'Asia/Shanghai')
      gm.sent('Xiao Lin <xiaolin@example.com>', '询价单 #42', '第一次报价', { threadId: 't-clarify', date: Date.now() - 7_200_000, id: 'anchor-a' })
      gm.sent('Xiao Lin <xiaolin@example.com>', '询价单 #42', '第二次报价', { threadId: 't-clarify', date: Date.now() - 3_600_000, id: 'anchor-b' })
      const attr = (text: string, name: string) => new RegExp(`${name}="([^"]+)"`).exec(text)?.[1]
      let followupTicketId = ''
      let registerCalls = 0
      let clarificationQuestions = 0
      const script = (o: any) => {
        const system = systemText(o)
        const last = lastUserText(o)
        const lastRole = o.prompt.at(-1)?.role
        if (system.includes('负责替主人起草')) return { text: '您好，想确认一下询价单 #42 是否方便回复？' }
        if (system.includes("You are the owner's personal assistant")) {
          if (lastRole === 'tool') return { text: 'done' }
          if (last.includes('<report')) {
            const cnv = attr(last, 'conversation_id') ?? localRt.engine.mainConversation()
            const ticketId = attr(last, 'ticket_id')
            if (ticketId) followupTicketId = ticketId
            if (last.includes('human_action')) {
              clarificationQuestions++
              return { calls: [{ name: 'reply', input: { conversation_id: cnv, ticket_id: ticketId, text: '原线程里有两封已发邮件，请告诉我要跟进哪一封（发时间、主题或 message ID）。' } }] }
            }
            const summary = /已登记[^\n]*/.exec(last)?.[0] ?? '已登记跟进'
            return { calls: [{ name: 'reply', input: { conversation_id: cnv, ticket_id: ticketId, text: summary } }] }
          }
          if (last.includes('anchor-b') || last.includes('第二封')) {
            const cnv = attr(last, 'conversation_id') ?? localRt.engine.mainConversation()
            const trg = attr(last, 'trigger_id')
            return { calls: [{ name: 'attach', input: { ticket_id: followupTicketId, trigger_id: trg } }] }
          }
          const cnv = attr(last, 'conversation_id')
          const trg = attr(last, 'trigger_id')
          return { calls: [{ name: 'start_task', input: { conversation_id: cnv, trigger_ids: [trg], title: '跟进小林报价', ack: '好，我核实一下原信。', purpose: 'followup' } }] }
        }
        // Restricted Worker: ask for clarification first, then register the anchor the owner confirmed.
        if (lastRole === 'tool') {
          const content = JSON.stringify(o.prompt.at(-1).content)
          if (content.includes('Recorded. End your turn') || content.includes('Work ended. Finish your turn now.')) return { text: 'done' }
          if (content.includes('needs_clarification')) return { calls: [{ name: 'report', input: { status: 'waiting', summary: '需要确认要跟进哪一封原信', human_action: { question: '原线程里有两封已发邮件，请告诉我要跟进哪一封（发时间、主题或 message ID）。' } } }] }
          if (content.includes('"ok":true')) return { calls: [{ name: 'report', input: { status: 'waiting', summary: `已登记：${dueLocal}（Asia/Shanghai）` } }] }
          return { calls: [{ name: 'report', input: { status: 'failed', summary: '登记失败' } }] }
        }
        registerCalls++
        if (last.includes('anchor-b')) {
          return { calls: [{ name: 'followup_register', input: { thread: link, anchor_message_id: 'anchor-b', target_email: 'xiaolin@example.com', due_local: dueLocal, timezone: 'Asia/Shanghai' } }] }
        }
        return { calls: [{ name: 'followup_register', input: { thread: link, due_local: dueLocal, timezone: 'Asia/Shanghai' } }] }
      }
      const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
      const hub = new ModelHub(localRt.store, localRt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
      const provider = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
      hub.saveRole('router', { chain: [{ providerId: provider.id, model: 'm' }] })
      localRt.hub = hub
      ;(localRt.agents as any).hub = hub
      localRt.followups.setSettings({ enabled: true })

      const cnv = localRt.engine.mainConversation()
      localRt.engine.ensureThread(cnv)
      localRt.engine.receiveMessage(cnv, `明天下午三点小林还没回就写一封催信给我看，别发 ${link}`)
      await localRt.agents.idle()
      expect(clarificationQuestions).toBe(1)
      expect(localRt.followups.list()).toHaveLength(0)
      const afterQuestion = localRt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv && m.role === 'assistant').map(m => m.content).join('\n')
      expect(afterQuestion).toContain('两封已发邮件')

      // The owner answers the clarification in the same conversation; the Router attaches it to the same follow-up task.
      localRt.engine.receiveMessage(cnv, '跟进第二封，message id anchor-b，收件人 xiaolin@example.com')
      await localRt.agents.idle()
      expect(registerCalls).toBe(2)
      const list = localRt.followups.list()
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({ anchorMessageId: 'anchor-b', targetEmail: 'xiaolin@example.com', status: 'waiting' })
      const ticket = localRt.engine.ticket(list[0]!.ticketId)
      expect(ticket.ended).toBeNull()
      expect(localRt.engine.stage(ticket)).toBe('idle')
      const finalTexts = localRt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv && m.role === 'assistant').map(m => m.content).join('\n')
      expect(finalTexts).toContain(dueLocal)
      expect(finalTexts).toContain('Asia/Shanghai')
      expect(gm.drafts).toHaveLength(0)
      expect(gm.requests.filter(r => r.includes('/drafts') || r.includes('/send'))).toEqual([])
    } finally {
      await localRt.sources.save('gmail', { enabled: false, config: { clientId: 'cid', clientSecret: '••••••', allowedSenders: [], apiUrl: gmBase, authUrl: `${gmBase}/auth`, tokenUrl: `${gmBase}/token` } })
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('restarts an owner-resent quiet anomaly from the stored row anchor without a result card, and prefers the row anchor over card meta', async () => {
    const quiet = seed({ title: '安静补发', quietAnomaly: true })
    const at = Date.now()
    rt.store.db.update(schema.followups).set({
      status: 'needs_decision', version: 2, outcomeReason: 'owner_resent', detail: '主人已在原线程补发邮件',
      resentAnchorMessageId: 'anchor-resent', resentAnchorSentAt: at - 1_000,
    }).where(eq(schema.followups.id, quiet.followupId)).run()
    expect(quiet.resultMessageId).toBeNull()
    expect(rt.store.db.select().from(schema.messages).all().filter(m => m.conversationId === quiet.cnv && (m.meta as any).followup)).toEqual([])
    const restarted = await call(`/v1/tickets/${quiet.ticketId}/followup/restart`, json('POST', { version: 2, dueAt: at + 7_200_000 }))
    expect(restarted.status).toBe(200)
    expect((await restarted.json() as any).followup).toMatchObject({ status: 'waiting', version: 3 })
    expect(rt.followups.get(quiet.followupId)).toMatchObject({
      anchorMessageId: 'anchor-resent', anchorSentAt: at - 1_000, status: 'waiting', version: 3,
      resentAnchorMessageId: null, resentAnchorSentAt: null,
    })

    // With a result card, the stored row anchor wins over stale card metadata.
    const withCard = seed({
      title: '卡片补发', status: 'needs_decision', version: 2, outcomeReason: 'owner_resent', detail: '补发',
      result: { content: '补发', meta: { kind: 'needs_decision', status: 'needs_decision', outcomeReason: 'owner_resent', resentAnchorMessageId: 'stale-card-anchor', resentAnchorSentAt: at - 5_000 } },
    })
    rt.store.db.update(schema.followups).set({ resentAnchorMessageId: 'row-anchor', resentAnchorSentAt: at - 1_000 }).where(eq(schema.followups.id, withCard.followupId)).run()
    const r2 = await call(`/v1/tickets/${withCard.ticketId}/followup/restart`, json('POST', { version: 2, dueAt: at + 7_200_000 }))
    expect(r2.status).toBe(200)
    expect(rt.followups.get(withCard.followupId)).toMatchObject({ anchorMessageId: 'row-anchor', anchorSentAt: at - 1_000 })
    // The original card reflects the rescheduled waiting state.
    const msg = rt.store.db.select().from(schema.messages).where(eq(schema.messages.id, withCard.resultMessageId!)).get()!
    expect((msg.meta as any).followup).toMatchObject({ status: 'waiting', version: 3, dueAt: at + 7_200_000, outcomeReason: null, detail: null })
  })

  it('syncs the original result card meta and emits message.updated on handled, cancel and stopTask', async () => {
    const handled = seed({ title: '已处理卡片', status: 'draft_delivered', version: 2, result: { content: '草稿正文', meta: { kind: 'draft', status: 'draft_delivered' } } })
    const events: any[] = []
    const off = rt.bus.on(e => events.push(e))
    const res = await call(`/v1/tickets/${handled.ticketId}/followup/handled`, json('POST', { version: 2 }))
    expect(res.status).toBe(200)
    expect((await res.json() as any).followup).toMatchObject({ status: 'handled', version: 3 })
    const msg1 = rt.store.db.select().from(schema.messages).where(eq(schema.messages.id, handled.resultMessageId!)).get()!
    expect((msg1.meta as any).followup).toMatchObject({ status: 'handled', version: 3 })
    expect(events).toContainEqual({ type: 'message.updated', conversationId: handled.cnv, messageId: handled.resultMessageId })
    expect(events).toContainEqual({ type: 'ticket.updated', ticketId: handled.ticketId })

    const cancelled = seed({
      title: '取消卡片', enable: false, status: 'needs_decision', version: 2, outcomeReason: 'auto_reply', detail: '自动回执',
      result: { content: '自动回执', meta: { kind: 'needs_decision', status: 'needs_decision', outcomeReason: 'auto_reply', detail: '自动回执' } },
    })
    events.length = 0
    const cRes = await call(`/v1/tickets/${cancelled.ticketId}/followup/cancel`, json('POST', { version: 2 }))
    expect(cRes.status).toBe(200)
    const msg2 = rt.store.db.select().from(schema.messages).where(eq(schema.messages.id, cancelled.resultMessageId!)).get()!
    expect((msg2.meta as any).followup).toMatchObject({ status: 'cancelled', version: 3, outcomeReason: 'cancelled' })
    expect(events).toContainEqual({ type: 'message.updated', conversationId: cancelled.cnv, messageId: cancelled.resultMessageId })

    const stopped = seed({
      title: '停止联动', enable: false, status: 'needs_decision', version: 2, outcomeReason: 'auto_reply', detail: '自动回执',
      result: { content: '自动回执', meta: { kind: 'needs_decision', status: 'needs_decision', outcomeReason: 'auto_reply', detail: '自动回执' } },
    })
    events.length = 0
    const stopRes = await call(`/v1/tickets/${stopped.ticketId}/stop`, json('POST', {}))
    expect(stopRes.status).toBe(200)
    expect(rt.followups.get(stopped.followupId)).toMatchObject({ status: 'cancelled', version: 3, outcomeReason: 'ticket_ended' })
    const msg3 = rt.store.db.select().from(schema.messages).where(eq(schema.messages.id, stopped.resultMessageId!)).get()!
    expect((msg3.meta as any).followup).toMatchObject({ status: 'cancelled', version: 3, outcomeReason: 'ticket_ended' })
    expect(events).toContainEqual({ type: 'message.updated', conversationId: stopped.cnv, messageId: stopped.resultMessageId })
    off()
  })

  it('creates a fresh agreement after a terminal one when the owner attaches a new message to the same ticket', async () => {
    const seeded = seed({ title: '终态后重委托' })
    const cancel = await call(`/v1/tickets/${seeded.ticketId}/followup/cancel`, json('POST', { version: 1 }))
    expect(cancel.status).toBe(200)
    expect(rt.followups.list({ ticketId: seeded.ticketId })[0]).toMatchObject({ status: 'cancelled' })
    const trg = rt.engine.receiveMessage(seeded.cnv, '再帮我跟进一次小林 https://mail.google.com/mail/u/0/#all/t-proto')
    rt.agents.discardPending('ses_router')
    rt.agents.cancel('ses_router')
    await rt.agents.idle()
    rt.engine.attach({ ticketId: seeded.ticketId, triggerId: trg.triggerId })
    const trigger = rt.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, trg.triggerId)).get()!
    expect(trigger.disposition).toMatchObject({ attachedTo: seeded.ticketId })
    const again = rt.followups.register({
      ticketId: seeded.ticketId, conversationId: seeded.cnv, originTriggerId: trg.triggerId, idempotencyKey: `followup:${trg.triggerId}`,
      accountEmail: 'me@example.com', threadId: 't-proto', anchorMessageId: 'anchor-second', anchorSentAt: Date.now() - 1_000,
      targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单 #42', threadUrl: 'https://mail.google.com/mail/u/0/#all/t-proto',
      dueAt: Date.now() + 7_200_000, timezone: 'Asia/Shanghai',
    })
    expect(again).toMatchObject({ created: true, reason: 'created' })
    expect(rt.followups.list({ ticketId: seeded.ticketId })).toHaveLength(2)
    expect(rt.followups.activeForTicket(seeded.ticketId)).toMatchObject({ id: again.followup.id, originTriggerId: trg.triggerId, status: 'waiting' })
  })
})

describe('P2 AC-09/AC-10 attention digest, mute and background pause', () => {
  const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const asDevice = (token: string, path: string, init: RequestInit = {}) => app.request(`${base}${path}`, {
    ...init,
    headers: { host: '127.0.0.1:7420', authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers as object) },
  })
  const device = (scopes: any[], name = 'device') => {
    const token = rt.auth.issueDeviceSession({ name, kind: 'watch' }, scopes, {}, 'test').accessToken
    rt.store.sqlite.prepare('UPDATE auth_devices SET scopes = ? WHERE name = ?').run(JSON.stringify(scopes), name)
    return token
  }
  const hm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const quietNow = async () => {
    const from = hm(new Date(Date.now() - 60_000))
    const to = hm(new Date(Date.now() + 5 * 60_000))
    const res = await call('/v1/settings/notifications', json('PUT', { quiet: { on: true, from, to } }))
    expect(res.status).toBe(200)
  }
  const seedFollowup = (opts: { anchor?: string; thread?: string; title?: string } = {}) => {
    rt.followups.setSettings({ enabled: true })
    const cnv = rt.engine.mainConversation()
    rt.engine.ensureThread(cnv)
    const at = Date.now()
    const threadId = `webchat:${cnv}`
    const triggerId = newId('trg')
    rt.store.db.insert(schema.triggers).values({ id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: '跟进小林 https://mail.google.com/mail/u/0/#all/t-p2', at }).run()
    const ticketId = newId('tkt')
    rt.store.db.insert(schema.sessions).values({ id: `ses_${ticketId.slice(4)}`, role: 'worker', modelRole: 'worker', state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.tickets).values({
      id: ticketId, name: 'followup', title: opts.title ?? '跟进小林报价', note: null, threadId,
      origin: { triggerIds: [triggerId] }, mandate: { by: 'owner', strength: 'explicit', triggerIds: [triggerId], at, purpose: 'followup' },
      directory: '/tmp', sessionId: `ses_${ticketId.slice(4)}`, createdAt: at, updatedAt: at,
    }).run()
    const f = rt.followups.register({
      ticketId, conversationId: cnv, originTriggerId: triggerId, idempotencyKey: `followup:${triggerId}`,
      accountEmail: 'me@example.com', threadId: opts.thread ?? 't-p2', anchorMessageId: opts.anchor ?? 'anchor-p2', anchorSentAt: at - 60_000,
      targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单 #42', threadUrl: 'https://mail.google.com/mail/u/0/#all/t-p2',
      dueAt: at + 3_600_000, timezone: 'Asia/Shanghai',
    }).followup
    return { cnv, triggerId, ticketId, followupId: f.id }
  }

  it('AC-09: merges same-flight drops, filters the latest valid fact at the in-site digest, and never re-pushes', async () => {
    await quietNow()
    const notices: any[] = []
    const off = rt.bus.on(e => { if (e.type === 'notice') notices.push(e) })
    const t1 = Date.now()
    rt.feed.post({ title: '去京都机票降价', text: '东航 MU529', icon: 'plane', card: { value: 1880, was: 2100, unit: '¥' }, matterKey: 'flight:MU529:11-28', source: 'travel', checkedAt: t1, eventAt: t1, eventSeq: 1 })
    const t2 = Date.now() + 10
    rt.feed.post({ title: '去京都机票降价', text: '东航 MU529', icon: 'plane', card: { value: 1799, was: 1880, unit: '¥' }, matterKey: 'flight:MU529:11-28', source: 'travel', checkedAt: t2, eventAt: t2, eventSeq: 2 })
    expect(notices.filter(n => n.kind === 'price')).toHaveLength(0)
    // Quiet hours ended at morning: the in-site summary entry consumes pending references.
    expect((await call('/v1/settings/notifications', json('PUT', { quiet: { on: false, from: '23:00', to: '08:00' } }))).status).toBe(200)
    const pending = await (await call('/v1/digest')).json() as any
    expect(pending.count).toBe(1)
    expect(pending.matters[0]).toMatchObject({ title: '去京都机票降价', card: { value: 1799 }, checkedAt: t2, version: 2 })
    const consumed = await (await call('/v1/digest/consume', json('POST', {}))).json() as any
    expect(consumed.delivered).toHaveLength(1)
    expect(consumed.delivered[0].card.value).toBe(1799)
    expect(notices.filter(n => n.kind === 'price')).toHaveLength(1)
    expect(notices.find(n => n.kind === 'price').body).toContain('¥1799')
    expect(notices.find(n => n.kind === 'price').body).toContain('核实于')
    expect(notices.find(n => n.kind === 'price').body).not.toContain('1880')
    expect((await (await call('/v1/digest')).json() as any).count).toBe(0)
    expect((await (await call('/v1/digest/consume', json('POST', {}))).json() as any).delivered).toEqual([])

    // Latest fact no longer qualifies (price rose back above budget): no old price, no empty digest.
    const t3 = Date.now() + 20
    rt.feed.post({ title: '去京都机票涨回预算外', text: '现在 ¥2200', icon: 'plane', card: { value: 2200, was: 1799, unit: '¥' }, matterKey: 'flight:MU529:11-28', source: 'travel', checkedAt: t3, eventAt: t3, eventSeq: 3, qualify: false })
    expect((await (await call('/v1/digest')).json() as any).count).toBe(0)
    expect((await (await call('/v1/digest/consume', json('POST', {}))).json() as any).delivered).toEqual([])
    expect(notices.filter(n => n.kind === 'price')).toHaveLength(1)
    off()
  })

  it('AC-10: mute stops ordinary reminders while feed updates and approvals continue; impact previews scope and agreements', async () => {
    const seeded = seedFollowup({ title: '静音影响范围' })
    const before = await (await call('/v1/settings/notifications')).json() as any
    expect(before.settings.muted).toBe(false)
    expect(before.impact).toMatchObject({ muted: false, ordinaryReminders: true, checksContinue: true, siteResultsContinue: true, approvalsUnaffected: true })
    expect(before.impact.agreements.followups.map((f: any) => f.id)).toContain(seeded.followupId)
    expect(before.impact.agreements.followups[0]).toMatchObject({ paused: false, threadUrl: expect.stringContaining('mail.google.com') })

    const muted = await call('/v1/settings/notifications', json('PUT', { muted: true }))
    expect(muted.status).toBe(200)
    expect((await muted.json() as any).settings.muted).toBe(true)
    const attention = await (await call('/v1/attention')).json() as any
    expect(attention.muted).toBe(true)
    expect(attention.muteImpact.agreements.followups.map((f: any) => f.id)).toContain(seeded.followupId)

    const notices: any[] = []
    const off = rt.bus.on(e => { if (e.type === 'notice') notices.push(e) })
    const t = Date.now()
    const item = rt.feed.post({ title: '静音时的变化', card: { value: 1234, unit: '¥' }, matterKey: 'm:app-muted', source: 'travel', checkedAt: t, eventAt: t })
    expect(notices.filter(n => n.kind === 'price' || n.kind === 'feed')).toHaveLength(0)
    // In-site result is still updated and readable.
    const feed = await (await call('/v1/feed')).json() as any
    expect(feed.items.map((i: any) => i.id)).toContain(item.id)
    // Muted: the change stays pending for the in-site summary (no system popup), and manual summary consumes it with a clear reason.
    expect((await (await call('/v1/digest')).json() as any).count).toBe(1)
    const mutedConsume = await (await call('/v1/digest/consume', json('POST', {}))).json() as any
    expect(mutedConsume).toMatchObject({ bannerSuppressed: true, reason: 'muted' })
    expect(mutedConsume.delivered).toHaveLength(1)
    expect(notices.filter(n => n.kind === 'price' || n.kind === 'feed')).toHaveLength(0)
    // Approval notice still goes out even when muted.
    const approval = rt.reviewer.pending // touch reviewer path via a pending approval row + bus event
    void approval
    rt.store.db.insert(schema.approvals).values({ id: newId('apv'), ticketId: seeded.ticketId, sessionId: 'ses_x', tool: 'shell', input: { command: 'rm -rf build' }, risk: 'destructive', reason: '需要确认清理', status: 'pending', createdAt: Date.now() }).run()
    rt.bus.emit({ type: 'approval.updated', approvalId: 'apv_x', ticketId: seeded.ticketId })
    expect(notices.filter(n => n.kind === 'approval')).toHaveLength(1)
    off()
    await call('/v1/settings/notifications', json('PUT', { muted: false }))
  })

  it('AC-10: previews impact, pauses scoped background work, isolates single-item pauses, persists and resumes safely', async () => {
    const f1 = seedFollowup({ title: '暂停跟进一', anchor: 'anchor-1', thread: 't-1' })
    const f2 = seedFollowup({ title: '暂停跟进二', anchor: 'anchor-2', thread: 't-2' })
    // Preview before pausing shows scope, involved agreements and unaffected scope.
    const preview = await (await call('/v1/attention/preview', json('POST', { scopes: [{ kind: 'source', targetId: 'gmail' }] }))).json() as any
    expect(preview.pause.scopes).toEqual([{ kind: 'source', targetId: 'gmail', scopeKey: 'source:gmail' }])
    expect(preview.pause.sources).toMatchObject([{ id: 'gmail' }])
    expect(preview.pause.followups.map((f: any) => f.id).sort()).toEqual([f1.followupId, f2.followupId].sort())
    expect(preview.pause.unaffected).toMatchObject({ manualWork: true, approvals: true })
    expect(preview.pause.unaffected.otherSources.map((s: any) => s.id)).not.toContain('gmail')

    // Single-item pause does not affect other work sharing the same source.
    const single = await call('/v1/pauses', json('POST', { scopes: [{ kind: 'followup', targetId: f1.followupId }] }))
    expect(single.status).toBe(200)
    const singleBody = await single.json() as any
    expect(singleBody.overview.pauses.map((p: any) => p.scopeKey)).toEqual([`followup:${f1.followupId}`])
    expect(rt.pauseRegistry.isFollowupPaused(rt.followups.get(f1.followupId)!)).toBe(true)
    expect(rt.pauseRegistry.isFollowupPaused(rt.followups.get(f2.followupId)!)).toBe(false)
    const effectsAfterSingle = rt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'followup.due')
    expect(effectsAfterSingle.map(e => e.key)).toEqual([f2.followupId])
    // Tickets surface the paused flag on the agreement summary.
    const tickets = (await (await call('/v1/tickets')).json() as any).tickets
    expect(tickets.find((t: any) => t.id === f1.ticketId).followup).toMatchObject({ paused: true })
    expect(tickets.find((t: any) => t.id === f2.ticketId).followup).toMatchObject({ paused: false })

    // Source-level pause cancels queued work for all its follow-ups and aborts in-flight checks.
    const sourcePause = await call('/v1/pauses', json('POST', { scopes: [{ kind: 'source', targetId: 'gmail' }] }))
    expect(sourcePause.status).toBe(200)
    expect(rt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'followup.due')).toEqual([])
    expect(rt.followups.recover()).toMatchObject({ requeued: 0 })
    // Pause persists across a fresh registry on the same store (restart keeps pause).
    const restarted = new (await import('@nuonuo/core')).PauseRegistry(rt.store)
    expect(restarted.isSourcePaused('gmail')).toBe(true)
    expect(restarted.isFollowupPaused(rt.followups.get(f2.followupId)!)).toBe(true)

    // Resume: while source gmail is disabled/unauthorized, it reports unverifiable and stays stopped without scheduling.
    await rt.sources.save('gmail', { enabled: false, config: { clientId: 'cid', clientSecret: 'csecret', allowedSenders: [] } })
    const resumed = await call('/v1/pauses/resume', json('POST', {}))
    expect(resumed.status).toBe(200)
    const resumedBody = await resumed.json() as any
    expect(resumedBody.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ scopeKey: 'source:gmail', status: 'unverifiable' }),
      expect.objectContaining({ id: f1.followupId, status: 'unverifiable' }),
      expect.objectContaining({ id: f2.followupId, status: 'unverifiable' }),
    ]))
    expect(rt.pauseRegistry.active()).toEqual([])
    expect(rt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'followup.due')).toEqual([])
    expect(rt.followups.get(f1.followupId)).toMatchObject({ status: 'unverifiable', outcomeReason: 'source_disabled' })
    expect(rt.followups.get(f2.followupId)).toMatchObject({ status: 'unverifiable', outcomeReason: 'source_disabled' })
    expect(resumedBody.overview.pauses).toEqual([])
  })

  it('AC-10: resume of a valid paused agreement checks current state once and rebuilds the future schedule without batch backfill', async () => {
    const seeded = seedFollowup({ title: '恢复只查现状' })
    // Keep the source checks deterministic without connecting a real Gmail source.
    ;(rt.followups as any).options.sourceEnabled = () => true
    ;(rt.followups as any).options.accountMatches = () => true
    const f = rt.followups.get(seeded.followupId)!
    // Simulate a pause that started while the agreement was due: queued effect removed and due time passed.
    const dueAt = Date.now() - 60_000
    rt.store.db.update(schema.followups).set({ dueAt, status: 'checking', claimedAt: Date.now() - 30_000 }).where(eq(schema.followups.id, f.id)).run()
    rt.store.db.delete(schema.effects).run()
    await call('/v1/pauses', json('POST', { scopes: [{ kind: 'followup', targetId: f.id }] }))
    expect(rt.followups.get(f.id)).toMatchObject({ status: 'waiting' })
    expect(rt.pauseRegistry.isFollowupPaused(rt.followups.get(f.id)!)).toBe(true)
    const res = await call('/v1/pauses/resume', json('POST', { scopes: [{ kind: 'followup', targetId: f.id }] }))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.results).toEqual(expect.arrayContaining([expect.objectContaining({ id: f.id, status: 'rescheduled' })]))
    const queued = rt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'followup.due' && e.key === f.id)
    expect(queued).toHaveLength(1)
    expect(queued[0]!.dueAt).toBeLessThanOrEqual(Date.now())
    expect(rt.pauseRegistry.isFollowupPaused(rt.followups.get(f.id)!)).toBe(false)
  })

  it('AC-10: pause cancels proactive screening effects, and RBAC/scope filters attention and control endpoints', async () => {
    const trgId = newId('trg')
    rt.store.db.insert(schema.threads).values({ id: 'gmail:thread-p2', source: 'gmail', ref: 'gmail:thread-p2', meta: { title: '邮件' }, createdAt: Date.now() }).run()
    rt.store.db.insert(schema.triggers).values({ id: trgId, threadId: 'gmail:thread-p2', source: 'gmail', actor: 'x@example.com', human: true, text: '一封邮件', at: Date.now() }).run()
    rt.store.db.insert(schema.effects).values({ kind: 'proactive.screen', key: trgId, payload: { triggerId: trgId }, dueAt: Date.now(), attempts: 0, createdAt: Date.now() }).run()
    await call('/v1/pauses', json('POST', { scopes: [{ kind: 'proactive', targetId: '*' }] }))
    expect(rt.store.db.select().from(schema.effects).all().filter(e => e.kind === 'proactive.screen')).toEqual([])
    expect(await rt.screener.screen(trgId)).toBeUndefined()
    await call('/v1/pauses/resume', json('POST', {}))

    const reader = device(['tasks:read'], 'p2-reader')
    expect(((await (await asDevice(reader, '/v1/hello')).json()) as any).features).toContain('attention')
    expect(((await (await call('/v1/hello')).json()) as any).features).toContain('attention')
    expect((await asDevice(reader, '/v1/attention')).status).toBe(200)
    expect((await asDevice(reader, '/v1/digest')).status).toBe(200)
    expect((await asDevice(reader, '/v1/attention/preview', json('POST', { scopes: [{ kind: 'source', targetId: 'gmail' }] }))).status).toBe(200)
    expect((await asDevice(reader, '/v1/pauses', json('POST', { scopes: [{ kind: 'source', targetId: 'gmail' }] }))).status).toBe(403)
    expect((await asDevice(reader, '/v1/digest/consume', json('POST', {}))).status).toBe(403)
    expect((await asDevice(reader, '/v1/settings/notifications', json('PUT', { muted: true }))).status).toBe(403)
    // Devices without tasks:read (approvals-only or chat-only) cannot read attention or digest.
    const approver = device(['approvals'], 'p2-approver')
    expect(((await (await asDevice(approver, '/v1/hello')).json()) as any).features).not.toContain('attention')
    expect((await asDevice(approver, '/v1/attention')).status).toBe(403)
    expect((await asDevice(approver, '/v1/digest')).status).toBe(403)
    expect((await asDevice(approver, '/v1/pauses', json('POST', { scopes: [{ kind: 'source', targetId: 'gmail' }] }))).status).toBe(403)
    const chatter = device(['chat'], 'p2-chat')
    expect((await asDevice(chatter, '/v1/attention')).status).toBe(403)
    // tasks:read device sees no threadUrl in agreement views; chat/admin does.
    const seeded = seedFollowup({ title: '权限过滤' })
    const readerAttention = await (await asDevice(reader, '/v1/attention')).json() as any
    const fView = readerAttention.agreements.followups.find((x: any) => x.id === seeded.followupId)
    expect(fView).toBeTruthy()
    expect(fView.threadUrl).toBeUndefined()
    const adminAttention = await (await call('/v1/attention')).json() as any
    expect(adminAttention.agreements.followups.find((x: any) => x.id === seeded.followupId).threadUrl).toContain('mail.google.com')
  })

  it('B1/N1: opening 动态 (POST /feed/seen) keeps pending matters, and manual summary consumes them during quiet hours with banner suppressed', async () => {
    await quietNow()
    const notices: any[] = []
    const off = rt.bus.on(e => { if (e.type === 'notice') notices.push(e) })
    const t = Date.now()
    rt.feed.post({ title: '打开动态后仍待汇总', card: { value: 1799, unit: '¥' }, matterKey: 'flight:SEEN-APP', checkedAt: t, eventAt: t })
    expect((await call('/v1/feed/seen', json('POST', {}))).status).toBe(200)
    expect((await (await call('/v1/digest')).json() as any).count).toBe(1)
    const res = await (await call('/v1/digest/consume', json('POST', {}))).json() as any
    expect(res.delivered).toHaveLength(1)
    expect(res.delivered[0].card.value).toBe(1799)
    expect(res).toMatchObject({ bannerSuppressed: true, reason: 'quiet' })
    expect(notices.filter(n => n.kind === 'price')).toHaveLength(0)
    expect((await (await call('/v1/digest')).json() as any).count).toBe(0)
    expect((await (await call('/v1/digest/consume', json('POST', {}))).json() as any).delivered).toEqual([])
    off()
  })

  it('B2: blocked-source resume preserves delivered result cards verbatim (draft body, meta, status, version)', async () => {
    const seeded = seedFollowup({ title: '保留已交付草稿' })
    const f = rt.followups.get(seeded.followupId)!
    const cardId = newId('msg')
    const at = Date.now()
    const meta = { id: f.id, version: 2, kind: 'draft', status: 'draft_delivered', targetEmail: f.targetEmail, targetLabel: f.targetLabel, subject: f.subject, threadUrl: f.threadUrl, dueAt: f.dueAt, timezone: f.timezone, lastVerifiedAt: at, outcomeReason: null, detail: null }
    rt.store.db.insert(schema.messages).values({ id: cardId, conversationId: seeded.cnv, role: 'assistant', content: '这是要保留的催信草稿正文', ticketId: seeded.ticketId, meta: { followup: meta }, createdAt: at }).run()
    rt.store.db.update(schema.followups).set({ status: 'draft_delivered', version: 2, resultMessageId: cardId, lastVerifiedAt: at, outcomeReason: null, detail: null }).where(eq(schema.followups.id, f.id)).run()
    // Second delivered card in needs_decision status must be preserved too.
    const seeded2 = seedFollowup({ title: '保留待决卡片', anchor: 'anchor-nd', thread: 't-nd' })
    const f2 = rt.followups.get(seeded2.followupId)!
    const card2Id = newId('msg')
    const meta2 = { id: f2.id, version: 3, kind: 'needs_decision', status: 'needs_decision', targetEmail: f2.targetEmail, targetLabel: f2.targetLabel, subject: f2.subject, threadUrl: f2.threadUrl, dueAt: f2.dueAt, timezone: f2.timezone, lastVerifiedAt: at, outcomeReason: 'auto_reply', detail: '收到自动回执' }
    rt.store.db.insert(schema.messages).values({ id: card2Id, conversationId: seeded2.cnv, role: 'assistant', content: '收到自动回执，不是对方的本人回复', ticketId: seeded2.ticketId, meta: { followup: meta2 }, createdAt: at }).run()
    rt.store.db.update(schema.followups).set({ status: 'needs_decision', version: 3, resultMessageId: card2Id, lastVerifiedAt: at, outcomeReason: 'auto_reply', detail: '收到自动回执' }).where(eq(schema.followups.id, f2.id)).run()
    await rt.sources.save('gmail', { enabled: false, config: { clientId: 'cid', clientSecret: 'csecret', allowedSenders: [] } })
    expect((await call('/v1/pauses', json('POST', { scopes: [{ kind: 'source', targetId: 'gmail' }] }))).status).toBe(200)
    const res = await call('/v1/pauses/resume', json('POST', {}))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: f.id, status: 'preserved' }),
      expect.objectContaining({ id: f2.id, status: 'preserved' }),
    ]))
    expect(rt.followups.get(f.id)).toMatchObject({ status: 'draft_delivered', version: 2, resultMessageId: cardId })
    const msg = rt.store.db.select().from(schema.messages).where(eq(schema.messages.id, cardId)).get()!
    expect(msg.content).toBe('这是要保留的催信草稿正文')
    expect((msg.meta as any).followup).toMatchObject({ kind: 'draft', status: 'draft_delivered', version: 2 })
    expect(rt.followups.get(f2.id)).toMatchObject({ status: 'needs_decision', version: 3, resultMessageId: card2Id })
    const msg2 = rt.store.db.select().from(schema.messages).where(eq(schema.messages.id, card2Id)).get()!
    expect(msg2.content).toBe('收到自动回执，不是对方的本人回复')
    expect((msg2.meta as any).followup).toMatchObject({ kind: 'needs_decision', status: 'needs_decision', version: 3, outcomeReason: 'auto_reply', detail: '收到自动回执' })
  })

  it('B4: task pause aborts in-flight work, blocks wakes/reports/model calls and task feed notifications, then resumes once on current state', async () => {
    const calls: string[] = []
    const model = new MockLanguageModelV4({
      doStream: async o => { calls.push(systemText(o)); return streamOf({ text: 'ok' }) },
      doGenerate: async o => { calls.push(systemText(o)); return generateOf({ text: 'ok' }) },
    })
    const hub = new ModelHub(rt.store, rt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
    const provider = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
    hub.saveRole('router', { chain: [{ providerId: provider.id, model: 'm' }] })
    hub.saveRole('worker', { chain: [{ providerId: provider.id, model: 'm' }] })
    rt.hub = hub
    ;(rt.agents as any).hub = hub
    const cnv = rt.engine.mainConversation()
    rt.engine.ensureThread(cnv)
    const at = Date.now()
    const ticketId = newId('tkt')
    const sessionId = `ses_${ticketId.slice(4)}`
    rt.store.db.insert(schema.sessions).values({ id: sessionId, role: 'worker', modelRole: 'worker', ticketId, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.tickets).values({ id: ticketId, name: 'paused-task', title: '被暂停的任务', note: null, threadId: `webchat:${cnv}`, origin: { triggerIds: [] }, mandate: { by: 'owner', strength: 'explicit', triggerIds: [], at }, directory: '/tmp', sessionId, createdAt: at, updatedAt: at }).run()
    const notices: any[] = []
    const off = rt.bus.on(e => { if (e.type === 'notice') notices.push(e) })
    // Pause the task: ticket stays open (not ended), worker never wakes or calls the model.
    expect((await call('/v1/pauses', json('POST', { scopes: [{ kind: 'task', targetId: ticketId }] }))).status).toBe(200)
    expect(rt.engine.ticket(ticketId).ended).toBeNull()
    expect(rt.pauseRegistry.isTicketPaused(ticketId)).toBe(true)
    rt.agents.push(sessionId, { type: 'assignment', ticketId, reason: 'start' }, { human: true })
    await new Promise(r => setTimeout(r, 80))
    await rt.agents.idle()
    expect(calls).toHaveLength(0)
    // Late report is dropped (no report row, no latestReport, no Router wake, ticket still open).
    rt.engine.report(ticketId, { status: 'ready', summary: '迟到结果' })
    expect(rt.store.db.select().from(schema.reports).where(eq(schema.reports.ticketId, ticketId)).all()).toEqual([])
    expect(rt.engine.ticket(ticketId)).toMatchObject({ latestReport: null, ended: null })
    // Feed change from the paused task never notifies nor enters the digest.
    const t = Date.now()
    rt.feed.post({ title: '暂停任务的动态', card: { value: 1, unit: '¥' }, matterKey: 'task:paused', ticketId, checkedAt: t, eventAt: t })
    expect(notices.filter(n => n.kind === 'price' || n.kind === 'feed')).toHaveLength(0)
    expect(rt.notices.pendingDigest()).toEqual([])
    // Resume: one current-state assignment wakes the worker; the ticket remains open.
    const res = await call('/v1/pauses/resume', json('POST', { scopes: [{ kind: 'task', targetId: ticketId }] }))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.results).toEqual(expect.arrayContaining([expect.objectContaining({ id: ticketId, status: 'resumed' })]))
    for (let i = 0; i < 60 && calls.length === 0; i++) await new Promise(r => setTimeout(r, 20))
    await rt.agents.idle()
    expect(calls.length).toBeGreaterThanOrEqual(1)
    expect(rt.engine.ticket(ticketId).ended).toBeNull()
    expect(rt.pauseRegistry.isTicketPaused(ticketId)).toBe(false)
    off()
  })

  it('B5: POST /v1/pauses/resume rejects an explicit empty scopes array (400) and only omitting scopes resumes all', async () => {
    expect((await call('/v1/pauses', json('POST', { scopes: [{ kind: 'source', targetId: 'gmail' }] }))).status).toBe(200)
    const empty = await call('/v1/pauses/resume', json('POST', { scopes: [] }))
    expect(empty.status).toBe(400)
    await expect(rt.pauses.resume({ scopes: [] })).rejects.toThrow(/请指定要恢复的范围/)
    expect(rt.pauseRegistry.isSourcePaused('gmail')).toBe(true)
    const all = await call('/v1/pauses/resume', json('POST', {}))
    expect(all.status).toBe(200)
    expect(rt.pauseRegistry.isSourcePaused('gmail')).toBe(false)
  })

  it('B4/N5: paused real source suppresses feed notifications from a ticket whose real thread source is paused', async () => {
    const at = Date.now()
    const trgId = newId('trg')
    const ticketId = newId('tkt')
    rt.store.db.insert(schema.threads).values({ id: 'gmail:thread-src', source: 'gmail', ref: 'gmail:thread-src', meta: { title: '邮件线程' }, createdAt: at }).run()
    rt.store.db.insert(schema.triggers).values({ id: trgId, threadId: 'gmail:thread-src', source: 'gmail', actor: 'boss@work.com', human: true, text: '请关注这个', at }).run()
    rt.store.db.insert(schema.sessions).values({ id: `ses_${ticketId.slice(4)}`, role: 'worker', modelRole: 'worker', ticketId, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.tickets).values({ id: ticketId, name: 'gmail-task', title: '邮件任务', note: null, threadId: 'gmail:thread-src', origin: { triggerIds: [trgId] }, mandate: { by: 'owner', strength: 'explicit', triggerIds: [trgId], at }, directory: '/tmp', sessionId: `ses_${ticketId.slice(4)}`, createdAt: at, updatedAt: at }).run()
    expect((await call('/v1/pauses', json('POST', { scopes: [{ kind: 'source', targetId: 'gmail' }] }))).status).toBe(200)
    const notices: any[] = []
    const off = rt.bus.on(e => { if (e.type === 'notice') notices.push(e) })
    // Feed item carries the generic 'feed' source; the real source comes from the ticket's thread (gmail).
    rt.feed.post({ title: '来自暂停来源的动态', card: { value: 88, unit: '¥' }, source: 'feed', matterKey: 'src:gmail:paused', ticketId, checkedAt: at, eventAt: at })
    expect(notices.filter(n => n.kind === 'price' || n.kind === 'feed')).toHaveLength(0)
    expect(rt.notices.pendingDigest()).toEqual([])
    off()
    await call('/v1/pauses/resume', json('POST', {}))
  })

  it('N4: a late proactive screening error after pause writes nothing (no proactiveDecision)', async () => {
    saveProactiveSettings(rt.store, { mode: 'auto' }, 'owner')
    const model = new MockLanguageModelV4({
      doStream: async () => streamOf({ text: 'not json' }),
      doGenerate: async () => {
        rt.pauseRegistry.pause([{ kind: 'source', targetId: 'gmail' }])
        return generateOf({ text: 'not json' })
      },
    })
    const hub = new ModelHub(rt.store, rt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
    const provider = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
    hub.saveRole('router', { chain: [{ providerId: provider.id, model: 'm' }] })
    rt.hub = hub
    ;(rt.agents as any).hub = hub
    ;(rt.screener as any).hub = hub
    const trgId = newId('trg')
    const at = Date.now()
    rt.store.db.insert(schema.threads).values({ id: 'gmail:thread-n4', source: 'gmail', ref: 'gmail:thread-n4', meta: { title: '邮件' }, createdAt: at }).run()
    rt.store.db.insert(schema.triggers).values({ id: trgId, threadId: 'gmail:thread-n4', source: 'gmail', actor: 'someone@example.com', human: true, text: '一封需要筛查的邮件', disposition: { ignored: 'not_addressed', screening: true }, at }).run()
    rt.store.atomic(() => rt.effects.enqueue('proactive.screen', trgId, { triggerId: trgId }))
    await rt.effects.tick()
    expect(rt.pauseRegistry.isSourcePaused('gmail')).toBe(true)
    const trg = rt.store.db.select().from(schema.triggers).where(eq(schema.triggers.id, trgId)).get()!
    expect((trg.disposition as any).proactive).toBeUndefined()
    rt.pauseRegistry.resume()
  })
})

describe('P3 AC-11a/AC-11b decision grouping, approval facts and OBS-2 desktop lock', () => {
  const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const asDevice = (token: string, path: string, init: RequestInit = {}) => app.request(`${base}${path}`, {
    ...init,
    headers: { host: '127.0.0.1:7420', authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers as object) },
  })
  const device = (scopes: any[], name = 'device') => {
    const token = rt.auth.issueDeviceSession({ name, kind: 'watch' }, scopes, {}, 'test').accessToken
    rt.store.sqlite.prepare('UPDATE auth_devices SET scopes = ? WHERE name = ?').run(JSON.stringify(scopes), name)
    return token
  }
  const seedTicket = (opts: { cnv: string; title: string; attention?: Record<string, unknown> | null }) => {
    rt.engine.ensureThread(opts.cnv)
    const at = Date.now()
    const threadId = `webchat:${opts.cnv}`
    const id = newId('tkt')
    rt.store.db.insert(schema.sessions).values({ id: `ses_${id.slice(4)}`, role: 'worker', modelRole: 'worker', ticketId: id, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.tickets).values({
      id, name: 'q', title: opts.title, note: null, threadId, origin: { triggerIds: [] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [], at }, directory: '/tmp', sessionId: `ses_${id.slice(4)}`,
      attention: opts.attention ? { ...opts.attention, at } : null, createdAt: at, updatedAt: at,
    }).run()
    rt.store.db.insert(schema.subscriptions).values({ ticketId: id, threadId, kind: 'own', createdAt: at }).run()
    return id
  }

  it('AC-11a: groups questions, answers one by option without swallowing others/handoff/approval, and supports 稍后处理', async () => {
    const cnv = rt.engine.mainConversation()
    const q1 = seedTicket({ cnv, title: '格式', attention: { question: '选格式？', options: ['A', 'B'], recommended: 'B', reason: 'B 更清晰' } })
    const q2 = seedTicket({ cnv, title: '颜色', attention: { question: '选颜色？', options: ['红', '蓝'], recommended: '不存在', reason: '旧建议' } })
    const handoff = seedTicket({ cnv, title: '接管', attention: { question: '请登录', kind: 'handoff' } })
    const apvTicket = seedTicket({ cnv, title: '审批', attention: null })
    const apvId = newId('apv')
    rt.store.db.insert(schema.approvals).values({ id: apvId, ticketId: apvTicket, sessionId: `ses_${apvTicket.slice(4)}`, tool: 'shell', input: { command: 'git push' }, risk: 'external', reason: '推送', status: 'pending', createdAt: Date.now() }).run()

    const list = await (await call('/v1/tickets')).json() as any
    const view1 = list.tickets.find((t: any) => t.id === q1)
    expect(view1.attention).toMatchObject({ question: '选格式？', options: ['A', 'B'], recommended: 'B', reason: 'B 更清晰' })
    expect(view1.attentionDeferredAt).toBeNull()
    // Invalid legacy recommendation is degraded on read.
    const view2 = list.tickets.find((t: any) => t.id === q2)
    expect(view2.attention.recommended).toBeUndefined()
    expect(view2.attention.reason).toBeUndefined()

    // Low-privilege read-only device cannot answer or defer.
    const reader = device(['tasks:read'], 'p3-reader')
    expect((await asDevice(reader, `/v1/tickets/${q1}/answer`, json('POST', { option: 'A' }))).status).toBe(403)
    expect((await asDevice(reader, `/v1/tickets/${q2}/attention/defer`, json('POST', {}))).status).toBe(403)

    // 稍后处理 keeps the question and ticket; handoff cannot be deferred.
    const deferred = await call(`/v1/tickets/${q2}/attention/defer`, json('POST', {}))
    expect(deferred.status).toBe(200)
    const deferredBody = await deferred.json() as any
    expect(deferredBody.ticket).toMatchObject({ id: q2, attention: { question: '选颜色？' } })
    expect(deferredBody.ticket.attentionDeferredAt).toBeGreaterThan(0)
    expect((await call(`/v1/tickets/${handoff}/attention/defer`, json('POST', {}))).status).toBe(409)

    // Invalid option is rejected; valid option only clears its own ticket.
    expect((await call(`/v1/tickets/${q1}/answer`, json('POST', { option: '不存在' }))).status).toBe(400)
    const answered = await call(`/v1/tickets/${q1}/answer`, json('POST', { option: 'B' }))
    expect(answered.status).toBe(200)
    const after = await (await call('/v1/tickets')).json() as any
    expect(after.tickets.find((t: any) => t.id === q1).attention).toBeNull()
    expect(after.tickets.find((t: any) => t.id === q2).attention).toMatchObject({ question: '选颜色？' })
    expect(after.tickets.find((t: any) => t.id === handoff).attention).toMatchObject({ kind: 'handoff' })
    expect(rt.reviewer.get(apvId)?.status).toBe('pending')
    // Chat 「同意」 does not decide the approval either.
    const cnv2 = rt.engine.mainConversation()
    await call(`/v1/conversations/${cnv2}/messages`, json('POST', { content: '同意', replyTo: apvTicket }))
    expect(rt.reviewer.get(apvId)?.status).toBe('pending')
  })

  it('AC-11b: approval view exposes deterministic facts, payment forces once, and tampered attachment expires via HTTP', async () => {
    const cnv = rt.engine.mainConversation()
    const ticketId = seedTicket({ cnv, title: '外发' })
    const ticket = rt.engine.ticket(ticketId)
    kvSet(rt.store, 'settings:review', { mode: 'ask' })
    const { writeFileSync } = await import('node:fs')
    const dir = mkdtempSync(join(tmpdir(), 'p3-attach-'))
    const file = join(dir, 'quote.pdf')
    writeFileSync(file, 'quote-v1')
    const d = await rt.reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"a@b.c"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c', body: '报价', attachments: [file], amount: 199 } })
    const apvId = (d as { approvalId: string }).approvalId
    const approvals = await (await call('/v1/approvals')).json() as any
    const view = approvals.approvals.find((a: any) => a.id === apvId)
    expect(view.details).toMatchObject({ object: 'mail.send', action: '调用外部工具', amount: '199' })
    expect(view.details.rows.map((r: any) => r.label)).toEqual(expect.arrayContaining(['对象', '动作', '内容', '附件', '金额']))
    expect(view.input._binding).toBeUndefined()
    expect(view.input._details).toBeUndefined()
    expect(view.standing).toBe(false)

    // Old clients that ignore `details` can still list and decide; decide approves, then tamper the attachment.
    rt.reviewer.enqueueApproval = () => {}
    const decided = await call(`/v1/approvals/${apvId}`, json('POST', { approve: true, scope: 'always' }))
    expect(decided.status).toBe(200)
    writeFileSync(file, 'quote-tampered')
    await rt.reviewer.executeApproved(apvId)
    expect(rt.reviewer.get(apvId)?.status).toBe('expired')

    // Payment approval via HTTP with scope=always never creates grants.
    const pay = await rt.reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'shop.checkout {"amount":50}', { server: 'shop', tool: 'checkout', args: { amount: 50, currency: 'USD' } })
    const payId = (pay as { approvalId: string }).approvalId
    const payView = (await (await call('/v1/approvals')).json() as any).approvals.find((a: any) => a.id === payId)
    expect(payView.details.amount).toBe('$50')
    expect(payView.standing).toBe(false)
    const payDecided = await call(`/v1/approvals/${payId}`, json('POST', { approve: true, scope: 'always' }))
    expect(payDecided.status).toBe(200)
    expect(rt.store.db.select().from(schema.grants).all()).toEqual([])
    expect(rt.store.db.select().from(schema.standingGrants).all()).toEqual([])

    // Argument modified after escalation via API decide → 409 expired.
    const d2 = await rt.reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"a@b.c"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c' } })
    const id2 = (d2 as { approvalId: string }).approvalId
    const row = rt.reviewer.get(id2)!
    rt.store.db.update(schema.approvals).set({ input: { ...row.input, args: { to: 'other@x.c' } } }).where(eq(schema.approvals.id, id2)).run()
    const tampered = await call(`/v1/approvals/${id2}`, json('POST', { approve: true }))
    expect(tampered.status).toBe(409)
    expect(rt.reviewer.get(id2)?.status).toBe('expired')
  })

  it('AC-11a: follow-up vacation recommendation is exposed in the summary and accepted by a normal reschedule', async () => {
    rt.followups.setSettings({ enabled: true })
    const cnv = rt.engine.mainConversation()
    rt.engine.ensureThread(cnv)
    const at = Date.now()
    const threadId = `webchat:${cnv}`
    const triggerId = newId('trg')
    rt.store.db.insert(schema.triggers).values({ id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: '跟进小林 https://mail.google.com/mail/u/0/#all/t-vac', at }).run()
    const ticketId = newId('tkt')
    rt.store.db.insert(schema.sessions).values({ id: `ses_${ticketId.slice(4)}`, role: 'worker', modelRole: 'worker', state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.tickets).values({
      id: ticketId, name: 'followup', title: '跟进休假', note: null, threadId, origin: { triggerIds: [triggerId] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [triggerId], at, purpose: 'followup' }, directory: '/tmp', sessionId: `ses_${ticketId.slice(4)}`, createdAt: at, updatedAt: at,
    }).run()
    const f = rt.followups.register({
      ticketId, conversationId: cnv, originTriggerId: triggerId, idempotencyKey: `followup:${triggerId}`,
      accountEmail: 'me@example.com', threadId: 't-vac', anchorMessageId: 'anchor-vac', anchorSentAt: at - 60_000,
      targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单 #42', threadUrl: 'https://mail.google.com/mail/u/0/#all/t-vac',
      dueAt: at + 3_600_000, timezone: 'Asia/Shanghai',
    }).followup
    const recAt = Date.now() + 2 * 3_600_000
    const recReason = '休假回执写明返岗日期，建议返岗次日再跟进。'
    rt.store.db.update(schema.followups).set({ status: 'needs_decision', version: 2, outcomeReason: 'vacation', detail: '休假回执', recommendedDueAt: recAt, recommendedReason: recReason }).where(eq(schema.followups.id, f.id)).run()
    const listed = await (await call('/v1/tickets')).json() as any
    const view = listed.tickets.find((t: any) => t.id === ticketId)
    expect(view.followup).toMatchObject({ status: 'needs_decision', outcomeReason: 'vacation', recommendedDueAt: recAt, recommendedReason: recReason, canReschedule: true })
    // One-click accept = reschedule to the recommended time; recommendation clears after.
    const accepted = await call(`/v1/tickets/${ticketId}/followup/reschedule`, json('POST', { version: 2, dueAt: recAt, timezone: 'Asia/Shanghai' }))
    expect(accepted.status).toBe(200)
    const body = await accepted.json() as any
    expect(body.followup).toMatchObject({ status: 'waiting', dueAt: recAt })
    expect(body.followup.recommendedDueAt).toBeUndefined()
  })

  it('OBS-2: coexisting desktop:root and desktop:browser keys release the whole desktop lock on return', async () => {
    const fakePng = Buffer.from([137, 80, 78, 71])
    const controls: string[] = []
    const desktopInputs: unknown[] = []
    const fakeComp = {
      id: 'obsbox', title: 'OBS 桌面', pluginId: 'test',
      capabilities: { sudo: false, docker: false, sleeps: false, dataDir: '/data', maxExecSeconds: 60, desktop: { display: ':1', width: 1280, height: 800 } },
      status: async () => ({ state: 'ready' as const }),
      wake: async () => ({ state: 'ready' as const }),
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      startDesktop: async () => {},
      desktopControl: async (action: 'takeover' | 'handback') => { controls.push(action) },
    }
    ;(rt.computers as any).list = () => [fakeComp]
    ;(rt.computers as any).ready = async () => {}
    ;(rt.computers as any).ensureDesktop = async () => {}
    ;(rt.computers as any).focusBrowserWindow = async () => {}
    ;(rt.computers as any).desktopBrowserStatus = async () => ({ running: true, title: '登录页', url: 'https://example.com', handoff: rt.computers.hasDesktopHandoff(fakeComp as any) })
    ;(rt.computers as any).desktopScreenshot = async () => fakePng
    ;(rt.computers as any).desktopInput = async (_c: unknown, a: unknown) => { desktopInputs.push(a) }
    ;(rt.computers as any).openDesktopBrowser = async () => ({ running: true, title: 'Opened', url: 'https://example.com/next' })

    const rootKey = 'cloud:obsbox:desktop:root'
    const browserKey = 'cloud:obsbox:desktop:browser'
    expect((await call('/v1/browsers/handoff', json('POST', { key: rootKey }))).status).toBe(200)
    expect((await call('/v1/browsers/handoff', json('POST', { key: browserKey }))).status).toBe(200)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(true)
    // Returning either active key releases the whole desktop lock (no dual-key residue).
    expect((await call('/v1/browsers/return', json('POST', { key: rootKey }))).status).toBe(200)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(false)
    expect(controls).toEqual(['takeover', 'takeover', 'handback'])
    // Model desktop input works again after the whole-desktop release.
    expect((await call('/v1/browsers/input', json('POST', { key: browserKey, mode: 'page', action: { type: 'reload' } }))).status).toBe(409)
    expect(controls).toEqual(['takeover', 'takeover', 'handback'])
    // A fresh handoff on the migrated browser key then goto migrates all desktop keys to one.
    expect((await call('/v1/browsers/handoff', json('POST', { key: rootKey }))).status).toBe(200)
    expect((await call('/v1/browsers/handoff', json('POST', { key: browserKey }))).status).toBe(200)
    const goto = await call('/v1/browsers/input', json('POST', { key: rootKey, mode: 'desktop', action: { type: 'goto', url: 'https://example.com/new' } }))
    expect(goto.status).toBe(200)
    expect(((await goto.json()) as any).key).toBe(browserKey)
    // The retired root key is a no-op; returning the active browser key releases everything.
    expect((await call('/v1/browsers/return', json('POST', { key: rootKey }))).status).toBe(200)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(true)
    expect((await call('/v1/browsers/return', json('POST', { key: browserKey }))).status).toBe(200)
    expect(rt.computers.hasDesktopHandoff(fakeComp as any)).toBe(false)
    void desktopInputs
  })
})

describe('credential vault, secure credential requests & MCP secret migration', () => {
  const lightCall = (token: string) => (path: string, init: RequestInit = {}) => app.request(`${base}${path}`, {
    ...init,
    headers: { host: '127.0.0.1:7420', authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers as object) },
  })

  it('enforces admin RBAC on /v1/credentials* and /v1/credential-requests*, stores secrets only in SecretStore, and audits zero plaintext', async () => {
    const light = rt.auth.issueDeviceSession({ name: 'light', kind: 'web' }, ['chat', 'tasks:read'], {}, 'test').accessToken
    const asLight = lightCall(light)
    expect((await asLight('/v1/credentials')).status).toBe(403)
    expect((await asLight('/v1/credentials', { method: 'POST', body: JSON.stringify({ name: 'X', service: 'x', kind: 'api_key', hosts: ['x.example.com'], secret: 's' }) })).status).toBe(403)

    const secret = 'lin_api_secret_value_abcdef123456'
    const createdRes = await call('/v1/credentials', { method: 'POST', body: JSON.stringify({
      name: 'Linear API', service: 'linear', kind: 'api_key', hosts: ['api.linear.app'], secret,
    }) })
    expect(createdRes.status).toBe(201)
    const created = await createdRes.json() as any
    expect(created.credential).toMatchObject({ name: 'Linear API', policy: 'ask', secretHint: '••••3456', hasSecret: true })
    expect(JSON.stringify(created)).not.toContain(secret)
    const id = created.credential.id
    expect(rt.secrets.get(`credential:${id}:secret`)).toBe(secret)
    expect(JSON.stringify(rt.store.db.select().from(schema.credentials).all())).not.toContain(secret)

    // Login credentials always show the full mask and default to ask.
    const loginRes = await call('/v1/credentials', { method: 'POST', body: JSON.stringify({
      name: 'Acme Admin', service: 'acme', kind: 'login', account: 'admin@acme.internal', hosts: ['admin.acme.internal'], secret: 'hunter2-long-password',
    }) })
    expect(loginRes.status).toBe(201)
    expect((await loginRes.json() as any).credential).toMatchObject({ kind: 'login', policy: 'ask', secretHint: '••••••' })

    // Changing hosts without re-entering the secret is rejected.
    expect((await call(`/v1/credentials/${id}`, { method: 'PATCH', body: JSON.stringify({ hosts: ['evil.example.com'] }) })).status).toBe(400)
    // Re-entering the secret with policy always creates a standing allow bound to the hosts.
    const patched = await call(`/v1/credentials/${id}`, { method: 'PATCH', body: JSON.stringify({
      hosts: ['api.linear.app'], secret: 'lin_rotated_secret_999999', policy: 'always',
    }) })
    expect(patched.status).toBe(200)
    expect((await patched.json() as any).credential.policy).toBe('always')
    expect(rt.vault.isAlwaysAllowed(id, 'api.linear.app')).toBe(true)
    // Changing hosts/account without explicitly keeping always falls back to ask and revokes the old allow.
    const reset = await call(`/v1/credentials/${id}`, { method: 'PATCH', body: JSON.stringify({
      hosts: ['api.linear.app'], account: 'rotated-account', secret: 'lin_rotated_secret_999999',
    }) })
    expect(reset.status).toBe(200)
    expect((await reset.json() as any).credential.policy).toBe('ask')
    expect(rt.vault.isAlwaysAllowed(id)).toBe(false)

    const audit = await (await call('/v1/audit')).json() as any
    expect(JSON.stringify(audit)).not.toContain(secret)
    expect(JSON.stringify(audit)).not.toContain('lin_rotated_secret_999999')

    // Delete cleans the SecretStore slot.
    expect((await call(`/v1/credentials/${id}`, { method: 'DELETE' })).status).toBe(204)
    expect(rt.secrets.get(`credential:${id}:secret`)).toBeUndefined()
  })

  it('submits/cancels credential requests atomically and wakes the waiting Worker with a zero-secret event', async () => {
    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '帮我读 Linear')
    const ticket = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '读取 Linear' })
    rt.agents.discardPending(ticket.sessionId)
    rt.agents.cancel(ticket.sessionId)
    const request = rt.vault.createRequest({
      conversationId: cnv, ticketId: ticket.id, sessionId: ticket.sessionId, title: 'Linear API', reason: '需要访问 Linear',
      target: { type: 'vault', kind: 'api_key', name: 'Linear API', service: 'linear', hosts: ['api.linear.app'] },
    })
    const secret = 'lin_api_secret_value_abcdef123456'
    const res = await call(`/v1/credential-requests/${request.id}/submit`, { method: 'POST', body: JSON.stringify({ secret }) })
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.request).toMatchObject({ id: request.id, status: 'submitted', grantScope: 'once', canSubmit: false })
    expect(body.credential).toMatchObject({ policy: 'ask' })
    expect(JSON.stringify(body)).not.toContain(secret)
    expect((await call(`/v1/credential-requests/${request.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: 'again' }) })).status).toBe(409)

    const inbox = rt.store.sqlite.prepare('SELECT payload, human, wake FROM session_inbox WHERE session_id = ?').all(ticket.sessionId) as { payload: string; human: number; wake: number }[]
    const ready = inbox.find(row => String(row.payload).includes('credential_ready'))
    expect(ready).toBeTruthy()
    expect(ready).toMatchObject({ human: 1, wake: 1 })
    expect(String(ready!.payload)).not.toContain(secret)
    expect(String(ready!.payload)).toContain(request.id)

    const request2 = rt.vault.createRequest({
      conversationId: cnv, ticketId: ticket.id, sessionId: ticket.sessionId, title: 'Notion API', reason: '需要访问 Notion',
      target: { type: 'vault', kind: 'api_key', name: 'Notion API', service: 'notion', hosts: ['api.notion.com'] },
    })
    const cancelled = await call(`/v1/credential-requests/${request2.id}/cancel`, { method: 'POST', body: JSON.stringify({ reason: '不需要了' }) })
    expect(cancelled.status).toBe(200)
    expect((await cancelled.json() as any).request).toMatchObject({ status: 'cancelled' })
    expect((await call(`/v1/credential-requests/${request2.id}/cancel`, { method: 'POST', body: '{}' })).status).toBe(409)
    const inboxAfter = rt.store.sqlite.prepare('SELECT payload FROM session_inbox WHERE session_id = ?').all(ticket.sessionId) as { payload: string }[]
    expect(inboxAfter.some(row => String(row.payload).includes('credential_cancelled'))).toBe(true)
  })

  it('serves redacted read-only credential cards to non-admin devices and passes credentialUse on approvals', async () => {
    const cnv = rt.engine.mainConversation()
    const request = rt.vault.createRequest({
      conversationId: cnv, ticketId: null, sessionId: null, title: 'Stripe Key', reason: '需要 Stripe', accountPreset: 'billing@acme.internal',
      target: { type: 'vault', kind: 'api_key', name: 'Stripe Key', service: 'stripe', hosts: ['api.stripe.com'] },
    })
    rt.store.db.insert(schema.messages).values({
      id: 'msg_cred', conversationId: cnv, role: 'assistant', content: '请在卡片里填写', meta: { credentialRequestId: request.id }, createdAt: Date.now(),
    }).run()
    const light = rt.auth.issueDeviceSession({ name: 'light', kind: 'web' }, ['chat', 'tasks:read'], {}, 'test').accessToken
    const asLight = lightCall(light)
    const adminMsg = await (await call('/v1/messages/msg_cred')).json() as any
    expect(adminMsg.message.credentialRequest).toMatchObject({ id: request.id, canSubmit: true, accountPreset: 'billing@acme.internal' })
    const lightMsg = await (await asLight('/v1/messages/msg_cred')).json() as any
    expect(lightMsg.message.credentialRequest).toMatchObject({ id: request.id, canSubmit: false, accountPreset: null, decidedBy: null })
    expect(JSON.stringify(lightMsg)).not.toContain('billing@acme.internal')

    const now = Date.now()
    const trig = rt.engine.receiveMessage(cnv, '使用 Stripe 凭据')
    const ticket = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '使用 Stripe 凭据' })
    rt.agents.discardPending(ticket.sessionId)
    rt.agents.cancel(ticket.sessionId)
    rt.store.db.insert(schema.approvals).values([
      { id: 'apv_cred_use', ticketId: ticket.id, sessionId: ticket.sessionId, tool: 'credential_fetch', risk: 'external', reason: '使用凭据', status: 'pending', createdAt: now,
        input: { command: 'GET https://api.stripe.com/v1', credentialUse: true, credentialId: 'crd_use', host: 'api.stripe.com' } },
      { id: 'apv_cred_write', ticketId: ticket.id, sessionId: ticket.sessionId, tool: 'credential_fetch', risk: 'external', reason: '写请求', status: 'pending', createdAt: now,
        input: { command: 'POST https://api.stripe.com/v1', credentialWrite: true, credentialId: 'crd_write', host: 'api.stripe.com' } },
    ]).run()
    const approvals = await (await call('/v1/approvals')).json() as any
    const use = approvals.approvals.find((a: any) => a.id === 'apv_cred_use')
    const write = approvals.approvals.find((a: any) => a.id === 'apv_cred_write')
    expect(use).toMatchObject({ credentialUse: true, standing: true })
    expect(write).toMatchObject({ credentialUse: true, standing: false })
  })

  it('migrates legacy plaintext MCP secrets at startup and keeps GET/PUT responses masked', async () => {
    // Startup migration of legacy plaintext values in KV.
    kvSet(rt.store, 'settings:mcp', [{
      name: 'legacy', enabled: false, transport: 'http', url: 'https://legacy.example.com/mcp',
      headers: { Authorization: 'Bearer legacy-secret-token' },
      env: { NOTION_API_KEY: 'ntn_legacy_plain_secret', CALC_USER: 'alice', CALC_HOME: '${HOME}' },
      roles: ['worker'], review: false,
    }])
    await rt.close()
    rt = await createRuntime(resolveConfig({ port: 7420 }), { lock: false })
    const migrated = kvGet<any[]>(rt.store, 'settings:mcp')!
    expect(migrated[0].headers.Authorization).toBe('••••••')
    expect(migrated[0].env.NOTION_API_KEY).toBe('••••••')
    expect(migrated[0].env.CALC_USER).toBe('alice')
    expect(migrated[0].env.CALC_HOME).toBe('${HOME}')
    expect(rt.secrets.get('mcp:legacy:header:Authorization')).toBe('Bearer legacy-secret-token')
    expect(rt.secrets.get('mcp:legacy:env:NOTION_API_KEY')).toBe('ntn_legacy_plain_secret')
    const dump = JSON.stringify(rt.store.sqlite.prepare('SELECT key, value FROM kv').all())
    expect(dump).not.toContain('legacy-secret-token')
    expect(dump).not.toContain('ntn_legacy_plain_secret')

    app = createApp(rt, LOCAL_KEY)
    const secret = 'Bearer secret-mcp-token-123'
    const server = { name: 'linear', enabled: false, transport: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: secret }, roles: ['worker'], review: true }
    const put = await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([server]) })
    expect(put.status).toBe(200)
    const putBody = await put.json() as any
    expect(JSON.stringify(putBody)).not.toContain('secret-mcp-token-123')
    expect(putBody.servers[0].headers.Authorization).toBe('••••••')
    expect(JSON.stringify(kvGet<any[]>(rt.store, 'settings:mcp'))).not.toContain('secret-mcp-token-123')
    expect(rt.secrets.get('mcp:linear:header:Authorization')).toBe(secret)

    const get = await (await call('/v1/settings/mcp')).json() as any
    expect(get.servers[0].headers.Authorization).toBe('••••••')
    // Submitting the mask keeps the stored secret.
    const keep = await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{ ...server, headers: { Authorization: '••••••' } }]) })
    expect(keep.status).toBe(200)
    expect(rt.secrets.get('mcp:linear:header:Authorization')).toBe(secret)
    // Changing the HTTP hostname while reusing a masked sensitive header is rejected.
    const cross = await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{ ...server, url: 'https://evil.example.com/mcp', headers: { Authorization: '••••••' } }]) })
    expect(cross.status).toBe(400)
    expect((await cross.json() as any).error.code).toBe('invalid')
    // Removing the server cleans its SecretStore entries.
    const replaced = await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{
      name: 'calc', enabled: false, transport: 'stdio', command: 'node', env: { CALC_USER: 'alice', NOTION_API_KEY: '${NOTION_TOKEN}', EXTRA_TOKEN: '${EXTRA_TOKEN}' }, roles: ['worker'], review: false,
    }]) })
    expect(replaced.status).toBe(200)
    expect(rt.secrets.get('mcp:linear:header:Authorization')).toBeUndefined()
    expect(kvGet<any[]>(rt.store, 'settings:mcp')!.find(s => s.name === 'calc').env).toEqual({ CALC_USER: 'alice', NOTION_API_KEY: '${NOTION_TOKEN}', EXTRA_TOKEN: '${EXTRA_TOKEN}' })

    // A credential input card fills an MCP env secret into the SecretStore and marks the KV slot masked.
    const mcpRequest = rt.vault.createRequest({
      conversationId: rt.engine.mainConversation(), ticketId: null, sessionId: null, title: 'MCP Token', reason: 'MCP 需要密钥',
      target: { type: 'mcp', serverName: 'calc', slot: 'env', key: 'EXTRA_TOKEN' },
    })
    const filled = await call(`/v1/credential-requests/${mcpRequest.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: 'mcp-filled-secret-123' }) })
    expect(filled.status).toBe(200)
    expect(rt.secrets.get('mcp:calc:env:EXTRA_TOKEN')).toBe('mcp-filled-secret-123')
    expect(kvGet<any[]>(rt.store, 'settings:mcp')!.find(s => s.name === 'calc').env.EXTRA_TOKEN).toBe('••••••')
  })

  it('exports credentials metadata without secrets or secret_ref and includes credentials.v1 in /v1/hello', async () => {
    const hello = await (await call('/v1/hello')).json() as any
    expect(hello.features).toContain('credentials.v1')
    const secret = 'sk-export-secret-value-123456'
    await call('/v1/credentials', { method: 'POST', body: JSON.stringify({ name: 'Export API', service: 'export', kind: 'api_key', hosts: ['api.export.example'], secret }) })
    await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{ name: 'mcp1', enabled: false, transport: 'stdio', command: 'node', env: { EXPORT_TOKEN: 'mcp-export-plain-token' }, roles: ['worker'], review: false }]) })
    const exp = await (await call('/v1/export')).json() as any
    const serialized = JSON.stringify(exp)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('mcp-export-plain-token')
    expect(serialized).not.toContain('secret_ref')
    expect(serialized).not.toContain('secretRef')
    expect(exp.credentials).toHaveLength(1)
    expect(exp.credentials[0]).toMatchObject({ name: 'Export API' })
  })
})

describe('ACM-S2 rework: hot reload for source/plugin credential cards and MCP origin pinning', () => {
  it('hot-reloads an enabled source and an enabled plugin after a credential request submit without storing plaintext in KV', async () => {
    const cnv = rt.engine.mainConversation()
    const sourceStarts: string[] = []
    rt.sources.register({
      id: 'hotsrc', title: 'Hot Source', description: 'test source',
      schema: z.object({ token: z.string().default('') }),
      fields: [{ key: 'token', type: 'secret', label: 'Token' }],
      start: ctx => { sourceStarts.push(String(ctx.config.token)); return () => {} },
    })
    await rt.sources.save('hotsrc', { enabled: true, config: { token: 'initial-source-token' } })
    expect(sourceStarts).toEqual(['initial-source-token'])

    const sourceRequest = rt.vault.createRequest({
      conversationId: cnv, ticketId: null, sessionId: null, title: 'Source Token', reason: '来源需要密钥',
      target: { type: 'source', sourceId: 'hotsrc', sourceTitle: 'Hot Source', fieldKey: 'token', fieldLabel: 'Token' },
    })
    const sourceSecret = 'rotated-source-secret-123'
    const sourceSubmit = await call(`/v1/credential-requests/${sourceRequest.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: sourceSecret }) })
    expect(sourceSubmit.status).toBe(200)
    expect(sourceStarts).toEqual(['initial-source-token', sourceSecret])
    expect(rt.secrets.get('source:hotsrc:token')).toBe(sourceSecret)
    expect((rt.sources.settings('hotsrc').config as Record<string, unknown>).token).toBe(sourceSecret)
    expect(JSON.stringify(kvGet(rt.store, 'source:hotsrc'))).not.toContain(sourceSecret)
    expect(JSON.stringify(await sourceSubmit.json())).not.toContain(sourceSecret)

    // A disabled source is not restarted by the card submit.
    const coldStarts: string[] = []
    rt.sources.register({
      id: 'coldsrc', title: 'Cold Source', description: 'test source',
      schema: z.object({ token: z.string().default('') }),
      fields: [{ key: 'token', type: 'secret', label: 'Token' }],
      start: ctx => { coldStarts.push(String(ctx.config.token)); return () => {} },
    })
    await rt.sources.save('coldsrc', { enabled: false, config: { token: 'cold-initial' } })
    const coldRequest = rt.vault.createRequest({
      conversationId: cnv, ticketId: null, sessionId: null, title: 'Cold Token', reason: '来源需要密钥',
      target: { type: 'source', sourceId: 'coldsrc', sourceTitle: 'Cold Source', fieldKey: 'token', fieldLabel: 'Token' },
    })
    expect((await call(`/v1/credential-requests/${coldRequest.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: 'cold-secret-456' }) })).status).toBe(200)
    expect(coldStarts).toEqual([])
    expect(rt.secrets.get('source:coldsrc:token')).toBe('cold-secret-456')

    // Plugin: a masked re-save keeps the submitted secret, notifies onChange and updates the sandbox settings.
    const pluginDir = join(rt.config.home, 'plugins', 'hotplug')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({
      name: 'hotplug',
      nuonuo: { plugin: './index.mjs', settings: [{ key: 'token', label: 'Token', type: 'secret' }, { key: 'mode', label: 'Mode', type: 'select', options: ['a', 'b'] }] },
    }))
    writeFileSync(join(pluginDir, 'index.mjs'), `export default { id: 'hotplug', windowCalls: { peek: ctx => ctx.settings.get('token') } }`)
    let changes = 0
    const previousOnChange = rt.plugins.onChange
    rt.plugins.onChange = () => { changes++; previousOnChange?.() }
    await rt.plugins.setEnabled('hotplug', true)
    const beforeChanges = changes
    const pluginRequest = rt.vault.createRequest({
      conversationId: cnv, ticketId: null, sessionId: null, title: 'Plugin Token', reason: '插件需要密钥',
      target: { type: 'plugin', pluginId: 'hotplug', pluginName: 'Hotplug', fieldKey: 'token', fieldLabel: 'Token' },
    })
    const pluginSecret = 'plugin-hot-secret-789'
    const pluginSubmit = await call(`/v1/credential-requests/${pluginRequest.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: pluginSecret }) })
    expect(pluginSubmit.status).toBe(200)
    expect(changes).toBeGreaterThan(beforeChanges)
    expect(rt.secrets.get('plugin:hotplug:setting:token')).toBe(pluginSecret)
    expect(rt.plugins.settingsOf('hotplug').values.token).toBe('••••••')
    expect(await rt.plugins.windowCall('hotplug', 'peek', null)).toBe(pluginSecret)
    expect(JSON.stringify(kvGet(rt.store, 'plugin:hotplug:settings'))).not.toContain(pluginSecret)
    expect(JSON.stringify(await pluginSubmit.json())).not.toContain(pluginSecret)
  })

  it('validates source/plugin/mcp credential targets server-side at create and submit, filling labels from config', async () => {
    const cnv = rt.engine.mainConversation()
    rt.sources.register({
      id: 'validsrc', title: 'Valid Source', description: 'test source',
      schema: z.object({ token: z.string().default(''), name: z.string().default('') }),
      fields: [{ key: 'token', type: 'secret', label: 'Token' }, { key: 'name', type: 'text', label: 'Name' }],
      start: () => () => {},
    })
    rt.sources.register({
      id: 'deletesrc', title: 'Delete Source', description: 'test source',
      schema: z.object({ token: z.string().default('') }),
      fields: [{ key: 'token', type: 'secret', label: 'Token' }],
      start: () => () => {},
    })
    const pluginDir = join(rt.config.home, 'plugins', 'validplug')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({
      name: 'validplug',
      nuonuo: { plugin: './index.mjs', settings: [{ key: 'token', label: 'Plugin Token', type: 'secret' }, { key: 'mode', label: 'Mode', type: 'text' }] },
    }))
    writeFileSync(join(pluginDir, 'index.mjs'), `export default { id: 'validplug' }`)
    expect((await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{
      name: 'valmcp', enabled: false, transport: 'stdio', command: 'node',
      env: { MCP_TOKEN: '${MCP_TOKEN}', PLAIN_VALUE: 'x' }, roles: ['worker'], review: false,
    }]) })).status).toBe(200)

    const mk = (target: unknown) => rt.vault.createRequest({ conversationId: cnv, ticketId: null, sessionId: null, title: 'T', reason: 'R', target })
    // Unknown services, non-secret fields, transport/slot mismatches and arbitrary MCP keys are all rejected.
    expect(() => mk({ type: 'source', sourceId: 'nope', sourceTitle: 'X', fieldKey: 'token', fieldLabel: 'X' })).toThrow(/没有可填写的密钥字段/)
    expect(() => mk({ type: 'source', sourceId: 'validsrc', sourceTitle: 'X', fieldKey: 'name', fieldLabel: 'X' })).toThrow(/没有可填写的密钥字段/)
    expect(() => mk({ type: 'plugin', pluginId: 'nope', pluginName: 'X', fieldKey: 'token', fieldLabel: 'X' })).toThrow(/没有可填写的密钥字段/)
    expect(() => mk({ type: 'plugin', pluginId: 'validplug', pluginName: 'X', fieldKey: 'mode', fieldLabel: 'X' })).toThrow(/没有可填写的密钥字段/)
    expect(() => mk({ type: 'mcp', serverName: 'nope', slot: 'env', key: 'MCP_TOKEN' })).toThrow(/没有可填写的/)
    expect(() => mk({ type: 'mcp', serverName: 'valmcp', slot: 'env', key: 'ARBITRARY_TOKEN' })).toThrow(/没有可填写的/)
    expect(() => mk({ type: 'mcp', serverName: 'valmcp', slot: 'env', key: 'PLAIN_VALUE' })).toThrow(/没有可填写的/)
    expect(() => mk({ type: 'mcp', serverName: 'valmcp', slot: 'header', key: 'MCP_TOKEN' })).toThrow(/没有可填写的/)
    expect(rt.store.db.select().from(schema.credentialRequests).all()).toEqual([])

    // Labels stored on the request come from server configuration, never from worker-supplied text.
    const sourceReq = mk({ type: 'source', sourceId: 'validsrc', sourceTitle: 'Spoofed', fieldKey: 'token', fieldLabel: 'Spoofed Label' })
    expect(sourceReq.target).toMatchObject({ type: 'source', sourceId: 'validsrc', sourceTitle: 'Valid Source', fieldKey: 'token', fieldLabel: 'Token' })
    const pluginReq = mk({ type: 'plugin', pluginId: 'validplug', pluginName: 'Spoofed', fieldKey: 'token', fieldLabel: 'Spoofed Label' })
    expect(pluginReq.target).toMatchObject({ type: 'plugin', pluginId: 'validplug', pluginName: 'validplug', fieldKey: 'token', fieldLabel: 'Plugin Token' })
    const mcpReq = mk({ type: 'mcp', serverName: 'valmcp', slot: 'env', key: 'MCP_TOKEN' })

    expect((await call(`/v1/credential-requests/${sourceReq.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: 'valid-source-secret-1' }) })).status).toBe(200)
    expect(rt.secrets.get('source:validsrc:token')).toBe('valid-source-secret-1')
    expect((await call(`/v1/credential-requests/${pluginReq.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: 'valid-plugin-secret-2' }) })).status).toBe(200)
    expect(rt.secrets.get('plugin:validplug:setting:token')).toBe('valid-plugin-secret-2')
    expect((await call(`/v1/credential-requests/${mcpReq.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: 'valid-mcp-secret-3' }) })).status).toBe(200)
    expect(rt.secrets.get('mcp:valmcp:env:MCP_TOKEN')).toBe('valid-mcp-secret-3')

    // Removing the source or MCP server after the card is created makes submit fail before any secret is written.
    const goneSource = mk({ type: 'source', sourceId: 'deletesrc', sourceTitle: 'X', fieldKey: 'token', fieldLabel: 'X' })
    await rt.sources.unregister('deletesrc')
    const goneSourceSubmit = await call(`/v1/credential-requests/${goneSource.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: 'deleted-source-secret-4' }) })
    expect(goneSourceSubmit.status).toBe(404)
    expect((await goneSourceSubmit.json() as any).error.code).toBe('missing')
    expect(rt.secrets.get('source:deletesrc:token')).toBeUndefined()
    expect(rt.vault.request(goneSource.id)!.status).toBe('pending')

    const goneMcp = mk({ type: 'mcp', serverName: 'valmcp', slot: 'env', key: 'MCP_TOKEN' })
    expect((await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([]) })).status).toBe(200)
    const goneMcpSubmit = await call(`/v1/credential-requests/${goneMcp.id}/submit`, { method: 'POST', body: JSON.stringify({ secret: 'deleted-mcp-secret-5' }) })
    expect(goneMcpSubmit.status).toBe(404)
    expect(rt.secrets.get('mcp:valmcp:env:MCP_TOKEN')).toBeUndefined()
  })

  it('pins masked HTTP MCP headers to the full origin (blocks downgrade, port/host change and stdio to http)', async () => {
    const secret = 'Bearer origin-secret-token'
    const server = { name: 'originmcp', enabled: false, transport: 'http', url: 'https://mcp.origin.example/mcp', headers: { Authorization: secret }, roles: ['worker'], review: false }
    expect((await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([server]) })).status).toBe(200)
    expect(rt.secrets.get('mcp:originmcp:header:Authorization')).toBe(secret)

    // Same origin, different path: the mask may be reused.
    const sameOrigin = await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{ ...server, url: 'https://mcp.origin.example/v2', headers: { Authorization: '••••••' } }]) })
    expect(sameOrigin.status).toBe(200)
    expect(rt.secrets.get('mcp:originmcp:header:Authorization')).toBe(secret)

    // https -> http downgrade, port change and host change are all refused.
    const downgrade = await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{ ...server, url: 'http://mcp.origin.example/mcp', headers: { Authorization: '••••••' } }]) })
    expect(downgrade.status).toBe(400)
    expect((await downgrade.json() as any).error.code).toBe('invalid')
    expect((await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{ ...server, url: 'https://mcp.origin.example:8443/mcp', headers: { Authorization: '••••••' } }]) })).status).toBe(400)
    expect((await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{ ...server, url: 'https://other.origin.example/mcp', headers: { Authorization: '••••••' } }]) })).status).toBe(400)
    // Missing URL on an HTTP server cannot reuse a masked sensitive header either.
    const { url: _omitUrl, ...noUrl } = server
    expect((await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{ ...noUrl, headers: { Authorization: '••••••' } }]) })).status).toBe(400)
    expect(rt.secrets.get('mcp:originmcp:header:Authorization')).toBe(secret)

    // A stdio server's stored header secret cannot be carried over to an HTTP server.
    const stdioSecret = 'Bearer stdio-secret-token'
    const stdioServer = { name: 'stmcp', enabled: false, transport: 'stdio', command: 'node', headers: { Authorization: stdioSecret }, roles: ['worker'], review: false }
    expect((await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([stdioServer]) })).status).toBe(200)
    expect(rt.secrets.get('mcp:stmcp:header:Authorization')).toBe(stdioSecret)
    const stdioToHttp = await call('/v1/settings/mcp', { method: 'PUT', body: JSON.stringify([{
      name: 'stmcp', enabled: false, transport: 'http', url: 'https://mcp.stdio.example/mcp', headers: { Authorization: '••••••' }, roles: ['worker'], review: false,
    }]) })
    expect(stdioToHttp.status).toBe(400)
    expect((await stdioToHttp.json() as any).error.code).toBe('invalid')
    expect(rt.secrets.get('mcp:stmcp:header:Authorization')).toBe(stdioSecret)
  })
})


describe('AC-01/02/03/06/07/08 credential & ordinary surface secret boundary (synthetic)', () => {
  const postJson = (method: string, b: unknown) => ({ method, body: JSON.stringify(b) })

  const sensitiveSurface = (surfaceId: string, status: 'pending' | 'submitted' = 'submitted') => ({
    version: '1.0', surfaceId, catalogId: 'https://nuonuo.ai/catalogs/core/v1/catalog.json', root: 'root', interactive: true, status,
    components: [
      { id: 'root', component: 'Card', title: '连接 Linear', children: ['username', 'apiKey', 'actions'] },
      { id: 'username', component: 'TextField', bind: '@username', label: '用户名' },
      { id: 'apiKey', component: 'TextField', bind: '@apiKey', label: 'API Key' },
      { id: 'actions', component: 'ActionBar', actions: [{ id: 'save', label: '保存', style: 'primary' }] },
    ],
    dataModel: { username: 'alice', apiKey: 'sk-synth-9999' },
    resolution: {
      actionId: 'save', label: '保存',
      values: { '@username': 'alice', '@apiKey': 'sk-synth-9999' },
      summary: '提交（用户名: alice · API Key: sk-synth-9999）', at: 1000,
    },
  })

  function seedLegacy() {
    const at = Date.now() - 10_000
    const cnvId = newId('cnv')
    const threadId = `webchat:${cnvId}`
    const sessionId = newId('ses')
    const ticketId = newId('tkt')
    const messageId = newId('msg')
    const credentialMessageId = newId('msg')
    const requestId = newId('crq')
    const triggerId = newId('trg')
    const surface = sensitiveSurface('srf_legacy_9999')
    rt.store.db.insert(schema.conversations).values({ id: cnvId, title: '合成历史', createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: cnvId, meta: {}, createdAt: at }).run()
    rt.store.db.insert(schema.messages).values({
      id: messageId, conversationId: cnvId, role: 'assistant', content: '请填写 Linear 信息', meta: { surface }, createdAt: at,
    }).run()
    rt.store.db.insert(schema.messages).values({
      id: credentialMessageId, conversationId: cnvId, role: 'assistant', content: '请在卡片里填写', meta: { credentialRequestId: requestId }, createdAt: at + 1,
    }).run()
    rt.store.db.insert(schema.tickets).values({
      id: ticketId, name: 'legacy', title: '旧任务', note: null, threadId, origin: { triggerIds: [triggerId] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [triggerId], at },
      directory: mkdtempSync(join(tmpdir(), 'sa-synth-ws-')), sessionId,
      latestReport: { status: 'waiting', summary: '等待', humanAction: { question: '填写', surface } },
      attention: { kind: 'question', question: '填写', at, surface },
      ended: null, createdAt: at, updatedAt: at,
    }).run()
    rt.store.db.insert(schema.credentialRequests).values({
      id: requestId, conversationId: cnvId, ticketId, sessionId, title: 'Linear API Key', reason: '调用 API',
      target: { type: 'vault', kind: 'api_key', name: 'Linear', service: 'linear', hosts: ['api.linear.app'] },
      accountPreset: 'alice', status: 'submitted', grantScope: 'once', credentialId: null,
      resolvedSummary: 'Linear API · alice · ••••9999 · 仅本次', decidedBy: 'owner', createdAt: at, resolvedAt: at,
    }).run()
    rt.store.db.insert(schema.reports).values({
      ticketId, assignmentId: null, status: 'waiting', summary: '等待',
      humanAction: { question: '填写', surface }, at,
    }).run()
    const triggerText = [
      '提交（用户名: alice · API Key: sk-synth-9999）',
      `<surface_action surface_id="srf_legacy_9999" action_id="save" label="保存">${JSON.stringify({ '@username': 'alice', '@apiKey': 'sk-synth-9999' })}</surface_action>`,
    ].join('\n')
    rt.store.db.insert(schema.triggers).values({
      id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: triggerText,
      meta: { surfaceId: 'srf_legacy_9999', actionId: 'save', values: { '@username': 'alice', '@apiKey': 'sk-synth-9999' } },
      disposition: {}, at,
    }).run()
    rt.store.db.insert(schema.sessions).values({
      id: sessionId, role: 'worker', modelRole: 'worker', ticketId, state: 'idle', meta: {}, createdAt: at, updatedAt: at,
    }).run()
    rt.store.db.insert(schema.sessionEvents).values({
      sessionId, kind: 'message', payload: { role: 'user', content: triggerText }, at,
    }).run()
    return { cnvId, threadId, sessionId, ticketId, messageId, credentialMessageId, requestId, triggerId }
  }

  it('rejects legacy sensitive surface submission over HTTP with 400, zero writes and no echoed secret', async () => {
    const at = Date.now()
    const cnvId = newId('cnv')
    const messageId = newId('msg')
    const surface = { ...sensitiveSurface('srf_legacy_pending_7777', 'pending'), dataModel: { username: '', apiKey: '' }, resolution: undefined }
    rt.store.db.insert(schema.conversations).values({ id: cnvId, title: '合成', createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.messages).values({
      id: messageId, conversationId: cnvId, role: 'assistant', content: '请填写', meta: { surface }, createdAt: at,
    }).run()
    const count = () => ({
      triggers: rt.store.db.select().from(schema.triggers).all().length,
      messages: rt.store.db.select().from(schema.messages).all().length,
      tickets: rt.store.db.select().from(schema.tickets).all().length,
      inbox: rt.store.db.select().from(schema.sessionInbox).all().length,
    })
    const before = count()
    const res = await call('/v1/surfaces/srf_legacy_pending_7777/action', postJson('POST', {
      actionId: 'save', values: { username: 'alice', apiKey: 'sk-synth-7777' },
    }))
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).not.toContain('sk-synth-7777')
    expect(text).not.toContain('alice')
    expect(count()).toEqual(before)
    expect(JSON.stringify(rt.store.db.select().from(schema.triggers).all())).not.toContain('sk-synth-7777')
    expect(JSON.stringify(rt.store.db.select().from(schema.sessionInbox).all())).not.toContain('sk-synth-7777')
  })

  it('projects legacy sensitive surfaces, credential requests, triggers, transcripts and exports without clearing the database', async () => {
    const seeded = seedLegacy()
    // Raw DB still holds the historical rows (no destructive rewrite).
    expect(JSON.stringify(rt.store.db.select().from(schema.messages).all())).toContain('sk-synth-9999')
    expect(rt.store.db.select().from(schema.triggers).all().find(t => t.id === seeded.triggerId)!.text).toContain('sk-synth-9999')

    const messagesRes = await call(`/v1/conversations/${seeded.cnvId}/messages`)
    expect(messagesRes.status).toBe(200)
    const messagesText = await messagesRes.text()
    expect(messagesText).not.toContain('sk-synth-9999')
    expect(messagesText).not.toContain('••••9999')
    expect(messagesText).toContain('alice')
    const messages = JSON.parse(messagesText).messages as any[]
    const legacyMsg = messages.find(m => m.id === seeded.messageId)
    expect(legacyMsg.surface.dataModel.apiKey).toBe('')
    expect(legacyMsg.surface.dataModel.username).toBe('alice')
    expect(legacyMsg.surface.resolution.values['@apiKey']).toBe('')
    expect(legacyMsg.surface.resolution.values['@username']).toBe('alice')
    expect(legacyMsg.surface.resolution.summary).toBe('提交（用户名: alice · API Key: [REDACTED]）')
    const credentialMsg = messages.find(m => m.id === seeded.credentialMessageId)
    expect(credentialMsg.credentialRequest).toMatchObject({ resolvedSummary: '已安全保存', accountPreset: null, canSubmit: false })

    const single = await (await call(`/v1/messages/${seeded.messageId}`)).text()
    expect(single).not.toContain('sk-synth-9999')

    const ticketText = await (await call(`/v1/tickets/${seeded.ticketId}`)).text()
    expect(ticketText).not.toContain('sk-synth-9999')
    expect(ticketText).not.toContain('••••9999')
    const ticket = JSON.parse(ticketText)
    expect(ticket.ticket.attention.surface.resolution.values['@username']).toBe('alice')
    expect(ticket.reports[0].humanAction.surface.resolution.values['@apiKey']).toBe('')
    expect(ticket.transcript.find((i: any) => i.kind === 'input').text).not.toContain('sk-synth-9999')

    // Direct transcript helper too.
    expect(JSON.stringify(transcript(rt.agents, seeded.sessionId, { store: rt.store, recentLimit: 50 }))).not.toContain('sk-synth-9999')

    // Recall resolvers: trigger / conversation / thread / ticket.
    for (const ref of [seeded.triggerId, seeded.cnvId, seeded.threadId, seeded.ticketId, seeded.sessionId]) {
      const recalled = rt.agents.recall(ref)
      expect(recalled).not.toContain('sk-synth-9999')
    }
    expect(rt.agents.recall(seeded.triggerId)).toContain('alice')

    // Export: no secrets, submitted credential summary normalized.
    const exported = JSON.stringify(exportAll(rt.store, {}))
    expect(exported).not.toContain('sk-synth-9999')
    expect(exported).not.toContain('••••9999')
    const exportedData = exportAll(rt.store, {}) as any
    const exportedRequest = exportedData.credential_requests.find((r: any) => r.id === seeded.requestId)
    expect(exportedRequest.resolved_summary).toBe('已安全保存')
    expect(exportedRequest.account_preset).toBeNull()
    expect(exportedData.messages.find((m: any) => m.id === seeded.messageId).meta).not.toContain('sk-synth-9999')
    expect(exportedData.messages.find((m: any) => m.id === seeded.messageId).meta).toContain('alice')

    // SSE message.updated frame projection.
    const snap = await (await call('/v1/state')).json() as any
    const ctrl = new AbortController()
    rt.bus.emit({ type: 'message.updated', conversationId: seeded.cnvId, messageId: seeded.messageId })
    const sse = await app.request(`${base}/v1/events`, {
      signal: ctrl.signal,
      headers: { host: '127.0.0.1:7420', authorization: `Bearer ${accessToken}`, 'last-event-id': snap.cursor },
    })
    expect(sse.status).toBe(200)
    const reader = sse.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let frames = ''
    const timer = setTimeout(() => ctrl.abort(), 2_000)
    try {
      while (!frames.includes('event: ready')) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n')
        frames += buf
        buf = ''
      }
    } finally {
      clearTimeout(timer)
      ctrl.abort()
      await reader.cancel().catch(() => {})
    }
    expect(frames).toContain('message.updated')
    expect(frames).not.toContain('sk-synth-9999')
  })

  it('keeps secrets out of the real router model prompt (recent context) while preserving username metadata', async () => {
    const seeded = seedLegacy()
    const prompts: string[] = []
    const script = (opts: any) => {
      prompts.push(JSON.stringify(opts.prompt))
      if (systemText(opts).includes("You are the owner's personal assistant")) {
        const last = opts.prompt.at(-1)
        if (last?.role === 'tool') return { text: 'done' }
        return { calls: [{ name: 'reply', input: { conversation_id: seeded.cnvId, text: '你好。' } }] }
      }
      return { text: 'ok' }
    }
    const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
    const hub = new ModelHub(rt.store, rt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    rt.hub = hub
    ;(rt.agents as any).hub = hub
    ;(rt.engine as any).runtime = rt.agents

    rt.engine.receiveMessage(seeded.cnvId, '你好')
    for (let i = 0; i < 10; i++) { await new Promise(r => setTimeout(r, 30)); await rt.agents.idle() }
    const promptText = prompts.join('\n')
    expect(prompts.length).toBeGreaterThan(0)
    expect(promptText).not.toContain('sk-synth-9999')
    expect(promptText).not.toContain('••••9999')
    expect(promptText).toContain('secret_redacted=true')
    expect(promptText).toContain('alice')
    expect(promptText).toContain('secret_readable=false')
  })

  it('keeps ordinary non-sensitive TextField forms working while hiding their text in summaries and read projections', async () => {
    const at = Date.now()
    const cnvId = newId('cnv')
    const messageId = newId('msg')
    const surface = {
      version: '1.0', surfaceId: 'srf_plain_note', catalogId: 'https://nuonuo.ai/catalogs/core/v1/catalog.json', root: 'root', interactive: true, status: 'pending',
      components: [
        { id: 'root', component: 'Card', title: '提交备注', children: ['pick', 'note', 'actions'] },
        { id: 'pick', component: 'ChoiceGroup', bind: '@pick', options: [{ value: 'a', label: '方案 A' }, { value: 'b', label: '方案 B' }] },
        { id: 'note', component: 'TextField', bind: '@note', label: '备注' },
        { id: 'actions', component: 'ActionBar', actions: [{ id: 'ok', label: '提交', style: 'primary' }] },
      ],
      dataModel: { pick: 'a', note: '' },
    }
    rt.store.db.insert(schema.conversations).values({ id: cnvId, title: '合成正例', createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.messages).values({
      id: messageId, conversationId: cnvId, role: 'assistant', content: '请选择并备注', meta: { surface }, createdAt: at,
    }).run()
    const res = await call('/v1/surfaces/srf_plain_note/action', postJson('POST', {
      actionId: 'ok', values: { pick: 'b', note: 'plain private remark' },
    }))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.surface.status).toBe('submitted')
    expect(body.surface.resolution.summary).toContain('方案 B')
    expect(body.surface.resolution.summary).not.toContain('plain private remark')
    expect(body.surface.resolution.values).toEqual({ '@pick': 'b', '@note': 'plain private remark' })
    // Persisted trigger keeps structured values for the worker, but no text in summary.
    const trigger = rt.store.db.select().from(schema.triggers).all().find(t => (t.meta as any).surfaceId === 'srf_plain_note')!
    expect(trigger.text.split('\n')[0]).not.toContain('plain private remark')
    expect(trigger.text).toContain('plain private remark') // structured JSON still reaches the worker
    // Read projection for UI folds the text value and summary.
    const messages = await (await call(`/v1/conversations/${cnvId}/messages`)).json() as any
    const msg = messages.messages.find((m: any) => m.id === messageId)
    expect(msg.surface.resolution.summary).toBe('已提交')
    expect(msg.surface.dataModel.note).toBe('')
    expect(msg.surface.resolution.values['@note']).toBe('')
  })

  it('requires admin for credential approvals, preserves generic approvals for non-admin devices and blocks channel one-click', async () => {
    const at = Date.now()
    const cnvId = newId('cnv')
    const threadId = `webchat:${cnvId}`
    const sessionId = newId('ses')
    const triggerId = newId('trg')
    const ticketId = newId('tkt')
    rt.store.db.insert(schema.conversations).values({ id: cnvId, title: '合成审批', createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: cnvId, meta: {}, createdAt: at }).run()
    rt.store.db.insert(schema.triggers).values({
      id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: '用凭据访问', meta: {}, disposition: {}, at,
    }).run()
    rt.store.db.insert(schema.sessions).values({
      id: sessionId, role: 'worker', modelRole: 'worker', ticketId, state: 'idle', meta: {}, createdAt: at, updatedAt: at,
    }).run()
    rt.store.db.insert(schema.tickets).values({
      id: ticketId, name: 'approval', title: '用凭据访问', note: null, threadId, origin: { triggerIds: [triggerId] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [triggerId], at },
      directory: mkdtempSync(join(tmpdir(), 'sa-approval-ws-')), sessionId,
      latestReport: null, attention: null, ended: null, createdAt: at, updatedAt: at,
    }).run()
    const ticket = rt.engine.ticket(ticketId)
    const credentialDecision = rt.reviewer.askCredential(ticket, sessionId, 'credential_fetch', 'GET https://api.linear.app/me', {
      credentialUse: true, credentialId: 'crd_synth', credentialName: 'Linear', host: 'api.linear.app', action: 'GET https://api.linear.app/me', credentialAction: 'credential_fetch',
    }, '使用凭据「Linear」访问 api.linear.app 需要你确认')
    const credentialApprovalId = (credentialDecision as { approvalId: string }).approvalId
    const exceptionDecision = rt.reviewer.askCredential(ticket, sessionId, 'browser_fill_credential', '在 api.linear.app 填入凭据', {
      credentialException: true, credentialUse: true, purpose: '核对配额', host: 'api.linear.app', credentialAction: '宿主一次性代填登录', credentialId: 'crd_synth',
    }, '需要宿主一次性代用凭据')
    const exceptionApprovalId = (exceptionDecision as { approvalId: string }).approvalId
    const plainDecision = rt.reviewer.askOwner(ticket, sessionId, 'mcp', '调用 MCP 工具', { server: 's', tool: 't', args: {} }, '调用外部工具需要确认')
    const plainApprovalId = (plainDecision as { approvalId: string }).approvalId

    expect(approvalNeedsClient({ tool: 'credential_fetch', input: { credentialUse: true } })).toBe(true)
    expect(approvalNeedsClient({ tool: 'mcp', input: { credentialException: true, _details: { content: 'x' } } })).toBe(true)
    expect(approvalNeedsClient({ tool: 'shell', input: { command: 'ls', _details: { content: 'ls', attachments: [] } } })).toBe(false)

    const approver = rt.auth.issueDeviceSession({ name: 'approver', kind: 'phone' }, ['approvals'], {}, 'test')
    const asApprover = (path: string, init: RequestInit) => app.request(`${base}${path}`, {
      ...init,
      headers: { host: '127.0.0.1:7420', authorization: `Bearer ${approver.accessToken}`, 'content-type': 'application/json' },
    })
    const deniedCredential = await asApprover(`/v1/approvals/${credentialApprovalId}`, postJson('POST', { approve: true, scope: 'once' }))
    expect(deniedCredential.status).toBe(403)
    const deniedException = await asApprover(`/v1/approvals/${exceptionApprovalId}`, postJson('POST', { approve: true, scope: 'once' }))
    expect(deniedException.status).toBe(403)
    // Generic non-credential approval still works for a device with only the approvals scope.
    const allowedPlain = await asApprover(`/v1/approvals/${plainApprovalId}`, postJson('POST', { approve: true, scope: 'once' }))
    const allowedPlainText = await allowedPlain.text()
    expect(allowedPlain.status, allowedPlainText).toBe(200)

    // Admin can approve the exception once; requesting always never creates a standing grant.
    const approvedException = await call(`/v1/approvals/${exceptionApprovalId}`, postJson('POST', { approve: true, scope: 'always' }))
    expect(approvedException.status).toBe(200)
    expect(rt.store.db.select().from(schema.standingGrants).all()).toEqual([])
    expect(rt.store.db.select().from(schema.grants).all()).toEqual([])
    const approvedCredential = await call(`/v1/approvals/${credentialApprovalId}`, postJson('POST', { approve: true, scope: 'once' }))
    expect(approvedCredential.status).toBe(200)

    const approvalsView = await (await call('/v1/approvals')).json() as any
    expect(approvalsView.approvals).toBeDefined()
  })
})


describe('R1 AC-08 historical session_events replay in real Router & Worker prompts', () => {
  it('projects wrapped owner_message/message history while preserving outer tags and usernames', async () => {
    const at = Date.now() - 5_000
    const cnvId = newId('cnv')
    const threadId = `webchat:${cnvId}`
    rt.store.db.insert(schema.conversations).values({ id: cnvId, title: '历史重放', createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: cnvId, meta: {}, createdAt: at }).run()

    const routerWrapped = [
      '<owner_message trigger_id="trg_hist" source="webchat">',
      '提交（用户名: alice · API Key: sk-synth-router-9999）',
      '<surface_action surface_id="srf_hist" action_id="save" label="保存">{"@username":"alice","@apiKey":"sk-synth-router-9999"}</surface_action>',
      '</owner_message>',
    ].join('\n')
    rt.store.db.insert(schema.sessionEvents).values({
      sessionId: ROUTER_SESSION, kind: 'message', payload: { role: 'user', content: routerWrapped }, at,
    }).run()

    const workerWrapped = [
      '<message trigger_id="trg_w" source="webchat">',
      '提交（用户名: bob · API Key: sk-synth-worker-8888）',
      '<surface_action surface_id="srf_w" action_id="save" label="保存">{"@username":"bob","@apiKey":"sk-synth-worker-8888"}</surface_action>',
      '</message>',
    ].join('\n')

    const captured: { kind: string; text: string }[] = []
    const script = (opts: any) => {
      const sys = systemText(opts)
      const text = JSON.stringify(opts.prompt)
      if (sys.includes("You are the owner's personal assistant")) {
        captured.push({ kind: 'router', text })
        const last = opts.prompt.at(-1)
        if (last?.role === 'tool') return { text: 'done' }
        return { calls: [{ name: 'reply', input: { conversation_id: cnvId, text: '你好。' } }] }
      }
      if (sys.includes('You are a helper of the owner')) {
        captured.push({ kind: 'worker', text })
        const last = opts.prompt.at(-1)
        if (last?.role === 'tool') return { text: 'done' }
        return { calls: [{ name: 'report', input: { status: 'ready', summary: '完成' } }] }
      }
      return { text: 'ok' }
    }
    const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
    const hub = new ModelHub(rt.store, rt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
    const provider = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
    hub.saveRole('router', { chain: [{ providerId: provider.id, model: 'm' }] })
    hub.saveRole('worker', { chain: [{ providerId: provider.id, model: 'm' }] })
    rt.hub = hub
    ;(rt.agents as any).hub = hub
    ;(rt.engine as any).runtime = rt.agents

    rt.engine.receiveMessage(cnvId, '你好')
    for (let i = 0; i < 10; i++) { await new Promise(r => setTimeout(r, 30)); await rt.agents.idle() }

    const triggerId = newId('trg')
    rt.store.db.insert(schema.triggers).values({
      id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: '做个测试任务', meta: {}, disposition: {}, at,
    }).run()
    const ticket = rt.engine.startTask({ conversationId: cnvId, triggerIds: [triggerId], title: '测试任务' })
    rt.store.db.insert(schema.sessionEvents).values({
      sessionId: ticket.sessionId, kind: 'message', payload: { role: 'user', content: workerWrapped }, at,
    }).run()
    for (let i = 0; i < 15; i++) { await new Promise(r => setTimeout(r, 30)); await rt.agents.idle() }

    const routerPrompt = captured.filter(c => c.kind === 'router').map(c => c.text).join('\n')
    const workerPrompt = captured.filter(c => c.kind === 'worker').map(c => c.text).join('\n')
    expect(routerPrompt).toContain('<owner_message trigger_id=\\"trg_hist\\"')
    expect(routerPrompt).toContain('alice')
    expect(routerPrompt).toContain('[REDACTED]')
    expect(routerPrompt).not.toContain('sk-synth-router-9999')
    expect(workerPrompt).toContain('<message trigger_id=\\"trg_w\\"')
    expect(workerPrompt).toContain('bob')
    expect(workerPrompt).toContain('[REDACTED]')
    expect(workerPrompt).not.toContain('sk-synth-worker-8888')
  })
})


describe('R1 AC-08 proactive screening, reviewer prompt and voice latestUserText redaction', () => {
  it('keeps legacy surface secrets out of the filter, reviewer and voice prompts', async () => {
    const at = Date.now() - 3_000
    const prompts: { kind: string; text: string }[] = []
    const wrapped = [
      '<owner_message trigger_id="trg_sec" source="github">',
      '提交（用户名: alice · API Key: sk-synth-outer-5555）',
      '<surface_action surface_id="srf_outer" action_id="save" label="保存">{"@username":"alice","@apiKey":"sk-synth-outer-5555"}</surface_action>',
      '</owner_message>',
    ].join('\n')

    const script = (opts: any) => {
      const sys = systemText(opts)
      const text = JSON.stringify(opts.prompt)
      if (sys.includes('You screen events')) {
        prompts.push({ kind: 'filter', text })
        return { text: JSON.stringify({ act: false, reason: '无关' }) }
      }
      if (sys.includes('You review one action')) {
        prompts.push({ kind: 'reviewer', text })
        return { text: JSON.stringify({ decision: 'allow', reason: 'ok' }) }
      }
      if (sys.includes('声带') || sys.includes('气泡')) {
        prompts.push({ kind: 'voice', text })
        return { text: '好的' }
      }
      return { text: 'ok' }
    }
    const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
    const hub = new ModelHub(rt.store, rt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
    const provider = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
    for (const role of ['router', 'worker', 'reviewer', 'voice', 'filter'] as const) hub.saveRole(role, { chain: [{ providerId: provider.id, model: 'm' }] })
    rt.hub = hub
    ;(rt.agents as any).hub = hub
    ;(rt.engine as any).runtime = rt.agents

    // Proactive screening
    saveProactiveSettings(rt.store, { mode: 'observe', sources: ['github'] })
    const threadId = 'github:me/repo#77'
    const trgId = newId('trg')
    rt.store.db.insert(schema.threads).values({ id: threadId, source: 'github', ref: '77', meta: { title: 'repo' }, createdAt: at }).run()
    rt.store.db.insert(schema.triggers).values({
      id: trgId, threadId, source: 'github', actor: 'alice', human: true, text: wrapped, meta: {}, disposition: {}, at,
    }).run()
    const screener = new Screener(rt.store, hub, rt.engine)
    await screener.screen(trgId)

    // Reviewer prompt: origin trigger carries the wrapped secret.
    const ticketThread = `webchat:${newId('cnv')}`
    const ticketTrigger = newId('trg')
    const ticketId = newId('tkt')
    const sessionId = newId('ses')
    rt.store.db.insert(schema.sessions).values({ id: sessionId, role: 'worker', modelRole: 'worker', ticketId, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.threads).values({ id: ticketThread, source: 'webchat', ref: ticketThread.slice('webchat:'.length), meta: {}, createdAt: at }).run()
    rt.store.db.insert(schema.triggers).values({
      id: ticketTrigger, threadId: ticketThread, source: 'webchat', actor: 'owner', human: true, text: wrapped, meta: {}, disposition: {}, at,
    }).run()
    rt.store.db.insert(schema.tickets).values({
      id: ticketId, name: 'review', title: '审核任务', note: null, threadId: ticketThread, origin: { triggerIds: [ticketTrigger] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [ticketTrigger], at },
      directory: mkdtempSync(join(tmpdir(), 'sa-r1-review-')), sessionId, latestReport: null, attention: null, ended: null, createdAt: at, updatedAt: at,
    }).run()
    const ticket = rt.engine.ticket(ticketId)
    const reviewer = new Reviewer(rt.store, hub, rt.engine, rt.agents, rt.bus)
    await reviewer.gateTool(ticket, sessionId, 'mcp', '调用外部工具', { server: 's', tool: 't', args: {} })

    // Voice latestUserText: reply_to trigger carries the wrapped secret.
    const cnvId = newId('cnv')
    rt.store.db.insert(schema.conversations).values({ id: cnvId, title: '语音', createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.threads).values({ id: `webchat:${cnvId}`, source: 'webchat', ref: cnvId, meta: {}, createdAt: at }).run()
    const voiceTrigger = newId('trg')
    rt.store.db.insert(schema.triggers).values({
      id: voiceTrigger, threadId: `webchat:${cnvId}`, source: 'webchat', actor: 'owner', human: true, text: wrapped, meta: {}, disposition: {}, at,
    }).run()
    const voice = new VoiceRenderer(rt.store, () => hub)
    await voice.render({ conversationId: cnvId, draftText: '好的，我来处理', replyTo: voiceTrigger, isChatSource: true })

    for (const kind of ['filter', 'reviewer', 'voice']) {
      const text = prompts.filter(p => p.kind === kind).map(p => p.text).join('\n')
      expect(text, kind).not.toContain('sk-synth-outer-5555')
      expect(text, kind).toContain('alice')
      expect(text, kind).toContain('owner_message')
    }
  })
})

describe('R1 follow-up B1: transcript and voice latestUserText lookup report/latest_report surfaces', () => {
  it('redacts generic @value in transcript and voice prompt when surface lives only in reports/latest_report', async () => {
    const at = Date.now() - 3_000
    const ctxSurface = {
      version: '1.0', surfaceId: 'srf_ctx_report_only', catalogId: 'https://nuonuo.ai/catalogs/core/v1/catalog.json', root: 'root', interactive: true,
      components: [
        { id: 'root', component: 'Card', title: '填写 API Key', children: ['username', 'value', 'actions'] },
        { id: 'username', component: 'TextField', bind: '@username', label: '用户名' },
        { id: 'value', component: 'TextField', bind: '@value', placeholder: '请输入' },
        { id: 'actions', component: 'ActionBar', actions: [{ id: 'save', label: '保存', style: 'primary' }] },
      ],
      dataModel: {},
    }
    const wrapped = [
      '<owner_message trigger_id="trg_b1" source="webchat">',
      '提交（用户名: alice · API Key: sk-synth-b1-7777）',
      '<surface_action surface_id="srf_ctx_report_only" action_id="save" label="保存">{"@username":"alice","@value":"sk-synth-b1-7777"}</surface_action>',
      '</owner_message>',
    ].join('\n')
    const cnvId = newId('cnv')
    const threadId = `webchat:${cnvId}`
    const sessionId = newId('ses')
    const ticketId = newId('tkt_b1')
    const triggerId = newId('trg_b1')
    rt.store.db.insert(schema.conversations).values({ id: cnvId, title: 'B1', createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: cnvId, meta: {}, createdAt: at }).run()
    rt.store.db.insert(schema.sessions).values({ id: sessionId, role: 'worker', modelRole: 'worker', ticketId, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    rt.store.db.insert(schema.triggers).values({
      id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: wrapped, meta: {}, disposition: {}, at,
    }).run()
    rt.store.db.insert(schema.tickets).values({
      id: ticketId, name: 'b1', title: 'B1 任务', note: null, threadId, origin: { triggerIds: [triggerId] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [triggerId], at },
      directory: mkdtempSync(join(tmpdir(), 'sa-b1-ws-')), sessionId,
      latestReport: { status: 'waiting', summary: '等待', humanAction: { question: '填写', surface: ctxSurface } },
      attention: null, ended: null, createdAt: at, updatedAt: at,
    }).run()
    rt.store.db.insert(schema.reports).values({
      ticketId, assignmentId: null, status: 'waiting', summary: '等待',
      humanAction: { question: '填写', surface: ctxSurface }, at,
    }).run()
    rt.store.db.insert(schema.sessionEvents).values({
      sessionId, kind: 'message', payload: { role: 'user', content: wrapped }, at,
    }).run()

    expect(rt.engine.surfaceForRead('srf_ctx_report_only')?.surfaceId).toBe('srf_ctx_report_only')

    const items = transcript(rt.agents, sessionId, { lookupSurface: id => rt.engine.surfaceForRead(id) })
    const transcriptText = JSON.stringify(items)
    expect(transcriptText).not.toContain('sk-synth-b1-7777')
    expect(transcriptText).toContain('alice')
    expect(transcriptText).toContain('[REDACTED]')

    const ticketRes = await call(`/v1/tickets/${ticketId}`)
    expect(ticketRes.status).toBe(200)
    const ticketText = await ticketRes.text()
    expect(ticketText).not.toContain('sk-synth-b1-7777')
    expect(ticketText).toContain('alice')

    const prompts: string[] = []
    const model = new MockLanguageModelV4({
      doStream: async o => streamOf({ text: '好的' }),
      doGenerate: async o => { prompts.push(JSON.stringify(o.prompt)); return generateOf({ text: '好的' }) },
    })
    const hub = new ModelHub(rt.store, rt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
    const provider = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
    for (const role of ['router', 'voice'] as const) hub.saveRole(role, { chain: [{ providerId: provider.id, model: 'm' }] })
    const voice = new VoiceRenderer(rt.store, () => hub, id => rt.engine.surfaceForRead(id))
    await voice.render({ conversationId: cnvId, draftText: '好的，我来处理一下', replyTo: triggerId, isChatSource: true })
    const voicePrompt = prompts.join('\n')
    expect(prompts.length).toBeGreaterThan(0)
    expect(voicePrompt).not.toContain('sk-synth-b1-7777')
    expect(voicePrompt).toContain('alice')
    expect(voicePrompt).toContain('[REDACTED]')
  })
})
