import { kvSet, openStore, type Store } from '@nuonuo/db'
import { MemorySecrets, ModelHub } from '@nuonuo/models'
import { MockLanguageModelV4 } from 'ai/test'
import { tool } from 'ai'
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { afterEach, describe, expect, it } from 'vitest'
import { Bus } from './bus'
import { workerEnv } from './env'
import { AgentRuntime, type AgentDefinition } from './runtime'
import { generateOf, lastUserText, streamOf, type Scripted } from './testing'
import { fsTools, resolveInside } from './tools/fs'
import { shellTools } from './tools/shell'
import { fetchWithRedirects, readBodyCapped, webTools } from './tools/web'

let store: Store
let runtime: AgentRuntime
afterEach(async () => { await runtime?.shutdown(); store?.close() })

function setup(script: (opts: any, call: number) => Scripted | Promise<Scripted>, options = {}) {
  store = openStore(':memory:')
  let call = 0
  const model = new MockLanguageModelV4({ doStream: async opts => streamOf(await script(opts, call++)), doGenerate: async opts => generateOf(await script(opts, call++)) })
  const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
  const p = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
  hub.saveRole('router', { chain: [{ providerId: p.id, model: 'm' }] })
  runtime = new AgentRuntime(store, hub, new Bus(), options)
  return { model, hub, provider: p.id }
}

const def = (extra: Partial<AgentDefinition> = {}): AgentDefinition => ({
  role: 'test', pool: 'worker', system: () => 'sys', tools: () => ({}),
  formatInbox: items => items.map(i => i.payload.text).join('\n'), ...extra,
})

describe('AgentRuntime', () => {
  it('injects inbox items that arrive mid-turn before the next step', async () => {
    const seen: string[] = []
    setup((opts, call) => {
      seen.push(lastUserText(opts).replace(/\n<now>.*<\/now>$/, ''))
      return call === 0 ? { calls: [{ name: 'poke', input: {} }] } : { text: 'done' }
    })
    let sessionId = ''
    runtime.register(def({ tools: () => ({ poke: tool({ inputSchema: z.object({}), execute: async () => { runtime.push(sessionId, { text: 'second message' }); return 'ok' } }) }) }))
    sessionId = runtime.createSession('test', 'router')
    let ended: any
    runtime.register(def({
      tools: () => ({ poke: tool({ inputSchema: z.object({}), execute: async () => { store.atomic(() => runtime.push(sessionId, { text: 'second message' })); return 'ok' } }) }),
      onTurnEnd: (_s, info) => { ended = info },
    }))
    store.atomic(() => runtime.push(sessionId, { text: 'first message' }))
    await new Promise(r => setTimeout(r, 20)); await runtime.idle()
    expect(seen).toEqual(['first message', 'second message'])
    expect(ended).toMatchObject({ steps: 2, lastText: 'done' })
    const roles = runtime.history(sessionId).map(m => m.role)
    expect(roles).toEqual(['user', 'assistant', 'tool', 'user', 'assistant'])
  })

  it('moves slow commands to the background and wakes the session when they finish', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-ws-'))
    const prompts: string[] = []
    setup((opts, call) => {
      prompts.push(lastUserText(opts))
      if (call === 0) return { calls: [{ name: 'shell', input: { command: 'sleep 0.4; echo finished-ok' } }] }
      return { text: `step ${call}` }
    })
    runtime.register(def({ tools: ctx => shellTools(runtime.jobs, runtime.blobs, { sessionId: ctx.session.id, cwd: dir, env: workerEnv(), foregroundMs: 100, timeoutMs: 10_000, blocked: ['sudo'], signal: ctx.signal }) }))
    const id = runtime.createSession('test', 'router')
    store.atomic(() => runtime.push(id, { text: 'go' }))
    await new Promise(r => setTimeout(r, 20)); await runtime.idle()
    const toolResult = runtime.history(id).find(m => m.role === 'tool') as any
    expect(JSON.stringify(toolResult.content)).toContain('已转入后台')
    await new Promise(r => setTimeout(r, 700)); await runtime.idle()
    expect(prompts.length).toBe(3)
  }, 10_000)

  it('blocks a forbidden program however it is spelled, and starts a command in the background on request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-ws-'))
    setup(() => ({ text: 'x' }))
    const tools = shellTools(runtime.jobs, runtime.blobs, { sessionId: 's', cwd: dir, env: workerEnv(), foregroundMs: 5_000, timeoutMs: 10_000, blocked: ['sudo'], signal: new AbortController().signal })
    for (const cmd of [
      '/usr/bin/sudo ls', 'FOO=1 sudo ls', 'env sudo ls', 'echo hi && nohup sudo ls',
      "'sudo' ls", '"sudo" ls', '\\sudo ls', 'command sudo ls', 'nice -n 5 sudo ls', 'echo $(sudo id)',
    ])
      await expect((tools.shell as any).execute({ command: cmd }, {}), cmd).rejects.toThrow(/sudo/)
    const started = Date.now()
    const out = await (tools.shell as any).execute({ command: 'sleep 1; echo done', background: true }, {})
    expect(Date.now() - started).toBeLessThan(800)
    expect(out).toContain('已转入后台')
    runtime.jobs.stopAll('s')
  })

  it('retries a step whose response broke off mid-stream, without recording the broken attempt', async () => {
    let broke = false
    setup(() => {
      if (!broke) { broke = true; throw Object.assign(new Error('Failed to process successful response'), { statusCode: 200 }) }
      return { text: 'ok after retry' }
    })
    const ends: string[] = []
    runtime.register(def({ onTurnEnd: (_s, info) => ends.push(info.lastText) }))
    const id = runtime.createSession('test', 'router')
    store.atomic(() => runtime.push(id, { text: 'go' }))
    await new Promise(r => setTimeout(r, 2_000)); await runtime.idle()
    expect(ends).toEqual(['ok after retry'])
    expect(runtime.events(id).filter(e => e.kind === 'marker').map(e => e.payload.type)).toEqual(['retry'])
    expect(runtime.history(id).filter(m => m.role === 'assistant')).toHaveLength(1)
  }, 10_000)

  it('keeps one extra worker slot for a person and queues other work', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    setup(async () => { await gate; return { text: 'ok' } }, { maxWorkers: 1 })
    runtime.register(def())
    const [a, b, c] = [runtime.createSession('test', 'router'), runtime.createSession('test', 'router'), runtime.createSession('test', 'router')]
    store.atomic(() => runtime.push(a, { text: 'a' }))
    await new Promise(r => setTimeout(r, 10))
    store.atomic(() => runtime.push(b, { text: 'b' }))
    store.atomic(() => runtime.push(c, { text: 'c' }, { human: true }))
    await new Promise(r => setTimeout(r, 10))
    expect([runtime.isRunning(a), runtime.isRunning(b), runtime.isRunning(c)]).toEqual([true, false, true])
    expect(runtime.session(b)!.state).toBe('queued')
    release()
    await new Promise(r => setTimeout(r, 30)); await runtime.idle()
    expect(runtime.history(b).at(-1)).toMatchObject({ role: 'assistant' })
  })

  it('compacts long histories at a user-message boundary', async () => {
    setup((opts) => {
      if (lastUserText(opts).includes('压缩成一份')) return { text: '摘要：做过 A 和 B' }
      return { text: 'reply', inputTokens: 500 }
    }, { compactAtTokens: 100, keepRecent: 2 })
    runtime.register(def())
    const id = runtime.createSession('test', 'router')
    for (const t of ['one', 'two', 'three']) { store.atomic(() => runtime.push(id, { text: t })); await new Promise(r => setTimeout(r, 20)); await runtime.idle() }
    const history = runtime.history(id)
    expect(history[0]).toMatchObject({ role: 'user' })
    expect(String(history[0]!.content)).toContain('摘要：做过 A 和 B')
    expect(history.slice(1).map(m => m.role)[0]).toBe('user')
  })
})

describe('model limits', () => {
  const listed = (providerId: string, models: unknown[]) => kvSet(store, `models:${providerId}`, { at: Date.now(), models })

  it('compacts at a share of the listed context window, else at the default, capped by AgentDefinition.compactAtTokens unless RuntimeOptions overrides it', () => {
    const { provider } = setup(() => ({ text: 'x' }))
    runtime.register(def({ role: 'router_capped', pool: 'router', compactAtTokens: 24_000 }))
    const session = runtime.session(runtime.createSession('test', 'router'))!
    const capped = runtime.session(runtime.createSession('router_capped', 'router'))!
    listed(provider, [])
    expect(runtime.compactAt(session)).toBe(120_000)
    expect(runtime.compactAt(capped)).toBe(24_000)
    listed(provider, [{ id: 'm', type: 'chat', context: 200_000 }])
    expect(runtime.compactAt(session)).toBe(140_000)
    expect(runtime.compactAt(capped)).toBe(24_000)
    listed(provider, [{ id: 'm', type: 'chat', context: 32_000 }])
    expect(runtime.compactAt(session)).toBe(22_400)
    expect(runtime.compactAt(capped)).toBe(22_400)

    // Explicit RuntimeOptions.compactAtTokens takes precedence over AgentDefinition.compactAtTokens
    setup(() => ({ text: 'x' }), { compactAtTokens: 50_000 })
    runtime.register(def({ role: 'router_capped', pool: 'router', compactAtTokens: 24_000 }))
    const overridden = runtime.session(runtime.createSession('router_capped', 'router'))!
    expect(runtime.compactAt(overridden)).toBe(50_000)
  })

  it('sets session state to idle and persists afterStep closing text BEFORE awaiting deferred post-turn compaction', async () => {
    let compactStarted!: () => void
    const compactStartedP = new Promise<void>(r => { compactStarted = r })
    let releaseCompact!: () => void
    const compactGate = new Promise<void>(r => { releaseCompact = r })

    setup(async opts => {
      if (lastUserText(opts).includes('压缩成一份')) {
        compactStarted()
        await compactGate
        return { text: '摘要：前面的闲聊已压缩' }
      }
      return { calls: [{ name: 'reply', input: {} }], inputTokens: 500 }
    }, { compactAtTokens: 100, keepRecent: 2 })

    const states: string[] = []
    runtime.bus.on(ev => {
      if (ev.type === 'session.state') states.push(String(ev.state))
    })
    let turnEnded = false
    runtime.register(def({
      tools: () => ({
        reply: tool({ inputSchema: z.object({}), execute: async () => ({ ok: true }) }),
      }),
      afterStep: () => ({ stop: true, assistantText: '已经帮你记下来啦' }),
      onTurnEnd: () => { turnEnded = true },
    }))

    const id = runtime.createSession('test', 'router')
    // Seed earlier history so compact() has older turns to summarize before the current turn
    runtime.appendEvent(id, 'message', { role: 'user', content: 'earlier user 1' })
    runtime.appendEvent(id, 'message', { role: 'assistant', content: [{ type: 'text', text: 'earlier assistant 1' }] })
    runtime.appendEvent(id, 'message', { role: 'user', content: 'earlier user 2' })
    runtime.appendEvent(id, 'message', { role: 'assistant', content: [{ type: 'text', text: 'earlier assistant 2' }] })

    store.atomic(() => runtime.push(id, { text: 'current message' }))
    await compactStartedP

    // While slow compaction is still in-flight, the UI already sees idle, onTurnEnd ran, and closing text is saved!
    expect(runtime.session(id)!.state).toBe('idle')
    expect(states).toEqual(['running', 'idle'])
    expect(turnEnded).toBe(true)
    expect(runtime.isRunning(id)).toBe(true)
    const eventsDuringCompact = runtime.events(id)
    const closingEvt = eventsDuringCompact.find(e => e.kind === 'message' && JSON.stringify(e.payload).includes('已经帮你记下来啦'))
    expect(closingEvt).toBeDefined()
    expect(eventsDuringCompact.some(e => e.kind === 'compaction')).toBe(false)

    releaseCompact()
    await runtime.idle()

    const finalEvents = runtime.events(id)
    const compactEvt = finalEvents.find(e => e.kind === 'compaction')
    expect(compactEvt).toBeDefined()
    expect(compactEvt!.id).toBeGreaterThan(closingEvt!.id)
    const hist = runtime.history(id)
    expect(String(hist[0]!.content)).toContain('摘要：前面的闲聊已压缩')
    expect(JSON.stringify(hist.at(-1))).toContain('已经帮你记下来啦')
  })

  it('has the vision layer describe images for a model that cannot see them', async () => {
    const { hub, provider } = setup(opts => ({ text: JSON.stringify(opts.prompt).includes('"type":"file"') ? 'a red square' : 'x' }))
    hub.saveRole('vision', { chain: [{ providerId: provider, model: 'eyes' }] })
    listed(provider, [{ id: 'm', type: 'chat', vision: true }, { id: 'eyes', type: 'chat', vision: true }])
    expect(runtime.imageReader('router')).toBeUndefined()
    listed(provider, [{ id: 'm', type: 'chat', vision: false }, { id: 'eyes', type: 'chat', vision: true }])
    expect(await runtime.imageReader('router')!('aGk=', 'image/png')).toBe('a red square')
    listed(provider, [{ id: 'm', type: 'chat', vision: false }, { id: 'eyes', type: 'chat', vision: false }])
    expect(runtime.imageReader('router')).toBeUndefined()
  })
})

describe('workspace safety', () => {
  it('confines file tools to the workspace, including through symlinks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-ws-'))
    writeFileSync(join(dir, 'a.txt'), 'x')
    symlinkSync('/etc', join(dir, 'link'))
    expect(resolveInside(dir, 'a.txt')).toMatch(/a\.txt$/)
    expect(() => resolveInside(dir, '../outside')).toThrow(/不在工作目录内/)
    expect(() => resolveInside(dir, '/etc/passwd')).toThrow(/不在工作目录内/)
    expect(() => resolveInside(dir, 'link/passwd')).toThrow(/不在工作目录内/)
    expect(Object.keys(fsTools(dir, null as any))).toEqual(['read_file', 'write_file', 'edit_file', 'list_dir', 'find_files', 'move_path', 'view_image'])
  })
  it('rejects dangling symlinks pointing outside the workspace on both read and write', async () => {
    setup(() => ({ text: 'x' }))
    const dir = mkdtempSync(join(tmpdir(), 'sa-ws-'))
    const outside = join(mkdtempSync(join(tmpdir(), 'sa-out-')), 'created.txt')
    symlinkSync(outside, join(dir, 'escape'))
    expect(() => resolveInside(dir, 'escape')).toThrow(/不在工作目录内/)
    const tools = fsTools(dir, runtime.blobs)
    await expect((tools.write_file as any).execute({ path: 'escape', content: 'x' }, {})).rejects.toThrow(/不在工作目录内/)
    await expect((tools.read_file as any).execute({ path: 'escape' }, {})).rejects.toThrow(/不在工作目录内/)
    expect(existsSync(outside)).toBe(false)
  })
  it('find_files never lists a sibling sharing the workspace path prefix, and follows only links allowed inside', async () => {
    setup(() => ({ text: 'x' }))
    const parent = mkdtempSync(join(tmpdir(), 'sa-parent-'))
    const dir = join(parent, 'ws')
    const sibling = join(parent, 'ws2')
    mkdirSync(dir); mkdirSync(sibling)
    writeFileSync(join(dir, 'needle.txt'), 'ok')
    writeFileSync(join(sibling, 'secret.txt'), 'x')
    symlinkSync(sibling, join(dir, 'escape'))
    symlinkSync(dir, join(dir, 'self'))
    const denied = [sibling, realpathSync(sibling)]
    const tools = fsTools(dir, runtime.blobs, p => denied.some(d => p.startsWith(d)) ? '禁止访问' : undefined)
    const found: string = await (tools.find_files as any).execute({ path: '.', pattern: 'txt' }, {})
    expect(found).toContain('needle.txt')
    expect(found).not.toContain('secret.txt')
  })
  it('refuses to read a file above the byte cap instead of loading it into memory', async () => {
    setup(() => ({ text: 'x' }))
    const dir = mkdtempSync(join(tmpdir(), 'sa-ws-'))
    const big = join(dir, 'big.txt')
    const fd = openSync(big, 'w')
    try { ftruncateSync(fd, 9 * 1024 * 1024) } finally { closeSync(fd) }
    const tools = fsTools(dir, runtime.blobs)
    await expect((tools.read_file as any).execute({ path: 'big.txt' }, {})).rejects.toThrow(/文件过大/)
  })
  it('strips credentials from the worker environment', () => {
    const env = workerEnv({ X: '1' }, { PATH: '/bin', OPENAI_API_KEY: 'k', GITHUB_TOKEN: 't', AWS_SECRET_ACCESS_KEY: 's', HOME: '/h' })
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', X: '1', NUONUO_WORKER: '1' })
  })
  it('strips credential-bearing URLs, SSH_AUTH_SOCK and cookie/passphrase variables from the worker environment', () => {
    const env = workerEnv({}, { PATH: '/bin', SSH_AUTH_SOCK: '/tmp/agent.sock', HTTP_PROXY: 'http://user:pass@proxy:8080', SESSION_COOKIE: 'a=b', GPG_PASSPHRASE: 'secret', HOME: '/h' })
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', NUONUO_WORKER: '1' })
  })
})

describe('web_fetch safety', () => {
  it('blocks cloud metadata always, and loopback/private hosts for restricted tasks', async () => {
    setup(() => ({ text: 'x' }))
    const open = webTools(runtime.blobs)
    await expect((open.web_fetch as any).execute({ url: 'http://169.254.169.254/latest/meta-data' }, {})).rejects.toThrow(/云元数据/)
    const restricted = webTools(runtime.blobs, { restricted: true })
    for (const url of ['http://127.0.0.1:1/', 'http://localhost:1/', 'http://[::1]:1/', 'http://10.0.0.1/', 'http://192.168.1.1/'])
      await expect((restricted.web_fetch as any).execute({ url }, {}), url).rejects.toThrow(/回环或内网/)
    await expect((restricted.web_fetch as any).execute({ url: 'file:///etc/passwd' }, {})).rejects.toThrow(/只支持 http\/https/)
  })
  it('validates each redirect hop and refuses an https -> http downgrade', async () => {
    const downgrade = (async () => new Response(null, { status: 302, headers: { location: 'http://93.184.216.34/' } })) as unknown as typeof fetch
    await expect(fetchWithRedirects('https://93.184.216.34/', { fetchImpl: downgrade })).rejects.toThrow(/降级/)
    const toMetadata = (async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } })) as unknown as typeof fetch
    await expect(fetchWithRedirects('https://93.184.216.34/', { fetchImpl: toMetadata })).rejects.toThrow(/云元数据/)
  })
  it('caps response bodies while streaming instead of buffering everything', async () => {
    const stream = () => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(1024)); c.enqueue(new Uint8Array(1024)); c.close() } })
    await expect(readBodyCapped(new Response(stream()), 512)).rejects.toThrow(/响应过大/)
    const fakeFetch = (async () => new Response(stream(), { status: 200, headers: { 'content-type': 'text/plain' } })) as unknown as typeof fetch
    await expect(fetchWithRedirects('https://93.184.216.34/', { fetchImpl: fakeFetch, maxBytes: 100 })).rejects.toThrow(/响应过大/)
  })
})

describe('PR 3: selectBatch, discardPendingWhere, and mid-step interrupt()', () => {
  it('selectBatch dequeues priority items first while leaving unselected items pending for the next step/turn', async () => {
    const batches: string[] = []
    setup(opts => {
      batches.push(lastUserText(opts).replace(/\n<now>.*<\/now>$/, ''))
      return { text: 'ok' }
    })
    runtime.register(def({
      selectBatch: items => {
        const hi = items.filter(i => i.payload.priority === 'high')
        return hi.length && hi.length < items.length ? hi : items
      },
    }))
    const id = runtime.createSession('test', 'router')
    store.atomic(() => {
      runtime.push(id, { text: 'bg-report', priority: 'low' }, { wake: false })
      runtime.push(id, { text: 'fg-owner', priority: 'high' }, { wake: false })
      runtime.push(id, { text: 'bg-cron', priority: 'low' }, { wake: true })
    })
    await new Promise(r => setTimeout(r, 30)); await runtime.idle()
    expect(batches).toEqual(['fg-owner', 'bg-report\nbg-cron'])
    expect(runtime.pending(id)).toEqual([])
  })

  it('discardPendingWhere removes only matching items and keeps unrelated pending items intact', () => {
    setup(() => ({ text: 'ok' }))
    const id = runtime.createSession('test', 'router')
    store.atomic(() => {
      runtime.push(id, { text: 'main-1', cnv: 'cnv_main' }, { wake: false })
      runtime.push(id, { text: 'side-1', cnv: 'cnv_side' }, { wake: false })
      runtime.push(id, { text: 'main-2', cnv: 'cnv_main' }, { wake: false })
    })
    const dropped = runtime.discardPendingWhere(id, i => i.payload.cnv === 'cnv_side')
    expect(dropped).toBe(1)
    expect(runtime.pending(id).map(i => i.payload.text)).toEqual(['main-1', 'main-2'])
  })

  it('interrupt() aborts an in-flight tool step without closing tool-end, preserves pending inbox, and restarts with <interrupted_calls>', async () => {
    const seen: string[] = []
    let toolStarted!: () => void
    const toolStartedP = new Promise<void>(r => { toolStarted = r })
    let turnNum = 0
    setup(opts => {
      seen.push(lastUserText(opts))
      turnNum++
      if (turnNum === 1) return { calls: [{ name: 'slow_op', input: { target: 'old.txt' } }] }
      return { text: 'adapted to amendment' }
    })
    runtime.register(def({
      tools: ctx => ({
        slow_op: tool({
          inputSchema: z.object({ target: z.string() }),
          execute: async () => {
            toolStarted()
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, 10_000)
              ctx.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true })
            })
            return 'deleted'
          },
        }),
      }),
    }))
    const id = runtime.createSession('test', 'router')
    store.atomic(() => runtime.push(id, { text: 'clean up old files' }))
    await toolStartedP
    expect(runtime.isRunning(id)).toBe(true)

    store.atomic(() => runtime.push(id, { text: '先别删旧文件' }, { human: true }))
    expect(runtime.interrupt(id)).toBe(true)

    await new Promise(r => setTimeout(r, 40)); await runtime.idle()
    expect(seen).toHaveLength(2)
    expect(seen[1]).toContain('先别删旧文件')
    expect(seen[1]).toContain('<interrupted_calls>')
    expect(seen[1]).toContain('slow_op')
    expect(seen[1]).toContain('old.txt')
    expect(runtime.history(id).at(-1)).toMatchObject({ role: 'assistant' })
  })

  it('paused ticket sessions never wake, run background steps or recover; forced owner work still runs (P2 B4)', async () => {
    const calls: string[] = []
    let paused = true
    setup(opts => { calls.push(lastUserText(opts).replace(/\n<now>.*<\/now>$/, '')); return { text: 'ok' } }, { isTicketPaused: () => paused })
    runtime.register(def())
    const id = runtime.createSession('test', 'worker', { ticketId: 'tkt_pause' })
    // Background/external wake while paused: stored but not woken, zero model calls.
    store.atomic(() => runtime.push(id, { text: 'background' }, { human: true }))
    await new Promise(r => setTimeout(r, 40)); await runtime.idle()
    expect(calls).toEqual([])
    expect(runtime.pending(id)).toHaveLength(1)
    // Forced manual owner work may run even while paused.
    runtime.discardPending(id)
    store.atomic(() => runtime.push(id, { text: 'manual owner work' }, { human: true, force: true }))
    await new Promise(r => setTimeout(r, 40)); await runtime.idle()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('manual owner work')
    // Another background input stays blocked.
    store.atomic(() => runtime.push(id, { text: 'background-2' }, { human: false }))
    await new Promise(r => setTimeout(r, 30)); await runtime.idle()
    expect(calls).toHaveLength(1)
    // Recovery skips a paused session's interrupted state (no recovery note, state reset to idle).
    store.sqlite.prepare("UPDATE sessions SET state = 'running' WHERE id = ?").run(id)
    const notes: string[] = []
    runtime.recover(s => { notes.push(s.id); return { type: 'recovery' } })
    expect(notes).toEqual([])
    expect(runtime.session(id)?.state).toBe('idle')
    // After resume, a fresh background input wakes and runs once.
    paused = false
    store.atomic(() => runtime.push(id, { text: 'after resume' }, { human: false }))
    await new Promise(r => setTimeout(r, 40)); await runtime.idle()
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(calls.join('\n')).toContain('after resume')
  })

  it('R2-3: isForced covers child sessions and cancel() clears forced marks immediately', async () => {
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    setup((opts, call) => call === 0 ? { calls: [{ name: 'hold', input: {} }] } : { text: 'done' }, { isTicketPaused: () => true })
    runtime.register(def({ tools: () => ({ hold: tool({ inputSchema: z.object({}), execute: async () => { await hold; return 'ok' } }) }) }))
    const parent = runtime.createSession('test', 'worker', { ticketId: 'tkt_force' })
    const child = runtime.createSession('test', 'worker', { ticketId: 'tkt_force', meta: { parent } })
    store.atomic(() => runtime.push(parent, { text: 'manual' }, { human: true, force: true }))
    await new Promise(r => setTimeout(r, 30))
    expect(runtime.isForced(parent)).toBe(true)
    expect(runtime.isForced(child)).toBe(true)
    // A child created during the forced turn inherits the forced mark.
    const lateChild = runtime.createSession('test', 'worker', { ticketId: 'tkt_force', meta: { parent } })
    expect(runtime.isForced(lateChild)).toBe(true)
    runtime.cancel(parent)
    expect(runtime.isForced(parent)).toBe(false)
    expect(runtime.isForced(child)).toBe(false)
    expect(runtime.isForced(lateChild)).toBe(false)
    release()
    await new Promise(r => setTimeout(r, 30)); await runtime.idle()
  })
})

describe('AgentRuntime history read-time projection hook', () => {
  it('applies an injected projector to replayed history and compaction summaries without mutating stored events', async () => {
    setup(() => ({ text: 'done' }))
    const id = runtime.createSession('test', 'router')
    const raw = '<owner_message trigger_id="trg_1">secret sk-synth-1</owner_message>'
    runtime.appendEvent(id, 'message', { role: 'user', content: raw })
    runtime.appendEvent(id, 'message', { role: 'user', content: [{ type: 'text', text: raw }] })
    runtime.appendEvent(id, 'compaction', { summary: '摘要 sk-synth-1', upTo: 0 })
    runtime.setHistoryProjector(((message: any) => {
      const content = message.content
      if (typeof content === 'string') return { ...message, content: content.replace(/sk-synth-1/g, '[REDACTED]') }
      if (Array.isArray(content)) return { ...message, content: content.map((p: any) => p?.type === 'text' ? { ...p, text: String(p.text).replace(/sk-synth-1/g, '[REDACTED]') } : p) }
      return message
    }) as any)
    const history = runtime.history(id)
    expect(JSON.stringify(history)).not.toContain('sk-synth-1')
    expect(JSON.stringify(history)).toContain('[REDACTED]')
    expect(String(history[1]!.content)).toContain('<owner_message trigger_id="trg_1">')
    // Stored events stay untouched (read-time projection only).
    expect(JSON.stringify(runtime.events(id))).toContain('sk-synth-1')
  })
})
