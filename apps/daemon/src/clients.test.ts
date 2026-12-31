import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { generateOf, lastUserText, streamOf, systemText } from '@nuonuo/agent-runtime/src/testing'
import { formatZonedTime } from '@nuonuo/core'
import { NuonuoClient, parsePairUri, parseSSE, type ClientEvent, type Message } from '@nuonuo/client'
import { newId, schema } from '@nuonuo/db'
import { ModelHub } from '@nuonuo/models'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from './app'
import { LOCAL_ADMIN_HEADER } from './auth'
import { resolveConfig } from './config'
import { createRuntime, type Runtime } from './runtime'

let rt: Runtime
let app: ReturnType<typeof createApp>
let prompts: string[]
const LOCAL_KEY = 'local-cli-admin-test-key'
const base = 'http://127.0.0.1:7420'

const viaApp: typeof fetch = (input, init = {}) => {
  const headers = new Headers(init.headers)
  headers.set('host', '127.0.0.1:7420')
  return Promise.resolve(app.request(String(input), { ...init, headers }))
}

const adminCall = (path: string, init: RequestInit = {}) => app.request(`${base}${path}`, {
  ...init,
  headers: { host: '127.0.0.1:7420', [LOCAL_ADMIN_HEADER]: LOCAL_KEY, 'content-type': 'application/json', ...(init.headers as object) },
})

const makePairCode = async (opts: { scopes?: string[]; admin?: boolean } = {}) => {
  const res = await adminCall('/v1/auth/pair/codes', { method: 'POST', body: JSON.stringify(opts) })
  expect(res.status).toBe(201)
  return (await res.json()) as { code: string; uri: string; qrSvg: string; scopes: string[] }
}

beforeEach(async () => {
  process.env.NUONUO_HOME = mkdtempSync(join(tmpdir(), 'sa-home-'))
  process.env.NUONUO_SECRETS = 'file'
  rt = await createRuntime(resolveConfig({ port: 7420 }), { lock: false })
  prompts = []
  const script = (opts: any) => {
    if (!systemText(opts).includes("You are the owner's personal assistant")) return { text: '问候' }
    if (opts.prompt.at(-1).role === 'tool') return { text: 'done' }
    const text = lastUserText(opts)
    prompts.push(text)
    const cnv = /conversation_id="([a-z]+_[a-z0-9]+)"/.exec(text)?.[1]
    return { calls: [{ name: 'reply', input: { conversation_id: cnv, text: '带上吧，下午有雨。' } }] }
  }
  const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
  rt.hub = new ModelHub(rt.store, rt.secrets, { language: () => model, embedding: () => { throw new Error('unused') } })
  ;(rt.agents as any).hub = rt.hub
  ;(rt.engine as any).runtime = rt.agents
  const provider = rt.hub.createProvider({ kind: 'anthropic', name: 'A', apiKey: 'k' })
  rt.hub.saveRole('router', { enabled: true, chain: [{ providerId: provider.id, model: 'm' }] })
  app = createApp(rt, LOCAL_KEY)
})
afterEach(async () => { await rt.close() })

describe('unified /v1 client protocol & @nuonuo/client SDK', () => {
  it('discovers auth methods, pairs via QR URI / one-time code, and enforces scope isolation', async () => {
    const methods = await NuonuoClient.discover(base, { fetch: viaApp })
    expect(methods).toMatchObject({ protocol: '2.0', webUi: false, methods: { pairing: true, password: false, passkey: false } })

    const issued = await makePairCode()
    expect(issued.qrSvg).toContain('<svg')
    const parsed = parsePairUri(issued.uri)
    expect(parsed).toEqual({ server: base, code: issued.code })

    const paired = await NuonuoClient.pair(parsed!.server, parsed!.code, { name: '客厅音箱', kind: 'speaker' }, { fetch: viaApp })
    expect(paired.accessToken).toMatch(/^nna_/)
    expect(paired.refreshToken).toMatch(/^nnr_/)
    expect(paired.device).toMatchObject({ name: '客厅音箱', kind: 'speaker', display: 'none', scopes: ['chat', 'notices'] })

    // Pairing code cannot be reused.
    await expect(NuonuoClient.pair(base, issued.code, { name: 'again' }, { fetch: viaApp })).rejects.toMatchObject({ status: 401, code: 'invalid_code' })

    // Scope isolation: light device cannot call admin endpoints (`/v1/providers`, `/v1/devices`).
    const speaker = new NuonuoClient({ baseUrl: base, accessToken: paired.accessToken, refreshToken: paired.refreshToken, fetch: viaApp })
    await expect(speaker.devices()).rejects.toMatchObject({ status: 403, code: 'forbidden' })
    await expect(speaker.request('GET', '/providers')).rejects.toMatchObject({ status: 403, code: 'forbidden' })

    // Admin device can manage devices and providers.
    const adminPair = await makePairCode({ admin: true })
    const adminAuth = await NuonuoClient.pair(base, adminPair.code, { name: 'My Mac', kind: 'desktop' }, { fetch: viaApp })
    const desktop = new NuonuoClient({ baseUrl: base, accessToken: adminAuth.accessToken, refreshToken: adminAuth.refreshToken, fetch: viaApp })
    expect((await desktop.devices()).length).toBe(2)
  })

  it('auto-rotates refresh token seamlessly when access token is missing or stale', async () => {
    const { code } = await makePairCode({ admin: true })
    const auth = await NuonuoClient.pair(base, code, { name: 'Mobile', kind: 'phone' }, { fetch: viaApp })
    let updatedRefresh = ''
    // Pass a stale/invalid access token alongside a valid refresh token -> client must auto-refresh once and succeed!
    const client = new NuonuoClient({
      baseUrl: base,
      accessToken: 'nna_expired.sig',
      refreshToken: auth.refreshToken,
      onTokensUpdated: next => { updatedRefresh = next.refreshToken },
      fetch: viaApp,
    })
    const hello = await client.hello()
    expect(hello.protocol).toBe('2.0')
    expect(hello.features).toContain('tickets.timeline')
    expect(updatedRefresh).toMatch(/^nnr_/)
    expect(updatedRefresh).not.toBe(auth.refreshToken)

    // Structured ticket timeline via SDK
    const cnv = rt.engine.mainConversation()
    const trig = rt.engine.receiveMessage(cnv, '读取配置')
    rt.agents.discardPending('router')
    rt.agents.cancel('router')
    const ticket = rt.engine.startTask({ conversationId: cnv, triggerIds: [trig.triggerId], title: '读取配置文件' })
    rt.agents.discardPending(ticket.sessionId)
    rt.agents.cancel(ticket.sessionId)
    rt.agents.appendEvent(ticket.sessionId, 'message', {
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: 'sdk_call_1', toolName: 'read_file', input: { path: `${ticket.directory}/README.md` } }],
    })
    rt.agents.appendEvent(ticket.sessionId, 'message', {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'sdk_call_1', toolName: 'read_file', output: { type: 'text', value: '配置读取完成。' } }],
    })
    rt.engine.report(ticket.id, { status: 'ready', summary: '已读取项目说明文件。' })

    const tickets = await client.tickets()
    const listed = tickets.find(t => t.id === ticket.id)
    expect(listed?.cardSummary).toBe('已读取项目说明文件。')

    const detail = await client.ticket(ticket.id)
    expect(detail.summaryHeadline).toBe('已读取项目说明文件。')
    expect(detail.steps).toEqual([
      expect.objectContaining({
        callId: 'sdk_call_1',
        tool: 'read_file',
        title: '读取 README.md',
        brief: '配置读取完成。',
        status: 'done',
      }),
    ])
  })

  it('supports password login, ask/idempotency, and SSE streaming via @nuonuo/client', async () => {
    await rt.auth.setPassword('super-secure-password')
    const auth = await NuonuoClient.loginWithPassword(base, 'super-secure-password', { name: '客厅音箱', kind: 'speaker' }, { fetch: viaApp })
    const nuonuo = new NuonuoClient({ baseUrl: base, accessToken: auth.accessToken, refreshToken: auth.refreshToken, fetch: viaApp })

    const reply = await nuonuo.ask('明天要带伞吗？', { timeoutMs: 10_000 })
    expect(reply).toMatchObject({ role: 'assistant', text: '带上吧，下午有雨。' })
    expect(prompts.at(-1)).toContain('没有屏幕')

    // Idempotency by clientId.
    const a = await nuonuo.send('你好', { clientId: 'same-1' })
    const b = await nuonuo.send('你好', { clientId: 'same-1' })
    expect(b.id).toBe(a.id)

    // SSE stream.
    const abort = new AbortController()
    const seen: ClientEvent[] = []
    const done = (async () => {
      for await (const e of nuonuo.events({ signal: abort.signal })) {
        seen.push(e)
        if (e.type === 'ready') void nuonuo.send('几点了')
        if (e.type === 'message' && e.message?.role === 'assistant') abort.abort()
      }
    })()
    await Promise.race([done, new Promise(r => setTimeout(r, 10_000))])
    abort.abort()
    expect(seen[0]).toMatchObject({ type: 'ready', protocol: '2.0' })
    expect(seen.some(e => e.type === 'message' && e.message?.role === 'assistant')).toBe(true)

    // Logout invalidates the session immediately.
    await nuonuo.logout()
    await expect(nuonuo.hello()).rejects.toMatchObject({ status: 401 })
  })

  it('fetches /v1/state snapshot, resumes SSE via Last-Event-ID, and surfaces event: reset via @nuonuo/client', async () => {
    const { code } = await makePairCode({ scopes: ['chat', 'approvals'] })
    const auth = await NuonuoClient.pair(base, code, { name: 'Watch', kind: 'phone' }, { fetch: viaApp })
    const client = new NuonuoClient({
      baseUrl: base,
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      fetch: viaApp,
    })

    const snap = await client.state()
    expect(snap.bootId).toMatch(/^[0-9a-f]{8}$/)
    expect(snap.cursor).toMatch(/^[0-9a-f]{8}:\d+$/)
    expect(snap.router).toEqual({ state: 'idle' })
    expect(Array.isArray(snap.activeTickets)).toBe(true)
    expect(Array.isArray(snap.pendingApprovals)).toBe(true)

    // Emit a router session.state event after capturing `snap.cursor`
    rt.bus.emit({ type: 'session.state', role: 'router', sessionId: 'ses_router', ticketId: null, state: 'running' })

    // Reconnect with `lastEventId: snap.cursor` -> receives replayed router session.state + ready(replayed: true)
    const abort1 = new AbortController()
    const replayed: ClientEvent[] = []
    for await (const e of client.events({ lastEventId: snap.cursor, signal: abort1.signal, reconnect: false })) {
      replayed.push(e)
      if (e.type === 'ready') abort1.abort()
    }
    expect(replayed).toEqual([
      { type: 'session.state', role: 'router', sessionId: 'ses_router', ticketId: null, state: 'running' },
      expect.objectContaining({ type: 'ready', bootId: snap.bootId, replayed: true }),
    ])

    // Reconnect with stale/wrong bootId cursor -> receives reset followed by ready(replayed: false)
    const abort2 = new AbortController()
    const resetEvents: ClientEvent[] = []
    for await (const e of client.events({ lastEventId: 'deadbeef:1', signal: abort2.signal, reconnect: false })) {
      resetEvents.push(e)
      if (e.type === 'ready') abort2.abort()
    }
    expect(resetEvents[0]).toMatchObject({ type: 'reset', bootId: snap.bootId, reason: 'stale_cursor' })
    expect(resetEvents[1]).toMatchObject({ type: 'ready', bootId: snap.bootId, replayed: false })
  })

  it('waitForReply handles surface-only replies, skips recalled rows, follows non-final -> final updates, and parseSSE cancels reader on break', async () => {
    // 1. parseSSE cancels underlying reader on early consumer break.
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: ready\ndata: {"protocol":"2.0"}\n\nevent: message\ndata: {"type":"ping"}\n\n'))
      },
      cancel() { cancelled = true },
    })
    for await (const ev of parseSSE(stream)) {
      expect(ev.event).toBe('ready')
      break
    }
    expect(cancelled).toBe(true)

    // 2. waitForReply tracks non-final assistant message IDs across polls and accepts surface-only final replies.
    const baseMsg: Message = {
      id: 'm_user_1',
      conversationId: 'main',
      role: 'user',
      text: 'hi',
      content: 'hi',
      createdAt: 1,
      attachments: [],
      taskId: null,
      task: null,
      final: true,
      device: null,
      recalled: false,
    }
    let msgPollCount = 0
    let singleGetCount = 0
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/conversations/main/messages')) {
        msgPollCount += 1
        if (msgPollCount === 1) {
          return new Response(JSON.stringify({
            messages: [
              { ...baseMsg, id: 'm_recalled', role: 'assistant', text: 'oops', final: true, recalled: true },
              { ...baseMsg, id: 'm_streaming', role: 'assistant', text: 'thinking...', final: false, recalled: false },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/v1/messages/m_streaming')) {
        singleGetCount += 1
        return new Response(JSON.stringify({
          message: {
            ...baseMsg,
            id: 'm_streaming',
            role: 'assistant',
            text: '',
            content: '',
            surface: { version: '1.0', surfaceId: 'srf_1', catalogId: 'cat', root: 'c1', components: [], dataModel: {}, interactive: false },
            final: true,
            recalled: false,
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }

    const client = new NuonuoClient({ baseUrl: 'http://127.0.0.1:7420', accessToken: 'nna_test', fetch: mockFetch })
    const progress: string[] = []
    const reply = await client.waitForReply(baseMsg, {
      intervalMs: 10,
      timeoutMs: 2_000,
      onProgress: m => progress.push(m.text),
    })
    expect(progress).toEqual(['thinking...'])
    expect(singleGetCount).toBe(1)
    expect(reply.id).toBe('m_streaming')
    expect(reply.final).toBe(true)
    expect(reply.surface?.surfaceId).toBe('srf_1')
  })

  it('drives follow-up settings and version-fenced actions through @nuonuo/client, keeping optional fields compatible', async () => {
    const { code } = await makePairCode({ admin: true })
    const auth = await NuonuoClient.pair(base, code, { name: 'Owner Mac', kind: 'desktop' }, { fetch: viaApp })
    const client = new NuonuoClient({ baseUrl: base, accessToken: auth.accessToken, refreshToken: auth.refreshToken, fetch: viaApp })

    expect((await client.followupSettings()).settings).toMatchObject({ enabled: false, halted: false })
    expect((await client.updateFollowupSettings({ enabled: true })).settings).toMatchObject({ enabled: true })

    const cnv = rt.engine.mainConversation()
    rt.engine.ensureThread(cnv)
    const at = Date.now()
    const threadId = `webchat:${cnv}`
    const triggerId = newId('trg')
    rt.store.db.insert(schema.triggers).values({ id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: '明天下午三点小林还没回就写一封催信给我看，别发 https://mail.google.com/mail/u/0/#all/t-sdk', at }).run()
    const ticketId = newId('tkt')
    rt.store.db.insert(schema.tickets).values({
      id: ticketId, name: 'followup', title: '跟进小林报价', note: null, threadId,
      origin: { triggerIds: [triggerId] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [triggerId], at, purpose: 'followup' },
      directory: '/tmp', sessionId: `ses_${ticketId.slice(4)}`, createdAt: at, updatedAt: at,
    }).run()
    const registered = rt.followups.register({
      ticketId, conversationId: cnv, originTriggerId: triggerId, idempotencyKey: `followup:${triggerId}`,
      accountEmail: 'me@example.com', threadId: 't-sdk', anchorMessageId: 'anchor-sdk', anchorSentAt: at - 3_600_000,
      targetEmail: 'xiaolin@example.com', targetLabel: '小林', subject: '询价单', threadUrl: 'https://mail.google.com/mail/u/0/#all/t-sdk',
      dueAt: at + 3_600_000, timezone: 'Asia/Shanghai',
    }).followup

    const ticket = (await client.tickets()).find(t => t.id === ticketId)
    expect(ticket?.followup).toMatchObject({
      id: registered.id, version: 1, status: 'waiting', targetEmail: 'xiaolin@example.com',
      threadUrl: 'https://mail.google.com/mail/u/0/#all/t-sdk',
    })
    expect(ticket?.followupTask).toBe(true)

    const timezone = 'Asia/Shanghai'
    const dueLocal = formatZonedTime(Date.now() + 24 * 3_600_000, timezone)
    const moved = await client.rescheduleFollowup(ticketId, { version: 1, dueLocal, timezone })
    expect(moved.followup).toMatchObject({ version: 2, status: 'waiting' })
    await expect(client.rescheduleFollowup(ticketId, { version: 1, dueAt: Date.now() + 60_000 })).rejects.toMatchObject({ status: 409, code: 'conflict' })

    const cancelled = await client.cancelFollowup(ticketId, 2)
    expect(cancelled.followup).toMatchObject({ status: 'cancelled', version: 3 })
    const after = (await client.tickets()).find(t => t.id === ticketId)
    expect(after?.followup).toBeUndefined()
    expect(after?.followupTask).toBe(true)
    await expect(client.handleFollowup(ticketId, 3)).rejects.toMatchObject({ status: 409 })
    expect((await client.updateFollowupSettings({ halted: true })).settings).toMatchObject({ halted: true })
  })
})

describe('@nuonuo/client credentials SDK', () => {
  it('lists/saves credentials and submits or cancels secure credential input cards with forward-compatible views', async () => {
    const adminPair = await makePairCode({ admin: true })
    const adminAuth = await NuonuoClient.pair(base, adminPair.code, { name: 'Owner Mac', kind: 'desktop' }, { fetch: viaApp })
    const admin = new NuonuoClient({ baseUrl: base, accessToken: adminAuth.accessToken, refreshToken: adminAuth.refreshToken, fetch: viaApp })

    const hello = await admin.hello()
    expect(hello.features).toContain('credentials.v1')

    const created = await admin.createCredential({
      name: 'Linear API', service: 'linear', kind: 'api_key', hosts: ['api.linear.app'], secret: 'lin_api_secret_value_123456',
    })
    expect(created).toMatchObject({ name: 'Linear API', policy: 'ask', secretHint: '••••3456', hasSecret: true })
    expect(JSON.stringify(created)).not.toContain('lin_api_secret_value_123456')
    expect((await admin.listCredentials()).credentials.map(c => c.id)).toContain(created.id)

    const cnv = rt.engine.mainConversation()
    const request = rt.vault.createRequest({
      conversationId: cnv, ticketId: null, sessionId: null, title: 'Notion API', reason: '需要访问 Notion',
      target: { type: 'vault', kind: 'api_key', name: 'Notion API', service: 'notion', hosts: ['api.notion.com'] },
    })
    const submitted = await admin.submitCredentialRequest(request.id, { secret: 'ntn_secret_value_abcdef123456', grant: 'once' })
    expect(submitted.request).toMatchObject({ status: 'submitted', grantScope: 'once', canSubmit: false })
    expect(submitted.credential).toMatchObject({ name: 'Notion API', policy: 'ask', secretHint: '••••3456' })
    expect(JSON.stringify(submitted)).not.toContain('ntn_secret_value_abcdef123456')
    await expect(admin.submitCredentialRequest(request.id, { secret: 'again' })).rejects.toMatchObject({ status: 409, code: 'conflict' })

    const cancelTarget = rt.vault.createRequest({
      conversationId: cnv, ticketId: null, sessionId: null, title: 'GitHub Token', reason: '需要 GitHub 只读',
      target: { type: 'vault', kind: 'api_key', name: 'GitHub Token', service: 'github', hosts: ['api.github.com'] },
    })
    const cancelled = await admin.cancelCredentialRequest(cancelTarget.id, '暂时不用')
    expect(cancelled.request).toMatchObject({ status: 'cancelled', resolvedSummary: '已取消：暂时不用' })

    // Non-admin paired device cannot manage credentials or submit cards.
    const lightPair = await makePairCode({ scopes: ['chat', 'tasks:read'] })
    const lightAuth = await NuonuoClient.pair(base, lightPair.code, { name: 'Light', kind: 'web' }, { fetch: viaApp })
    const light = new NuonuoClient({ baseUrl: base, accessToken: lightAuth.accessToken, refreshToken: lightAuth.refreshToken, fetch: viaApp })
    await expect(light.listCredentials()).rejects.toMatchObject({ status: 403, code: 'forbidden' })
    const pending = rt.vault.createRequest({
      conversationId: cnv, ticketId: null, sessionId: null, title: 'Stripe Key', reason: '需要 Stripe',
      target: { type: 'vault', kind: 'api_key', name: 'Stripe Key', service: 'stripe', hosts: ['api.stripe.com'] },
    })
    await expect(light.submitCredentialRequest(pending.id, { secret: 'sk_test_1234567890' })).rejects.toMatchObject({ status: 403, code: 'forbidden' })

    // Non-admin state snapshot carries a redacted read-only card view; admin sees canSubmit.
    const lightState = await light.state()
    expect(lightState.pendingCredentialRequests?.find(r => r.id === pending.id)).toMatchObject({ canSubmit: false, accountPreset: null, decidedBy: null })
    const adminState = await admin.state()
    expect(adminState.pendingCredentialRequests?.find(r => r.id === pending.id)).toMatchObject({ canSubmit: true })
  })
})
