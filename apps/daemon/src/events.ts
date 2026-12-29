/**
 * Turns bus events into what browsers need over SSE. The router's `reply` tool input is parsed while it streams, so the
 * owner sees the answer being written instead of waiting for the whole tool call.
 */
import { randomBytes } from 'node:crypto'
import type { BusEvent } from '@nuonuo/agent-runtime'

/** Substantive Router action tools that create virtual `act_<callId>` activity items. */
export const ROUTER_ACTION_TOOLS = new Set([
  'update_my_settings',
  'update_instructions',
  'update_proactive',
  'schedule_routine',
  'update_routine',
  'remember',
  'propose_skill',
])

export function isRouterActionTool(tool: unknown): boolean {
  return typeof tool === 'string' && ROUTER_ACTION_TOOLS.has(tool)
}

export type ClientEvent =
  | { type: 'message.created'; conversationId: string; messageId: string }
  | { type: 'message.updated'; conversationId: string; messageId: string }
  | { type: 'reply.delta'; conversationId: string; callId: string; text: string }
  | { type: 'ticket.updated'; ticketId: string }
  | { type: 'session.state'; role: string; sessionId: string; ticketId?: string | null; state: string }
  | { type: 'worker.part'; ticketId: string; part: unknown }
  | { type: 'conversation.updated'; conversationId: string }
  | { type: 'activity.updated' }
  | { type: 'persona.updated' }
  | { type: 'goals.updated' }
  | { type: 'skills.updated' }
  | { type: 'feed.updated' }
  | { type: 'ideas.updated' }
  | { type: 'settings.updated'; keys: string[] }
  | { type: 'prefs.updated'; patch: Record<string, unknown> }
  | { type: 'pause.updated' }
  | { type: 'notice'; id: string; kind: string; title: string; body: string; hash: string; silent: boolean; chime: boolean; category?: string; checkedAt?: number }

/** Reads a possibly unfinished JSON object's string field, e.g. `"text":"hel` → `hel`. */
export function partialString(json: string, field: string): string | undefined {
  const m = new RegExp(`"${field}"\\s*:\\s*"`).exec(json)
  if (!m) return undefined
  let out = ''
  for (let i = m.index + m[0].length; i < json.length; i++) {
    const ch = json[i]!
    if (ch === '"') return out
    if (ch !== '\\') { out += ch; continue }
    const next = json[i + 1]
    if (next === undefined) return out
    if (next === 'u') {
      const hex = json.slice(i + 2, i + 6)
      if (hex.length < 4) return out
      out += String.fromCharCode(parseInt(hex, 16)); i += 5; continue
    }
    out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[next] ?? next
    i++
  }
  return out
}

export class EventMapper {
  private pendingRouterActionId: string | null = null

  map(event: BusEvent): ClientEvent[] {
    const e = event as any
    switch (event.type) {
      case 'message.created': return [{ type: 'message.created', conversationId: e.conversationId, messageId: e.messageId }]
      case 'message.updated': return [{ type: 'message.updated', conversationId: e.conversationId, messageId: e.messageId }]
      case 'conversation.updated': return [{ type: 'conversation.updated', conversationId: e.conversationId }]
      case 'ticket.updated': return [{ type: 'ticket.updated', ticketId: e.ticketId }]
      case 'activity.updated': return [{ type: 'activity.updated' }]
      case 'persona.updated': return [{ type: 'persona.updated' }]
      case 'goals.updated': return [{ type: 'goals.updated' }]
      case 'skills.updated': return [{ type: 'skills.updated' }]
      case 'feed.updated': return [{ type: 'feed.updated' }]
      case 'ideas.updated': return [{ type: 'ideas.updated' }]
      case 'settings.updated': return [{ type: 'settings.updated', keys: Array.isArray(e.keys) ? e.keys.map(String) : [] }]
      case 'prefs.updated': return [{ type: 'prefs.updated', patch: e.patch && typeof e.patch === 'object' ? (e.patch as Record<string, unknown>) : {} }]
      case 'pause.updated': return [{ type: 'pause.updated' }]
      case 'notice': return [{ type: 'notice', id: e.id, kind: e.kind, title: e.title, body: e.body, hash: e.hash, silent: e.silent, chime: e.chime,
        ...(typeof e.category === 'string' ? { category: e.category } : {}), ...(typeof e.checkedAt === 'number' ? { checkedAt: e.checkedAt } : {}) }]
      case 'approval.updated': return [{ type: 'ticket.updated', ticketId: e.ticketId }]
      // A subagent's state and text belong to its parent's work; the web shows only the helper itself.
      case 'session.state': return e.role === 'subagent' ? [] : [{ type: 'session.state', role: e.role, sessionId: e.sessionId, ticketId: e.ticketId, state: e.state }]
      case 'session.message': {
        if (e.role === 'worker' && e.ticketId) {
          return [{ type: 'ticket.updated', ticketId: e.ticketId }]
        }
        if (e.role === 'router' && this.pendingRouterActionId) {
          const actionId = this.pendingRouterActionId
          this.pendingRouterActionId = null
          return [{ type: 'ticket.updated', ticketId: actionId }, { type: 'activity.updated' }]
        }
        return []
      }
      case 'session.part': {
        const part = e.part
        // Router and watchdog replies are shown only as complete messages once saved (message.created), never streamed as partial bubbles.
        // Substantive Router action tools (`update_my_settings`, `remember`, etc.) notify the UI so the Activity tab refreshes immediately.
        if (e.role === 'router') {
          if ((part?.kind === 'tool-call' || part?.kind === 'tool-result') && isRouterActionTool(part?.tool)) {
            const actionId = `act_${part.id}`
            this.pendingRouterActionId = actionId
            if (part.kind === 'tool-result') {
              return [{ type: 'ticket.updated', ticketId: actionId }, { type: 'activity.updated' }]
            }
          }
          return []
        }
        if (e.role === 'watchdog') return []
        if (e.ticketId && e.role === 'worker') {
          if (part?.kind === 'tool-call' || part?.kind === 'tool-result') {
            return [{ type: 'worker.part', ticketId: e.ticketId, part }, { type: 'ticket.updated', ticketId: e.ticketId }]
          }
          return [{ type: 'worker.part', ticketId: e.ticketId, part }]
        }
        return []
      }
      default: return []
    }
  }
}

export const EVENT_HUB_MAX_BUFFER = 500

export interface ApprovalSsePayload {
  op: 'requested' | 'resolved'
  approval?: unknown
  id?: string
}

export interface BufferedFrame {
  seq: number
  id: string
  sseEvent: 'message' | 'approval'
  clientEvent?: ClientEvent
  data: unknown
  conversationId?: string
  approvalId?: string
  approvalSnapshot?: ApprovalSsePayload
}

export interface SseOutgoingFrame {
  event: string
  id: string
  data: unknown
}

export interface EventHubOptions {
  maxBuffer?: number
  bootId?: string
  enrichMessage?: (event: Extract<ClientEvent, { type: 'message.created' | 'message.updated' }>) => unknown
  resolveApproval?: (approvalId: string) => ApprovalSsePayload
}

interface EventSubscriber {
  allow: (frame: BufferedFrame) => boolean
  onFrame: (frame: SseOutgoingFrame) => void
}

/** Parses an epoch SSE cursor (`<bootId>:<seq>`). Returns null on malformed input. */
export function parseEventCursor(raw: string | null | undefined): { bootId: string; seq: number } | null {
  if (!raw) return null
  const trimmed = raw.trim()
  const match = /^([^:\s]+):(\d+)$/.exec(trimmed)
  if (!match) return null
  const seq = Number(match[2])
  if (!Number.isSafeInteger(seq) || seq < 0) return null
  return { bootId: match[1]!, seq }
}

/**
 * Process/app-level SSE hub with `<bootId>:<seq>` epoch cursors and a 500-frame ring buffer.
 * Both `message` (`ClientEvent`) and `approval` frames share one globally-ordered sequence space
 * so `Last-Event-ID` incremental replay and RBAC filtering are atomic and gap-free.
 */
export class EventHub {
  readonly bootId: string
  private readonly maxBuffer: number
  private readonly mapper = new EventMapper()
  private readonly buffer: BufferedFrame[] = []
  private readonly subscribers = new Set<EventSubscriber>()
  private eventSeq = 0
  private unsubscribeBus: (() => void) | null = null

  constructor(
    bus: { on: (fn: (event: BusEvent) => void) => () => void },
    private readonly opts: EventHubOptions = {},
  ) {
    this.bootId = opts.bootId ?? randomBytes(4).toString('hex')
    this.maxBuffer = Math.max(1, opts.maxBuffer ?? EVENT_HUB_MAX_BUFFER)
    this.unsubscribeBus = bus.on(event => this.ingest(event))
  }

  get seq(): number {
    return this.eventSeq
  }

  get cursor(): string {
    return `${this.bootId}:${this.eventSeq}`
  }

  private ingest(event: BusEvent): void {
    for (const e of this.mapper.map(event)) {
      const data =
        (e.type === 'message.created' || e.type === 'message.updated') && this.opts.enrichMessage
          ? this.opts.enrichMessage(e)
          : e
      const conversationId =
        e.type === 'message.created' || e.type === 'message.updated' || e.type === 'reply.delta' || e.type === 'conversation.updated'
          ? e.conversationId
          : undefined
      this.append({
        sseEvent: 'message',
        clientEvent: e,
        data,
        ...(conversationId !== undefined ? { conversationId } : {}),
      })
    }
    if (event.type === 'approval.updated') {
      const approvalId = String((event as { approvalId?: string }).approvalId ?? '')
      const snapshot: ApprovalSsePayload = this.opts.resolveApproval
        ? this.opts.resolveApproval(approvalId)
        : { op: 'resolved', id: approvalId }
      this.append({
        sseEvent: 'approval',
        approvalId,
        approvalSnapshot: snapshot,
        data: snapshot,
      })
    }
  }

  private append(entry: Omit<BufferedFrame, 'seq' | 'id'>): void {
    const seq = ++this.eventSeq
    const frame: BufferedFrame = {
      ...entry,
      seq,
      id: `${this.bootId}:${seq}`,
    }
    this.buffer.push(frame)
    if (this.buffer.length > this.maxBuffer) {
      this.buffer.splice(0, this.buffer.length - this.maxBuffer)
    }
    const outgoing: SseOutgoingFrame = { event: frame.sseEvent, id: frame.id, data: frame.data }
    for (const sub of this.subscribers) {
      if (sub.allow(frame)) sub.onFrame(outgoing)
    }
  }

  /**
   * Synchronously computes initial replay/reset/ready frames and registers the live subscriber
   * with zero async gap between buffer inspection and live delivery.
   */
  subscribe(params: {
    rawLastEventId?: string | null
    readyMeta: { protocol: string; device: string; sessionId: string }
    allow: (frame: BufferedFrame) => boolean
    onFrame: (frame: SseOutgoingFrame) => void
  }): { initial: SseOutgoingFrame[]; unsubscribe: () => void } {
    const snapshotSeq = this.eventSeq
    const currentCursor = `${this.bootId}:${snapshotSeq}`
    const initial: SseOutgoingFrame[] = []
    const raw = params.rawLastEventId?.trim() ?? ''

    if (!raw) {
      initial.push({
        event: 'ready',
        id: currentCursor,
        data: { ...params.readyMeta, bootId: this.bootId, cursor: currentCursor, replayed: false },
      })
    } else {
      const parsed = parseEventCursor(raw)
      const oldestSeq = this.buffer.length > 0 ? this.buffer[0]!.seq : snapshotSeq + 1
      const canReplay = Boolean(
        parsed
        && parsed.bootId === this.bootId
        && parsed.seq <= snapshotSeq
        && parsed.seq >= oldestSeq - 1,
      )
      if (canReplay && parsed) {
        for (const frame of this.buffer) {
          if (frame.seq > parsed.seq && frame.seq <= snapshotSeq && params.allow(frame)) {
            initial.push({ event: frame.sseEvent, id: frame.id, data: frame.data })
          }
        }
        initial.push({
          event: 'ready',
          id: currentCursor,
          data: { ...params.readyMeta, bootId: this.bootId, cursor: currentCursor, replayed: true },
        })
      } else {
        initial.push({
          event: 'reset',
          id: currentCursor,
          data: { bootId: this.bootId, cursor: currentCursor, reason: 'stale_cursor' },
        })
        initial.push({
          event: 'ready',
          id: currentCursor,
          data: { ...params.readyMeta, bootId: this.bootId, cursor: currentCursor, replayed: false },
        })
      }
    }

    const sub: EventSubscriber = { allow: params.allow, onFrame: params.onFrame }
    this.subscribers.add(sub)
    return {
      initial,
      unsubscribe: () => { this.subscribers.delete(sub) },
    }
  }

  close(): void {
    this.unsubscribeBus?.()
    this.unsubscribeBus = null
    this.subscribers.clear()
  }
}
