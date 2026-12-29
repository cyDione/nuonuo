import { openStore, schema, type Store } from '@nuonuo/db'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { Matters } from './digest'

let store: Store
afterEach(() => store?.close())

function setup() {
  store = openStore(':memory:')
  let now = Date.UTC(2026, 11, 29, 22, 0)
  const matters = new Matters(store, () => now)
  const advance = (ms: number) => { now += ms }
  const feedItem = (id: string, at: number) => {
    store.db.insert(schema.feed).values({ id, at, title: id, text: '', icon: 'plane' }).run()
  }
  return { matters, now: () => now, advance, feedItem }
}

describe('Matters digest (AC-09)', () => {
  it('merges same-matter updates to the latest fact/checkedAt and rejects stale or replayed events', () => {
    const ctx = setup()
    ctx.feedItem('f1', ctx.now())
    const first = ctx.matters.record({ matterKey: 'flight:MU529:11-28', source: 'travel', feedId: 'f1', title: '去京都机票降价', card: { value: 1880, was: 2100, unit: '¥' }, checkedAt: ctx.now(), eventAt: ctx.now(), eventSeq: 1 })
    expect(first).toMatchObject({ accepted: true, reason: 'created', matter: { version: 1, card: { value: 1880 } } })
    ctx.advance(60_000)
    ctx.feedItem('f2', ctx.now())
    const second = ctx.matters.record({ matterKey: 'flight:MU529:11-28', source: 'travel', feedId: 'f2', title: '去京都机票降价', card: { value: 1799, was: 1880, unit: '¥' }, checkedAt: ctx.now(), eventAt: ctx.now(), eventSeq: 2 })
    expect(second).toMatchObject({ accepted: true, reason: 'updated', matter: { id: first.matter.id, version: 2, card: { value: 1799 }, checkedAt: ctx.now() } })
    // Same event replayed: no version bump, no new pending result.
    const replay = ctx.matters.record({ matterKey: 'flight:MU529:11-28', source: 'travel', feedId: 'f2', title: '去京都机票降价', card: { value: 1799 }, checkedAt: ctx.now(), eventAt: ctx.now(), eventSeq: 2 })
    expect(replay).toMatchObject({ accepted: false, reason: 'duplicate', matter: { version: 2 } })
    // Out-of-order older event: rejected and never overwrites the newer price.
    const stale = ctx.matters.record({ matterKey: 'flight:MU529:11-28', source: 'travel', feedId: 'f0', title: '旧价格', card: { value: 2100 }, checkedAt: ctx.now() - 120_000, eventAt: ctx.now() - 120_000, eventSeq: 0 })
    expect(stale).toMatchObject({ accepted: false, reason: 'stale', matter: { version: 2, card: { value: 1799 } } })
    expect(ctx.matters.list()).toHaveLength(1)
    expect(ctx.matters.pending(ctx.now()).map(m => [m.id, m.version, m.card?.value])).toEqual([[first.matter.id, 2, 1799]])
  })

  it('keeps content without a reliable identifier independent and never merges different matters', () => {
    const ctx = setup()
    ctx.feedItem('a', ctx.now())
    ctx.feedItem('b', ctx.now() + 1)
    const a = ctx.matters.record({ feedId: 'a', title: '机票降价', card: { value: 1799, unit: '¥' }, checkedAt: ctx.now(), eventAt: ctx.now() })
    const b = ctx.matters.record({ feedId: 'b', title: '机票降价', card: { value: 1699, unit: '¥' }, checkedAt: ctx.now(), eventAt: ctx.now() })
    const c = ctx.matters.record({ matterKey: 'flight:CA123', source: 'travel', title: '另一航班', card: { value: 900, unit: '¥' }, checkedAt: ctx.now(), eventAt: ctx.now() })
    expect(new Set([a.matter.id, b.matter.id, c.matter.id]).size).toBe(3)
    expect(ctx.matters.pending(ctx.now())).toHaveLength(3)
  })

  it('filters read, resolved, expired, non-qualifying and already-delivered versions at consumption', () => {
    const ctx = setup()
    ctx.feedItem('read', ctx.now())
    ctx.feedItem('resolved', ctx.now())
    const read = ctx.matters.record({ matterKey: 'm:read', feedId: 'read', title: '已读', card: { value: 1 }, checkedAt: ctx.now(), eventAt: ctx.now() })
    const resolved = ctx.matters.record({ matterKey: 'm:resolved', feedId: 'resolved', title: '已解决', card: { value: 2 }, checkedAt: ctx.now(), eventAt: ctx.now() })
    const expired = ctx.matters.record({ matterKey: 'm:expired', title: '过期', card: { value: 3 }, checkedAt: ctx.now(), eventAt: ctx.now(), validUntil: ctx.now() - 1 })
    const nonQualify = ctx.matters.record({ matterKey: 'm:requalify', title: '涨回预算外', card: { value: 4 }, checkedAt: ctx.now(), eventAt: ctx.now(), qualify: false })
    const valid = ctx.matters.record({ matterKey: 'm:valid', title: '仍有效', card: { value: 5 }, checkedAt: ctx.now(), eventAt: ctx.now() })
    // Explicitly marking a matter read consumes that version; opening the feed (feed.seen) must NOT clear pending matters.
    ctx.matters.markRead(read.matter.id, ctx.now())
    store.db.update(schema.feed).set({ dismissed: true }).where(eq(schema.feed.id, 'resolved')).run()
    const delivered = ctx.matters.consume({ now: ctx.now(), channel: 'morning' })
    expect(delivered.map(m => m.id)).toEqual([valid.matter.id])
    expect(ctx.matters.get(read.matter.id)).toMatchObject({ notifiedVersion: 1, deliveredChannel: 'read' })
    expect(ctx.matters.get(resolved.matter.id)!.notifiedVersion).toBe(0)
    expect(ctx.matters.get(expired.matter.id)).toMatchObject({ status: 'expired', notifiedVersion: 0 })
    expect(ctx.matters.get(nonQualify.matter.id)).toMatchObject({ status: 'resolved', qualifies: false })
    expect(ctx.matters.get(valid.matter.id)).toMatchObject({ notifiedVersion: 1, deliveredChannel: 'morning' })
    // Consuming again and restarting (a fresh Matters instance) never re-delivers the same version.
    expect(ctx.matters.consume({ now: ctx.now() })).toEqual([])
    const restarted = new Matters(store, () => ctx.now())
    expect(restarted.consume({ now: ctx.now() })).toEqual([])
    // A genuinely newer valid version of the same matter becomes deliverable again.
    ctx.feedItem('valid2', ctx.now() + 10)
    restarted.record({ matterKey: 'm:valid', feedId: 'valid2', title: '又降了', card: { value: 6 }, checkedAt: ctx.now() + 10, eventAt: ctx.now() + 10 })
    expect(restarted.consume({ now: ctx.now() + 10 }).map(m => m.card?.value)).toEqual([6])
  })

  it('keeps pending matters when the feed is only marked seen (opening 动态 does not consume the digest)', () => {
    const ctx = setup()
    ctx.feedItem('seen-only', ctx.now())
    const m = ctx.matters.record({ matterKey: 'm:seen', feedId: 'seen-only', title: '打开动态页仍在', card: { value: 7 }, checkedAt: ctx.now(), eventAt: ctx.now() })
    store.db.update(schema.feed).set({ seen: true }).where(eq(schema.feed.id, 'seen-only')).run()
    expect(ctx.matters.pending(ctx.now()).map(x => x.id)).toEqual([m.matter.id])
    expect(ctx.matters.consume({ now: ctx.now(), channel: 'manual' }).map(x => x.id)).toEqual([m.matter.id])
    // Once consumed, neither a feed.seen toggle nor a restart re-pushes the same version.
    store.db.update(schema.feed).set({ seen: false }).where(eq(schema.feed.id, 'seen-only')).run()
    expect(ctx.matters.consume({ now: ctx.now(), channel: 'manual' })).toEqual([])
  })

  it('suppresses pending matters without delivery (mute/switch off) and keeps failure retry safe', () => {
    const ctx = setup()
    const m = ctx.matters.record({ matterKey: 'm:muted', title: '静音期间', card: { value: 10 }, checkedAt: ctx.now(), eventAt: ctx.now() })
    expect(ctx.matters.suppress(ctx.now(), 'muted')).toBe(1)
    expect(ctx.matters.consume({ now: ctx.now() })).toEqual([])
    expect(ctx.matters.get(m.matter.id)).toMatchObject({ notifiedVersion: 1, deliveredChannel: 'muted' })
    // A failed delivery decision can keep the reference pending without replaying old banners.
    const kept = ctx.matters.record({ matterKey: 'm:keep', title: '待核实', card: { value: 20 }, checkedAt: ctx.now(), eventAt: ctx.now() })
    const out = ctx.matters.consume({ now: ctx.now(), decide: () => 'keep' })
    expect(out).toEqual([])
    expect(ctx.matters.get(kept.matter.id)!.notifiedVersion).toBe(0)
    expect(ctx.matters.pending(ctx.now()).map(m => m.id)).toEqual([kept.matter.id])
  })
})
