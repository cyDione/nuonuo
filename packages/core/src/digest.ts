/**
 * Ordinary matter digest references (P2 AC-09).
 *
 * Every ordinary change (动态 / price) is recorded under a stable business identifier (`matterKey` + `source` + `scope`).
 * Updates for the same matter keep only the latest valid fact and its verified time; stale or replayed events never
 * overwrite newer facts. Content without a reliable identifier gets its own unique key and is never merged.
 *
 * Consumption (a conversation pause or the next morning digest) filters the latest records by validity: read/resolved
 * feed items, expired facts, matters that no longer qualify (e.g. a price back above budget) and already-delivered
 * versions are skipped. The same version is delivered at most once; an empty digest emits nothing.
 */
import { newId, schema, type Store } from '@nuonuo/db'
import { and, asc, eq, isNotNull, lte } from 'drizzle-orm'

export type MatterStatus = 'valid' | 'resolved' | 'expired' | 'unknown'
export type MatterKind = 'price' | 'feed'
export type MatterCard = { label?: string; value: number; was?: number; unit?: string; note?: string; series?: number[] }

export interface Matter {
  id: string
  matterKey: string
  source: string
  scope: string
  feedId: string | null
  title: string
  text: string
  card: MatterCard | null
  kind: MatterKind
  checkedAt: number
  eventAt: number
  eventSeq: number
  status: MatterStatus
  qualifies: boolean
  validUntil: number | null
  version: number
  notifiedVersion: number
  deliveredAt: number | null
  deliveredChannel: string | null
  readAt: number | null
  createdAt: number
  updatedAt: number
}

export interface MatterRecordInput {
  /** Stable business identifier. Omit (or leave empty) to keep the change independent. */
  matterKey?: string | null
  /** The feed row created for this change; also the fallback identity when `matterKey` is absent. */
  feedId?: string | null
  source?: string
  scope?: string
  title: string
  text?: string
  card?: MatterCard | null
  kind?: MatterKind
  /** When the fact was verified (defaults to `eventAt`). */
  checkedAt?: number
  /** Event ordering: older events arriving late are rejected, identical events are treated as replays. */
  eventAt?: number
  eventSeq?: number
  /** Whether the latest fact still meets the owner's condition (false → resolved, not reportable). */
  qualify?: boolean
  status?: MatterStatus
  validUntil?: number | null
}

export interface MatterRecordResult {
  matter: Matter
  accepted: boolean
  reason: 'created' | 'updated' | 'stale' | 'duplicate'
}

export type MatterDecision = 'deliver' | 'suppress' | 'keep'

export class Matters {
  constructor(private store: Store, private now: () => number = Date.now) {}

  private find(matterKey: string, source: string, scope: string): Matter | undefined {
    return this.store.db.select().from(schema.matters).where(and(
      eq(schema.matters.matterKey, matterKey),
      eq(schema.matters.source, source),
      eq(schema.matters.scope, scope),
    )).get() as Matter | undefined
  }

  get(id: string): Matter | undefined {
    return this.store.db.select().from(schema.matters).where(eq(schema.matters.id, id)).get() as Matter | undefined
  }

  list(): Matter[] {
    return this.store.db.select().from(schema.matters).orderBy(asc(schema.matters.createdAt), asc(schema.matters.id)).all() as Matter[]
  }

  /**
   * Records one ordinary change. Same matter identity updates the latest fact and bumps its version; an older or
   * identical event never overwrites or re-notifies.
   */
  record(input: MatterRecordInput): MatterRecordResult {
    const at = this.now()
    const feedId = input.feedId?.trim() || null
    const matterKey = input.matterKey?.trim() || (feedId ? `feed:${feedId}` : `standalone:${newId('mat')}`)
    const source = (input.source ?? 'feed').trim() || 'feed'
    const scope = (input.scope ?? '').trim()
    const eventAt = Math.trunc(input.eventAt ?? at)
    const checkedAt = Math.trunc(input.checkedAt ?? eventAt)
    const eventSeq = Math.trunc(input.eventSeq ?? 0)
    const status: MatterStatus = input.status ?? (input.qualify === false ? 'resolved' : 'valid')
    const qualifies = status === 'valid' && input.qualify !== false
    const kind: MatterKind = input.kind ?? (input.card ? 'price' : 'feed')

    return this.store.atomic(() => {
      const existing = this.find(matterKey, source, scope)
      if (existing) {
        if (eventAt < existing.eventAt || (eventAt === existing.eventAt && eventSeq < existing.eventSeq)) {
          return { matter: existing, accepted: false, reason: 'stale' as const }
        }
        if (eventAt === existing.eventAt && eventSeq === existing.eventSeq) {
          return { matter: existing, accepted: false, reason: 'duplicate' as const }
        }
        const nextVersion = existing.version + 1
        const patch = {
          feedId: feedId ?? existing.feedId,
          title: input.title,
          text: input.text ?? '',
          card: input.card ?? null,
          kind,
          checkedAt,
          eventAt,
          eventSeq,
          status,
          qualifies,
          validUntil: input.validUntil ?? null,
          version: nextVersion,
          readAt: null,
          updatedAt: at,
        }
        this.store.db.update(schema.matters).set(patch).where(eq(schema.matters.id, existing.id)).run()
        return { matter: this.get(existing.id)!, accepted: true, reason: 'updated' as const }
      }
      const id = newId('mat')
      this.store.db.insert(schema.matters).values({
        id,
        matterKey,
        source,
        scope,
        feedId,
        title: input.title,
        text: input.text ?? '',
        card: input.card ?? null,
        kind,
        checkedAt,
        eventAt,
        eventSeq,
        status,
        qualifies,
        validUntil: input.validUntil ?? null,
        version: 1,
        notifiedVersion: 0,
        createdAt: at,
        updatedAt: at,
      }).run()
      return { matter: this.get(id)!, accepted: true, reason: 'created' as const }
    })
  }

  /** Latest valid, qualifying, undelivered matters whose feed item is neither read nor resolved and which are not expired. */
  pending(now = this.now()): Matter[] {
    const rows = this.store.db.select().from(schema.matters)
      .where(and(eq(schema.matters.status, 'valid'), eq(schema.matters.qualifies, true)))
      .orderBy(asc(schema.matters.eventAt), asc(schema.matters.eventSeq), asc(schema.matters.id)).all() as Matter[]
    const out: Matter[] = []
    for (const m of rows) {
      if (m.version <= m.notifiedVersion) continue
      if (m.readAt !== null) continue
      if (m.validUntil !== null && m.validUntil <= now) continue
      if (m.feedId) {
        const item = this.store.db.select().from(schema.feed).where(eq(schema.feed.id, m.feedId)).get()
        if (!item) continue
        // Opening the feed clears only the navigation dot (`seen`); it never consumes a pending digest matter.
        // Explicit dismiss / thumbs-down resolves the matter and stops it from being reported.
        if (item.dismissed || item.reaction === 'down') continue
      }
      out.push(m)
    }
    return out
  }

  /** Marks pending matters as notified without delivering (mute, switch off, paused source). */
  suppress(now = this.now(), channel = 'suppressed'): number {
    return this.store.atomic(() => {
      const pending = this.pending(now)
      for (const m of pending) {
        this.store.db.update(schema.matters).set({
          notifiedVersion: m.version, deliveredAt: now, deliveredChannel: channel, updatedAt: now,
        }).where(eq(schema.matters.id, m.id)).run()
      }
      return pending.length
    })
  }

  /** Marks specific matters as delivered/suppressed at their current version (immediate banner path). */
  markDelivered(ids: string[], channel: string, now = this.now()): Matter[] {
    return this.store.atomic(() => {
      const out: Matter[] = []
      for (const id of [...new Set(ids)]) {
        const m = this.get(id)
        if (!m) continue
        this.store.db.update(schema.matters).set({
          notifiedVersion: m.version, deliveredAt: now, deliveredChannel: channel, updatedAt: now,
        }).where(eq(schema.matters.id, id)).run()
        out.push(this.get(id)!)
      }
      return out
    })
  }

  /** Explicitly marks one matter version as read/consumed so it is never delivered or re-pushed. */
  markRead(id: string, now = this.now()): Matter | undefined {
    return this.store.atomic(() => {
      const m = this.get(id)
      if (!m) return undefined
      this.store.db.update(schema.matters).set({
        notifiedVersion: m.version, readAt: now, deliveredAt: now, deliveredChannel: 'read', updatedAt: now,
      }).where(eq(schema.matters.id, id)).run()
      return this.get(id)
    })
  }

  /**
   * Consumes pending matters for a digest: `decide` returns deliver (mark notified and return), suppress (mark notified
   * without returning) or keep (leave pending). Expired matters are marked expired and never reported.
   */
  consume(opts: { now?: number; channel?: string; decide?: (matter: Matter) => MatterDecision } = {}): Matter[] {
    const now = opts.now ?? this.now()
    const channel = opts.channel ?? 'digest'
    return this.store.atomic(() => {
      // Mark stale facts expired so they are never re-evaluated or reported later.
      this.store.db.update(schema.matters).set({ status: 'expired', updatedAt: now })
        .where(and(eq(schema.matters.status, 'valid'), isNotNull(schema.matters.validUntil), lte(schema.matters.validUntil, now)))
        .run()
      const pending = this.pending(now)
      const delivered: Matter[] = []
      for (const m of pending) {
        const decision = opts.decide ? opts.decide(m) : 'deliver'
        if (decision === 'keep') continue
        if (decision === 'suppress') {
          this.store.db.update(schema.matters).set({
            notifiedVersion: m.version, deliveredAt: now, deliveredChannel: 'suppressed', updatedAt: now,
          }).where(eq(schema.matters.id, m.id)).run()
          continue
        }
        this.store.db.update(schema.matters).set({
          notifiedVersion: m.version, deliveredAt: now, deliveredChannel: channel, updatedAt: now,
        }).where(eq(schema.matters.id, m.id)).run()
        delivered.push(this.get(m.id)!)
      }
      return delivered
    })
  }
}
