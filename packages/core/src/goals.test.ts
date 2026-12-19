import { AgentRuntime, Bus, type AgentDefinition } from '@nuonuo/agent-runtime'
import { openStore, type Store } from '@nuonuo/db'
import { MemorySecrets, ModelHub } from '@nuonuo/models'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { registerAgents, setRouterTrust } from './agents'
import { Engine, ROUTER_SESSION } from './engine'
import { Goals, goalsExtension } from './goals'

let store: Store
afterEach(() => store?.close())

describe('Goals', () => {
  it('isolates shared log_goal guards across external, proactive, tainted and owner sessions', async () => {
    store = openStore(':memory:')
    const home = mkdtempSync(join(tmpdir(), 'nn-goal-'))
    const bus = new Bus()
    const runtime = new AgentRuntime(store, new ModelHub(store, new MemorySecrets()), bus)
    // Capture real definitions without starting model turns when a ticket is created.
    const defs = new Map<string, AgentDefinition>()
    runtime.register = def => { defs.set(def.role, def) }
    const engine = new Engine(store, runtime, bus, { home, sources: {
      allowed: () => true, hasChannel: () => false, send: () => {},
    } })
    const goals = new Goals(store)
    const ext = goalsExtension(goals)
    const original = ext.routerTools!().log_goal!.execute
    const tools = (id: string) => {
      const session = runtime.session(id)!
      return defs.get(session.role)!.tools({ runtime, session, signal: new AbortController().signal })
    }
    const goal = goals.create({ title: '读书', target: 10 })
    const options = { toolCallId: 'goal', messages: [], context: {} }
    const log = (set: ReturnType<typeof tools>) => set.log_goal!.execute!({ goal_id: goal.id, text: '读完一本', delta: 1 }, options)
    try {
      registerAgents(store, runtime, engine, ext)
      const ownerTrigger = () => engine.receiveMessage(engine.mainConversation(), '读书').triggerId
      engine.receive({ id: 'trg_issue', source: 'github', threadId: 'github:repo#1', actor: 'owner', human: true,
        addressed: true, text: 'issue', at: Date.now(), thread: { title: 'issue' } })
      const external = engine.startTask({ triggerIds: ['trg_issue'], title: 'issue' })
      const silent = engine.startProactive(ownerTrigger(), { title: 'silent', reason: 'check' })
      const tainted = engine.startTask({ triggerIds: [ownerTrigger()], title: 'recall' })
      const recalled = tools(tainted.sessionId)
      await recalled.recall!.execute!({ ref: 'trg_issue' }, options)
      expect(engine.tainted(tainted.sessionId)).toBe(true)
      for (const set of [tools(external.sessionId), tools(silent.sessionId), recalled]) {
        expect(await log(set)).toMatchObject({ ok: false })
      }
      expect(goals.get(goal.id).current).toBe(0)
      const clean = engine.startTask({ triggerIds: [ownerTrigger()], title: 'owner' })
      const worker = tools(clean.sessionId)
      for (let i = 0; i < 20; i++) tools(external.sessionId)
      const router = tools(ROUTER_SESSION)
      setRouterTrust(engine, 'external')
      expect(await log(router)).toMatchObject({ ok: false })
      expect(await log(worker)).toMatchObject({ ok: true })
      setRouterTrust(engine, 'user')
      expect(await log(router)).toMatchObject({ ok: true })
      expect(await log(tools(clean.sessionId))).toMatchObject({ ok: true })
      expect(goals.get(goal.id).current).toBe(3)
      expect(ext.routerTools!().log_goal!.execute).toBe(original)
    } finally {
      await runtime.shutdown()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('tracks progress from what the assistant logs, and finishes at the target', () => {
    store = openStore(':memory:')
    let changes = 0
    const goals = new Goals(store, Date.now, () => changes++)
    const camera = goals.create({ title: '攒钱买相机', icon: 'wallet', unit: '元', current: 6100, target: 12000 })
    goals.log(camera.id, '把 ¥300 自动记进相机基金', 300)
    expect(goals.get(camera.id).current).toBe(6400)
    const books = goals.create({ title: '每月读两本书', icon: 'book', unit: '本', target: 2 })
    goals.log(books.id, '读完《置身事内》', 1)
    goals.log(books.id, '读完《枪炮、病菌与钢铁》', 1)
    expect(goals.get(books.id).status).toBe('done')
    expect(goals.list().map(g => g.title)).toEqual(['攒钱买相机'])
    expect(goals.week().map(e => e.goal)).toContain('攒钱买相机')
    expect(changes).toBeGreaterThanOrEqual(5)
  })

  it('keeps only one goal pinned', () => {
    store = openStore(':memory:')
    const goals = new Goals(store)
    const a = goals.create({ title: '睡得更早', style: 'days', target: 21 })
    const b = goals.create({ title: '每周跑三次', icon: 'run', style: 'days', target: 12 })
    goals.update(a.id, { pinned: true })
    goals.update(b.id, { pinned: true })
    expect(goals.list().filter(g => g.pinned).map(g => g.id)).toEqual([b.id])
    expect(goals.get(a.id).unit).toBe('天')
  })

  it('gives the main agent tools to set and log goals, and lists them in its prompt', async () => {
    store = openStore(':memory:')
    const goals = new Goals(store)
    const ext = goalsExtension(goals)
    const tools = ext.routerTools!() as Record<string, { execute: (input: any, opts: any) => Promise<any> }>
    const { goal } = await tools.set_goal!.execute({ title: '睡得更早', icon: 'moon', style: 'days', target: 21 }, {})
    await tools.log_goal!.execute({ goal_id: goal.id, text: '23:00 提醒你放下手机', delta: 1 }, {})
    expect(ext.routerPrompt!()).toContain('睡得更早')
    expect(ext.routerPrompt!()).toContain('第 1 / 21 天')
  })
})
