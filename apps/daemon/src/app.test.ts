import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { generateOf, lastUserText, streamOf, systemText } from '@nuonuo/agent-runtime/src/testing'
import { EventHub, EventMapper, partialString } from './events'
import { eventAllowedForScopes, requiredScopeFor } from './v1-rbac'
import { ModelHub } from '@nuonuo/models'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { schema } from '@nuonuo/db'
import { createApp } from './app'
import { FULL_ADMIN_SCOPES } from './auth-service'
import { resolveConfig } from './config'
import { createRuntime, type Runtime } from './runtime'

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

    const inpDesk = await (await call('/v1/browsers/input', json('POST', {
      key: tabKey, mode: 'desktop', action: { type: 'key', key: 'Control+a' },
    }))).json() as any
    expect(inpDesk).toEqual({ ok: true })
    expect(desktopInputs).toEqual([{ type: 'key', key: 'Control+a' }])

    const ret = await (await call('/v1/browsers/return', json('POST', { key: tabKey, note: '已登录完成' }))).json() as any
    expect(ret).toEqual({ ok: true })
    expect(handoffActive).toBe(false)
    expect(controls).toEqual(['takeover', 'takeover', 'handback', 'handback'])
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
