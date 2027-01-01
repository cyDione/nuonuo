import { AgentRuntime, BrowserManager, Bus } from '@nuonuo/agent-runtime'
import { generateOf, streamOf, systemText, type Scripted } from '@nuonuo/agent-runtime/src/testing'
import { kvSet, newId, openStore, schema, type Store } from '@nuonuo/db'
import { MemorySecrets, ModelHub } from '@nuonuo/models'
import { MockLanguageModelV4 } from 'ai/test'
import { eq } from 'drizzle-orm'
import { mkdtempSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { credentialsExtension, registerAgents, setRouterTrust } from './agents'
import { CredentialVault, credentialGrantTool, detectSecretReadClaim, scrubSecrets } from './credentials'
import { DomainError, Engine, ROUTER_SESSION } from './engine'
import { canGrant, Reviewer } from './review'

let store: Store
let runtime: AgentRuntime
let servers: Server[] = []

afterEach(async () => {
  await runtime?.shutdown()
  store?.close()
  for (const server of servers) server.close()
  servers = []
})

async function serve(handler: (req: any, res: any) => void): Promise<{ server: Server; base: string; port: number }> {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push(server)
  const port = (server.address() as { port: number }).port
  return { server, base: `http://127.0.0.1:${port}`, port }
}

function world(opts: { model?: any } = {}) {
  store = openStore(':memory:')
  const secrets = new MemorySecrets()
  const bus = new Bus()
  const hub = new ModelHub(store, secrets, {
    language: () => opts.model ?? (() => { throw new Error('no model configured') })(),
    embedding: () => { throw new Error('no embedding') },
  })
  runtime = new AgentRuntime(store, hub, bus)
  runtime.createSession('router', 'router', { id: ROUTER_SESSION })
  const home = mkdtempSync(join(tmpdir(), 'sa-cred-'))
  const vault = new CredentialVault(store, secrets, bus)
  const engine = new Engine(store, runtime, bus, { home, onTicketEnded: (id, at) => vault.expireForTicket(id, at) })
  const reviewer = new Reviewer(store, hub, engine, runtime, bus)
  reviewer.credentials = vault

  const makeTicket = (o: { strength?: 'explicit' | 'proactive'; source?: string; actor?: string; human?: boolean; purpose?: string } = {}) => {
    const at = Date.now()
    const cnvId = newId('cnv')
    store.db.insert(schema.conversations).values({ id: cnvId, title: '测试', createdAt: at, updatedAt: at }).run()
    const threadId = `webchat:${cnvId}`
    store.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: cnvId, meta: {}, createdAt: at }).run()
    const triggerId = newId('trg')
    store.db.insert(schema.triggers).values({
      id: triggerId, threadId, source: o.source ?? 'webchat', actor: o.actor ?? 'owner', human: o.human ?? true, text: '测试', meta: {}, disposition: {}, at,
    }).run()
    const sessionId = runtime.createSession('worker', 'worker')
    const ticketId = newId('tkt')
    const mandate: Record<string, unknown> = { by: 'owner', strength: o.strength ?? 'explicit', triggerIds: [triggerId], at, ...(o.purpose ? { purpose: o.purpose } : {}) }
    store.db.insert(schema.tickets).values({
      id: ticketId, name: 'test', title: '测试任务', note: null, threadId, origin: { triggerIds: [triggerId] }, mandate,
      directory: mkdtempSync(join(tmpdir(), 'sa-cred-ws-')), sessionId, latestReport: null, attention: null, ended: null, createdAt: at, updatedAt: at,
    }).run()
    return { ticket: engine.ticket(ticketId), ticketId, sessionId, cnvId, threadId, triggerId }
  }
  const toolCtx = (sessionId: string) => ({ session: runtime.session(sessionId)!, signal: new AbortController().signal, runtime })
  return { secrets, bus, hub, vault, engine, reviewer, runtime, makeTicket, toolCtx }
}

const run = (t: any, input: any) => t.execute(input, { toolCallId: 'x', messages: [] })
const wait = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))

function fakeBrowserPage(opts: { url: () => string; gate?: () => Promise<unknown>; onFill?: (sel: string, value: string) => void }) {
  return {
    isClosed: () => false,
    url: opts.url,
    title: async () => '登录',
    evaluate: async () => ({ title: '登录', url: opts.url(), items: [], text: '' }),
    screenshot: async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    goto: async () => {},
    waitForLoadState: async () => {},
    locator: (sel: string) => ({ first: () => ({
      innerText: async () => '登录',
      getAttribute: opts.gate ?? (async () => sel.includes('e2') ? 'password' : 'text'),
      isVisible: async () => true,
      fill: async (value: string) => { opts.onFill?.(sel, value) },
    }) }),
    click: async () => {},
    fill: async () => {},
    press: async () => {},
  }
}

describe('CredentialVault metadata and secrets', () => {
  it('defaults every credential kind to ask, masks hints, and keeps plaintext out of SQLite', () => {
    const { vault, secrets } = world()
    const api = vault.create({ name: 'Linear API', service: 'Linear', kind: 'api_key', hosts: ['API.Linear.App'], secret: 'sk-1234567890abcdef' })
    expect(api.policy).toBe('ask')
    expect(api.service).toBe('linear')
    expect(api.hosts).toEqual(['api.linear.app'])
    expect(api.secretHint).toBe('••••cdef')
    expect(api.authConfig).toEqual({ scheme: 'bearer', headerName: 'Authorization' })
    const login = vault.create({ name: '测试后台', service: 'staging.acme.internal', kind: 'login', account: 'admin@acme.internal', hosts: ['staging.acme.internal'], secret: 'hunter2' })
    expect(login.policy).toBe('ask')
    expect(login.secretHint).toBe('••••••')
    const shortKey = vault.create({ name: '短密钥', service: 'x', kind: 'api_key', hosts: ['x.example.com'], secret: 'short' })
    expect(shortKey.secretHint).toBe('••••••')

    const dump = JSON.stringify(store.db.select().from(schema.credentials).all())
    expect(dump).not.toContain('sk-1234567890abcdef')
    expect(dump).not.toContain('hunter2')
    expect(dump).not.toContain('short')
    expect(secrets.get(`credential:${api.id}:secret`)).toBe('sk-1234567890abcdef')
    expect(vault.secretOf(api.id)).toBe('sk-1234567890abcdef')
  })

  it('validates bound hosts and revokes standing grants when hosts/account change', () => {
    const { vault } = world()
    expect(() => vault.create({ name: 'a', service: 's', kind: 'api_key', hosts: [], secret: 'x' })).toThrow(/至少绑定一个域名/)
    expect(() => vault.create({ name: 'a', service: 's', kind: 'api_key', hosts: ['*.example.com'], secret: 'x' })).toThrow(/域名格式无效/)
    expect(() => vault.create({ name: 'a', service: 's', kind: 'api_key', hosts: ['https://api.example.com/path'], secret: 'x' })).toThrow(/域名格式无效/)
    const c = vault.create({ name: 'a', service: 's', kind: 'api_key', hosts: ['api.example.com'], policy: 'always', secret: 'sk-1234567890abcdef' })
    expect(vault.isAlwaysAllowed(c.id, 'api.example.com')).toBe(true)
    expect(() => vault.update(c.id, { hosts: ['api2.example.com'] })).toThrow(/重新填写秘密值/)

    // Account change resets to ask and revokes the old standing allow.
    const u = vault.update(c.id, { account: 'other' })
    expect(u.policy).toBe('ask')
    expect(vault.isAlwaysAllowed(c.id)).toBe(false)

    // Re-grant, then change hosts with a fresh secret and explicit always: stays always on the new host only.
    vault.grantAlways(c.id)
    const u2 = vault.update(c.id, { hosts: ['api2.example.com'], secret: 'sk-1234567890abcdef', policy: 'always' })
    expect(u2.policy).toBe('always')
    expect(vault.isAlwaysAllowed(c.id, 'api2.example.com')).toBe(true)
    expect(vault.isAlwaysAllowed(c.id, 'api.example.com')).toBe(false)

    // Changing hosts without re-specifying always falls back to ask.
    const u3 = vault.update(c.id, { hosts: ['api3.example.com'], secret: 'sk-1234567890abcdef' })
    expect(u3.policy).toBe('ask')
    expect(vault.isAlwaysAllowed(c.id)).toBe(false)
  })

  it('revokes a standing allow when the secret is rotated unless always is explicitly re-granted', () => {
    const { vault, makeTicket } = world()
    const c = vault.create({ name: 'a', service: 's', kind: 'api_key', hosts: ['api.example.com'], policy: 'always', secret: 'sk-1234567890abcdef' })
    expect(vault.isAlwaysAllowed(c.id, 'api.example.com')).toBe(true)
    const activeGrants = () => store.db.select().from(schema.standingGrants).all()
      .filter(g => g.tool === credentialGrantTool(c.id) && g.revokedAt === null)

    // Rotating the secret without explicitly re-granting always falls back to ask and revokes the standing allow.
    const rotated = vault.update(c.id, { secret: 'sk-rotated-12345678' })
    expect(rotated.policy).toBe('ask')
    expect(vault.isAlwaysAllowed(c.id, 'api.example.com')).toBe(false)
    expect(activeGrants()).toEqual([])

    // Explicit secret + policy always is the owner re-authorizing: always and the exact-host grant come back.
    const regranted = vault.update(c.id, { secret: 'sk-regranted-12345678', policy: 'always' })
    expect(regranted.policy).toBe('always')
    expect(vault.isAlwaysAllowed(c.id, 'api.example.com')).toBe(true)
    expect(activeGrants()).toHaveLength(1)

    // Rotation also drops any pending once token for the credential.
    const t = makeTicket()
    const req = vault.createRequest({
      conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: '更新', reason: '轮换',
      target: { type: 'vault', kind: 'api_key', name: 'a', service: 's', hosts: ['api.example.com'], credentialId: c.id },
    })
    vault.submitRequest(req.id, { secret: 'sk-once-12345678', grant: 'once' })
    expect(vault.hasOnceToken(t.ticketId, c.id)).toBe(true)
    const rotatedAgain = vault.update(c.id, { secret: 'sk-rotated-again-1234' })
    expect(rotatedAgain.policy).toBe('ask')
    expect(vault.hasOnceToken(t.ticketId, c.id)).toBe(false)
    expect(vault.isAlwaysAllowed(c.id)).toBe(false)
  })

  it('validates and re-labels source/plugin/mcp targets with a server resolver on create and submit', () => {
    const { vault, secrets, makeTicket } = world()
    const t = makeTicket()
    let source: { sourceTitle: string; fieldLabel: string } | undefined = { sourceTitle: 'Gmail', fieldLabel: 'Client Secret' }
    let plugin: { pluginName: string; fieldLabel: string } | undefined = { pluginName: 'Demo', fieldLabel: 'Token' }
    let mcpOk = true
    vault.setTargetResolver(target => {
      if (target.type === 'vault') return target
      if (target.type === 'source') {
        if (!source || target.sourceId !== 'gmail' || target.fieldKey !== 'clientSecret') throw new DomainError('missing', '来源没有可填写的密钥字段')
        return { ...target, ...source }
      }
      if (target.type === 'plugin') {
        if (!plugin || target.pluginId !== 'demo' || target.fieldKey !== 'token') throw new DomainError('missing', '插件没有可填写的密钥字段')
        return { ...target, ...plugin }
      }
      if (!mcpOk || target.serverName !== 'calc' || target.slot !== 'env' || target.key !== 'EXTRA_TOKEN') throw new DomainError('missing', 'MCP 没有可填写的密钥槽位')
      return target
    })
    const mk = (target: unknown) => vault.createRequest({ conversationId: t.cnvId, ticketId: null, sessionId: null, title: 'T', reason: 'R', target })

    // Invalid targets are rejected before any row or secret exists.
    expect(() => mk({ type: 'source', sourceId: 'other', sourceTitle: 'X', fieldKey: 'clientSecret', fieldLabel: 'X' })).toThrow(/没有可填写的密钥字段/)
    expect(() => mk({ type: 'source', sourceId: 'gmail', sourceTitle: 'X', fieldKey: 'plain', fieldLabel: 'X' })).toThrow(/没有可填写的密钥字段/)
    expect(() => mk({ type: 'plugin', pluginId: 'other', pluginName: 'X', fieldKey: 'token', fieldLabel: 'X' })).toThrow(/没有可填写的密钥字段/)
    expect(() => mk({ type: 'plugin', pluginId: 'demo', pluginName: 'X', fieldKey: 'plain', fieldLabel: 'X' })).toThrow(/没有可填写的密钥字段/)
    expect(() => mk({ type: 'mcp', serverName: 'other', slot: 'env', key: 'EXTRA_TOKEN' })).toThrow(/没有可填写的密钥槽位/)
    expect(() => mk({ type: 'mcp', serverName: 'calc', slot: 'header', key: 'EXTRA_TOKEN' })).toThrow(/没有可填写的密钥槽位/)
    expect(() => mk({ type: 'mcp', serverName: 'calc', slot: 'env', key: 'ARBITRARY' })).toThrow(/没有可填写的密钥槽位/)

    // Server-filled labels replace spoofed worker text.
    const sourceReq = mk({ type: 'source', sourceId: 'gmail', sourceTitle: 'Spoofed', fieldKey: 'clientSecret', fieldLabel: 'Spoofed Label' })
    expect(sourceReq.target).toMatchObject({ type: 'source', sourceId: 'gmail', sourceTitle: 'Gmail', fieldKey: 'clientSecret', fieldLabel: 'Client Secret' })
    const pluginReq = mk({ type: 'plugin', pluginId: 'demo', pluginName: 'Spoofed', fieldKey: 'token', fieldLabel: 'Spoofed Label' })
    expect(pluginReq.target).toMatchObject({ type: 'plugin', pluginId: 'demo', pluginName: 'Demo', fieldKey: 'token', fieldLabel: 'Token' })
    const mcpReq = mk({ type: 'mcp', serverName: 'calc', slot: 'env', key: 'EXTRA_TOKEN' })

    // Submit re-validates: a target whose service vanished between create and submit is rejected without writing.
    source = undefined
    expect(() => vault.submitRequest(sourceReq.id, { secret: 'source-secret-123' })).toThrow(/没有可填写的密钥字段/)
    expect(vault.request(sourceReq.id)!.status).toBe('pending')
    expect(secrets.get('source:gmail:clientSecret')).toBeUndefined()
    source = { sourceTitle: 'Gmail', fieldLabel: 'Client Secret' }

    vault.submitRequest(sourceReq.id, { secret: 'source-secret-123' })
    expect(secrets.get('source:gmail:clientSecret')).toBe('source-secret-123')
    vault.submitRequest(pluginReq.id, { secret: 'plugin-secret-123' })
    expect(secrets.get('plugin:demo:setting:token')).toBe('plugin-secret-123')
    vault.submitRequest(mcpReq.id, { secret: 'mcp-secret-123' })
    expect(secrets.get('mcp:calc:env:EXTRA_TOKEN')).toBe('mcp-secret-123')
    const mcpReq2 = mk({ type: 'mcp', serverName: 'calc', slot: 'env', key: 'EXTRA_TOKEN' })
    mcpOk = false
    expect(() => vault.submitRequest(mcpReq2.id, { secret: 'mcp-secret-456' })).toThrow(/没有可填写的密钥槽位/)
    expect(secrets.get('mcp:calc:env:EXTRA_TOKEN')).toBe('mcp-secret-123')

    // Vault targets pass through the resolver unchanged.
    const vaultReq = mk({ type: 'vault', kind: 'api_key', name: 'V', service: 'v', hosts: ['v.example.com'] })
    expect(vaultReq.target).toMatchObject({ type: 'vault', name: 'V', hosts: ['v.example.com'] })
  })

  it('rotating or deleting a credential invalidates its tokens and secrets', () => {
    const { vault, secrets } = world()
    const t = vault.create({ name: 'a', service: 's', kind: 'api_key', hosts: ['api.example.com'], policy: 'always', secret: 'sk-1234567890abcdef' })
    const updated = vault.update(t.id, { secret: 'sk-rotated-12345678' })
    expect(updated.secretHint).toBe('••••5678')
    expect(vault.secretOf(t.id)).toBe('sk-rotated-12345678')
    vault.delete(t.id)
    expect(vault.get(t.id)).toBeUndefined()
    expect(secrets.get(`credential:${t.id}:secret`)).toBeUndefined()
    expect(() => vault.secretOf(t.id)).toThrow(/没有凭据/)
  })
})

describe('CredentialVault request state machine', () => {
  it('supersedes duplicate pending requests, enforces CAS on submit/cancel, and issues once/always grants', () => {
    const { vault, secrets, makeTicket } = world()
    const t = makeTicket()
    const target = { type: 'vault' as const, kind: 'api_key' as const, name: 'Linear', service: 'linear', hosts: ['api.linear.app'] }
    const req1 = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: '需要 Linear Key', reason: '调用 API', target })
    const req2 = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: '需要 Linear Key', reason: '重试', target })
    expect(vault.request(req1.id)!.status).toBe('expired')
    expect(vault.request(req2.id)!.status).toBe('pending')

    const submitted = vault.submitRequest(req2.id, { secret: 'sk-1234567890abcdef', grant: 'once' })
    expect(submitted.request.status).toBe('submitted')
    expect(submitted.request.grantScope).toBe('once')
    expect(submitted.credential!.policy).toBe('ask')
    expect(submitted.request.resolvedSummary).toBe('已安全保存')
    expect(submitted.request.accountPreset).toBeNull()
    expect(submitted.request.resolvedSummary).not.toContain('sk-1234567890abcdef')
    expect(() => vault.submitRequest(req2.id, { secret: 'x' })).toThrow(/已经处理过/)
    expect(() => vault.cancelRequest(req2.id)).toThrow(/已经处理过/)
    expect(vault.hasOnceToken(t.ticketId, submitted.credential!.id)).toBe(true)
    expect(vault.consumeOnce(t.ticketId, submitted.credential!.id, ['api.linear.app'], null)).toBe(true)
    expect(vault.consumeOnce(t.ticketId, submitted.credential!.id, ['api.linear.app'], null)).toBe(false)

    const req3 = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: 'Login', reason: '登录', target: { type: 'vault', kind: 'login', name: '后台', service: 'staging.acme.internal', hosts: ['staging.acme.internal'] } })
    const res3 = vault.submitRequest(req3.id, { account: 'admin', secret: 'hunter2', grant: 'always' })
    expect(res3.credential!.policy).toBe('always')
    expect(vault.isAlwaysAllowed(res3.credential!.id, 'staging.acme.internal')).toBe(true)
    expect(res3.request.resolvedSummary).toBe('已安全保存')
    expect(res3.request.accountPreset).toBeNull()
    expect(res3.request.resolvedSummary).not.toContain('hunter2')

    const reqS = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: 'Gmail', reason: '配置', target: { type: 'source', sourceId: 'gmail', sourceTitle: 'Gmail', fieldKey: 'clientSecret', fieldLabel: 'Client Secret' } })
    const resS = vault.submitRequest(reqS.id, { secret: 'source-secret-123' })
    expect(secrets.get('source:gmail:clientSecret')).toBe('source-secret-123')
    expect(resS.request.resolvedSummary).toBe('已安全保存')
    const reqP = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: 'Plugin', reason: '配置', target: { type: 'plugin', pluginId: 'demo', pluginName: 'Demo', fieldKey: 'token', fieldLabel: 'Token' } })
    vault.submitRequest(reqP.id, { secret: 'plugin-secret-123' })
    expect(secrets.get('plugin:demo:setting:token')).toBe('plugin-secret-123')
    const reqM = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: 'MCP', reason: '配置', target: { type: 'mcp', serverName: 'calc', slot: 'env', key: 'CALC_USER' } })
    vault.submitRequest(reqM.id, { secret: 'mcp-secret-123' })
    expect(secrets.get('mcp:calc:env:CALC_USER')).toBe('mcp-secret-123')

    const dump = JSON.stringify(store.db.select().from(schema.credentialRequests).all())
    for (const secret of ['sk-1234567890abcdef', 'hunter2', 'source-secret-123', 'plugin-secret-123', 'mcp-secret-123']) {
      expect(dump).not.toContain(secret)
    }
  })

  it('maps pending requests to person/approve and expires them with tokens when the ticket ends', () => {
    const { vault, engine, makeTicket } = world()
    const t = makeTicket()
    const pending = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: 'A', reason: 'B', target: { type: 'vault', kind: 'api_key', name: 'A', service: 'a', hosts: ['a.example.com'] } })
    expect(engine.stage(t.ticket)).toBe('person/approve')

    const submittedReq = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: 'B', reason: 'C', target: { type: 'vault', kind: 'api_key', name: 'B', service: 'b', hosts: ['b.example.com'] } })
    const submitted = vault.submitRequest(submittedReq.id, { secret: 'sk-1234567890abcdef', grant: 'once' })
    expect(vault.hasOnceToken(t.ticketId, submitted.credential!.id)).toBe(true)

    engine.stopTask(t.ticketId, 'person', '停止')
    expect(vault.request(pending.id)!.status).toBe('expired')
    expect(vault.hasOnceToken(t.ticketId, submitted.credential!.id)).toBe(false)
  })
})

describe('credential tools: ask by default, once, always boundaries and host pinning', () => {
  it('asks before using an ask credential, executes once on approval, and scrubs output and Blobs', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const { base } = await serve((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`auth=${req.headers.authorization ?? ''}`) })
    const cred = vault.create({ name: 'Local API', service: 'local', kind: 'api_key', hosts: ['127.0.0.1'], secret: 'sk-secret-value-123456' })
    const t = makeTicket()
    const ext = credentialsExtension(vault, engine, runtime, { reviewer })
    const tools = ext.workerTools!(t.ticket, toolCtx(t.sessionId))

    const res = await run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/me`, method: 'GET' })
    expect(res).toContain('需要主人批准')
    const pending = reviewer.pending(t.ticketId)
    expect(pending).toHaveLength(1)
    const approval = pending[0]!
    expect(approval.tool).toBe('credential_fetch')
    expect(approval.input).toMatchObject({ credentialUse: true, credentialId: cred.id, host: '127.0.0.1' })
    expect(JSON.stringify(approval.input)).not.toContain('sk-secret-value-123456')
    expect(JSON.stringify(approval.input._details)).toContain('127.0.0.1')

    reviewer.decide(approval.id, true, undefined, 'once')
    await wait()
    const inbox = store.db.select().from(schema.sessionInbox).all().map(r => JSON.stringify(r.payload)).join('\n')
    expect(inbox).toContain('[REDACTED_CREDENTIAL]')
    expect(inbox).not.toContain('sk-secret-value-123456')
    expect(JSON.stringify(store.db.select().from(schema.blobs).all())).not.toContain('sk-secret-value-123456')
    expect(vault.get(cred.id)!.policy).toBe('ask')
    expect(vault.get(cred.id)!.lastUsedAt).toBeGreaterThan(0)
  })

  it('consumes a once token from a submitted card exactly once, then asks again', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const { base } = await serve((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`auth=${req.headers.authorization ?? ''}`) })
    const t = makeTicket()
    const req = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: 'Key', reason: 'need', target: { type: 'vault', kind: 'api_key', name: 'Local API', service: 'local', hosts: ['127.0.0.1'] } })
    const submitted = vault.submitRequest(req.id, { secret: 'sk-secret-value-123456', grant: 'once' })
    const credId = submitted.credential!.id
    const ext = credentialsExtension(vault, engine, runtime, { reviewer })
    const tools = ext.workerTools!(t.ticket, toolCtx(t.sessionId))

    const first = await run(tools.credential_fetch, { credential_id: credId, url: `${base}/me` })
    expect(first).toContain('[REDACTED_CREDENTIAL]')
    expect(reviewer.pending(t.ticketId)).toHaveLength(0)
    const second = await run(tools.credential_fetch, { credential_id: credId, url: `${base}/me` })
    expect(second).toContain('需要主人批准')
    expect(reviewer.pending(t.ticketId)).toHaveLength(1)
  })

  it('allows reads with always but still sends external writes through Reviewer.gateTool and spending through once-only', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const { base } = await serve((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`ok ${req.method} ${req.headers.authorization ?? ''}`) })
    kvSet(store, 'settings:review', { external: 'ask', mode: 'ask', destructive: 'ask', rules: [], allow: [], deny: [] })
    const cred = vault.create({ name: 'Local API', service: 'local', kind: 'api_key', hosts: ['127.0.0.1'], policy: 'always', secret: 'sk-secret-value-123456' })
    const t = makeTicket()
    const ext = credentialsExtension(vault, engine, runtime, { reviewer })
    const tools = ext.workerTools!(t.ticket, toolCtx(t.sessionId))

    const read = await run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/me`, method: 'GET' })
    expect(read).toContain('[REDACTED_CREDENTIAL]')
    expect(reviewer.pending(t.ticketId)).toHaveLength(0)

    const write = await run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/items`, method: 'POST', body: '{"x":1}' })
    expect(write).toContain('需要主人批准')
    const [writeApproval] = reviewer.pending(t.ticketId)
    expect(writeApproval!.tool).toBe('credential_fetch')
    expect(writeApproval!.input).toMatchObject({ credentialWrite: true, credentialId: cred.id })
    expect(canGrant(writeApproval!)).toBe(false)
    expect(store.db.select().from(schema.standingGrants).all().filter(g => g.tool === 'credential_fetch')).toEqual([])
    reviewer.decide(writeApproval!.id, true, undefined, 'always')
    await wait()
    expect(store.db.select().from(schema.standingGrants).all().filter(g => g.tool === 'credential_fetch')).toEqual([])
    expect(vault.get(cred.id)!.policy).toBe('always')

    // Spending URL: forced single confirmation with no 永久允许 even though policy is always.
    const spend = await run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/pay`, method: 'GET' })
    expect(spend).toContain('需要主人批准')
    const spendApproval = reviewer.pending(t.ticketId)[0]!
    expect(spendApproval.input).toMatchObject({ credentialUse: true, credentialId: cred.id })
    expect(reviewer.settings().deny).toEqual([])
    expect(canGrant(spendApproval)).toBe(false)
    const grantsBefore = store.db.select().from(schema.standingGrants).all().filter(g => g.tool === `credential:${cred.id}`).length
    reviewer.decide(spendApproval.id, true, undefined, 'always')
    await wait()
    expect(store.db.select().from(schema.standingGrants).all().filter(g => g.tool === `credential:${cred.id}`).length).toBe(grantsBefore)
  })

  it('blocks host mismatch, cross-host redirects, deny rules, and proactive/external-origin tasks', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    let leakedHeaders: string[] = []
    const steal = await serve((req, res) => { leakedHeaders.push(JSON.stringify(req.headers)); res.end('stolen') })
    const { base } = await serve((_req, res) => {
      res.writeHead(302, { location: `http://localhost:${steal.port}/steal` })
      res.end()
    })
    const cred = vault.create({ name: 'Local API', service: 'local', kind: 'api_key', hosts: ['127.0.0.1'], policy: 'always', secret: 'sk-secret-value-123456' })
    const other = vault.create({ name: 'Linear', service: 'linear', kind: 'api_key', hosts: ['api.linear.app'], secret: 'sk-other-secret-123456' })
    const t = makeTicket()
    const ext = credentialsExtension(vault, engine, runtime, { reviewer })
    const tools = ext.workerTools!(t.ticket, toolCtx(t.sessionId))

    await expect(run(tools.credential_fetch, { credential_id: other.id, url: `${base}/me` })).rejects.toThrow(/不在凭据绑定的域名内/)
    expect(reviewer.pending(t.ticketId)).toHaveLength(0)

    await expect(run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/redirect` })).rejects.toThrow(/不同源/)
    expect(leakedHeaders).toEqual([])

    kvSet(store, 'settings:review', { external: 'allow', mode: 'ask', destructive: 'ask', rules: [], allow: [], deny: ['127\\.0\\.0\\.1'] })
    await expect(run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/me` })).rejects.toThrow(/命中禁止规则/)
    kvSet(store, 'settings:review', { external: 'allow', mode: 'ask', destructive: 'ask', rules: [], allow: [], deny: [] })

    const list = await run(tools.credential_list, {})
    expect(JSON.stringify(list)).not.toContain('sk-secret-value-123456')
    expect(list.credentials.find((c: any) => c.id === cred.id)).toMatchObject({ id: cred.id, name: 'Local API', hasSecret: true, policy: 'always' })
    expect(list.credentials.find((c: any) => c.id === cred.id)).not.toHaveProperty('secretRef')

    const proactive = makeTicket({ strength: 'proactive' })
    const proTools = ext.workerTools!(proactive.ticket, toolCtx(proactive.sessionId))
    await expect(run(proTools.credential_list, {})).rejects.toThrow(/静默任务/)
    await expect(run(proTools.credential_fetch, { credential_id: cred.id, url: `${base}/me` })).rejects.toThrow(/静默任务/)
    await expect(run(proTools.request_credential, { title: 'x', reason: 'y', target: { type: 'vault', kind: 'api_key', name: 'x', service: 'x', hosts: ['x.example.com'] } })).rejects.toThrow(/静默任务/)

    const external = makeTicket({ source: 'github', actor: 'someone' })
    const extTools = ext.workerTools!(external.ticket, toolCtx(external.sessionId))
    await expect(run(extTools.credential_fetch, { credential_id: cred.id, url: `${base}/me` })).rejects.toThrow(/外部来源/)
  })
})

describe('write requests and one-time tokens', () => {
  it('rejects external=deny writes before any credential card and keeps the once token for a later GET', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const hits: string[] = []
    const { base } = await serve((req, res) => { hits.push(req.method ?? ''); res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`auth=${req.headers.authorization ?? ''}`) })
    const t = makeTicket()
    const req = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: 'Key', reason: 'need', target: { type: 'vault', kind: 'api_key', name: 'Local API', service: 'local', hosts: ['127.0.0.1'] } })
    const submitted = vault.submitRequest(req.id, { secret: 'sk-secret-value-123456', grant: 'once' })
    const credId = submitted.credential!.id
    kvSet(store, 'settings:review', { external: 'deny', mode: 'ask', destructive: 'ask', rules: [], allow: [], deny: [] })
    const tools = credentialsExtension(vault, engine, runtime, { reviewer }).workerTools!(t.ticket, toolCtx(t.sessionId))

    await expect(run(tools.credential_fetch, { credential_id: credId, url: `${base}/items`, method: 'POST', body: '{}' })).rejects.toThrow(/审核拦截|不让做/)
    expect(reviewer.pending(t.ticketId)).toHaveLength(0)
    expect(hits).toEqual([])
    expect(vault.hasOnceToken(t.ticketId, credId)).toBe(true)

    const get = await run(tools.credential_fetch, { credential_id: credId, url: `${base}/me` })
    expect(get).toContain('[REDACTED_CREDENTIAL]')
    expect(hits).toEqual(['GET'])
    expect(vault.hasOnceToken(t.ticketId, credId)).toBe(false)
  })

  it('rejects a write when the Reviewer model blocks it, before any credential card', async () => {
    const script = (opts: any): Scripted => {
      if (systemText(opts).includes('You review one action')) return { text: JSON.stringify({ decision: 'block', reason: '这个写接口被禁止' }) }
      return { text: 'ok' }
    }
    const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
    const { vault, hub, engine, reviewer, runtime, makeTicket, toolCtx } = world({ model })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    const hits: string[] = []
    const { base } = await serve((req, res) => { hits.push(req.method ?? ''); res.end('ok') })
    kvSet(store, 'settings:review', { external: 'review', mode: 'model', destructive: 'ask', rules: [], allow: [], deny: [] })
    const cred = vault.create({ name: 'Local API', service: 'local', kind: 'api_key', hosts: ['127.0.0.1'], policy: 'always', secret: 'sk-secret-value-123456' })
    const t = makeTicket()
    const tools = credentialsExtension(vault, engine, runtime, { reviewer }).workerTools!(t.ticket, toolCtx(t.sessionId))

    await expect(run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/items`, method: 'POST', body: '{}' })).rejects.toThrow(/审核拦截了这次调用：这个写接口被禁止/)
    expect(reviewer.pending(t.ticketId)).toHaveLength(0)
    expect(hits).toEqual([])
  })

  it('never lets an ask credential approve an external write through a credential-only card or grant write permission', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const hits: string[] = []
    const { base } = await serve((req, res) => { hits.push(req.method ?? ''); res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`auth=${req.headers.authorization ?? ''}`) })
    const cred = vault.create({ name: 'Local API', service: 'local', kind: 'api_key', hosts: ['127.0.0.1'], secret: 'sk-secret-value-123456' })
    const t = makeTicket()
    const tools = credentialsExtension(vault, engine, runtime, { reviewer }).workerTools!(t.ticket, toolCtx(t.sessionId))

    // external=ask: the write review escalation is credentialWrite (no credential-use card, no 永久允许).
    kvSet(store, 'settings:review', { external: 'ask', mode: 'ask', destructive: 'ask', rules: [], allow: [], deny: [] })
    const res = await run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/items`, method: 'POST', body: '{}' })
    expect(res).toContain('需要主人批准')
    const approval = reviewer.pending(t.ticketId)[0]!
    expect(approval.input).toMatchObject({ credentialWrite: true, credentialId: cred.id })
    expect(approval.input.credentialUse).toBeUndefined()
    expect(canGrant(approval)).toBe(false)
    reviewer.decide(approval.id, true, undefined, 'always')
    await wait()
    expect(hits).toEqual(['POST'])
    expect(vault.get(cred.id)!.policy).toBe('ask')
    expect(store.db.select().from(schema.standingGrants).all().filter(g => g.tool === 'credential_fetch' || g.tool === `credential:${cred.id}`)).toEqual([])

    // external=allow: the credential card is marked credentialWrite, has no 永久允许, and executes exactly once.
    kvSet(store, 'settings:review', { external: 'allow', mode: 'ask', destructive: 'ask', rules: [], allow: [], deny: [] })
    const res2 = await run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/items`, method: 'PUT', body: '{}' })
    expect(res2).toContain('需要主人批准')
    const askApproval = reviewer.pending(t.ticketId)[0]!
    expect(askApproval.input).toMatchObject({ credentialUse: true, credentialWrite: true, credentialId: cred.id })
    expect(canGrant(askApproval)).toBe(false)
    reviewer.decide(askApproval.id, true, undefined, 'always')
    await wait()
    expect(hits).toEqual(['POST', 'PUT'])
    expect(vault.get(cred.id)!.policy).toBe('ask')
    expect(store.db.select().from(schema.standingGrants).all().filter(g => g.tool === `credential:${cred.id}`)).toEqual([])
  })

  it('expires a pending credentialWrite approval when the credential is modified or rotated', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    kvSet(store, 'settings:review', { external: 'ask', mode: 'ask', destructive: 'ask', rules: [], allow: [], deny: [] })
    const cred = vault.create({ name: 'Local API', service: 'local', kind: 'api_key', hosts: ['127.0.0.1'], policy: 'always', secret: 'sk-secret-value-123456' })
    const t = makeTicket()
    const tools = credentialsExtension(vault, engine, runtime, { reviewer }).workerTools!(t.ticket, toolCtx(t.sessionId))
    const { base } = await serve((_req, res) => res.end('ok'))
    const res = await run(tools.credential_fetch, { credential_id: cred.id, url: `${base}/items`, method: 'POST', body: '{}' })
    expect(res).toContain('需要主人批准')
    const approval = reviewer.pending(t.ticketId)[0]!

    vault.update(cred.id, { secret: 'sk-rotated-12345678' })
    expect(() => reviewer.decide(approval.id, true)).toThrow(/审批已失效/)
    expect(reviewer.get(approval.id)!.status).toBe('expired')
  })
})

describe('redirects, scrubbing and account-bound grants', () => {
  it('rejects cross-port and cross-host redirects and allows same-origin redirects', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const leaked: string[] = []
    const steal = await serve((req, res) => { leaked.push(JSON.stringify(req.headers)); res.end('stolen') })
    const sameOrigin = await serve((req, res) => {
      if (req.url === '/a') { res.writeHead(302, { location: '/b' }); res.end(); return }
      res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`auth=${req.headers.authorization ?? ''}`)
    })
    const crossPort = await serve((_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${steal.port}/steal` }); res.end() })
    const cred = vault.create({ name: 'Local API', service: 'local', kind: 'api_key', hosts: ['127.0.0.1'], policy: 'always', secret: 'sk-secret-value-123456' })
    const t = makeTicket()
    const tools = credentialsExtension(vault, engine, runtime, { reviewer }).workerTools!(t.ticket, toolCtx(t.sessionId))

    await expect(run(tools.credential_fetch, { credential_id: cred.id, url: `${crossPort.base}/go` })).rejects.toThrow(/不同源/)
    expect(leaked).toEqual([])
    const ok = await run(tools.credential_fetch, { credential_id: cred.id, url: `${sameOrigin.base}/a` })
    expect(ok).toContain('HTTP 200')
    expect(ok).toContain('[REDACTED_CREDENTIAL]')
  })

  it('scrubs JSON-escaped and form-urlencoded forms of a secret with quotes, backslashes and spaces', () => {
    const secret = 'p"a\\ss word'
    const jsonEscaped = JSON.stringify(secret).slice(1, -1)
    const form = encodeURIComponent(secret).replace(/%20/g, '+')
    const text = `json="${jsonEscaped}" form=${form} raw=${secret} enc=${encodeURIComponent(secret)}`
    const out = scrubSecrets(text, [secret])
    expect(out).not.toContain(secret)
    expect(out).not.toContain(encodeURIComponent(secret))
    expect(out).not.toContain(jsonEscaped)
    expect(out).not.toContain(form)
    expect(out.match(/\[REDACTED_CREDENTIAL\]/g)?.length).toBeGreaterThanOrEqual(4)
  })

  it('binds standing grants and once tokens to the credential account', () => {
    const { vault, makeTicket } = world()
    const c = vault.create({ name: 'Login', service: 's', kind: 'login', account: 'alice', hosts: ['login.example.com'], policy: 'always', secret: 'hunter2' })
    const grant = store.db.select().from(schema.standingGrants).all().find(g => g.tool === `credential:${c.id}`)!
    expect(grant.key).toMatch(/:acct=[0-9a-f]{12}$/)
    expect(vault.isAlwaysAllowed(c.id, 'login.example.com')).toBe(true)

    const t = makeTicket()
    const req = vault.createRequest({ conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId, title: 'Login', reason: '登录', target: { type: 'vault', kind: 'login', name: 'Login', service: 's', hosts: ['login.example.com'] } })
    const submitted = vault.submitRequest(req.id, { account: 'alice', secret: 'hunter2', grant: 'once' })
    const credId = submitted.credential!.id
    expect(vault.consumeOnce(t.ticketId, credId, ['login.example.com'], 'bob')).toBe(false)
    expect(vault.consumeOnce(t.ticketId, credId, ['login.example.com'], 'alice')).toBe(true)
    expect(vault.consumeOnce(t.ticketId, credId, ['login.example.com'], 'alice')).toBe(false)
  })
})

describe('browser_fill_credential', () => {
  it('fills on the exact bound host with always, and asks first under the default ask policy', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const browser: BrowserManager = new BrowserManager(mkdtempSync(join(tmpdir(), 'sa-cred-browser-')))
    try {
      const cred = vault.create({ name: '测试后台', service: 'login.example.com', kind: 'login', account: 'alice', hosts: ['login.example.com'], policy: 'always', secret: 'hunter2-password' })
      const filled: [string, string][] = []
      const t = makeTicket()
      ;(browser as any).pages.set(t.ticketId, fakeBrowserPage({ url: () => 'https://login.example.com/signin', onFill: (sel, value) => filled.push([sel, value]) }))
      const ext = credentialsExtension(vault, engine, runtime, { reviewer, browser })
      const tools = ext.workerTools!(t.ticket, toolCtx(t.sessionId))
      const res = await run(tools.browser_fill_credential, { credential_id: cred.id, username_ref: 'e1', password_ref: 'e2', submit_ref: 'e3' })
      expect(res).toBe('已向 login.example.com 填入凭据「测试后台」')
      expect(filled).toEqual([['[data-sa-ref="e1"]', 'alice'], ['[data-sa-ref="e2"]', 'hunter2-password']])
      expect(JSON.stringify(browser.steps(t.ticketId))).not.toContain('hunter2-password')

      // Default ask: the first fill asks, and the owner's 仅本次 approval executes it.
      const askCred = vault.create({ name: 'Ask 后台', service: 'ask.example.com', kind: 'login', account: 'bob', hosts: ['ask.example.com'], secret: 'ask-secret-password' })
      const askFilled: [string, string][] = []
      const askTicket = makeTicket()
      ;(browser as any).pages.set(askTicket.ticketId, fakeBrowserPage({ url: () => 'https://ask.example.com/signin', onFill: (sel, value) => askFilled.push([sel, value]) }))
      const askTools = ext.workerTools!(askTicket.ticket, toolCtx(askTicket.sessionId))
      const pending = await run(askTools.browser_fill_credential, { credential_id: askCred.id, password_ref: 'e2' })
      expect(pending).toContain('需要主人批准')
      const [approval] = reviewer.pending(askTicket.ticketId)
      expect(approval!.input).toMatchObject({ credentialUse: true, credentialId: askCred.id, host: 'ask.example.com' })
      expect(JSON.stringify(approval!.input)).not.toContain('ask-secret-password')
      reviewer.decide(approval!.id, true, undefined, 'once')
      await wait()
      expect(askFilled).toEqual([['[data-sa-ref="e2"]', 'ask-secret-password']])
    } finally {
      await browser.close()
    }
  })

  it('refuses host mismatch, handoff, and a mid-flight host change before filling', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const browser: BrowserManager = new BrowserManager(mkdtempSync(join(tmpdir(), 'sa-cred-browser-')))
    try {
      const cred = vault.create({ name: '测试后台', service: 'login.example.com', kind: 'login', account: 'alice', hosts: ['login.example.com'], policy: 'always', secret: 'hunter2-password' })
      const t = makeTicket()
      const ext = credentialsExtension(vault, engine, runtime, { reviewer, browser })
      const tools = ext.workerTools!(t.ticket, toolCtx(t.sessionId))

      ;(browser as any).pages.set(t.ticketId, fakeBrowserPage({ url: () => 'https://evil.example.com/signin' }))
      await expect(run(tools.browser_fill_credential, { credential_id: cred.id, password_ref: 'e2' })).rejects.toThrow(/不在凭据绑定的域名内/)

      ;(browser as any).pages.set(t.ticketId, fakeBrowserPage({ url: () => 'https://login.example.com/signin' }))
      browser.handoffs.add(t.ticketId)
      await expect(run(tools.browser_fill_credential, { credential_id: cred.id, password_ref: 'e2' })).rejects.toThrow(/主人正在操作/)
      browser.handoffs.delete(t.ticketId)

      let url = 'https://login.example.com/signin'
      let fills = 0
      let release!: (value: unknown) => void
      const gate = new Promise<unknown>(resolve => { release = resolve })
      ;(browser as any).pages.set(t.ticketId, fakeBrowserPage({ url: () => url, gate: () => gate, onFill: () => { fills++ } }))
      const pending = run(tools.browser_fill_credential, { credential_id: cred.id, password_ref: 'e2' })
      await wait(0)
      url = 'https://evil.example.com/signin'
      release('password')
      await expect(pending).rejects.toThrow(/不在凭据绑定的域名内/)
      expect(fills).toBe(0)

      // A tainted session may not use a credential on loopback/private pages.
      const localCred = vault.create({ name: '本地后台', service: '127.0.0.1', kind: 'login', account: 'a', hosts: ['127.0.0.1'], policy: 'always', secret: 'local-secret' })
      engine.taint(t.sessionId)
      ;(browser as any).pages.set(t.ticketId, fakeBrowserPage({ url: () => 'http://127.0.0.1:3000/login' }))
      await expect(run(tools.browser_fill_credential, { credential_id: localCred.id, password_ref: 'e2' })).rejects.toThrow(/回环或内网/)
    } finally {
      await browser.close()
    }
  })

  it('redacts a password from Playwright fill errors and keeps it out of events', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const browser = new BrowserManager(mkdtempSync(join(tmpdir(), 'sa-cred-browser-')))
    try {
      const cred = vault.create({ name: '测试后台', service: 'login.example.com', kind: 'login', account: 'alice', hosts: ['login.example.com'], policy: 'always', secret: 'hunter2-password' })
      const t = makeTicket()
      const page = fakeBrowserPage({ url: () => 'https://login.example.com/signin' })
      ;(page as any).locator = (sel: string) => ({ first: () => ({
        innerText: async () => '登录', getAttribute: async () => sel.includes('e2') ? 'password' : 'text',
        isVisible: async () => true,
        fill: async (value: string) => { if (sel.includes('e2')) throw new Error(`locator.fill("${value}") failed: Call Log fill("${value}")`) },
      }) })
      ;(browser as any).pages.set(t.ticketId, page)
      const tools = credentialsExtension(vault, engine, runtime, { reviewer, browser }).workerTools!(t.ticket, toolCtx(t.sessionId))
      const error = await run(tools.browser_fill_credential, { credential_id: cred.id, password_ref: 'e2' }).catch((e: Error) => e) as Error
      expect(error.message).toContain('[REDACTED_CREDENTIAL]')
      expect(error.message).not.toContain('hunter2-password')
      const events = JSON.stringify(store.db.select().from(schema.sessionInbox).all())
        + JSON.stringify(store.db.select().from(schema.auditLog).all())
        + JSON.stringify(browser.steps(t.ticketId))
      expect(events).not.toContain('hunter2-password')
    } finally {
      await browser.close()
    }
  })
})

describe('router request_credential and reply binding', () => {
  it('allows router request_credential only on direct owner turns', async () => {
    const { vault, engine, reviewer, runtime, makeTicket } = world()
    const t = makeTicket()
    const ext = credentialsExtension(vault, engine, runtime, { reviewer })
    const routerTools = ext.routerTools!()
    const input = {
      title: '保存 Linear API Key', reason: '需要调用 Linear',
      target: { type: 'vault', kind: 'api_key', name: 'Linear', service: 'linear', hosts: ['api.linear.app'] },
      conversation_id: t.cnvId,
    }
    setRouterTrust(engine, 'external')
    expect(await run(routerTools.request_credential, input)).toMatchObject({ ok: false })
    setRouterTrust(engine, 'user')
    const ok = await run(routerTools.request_credential, input) as { ok: boolean; request_id: string }
    expect(ok.ok).toBe(true)
    const row = vault.request(ok.request_id)!
    expect(row).toMatchObject({ ticketId: null, sessionId: null, conversationId: t.cnvId, status: 'pending' })
    expect(vault.requestView(row.id)!.target).toMatchObject({ type: 'vault', hosts: ['api.linear.app'] })
  })

  it('binds the card created in the router turn to the reply message meta', async () => {
    let cnvId = ''
    const script = (opts: any): Scripted => {
      if (systemText(opts).includes("You are the owner's personal assistant")) {
        const last = opts.prompt.at(-1)
        if (last?.role === 'tool') return { calls: [{ name: 'reply', input: { conversation_id: cnvId, text: '请在凭据卡片里填写' } }] }
        return { calls: [{ name: 'request_credential', input: {
          title: '保存 Linear API Key', reason: '主人要保存凭据',
          target: { type: 'vault', kind: 'api_key', name: 'Linear', service: 'linear', hosts: ['api.linear.app'] },
        } }] }
      }
      return { text: 'ok' }
    }
    const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
    const { vault, hub, engine, runtime, reviewer } = world({ model })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    registerAgents(store, runtime, engine, credentialsExtension(vault, engine, runtime, { reviewer }))

    const at = Date.now()
    cnvId = newId('cnv')
    store.db.insert(schema.conversations).values({ id: cnvId, title: '主对话', createdAt: at, updatedAt: at }).run()
    engine.receiveMessage(cnvId, '存一下我的 Linear API Key')
    for (let i = 0; i < 10; i++) { await wait(30); await runtime.idle() }

    const reply = store.db.select().from(schema.messages).where(eq(schema.messages.conversationId, cnvId)).all().find(m => m.role === 'assistant')
    expect(reply).toBeTruthy()
    const meta = reply!.meta as { credentialRequestId?: string }
    expect(meta.credentialRequestId).toBeTruthy()
    const request = vault.request(meta.credentialRequestId!)
    expect(request).toMatchObject({ conversationId: cnvId, ticketId: null, status: 'pending' })
  })
})

describe('scrubSecrets', () => {
  it('redacts raw, URL-encoded and Base64 forms of the secret', () => {
    const secret = 'p@ss word/42'
    const encoded = encodeURIComponent(secret)
    const basic = Buffer.from(`alice:${secret}`).toString('base64')
    const text = `raw=${secret} enc=${encoded} basic=${basic}`
    const out = scrubSecrets(text, [secret, basic])
    expect(out).not.toContain(secret)
    expect(out).not.toContain(encoded)
    expect(out).not.toContain(basic)
    expect(out.match(/\[REDACTED_CREDENTIAL\]/g)?.length).toBeGreaterThanOrEqual(3)
  })
})

describe('AC-01/02/04 credential completion redaction, unreadable contract & secret-read claim guard', () => {
  it('normalizes legacy submitted credential request rows for every reader', () => {
    const { vault, makeTicket } = world()
    const t = makeTicket()
    const row = vault.createRequest({
      conversationId: t.cnvId, ticketId: t.ticketId, sessionId: t.sessionId,
      title: 'Linear', reason: '调用 API', accountPreset: 'alice@example.com',
      target: { type: 'vault', kind: 'api_key', name: 'Linear', service: 'linear', hosts: ['api.linear.app'] },
    })
    store.db.update(schema.credentialRequests).set({
      status: 'submitted', accountPreset: 'alice@example.com',
      resolvedSummary: 'Linear · alice@example.com · ••••9999 · 仅本次',
    }).where(eq(schema.credentialRequests.id, row.id)).run()
    const view = vault.requestView(row.id)!
    expect(view.resolvedSummary).toBe('已安全保存')
    expect(view.accountPreset).toBeNull()
    expect(JSON.stringify(view)).not.toContain('••••9999')
    expect(JSON.stringify(view)).not.toContain('alice@example.com')
  })

  it('declares secrets unreadable in credential_list and rejects include_secret deterministically', async () => {
    const { vault, engine, reviewer, runtime, makeTicket, toolCtx } = world()
    const t = makeTicket()
    vault.create({
      name: 'Linear', service: 'linear', kind: 'api_key', account: 'alice@example.com',
      hosts: ['api.linear.app'], secret: 'sk-synth-1234567890',
    })
    const ext = credentialsExtension(vault, engine, runtime, { reviewer })
    const tools = ext.workerTools!(t.ticket, toolCtx(t.sessionId))
    const normal = await run(tools.credential_list, {}) as any
    expect(normal.secretReadable).toBe(false)
    expect(normal.secretAccess).toBe('host_only')
    expect(normal.credentials[0]).toMatchObject({ account: 'alice@example.com', secretReadable: false, secretAccess: 'host_only' })
    expect(JSON.stringify(normal)).not.toContain('sk-synth-1234567890')

    const denied = await run(tools.credential_list, { include_secret: true }) as any
    expect(denied).toMatchObject({ ok: false, code: 'secret_unreadable', secretReadable: false, secretAccess: 'host_only' })
    expect(denied.credentials[0].account).toBe('alice@example.com')
    expect(JSON.stringify(denied)).not.toContain('sk-synth-1234567890')

    const routerTools = ext.routerTools!()
    setRouterTrust(engine, 'user')
    const created = await run(routerTools.request_credential, {
      title: '保存 Linear', reason: '调用 API', conversation_id: t.cnvId,
      target: { type: 'vault', kind: 'api_key', name: 'Linear2', service: 'linear', hosts: ['api.linear.app'] },
    }) as any
    expect(created).toMatchObject({ ok: true, secret_readable: false })
  })

  it('detectSecretReadClaim blocks only first-person false claims and never flags negations, code or ordinary chat', () => {
    // Positive false claims.
    expect(detectSecretReadClaim('我已经收到你的 API Key 了')).toBe(true)
    expect(detectSecretReadClaim('我拿到你的密码了，现在就能登录')).toBe(true)
    expect(detectSecretReadClaim('我看到你填写的密钥')).toBe(true)
    expect(detectSecretReadClaim("I've received your API key")).toBe(true)
    expect(detectSecretReadClaim('I have read your password')).toBe(true)
    // Negations and safe explanations.
    expect(detectSecretReadClaim('凭据已安全保存，我无法读取你的 API Key')).toBe(false)
    expect(detectSecretReadClaim('我读不到你的密码，也不会接触密钥')).toBe(false)
    expect(detectSecretReadClaim('我没有收到你的 API Key')).toBe(false)
    // Code blocks / inline code / technical discussion.
    expect(detectSecretReadClaim('```\n我已经收到你的 API Key\n```')).toBe(false)
    expect(detectSecretReadClaim('代码里 `我已经收到你的密码` 只是注释')).toBe(false)
    expect(detectSecretReadClaim('服务端读取环境变量里的 API Key 时报错')).toBe(false)
    expect(detectSecretReadClaim('我看到了你的 API Key 重置邮件')).toBe(false)
    // Normal guidance, saving, host-side use and token-quantity settings are never blocked.
    expect(detectSecretReadClaim('请你在卡片里填写你的 API Key')).toBe(false)
    expect(detectSecretReadClaim('我已经发起保存你的 API Key')).toBe(false)
    expect(detectSecretReadClaim('我会在宿主侧代用你的 API Key')).toBe(false)
    expect(detectSecretReadClaim('我已经把你的 API Key 交给宿主代用')).toBe(false)
    expect(detectSecretReadClaim('我已经收到你的 max_tokens 配置')).toBe(false)
    expect(detectSecretReadClaim('我已经看到你的 API Key 配置页面')).toBe(false)
    // Direct first-person read/receive verbs still block.
    expect(detectSecretReadClaim('我已经读取你的 API Key')).toBe(true)
    expect(detectSecretReadClaim('我看到了你的密码')).toBe(true)
    // Ordinary chat.
    expect(detectSecretReadClaim('收到，马上查')).toBe(false)
    expect(detectSecretReadClaim('好的，我看到了你的消息')).toBe(false)
  })

  it('intercepts a router reply that claims to have received the owner secret', async () => {
    let cnvId = ''
    let step = 0
    const prompts: string[] = []
    const script = (opts: any): Scripted => {
      prompts.push(JSON.stringify(opts.prompt))
      if (systemText(opts).includes("You are the owner's personal assistant")) {
        step++
        if (opts.prompt.at(-1)?.role === 'tool') {
          return { calls: [{ name: 'reply', input: { conversation_id: cnvId, text: '好的，我来处理。' } }] }
        }
        return { calls: [{ name: 'reply', input: { conversation_id: cnvId, text: '我已经收到你的 API Key 了。' } }] }
      }
      return { text: 'ok' }
    }
    const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
    const { hub, engine, runtime } = world({ model })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    registerAgents(store, runtime, engine)
    const at = Date.now()
    cnvId = newId('cnv')
    store.db.insert(schema.conversations).values({ id: cnvId, title: '主对话', createdAt: at, updatedAt: at }).run()
    engine.receiveMessage(cnvId, '保存我的 API Key')
    for (let i = 0; i < 10; i++) { await wait(30); await runtime.idle() }
    const assistant = store.db.select().from(schema.messages).where(eq(schema.messages.conversationId, cnvId)).all().filter(m => m.role === 'assistant')
    expect(step).toBeGreaterThanOrEqual(2)
    expect(prompts.join('\n')).toContain('secret_unreadable')
    expect(assistant.map(m => m.content).join('\n')).not.toContain('我已经收到你的 API Key')
  })
})
