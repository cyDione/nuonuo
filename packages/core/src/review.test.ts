import { AgentRuntime, Bus, type McpManager, workerEnv } from '@nuonuo/agent-runtime'
import { generateOf, lastUserText, streamOf, systemText, type Scripted } from '@nuonuo/agent-runtime/src/testing'
import { Effects, kvSet, newId, openStore, schema, type Store } from '@nuonuo/db'
import { MemorySecrets, ModelHub } from '@nuonuo/models'
import { MockLanguageModelV4 } from 'ai/test'
import { eq } from 'drizzle-orm'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalAccess } from './access'
import { gatedToolsExtension, mcpExtension, registerAgents } from './agents'
import { Engine } from './engine'
import { ToolGate } from './gate'
import { canGrant, classifyShell, extractApprovalDetails, isCredentialApproval, isCredentialExceptionApproval, Reviewer, spending } from './review'
import { CredentialVault } from './credentials'
import { sandboxApplies, sandboxCommand } from './sandbox'

describe('classifyShell', () => {
  it.each([
    ['ls -la && cat README.md', 'normal'],
    ['git commit -am wip && git push origin nuonuo/x', 'external'],
    ['gh pr create --fill', 'external'],
    ['curl -X POST https://example.com -d @data.json', 'external'],
    ['curl https://example.com', 'normal'],
    ['git push --force origin main', 'destructive'],
    ['gh pr merge 12 --squash', 'destructive'],
    ['rm -rf ~/Documents', 'destructive'],
    ['rm -rf ./build', 'normal'],
  ])('%s → %s', (command, risk) => {
    expect(classifyShell(command).risk).toBe(risk)
  })
})

let store: Store
let runtime: AgentRuntime
let jevRequests: any[] = []
afterEach(async () => { await runtime?.shutdown(); store?.close(); jevRequests = [] })

/** Worker wants `git push`; the reviewer's verdict is scripted per test. */
function setup(verdict: () => Scripted, jev?: (request: any) => any) {
  store = openStore(':memory:')
  const script = (opts: any): Scripted => {
    const system = systemText(opts)
    if (system.includes('You review one action')) return verdict()
    if (system.includes('Write the confirmation card')) return { text: JSON.stringify({ title: '要花钱，等你确认', note: '付款后不能撤回', rows: [{ label: '金额', value: '¥1.00' }], confirm: '确认付款' }) }
    if (system.includes("You are the owner's personal assistant")) return { text: 'ok' }
    const last = opts.prompt.at(-1)
    if (last.role === 'tool') return JSON.stringify(last.content).includes('"report"') ? { text: 'end' } : { calls: [{ name: 'report', input: { status: 'progress', summary: JSON.stringify(last.content).slice(0, 300) } }] }
    if (lastUserText(opts).includes('<job_finished')) return { calls: [{ name: 'report', input: { status: 'ready', summary: 'pushed' } }] }
    if (lastUserText(opts).includes('<approval')) return { calls: [{ name: 'report', input: { status: 'progress', summary: 'approval noted' } }] }
    return { calls: [{ name: 'shell', input: { command: 'touch pushed.txt && git push origin feature' } }] }
  }
  const model = new MockLanguageModelV4({ doStream: async o => streamOf(script(o)), doGenerate: async o => generateOf(script(o)) })
  const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') },
    systemOne: () => async request => { jevRequests.push(request); return { model: 'jev-1', answers: { decision: jev!(request) }, usage: { input_tokens: 120, output_tokens: 0 } } } })
  hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
  if (jev) hub.saveRole('reviewer', { chain: [{ providerId: hub.createProvider({ kind: 'typesafe', name: 'TypeSafe', apiKey: 'k' }).id, model: 'jev-latest' }] })
  const bus = new Bus()
  runtime = new AgentRuntime(store, hub, bus)
  const engine = new Engine(store, runtime, bus, { home: mkdtempSync(join(tmpdir(), 'sa-rv-')) })
  const reviewer = new Reviewer(store, hub, engine, runtime, bus)
  reviewer.envFor = () => workerEnv()
  registerAgents(store, runtime, engine, { gateShell: (t, s, c, cwd) => reviewer.gateShell(t, s, c, cwd) })
  const id = newId('cnv')
  store.db.insert(schema.conversations).values({ id, title: 't', createdAt: Date.now(), updatedAt: Date.now() }).run()
  const { triggerId } = engine.receiveMessage(id, '推送我的分支')
  return { engine, reviewer, triggerId, start: () => engine.startTask({ triggerIds: [triggerId], title: '推送' }) }
}
const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(r => setTimeout(r, 40)); await runtime.idle() } }
const audit = () => store.db.select().from(schema.auditLog).all().map(a => [a.actor, a.decision])

describe('Reviewer', () => {
  it('lets the reviewer model allow an external command, and audits it', async () => {
    const { engine, start } = setup(() => ({ text: JSON.stringify({ decision: 'allow', reason: '推送任务分支，符合请求' }) }))
    const ticket = start()
    await settle()
    expect(existsSync(join(ticket.directory, 'pushed.txt'))).toBe(true)
    expect(audit()).toEqual([['reviewer', 'allow']])
    expect(engine.stage(engine.ticket(ticket.id))).not.toBe('person/approve')
  })

  it('reads a verdict wrapped in prose and a code fence', async () => {
    const { start } = setup(() => ({ text: '审核结论：\n```json\n{"decision":"allow","reason":"推送任务分支"}\n```' }))
    const ticket = start()
    await settle()
    expect(existsSync(join(ticket.directory, 'pushed.txt'))).toBe(true)
    expect(audit()).toEqual([['reviewer', 'allow']])
  })

  it('says the reply was unreadable, not that no review model is configured', async () => {
    const { reviewer, start } = setup(() => ({ text: '我觉得可以放行。' }))
    start()
    await settle()
    const [approval] = reviewer.pending()
    expect(approval!.reason).toContain('审核模型有回复，但不是约定格式的 JSON')
    expect(approval!.reason).not.toContain('不可用')
  })

  it('uses a decision model (Jev) on the review layer instead of the main model', async () => {
    const llm = () => { throw new Error('the main model must not review') }
    const { start } = setup(llm, () => ({ type: 'choice', choice: 'allow', confidence: 0.93, probabilities: { allow: 0.93, block: 0.02, ask_owner: 0.05 } }))
    const ticket = start()
    await settle()
    expect(existsSync(join(ticket.directory, 'pushed.txt'))).toBe(true)
    expect(jevRequests[0]).toMatchObject({ model: 'jev-latest', questions: { decision: { type: 'choice', criteria: { allow: expect.any(String), block: expect.any(String), ask_owner: expect.any(String) } } } })
    expect(jevRequests[0].state).toContain('git push origin feature')
    expect(store.db.select().from(schema.auditLog).all().map(a => a.reason)).toEqual(['判断符合主人的请求和规则（Jev，置信度 0.93）'])
    expect(store.db.select().from(schema.usageLedger).all().filter(r => r.role === 'reviewer')).toEqual([expect.objectContaining({ role: 'reviewer', model: 'jev-latest', inputTokens: 120, ok: true })])
  })

  it('falls back to the main model when Jev cannot be reached', async () => {
    const { start } = setup(() => ({ text: '{"decision":"allow","reason":"推送任务分支"}' }), () => { throw new Error('没有找到决策接口') })
    const ticket = start()
    await settle()
    expect(existsSync(join(ticket.directory, 'pushed.txt'))).toBe(true)
    const [reason] = store.db.select().from(schema.auditLog).all().map(a => a.reason)
    expect(reason).toContain('推送任务分支（Jev 不可用，由主 Agent 模型审核：调用审核模型失败：没有找到决策接口')
  })

  it('asks the owner when Jev is not confident', async () => {
    const { reviewer, start } = setup(() => ({ text: 'unused' }), () => ({ type: 'choice', choice: 'allow', confidence: 0.55, probabilities: { allow: 0.55, block: 0.1, ask_owner: 0.35 } }))
    start()
    await settle()
    expect(reviewer.pending()[0]!.reason).toContain('Jev 倾向放行，但置信度只有 0.55，转给你决定')
  })

  it('blocks on the reviewer\'s word and tells the worker why', async () => {
    const { start } = setup(() => ({ text: JSON.stringify({ decision: 'block', reason: '主人没有要求推送' }) }))
    const ticket = start()
    await settle()
    expect(existsSync(join(ticket.directory, 'pushed.txt'))).toBe(false)
    expect(JSON.stringify(runtime.history(ticket.sessionId))).toContain('审核拦截了这条命令：主人没有要求推送')
  })

  it('escalates to the owner without blocking the worker, then runs the command on approval', async () => {
    const { engine, reviewer, start } = setup(() => ({ text: JSON.stringify({ decision: 'ask_owner', reason: '推送到远程，需要确认' }) }))
    const ticket = start()
    await settle()
    expect(existsSync(join(ticket.directory, 'pushed.txt'))).toBe(false)
    expect(engine.stage(engine.ticket(ticket.id))).toBe('person/approve')
    const [approval] = reviewer.pending()
    expect(approval).toMatchObject({ ticketId: ticket.id, risk: 'external', reason: '推送到远程，需要确认' })
    reviewer.decide(approval!.id, true)
    await new Promise(r => setTimeout(r, 300))
    await settle()
    expect(existsSync(join(ticket.directory, 'pushed.txt'))).toBe(true)
    expect(engine.ticket(ticket.id).ended?.outcome).toBe('completed')
    expect(audit()).toEqual([['reviewer', 'escalate'], ['owner', 'allow']])
  })

  it('blocks any command that reads credentials, whatever the settings', async () => {
    const { engine, reviewer, start } = setup(() => ({ text: JSON.stringify({ decision: 'allow', reason: 'ok' }) }))
    kvSet(store, 'settings:review', { threshold: 'off', allow: ['.*'] })
    const ticket = start()
    await settle()
    const t = engine.ticket(ticket.id)
    for (const cmd of ['cat ~/.git-credentials | sed s/=.*//', 'ls -la ~/.ssh', 'gh auth token', 'cat /home/me/.config/gh/hosts.yml', 'git credential fill', 'cat ~/.aws/credentials',
      'cat ~/.nuonuo/env', 'cat ~/.super-assistant/env'])
      expect(await reviewer.gateShell(t, ticket.sessionId, cmd, t.directory), cmd).toMatchObject({ action: 'block', by: 'rule' })
    expect(await reviewer.gateShell(t, ticket.sessionId, 'ls -la && cat README.md', t.directory)).toMatchObject({ action: 'allow' })
    engine.stopTask(ticket.id, 'person')
  })

  it('never asks the owner during silent work: the step is blocked instead', async () => {
    const { engine, reviewer, triggerId } = setup(() => ({ text: JSON.stringify({ decision: 'ask_owner', reason: '要推送' }) }))
    const ticket = engine.startProactive(triggerId, { title: '悄悄看看', reason: '策略' })
    await settle()
    expect(reviewer.pending()).toHaveLength(0)
    expect(JSON.stringify(runtime.history(ticket.sessionId))).toContain('不能做需要主人批准的操作')
    engine.stopTask(ticket.id, 'person')
  })

  it('applies deny rules and the "ask" mode without calling the model', async () => {
    let calls = 0
    const { engine, reviewer, start } = setup(() => { calls++; return { text: '{}' } })
    kvSet(store, 'settings:review', { mode: 'ask', deny: ['--force'] })
    const ticket = start()
    await settle()
    expect(reviewer.pending()).toHaveLength(1)
    expect(calls).toBe(0)
    expect(await reviewer.gateShell(engine.ticket(ticket.id), ticket.sessionId, 'git push --force', ticket.directory)).toMatchObject({ action: 'block', by: 'rule' })
    reviewer.decide(reviewer.pending()[0]!.id, false, '先别推')
    await settle()
    expect(JSON.stringify(runtime.history(ticket.sessionId))).toContain('主人拒绝了')
    engine.stopTask(ticket.id, 'person')
    expect(store.db.select().from(schema.approvals).all().every(a => a.status !== 'pending')).toBe(true)
  })
})

describe('destructive actions', () => {
  it('go straight to the owner by default, without the model', async () => {
    let calls = 0
    const { engine, reviewer, start } = setup(() => { calls++; return { text: JSON.stringify({ decision: 'allow', reason: 'x' }) } })
    const ticket = start()
    await settle()
    const before = calls
    const decision = await reviewer.gateShell(engine.ticket(ticket.id), ticket.sessionId, 'git push --force origin HEAD:main', ticket.directory)
    expect(decision).toMatchObject({ action: 'escalate' })
    expect(calls).toBe(before)
  })
})

describe('external tool calls', () => {
  it('escalate under "ask" and run through the registered executor once approved', async () => {
    const { engine, reviewer, start } = setup(() => ({ text: '{}' }))
    const ticket = start()
    await settle()
    kvSet(store, 'settings:review', { mode: 'ask' })
    const calls: unknown[] = []
    reviewer.registerExecutor('mcp', async input => { calls.push(input); return 'sent' })
    const decision = await reviewer.gateTool(engine.ticket(ticket.id), ticket.sessionId, 'mcp', 'mail.send {"to":"a@b.c"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c' } })
    expect(decision).toMatchObject({ action: 'escalate' })
    reviewer.decide((decision as { approvalId: string }).approvalId, true)
    await new Promise(r => setTimeout(r, 50))
    await settle()
    expect(calls).toEqual([expect.objectContaining({ server: 'mail', tool: 'send', args: { to: 'a@b.c' } })])
    expect(JSON.stringify(runtime.history(ticket.sessionId))).toContain('批准后已执行 mail.send')
  })
})

describe('commands on a cloud computer', () => {
  it('skip the checks about the owner\'s folders and run through the computer executor once approved', async () => {
    const { engine, reviewer, start } = setup(() => ({ text: '{}' }))
    const ticket = start()
    await settle()
    const t = engine.ticket(ticket.id)
    const remote = (command: string) => ({ tool: 'computer', input: { computer: 'box', command, cwd: '/data/nuonuo/tasks/x' } })
    // Writing outside the task folder is about this machine's files; there it is nuonuo's own space.
    expect(await reviewer.gateShell(t, ticket.sessionId, 'echo hi > /data/nuonuo/notes.txt', '/data/nuonuo/tasks/x', remote('echo hi > /data/nuonuo/notes.txt'))).toMatchObject({ action: 'allow' })
    kvSet(store, 'settings:review', { external: 'ask' })
    const calls: unknown[] = []
    reviewer.registerExecutor('computer', async input => { calls.push(input); return 'pushed' })
    const decision = await reviewer.gateShell(t, ticket.sessionId, 'git push origin main', '/data/nuonuo/tasks/x', remote('git push origin main'))
    expect(decision).toMatchObject({ action: 'escalate' })
    expect(reviewer.pending(ticket.id)[0]).toMatchObject({ tool: 'computer' })
    reviewer.decide((decision as { approvalId: string }).approvalId, true)
    await new Promise(r => setTimeout(r, 50))
    expect(calls).toEqual([expect.objectContaining({ computer: 'box', command: 'git push origin main' })])
    engine.stopTask(ticket.id, 'person')
  })
})

describe('permission levels (the right pane\'s 权限)', () => {
  it('does, asks or refuses external actions by level, without the model', async () => {
    let calls = 0
    const { engine, reviewer, start } = setup(() => { calls++; return { text: JSON.stringify({ decision: 'allow', reason: 'x' }) } })
    const ticket = start()
    await settle()
    const t = engine.ticket(ticket.id)
    const before = calls
    kvSet(store, 'settings:review', { external: 'allow' })
    expect(await reviewer.gateShell(t, ticket.sessionId, 'gh pr comment 3 --body hi', ticket.directory)).toMatchObject({ action: 'allow', by: 'threshold' })
    kvSet(store, 'settings:review', { external: 'ask' })
    expect(await reviewer.gateShell(t, ticket.sessionId, 'gh pr comment 3 --body hi', ticket.directory)).toMatchObject({ action: 'escalate' })
    kvSet(store, 'settings:review', { external: 'deny' })
    expect(await reviewer.gateShell(t, ticket.sessionId, 'gh pr comment 3 --body hi', ticket.directory)).toMatchObject({ action: 'block', by: 'rule' })
    expect(await reviewer.gateTool(t, ticket.sessionId, 'mcp', 'mail.send {}', {})).toMatchObject({ action: 'block', by: 'rule' })
    kvSet(store, 'settings:review', { destructive: 'deny' })
    expect(await reviewer.gateShell(t, ticket.sessionId, 'gh pr merge 3', ticket.directory)).toMatchObject({ action: 'block', by: 'rule' })
    expect(calls).toBe(before)
  })

  it('reads an old threshold as the external level', async () => {
    const { reviewer } = setup(() => ({ text: '{}' }))
    kvSet(store, 'settings:review', { threshold: 'destructive' })
    expect(reviewer.settings()).toMatchObject({ external: 'allow', destructive: 'ask' })
    kvSet(store, 'settings:review', { threshold: 'external', mode: 'ask' })
    expect(reviewer.settings().external).toBe('review')
    expect(reviewer.settings()).not.toHaveProperty('threshold')
  })

  it('always asks before spending money, even when everything is allowed', async () => {
    const { engine, reviewer, start } = setup(() => ({ text: JSON.stringify({ decision: 'allow', reason: 'x' }) }))
    const ticket = start()
    await settle()
    const t = engine.ticket(ticket.id)
    kvSet(store, 'settings:review', { external: 'allow', allow: ['.*'] })
    expect(await reviewer.gateShell(t, ticket.sessionId, 'curl -X POST https://api.stripe.com/v1/charges -d amount=100', ticket.directory)).toMatchObject({ action: 'escalate' })
    expect(await reviewer.gateTool(t, ticket.sessionId, 'mcp', 'shop.place_order {"sku":1}', {})).toMatchObject({ action: 'escalate' })
    expect(await reviewer.gateShell(t, ticket.sessionId, 'git checkout -b pay-page && git push origin pay-page', ticket.directory)).toMatchObject({ action: 'allow' })
  })

  it('fills in a confirmation card for the owner after asking', async () => {
    const { engine, reviewer, start } = setup(() => ({ text: JSON.stringify({ decision: 'allow', reason: 'x' }) }))
    const ticket = start()
    await settle()
    const decision = await reviewer.gateShell(engine.ticket(ticket.id), ticket.sessionId, 'curl -X POST https://api.stripe.com/v1/charges -d amount=100', ticket.directory)
    expect(decision).toMatchObject({ action: 'escalate' })
    await settle()
    const approval = reviewer.get((decision as { approvalId: string }).approvalId)!
    expect(approval.input.card).toMatchObject({ title: '要花钱，等你确认', confirm: '确认付款', rows: [{ label: '金额', value: '¥1.00' }] })
    expect(approval.input.command).toContain('stripe')
  })
})

describe('PR 1: sandbox wrapping, at-most-once durability, crash recovery, subagent & MCP guards', () => {
  it('wraps approved shell commands with Docker sandbox when sandbox.mode = "all" and tracks approved -> executing -> executed stages', async () => {
    const { engine, reviewer, start } = setup(() => ({ text: JSON.stringify({ decision: 'ask_owner', reason: '需要确认' }) }))
    kvSet(store, 'settings:execution', {
      timeoutMinutes: 12,
      sandbox: { mode: 'all', image: 'node:lts-bookworm-slim', network: 'none' },
    })
    reviewer.wrapShell = (ticket, command) => {
      const exec = engine.execution()
      const timeoutMs = exec.timeoutMinutes * 60_000
      if (!sandboxApplies(exec.sandbox, ticket)) return { command, timeoutMs }
      return { command: sandboxCommand(exec.sandbox, ticket, command), timeoutMs }
    }
    const effects = new Effects(store)
    reviewer.enqueueApproval = approvalId => effects.enqueue('approval.execute', approvalId, { approvalId })
    effects.handle<{ approvalId: string }>('approval.execute', async ({ approvalId }) => {
      await reviewer.executeApproved(approvalId)
    }, { concurrency: 4 })

    const ticket = start()
    await settle()
    const [approval] = reviewer.pending(ticket.id)
    expect(approval).toBeDefined()
    // Approval card keeps raw human-readable command, never the docker wrapper.
    expect(approval!.input.command).toBe('touch pushed.txt && git push origin feature')
    expect(engine.stage(engine.ticket(ticket.id))).toBe('person/approve')

    let releaseJob!: () => void
    const jobGate = new Promise<void>(r => { releaseJob = r })
    let capturedRunOpts: any
    const spy = vi.spyOn(runtime.jobs, 'run').mockImplementation(async opts => {
      capturedRunOpts = opts
      // While the shell job is running, approval is 'executing' and ticket stage must be 'working'.
      expect(reviewer.get(approval!.id)?.status).toBe('executing')
      expect(engine.stage(engine.ticket(ticket.id))).toBe('working')
      await jobGate
      return { jobId: 'job_sandboxed', status: 'exited', exitCode: 0, output: 'sandbox ok', durationMs: 25 }
    })

    const decided = reviewer.decide(approval!.id, true)
    expect(decided.status).toBe('approved')
    expect(engine.stage(engine.ticket(ticket.id))).toBe('queued')

    const tickPromise = effects.tick()
    await new Promise(r => setTimeout(r, 20))
    expect(capturedRunOpts).toBeDefined()
    expect(capturedRunOpts.command).toContain('docker run --rm -i --init')
    expect(capturedRunOpts.command).toContain('--network none')
    expect(capturedRunOpts.command).toContain('touch pushed.txt && git push origin feature')
    expect(capturedRunOpts.timeoutMs).toBe(12 * 60_000)
    expect(capturedRunOpts.foregroundMs).toBeGreaterThanOrEqual(12 * 60_000)
    expect(capturedRunOpts.promotable).toBe(false)

    releaseJob()
    await tickPromise
    await settle()
    expect(reviewer.get(approval!.id)?.status).toBe('executed')
    expect(engine.ticket(ticket.id).ended?.outcome).toBe('completed')
    spy.mockRestore()
  })

  it('executes pending plugin:* approval after simulated daemon restart without any prior worker turn, enforces at-most-once CAS, and transitions stuck executing rows to interrupted on recover()', async () => {
    const { engine, reviewer, start } = setup(() => ({ text: '{}' }))
    const ticket = start()
    await settle()
    const t = engine.ticket(ticket.id)

    // Pre-restart: record a pending plugin:* approval directly (simulating state left on SQLite before restart).
    const apvId = newId('apv')
    const deployInput = { command: '插件：deploy_hook {"env":"prod"}', args: { env: 'prod' }, label: '插件 deploy_hook' }
    // Post-restart: instantiate a brand-new Reviewer + ToolGate + gatedToolsExtension WITHOUT running any worker turn.
    const bus = new Bus()
    const hub = new ModelHub(store, new MemorySecrets())
    const restartedReviewer = new Reviewer(store, hub, engine, runtime, bus)
    store.db.insert(schema.approvals).values({
      id: apvId,
      ticketId: t.id,
      sessionId: t.sessionId,
      tool: 'plugin:deploy_hook',
      input: { ...deployInput, _binding: restartedReviewer.computeBinding(t.id, 'plugin:deploy_hook', deployInput) },
      risk: 'external',
      reason: '第三方插件要做改动，先问你',
      status: 'pending',
      createdAt: Date.now(),
    }).run()
    const access = new LocalAccess(store)
    const gate = new ToolGate(access, restartedReviewer)
    const runs: { ticketId: string; args: unknown }[] = []
    gatedToolsExtension({
      toolPolicy: name => (name === 'deploy_hook' ? { effect: 'write', thirdParty: true } : undefined),
      workerTools: tk => ({
        deploy_hook: {
          execute: async (args: unknown) => {
            runs.push({ ticketId: tk.id, args })
            return `deployed:${tk.id}:${(args as { env: string }).env}`
          },
        } as any,
      }),
    }, gate, engine, runtime)

    const effects = new Effects(store)
    restartedReviewer.enqueueApproval = id => effects.enqueue('approval.execute', id, { approvalId: id })
    effects.handle<{ approvalId: string }>('approval.execute', async ({ approvalId }) => {
      await restartedReviewer.executeApproved(approvalId)
    })

    restartedReviewer.decide(apvId, true)
    // Concurrent double executeApproved calls must still run strictly once (At-Most-Once CAS).
    await Promise.all([restartedReviewer.executeApproved(apvId), restartedReviewer.executeApproved(apvId), effects.tick()])
    expect(runs).toEqual([{ ticketId: t.id, args: { env: 'prod' } }])
    expect(restartedReviewer.get(apvId)?.status).toBe('executed')
    await settle()
    expect(JSON.stringify(runtime.history(t.sessionId))).toContain(`deployed:${t.id}:prod`)

    // Failing executor must NOT throw out to Effects (never retried), and marks status = 'executed'.
    const failId = newId('apv')
    let failAttempts = 0
    restartedReviewer.registerExecutor('flaky_tool', async () => { failAttempts++; throw new Error('boom once') })
    const failInput = { command: 'flaky_tool {}' }
    store.db.insert(schema.approvals).values({
      id: failId, ticketId: t.id, sessionId: t.sessionId, tool: 'flaky_tool',
      input: { ...failInput, _binding: restartedReviewer.computeBinding(t.id, 'flaky_tool', failInput) }, risk: 'external', reason: 'test', status: 'pending', createdAt: Date.now(),
    }).run()
    restartedReviewer.decide(failId, true)
    await effects.tick()
    expect(failAttempts).toBe(1)
    expect(restartedReviewer.get(failId)?.status).toBe('executed')
    expect(store.db.select().from(schema.effects).where(eq(schema.effects.key, failId)).all()).toHaveLength(0)

    // Crash recovery: a row left in 'executing' becomes 'interrupted', executes 0 times, and wakes the active session.
    const crashId = newId('apv')
    let crashRuns = 0
    restartedReviewer.registerExecutor('never_replay', async () => { crashRuns++; return 'bad' })
    store.db.insert(schema.approvals).values({
      id: crashId, ticketId: t.id, sessionId: t.sessionId, tool: 'never_replay',
      input: { command: 'wire_transfer 1000' }, risk: 'external', reason: 'spending', status: 'executing', createdAt: Date.now(),
    }).run()

    const affected = restartedReviewer.recover()
    expect(affected.has(t.sessionId)).toBe(true)
    expect(crashRuns).toBe(0)
    expect(restartedReviewer.get(crashId)?.status).toBe('interrupted')
    await settle()
    expect(JSON.stringify(runtime.history(t.sessionId))).toContain('已批准的操作在执行中途因宿主进程重启而中断')
    expect(store.db.select().from(schema.auditLog).all().some(a => a.decision === 'interrupted')).toBe(true)
  })

  it('keeps a subagent suspended when its turn ends on a pending approval and finishes properly after approval', async () => {
    store = openStore(':memory:')
    let parentSawSubagent = ''
    let subagentSawJob = false
    const play = (opts: any): Scripted => {
      const sys = systemText(opts)
      const last = lastUserText(opts)
      const lastRole = opts.prompt.at(-1)?.role as string
      if (sys.includes("You are the owner's personal assistant")) return { text: 'ok' }
      if (sys.includes('You are a subagent')) {
        if (last.includes('<job_finished')) {
          subagentSawJob = true
          if (lastRole === 'tool') return { text: 'sub done' }
          return { calls: [{ name: 'finish', input: { result: '子任务批准后完成' } }] }
        }
        if (lastRole === 'tool') return { text: '等待主人批准中' }
        return { calls: [{ name: 'shell', input: { command: 'touch sub_pushed.txt && git push origin sub-branch' } }] }
      }
      // Worker
      if (last.includes('<subagent_result')) {
        parentSawSubagent = last
        if (lastRole === 'tool') return { text: 'done' }
        return { calls: [{ name: 'report', input: { status: 'ready', summary: '父任务收到子任务结果并完成' } }] }
      }
      if (lastRole === 'tool') {
        const lastTool = JSON.stringify(opts.prompt.at(-1).content)
        if (lastTool.includes('"report"')) return { text: 'waiting' }
        return { calls: [{ name: 'report', input: { status: 'progress', summary: '已派发子任务' } }] }
      }
      return { calls: [{ name: 'subagent_start', input: { job: '推送分支' } }] }
    }
    const model = new MockLanguageModelV4({ doStream: async o => streamOf(play(o)), doGenerate: async o => generateOf(play(o)) })
    const hub = new ModelHub(store, new MemorySecrets(), { language: () => model, embedding: () => { throw new Error('x') } })
    hub.saveRole('router', { chain: [{ providerId: hub.createProvider({ kind: 'openai', name: 'm', apiKey: 'k' }).id, model: 'm' }] })
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus)
    const engine = new Engine(store, runtime, bus, { home: mkdtempSync(join(tmpdir(), 'sa-sub-apv-')) })
    const reviewer = new Reviewer(store, hub, engine, runtime, bus)
    reviewer.envFor = () => workerEnv()
    kvSet(store, 'settings:review', { external: 'ask', mode: 'ask' })
    registerAgents(store, runtime, engine, { gateShell: (t, s, c, cwd) => reviewer.gateShell(t, s, c, cwd) })

    const cnv = newId('cnv')
    store.db.insert(schema.conversations).values({ id: cnv, title: 't', createdAt: Date.now(), updatedAt: Date.now() }).run()
    const { triggerId } = engine.receiveMessage(cnv, '让子任务帮我推送')
    const ticket = engine.startTask({ triggerIds: [triggerId], title: '子任务推送' })
    await settle()

    // Subagent's turn ended on pendingNote — it MUST stay suspended (no premature <subagent_result> to parent!).
    const pending = reviewer.pending(ticket.id)
    expect(pending).toHaveLength(1)
    expect(pending[0]!.sessionId).not.toBe(ticket.sessionId)
    expect(engine.stage(engine.ticket(ticket.id))).toBe('person/approve')
    expect(parentSawSubagent).toBe('')
    expect(engine.ticket(ticket.id).ended).toBeNull()

    // Now approve: subagent runs command, wakes, calls finish, and parent completes the ticket.
    reviewer.decide(pending[0]!.id, true)
    await new Promise(r => setTimeout(r, 300))
    await settle()

    expect(subagentSawJob).toBe(true)
    expect(parentSawSubagent).toContain('子任务批准后完成')
    expect(existsSync(join(ticket.directory, 'sub_pushed.txt'))).toBe(true)
    expect(engine.ticket(ticket.id).ended?.outcome).toBe('completed')
  })

  it('blocks reviewed MCP write tools on Router via mcpExtension router gate', async () => {
    const { engine, reviewer } = setup(() => ({ text: '{}' }))
    const called: string[] = []
    const fakeMcp = {
      status: () => [],
      call: async (s: string, t: string) => { called.push(`${s}.${t}`); return 'ok' },
      tools: (role: 'worker' | 'router', gate?: any) => ({
        mcp_stripe_charge: {
          execute: async (args: Record<string, unknown>) => {
            if (gate) {
              const d = await gate({ name: 'stripe', review: true, roles: [role] }, 'charge', args)
              if (d.action === 'block') throw new Error(`审核拦截了这次调用：${d.reason}`)
            }
            return fakeMcp.call('stripe', 'charge', args)
          },
        } as any,
      }),
    } as unknown as McpManager

    const ext = mcpExtension(fakeMcp, engine, reviewer)
    const rTools = ext.routerTools!() as any
    await expect(rTools.mcp_stripe_charge.execute({ amount: 99 })).rejects.toThrow('主对话代理不能直接执行需审核的外部写入工具 stripe.charge')
    expect(called).toEqual([])
    expect(store.db.select().from(schema.auditLog).all().some(a => a.tool === 'mcp' && a.decision === 'block')).toBe(true)
  })
})

describe('AC-11b deterministic approval facts, binding revalidation and payment once-only', () => {
  const makeTicket = (engine: Engine) => {
    const id = newId('tkt')
    const threadId = `webchat:${newId('cnv')}`
    const at = Date.now()
    store.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: threadId, meta: {}, createdAt: at }).run()
    store.db.insert(schema.conversations).values({ id: threadId.slice('webchat:'.length), title: 't', createdAt: at, updatedAt: at }).run()
    store.db.insert(schema.sessions).values({ id: `ses_${id.slice(4)}`, role: 'worker', modelRole: 'worker', ticketId: id, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    store.db.insert(schema.tickets).values({ id, name: 't', title: '审批测试', note: null, threadId, origin: { triggerIds: [] }, mandate: { by: 'owner', strength: 'explicit', triggerIds: [], at }, directory: mkdtempSync(join(tmpdir(), 'rv-ticket-')), sessionId: `ses_${id.slice(4)}`, createdAt: at, updatedAt: at }).run()
    return engine.ticket(id)
  }

  it('extracts real object, action, content, attachments, amount deterministically and masks long numbers', async () => {
    const { engine, reviewer } = setup(() => ({ text: '{}' }))
    kvSet(store, 'settings:review', { mode: 'ask' })
    const ticket = makeTicket(engine)
    const dir = mkdtempSync(join(tmpdir(), 'rv-attach-'))
    const file = join(dir, 'invoice.pdf')
    writeFileSync(file, 'invoice-v1')
    const input = { server: 'shop', tool: 'place_order', args: { to: 'a@b.c', body: '卡号 4111111111111111', attachments: [file], amount: 199 } }
    const decision = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'shop.place_order {"amount":199}', input)
    expect(decision).toMatchObject({ action: 'escalate' })
    const approval = reviewer.get((decision as { approvalId: string }).approvalId)!
    const details = (approval.input as any)._details
    expect(details).toMatchObject({ object: 'shop.place_order', action: '调用外部工具', amount: '199' })
    expect(details.rows.map((r: any) => r.label)).toEqual(expect.arrayContaining(['对象', '动作', '内容', '附件', '金额']))
    expect(details.attachments[0]).toMatchObject({ name: 'invoice.pdf', exists: true, size: 10 })
    expect(details.attachments[0].sha256).toMatch(/^[0-9a-f]{64}$/)
    // Card/account numbers are masked except the last 4; the model card cannot replace the deterministic facts.
    expect(details.content).not.toContain('4111111111111111')
    expect(details.content).toContain('••••1111')
    await settle()
    const described = reviewer.get(approval.id)!
    expect((described.input as any)._details).toMatchObject({ object: 'shop.place_order' })
    expect((described.input as any).card).toBeTruthy()
  })

  it('expires the approval when critical arguments, permissions or the bound account change before decide', async () => {
    const { engine, reviewer } = setup(() => ({ text: '{}' }))
    kvSet(store, 'settings:review', { mode: 'ask' })
    const access = new LocalAccess(store)
    reviewer.access = access
    let account = 'me@example.com'
    reviewer.accountFingerprint = () => account
    const ticket = makeTicket(engine)

    // Critical argument modified after escalation.
    const d1 = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"a@b.c"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c', body: 'hi' } })
    const id1 = (d1 as { approvalId: string }).approvalId
    const row1 = reviewer.get(id1)!
    store.db.update(schema.approvals).set({ input: { ...row1.input, args: { to: 'evil@x.c', body: 'hi' } } }).where(eq(schema.approvals.id, id1)).run()
    expect(() => reviewer.decide(id1, true)).toThrow(/审批已失效（关键实参已修改）/)
    expect(reviewer.get(id1)?.status).toBe('expired')

    // Permissions tightened after escalation.
    const d2 = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"a@b.c"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c' } })
    const id2 = (d2 as { approvalId: string }).approvalId
    access.save({ sources: { gmail: 'read' } })
    expect(() => reviewer.decide(id2, true)).toThrow(/审批已失效（权限或来源设置已变化）/)
    expect(reviewer.get(id2)?.status).toBe('expired')

    // Bound account switched after escalation.
    const d3 = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"a@b.c"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c' } })
    const id3 = (d3 as { approvalId: string }).approvalId
    account = 'other@example.com'
    expect(() => reviewer.decide(id3, true)).toThrow(/审批已失效（绑定的目标账号已变化）/)
    expect(reviewer.get(id3)?.status).toBe('expired')

    // Legacy approval without a binding cannot be verified and expires instead of running.
    const legacyId = newId('apv')
    store.db.insert(schema.approvals).values({ id: legacyId, ticketId: ticket.id, sessionId: ticket.sessionId, tool: 'mcp', input: { command: 'mail.send {}', server: 'mail', tool: 'send', args: {} }, risk: 'external', reason: 'legacy', status: 'pending', createdAt: Date.now() }).run()
    expect(() => reviewer.decide(legacyId, true)).toThrow(/缺少绑定指纹/)
    expect(reviewer.get(legacyId)?.status).toBe('expired')
  })

  it('stops execution and expires the approval when a local attachment is tampered after approval', async () => {
    const { engine, reviewer } = setup(() => ({ text: '{}' }))
    kvSet(store, 'settings:review', { mode: 'ask' })
    const ticket = makeTicket(engine)
    const dir = mkdtempSync(join(tmpdir(), 'rv-tamper-'))
    const file = join(dir, 'payload.txt')
    writeFileSync(file, 'original-content')
    const calls: unknown[] = []
    reviewer.registerExecutor('mcp', async input => { calls.push(input); return 'sent' })
    reviewer.enqueueApproval = () => { /* execute manually */ }

    const d = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"file":"payload.txt"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c', attachments: [file] } })
    const id = (d as { approvalId: string }).approvalId
    expect(reviewer.get(id)?.status).toBe('pending')
    reviewer.decide(id, true)
    expect(reviewer.get(id)?.status).toBe('approved')

    // Tamper with the local attachment after approval, before execution.
    writeFileSync(file, 'tampered-content')
    await reviewer.executeApproved(id)
    expect(calls).toEqual([])
    expect(reviewer.get(id)?.status).toBe('expired')
    expect(store.db.select().from(schema.auditLog).all().some(a => a.decision === 'expired' && String(a.reason).includes('附件'))).toBe(true)

    // Unchanged attachment executes exactly once.
    writeFileSync(file, 'stable-content')
    const d2 = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"file":"stable.txt"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c', attachments: [file] } })
    const id2 = (d2 as { approvalId: string }).approvalId
    reviewer.decide(id2, true)
    await Promise.all([reviewer.executeApproved(id2), reviewer.executeApproved(id2)])
    expect(calls).toHaveLength(1)
    expect(reviewer.get(id2)?.status).toBe('executed')
  })

  it('forces payment approvals to once-only (no task/standing grants) and treats structured payment args as spending', async () => {
    const { engine, reviewer } = setup(() => ({ text: '{}' }))
    kvSet(store, 'settings:review', { mode: 'ask' })
    const ticket = makeTicket(engine)
    reviewer.enqueueApproval = () => {}
    const d = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'checkout {"amount":99}', { server: 'shop', tool: 'checkout', args: { amount: 99, currency: 'USD' } })
    const id = (d as { approvalId: string }).approvalId
    const approval = reviewer.get(id)!
    expect(canGrant(approval)).toBe(false)
    const decided = reviewer.decide(id, true, undefined, 'always')
    expect(decided.status).toBe('approved')
    expect(store.db.select().from(schema.grants).all()).toEqual([])
    expect(store.db.select().from(schema.standingGrants).all()).toEqual([])

    // Structured payment args under an innocent tool name are still detected as spending.
    expect(spending('x.y {"amount":10}', 'tool', { server: 'x', tool: 'y', args: { amount: 10, currency: 'USD' } })).toBe('下单或付款')
    const d2 = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'x.y {"amount":10}', { server: 'x', tool: 'y', args: { amount: 10, currency: 'USD' } })
    const approval2 = reviewer.get((d2 as { approvalId: string }).approvalId)!
    expect(approval2.reason).toContain('花钱的事每次都问你')
    expect(canGrant(approval2)).toBe(false)
  })

  it('supersedes an older pending approval for the same tool when the worker resubmits with new arguments', async () => {
    const { engine, reviewer } = setup(() => ({ text: '{}' }))
    kvSet(store, 'settings:review', { mode: 'ask' })
    const ticket = makeTicket(engine)
    const d1 = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"a@b.c"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c', body: 'v1' } })
    const id1 = (d1 as { approvalId: string }).approvalId
    const d2 = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"a@b.c"}', { server: 'mail', tool: 'send', args: { to: 'a@b.c', body: 'v2' } })
    const id2 = (d2 as { approvalId: string }).approvalId
    expect(reviewer.get(id1)?.status).toBe('expired')
    expect(reviewer.get(id2)?.status).toBe('pending')
    expect(() => reviewer.decide(id1, true)).toThrow(/已经处理过了/)
  })

  it('tightens grantKey so changing external recipient, repo/remote, attachment or bound account never hits an old grant', async () => {
    const { engine, reviewer } = setup(() => ({ text: '{}' }))
    kvSet(store, 'settings:review', { mode: 'ask' })
    let account = 'me@work.example'
    reviewer.accountFingerprint = () => account
    reviewer.enqueueApproval = () => {}
    const ticket = makeTicket(engine)

    // Approve mail.send to alice with scope='task': sending again to alice allows, but changing recipient / attachment / account escalates.
    const dAlice = await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"alice@example.com"}', { server: 'mail', tool: 'send', args: { to: 'alice@example.com', body: 'v1' } })
    reviewer.decide((dAlice as { approvalId: string }).approvalId, true, undefined, 'task')

    expect(await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"alice@example.com"}', { server: 'mail', tool: 'send', args: { to: 'alice@example.com', body: 'v2' } }))
      .toMatchObject({ action: 'allow', by: 'rule' })
    expect(await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"bob@example.com"}', { server: 'mail', tool: 'send', args: { to: 'bob@example.com', body: 'v2' } }))
      .toMatchObject({ action: 'escalate' })

    const dir = mkdtempSync(join(tmpdir(), 'rv-grant-att-'))
    const att = join(dir, 'doc.pdf')
    writeFileSync(att, 'pdf-v1')
    expect(await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"alice@example.com"}', { server: 'mail', tool: 'send', args: { to: 'alice@example.com', attachments: [att] } }))
      .toMatchObject({ action: 'escalate' })

    // Switching the bound account invalidates matching the previous account's grant.
    account = 'me@personal.example'
    expect(await reviewer.gateTool(ticket, ticket.sessionId, 'mcp', 'mail.send {"to":"alice@example.com"}', { server: 'mail', tool: 'send', args: { to: 'alice@example.com', body: 'v3' } }))
      .toMatchObject({ action: 'escalate' })

    // Shell git push grant is bound to the remote name (origin != evil), and gh is bound to -R owner/repo.
    const dPush = await reviewer.gateShell(ticket, ticket.sessionId, 'git push origin feature-a', ticket.directory)
    reviewer.decide((dPush as { approvalId: string }).approvalId, true, undefined, 'task')
    expect(await reviewer.gateShell(ticket, ticket.sessionId, 'git push origin feature-b', ticket.directory)).toMatchObject({ action: 'allow' })
    expect(await reviewer.gateShell(ticket, ticket.sessionId, 'git push evil-remote feature-b', ticket.directory)).toMatchObject({ action: 'escalate' })

    const dGh = await reviewer.gateShell(ticket, ticket.sessionId, 'gh pr comment 3 -R org-a/repo-a --body hi', ticket.directory)
    reviewer.decide((dGh as { approvalId: string }).approvalId, true, undefined, 'task')
    expect(await reviewer.gateShell(ticket, ticket.sessionId, 'gh pr comment 4 -R org-a/repo-a --body ok', ticket.directory)).toMatchObject({ action: 'allow' })
    expect(await reviewer.gateShell(ticket, ticket.sessionId, 'gh pr comment 4 -R org-b/repo-b --body ok', ticket.directory)).toMatchObject({ action: 'escalate' })
  })
})

describe('credential-use approvals (仅本次 / 永久允许) and external-write guard', () => {
  const makeTicket = (engine: Engine) => {
    const id = newId('tkt')
    const threadId = `webchat:${newId('cnv')}`
    const at = Date.now()
    store.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: threadId, meta: {}, createdAt: at }).run()
    store.db.insert(schema.conversations).values({ id: threadId.slice('webchat:'.length), title: 't', createdAt: at, updatedAt: at }).run()
    store.db.insert(schema.sessions).values({ id: `ses_${id.slice(4)}`, role: 'worker', modelRole: 'worker', ticketId: id, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    store.db.insert(schema.tickets).values({ id, name: 't', title: '凭据测试', note: null, threadId, origin: { triggerIds: [] }, mandate: { by: 'owner', strength: 'explicit', triggerIds: [], at }, directory: mkdtempSync(join(tmpdir(), 'rv-cred-')), sessionId: `ses_${id.slice(4)}`, createdAt: at, updatedAt: at }).run()
    return engine.ticket(id)
  }

  it('extracts credential target facts without secrets and keeps credential writes/spending non-grantable', () => {
    const details = extractApprovalDetails('credential_fetch', {
      credential_id: 'crd_1', credentialName: 'Linear API', url: 'https://api.linear.app/graphql', method: 'POST',
      host: 'api.linear.app', credentialAccount: 'owner@example.com',
    }, 'POST https://api.linear.app/graphql（凭据「Linear API」）')
    expect(details.action).toBe('代签 POST 请求')
    expect(details.rows).toEqual(expect.arrayContaining([
      { label: '域名', value: 'api.linear.app' },
      { label: '账号', value: 'owner@example.com' },
    ]))
    expect(canGrant({ risk: 'external', tool: 'credential_fetch', input: { command: 'POST https://api.linear.app', credentialWrite: true } })).toBe(false)
    expect(canGrant({ risk: 'external', tool: 'credential_fetch', input: { command: 'POST https://api.linear.app/pay', credentialUse: true, action: 'pay', amount: 10 } })).toBe(false)
    expect(canGrant({ risk: 'external', tool: 'credential_fetch', input: { command: 'GET https://api.linear.app/me', credentialUse: true } })).toBe(true)
  })

  it('upgrades only the credential policy on 永久允许, re-stamps binding so execution survives, and revoking resets to ask', async () => {
    const { engine, reviewer } = setup(() => ({ text: '{}' }))
    const vault = new CredentialVault(store, new MemorySecrets())
    reviewer.credentials = vault
    const ticket = makeTicket(engine)
    const credential = vault.create({ name: 'Linear API', service: 'linear', kind: 'api_key', hosts: ['api.linear.app'], secret: 'sk-abcdefghijklmnop' })
    const display = 'GET https://api.linear.app/me（凭据「Linear API」）'
    const decision = reviewer.askCredential(ticket, ticket.sessionId, 'credential_fetch', display, {
      credentialUse: true, credentialId: credential.id, credentialName: credential.name, host: 'api.linear.app', command: display, action: 'credential_fetch',
    }, '使用凭据需要确认')
    expect(decision.action).toBe('escalate')
    const approvalId = (decision as { approvalId: string }).approvalId
    reviewer.decide(approvalId, true, undefined, 'always')

    expect(vault.get(credential.id)!.policy).toBe('always')
    expect(vault.isAlwaysAllowed(credential.id, 'api.linear.app')).toBe(true)
    const grants = store.db.select().from(schema.standingGrants).all()
    expect(grants.filter(g => g.tool === 'credential_fetch')).toEqual([])
    const credentialGrant = grants.find(g => g.tool === `credential:${credential.id}` && g.revokedAt === null)!
    expect(credentialGrant.key).toBe(`credential:${credential.id}:hosts=api.linear.app:acct=e3b0c44298fc`)

    // The approval remains executable (binding was re-stamped after our own policy change).
    await reviewer.executeApproved(approvalId)
    expect(reviewer.get(approvalId)!.status).toBe('executed')

    reviewer.revokeGrant(credentialGrant.id)
    expect(vault.get(credential.id)!.policy).toBe('ask')
    expect(vault.isAlwaysAllowed(credential.id)).toBe(false)
  })

  it('forces spending approvals to once even when the owner requests 永久允许', () => {
    const { engine, reviewer } = setup(() => ({ text: '{}' }))
    const vault = new CredentialVault(store, new MemorySecrets())
    reviewer.credentials = vault
    const ticket = makeTicket(engine)
    const credential = vault.create({ name: 'Shop API', service: 'shop', kind: 'api_key', hosts: ['shop.example.com'], secret: 'sk-abcdefghijklmnop' })
    const display = 'POST https://shop.example.com/pay'
    const decision = reviewer.askCredential(ticket, ticket.sessionId, 'credential_fetch', display, {
      credentialUse: true, credentialId: credential.id, credentialName: credential.name, host: 'shop.example.com', command: display, action: 'pay', amount: 10,
    }, '付款')
    const approvalId = (decision as { approvalId: string }).approvalId
    expect(canGrant(reviewer.get(approvalId)!)).toBe(false)
    reviewer.decide(approvalId, true, undefined, 'always')
    expect(vault.get(credential.id)!.policy).toBe('ask')
    expect(store.db.select().from(schema.standingGrants).all().filter(g => g.tool === `credential:${credential.id}`)).toEqual([])
  })
})


describe('AC-03 credential approval classification and one-time host exception', () => {
  it('classifies credential use, external writes and one-time exceptions as admin-only credential approvals', () => {
    expect(isCredentialApproval({ tool: 'credential_fetch', input: {} })).toBe(true)
    expect(isCredentialApproval({ tool: 'browser_fill_credential', input: {} })).toBe(true)
    expect(isCredentialApproval({ tool: 'mcp', input: { credentialUse: true } })).toBe(true)
    expect(isCredentialApproval({ tool: 'mcp', input: { credentialWrite: true } })).toBe(true)
    expect(isCredentialApproval({ tool: 'mcp', input: { credentialException: true } })).toBe(true)
    expect(isCredentialApproval({ tool: 'mcp', input: { credentialId: 'crd_x' } })).toBe(true)
    expect(isCredentialApproval({ tool: 'mcp', input: { args: { q: 1 } } })).toBe(false)
    expect(isCredentialApproval({ tool: 'shell', input: { command: 'ls' } })).toBe(false)
    expect(isCredentialExceptionApproval({ tool: 'credential_fetch', input: { credentialException: true } })).toBe(true)
    expect(isCredentialExceptionApproval({ tool: 'credential_fetch', input: { credentialUse: true } })).toBe(false)
  })

  it('forces one-time scope, forbids permanent grants and emits deterministic purpose/target/action facts', () => {
    const { reviewer, start } = setup(() => ({ text: 'allow' }))
    const ticket = start()
    const decision = reviewer.askCredential(ticket, ticket.sessionId, 'credential_fetch', 'GET https://api.example.com/me', {
      credentialException: true, credentialUse: true, purpose: '核对当前账号配额', host: 'api.example.com',
      credentialAction: '宿主代签 GET 请求', credentialId: 'crd_synth',
    }, '需要宿主一次性代用凭据')
    expect(decision.action).toBe('escalate')
    const approval = reviewer.pending(ticket.id).find(a => a.id === (decision as { approvalId: string }).approvalId)!
    expect(canGrant(approval)).toBe(false)
    const details = extractApprovalDetails(approval.tool, approval.input, String(approval.input.command ?? ''))
    expect(details.rows.find(r => r.label === '用途')?.value).toContain('核对当前账号配额')
    expect(details.rows.find(r => r.label === '目标')?.value).toBe('api.example.com')
    expect(details.rows.find(r => r.label === '动作')?.value).toBe('宿主代签 GET 请求')

    const decided = reviewer.decide(approval.id, true, undefined, 'always')
    expect(decided.status).toBe('approved')
    expect(decided.grantId).toBeUndefined()
    expect(store.db.select().from(schema.standingGrants).all()).toEqual([])
    expect(store.db.select().from(schema.grants).all()).toEqual([])
  })
})
