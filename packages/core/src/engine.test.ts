import { AgentRuntime, Bus } from '@nuonuo/agent-runtime'
import { eq } from 'drizzle-orm'
import { generateOf, lastUserText, streamOf, systemText, type Scripted } from '@nuonuo/agent-runtime/src/testing'
import { kvSet, newId, openStore, schema, type Store } from '@nuonuo/db'
import { MemorySecrets, ModelHub } from '@nuonuo/models'
import { MockLanguageModelV4 } from 'ai/test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { registerAgents, routerContextOf } from './agents'
import { cleanSpokenBubbles, Engine, ROUTER_SESSION } from './engine'
import { validateSurface } from './surface'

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

describe('PR 3: foreground priority dequeue, surgical stop, 1-step short-circuit, and AI mid-step steering', () => {
  it('prioritizes foreground owner chat ahead of queued background reports/proactive/cron items and preserves trust=user', async () => {
    store = openStore(':memory:')
    const home = mkdtempSync(join(tmpdir(), 'sa-pr3-prio-'))
    const observedBatches: { text: string; trust: string }[] = []
    const model = new MockLanguageModelV4({
      doStream: async o => {
        const last = lastUserText(o)
        observedBatches.push({ text: last, trust: routerContextOf(engine).trust })
        const [cnv] = ids(last, 'conversation_id')
        const [trg] = ids(last, 'trigger_id')
        if (last.includes('<proactive')) {
          return streamOf({ calls: [{ name: 'ignore', input: { trigger_ids: [trg], reason: 'not urgent' } }] })
        }
        if (last.includes('<report')) {
          const [tkt] = ids(last, 'ticket_id')
          return streamOf({ calls: [{ name: 'reply', input: { conversation_id: cnv, ticket_id: tkt, text: '后台报告已收妥' } }] })
        }
        return streamOf({ calls: [{ name: 'reply', input: { conversation_id: cnv, bubbles: ['在呢', '马上回你'] } }] })
      },
      doGenerate: async o => generateOf({ text: systemText(o) }),
    })
    const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus)
    const engine = new Engine(store, runtime, bus, { home })
    registerAgents(store, runtime, engine)

    const mainCnv = engine.mainConversation()
    engine.ensureThread(mainCnv)
    const now = Date.now()
    const extTrg = newId('trg')
    const cronTrg = newId('trg')
    store.db.insert(schema.threads).values({ id: 'github:o/r#99', source: 'github', ref: 'github:o/r#99', createdAt: now }).run()
    store.db.insert(schema.triggers).values([
      { id: extTrg, threadId: 'github:o/r#99', source: 'github', actor: 'alice', human: true, text: 'PR comment', at: now },
      { id: cronTrg, threadId: `webchat:${mainCnv}`, source: 'cron', actor: 'owner', human: true, text: '每日简报', at: now + 1 },
    ]).run()

    // Queue background items first, then foreground owner message in one atomic commit before wake runs
    store.atomic(() => {
      runtime.push(ROUTER_SESSION, { type: 'proactive', triggerId: extTrg, reason: 'check' }, { wake: true })
      runtime.push(ROUTER_SESSION, { type: 'trigger', triggerId: cronTrg }, { wake: true })
      engine.receiveMessage(mainCnv, '紧急问一下你在吗')
    })
    await settle()

    expect(observedBatches).toHaveLength(2)
    // Batch 1: ONLY the foreground owner message, with trust strictly 'user' (not poisoned by proactive/cron!)
    expect(observedBatches[0]!.text).toContain('紧急问一下你在吗')
    expect(observedBatches[0]!.text).not.toContain('<proactive')
    expect(observedBatches[0]!.text).not.toContain('每日简报')
    expect(observedBatches[0]!.trust).toBe('user')

    // Batch 2: the unselected background items ran right after
    expect(observedBatches[1]!.text).toContain('<proactive')
    expect(observedBatches[1]!.text).toContain('每日简报')
    expect(observedBatches[1]!.trust).toBe('external')
  })

  it('stopConversation surgically stops side chat B without dropping main chat A pending or running work', async () => {
    store = openStore(':memory:')
    const home = mkdtempSync(join(tmpdir(), 'sa-pr3-stop-'))
    let releaseSide!: () => void
    const sideGate = new Promise<void>(r => { releaseSide = r })
    let sideStarted!: () => void
    const sideStartedP = new Promise<void>(r => { sideStarted = r })

    const model = new MockLanguageModelV4({
      doStream: async o => {
        const last = lastUserText(o)
        const [cnv] = ids(last, 'conversation_id')
        if (last.includes('侧聊B的请求')) {
          sideStarted()
          await new Promise<void>((resolve, reject) => {
            void sideGate.then(resolve)
            o.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
          return streamOf({ calls: [{ name: 'reply', input: { conversation_id: cnv, text: '侧聊B不该发出' } }] })
        }
        return streamOf({ calls: [{ name: 'reply', input: { conversation_id: cnv, text: '主聊A正常收到回复' } }] })
      },
      doGenerate: async o => generateOf({ text: systemText(o) }),
    })
    const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus)
    const engine = new Engine(store, runtime, bus, { home })
    registerAgents(store, runtime, engine)

    const mainA = engine.mainConversation()
    const sideB = engine.openConversation('侧聊B')

    // Start Side B in Router, then queue Main A while Side B is running
    engine.receiveMessage(sideB, '侧聊B的请求')
    await sideStartedP
    engine.receiveMessage(mainA, '主聊A的请求')
    expect(runtime.pending(ROUTER_SESSION)).toHaveLength(1)

    // Stop Side B -> interrupts Side B's active turn, does NOT drop Main A's queued trigger!
    const stopped = engine.stopConversation(sideB, '停止侧聊B')
    expect(stopped.cancelledRouter).toBe(true)
    releaseSide()
    await settle()

    // Main A still got answered; Side B got NO assistant reply!
    expect(messages(mainA).filter(m => m.role === 'assistant').map(m => m.content)).toEqual(['主聊A正常收到回复'])
    expect(messages(sideB).filter(m => m.role === 'assistant')).toEqual([])
  })

  it('completes start_task(with ack), start_silent_task, and ignore in 1 single Router LLM call instead of 2', async () => {
    store = openStore(':memory:')
    const home = mkdtempSync(join(tmpdir(), 'sa-pr3-1step-'))
    let routerCalls = 0
    const model = new MockLanguageModelV4({
      doStream: async o => {
        const sys = systemText(o)
        const last = lastUserText(o)
        if (!sys.includes("You are the owner's personal assistant")) {
          if (lastRole(o) === 'tool') return streamOf({ text: 'worker done' })
          // Worker simply reports dropped so it doesn't wake router again
          return streamOf({ calls: [{ name: 'report', input: { status: 'dropped', summary: 'noop' } }] })
        }
        routerCalls++
        const [cnv] = ids(last, 'conversation_id')
        const [trg] = ids(last, 'trigger_id')
        if (last.includes('<proactive')) {
          if (last.includes('ignore-me')) {
            return streamOf({ calls: [{ name: 'ignore', input: { trigger_ids: [trg], reason: 'chatter' } }] })
          }
          return streamOf({ calls: [{ name: 'start_silent_task', input: { trigger_id: trg, title: '静默排查' } }] })
        }
        return streamOf({ calls: [{ name: 'start_task', input: { conversation_id: cnv, trigger_ids: [trg], title: '查日志', ack: '好，我来查。' } }] })
      },
      doGenerate: async o => generateOf({ text: systemText(o) }),
    })
    const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus)
    const engine = new Engine(store, runtime, bus, { home })
    registerAgents(store, runtime, engine)

    const cnv = engine.mainConversation()
    // 1. start_task with ack -> 1 Router LLM call
    engine.receiveMessage(cnv, '帮我查下日志')
    await settle()
    expect(routerCalls).toBe(1)
    expect(messages(cnv).filter(m => m.role === 'assistant').map(m => m.content)).toEqual(['好，我来查。'])

    // 2. start_silent_task on <proactive> -> 1 Router LLM call (total 2)
    const now = Date.now()
    store.db.insert(schema.threads).values({ id: 'github:o/r#1', source: 'github', ref: 'github:o/r#1', createdAt: now }).run()
    const p1 = newId('trg')
    const p2 = newId('trg')
    store.db.insert(schema.triggers).values([
      { id: p1, threadId: 'github:o/r#1', source: 'github', actor: 'bob', human: true, text: 'bug report', at: now, disposition: { proactive: { act: true, reason: 'bug' } } },
      { id: p2, threadId: 'github:o/r#1', source: 'github', actor: 'bob', human: true, text: 'ignore-me', at: now + 1, disposition: { proactive: { act: true, reason: 'chatter' } } },
    ]).run()
    store.atomic(() => runtime.push(ROUTER_SESSION, { type: 'proactive', triggerId: p1, reason: 'bug' }, { wake: true }))
    await settle()
    expect(routerCalls).toBe(2)

    // 3. ignore on <proactive> -> 1 Router LLM call (total 3)
    store.atomic(() => runtime.push(ROUTER_SESSION, { type: 'proactive', triggerId: p2, reason: 'chatter' }, { wake: true }))
    await settle()
    expect(routerCalls).toBe(3)
  })

  it('AI-driven attach({ interrupt: true }) aborts in-flight Worker tool mid-step, keeps ticket open, and restarts with <owner_message> + <interrupted_calls>', async () => {
    store = openStore(':memory:')
    const home = mkdtempSync(join(tmpdir(), 'sa-pr3-steer-'))
    const workerPrompts: string[] = []
    let routerCalls = 0
    let workerTurn = 0
    let shellStarted!: () => void
    const shellStartedP = new Promise<void>(r => { shellStarted = r })

    const model = new MockLanguageModelV4({
      doStream: async o => {
        const sys = systemText(o)
        const last = lastUserText(o)
        if (sys.includes("You are the owner's personal assistant")) {
          routerCalls++
          const [cnv] = ids(last, 'conversation_id')
          const [trg] = ids(last, 'trigger_id')
          if (last.includes('先别删旧文件')) {
            const [tkt] = ids(last, 'ticket_id')
            const openId = tkt ?? engine.tickets({ open: true })[0]!.id
            return streamOf({
              calls: [
                { name: 'attach', input: { ticket_id: openId, trigger_id: trg, interrupt: true, note: '不要删旧文件，改用备份' } },
                { name: 'reply', input: { conversation_id: cnv, bubbles: ['好，已经先停住改用备份方案了'] } },
              ],
            })
          }
          if (last.includes('<report')) {
            const [tkt] = ids(last, 'ticket_id')
            return streamOf({ calls: [{ name: 'reply', input: { conversation_id: cnv, ticket_id: tkt, text: '已按新方案保留旧文件并完成备份。' } }] })
          }
          return streamOf({ calls: [{ name: 'start_task', input: { conversation_id: cnv, trigger_ids: [trg], title: '整理旧文件', ack: '好，我来处理。' } }] })
        }
        // Worker
        if (lastRole(o) === 'tool') return streamOf({ text: 'worker done' })
        workerPrompts.push(last)
        workerTurn++
        if (workerTurn === 1) {
          shellStarted()
          return streamOf({ calls: [{ name: 'shell', input: { command: 'sleep 10' } }] })
        }
        return streamOf({ calls: [{ name: 'report', input: { status: 'ready', summary: '已保留旧文件并改用备份方案' } }] })
      },
      doGenerate: async o => generateOf({ text: systemText(o) }),
    })

    const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus)
    const engine = new Engine(store, runtime, bus, { home })
    // Long foreground window so `sleep 10` stays in-flight inside step 1 until interrupted!
    kvSet(store, 'settings:execution', { foregroundSeconds: 30 })
    registerAgents(store, runtime, engine)

    const cnv = engine.mainConversation()
    engine.receiveMessage(cnv, '帮我清理一下旧文件')
    await shellStartedP
    // Wait briefly for shell tool to actually start its child process
    await new Promise(r => setTimeout(r, 120))
    const [ticket] = engine.tickets()
    expect(ticket).toBeDefined()
    expect(ticket!.ended).toBeNull()
    expect(runtime.isRunning(ticket!.sessionId)).toBe(true)

    const started = Date.now()
    // Owner speaks naturally in main chat -> Router calls attach({ interrupt: true }) + reply in 1 step!
    engine.receiveMessage(cnv, '先别删旧文件，改用备份方案')
    await settle()

    // Completed far faster than the 10s sleep command!
    expect(Date.now() - started).toBeLessThan(4_000)
    // Router took 3 single-step turns: start_task(ack) -> attach+reply -> report reply
    expect(routerCalls).toBe(3)
    // Worker ran 2 turns: initial interrupted turn + resumed turn with owner amendment & <interrupted_calls>
    expect(workerPrompts).toHaveLength(2)
    expect(workerPrompts[1]).toContain('先别删旧文件，改用备份方案')
    expect(workerPrompts[1]).toContain('<interrupted_calls>')
    expect(workerPrompts[1]).toContain('sleep 10')
    // Ticket finished cleanly as completed (NOT stopped) and left no orphan jobs!
    const done = engine.ticket(ticket!.id)
    expect(done.ended?.outcome).toBe('completed')
    expect(runtime.jobs.running(ticket!.sessionId)).toEqual([])
  })

  it('attach({ interrupt: true }) on an idle worker wakes it cleanly without self-aborting its new turn', async () => {
    store = openStore(':memory:')
    const home = mkdtempSync(join(tmpdir(), 'sa-pr3-idle-steer-'))
    const workerSeen: string[] = []
    const model = new MockLanguageModelV4({
      doStream: async o => {
        const sys = systemText(o)
        const last = lastUserText(o)
        if (sys.includes("You are the owner's personal assistant")) {
          if (lastRole(o) === 'tool') return streamOf({ text: 'done' })
          const [cnv] = ids(last, 'conversation_id')
          const [tkt] = ids(last, 'ticket_id')
          return streamOf({ calls: [{ name: 'reply', input: { conversation_id: cnv, ...(tkt ? { ticket_id: tkt } : {}), text: '收到' } }] })
        }
        if (!sys.includes('You are a helper')) return streamOf({ text: '收到' })
        if (lastRole(o) === 'tool') return streamOf({ text: 'worker done' })
        workerSeen.push(last)
        if (last.includes('补充要求')) {
          return streamOf({ calls: [{ name: 'report', input: { status: 'ready', summary: '按补充要求完成了' } }] })
        }
        return streamOf({ calls: [{ name: 'report', input: { status: 'waiting', summary: '等待补充', human_action: { question: '要哪种格式？' } } }] })
      },
      doGenerate: async o => generateOf({ text: systemText(o) }),
    })
    const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus)
    const engine = new Engine(store, runtime, bus, { home })
    registerAgents(store, runtime, engine)

    const cnv = engine.mainConversation()
    const t1 = engine.receiveMessage(cnv, '先开始做方案')
    const ticket = engine.startTask({ conversationId: cnv, triggerIds: [t1.triggerId], title: '做方案' })
    await settle()
    expect(runtime.isRunning(ticket.sessionId)).toBe(false)

    // Worker is IDLE; calling attach({ interrupt: true }) must NOT abort the freshly woken turn!
    const t2 = engine.receiveMessage(cnv, '补充要求：用 Markdown 格式')
    engine.attach({ ticketId: ticket.id, triggerId: t2.triggerId, interrupt: true })
    await settle()

    expect(workerSeen).toHaveLength(2)
    expect(workerSeen[1]).toContain('补充要求：用 Markdown 格式')
    expect(workerSeen[1]).not.toContain('<interrupted_calls>')
    expect(engine.ticket(ticket.id).ended?.outcome).toBe('completed')
  })
})

describe('P2-R3: paused task forced owner turn vs background late reports', () => {
  it('allows the owner webchat forced turn to report and wake the router while dropping background late reports and external attach', async () => {
    store = openStore(':memory:')
    const home = mkdtempSync(join(tmpdir(), 'sa-core-r3-'))
    const pausedIds = new Set<string>()
    let paused = false
    const isTicketPaused = (id: string) => paused && pausedIds.has(id)
    const script = (o: any): Scripted => {
      const system = systemText(o)
      const last = lastUserText(o)
      const role = lastRole(o)
      if (system.includes("You are the owner's personal assistant")) {
        if (role === 'tool') return { text: 'done' }
        if (last.includes('<report')) {
          return { calls: [{ name: 'reply', input: { conversation_id: ids(last, 'conversation_id')[0], ticket_id: ids(last, 'ticket_id')[0], text: '收到报告' } }] }
        }
        if (last.includes('开始任务')) {
          return { calls: [{ name: 'start_task', input: { conversation_id: ids(last, 'conversation_id')[0], trigger_ids: [ids(last, 'trigger_id')[0]], title: '暂停任务', ack: '开始' } }] }
        }
        return { text: '好' }
      }
      if (last.includes('继续处理')) return { calls: [{ name: 'report', input: { status: 'ready', summary: '按主人要求完成' } }] }
      return { calls: [{ name: 'report', input: { status: 'progress', summary: '初始进展' } }] }
    }
    const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
    const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
    const p = hub.createProvider({ kind: 'openai', name: 'mock', apiKey: 'k' })
    hub.saveRole('router', { chain: [{ providerId: p.id, model: 'm' }] })
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus, { maxWorkers: 3, isTicketPaused })
    const engine = new Engine(store, runtime, bus, { home, isTicketPaused })
    registerAgents(store, runtime, engine)
    const settle = async () => { for (let i = 0; i < 8; i++) { await new Promise(r => setTimeout(r, 30)); await runtime.idle() } }
    const cnv = engine.mainConversation()
    engine.receiveMessage(cnv, '开始任务')
    await settle()
    const ticket = engine.tickets().find(t => t.title === '暂停任务')!
    expect(ticket).toBeTruthy()
    expect(engine.ticket(ticket.id).latestReport).toMatchObject({ status: 'progress', summary: '初始进展' })
    const reportsBefore = store.db.select().from(schema.reports).where(eq(schema.reports.ticketId, ticket.id)).all().length

    // Pause the task: background late report is dropped.
    pausedIds.add(ticket.id)
    paused = true
    engine.report(ticket.id, { status: 'progress', summary: '后台迟到' })
    expect(store.db.select().from(schema.reports).where(eq(schema.reports.ticketId, ticket.id)).all()).toHaveLength(reportsBefore)
    expect(engine.ticket(ticket.id).latestReport).toMatchObject({ summary: '初始进展' })

    // External trigger attach while paused is skipped without writing attachedTo.
    const extId = newId('trg')
    store.db.insert(schema.triggers).values({ id: extId, threadId: ticket.threadId, source: 'gmail', actor: 'boss@work.com', human: true, text: '外部消息', at: Date.now() }).run()
    engine.attach({ ticketId: ticket.id, triggerId: extId })
    expect((store.db.select().from(schema.triggers).where(eq(schema.triggers.id, extId)).get()!.disposition as any).attachedTo).toBeUndefined()

    // Owner's explicit webchat message runs a forced turn: report is written, ticket updated and Router wakes to reply.
    engine.receiveMessage(cnv, '继续处理', { replyTo: ticket.id })
    await settle()
    expect(engine.ticket(ticket.id).latestReport).toMatchObject({ summary: '按主人要求完成' })
    expect(store.db.select().from(schema.reports).where(eq(schema.reports.ticketId, ticket.id)).all().length).toBeGreaterThan(reportsBefore)
    const assistant = store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv && m.role === 'assistant').map(m => m.content)
    expect(assistant).toContain('收到报告')
    expect(runtime.isForced(ticket.sessionId)).toBe(false)
  })
})

describe('AC-11a recommendations and grouped questions', () => {
  const makeTicket = (engine: Engine, threadId: string, title: string) => {
    const id = newId('tkt')
    const at = Date.now()
    store.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: threadId, meta: {}, createdAt: at }).onConflictDoNothing().run()
    store.db.insert(schema.sessions).values({ id: `ses_${id.slice(4)}`, role: 'worker', modelRole: 'worker', ticketId: id, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    store.db.insert(schema.tickets).values({ id, name: 'q', title, note: null, threadId, origin: { triggerIds: [] }, mandate: { by: 'owner', strength: 'explicit', triggerIds: [], at }, directory: '/tmp', sessionId: `ses_${id.slice(4)}`, createdAt: at, updatedAt: at }).run()
    store.db.insert(schema.subscriptions).values({ ticketId: id, threadId, kind: 'own', createdAt: at }).run()
    return id
  }

  it('keeps a valid recommendation, strips invalid/legacy ones, and preserves one-sentence reason', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    const threadId = `webchat:${cnv}`
    const t1 = makeTicket(engine, threadId, '选格式')
    engine.report(t1, { status: 'waiting', summary: '问格式', humanAction: { question: '要哪种格式？', options: ['A', 'B'], recommended: 'B', reason: 'B 更清晰' } })
    expect(engine.ticket(t1).attention).toMatchObject({ question: '要哪种格式？', options: ['A', 'B'], recommended: 'B', reason: 'B 更清晰' })

    const t2 = makeTicket(engine, threadId, '无效建议')
    engine.report(t2, { status: 'waiting', summary: '问格式', humanAction: { question: '要哪个？', options: ['A', 'B'], recommended: 'C', reason: '不该保留' } })
    expect(engine.ticket(t2).attention).toMatchObject({ question: '要哪个？', options: ['A', 'B'] })
    expect(engine.ticket(t2).attention?.recommended).toBeUndefined()
    expect(engine.ticket(t2).attention?.reason).toBeUndefined()

    // Legacy DB row with an invalid recommendation degrades automatically on read.
    const t3 = makeTicket(engine, threadId, '旧记录')
    store.db.update(schema.tickets).set({ attention: { question: '旧问题', options: ['X', 'Y'], recommended: 'Z', reason: '旧建议', at: Date.now() } as any }).where(eq(schema.tickets.id, t3)).run()
    expect(engine.ticket(t3).attention).toMatchObject({ question: '旧问题', options: ['X', 'Y'] })
    expect(engine.ticket(t3).attention?.recommended).toBeUndefined()
  })

  it('answers one ticket without swallowing another ticket question, a handoff or an approval', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    const threadId = `webchat:${cnv}`
    const q1 = makeTicket(engine, threadId, '问题一')
    const q2 = makeTicket(engine, threadId, '问题二')
    const handoff = makeTicket(engine, threadId, '接管')
    engine.report(q1, { status: 'waiting', summary: 'q1', humanAction: { question: '一选哪个？', options: ['甲', '乙'], recommended: '甲', reason: '甲更稳' } })
    engine.report(q2, { status: 'waiting', summary: 'q2', humanAction: { question: '二选哪个？', options: ['子', '丑'] } })
    engine.report(handoff, { status: 'waiting', summary: '接管', humanAction: { question: '请登录', kind: 'handoff' } })
    // A pending approval on another ticket stays untouched.
    const apvTicket = makeTicket(engine, threadId, '审批')
    const apvId = newId('apv')
    store.db.insert(schema.approvals).values({ id: apvId, ticketId: apvTicket, sessionId: `ses_${apvTicket.slice(4)}`, tool: 'shell', input: { command: 'git push' }, risk: 'external', reason: '推送', status: 'pending', createdAt: Date.now() }).run()

    // 稍后处理 keeps the question/state in the ticket (and is refused for handoffs/approvals).
    engine.deferAttention(q2)
    expect(engine.attentionDeferredAt(q2)).toBeGreaterThan(0)
    expect(engine.ticket(q2).attention).not.toBeNull()
    expect(() => engine.deferAttention(handoff)).toThrow(/接管请求不能稍后处理/)

    // Answering q1 by option only clears q1's attention and does not touch q2/handoff/approval.
    const res = engine.answerAttention(q1, { option: '乙' })
    expect(res.deliveredTo).toEqual([q1])
    expect(engine.ticket(q1).attention).toBeNull()
    expect(engine.ticket(q2).attention).toMatchObject({ question: '二选哪个？' })
    expect(engine.attentionDeferredAt(q2)).toBeGreaterThan(0)
    expect(engine.ticket(handoff).attention).toMatchObject({ kind: 'handoff' })
    expect(store.db.select().from(schema.approvals).where(eq(schema.approvals.id, apvId)).get()?.status).toBe('pending')
    const answerMsg = store.db.select().from(schema.messages).all().filter(m => m.conversationId === cnv && m.role === 'user').at(-1)
    expect(answerMsg?.content).toBe('乙')
    // Invalid option is rejected, and handoff cannot be answered as a plain question.
    expect(() => engine.answerAttention(q2, { option: '不存在' })).toThrow(/不在当前问题里/)
    expect(() => engine.answerAttention(handoff, { text: '好了' })).toThrow(/接管页/)
  })

  it('chat replies like 同意/好 never approve a pending approval, and recommendation submission never approves either', async () => {
    const { engine, conversation } = await setup()
    const cnv = conversation()
    const threadId = `webchat:${cnv}`
    const t = makeTicket(engine, threadId, '外发邮件')
    const apvId = newId('apv')
    store.db.insert(schema.approvals).values({ id: apvId, ticketId: t, sessionId: `ses_${t.slice(4)}`, tool: 'mcp', input: { command: 'mail.send {}', server: 'mail', tool: 'send', args: { to: 'a@b.c' } }, risk: 'external', reason: '发送邮件', status: 'pending', createdAt: Date.now() }).run()
    engine.receiveMessage(cnv, '好，同意', { replyTo: t })
    engine.receiveMessage(cnv, '同意')
    expect(store.db.select().from(schema.approvals).where(eq(schema.approvals.id, apvId)).get()?.status).toBe('pending')

    const q = makeTicket(engine, threadId, '推荐卡')
    engine.report(q, { status: 'waiting', summary: '选择', humanAction: { question: '选一个', options: ['A', 'B'], recommended: 'A', reason: '推荐 A' } })
    // Recommendation is only a default highlight; submitting the surface does not approve anything.
    const surf = validateSurface({
      root: 'root', interactive: true, recommended: 'A', reason: '推荐 A',
      components: [
        { id: 'root', component: 'Card', title: '选择', children: ['choice', 'actions'] },
        { id: 'choice', component: 'ChoiceGroup', bind: '@pick', options: [{ value: 'A', label: 'A' }, { value: 'B', label: 'B' }] },
        { id: 'actions', component: 'ActionBar', actions: [{ id: 'ok', label: '确定', style: 'primary' }] },
      ],
    })
    engine.reply({ conversationId: cnv, ticketId: q, text: '请选', extra: { surface: surf } })
    engine.submitSurfaceAction(surf.surfaceId, { actionId: 'ok', values: { '@pick': 'B' } })
    expect(store.db.select().from(schema.approvals).where(eq(schema.approvals.id, apvId)).get()?.status).toBe('pending')
    expect(store.db.select().from(schema.grants).all()).toEqual([])
    expect(store.db.select().from(schema.standingGrants).all()).toEqual([])
  })
})
