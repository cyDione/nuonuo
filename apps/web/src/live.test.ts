import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ApiError, type ApprovalItem, type Ticket, type TicketDetail, type V1StateSnapshot } from './api'
import {
  applyStateSnapshot,
  createLiveController,
  getLiveState,
  resetLiveState,
  type LiveQueryClient,
} from './live'
import { tx } from './i18n'
import { moodOf, statusLine } from './persona'
import {
  approvalsToTickets,
  buildInspectorNodes,
  computeTicketRunning,
  fetchTicketsWithFallback,
  renderApprovalCard,
} from './tasks'

function makeFakeQc() {
  const invalidated: Array<readonly unknown[] | undefined> = []
  const qc: LiveQueryClient = {
    setQueryData: () => undefined,
    getQueryState: () => undefined,
    cancelQueries: async () => undefined,
    invalidateQueries: async filters => {
      invalidated.push(filters?.queryKey)
    },
  }
  return { qc, invalidated }
}

describe('PR2: SSE cursor tracking, reset + /v1/state atomic reconciliation (live.ts)', () => {
  beforeEach(() => {
    resetLiveState()
  })

  afterEach(() => {
    resetLiveState()
  })

  it('atomically wipes zombie routerState, workerState, and workerText on reset + /v1/state while preserving genuinely running tickets', async () => {
    const { qc, invalidated } = makeFakeQc()
    let emitFrame: ((event: string, data: string, id?: string) => void) | undefined
    const seenLastIds: Array<string | undefined> = []
    let stateFetchCount = 0

    let nextSnap: V1StateSnapshot = {
      cursor: 'b1b2c3d4:10',
      bootId: 'b1b2c3d4',
      serverTime: Date.now(),
      router: { state: 'idle' },
      activeTickets: [
        { id: 'tkt_live', conversationId: 'cnv_1', title: '还在跑的任务', stage: 'working', sessionState: 'running', updatedAt: 2 },
      ],
      pendingApprovals: [],
    }

    const controller = createLiveController({
      qc,
      isReady: () => true,
      onReadySideEffects: () => {},
      fetchState: async () => {
        stateFetchCount++
        return nextSnap
      },
      streamSSE: async (_path, onEvent, signal, opts) => {
        seenLastIds.push(opts?.lastEventId)
        emitFrame = onEvent
        await new Promise<void>(resolve => {
          if (signal.aborted) { resolve(); return }
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    })

    controller.start()
    expect(seenLastIds).toEqual([undefined])

    // 1. Initial connect (`replayed: false`) -> calls `/v1/state` once and sets cursor `b1b2c3d4:10`
    emitFrame!('ready', JSON.stringify({ bootId: 'b1b2c3d4', cursor: 'b1b2c3d4:10', replayed: false }), 'b1b2c3d4:10')
    await new Promise(r => setTimeout(r, 10))
    expect(stateFetchCount).toBe(1)
    expect(controller.getCursor()).toBe('b1b2c3d4:10')
    expect(getLiveState().workerState).toEqual({ tkt_live: 'running' })

    // 2. Live events put router & zombie `tkt_1` into running state with streaming workerText
    emitFrame!('message', JSON.stringify({ type: 'session.state', role: 'router', sessionId: 'ses_router', state: 'running' }), 'b1b2c3d4:11')
    emitFrame!('message', JSON.stringify({ type: 'session.state', role: 'worker', sessionId: 'ses_1', ticketId: 'tkt_1', state: 'running' }), 'b1b2c3d4:12')
    emitFrame!('message', JSON.stringify({ type: 'worker.part', ticketId: 'tkt_1', part: { kind: 'text', delta: '僵尸输出' } }), 'b1b2c3d4:13')
    emitFrame!('message', JSON.stringify({ type: 'worker.part', ticketId: 'tkt_live', part: { kind: 'text', delta: '实时进度' } }), 'b1b2c3d4:14')
    expect(getLiveState().routerState).toBe('running')
    expect(getLiveState().workerState).toEqual({ tkt_live: 'running', tkt_1: 'running' })
    expect(getLiveState().workerText.tkt_1).toBe('僵尸输出')
    expect(controller.getCursor()).toBe('b1b2c3d4:14')

    // 3. Reconnect after sleep -> sends `Last-Event-ID: b1b2c3d4:14`; server restarted with new bootId `99887766` -> emits `reset` + `ready(replayed: false)`
    nextSnap = {
      cursor: '99887766:1',
      bootId: '99887766',
      serverTime: Date.now(),
      router: { state: 'idle' },
      activeTickets: [
        { id: 'tkt_live', conversationId: 'cnv_1', title: '还在跑的任务', stage: 'working', sessionState: 'running', updatedAt: 3 },
      ],
      pendingApprovals: [],
    }
    invalidated.length = 0
    controller.reconnectNow()
    await new Promise(r => setTimeout(r, 10))
    expect(seenLastIds).toEqual([undefined, 'b1b2c3d4:14'])

    emitFrame!('reset', JSON.stringify({ bootId: '99887766', cursor: '99887766:1', reason: 'stale_cursor' }), '99887766:1')
    emitFrame!('ready', JSON.stringify({ bootId: '99887766', cursor: '99887766:1', replayed: false }), '99887766:1')
    await new Promise(r => setTimeout(r, 10))

    // Only ONE `/v1/state` call for the `reset` + `ready` pair!
    expect(stateFetchCount).toBe(2)
    expect(controller.getCursor()).toBe('99887766:1')
    expect(getLiveState().routerState).toBe('idle')
    expect(getLiveState().workerState).toEqual({ tkt_live: 'running' })
    expect(getLiveState().workerState.tkt_1).toBeUndefined()
    expect(getLiveState().workerText.tkt_1).toBeUndefined()
    expect(getLiveState().workerText.tkt_live).toBe('实时进度')
    expect(invalidated).toContain(undefined) // full qc.invalidateQueries()

    // 4. Clean short-drop catch-up (`replayed: true`) -> skips redundant `/v1/state` & full query invalidation storm!
    invalidated.length = 0
    controller.reconnectNow()
    await new Promise(r => setTimeout(r, 10))
    expect(seenLastIds.at(-1)).toBe('99887766:1')

    emitFrame!('message', JSON.stringify({ type: 'session.state', role: 'router', sessionId: 'ses_router', state: 'running' }), '99887766:2')
    emitFrame!('ready', JSON.stringify({ bootId: '99887766', cursor: '99887766:2', replayed: true }), '99887766:2')
    await new Promise(r => setTimeout(r, 10))

    expect(stateFetchCount).toBe(2) // NOT incremented!
    expect(controller.getCursor()).toBe('99887766:2')
    expect(getLiveState().routerState).toBe('running')
    expect(invalidated).not.toContain(undefined) // no full invalidation storm!

    // 5. `event: approval` invalidates tickets/approvals/grants for lightweight clients
    emitFrame!('approval', JSON.stringify({ op: 'requested', approval: { id: 'apv_1' } }), '99887766:3')
    await new Promise(r => setTimeout(r, 200))
    expect(invalidated).toEqual(expect.arrayContaining([['tickets'], ['approvals'], ['grants']]))

    controller.stop()
  })

  it('applyStateSnapshot clears all zombie entries when activeTickets has no running workers', () => {
    applyStateSnapshot({
      cursor: 'aaaa1111:1',
      bootId: 'aaaa1111',
      serverTime: 1,
      router: { state: 'running' },
      activeTickets: [{ id: 'tkt_z', conversationId: 'cnv_1', title: 'Z', stage: 'working', sessionState: 'running', updatedAt: 1 }],
      pendingApprovals: [],
    })
    expect(getLiveState().routerState).toBe('running')
    expect(getLiveState().workerState).toEqual({ tkt_z: 'running' })

    applyStateSnapshot({
      cursor: 'aaaa1111:2',
      bootId: 'aaaa1111',
      serverTime: 2,
      router: { state: 'idle' },
      activeTickets: [],
      pendingApprovals: [],
    })
    expect(getLiveState().routerState).toBe('idle')
    expect(getLiveState().workerState).toEqual({})
  })
})

describe('PR2: ended ticket precedence, lightweight approvals fallback, ApprovalCardView key & Mascot thinking', () => {
  const baseTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
    id: 'tkt_demo',
    title: '整理周报',
    name: '整理周报',
    note: null,
    stage: 'ended',
    stageLabel: '已结束',
    conversationId: 'cnv_1',
    source: 'webchat',
    directory: '/tmp/work',
    latestReport: { status: 'ready', summary: '周报已完成并导出 PDF。', at: 200 },
    attention: null,
    approvals: [],
    ended: { at: 200, by: 'worker', outcome: 'completed' },
    createdAt: 100,
    updatedAt: 200,
    proactive: false,
    why: null,
    ...overrides,
  })

  it('never lets stale liveRunning mask an ended ticket or hide its completion node', () => {
    const detail: TicketDetail = {
      ticket: baseTicket(),
      reports: [{ id: 1, status: 'ready', summary: '周报已完成并导出 PDF。', humanAction: undefined as any, at: 200 }],
      transcript: [],
      running: true, // even stale server flag or stale liveRunning
      jobs: [],
      browser: false,
      project: null,
      usage: { tokens: 100, costUsd: null },
      files: [{ id: 'art_1', name: 'report.pdf', size: 1024 }],
      steps: [{
        id: 'step_1',
        callId: 'call_1',
        tool: 'write_file',
        iconKind: 'file',
        title: '写入 report.pdf',
        brief: '完成',
        status: 'done',
        commandOrInput: 'report.pdf',
        outputText: 'ok',
        durationMs: 50,
        startedAt: 120,
        finishedAt: 170,
      }],
    }

    expect(computeTicketRunning(detail, true)).toBe(false)
    const nodes = buildInspectorNodes(detail, true)
    expect(nodes.some(n => n.kind === 'end' && n.completed)).toBe(true)
  })

  it('falls back to GET /v1/approvals for lightweight [chat, approvals] clients without tasks:read', async () => {
    const approvals: ApprovalItem[] = [
      {
        id: 'apv_1',
        ticketId: 'tkt_pub',
        taskId: 'tkt_pub',
        task: '发布新版本',
        conversationId: 'cnv_main',
        tool: 'shell',
        command: 'npm publish',
        action: '发布包到 npm',
        risk: 'external',
        reason: '需要确认对外发布',
        status: 'pending',
        createdAt: 1_000,
        card: {
          title: '发布到 npm',
          rows: [{ label: '命令', value: 'npm publish' }],
          confirm: '确认发布',
        },
        standing: false,
      },
    ]

    const calls: string[] = []
    const fetcher = {
      async get<T>(path: string): Promise<T> {
        calls.push(path)
        if (path === '/approvals') return { approvals } as T
        throw new ApiError(403, 'forbidden', '没有 tasks:read 权限')
      },
    }

    // Without `tasks:read` in scopes -> directly calls `/approvals` without hitting `/tickets` 403!
    const lightRes = await fetchTicketsWithFallback(['chat', 'approvals'], fetcher)
    expect(calls).toEqual(['/approvals'])
    expect(lightRes.tickets).toHaveLength(1)
    expect(lightRes.tickets[0]).toMatchObject({
      id: 'tkt_pub',
      title: '发布新版本',
      stage: 'person/approve',
      conversationId: 'cnv_main',
      approvals: [
        expect.objectContaining({
          id: 'apv_1',
          command: 'npm publish',
          card: expect.objectContaining({ title: '发布到 npm', confirm: '确认发布' }),
        }),
      ],
    })

    // Also gracefully falls back when `/tickets` returns 403 even if scopes wasn't pre-filtered
    calls.length = 0
    const fallbackRes = await fetchTicketsWithFallback(['chat', 'approvals', 'tasks:read'], fetcher)
    expect(calls).toEqual(['/tickets', '/approvals'])
    expect(fallbackRes.tickets).toHaveLength(1)

    // Group multiple approvals on same ticket cleanly
    const grouped = approvalsToTickets([approvals[0]!, { ...approvals[0]!, id: 'apv_2', createdAt: 2_000 }])
    expect(grouped).toHaveLength(1)
    expect(grouped[0]!.approvals.map(a => a.id)).toEqual(['apv_1', 'apv_2'])
  })

  it('assigns distinct React keys on ApprovalCardView for consecutive approvals apv_1 -> apv_2 on the same ticket', () => {
    const ticketWith = (apvId: string, title: string, confirm: string): Ticket => baseTicket({
      stage: 'person/approve',
      ended: null,
      approvals: [{
        id: apvId,
        command: `cmd-${apvId}`,
        reason: title,
        risk: 'external',
        createdAt: 100,
        card: { title, rows: [{ label: '操作', value: apvId }], confirm },
      }],
    })

    const el1 = renderApprovalCard(ticketWith('apv_1', '第一次审批', '同意第一步'))
    const el2 = renderApprovalCard(ticketWith('apv_2', '第二次审批', '同意第二步'))

    // Different React keys force a clean unmount/remount so `done` resets across consecutive approvals!
    expect(el1.key).toBe('apv_1')
    expect(el2.key).toBe('apv_2')
    expect(el1.key).not.toBe(el2.key)

    const qc = new QueryClient()
    const html1 = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, el1))
    const html2 = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, el2))
    expect(html1).toContain('第一次审批')
    expect(html1).toContain('同意第一步')
    expect(html2).toContain('第二次审批')
    expect(html2).toContain('同意第二步')
    expect(html2).not.toContain('好了')
  })

  it('maps routerState === running to thinking mood/statusLine when no ticket is waiting or working', () => {
    const thinking = statusLine([], 'running')
    expect(thinking).toEqual({ text: tx('在想…'), tone: 'thinking' })
    expect(moodOf(thinking.tone)).toBe('thinking')

    expect(statusLine([], 'idle').tone).toBe('idle')

    // Active working or waiting ticket takes precedence over router thinking state
    const workingTicket = baseTicket({ stage: 'working', ended: null })
    expect(statusLine([workingTicket], 'running').tone).toBe('working')

    const waitingTicket = baseTicket({ stage: 'person/approve', ended: null })
    expect(statusLine([waitingTicket], 'running').tone).toBe('waiting')
  })
})
