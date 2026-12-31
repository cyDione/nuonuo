import { Bus } from '@nuonuo/agent-runtime'
import type { Engine, Reviewer } from '@nuonuo/core'
import type { OutgoingMessage, SourceRegistry } from '@nuonuo/sources'
import { describe, expect, it } from 'vitest'
import { ChannelApprovals, credentialRequestGuide } from './channel-approvals'

function harness(opts: { approvalsIn?: boolean; source?: string } = {}) {
  const bus = new Bus()
  const approvals = new Map<string, { id: string; ticketId: string; status: string; reason: string; tool: string; input: Record<string, unknown> }>()
  const decided: [string, boolean, string | undefined][] = []
  const reviewer = {
    pending: () => [...approvals.values()].filter(a => a.status === 'pending'),
    get: (id: string) => approvals.get(id),
    decide: (id: string, approve: boolean, note?: string) => { decided.push([id, approve, note]); approvals.get(id)!.status = approve ? 'approved' : 'denied'; bus.emit({ type: 'approval.updated', approvalId: id }) },
  } as unknown as Reviewer
  const tickets: Record<string, { id: string; title: string; threadId: string }> = {
    tkt_tg: { id: 'tkt_tg', title: '清理磁盘', threadId: 'telegram:42:0' },
    tkt_web: { id: 'tkt_web', title: '网页里的任务', threadId: 'webchat:cnv_1' },
  }
  const engine = { ticket: (id: string) => tickets[id]!, replySource: (_r: unknown, id: string) => (id === 'tkt_tg' ? opts.source ?? 'telegram' : 'webchat') } as unknown as Engine
  const sent: (OutgoingMessage & { source: string })[] = []
  const sources = { approvalsIn: () => opts.approvalsIn ?? true, send: (m: OutgoingMessage & { source: string }) => { sent.push(m) } } as unknown as SourceRegistry
  const bridge = new ChannelApprovals(bus, engine, reviewer, sources)
  bridge.register()
  const ask = (id: string, ticketId: string, input: Record<string, unknown> = {
    command: 'rm -rf build',
    _details: { object: '本机命令', action: '运行命令', content: 'rm -rf build', attachments: [], amount: null, rows: [{ label: '对象', value: '本机命令' }, { label: '动作', value: '运行命令' }, { label: '内容', value: 'rm -rf build' }], truncated: false },
  }) => {
    approvals.set(id, { id, ticketId, status: 'pending', reason: '要删除文件', tool: String(input._details ? (input.tool ?? 'shell') : 'shell'), input })
    bus.emit({ type: 'approval.updated', approvalId: id })
  }
  return { ask, sent, decided, sources }
}

describe('approvals in chat channels', () => {
  it('asks in the chat the task came from, takes the answer from there, and marks the card', () => {
    const h = harness()
    h.ask('apv_1', 'tkt_tg')
    h.ask('apv_2', 'tkt_web')
    expect(h.sent).toEqual([expect.objectContaining({ source: 'telegram', threadId: 'telegram:42:0', approval: { id: 'apv_1', state: 'pending' }, text: expect.stringContaining('rm -rf build') })])
    expect(() => h.sources.onApprovalAnswer!('discord', 'apv_1', true, 'x')).toThrow('不属于这里')
    h.sources.onApprovalAnswer!('telegram', 'apv_1', true, 'Telegram @owner')
    expect(h.decided).toEqual([['apv_1', true, '在 Telegram @owner 回答']])
    expect(h.sent.at(-1)).toMatchObject({ approval: { id: 'apv_1', state: 'approved' }, text: '已同意' })
    expect(() => h.sources.onApprovalAnswer!('telegram', 'apv_1', false, 'x')).toThrow('已经处理过了')
  })

  it('stays out of channels where the owner did not allow it', () => {
    const h = harness({ approvalsIn: false })
    h.ask('apv_1', 'tkt_tg')
    expect(h.sent).toEqual([])
  })

  it('guides back to an authorized client when arguments or attachments cannot be fully verified in chat', () => {
    const h = harness()
    // Structured tool with attachments: no one-click payload, only guidance text; channel answers are refused.
    h.ask('apv_attach', 'tkt_tg', {
      command: 'mail.send {"to":"a@b.c"}',
      _details: { object: 'mail.send', action: '调用外部工具', content: '{"to":"a@b.c"}', attachments: [{ path: '/tmp/a.pdf', name: 'a.pdf', exists: true, size: 10, sha256: 'x' }], amount: null, rows: [], truncated: false },
    })
    const sent = h.sent.at(-1)!
    expect(sent.approval).toBeUndefined()
    expect(sent.text).toContain('请在糯糯客户端核对具体参数后确认')
    expect(() => h.sources.onApprovalAnswer!('telegram', 'apv_attach', true, 'Telegram @owner')).toThrow('请在糯糯客户端确认')
    expect(h.decided).toEqual([])

    // Long/truncated shell content also stays client-only.
    h.ask('apv_long', 'tkt_tg', {
      command: 'x'.repeat(600),
      _details: { object: '本机命令', action: '运行命令', content: 'x'.repeat(2000), attachments: [], amount: null, rows: [], truncated: true },
    })
    expect(h.sent.at(-1)!.approval).toBeUndefined()
    expect(() => h.sources.onApprovalAnswer!('telegram', 'apv_long', true, 'Telegram @owner')).toThrow('请在糯糯客户端确认')
  })
})

describe('credential input cards in chat channels', () => {
  it('guides external chat threads to the secure client card and stays out of webchat', () => {
    const engine = {
      ticket: (id: string) => ({ tkt_tg: { id: 'tkt_tg', threadId: 'telegram:42:0' }, tkt_web: { id: 'tkt_web', threadId: 'webchat:cnv_1' } } as Record<string, { id: string; threadId: string }>)[id],
      threadOf: (id: string) => (id === 'cnv_tg' ? 'telegram:9:0' : `webchat:${id}`),
    } as unknown as Engine
    const sources = { hasChannel: (source: string) => source === 'telegram' } as unknown as SourceRegistry
    expect(credentialRequestGuide(engine, sources, { ticketId: 'tkt_tg', conversationId: 'cnv_1' })).toEqual({ source: 'telegram', threadId: 'telegram:42:0' })
    expect(credentialRequestGuide(engine, sources, { ticketId: 'tkt_web', conversationId: 'cnv_1' })).toBeUndefined()
    expect(credentialRequestGuide(engine, sources, { ticketId: null, conversationId: 'cnv_tg' })).toEqual({ source: 'telegram', threadId: 'telegram:9:0' })
    expect(credentialRequestGuide(engine, sources, { ticketId: null, conversationId: 'cnv_web' })).toBeUndefined()
  })
})
