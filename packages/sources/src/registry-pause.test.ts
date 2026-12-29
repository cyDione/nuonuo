import { openStore, type Store } from '@nuonuo/db'
import { Effects } from '@nuonuo/db'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { SourceRegistry } from './registry'
import type { SourceContext, SourceKind } from './kind'

let store: Store
afterEach(() => store?.close())

describe('SourceRegistry background pause (AC-10)', () => {
  it('stops paused source scans and drops late callbacks, while unselected sources and manual restarts keep working', async () => {
    store = openStore(':memory:')
    const effects = new Effects(store)
    const registry = new SourceRegistry(store, effects)
    const received: string[] = []
    registry.engine = { receive: (t: { id: string }) => { received.push(t.id); return { status: 'stored', deliveredTo: [], routed: false } } } as any
    const contexts: SourceContext<Record<string, never>>[] = []
    const startOpts: Array<{ resumed?: boolean } | undefined> = []
    const stopped: string[] = []
    const kind = (id: string): SourceKind<Record<string, never>> => ({
      id, title: id, description: id, schema: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>, fields: [],
      start(ctx, opts) { contexts.push(ctx); startOpts.push(opts); return () => { stopped.push(id) } },
    })
    registry.register(kind('alpha'))
    registry.register(kind('beta'))
    let paused = false
    registry.setPauseCheck(id => paused && id === 'alpha')
    await registry.save('alpha', { enabled: true, config: {} })
    await registry.save('beta', { enabled: true, config: {} })
    const alphaCtx = contexts[0]!
    const betaCtx = contexts[1]!
    alphaCtx.engine.receive({ id: 'a1' } as any)
    betaCtx.engine.receive({ id: 'b1' } as any)
    expect(received).toEqual(['a1', 'b1'])

    // Pause alpha: its scan stops and late callbacks from the old instance are dropped; beta is unaffected.
    paused = true
    await registry.syncPaused()
    expect(stopped).toContain('alpha')
    expect(alphaCtx.engine.receive({ id: 'a-late' } as any)).toMatchObject({ status: 'duplicate', deliveredTo: [] })
    betaCtx.engine.receive({ id: 'b2' } as any)
    expect(received).toEqual(['a1', 'b1', 'b2'])

    // Resume: a fresh instance works again with `resumed` (skip paused-period backlog); the old instance stays blocked.
    paused = false
    await registry.syncPaused()
    expect(contexts).toHaveLength(3)
    expect(startOpts[2]).toEqual({ resumed: true })
    expect(alphaCtx.engine.receive({ id: 'a-old-after-resume' } as any)).toMatchObject({ status: 'duplicate' })
    contexts[2]!.engine.receive({ id: 'a2' } as any)
    expect(received).toEqual(['a1', 'b1', 'b2', 'a2'])
  })

  it('skips blocked sources during resume (no transient start/pollOnce) and starts them normally later', async () => {
    store = openStore(':memory:')
    const effects = new Effects(store)
    const registry = new SourceRegistry(store, effects)
    registry.engine = { receive: () => ({ status: 'stored', deliveredTo: [], routed: false }) } as any
    const starts: Array<{ id: string; resumed?: boolean }> = []
    const kind = (id: string): SourceKind<Record<string, never>> => ({
      id, title: id, description: id, schema: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>, fields: [],
      start(_ctx, opts) { starts.push({ id, ...(opts?.resumed ? { resumed: true } : {}) }) },
    })
    registry.register(kind('alpha'))
    let paused = true
    registry.setPauseCheck(id => paused && id === 'alpha')
    await registry.save('alpha', { enabled: true, config: {} })
    await registry.syncPaused() // marks alpha as paused-stopped
    paused = false
    // Resume with alpha blocked: it must not start (zero transient pollOnce).
    await registry.syncPaused({ skip: ['alpha'] })
    expect(starts).toEqual([])
    // Once unblocked, a later sync starts it once with resumed semantics.
    await registry.syncPaused()
    expect(starts).toEqual([{ id: 'alpha', resumed: true }])
  })

  it('R2-1: a persisted pause across a fresh registry restart still resumes with cursor-skip semantics', async () => {
    store = openStore(':memory:')
    const effects = new Effects(store)
    const seen: Array<{ id: string; resumed?: boolean }> = []
    const kind = (): SourceKind<Record<string, never>> => ({
      id: 'alpha', title: 'alpha', description: 'alpha', schema: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>, fields: [],
      start(_ctx, opts) { seen.push({ id: 'alpha', ...(opts?.resumed ? { resumed: true } : {}) }) },
    })
    // First "runtime": paused source is persisted and startAll registers it as paused-stopped.
    const first = new SourceRegistry(store, effects)
    first.engine = { receive: () => ({ status: 'stored', deliveredTo: [], routed: false }) } as any
    first.register(kind())
    first.setPauseCheck(id => id === 'alpha')
    await first.save('alpha', { enabled: true, config: {} })
    first.startAll()
    expect(seen).toEqual([])

    // Restart: brand-new registry/runtime (empty in-memory pausedSources) with the same persisted pause state.
    const restarted = new SourceRegistry(store, new Effects(store))
    restarted.engine = { receive: () => ({ status: 'stored', deliveredTo: [], routed: false }) } as any
    restarted.register(kind())
    restarted.setPauseCheck(id => id === 'alpha')
    restarted.startAll() // paused: must not start, and must register pausedSources for later resume
    expect(seen).toEqual([])
    let paused = true
    restarted.setPauseCheck(id => paused && id === 'alpha')
    paused = false
    await restarted.syncPaused({ resumed: ['alpha'] })
    expect(seen).toEqual([{ id: 'alpha', resumed: true }])
  })

  it('R2-1: saving settings while paused keeps the paused-source mark so the later resume skips backlog', async () => {
    store = openStore(':memory:')
    const effects = new Effects(store)
    const seen: Array<{ resumed?: boolean }> = []
    const registry = new SourceRegistry(store, effects)
    registry.engine = { receive: () => ({ status: 'stored', deliveredTo: [], routed: false }) } as any
    registry.register({
      id: 'alpha', title: 'alpha', description: 'alpha', schema: z.object({ n: z.number().default(1) }).strict() as any, fields: [],
      start(_ctx, opts) { seen.push(opts?.resumed ? { resumed: true } : {}) },
    })
    let paused = true
    registry.setPauseCheck(id => paused && id === 'alpha')
    await registry.save('alpha', { enabled: true, config: { n: 1 } })
    await registry.syncPaused() // marks alpha as paused-stopped
    // Owner saves config while still paused: the mark must survive.
    await registry.save('alpha', { enabled: true, config: { n: 2 } })
    expect(seen).toEqual([])
    paused = false
    await registry.syncPaused()
    expect(seen).toEqual([{ resumed: true }])
  })
})
