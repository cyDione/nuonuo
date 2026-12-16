/**
 * Pure message-list filtering, long-conversation windowing, and shared memoized Markdown rendering.
 * Kept DOM-free so unit tests run directly under Vitest's Node environment.
 */
import { createElement, memo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Message, Ticket } from './api'

export const INITIAL_VISIBLE_MESSAGES = 80
export const LOAD_MORE_STEP = 80

export const REMARK_PLUGINS = [remarkGfm]

export const MemoMarkdown = memo(function MemoMarkdown({
  content,
  className,
}: {
  content: string
  className?: string
}) {
  const rendered = createElement(ReactMarkdown, { remarkPlugins: REMARK_PLUGINS }, content)
  return className ? createElement('div', { className }, rendered) : rendered
})

/**
 * Filters conversation messages to the visible timeline:
 * - Drops edited user messages, superseded assistant replies, and non-compacted system/event entries.
 * - Deduplicates assistant messages sharing the same `meta.callId`.
 * - Collapses adjacent identical attachment-free assistant replies within 60 seconds (same or unset ticketId).
 */
export function filterVisibleMessages(raw: readonly Message[]): Message[] {
  const candidates = raw.filter(
    m =>
      (m.role === 'user' && !m.meta?.edited) ||
      (m.role === 'assistant' && !m.meta?.superseded) ||
      (m.role === 'system' && m.meta?.kind === 'compacted'),
  )
  const seenCallIds = new Set<string>()
  return candidates.filter((m, idx) => {
    if (m.role === 'assistant' && m.meta?.callId) {
      const callId = String(m.meta.callId)
      if (seenCallIds.has(callId)) return false
      seenCallIds.add(callId)
    }
    const prev = idx > 0 ? candidates[idx - 1] : undefined
    const prevFiles = prev?.attachments?.length ?? prev?.meta?.attachments?.length ?? 0
    const curFiles = m.attachments?.length ?? m.meta?.attachments?.length ?? 0
    if (
      prev &&
      prev.role === 'assistant' &&
      m.role === 'assistant' &&
      prev.content.trim() === m.content.trim() &&
      curFiles === 0 &&
      prevFiles === 0 &&
      (!m.ticketId || !prev.ticketId || prev.ticketId === m.ticketId) &&
      Math.abs(m.createdAt - prev.createdAt) < 60_000
    ) {
      return false
    }
    return true
  })
}

export interface MessageWindow<T> {
  hiddenCount: number
  startIndex: number
  visible: T[]
}

/**
 * Returns the trailing `limit` items unless `expandAll` is true, `limit <= 0`, or all items fit.
 */
export function sliceMessageWindow<T>(
  items: readonly T[],
  limit: number,
  expandAll = false,
): MessageWindow<T> {
  const normalized = Number.isFinite(limit) ? Math.floor(limit) : 0
  if (expandAll || normalized <= 0 || items.length <= normalized) {
    return { hiddenCount: 0, startIndex: 0, visible: items.slice() }
  }
  const startIndex = items.length - normalized
  return {
    hiddenCount: startIndex,
    startIndex,
    visible: items.slice(startIndex),
  }
}

export const DELIVERY_WAIT_MS = 60_000

/**
 * Checks whether any recently completed ticket in this conversation is still awaiting its delivery message.
 * - Stopped / dropped tickets never produce a delivery bubble, so they are excluded immediately.
 * - Returns `expiresAt` so the UI can schedule a single one-shot timer to stop polling once the 60s window closes,
 *   even when `/messages` returns structurally identical data (avoiding an infinite 3.5s poll loop).
 */
export function computeAwaitingDelivery(
  tickets: readonly Pick<Ticket, 'id' | 'ended'>[],
  messages: readonly Pick<Message, 'ticketId' | 'meta'>[],
  now = Date.now(),
): { awaiting: boolean; expiresAt: number | null } {
  let latestExpiry: number | null = null
  for (const t of tickets) {
    if (!t.ended || t.ended.outcome !== 'completed') continue
    const expiry = t.ended.at + DELIVERY_WAIT_MS
    if (now >= expiry) continue
    const delivered = messages.some(m => (m.ticketId === t.id && m.meta?.result) || m.meta?.result?.ticketId === t.id)
    if (!delivered) {
      if (latestExpiry === null || expiry > latestExpiry) latestExpiry = expiry
    }
  }
  return { awaiting: latestExpiry !== null, expiresAt: latestExpiry }
}
