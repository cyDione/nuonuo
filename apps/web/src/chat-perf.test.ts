import { describe, expect, it } from 'vitest'
import { safeExternalUrl, type Message, type Ticket } from './api'
import {
  computeAwaitingDelivery,
  filterVisibleMessages,
  INITIAL_VISIBLE_MESSAGES,
  LOAD_MORE_STEP,
  REMARK_PLUGINS,
  sliceMessageWindow,
} from './chat-perf'

function msg(overrides: Partial<Message> & Pick<Message, 'id' | 'role'>): Message {
  return {
    conversationId: 'c1',
    content: 'hello',
    meta: {},
    ticketId: null,
    triggerId: null,
    createdAt: 1_700_000_000_000,
    ...overrides,
  }
}

describe('chat-perf constants', () => {
  it('exports default window constants and stable remark plugins', () => {
    expect(INITIAL_VISIBLE_MESSAGES).toBe(80)
    expect(LOAD_MORE_STEP).toBe(80)
    expect(Array.isArray(REMARK_PLUGINS)).toBe(true)
    expect(REMARK_PLUGINS.length).toBe(1)
  })
})

describe('filterVisibleMessages', () => {
  it('keeps visible user, assistant, and compacted system messages while dropping edited/superseded/other system/event rows', () => {
    const raw: Message[] = [
      msg({ id: 'u1', role: 'user', content: 'old', meta: { edited: true } }),
      msg({ id: 'u2', role: 'user', content: 'corrected' }),
      msg({ id: 'a1', role: 'assistant', content: 'old reply', meta: { superseded: true } }),
      msg({ id: 'a2', role: 'assistant', content: 'new reply' }),
      msg({ id: 's1', role: 'system', content: '', meta: { kind: 'compacted', count: 12 } }),
      msg({ id: 's2', role: 'system', content: 'internal', meta: { kind: 'other' } }),
      msg({ id: 'e1', role: 'event', content: 'evt' }),
    ]

    expect(filterVisibleMessages(raw).map(m => m.id)).toEqual(['u2', 'a2', 's1'])
  })

  it('deduplicates assistant messages with identical meta.callId even when non-adjacent', () => {
    const raw: Message[] = [
      msg({ id: 'a1', role: 'assistant', content: 'first', meta: { callId: 'call_1' }, createdAt: 1000 }),
      msg({ id: 'u1', role: 'user', content: 'interleaved', createdAt: 2000 }),
      msg({ id: 'a2', role: 'assistant', content: 'duplicate', meta: { callId: 'call_1' }, createdAt: 3000 }),
      msg({ id: 'a3', role: 'assistant', content: 'other', meta: { callId: 'call_2' }, createdAt: 4000 }),
    ]

    expect(filterVisibleMessages(raw).map(m => m.id)).toEqual(['a1', 'u1', 'a3'])
  })

  it('drops adjacent duplicate attachment-free assistant replies within 60s on same or unset ticketId', () => {
    const base = 1_700_000_000_000
    const raw: Message[] = [
      msg({ id: 'a1', role: 'assistant', content: 'Done!', createdAt: base, ticketId: 't1' }),
      msg({ id: 'a2', role: 'assistant', content: '  Done!  ', createdAt: base + 59_999, ticketId: 't1' }),
      msg({ id: 'a3', role: 'assistant', content: 'Done!', createdAt: base + 60_000, ticketId: null }),
    ]

    // a2 is within 60s of a1; a3 is within 60s of a2 (1ms apart) and ticketId is null
    expect(filterVisibleMessages(raw).map(m => m.id)).toEqual(['a1'])
  })

  it('keeps adjacent identical assistant replies when separated by >= 60s, on different ticketIds, or carrying attachments', () => {
    const base = 1_700_000_000_000
    const file = { id: 'f1', name: 'report.pdf', mime: 'application/pdf', size: 100 }
    const raw: Message[] = [
      msg({ id: 'a1', role: 'assistant', content: 'Same', createdAt: base, ticketId: 't1' }),
      msg({ id: 'a2', role: 'assistant', content: 'Same', createdAt: base + 60_000, ticketId: 't1' }),
      msg({ id: 'a3', role: 'assistant', content: 'Same', createdAt: base + 61_000, ticketId: 't2' }),
      msg({ id: 'a4', role: 'assistant', content: 'Same', createdAt: base + 62_000, ticketId: 't2', attachments: [file] }),
      msg({ id: 'a5', role: 'assistant', content: 'Same', createdAt: base + 63_000, ticketId: 't2', meta: { attachments: [file] } }),
    ]

    expect(filterVisibleMessages(raw).map(m => m.id)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5'])
  })
})

describe('sliceMessageWindow', () => {
  it('returns trailing window and hidden count when list exceeds limit', () => {
    const items = Array.from({ length: 200 }, (_, i) => i)
    const win = sliceMessageWindow(items, 80)

    expect(win.hiddenCount).toBe(120)
    expect(win.startIndex).toBe(120)
    expect(win.visible).toHaveLength(80)
    expect(win.visible[0]).toBe(120)
    expect(win.visible[79]).toBe(199)
  })

  it('returns all items when items fit within limit or limit is non-positive or non-finite', () => {
    const items = [1, 2, 3, 4, 5]

    expect(sliceMessageWindow(items, 80)).toEqual({ hiddenCount: 0, startIndex: 0, visible: [1, 2, 3, 4, 5] })
    expect(sliceMessageWindow(items, 5)).toEqual({ hiddenCount: 0, startIndex: 0, visible: [1, 2, 3, 4, 5] })
    expect(sliceMessageWindow(items, 0)).toEqual({ hiddenCount: 0, startIndex: 0, visible: [1, 2, 3, 4, 5] })
    expect(sliceMessageWindow(items, -10)).toEqual({ hiddenCount: 0, startIndex: 0, visible: [1, 2, 3, 4, 5] })
    expect(sliceMessageWindow(items, Number.POSITIVE_INFINITY)).toEqual({ hiddenCount: 0, startIndex: 0, visible: [1, 2, 3, 4, 5] })
  })

  it('returns all items when expandAll is true (for in-chat find)', () => {
    const items = Array.from({ length: 150 }, (_, i) => i)
    const win = sliceMessageWindow(items, 80, true)

    expect(win.hiddenCount).toBe(0)
    expect(win.startIndex).toBe(0)
    expect(win.visible).toHaveLength(150)
    expect(win.visible[0]).toBe(0)
    expect(win.visible[149]).toBe(149)
  })

  it('returns empty window for empty input', () => {
    expect(sliceMessageWindow([], 80)).toEqual({ hiddenCount: 0, startIndex: 0, visible: [] })
  })
})

describe('safeExternalUrl & computeAwaitingDelivery', () => {
  it('filters dangerous URL schemes while preserving safe http(s) and optional mailto URLs', () => {
    expect(safeExternalUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
    expect(safeExternalUrl('http://127.0.0.1:7420/page')).toBe('http://127.0.0.1:7420/page')
    expect(safeExternalUrl('mailto:user@example.com')).toBeNull()
    expect(safeExternalUrl('mailto:user@example.com', { allowMailto: true })).toBe('mailto:user@example.com')
    expect(safeExternalUrl('javascript:alert(1)')).toBeNull()
    expect(safeExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(safeExternalUrl('file:///etc/passwd')).toBeNull()
    expect(safeExternalUrl('')).toBeNull()
  })

  it('ignores non-completed tickets and converges awaitingDelivery to false once 60s expires', () => {
    const now = 1_700_000_100_000
    const mkTicket = (ended: Ticket['ended']): Ticket => ({
      id: 't1',
      title: 'Test',
      name: 'Test',
      note: null,
      stage: 'ended',
      stageLabel: '已结束',
      conversationId: 'c1',
      source: 'webchat',
      directory: '',
      latestReport: null,
      attention: null,
      approvals: [],
      ended,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
      proactive: false,
      why: null,
    })

    // Stopped / dropped tickets never trigger awaitingDelivery polling.
    expect(computeAwaitingDelivery([mkTicket({ at: now - 5_000, by: 'owner', outcome: 'stopped' })], [], now)).toEqual({
      awaiting: false,
      expiresAt: null,
    })
    expect(computeAwaitingDelivery([mkTicket({ at: now - 5_000, by: 'owner', outcome: 'dropped' })], [], now)).toEqual({
      awaiting: false,
      expiresAt: null,
    })

    // Recently completed ticket without assistant reply -> awaiting with deterministic expiresAt.
    const completed = mkTicket({ at: now - 10_000, by: 'router', outcome: 'completed' })
    expect(computeAwaitingDelivery([completed], [], now)).toEqual({
      awaiting: true,
      expiresAt: now + 50_000,
    })

    // Once delivery result message arrives -> stops awaiting immediately.
    expect(computeAwaitingDelivery([completed], [msg({ id: 'a1', role: 'assistant', ticketId: 't1', meta: { result: { ticketId: 't1', title: 'Test', status: 'ready' } }, createdAt: now - 2_000 })], now)).toEqual({
      awaiting: false,
      expiresAt: null,
    })

    // Once 60s window expires -> converges to false.
    expect(computeAwaitingDelivery([completed], [], now + 50_001)).toEqual({
      awaiting: false,
      expiresAt: null,
    })
  })
})
