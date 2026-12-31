import { openStore } from '@nuonuo/db'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Blobs } from './blobs'
import { isSecretMcpKey, McpManager, mcpSecretRef, mcpToolName, MCP_SECRET_MASK, type McpServerConfig } from './mcp'

const calc = (extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  name: 'calc', enabled: true, transport: 'stdio', command: process.execPath, args: [join(__dirname, 'testing-mcp-server.mjs')],
  env: { CALC_USER: '${TEST_CALC_USER}' }, roles: ['worker'], review: false, ...extra,
})

describe('McpManager', () => {
  it('connects a stdio server, exposes its tools, resolves ${ENV} and keeps other variables out', async () => {
    const store = openStore(':memory:')
    let servers = [calc()]
    const mcp = new McpManager(() => servers, new Blobs(store), { TEST_CALC_USER: 'owner', OPENAI_API_KEY: 'sk-x', PATH: process.env.PATH })
    try {
      const [status] = await mcp.sync()
      expect(status).toMatchObject({ name: 'calc', state: 'connected' })
      expect(status!.tools.map(t => t.name).sort()).toEqual(['add', 'whoami'])
      const tools = mcp.tools('worker')
      expect(Object.keys(tools).sort()).toEqual([mcpToolName('calc', 'add'), mcpToolName('calc', 'whoami')])
      expect(mcp.tools('router')).toEqual({})
      const run = (name: string, input: unknown) => (tools[name] as any).execute(input, { toolCallId: 'x', messages: [] })
      expect(await run('mcp_calc_add', { a: 2, b: 40 })).toBe('42')
      expect(await run('mcp_calc_whoami', {})).toBe('user=owner; secret_visible=no')

      let gated: unknown
      servers = [calc({ review: true })]
      await mcp.sync()
      const reviewed = mcp.tools('worker', async (_server, tool, args) => { gated = { tool, args }; return { action: 'escalate', approvalId: 'apv_1', reason: '外部工具' } })
      expect(await (reviewed.mcp_calc_add as any).execute({ a: 1, b: 1 }, { toolCallId: 'y', messages: [] })).toContain('apv_1')
      expect(gated).toEqual({ tool: 'add', args: { a: 1, b: 1 } })

      servers = [calc({ command: '/nonexistent/server' })]
      expect((await mcp.sync())[0]).toMatchObject({ state: 'error' })
    } finally {
      await mcp.close()
      store.close()
    }
  }, 30_000)

  it('classifies sensitive MCP env/header keys and resolves masked secrets at connect time', async () => {
    expect(isSecretMcpKey('env', 'NOTION_API_KEY')).toBe(true)
    expect(isSecretMcpKey('env', 'CALC_USER')).toBe(false)
    expect(isSecretMcpKey('header', 'Authorization')).toBe(true)
    expect(isSecretMcpKey('header', 'X-Api-Key')).toBe(true)
    expect(isSecretMcpKey('header', 'Accept')).toBe(false)
    expect(mcpSecretRef('calc', 'env', 'NOTION_API_KEY')).toBe('mcp:calc:env:NOTION_API_KEY')

    const store = openStore(':memory:')
    let secret = 'owner'
    const seenRefs: string[] = []
    const mcp = new McpManager(
      () => [calc({ env: { CALC_USER: MCP_SECRET_MASK } })],
      new Blobs(store),
      { PATH: process.env.PATH },
      { resolveSecret: ref => { seenRefs.push(ref); return ref === 'mcp:calc:env:CALC_USER' ? secret : undefined } },
    )
    try {
      expect((await mcp.sync())[0]).toMatchObject({ name: 'calc', state: 'connected' })
      expect(seenRefs).toContain('mcp:calc:env:CALC_USER')
      expect(await (mcp.tools('worker').mcp_calc_whoami as any).execute({}, { toolCallId: 'x', messages: [] })).toBe('user=owner; secret_visible=no')
      // Rotating the stored secret changes the connection identity, so sync reconnects with the new value.
      secret = 'rotated'
      expect((await mcp.sync())[0]).toMatchObject({ name: 'calc', state: 'connected' })
      expect(await (mcp.tools('worker').mcp_calc_whoami as any).execute({}, { toolCallId: 'x', messages: [] })).toBe('user=rotated; secret_visible=no')
    } finally {
      await mcp.close()
      store.close()
    }
  }, 30_000)

  it('only accepts credential fields that exist in the live config with a matching transport and secret key', () => {
    const store = openStore(':memory:')
    const mcp = new McpManager(() => [
      calc({ env: { CALC_USER: 'alice', EXTRA_TOKEN: '${EXTRA_TOKEN}' } }),
      {
        name: 'remote', enabled: false, transport: 'http', url: 'https://mcp.example.com/mcp',
        headers: { Authorization: '••••••', Accept: 'application/json' }, env: { EXTRA_TOKEN: 'x' },
        roles: ['worker'], review: false,
      },
    ], new Blobs(store))
    try {
      // stdio accepts only env, and only existing secret-classified keys.
      expect(mcp.credentialField('calc', 'env', 'EXTRA_TOKEN')).toBe(true)
      expect(mcp.credentialField('calc', 'env', 'CALC_USER')).toBe(false)
      expect(mcp.credentialField('calc', 'env', 'ARBITRARY_TOKEN')).toBe(false)
      expect(mcp.credentialField('calc', 'header', 'Authorization')).toBe(false)
      // http accepts only header, and only existing secret-classified keys.
      expect(mcp.credentialField('remote', 'header', 'Authorization')).toBe(true)
      expect(mcp.credentialField('remote', 'header', 'Accept')).toBe(false)
      expect(mcp.credentialField('remote', 'header', 'X-Other-Key')).toBe(false)
      expect(mcp.credentialField('remote', 'env', 'EXTRA_TOKEN')).toBe(false)
      // Unknown servers are rejected.
      expect(mcp.credentialField('missing', 'env', 'EXTRA_TOKEN')).toBe(false)
    } finally {
      store.close()
    }
  })

  it('does not expand ${ENV} for servers with expandEnv disabled, and serializes concurrent syncs', async () => {
    const store = openStore(':memory:')
    const mcp = new McpManager(() => [calc({ expandEnv: false })], new Blobs(store), { TEST_CALC_USER: 'owner', PATH: process.env.PATH })
    try {
      const [a, b] = await Promise.all([mcp.sync(), mcp.sync()])
      expect(a[0]).toMatchObject({ name: 'calc', state: 'connected' })
      expect(b[0]).toMatchObject({ name: 'calc', state: 'connected' })
      const tools = mcp.tools('worker')
      expect(await (tools.mcp_calc_whoami as any).execute({}, { toolCallId: 'x', messages: [] })).toBe('user=${TEST_CALC_USER}; secret_visible=no')
    } finally {
      await mcp.close()
      store.close()
    }
  }, 30_000)
})
