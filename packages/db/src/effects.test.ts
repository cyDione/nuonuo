import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openStore, type Store } from './database'
import { Effects, Later } from './effects'
import { kvGet, kvSet } from './kv'
import { MIGRATIONS } from './migrations'
import * as schema from './schema'

let store: Store
afterEach(() => store?.close())

function setup() {
  store = openStore(':memory:')
  let clock = 1_000
  const effects = new Effects(store, () => clock)
  return { effects, advance: (ms: number) => { clock += ms } }
}

describe('Effects', () => {
  it('runs a queued row once and deletes it', async () => {
    const { effects } = setup()
    const seen: unknown[] = []
    effects.handle('reply', async (p: { text: string }) => { seen.push(p.text) })
    store.atomic(() => effects.enqueue('reply', 'k1', { text: 'hi' }))
    await effects.tick()
    await effects.tick()
    expect(seen).toEqual(['hi'])
    expect(effects.health()).toEqual([])
  })

  it('replaces the payload of a waiting row with the same key', async () => {
    const { effects } = setup()
    const seen: string[] = []
    effects.handle('reply', async (p: { text: string }) => { seen.push(p.text) })
    effects.enqueue('reply', 'k', { text: 'a' })
    effects.enqueue('reply', 'k', { text: 'b' })
    await effects.tick()
    expect(seen).toEqual(['b'])
  })

  it('does not run work enqueued inside a rolled-back transaction', async () => {
    const { effects } = setup()
    const seen: string[] = []
    effects.handle('reply', async (p: { text: string }) => { seen.push(p.text) })
    expect(() => store.atomic(() => { effects.enqueue('reply', 'k', { text: 'x' }); throw new Error('boom') })).toThrow('boom')
    await effects.tick()
    expect(seen).toEqual([])
  })

  it('backs off exponentially and reports failing after three attempts', async () => {
    const { effects, advance } = setup()
    let calls = 0
    effects.handle('send', async () => { calls++; throw new Error('down') }, { baseDelayMs: 100, maxDelayMs: 1_000 })
    effects.enqueue('send', 'k', {})
    await effects.tick() // attempt 1 -> due +100
    await effects.tick()
    expect(calls).toBe(1)
    advance(100); await effects.tick() // attempt 2 -> due +200
    advance(199); await effects.tick()
    expect(calls).toBe(2)
    advance(1); await effects.tick() // attempt 3
    expect(calls).toBe(3)
    expect(effects.health()).toEqual([{ kind: 'send', pending: 1, failing: 1, lastError: 'down' }])
  })

  it('keeps a same-millisecond re-enqueue made while the row is running', async () => {
    const { effects, advance } = setup()
    const seen: string[] = []
    effects.handle('reply', async (p: { text: string }) => {
      seen.push(p.text)
      if (p.text === 'a') effects.enqueue('reply', 'k', { text: 'b' })
    })
    effects.enqueue('reply', 'k', { text: 'a' })
    await effects.tick()
    expect(seen).toEqual(['a'])
    advance(1)
    await effects.tick()
    expect(seen).toEqual(['a', 'b'])
    expect(effects.health()).toEqual([])
  })

  it('keeps the transaction depth intact when an after-commit action throws', () => {
    store = openStore(':memory:')
    expect(() => store.atomic(() => { store.afterCommit(() => { throw new Error('after') }); return 1 })).toThrow('after')
    const seen: string[] = []
    store.atomic(() => { store.afterCommit(() => seen.push('ok')); kvSet(store, 'k', { v: 1 }) })
    expect(seen).toEqual(['ok'])
    expect(kvGet(store, 'k')).toEqual({ v: 1 })
  })

  it('defers on Later without counting a failure', async () => {
    const { effects, advance } = setup()
    let calls = 0
    effects.handle('launch', async () => { calls++; if (calls === 1) throw new Later(50) })
    effects.enqueue('launch', 'k', {})
    await effects.tick()
    expect(effects.health()[0]).toMatchObject({ pending: 1, failing: 0 })
    advance(50); await effects.tick()
    expect(calls).toBe(2)
    expect(effects.health()).toEqual([])
  })
})

describe('kv and migrations', () => {
  it('round-trips json values and reopens idempotently', () => {
    store = openStore(':memory:')
    kvSet(store, 'a', { x: 1 })
    expect(kvGet(store, 'a')).toEqual({ x: 1 })
    expect(store.sqlite.pragma("user_version", { simple: true })).toBe(21)
  })

  it('upgrades a v14 database compatibly: preserves active entries, marks legacy pending as unknown, and tolerates legacy inserts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuonuo-mig15-'))
    const file = join(dir, 'state.db')
    try {
      const legacy = new Database(file)
      for (let i = 0; i < 14; i++) {
        legacy.exec(MIGRATIONS[i]!)
        legacy.pragma(`user_version = ${i + 1}`)
      }
      legacy.prepare(`INSERT INTO memories (id, kind, scope, text, status, trust, confidence, source_refs, supersedes, created_by, valid_from, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?, ?)`).run('mem_act_old', 'profile', null, '主人住在上海', 'active', 'user', 1, 'owner', 100, 100, 100)
      legacy.prepare(`INSERT INTO memories (id, kind, scope, text, status, trust, confidence, source_refs, supersedes, created_by, valid_from, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?, ?)`).run('mem_pnd_old', 'profile', null, '主人可能喜欢美式', 'pending', 'user', 0.65, 'distiller', 200, 200, 200)
      legacy.close()

      // First open migrates 14 -> 15 and backfills legacy pending rows to pending_reason = 'unknown'
      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      const act = store.db.select().from(schema.memories).where(eq(schema.memories.id, 'mem_act_old')).get()!
      const pnd = store.db.select().from(schema.memories).where(eq(schema.memories.id, 'mem_pnd_old')).get()!
      expect(act).toMatchObject({ status: 'active', pendingReason: null, evidence: [] })
      expect(pnd).toMatchObject({ status: 'pending', pendingReason: 'unknown', evidence: [] })

      // Reopen is idempotent and does not alter existing pending_reason or evidence
      store.db.insert(schema.memories).values({
        id: 'mem_obs_new',
        kind: 'profile',
        scope: null,
        text: '周报先写结论',
        status: 'pending',
        trust: 'user',
        confidence: 0.7,
        pendingReason: 'observing',
        evidence: [{ batchId: 'b1', messageIds: ['msg_1'], triggerIds: ['trg_1'], confidence: 0.7, at: 300 }],
        sourceRefs: ['msg_1'],
        supersedes: [],
        createdBy: 'distiller',
        validFrom: 300,
        createdAt: 300,
        updatedAt: 300,
      }).run()
      store.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      expect(store.db.select().from(schema.memories).where(eq(schema.memories.id, 'mem_pnd_old')).get()!.pendingReason).toBe('unknown')
      expect(store.db.select().from(schema.memories).where(eq(schema.memories.id, 'mem_obs_new')).get()).toMatchObject({
        pendingReason: 'observing',
        evidence: [{ batchId: 'b1', messageIds: ['msg_1'], triggerIds: ['trg_1'], confidence: 0.7, at: 300 }],
      })

      // Small-scope code rollback compatibility: legacy SQL INSERT omitting pending_reason & evidence still succeeds
      store.sqlite.prepare(`INSERT INTO memories (id, kind, scope, text, status, trust, confidence, source_refs, supersedes, created_by, valid_from, created_at, updated_at)
        VALUES ('mem_rollback_compat', 'profile', NULL, '旧代码写入兼容', 'pending', 'external', 0.9, '[]', '[]', 'legacy', 400, 400, 400)`).run()
      expect(store.db.select().from(schema.memories).where(eq(schema.memories.id, 'mem_rollback_compat')).get()).toMatchObject({
        status: 'pending',
        pendingReason: null,
        evidence: [],
      })
    } finally {
      store?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a v16 database to v17: adds resent anchor columns and relaxes idempotency indexes to active rows only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuonuo-mig17-'))
    const file = join(dir, 'state.db')
    try {
      const legacy = new Database(file)
      for (let i = 0; i < 16; i++) {
        legacy.exec(MIGRATIONS[i]!)
        legacy.pragma(`user_version = ${i + 1}`)
      }
      legacy.prepare(`INSERT INTO conversations (id, title, source, origin, meta, last_read_at, created_at, updated_at)
        VALUES ('cnv_old', '主对话', 'webchat', 'owner', '{}', 0, 1, 1)`).run()
      legacy.prepare(`INSERT INTO threads (id, source, ref, meta, created_at)
        VALUES ('webchat:cnv_old', 'webchat', 'webchat:cnv_old', '{}', 1)`).run()
      legacy.prepare(`INSERT INTO tickets (id, name, title, thread_id, origin, mandate, directory, session_id, created_at, updated_at)
        VALUES ('tkt_old', 'old', '旧任务', 'webchat:cnv_old', '{"triggerIds":["trg_old"]}', '{"by":"owner","strength":"explicit","triggerIds":["trg_old"],"at":1}', '/tmp', 'ses_old', 1, 1)`).run()
      const insertLegacy = legacy.prepare(`INSERT INTO followups (id, ticket_id, conversation_id, origin_trigger_id, idempotency_key, source, account_email, thread_id, anchor_message_id, anchor_sent_at, target_email, target_label, subject, thread_url, due_at, timezone, quiet_anomaly, status, outcome_reason, detail, version, attempts, claimed_at, last_verified_at, result_message_id, created_at, updated_at)
        VALUES (?, 'tkt_old', 'cnv_old', ?, ?, 'gmail', 'me@example.com', 't1', 'm1', 10, 'x@example.com', '小林', '询价单', NULL, 100, 'Asia/Shanghai', 0, ?, NULL, NULL, 1, 0, NULL, NULL, NULL, 1, 1)`)
      insertLegacy.run('fup_terminal', 'trg_same', 'key_same', 'cancelled')
      insertLegacy.run('fup_active', 'trg_old', 'key_active', 'waiting')
      legacy.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      expect(store.db.select().from(schema.followups).where(eq(schema.followups.id, 'fup_terminal')).get()).toMatchObject({
        status: 'cancelled', resentAnchorMessageId: null, resentAnchorSentAt: null,
      })
      expect(store.db.select().from(schema.followups).where(eq(schema.followups.id, 'fup_active')).get()).toMatchObject({ status: 'waiting' })

      // New resent anchor columns are writable and persisted.
      store.db.update(schema.followups).set({ resentAnchorMessageId: 'anchor-resent', resentAnchorSentAt: 55 }).where(eq(schema.followups.id, 'fup_active')).run()
      expect(store.db.select().from(schema.followups).where(eq(schema.followups.id, 'fup_active')).get()).toMatchObject({
        resentAnchorMessageId: 'anchor-resent', resentAnchorSentAt: 55,
      })

      // Terminal rows no longer block a new delegation with the same trigger or idempotency key.
      const base = {
        ticketId: 'tkt_old', conversationId: 'cnv_old', accountEmail: 'me@example.com', threadId: 't1', anchorMessageId: 'm1',
        anchorSentAt: 10, targetEmail: 'x@example.com', dueAt: 100, timezone: 'Asia/Shanghai', createdAt: 1, updatedAt: 1,
      }
      // Still blocked by the active row on the same ticket and by the active row's own key.
      expect(() => store.db.insert(schema.followups).values({ id: 'fup_dup_ticket', originTriggerId: 'trg_new', idempotencyKey: 'key_new', ...base, status: 'waiting' }).run()).toThrow()
      // A new active row may reuse the terminal row's trigger + key on another ticket (partial unique index is active-only).
      store.db.insert(schema.tickets).values({ id: 'tkt_new', name: 'n', title: '新任务', threadId: 'webchat:cnv_old', origin: { triggerIds: ['trg_same'] }, mandate: {}, directory: '/tmp', sessionId: 'ses_new', createdAt: 2, updatedAt: 2 }).run()
      store.db.insert(schema.followups).values({ ...base, id: 'fup_new', ticketId: 'tkt_new', originTriggerId: 'trg_same', idempotencyKey: 'key_same', anchorMessageId: 'm2', status: 'waiting' }).run()
      // Duplicate active rows with the same trigger or key are rejected by the rebuilt partial unique indexes.
      store.db.insert(schema.tickets).values({ id: 'tkt_new2', name: 'n2', title: '新任务2', threadId: 'webchat:cnv_old', origin: { triggerIds: ['trg_same'] }, mandate: {}, directory: '/tmp', sessionId: 'ses_new2', createdAt: 3, updatedAt: 3 }).run()
      expect(() => store.db.insert(schema.followups).values({ ...base, id: 'fup_dup_key', ticketId: 'tkt_new2', originTriggerId: 'trg_other', idempotencyKey: 'key_same', anchorMessageId: 'm3', status: 'waiting' }).run()).toThrow()
      expect(() => store.db.insert(schema.followups).values({ ...base, id: 'fup_dup_trigger', ticketId: 'tkt_new2', originTriggerId: 'trg_same', idempotencyKey: 'key_other', anchorMessageId: 'm4', status: 'waiting' }).run()).toThrow()
      // Query indexes exist for lookups by trigger/key across terminal history.
      const indexes = (store.sqlite.prepare("PRAGMA index_list('followups')").all() as { name: string }[]).map(i => i.name)
      expect(indexes).toEqual(expect.arrayContaining(['followups_origin_trigger', 'followups_idempotency', 'followups_origin_trigger_query', 'followups_idempotency_query']))
      store.close()

      // Reopen is idempotent.
      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      expect(store.db.select().from(schema.followups).all().map(f => f.id).sort()).toEqual(['fup_active', 'fup_new', 'fup_terminal'])
    } finally {
      store?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a v15 database continuously to v19 with followups, matters, pauses and vacation recommendation columns, preserving tickets and enforcing active dedupe and cascade', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuonuo-mig16-'))
    const file = join(dir, 'state.db')
    try {
      const legacy = new Database(file)
      for (let i = 0; i < 15; i++) {
        legacy.exec(MIGRATIONS[i]!)
        legacy.pragma(`user_version = ${i + 1}`)
      }
      legacy.prepare(`INSERT INTO conversations (id, title, source, origin, meta, last_read_at, created_at, updated_at)
        VALUES ('cnv_old', '主对话', 'webchat', 'owner', '{}', 0, 1, 1)`).run()
      legacy.prepare(`INSERT INTO threads (id, source, ref, meta, created_at)
        VALUES ('webchat:cnv_old', 'webchat', 'webchat:cnv_old', '{}', 1)`).run()
      legacy.prepare(`INSERT INTO tickets (id, name, title, thread_id, origin, mandate, directory, session_id, created_at, updated_at)
        VALUES ('tkt_old', 'old', '旧任务', 'webchat:cnv_old', '{"triggerIds":["trg_old"]}', '{"by":"owner","strength":"explicit","triggerIds":["trg_old"],"at":1}', '/tmp', 'ses_old', 1, 1)`).run()
      legacy.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      expect(store.db.select().from(schema.tickets).where(eq(schema.tickets.id, 'tkt_old')).get()).toMatchObject({ title: '旧任务' })
      expect(store.db.select().from(schema.followups).all()).toEqual([])

      const base = {
        conversationId: 'cnv_old', accountEmail: 'me@example.com', threadId: 't1', anchorMessageId: 'm1',
        anchorSentAt: 10, targetEmail: 'x@example.com', dueAt: 100, timezone: 'Asia/Shanghai', createdAt: 1, updatedAt: 1,
      }
      store.db.insert(schema.followups).values({ id: 'fup_1', ticketId: 'tkt_old', originTriggerId: 'trg_old', idempotencyKey: 'k1', ...base, status: 'waiting' }).run()
      // An active follow-up on the same ticket is rejected by the partial unique index.
      expect(() => store.db.insert(schema.followups).values({ id: 'fup_dup', ticketId: 'tkt_old', originTriggerId: 'trg_dup', idempotencyKey: 'kdup', ...base, anchorMessageId: 'm2' }).run()).toThrow()
      // Terminal rows do not block a new agreement on the same ticket/target.
      store.db.update(schema.followups).set({ status: 'cancelled' }).where(eq(schema.followups.id, 'fup_1')).run()
      store.db.insert(schema.followups).values({ id: 'fup_2', ticketId: 'tkt_old', originTriggerId: 'trg_2', idempotencyKey: 'k2', ...base }).run()

      // Same account + thread + target with a different anchor message is a separate agreement.
      store.db.insert(schema.tickets).values({ id: 'tkt_2', name: 't2', title: '第二个', threadId: 'webchat:cnv_old', origin: { triggerIds: ['trg_2'] }, mandate: {}, directory: '/tmp', sessionId: 'ses_2', createdAt: 2, updatedAt: 2 }).run()
      store.db.insert(schema.followups).values({ id: 'fup_3', ticketId: 'tkt_2', originTriggerId: 'trg_3', idempotencyKey: 'k3', ...base, anchorMessageId: 'm2' }).run()
      // Same account + anchor message + target on another ticket is rejected.
      store.db.insert(schema.tickets).values({ id: 'tkt_3', name: 't3', title: '第三个', threadId: 'webchat:cnv_old', origin: { triggerIds: ['trg_3'] }, mandate: {}, directory: '/tmp', sessionId: 'ses_3', createdAt: 3, updatedAt: 3 }).run()
      expect(() => store.db.insert(schema.followups).values({ id: 'fup_4', ticketId: 'tkt_3', originTriggerId: 'trg_4', idempotencyKey: 'k4', ...base }).run()).toThrow()

      // Deleting the owning ticket cascades to its follow-ups.
      store.db.delete(schema.tickets).where(eq(schema.tickets.id, 'tkt_2')).run()
      expect(store.db.select().from(schema.followups).where(eq(schema.followups.id, 'fup_3')).get()).toBeUndefined()
      const followupCols = (store.sqlite.prepare('PRAGMA table_info(followups)').all() as { name: string }[]).map(c => c.name)
      expect(followupCols).toEqual(expect.arrayContaining(['resent_anchor_message_id', 'recommended_due_at', 'recommended_reason']))
      expect(store.db.select().from(schema.matters).all()).toEqual([])
      expect(store.db.select().from(schema.backgroundPauses).all()).toEqual([])
      store.close()

      // Reopen is idempotent and keeps the data.
      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      expect(store.db.select().from(schema.followups).all().map(f => f.id).sort()).toEqual(['fup_1', 'fup_2'])
    } finally {
      store?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a v17 database to v18: adds matter digest tables, feed metadata columns and persisted pause scopes (default unpaused)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuonuo-mig18-'))
    const file = join(dir, 'state.db')
    try {
      const legacy = new Database(file)
      for (let i = 0; i < 17; i++) {
        legacy.exec(MIGRATIONS[i]!)
        legacy.pragma(`user_version = ${i + 1}`)
      }
      legacy.prepare(`INSERT INTO feed (id, at, title, text, icon) VALUES ('fed_old', 10, '旧动态', '旧内容', 'bell')`).run()
      legacy.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      // Legacy feed row keeps working with new nullable/defaulted metadata columns.
      const oldFeed = store.db.select().from(schema.feed).where(eq(schema.feed.id, 'fed_old')).get()!
      expect(oldFeed).toMatchObject({ title: '旧动态', matterKey: null, source: '', scope: '', qualify: true, eventSeq: 0 })
      // Old DB defaults to no pauses and no digest matters.
      expect(store.db.select().from(schema.backgroundPauses).all()).toEqual([])
      expect(store.db.select().from(schema.matters).all()).toEqual([])
      // New matter rows enforce stable identity uniqueness and are writable.
      store.db.insert(schema.matters).values({
        id: 'mat_1', matterKey: 'flight:MU529', source: 'travel', scope: 'global', feedId: 'fed_old', title: '机票降价',
        kind: 'price', checkedAt: 20, eventAt: 20, eventSeq: 1, status: 'valid', qualifies: true, version: 1, notifiedVersion: 0, createdAt: 20, updatedAt: 20,
      }).run()
      expect(() => store.db.insert(schema.matters).values({
        id: 'mat_dup', matterKey: 'flight:MU529', source: 'travel', scope: 'global', title: '重复', kind: 'price',
        checkedAt: 21, eventAt: 21, eventSeq: 1, status: 'valid', qualifies: true, version: 1, notifiedVersion: 0, createdAt: 21, updatedAt: 21,
      }).run()).toThrow()
      // Pause scopes: only one active row per scope_key; resumed rows are kept as history.
      store.db.insert(schema.backgroundPauses).values({ id: 'psc_1', kind: 'source', targetId: 'gmail', scopeKey: 'source:gmail', pausedAt: 30, version: 1, createdAt: 30, updatedAt: 30 }).run()
      expect(() => store.db.insert(schema.backgroundPauses).values({ id: 'psc_dup', kind: 'source', targetId: 'gmail', scopeKey: 'source:gmail', pausedAt: 31, version: 2, createdAt: 31, updatedAt: 31 }).run()).toThrow()
      store.db.update(schema.backgroundPauses).set({ active: false, resumedAt: 40 }).where(eq(schema.backgroundPauses.id, 'psc_1')).run()
      store.db.insert(schema.backgroundPauses).values({ id: 'psc_2', kind: 'source', targetId: 'gmail', scopeKey: 'source:gmail', pausedAt: 50, version: 3, createdAt: 50, updatedAt: 50 }).run()
      store.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      expect(store.db.select().from(schema.matters).all().map(m => m.id)).toEqual(['mat_1'])
      expect(store.db.select().from(schema.backgroundPauses).all().map(p => p.id).sort()).toEqual(['psc_1', 'psc_2'])
    } finally {
      store?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('persistent effects queue', () => {
  it('replays delayed rows after reopen and honors cancellation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuonuo-fx-'))
    const file = join(dir, 'state.db')
    try {
      let clock = 10_000
      store = openStore(file)
      let effects = new Effects(store, () => clock)
      const seen: string[] = []
      const handler = async (p: { id: string }) => { seen.push(p.id) }
      effects.handle('followup.due', handler)
      store.atomic(() => {
        effects.enqueue('followup.due', 'fup_1', { id: 'one' }, 60_000)
        effects.enqueue('followup.due', 'fup_2', { id: 'two' }, 60_000)
      })
      effects.cancel('followup.due', 'fup_2')
      store.close()

      store = openStore(file)
      effects = new Effects(store, () => clock)
      effects.handle('followup.due', handler)
      await effects.tick()
      expect(seen).toEqual([])
      clock += 59_999
      await effects.tick()
      expect(seen).toEqual([])
      clock += 1
      await effects.tick()
      expect(seen).toEqual(['one'])
      await effects.tick()
      expect(seen).toEqual(['one'])
      expect(effects.health()).toEqual([])
      store.close()

      store = openStore(file)
      effects = new Effects(store, () => clock)
      effects.handle('followup.due', handler)
      await effects.tick()
      expect(seen).toEqual(['one'])
    } finally {
      store?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a Later deferral across reopen without counting a failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuonuo-later-'))
    const file = join(dir, 'state.db')
    try {
      let clock = 1_000
      store = openStore(file)
      let effects = new Effects(store, () => clock)
      let calls = 0
      const handler = async () => { calls++; if (calls === 1) throw new Later(120_000) }
      effects.handle('defer', handler)
      effects.enqueue('defer', 'k', {})
      await effects.tick()
      expect(calls).toBe(1)
      expect(effects.health()[0]).toMatchObject({ pending: 1, failing: 0 })
      store.close()

      store = openStore(file)
      effects = new Effects(store, () => clock)
      effects.handle('defer', handler)
      clock += 119_999
      await effects.tick()
      expect(calls).toBe(1)
      clock += 1
      await effects.tick()
      expect(calls).toBe(2)
      expect(effects.health()).toEqual([])
    } finally {
      store?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a v18 database to v19: adds nullable vacation recommendation columns to followups (default null, idempotent reopen)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuonuo-mig19-'))
    const file = join(dir, 'state.db')
    try {
      const legacy = new Database(file)
      for (let i = 0; i < 18; i++) {
        legacy.exec(MIGRATIONS[i]!)
        legacy.pragma(`user_version = ${i + 1}`)
      }
      legacy.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      const cols = (store.sqlite.prepare('PRAGMA table_info(followups)').all() as { name: string }[]).map(c => c.name)
      expect(cols).toEqual(expect.arrayContaining(['recommended_due_at', 'recommended_reason']))
      store.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
    } finally {
      store?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a v19 database to v20: adds credentials and credential_requests (default policy ask, idempotent reopen)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuonuo-mig20-'))
    const file = join(dir, 'state.db')
    try {
      const legacy = new Database(file)
      for (let i = 0; i < 19; i++) {
        legacy.exec(MIGRATIONS[i]!)
        legacy.pragma(`user_version = ${i + 1}`)
      }
      legacy.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      const credCols = (store.sqlite.prepare('PRAGMA table_info(credentials)').all() as { name: string }[]).map(c => c.name)
      expect(credCols).toEqual(expect.arrayContaining(['id', 'name', 'service', 'kind', 'account', 'hosts', 'auth_config', 'policy', 'secret_ref', 'secret_hint', 'last_used_at', 'created_at', 'updated_at']))
      const reqCols = (store.sqlite.prepare('PRAGMA table_info(credential_requests)').all() as { name: string }[]).map(c => c.name)
      expect(reqCols).toEqual(expect.arrayContaining(['id', 'conversation_id', 'ticket_id', 'session_id', 'title', 'reason', 'target', 'account_preset', 'status', 'grant_scope', 'credential_id', 'resolved_summary', 'decided_by', 'created_at', 'resolved_at']))
      const indexes = (store.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('credentials','credential_requests')").all() as { name: string }[]).map(i => i.name)
      expect(indexes).toEqual(expect.arrayContaining(['credentials_service', 'credentials_updated', 'credential_requests_ticket', 'credential_requests_conv']))

      const cnv = 'cnv_mig20'
      store.sqlite.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(cnv, 't', 1, 1)
      store.sqlite.prepare(`INSERT INTO credentials (id, name, service, kind, hosts, auth_config, secret_ref, created_at, updated_at) VALUES ('crd_1','API','svc','api_key','["api.example.com"]','{}','credential:crd_1:secret',1,1)`).run()
      const row = store.sqlite.prepare("SELECT policy, secret_hint, account, last_used_at FROM credentials WHERE id = 'crd_1'").get() as { policy: string; secret_hint: string; account: string | null; last_used_at: number | null }
      expect(row).toEqual({ policy: 'ask', secret_hint: '••••••', account: null, last_used_at: null })
      store.sqlite.prepare(`INSERT INTO credential_requests (id, conversation_id, title, reason, target, created_at) VALUES ('crq_1', ?, '标题', '原因', '{"type":"vault"}', 1)`).run(cnv)
      const req = store.sqlite.prepare("SELECT status, grant_scope, credential_id, resolved_at FROM credential_requests WHERE id = 'crq_1'").get() as { status: string; grant_scope: string | null; credential_id: string | null; resolved_at: number | null }
      expect(req).toEqual({ status: 'pending', grant_scope: null, credential_id: null, resolved_at: null })
      store.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      expect(store.db.select().from(schema.credentials).all().map(c => c.id)).toEqual(['crd_1'])
      expect(store.db.select().from(schema.credentialRequests).all().map(r => r.id)).toEqual(['crq_1'])
    } finally {
      store?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a v20 database to v21: adds push_registrations and push_deliveries with active-only unique indexes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuonuo-mig21-'))
    const file = join(dir, 'state.db')
    try {
      const legacy = new Database(file)
      for (let i = 0; i < 20; i++) {
        legacy.exec(MIGRATIONS[i]!)
        legacy.pragma(`user_version = ${i + 1}`)
      }
      legacy.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      const regCols = (store.sqlite.prepare('PRAGMA table_info(push_registrations)').all() as { name: string }[]).map(c => c.name)
      expect(regCols).toEqual(expect.arrayContaining(['id', 'device_id', 'provider', 'platform', 'bundle_name', 'environment', 'token_digest', 'token_ciphertext', 'token_nonce', 'token_tag', 'version', 'created_at', 'updated_at', 'revoked_at']))
      const delCols = (store.sqlite.prepare('PRAGMA table_info(push_deliveries)').all() as { name: string }[]).map(c => c.name)
      expect(delCols).toEqual(expect.arrayContaining(['id', 'idempotency_key', 'device_id', 'provider', 'status', 'code', 'request_id', 'reason_key', 'attempt', 'test_message', 'created_at', 'updated_at']))
      const indexes = (store.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('push_registrations','push_deliveries')").all() as { name: string }[]).map(i => i.name)
      expect(indexes).toEqual(expect.arrayContaining(['push_registrations_active_digest', 'push_registrations_active_device', 'push_registrations_device', 'push_deliveries_idempotency', 'push_deliveries_request', 'push_deliveries_device_created']))

      const insertReg = store.sqlite.prepare(`INSERT INTO push_registrations (id, device_id, provider, platform, bundle_name, environment, token_digest, token_ciphertext, token_nonce, token_tag, version, created_at, updated_at, revoked_at)
        VALUES (?, ?, 'huawei', 'harmonyos', 'com.nuonuo.DioneStudio', 'production', ?, 'ct', 'nonce', 'tag', 1, 1, 1, ?)`)
      insertReg.run('psh_1', 'dev_1', 'digest_a', null)
      // A revoked row may share the digest; a second active row with the same digest is rejected.
      insertReg.run('psh_2', 'dev_2', 'digest_a', 5)
      expect(() => insertReg.run('psh_3', 'dev_3', 'digest_a', null)).toThrow()
      // Active device uniqueness: only one active row per (device, provider).
      expect(() => insertReg.run('psh_4', 'dev_1', 'digest_b', null)).toThrow()
      insertReg.run('psh_5', 'dev_1', 'digest_b', 6)

      store.sqlite.prepare(`INSERT INTO push_deliveries (id, idempotency_key, device_id, status, attempt, test_message, created_at, updated_at)
        VALUES ('pdl_1', 'k1', 'dev_1', 'pending', 0, 0, 1, 1)`).run()
      expect(() => store.sqlite.prepare(`INSERT INTO push_deliveries (id, idempotency_key, device_id, created_at, updated_at)
        VALUES ('pdl_2', 'k1', 'dev_1', 1, 1)`).run()).toThrow()
      store.close()

      store = openStore(file)
      expect(store.sqlite.pragma('user_version', { simple: true })).toBe(21)
      expect(store.db.select().from(schema.pushRegistrations).all().map(r => r.id).sort()).toEqual(['psh_1', 'psh_2', 'psh_5'])
      expect(store.db.select().from(schema.pushDeliveries).all().map(r => r.id)).toEqual(['pdl_1'])
    } finally {
      store?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
