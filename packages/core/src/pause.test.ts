import { openStore, schema, type Store } from '@nuonuo/db'
import { afterEach, describe, expect, it } from 'vitest'
import { PauseRegistry } from './pause'

let store: Store
afterEach(() => store?.close())

function setup() {
  store = openStore(':memory:')
  let now = 1_000
  const registry = new PauseRegistry(store, () => now)
  return { registry, advance: (ms: number) => { now += ms }, now: () => now }
}

describe('PauseRegistry (AC-10)', () => {
  it('scopes pauses by source / followup / routine / proactive / task and persists across restarts', () => {
    const ctx = setup()
    const f1 = { id: 'fup_1', source: 'gmail', ticketId: 'tkt_1' }
    const f2 = { id: 'fup_2', source: 'gmail', ticketId: 'tkt_2' }
    const r1 = { id: 'rtn_1' }
    const r2 = { id: 'rtn_2' }

    // Single-item pause never affects other work sharing the source.
    ctx.registry.pause([{ kind: 'followup', targetId: 'fup_1' }])
    expect(ctx.registry.isFollowupPaused(f1)).toBe(true)
    expect(ctx.registry.isFollowupPaused(f2)).toBe(false)
    expect(ctx.registry.isSourcePaused('gmail')).toBe(false)
    expect(ctx.registry.epoch()).toBe(1)
    expect(ctx.registry.isRoutinePaused(r1)).toBe(false)

    // Source pause covers all followups from that source, not another source; routine item pause is isolated.
    ctx.registry.pause([{ kind: 'source', targetId: 'gmail' }, { kind: 'routine', targetId: 'rtn_1' }])
    expect(ctx.registry.isFollowupPaused(f1)).toBe(true)
    expect(ctx.registry.isFollowupPaused(f2)).toBe(true)
    expect(ctx.registry.isSourcePaused('github')).toBe(false)
    expect(ctx.registry.isRoutinePaused(r1)).toBe(true)
    expect(ctx.registry.isRoutinePaused(r2)).toBe(false)
    expect(ctx.registry.isProactivePaused('gmail')).toBe(false)
    ctx.registry.pause([{ kind: 'proactive', targetId: '*' }])
    expect(ctx.registry.isProactivePaused('gmail')).toBe(true)
    expect(ctx.registry.isTicketPaused('tkt_1')).toBe(false)
    ctx.registry.pause([{ kind: 'task', targetId: 'tkt_2' }])
    expect(ctx.registry.isTicketPaused('tkt_2')).toBe(true)
    expect(ctx.registry.isFollowupPaused({ id: 'fup_9', source: 'github', ticketId: 'tkt_2' })).toBe(true)
    expect(ctx.registry.isFollowupPaused({ id: 'fup_9', source: 'github', ticketId: 'tkt_9' })).toBe(false)

    // Restart: a fresh registry on the same database still sees every active pause and epoch.
    const restarted = new PauseRegistry(store, () => ctx.now())
    expect(restarted.active().map(p => p.scopeKey).sort()).toEqual(['followup:fup_1', 'proactive:*', 'routine:rtn_1', 'source:gmail', 'task:tkt_2'])
    expect(restarted.isSourcePaused('gmail')).toBe(true)
    expect(restarted.epoch()).toBe(ctx.registry.epoch())
  })

  it('resumes selected scopes with a new epoch, keeps history and never auto-resumes on restart', () => {
    const ctx = setup()
    ctx.registry.pause([{ kind: 'source', targetId: 'gmail' }, { kind: 'source', targetId: 'github' }])
    const before = ctx.registry.epoch()
    const resumed = ctx.registry.resume([{ kind: 'source', targetId: 'gmail' }])
    expect(resumed.map(p => p.scopeKey)).toEqual(['source:gmail'])
    expect(resumed[0]).toMatchObject({ active: false, resumedAt: ctx.now(), version: before + 1 })
    expect(ctx.registry.isSourcePaused('gmail')).toBe(false)
    expect(ctx.registry.isSourcePaused('github')).toBe(true)
    expect(ctx.registry.epoch()).toBe(before + 1)
    // History rows are retained; only the active one is unique.
    const rows = store.db.select().from(schema.backgroundPauses).all()
    expect(rows).toHaveLength(2)
    expect(rows.filter(r => r.active)).toHaveLength(1)
    const restarted = new PauseRegistry(store)
    expect(restarted.isSourcePaused('github')).toBe(true)
    expect(restarted.isSourcePaused('gmail')).toBe(false)
  })
})
