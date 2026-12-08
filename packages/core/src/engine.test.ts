import { AgentRuntime, Bus } from '@nuonuo/agent-runtime'
import { generateOf, lastUserText, streamOf, systemText, type Scripted } from '@nuonuo/agent-runtime/src/testing'
import { kvSet, newId, openStore, schema, type Store } from '@nuonuo/db'
import { MemorySecrets, ModelHub } from '@nuonuo/models'
import { MockLanguageModelV4 } from 'ai/test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { registerAgents } from './agents'
import { cleanSpokenBubbles, Engine, ROUTER_SESSION } from './engine'

let store: Store
let runtime: AgentRuntime
afterEach(async () => { await runtime?.shutdown(); store?.close() })

const lastRole = (opts: any) => opts.prompt.at(-1)?.role as string
const ids = (text: string, attr: string) => [...text.matchAll(new RegExp(`${attr}="([a-z]+_[a-z0-9]+)"`, 'g'))].map(m => m[1]!)

/** A scripted model playing both roles, reacting to what it is sent. */
function script(opts: any): Scripted {
  const system = systemText(opts)
  const last = lastUserText(opts)
  if (system.includes("You are the owner's personal assistant")) {
    if (lastRole(opts) === 'tool') return { text: 'done' }
    const calls: Scripted['calls'] = []
    for (const block of last.split('\n\n')) {
      const [cnv] = ids(block, 'conversation_id')
      if (block.startsWith('<message') || block.startsWith('<handback')) {
        const [trg] = ids(block, 'trigger_id')
        const text = block.split('\ntext:\n')[1]?.split('\n</')[0] ?? ''
        if (text.startsWith('你好')) calls.push({ name: 'reply', input: { conversation_id: cnv, text: '你好！' } })
        else calls.push({ name: 'start_task', input: { conversation_id: cnv, trigger_ids: [trg], title: text.slice(0, 10), ack: `好的，开始：${text.slice(0, 10)}` } })
      }
      if (block.startsWith('<report')) calls.push({ name: 'reply', input: { conversation_id: cnv, ticket_id: ids(block, 'ticket_id')[0], text: `结果：${block.split('\n')[1]}` } })
    }
    return calls.length ? { calls } : { text: 'nothing to do' }
  }
  // worker
  if (lastRole(opts) === 'tool') {
    const lastTool = JSON.stringify(opts.prompt.at(-1).content)
    if (lastTool.includes('"report"') || lastTool.includes('handback')) return { text: 'turn over' }
    if (lastTool.includes('已转入后台')) return { calls: [{ name: 'report', input: { status: 'progress', summary: '命令在后台运行' } }] }
    if (last.includes('问我')) return { calls: [{ name: 'report', input: { status: 'waiting', summary: '需要确认', human_action: { question: '用 A 还是 B？', options: ['A', 'B'] } } }] }
    return { calls: [{ name: 'report', input: { status: 'ready', summary: `完成：${last.includes('<owner_message') ? '按新要求更新' : '已写入 out.txt'}` } }] }
  }
  if (last.includes('<owner_message') && last.includes('无关')) return { calls: [{ name: 'handback', input: { trigger_id: ids(last, 'trigger_id')[0], reason: '和本任务无关' } }] }
  if (last.includes('慢任务')) return { calls: [{ name: 'shell', input: { command: 'sleep 5' } }] }
  return { calls: [{ name: 'write_file', input: { path: 'out.txt', content: 'hello' } }] }
}

async function setup() {
  store = openStore(':memory:')
  const home = mkdtempSync(join(tmpdir(), 'sa-core-'))
  const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
  const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
  const p = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
  hub.saveRole('router', { chain: [{ providerId: p.id, model: 'm' }] })
  const bus = new Bus()
  runtime = new AgentRuntime(store, hub, bus, { maxWorkers: 3 })
  const engine = new Engine(store, runtime, bus, { home })
  kvSet(store, 'settings:execution', { foregroundSeconds: 0.2 })
  registerAgents(store, runtime, engine)
  const conversation = (title = '新对话') => {
    const id = newId('cnv'); const at = Date.now()
    store.db.insert(schema.conversations).values({ id, title, createdAt: at, updatedAt: at }).run()
    return id
  }
  return { engine, conversation, home }
}

const settle = async () => { for (let i = 0; i < 5; i++) { await new Promise(r => setTimeout(r, 30)); await runtime.idle() } }
const messages = (cnv: string) => store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv)

describe('router + workers', () => {
  it('answers small talk directly and turns three requests into three parallel tasks that report back', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    engine.receiveMessage(cnv, '你好')
    engine.receiveMessage(cnv, '整理周报')
    engine.receiveMessage(cnv, '查一下天气')
    engine.receiveMessage(cnv, '写个脚本')
    await settle()
    const tickets = engine.tickets()
    expect(tickets).toHaveLength(3)
    expect(tickets.every(t => t.ended?.outcome === 'completed')).toBe(true)
    expect(readFileSync(join(tickets[0]!.directory, 'out.txt'), 'utf8')).toBe('hello')
    const texts = messages(cnv).filter(m => m.role === 'assistant').map(m => m.content)
    expect(texts).toContain('你好！')
    expect(texts.filter(t => t.startsWith('好的，开始'))).toHaveLength(3)
    expect(texts.filter(t => t.startsWith('结果：'))).toHaveLength(3)
    // No task cards in the conversation; each result message carries its finished result.
    expect(messages(cnv).filter(m => m.role === 'event')).toHaveLength(0)
    const results = messages(cnv).filter(m => m.role === 'assistant' && (m.meta as any).result)
    expect(results).toHaveLength(3)
    expect((results[0]!.meta as any).result.summary).toContain('完成')
  })

  it('sends a message in a single-task conversation straight to its worker; the router only gets a quiet follow-up', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    engine.receiveMessage(cnv, '慢任务：跑一个长命令')
    await settle()
    const [ticket] = engine.tickets()
    // Background job `sleep 5` is still running, so stage stays 'working' instead of flashing 'idle'.
    expect(engine.stage(ticket!)).toBe('working')
    const routed = engine.receiveMessage(cnv, '另外把输出也存一下')
    expect(routed.deliveredTo).toEqual([ticket!.id])
    // The follow-up waits quietly in the router's inbox; it does not wake the router.
    expect(runtime.isRunning(ROUTER_SESSION)).toBe(false)
    expect(runtime.pending(ROUTER_SESSION).map(i => i.payload.type)).toEqual(['followup'])
    await settle()
    const workerSaw = runtime.history(ticket!.sessionId).map(m => JSON.stringify(m.content)).join('')
    expect(workerSaw).toContain('另外把输出也存一下')
    // The worker's ready report woke the router, which took the follow-up along with it.
    expect(engine.ticket(ticket!.id).ended?.outcome).toBe('completed')
    expect(runtime.pending(ROUTER_SESSION)).toEqual([])
  })

  it('hands an unrelated message back to the router, which starts a new task for it', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    engine.receiveMessage(cnv, '慢任务：编译项目')
    await settle()
    engine.receiveMessage(cnv, '无关的事：订个机票')
    await settle()
    const titles = engine.tickets().map(t => t.title)
    expect(titles).toContain('无关的事：订个机票'.slice(0, 10))
  })

  it('turns a worker question into attention that the owner answers in the conversation', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    engine.receiveMessage(cnv, '先问我再做')
    await settle()
    let [ticket] = engine.tickets()
    expect(engine.stage(ticket!)).toBe('person/answer')
    expect(ticket!.attention).toMatchObject({ question: '用 A 还是 B？' })
    engine.receiveMessage(cnv, '用 A', { replyTo: ticket!.id })
    ;[ticket] = engine.tickets()
    expect(ticket!.attention).toBeNull()
    await settle()
    expect(engine.tickets()[0]!.ended?.outcome).toBe('completed')
  })

  it('stops a running task: the turn and its jobs are cancelled and later messages go to the router', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    engine.receiveMessage(cnv, '慢任务：跑测试')
    await new Promise(r => setTimeout(r, 150))
    const [ticket] = engine.tickets()
    engine.stopTask(ticket!.id, 'person', '不需要了')
    await settle()
    const stopped = engine.ticket(ticket!.id)
    expect(stopped.ended).toMatchObject({ by: 'person', outcome: 'stopped' })
    expect(runtime.jobs.running(ticket!.sessionId)).toEqual([])
    expect(engine.receiveMessage(cnv, '新的请求').deliveredTo).toEqual([])
    expect(() => engine.receiveMessage(cnv, 'x', { replyTo: ticket!.id })).toThrow(/已被你停止/)
  })
})

describe('tapbacks', () => {
  it('puts the assistant\'s reaction on the owner\'s message only', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    const { triggerId } = engine.receiveMessage(cnv, '哈哈哈你太逗了')
    expect(engine.react(triggerId, '😂')).toBe(true)
    expect(messages(cnv).find(m => m.triggerId === triggerId)?.meta).toMatchObject({ tapback: '😂' })
    expect(engine.react('trg_nope', '👌')).toBe(false)
  })
})

describe('full duplex', () => {
  it('moves a foreground command to the background when the owner writes, and kills jobs when the task ends', async () => {
    const { engine, conversation } = await setup()
    kvSet(store, 'settings:execution', { foregroundSeconds: 30 })
    const cnv = conversation()
    engine.receiveMessage(cnv, '慢任务：长时间编译')
    await new Promise(r => setTimeout(r, 200))
    const [ticket] = engine.tickets()
    expect(runtime.isRunning(ticket!.sessionId)).toBe(true)
    const started = Date.now()
    engine.receiveMessage(cnv, '顺便记一下日志')
    await settle()
    // Answered long before the 30 s foreground window or the 5 s command.
    expect(Date.now() - started).toBeLessThan(3_000)
    const done = engine.ticket(ticket!.id)
    expect(done.ended?.outcome).toBe('completed')
    // The background `sleep 5` was killed when the task ended, so it never wakes the worker again.
    await new Promise(r => setTimeout(r, 100))
    expect(runtime.jobs.running(ticket!.sessionId)).toEqual([])
  })
})

describe('reply deduplication (13:42 更新情况 regression)', () => {
  it('stores and emits only one reply when a router turn retries after CHAT_LIMIT or repeats the same reply/report', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    const finalText = 'nuonuo 两天连发 5 版，重心全在「浏览器 + 图形云电脑」：\n\n- **v0.3.4**（今天 12:24）：切到原生桌面 Chromium。'

    const { triggerId } = engine.receiveMessage(cnv, '更新情况')
    const ticket = engine.startTask({
      conversationId: cnv,
      triggerIds: [triggerId],
      title: '查 nuonuo 仓库更新情况',
      ack: '好，我去看看 nuonuo 最近更新到哪了。',
      callId: 'chatcmpl-tool-bd9e3cbc4d284ec0',
    })
    await settle()

    // Duplicate ready report with identical summary is deduplicated.
    engine.report(ticket.id, { status: 'ready', summary: '已用 GitHub REST API 查完更新。' })
    engine.report(ticket.id, { status: 'ready', summary: '已用 GitHub REST API 查完更新。' })
    const reports = store.db.select().from(schema.reports).all().filter(r => r.ticketId === ticket.id && r.status === 'ready')
    expect(reports.filter(r => r.summary === '已用 GitHub REST API 查完更新。')).toHaveLength(1)

    // Same callId or consecutive identical assistant text produces strictly one message row.
    const m1 = engine.reply({ conversationId: cnv, text: finalText, ticketId: ticket.id, callId: 'chatcmpl-tool-910cd5b7241f962a' })
    const m2 = engine.reply({ conversationId: cnv, text: finalText, ticketId: ticket.id, callId: 'chatcmpl-tool-910cd5b7241f962a' })
    const m3 = engine.reply({ conversationId: cnv, text: finalText, ticketId: ticket.id, callId: 'chatcmpl-tool-duplicate-call' })
    expect(m2).toBe(m1)
    expect(m3).toBe(m1)

    const matching = messages(cnv).filter(m => m.role === 'assistant' && m.content === finalText)
    expect(matching).toHaveLength(1)
  })
})

describe('multi-bubble spoken replies & cleanSpokenBubbles sanitizer', () => {
  it('cleans stage brackets and trailing period on short bubbles while preserving code blocks and technical params 100%', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()

    expect(cleanSpokenBubbles(['搞定了。', '（微笑）测试也全过了。'])).toEqual(['搞定了', '测试也全过了'])
    const codeBlock = '```bash\npnpm --filter @nuonuo/core test --preset ECONNREFUSED\n```'
    expect(cleanSpokenBubbles(['*sighs* 报错是 ECONNREFUSED 429，加 --preset 就行。', codeBlock])).toEqual([
      '报错是 ECONNREFUSED 429，加 --preset 就行',
      codeBlock,
    ])

    const msgId = engine.reply({ conversationId: cnv, bubbles: ['搞定了。', '（微笑）测试也全过了。'] })
    const row = messages(cnv).find(m => m.id === msgId)!
    expect(row.content).toBe('搞定了\n测试也全过了')
    expect((row.meta as any).bubbles).toEqual(['搞定了', '测试也全过了'])
  })
})

describe('PR 1: chain of recall (blob pointers + ticket edges) and concurrent delivery guard', () => {
  it('preserves blob_* pointers in recall(ses_...) for both new and legacy 20,000-char spilled outputs and exposes session/subagents/artifacts on recall(tkt_...)', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    const { triggerId } = engine.receiveMessage(cnv, '生成报告')
    const ticket = engine.startTask({ conversationId: cnv, triggerIds: [triggerId], title: '长输出调研' })
    await settle()

    // Create a deliverable artifact and a child subagent on this ticket.
    writeFileSync(join(ticket.directory, 'report.md'), '# 调研报告\n')
    engine.report(ticket.id, { status: 'ready', summary: '已完成调研', files: ['report.md'] })
    const subId = runtime.createSession('subagent', 'subagent', { ticketId: ticket.id, meta: { parent: ticket.sessionId, job: '子查证' } })
    const [art] = engine.artifacts({ ticketId: ticket.id })
    expect(art).toBeDefined()

    // 1. recall('tkt_...') must expose session, subagents, and artifacts forward edges.
    const tktRecall = runtime.recall(ticket.id)
    expect(tktRecall).toContain(`session="${ticket.sessionId}"`)
    expect(tktRecall).toContain(`subagents: ${subId}`)
    expect(tktRecall).toContain(`artifacts: ${art!.id} (report.md)`)

    // 2. 20,000-char tool output spilled via Blobs.spill keeps blob_* in recall('ses_...') 300-char clip.
    const bigText = `${'X'.repeat(10_000)}MIDDLE_MARKER${'Y'.repeat(10_000)}`
    const spilledNew = runtime.blobs.spill('shell-output', bigText)
    const newBlobId = spilledNew.match(/blob_[A-Za-z0-9_-]+/)![0]!
    // Also simulate a legacy spilled output where blob_* only appears after 7,200 chars.
    const legacyBlobId = runtime.blobs.save('shell-output', 'LEGACY_FULL_PAYLOAD')
    const spilledLegacy = `${'Z'.repeat(7_200)}\n\n…[已截断：完整内容见 ${legacyBlobId}]…`

    runtime.appendEvent(ticket.sessionId, 'message', {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'c1', toolName: 'shell', output: { type: 'text', value: spilledNew } },
        { type: 'tool-result', toolCallId: 'c2', toolName: 'shell', output: { type: 'text', value: spilledLegacy } },
      ],
    })

    const sesRecall = runtime.recall(ticket.sessionId)
    expect(sesRecall).toContain(newBlobId)
    expect(sesRecall).toContain(`[blobs: ${legacyBlobId}]`)
    expect(runtime.recall(newBlobId, 1)).toContain('X'.repeat(50))
    expect(runtime.recall(newBlobId, 2)).toContain('MIDDLE_MARKER')
    expect(runtime.recall(legacyBlobId, 1)).toContain('LEGACY_FULL_PAYLOAD')
  })

  it('rejects ambiguous reply() without ticket_id when >= 2 finished tasks have undelivered results, then delivers each cleanly with explicit ticket_id', async () => {
    store = openStore(':memory:')
    const home = mkdtempSync(join(tmpdir(), 'sa-multi-deliv-'))
    const toolResults: any[] = []
    let phase = 0
    const play = (opts: any): Scripted => {
      const sys = systemText(opts)
      const lastRole = opts.prompt.at(-1)?.role as string
      if (!sys.includes("You are the owner's personal assistant")) return { text: 'worker idle' }
      if (lastRole === 'tool') {
        const res = opts.prompt.at(-1).content
        toolResults.push(res)
        const text = JSON.stringify(res)
        if (text.includes('multiple finished tasks with undelivered results')) {
          // Router recovers by calling reply separately with explicit ticket_ids!
          const tktIds = [...text.matchAll(/tkt_[a-z0-9]+/g)].map(m => m[0]!)
          return {
            calls: tktIds.map((id, i) => ({ name: 'reply', input: { conversation_id: cnvId, ticket_id: id, text: `这是第 ${i + 1} 份结果` } })),
          }
        }
        return { text: 'done' }
      }
      if (phase++ === 0) {
        // First attempt: Router forgets ticket_id while 2 tasks have undelivered results.
        return { calls: [{ name: 'reply', input: { conversation_id: cnvId, text: '两个都做好啦' } }] }
      }
      return { text: 'done' }
    }
    const model = new MockLanguageModelV4({ doStream: async o => streamOf(play(o)), doGenerate: async o => generateOf(play(o)) })
    const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus)
    const engine = new Engine(store, runtime, bus, { home })
    registerAgents(store, runtime, engine)

    const cnvId = newId('cnv')
    store.db.insert(schema.conversations).values({ id: cnvId, title: '并发交付', createdAt: Date.now(), updatedAt: Date.now() }).run()
    const trg1 = newId('trg')
    const trg2 = newId('trg')
    const now = Date.now()
    engine.ensureThread(cnvId)
    store.db.insert(schema.triggers).values([
      { id: trg1, threadId: `webchat:${cnvId}`, source: 'webchat', actor: 'owner', human: true, text: '做A', at: now },
      { id: trg2, threadId: `webchat:${cnvId}`, source: 'webchat', actor: 'owner', human: true, text: '做B', at: now + 1 },
    ]).run()
    const t1 = engine.startTask({ conversationId: cnvId, triggerIds: [trg1], title: '任务A' })
    const t2 = engine.startTask({ conversationId: cnvId, triggerIds: [trg2], title: '任务B' })
    await settle()

    writeFileSync(join(t1.directory, 'a.txt'), 'AAA')
    writeFileSync(join(t2.directory, 'b.txt'), 'BBB')
    store.atomic(() => {
      engine.report(t1.id, { status: 'ready', summary: 'A完成', files: ['a.txt'] })
      engine.report(t2.id, { status: 'ready', summary: 'B完成', files: ['b.txt'] })
    })
    expect(engine.undeliveredTickets(cnvId).map(t => t.id).sort()).toEqual([t1.id, t2.id].sort())
    await settle()

    // First ambiguous reply was rejected with explicit error naming both ticket IDs.
    expect(JSON.stringify(toolResults[0])).toContain('multiple finished tasks with undelivered results')
    expect(JSON.stringify(toolResults[0])).toContain(t1.id)
    expect(JSON.stringify(toolResults[0])).toContain(t2.id)

    // Subsequent explicit replies attached each task's own file without dropping anything!
    const assistantMsgs = messages(cnvId).filter(m => m.role === 'assistant')
    expect(assistantMsgs).toHaveLength(2)
    const attachedNames = assistantMsgs.flatMap(m => ((m.meta as any).attachments ?? []).map((a: any) => a.name)).sort()
    expect(attachedNames).toEqual(['a.txt', 'b.txt'])
    expect(engine.undeliveredTickets(cnvId)).toEqual([])
  })
})
