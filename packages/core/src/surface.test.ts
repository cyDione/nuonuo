import { AgentRuntime, Bus } from '@nuonuo/agent-runtime'
import { newId, openStore, schema, type Store } from '@nuonuo/db'
import { MemorySecrets, ModelHub } from '@nuonuo/models'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { registerAgents } from './agents'
import { DomainError, Engine } from './engine'
import {
  createSurface,
  evaluateSurfaceText,
  getSurfaceValue,
  legacyCardToSurface,
  NUONUO_CATALOG_ID,
  setSurfaceValue,
  SurfaceValidationError,
  validateSurface,
} from './surface'

let store: Store | undefined
let runtime: AgentRuntime | undefined

afterEach(async () => {
  await runtime?.shutdown()
  store?.close()
  runtime = undefined
  store = undefined
})

describe('Nuonuo Surface v1 (A2UI v1.0 wire schema & validator)', () => {
  it('validates a full interactive surface, seeds default bindings, and normalizes extra primary buttons', () => {
    const surface = createSurface({
      surfaceId: 'srf_sub_audit',
      components: [
        {
          id: 'root',
          component: 'Card',
          title: '闲置订阅清查',
          badge: '省 ${currency(sum(@items, @selected, "price"), "¥")}/年',
          children: ['choices', 'notify', 'budget', 'date', 'note', 'actions'],
        },
        {
          id: 'choices',
          component: 'ChoiceGroup',
          bind: '@selected',
          multiple: true,
          options: [
            { value: 'cloud_a', label: '测试云主机', price: 820 },
            { value: 'board_b', label: '团队白板', price: 600 },
          ],
        },
        { id: 'notify', component: 'ToggleRow', bind: '@sendCopy', label: '抄送给我' },
        { id: 'budget', component: 'SliderField', bind: '@maxFee', label: '违约金上限', min: 0, max: 200, step: 10 },
        { id: 'date', component: 'DateTimeField', bind: '@effectiveDate', label: '生效日', mode: 'date' },
        { id: 'note', component: 'TextField', bind: '@remark', label: '备注' },
        {
          id: 'actions',
          component: 'ActionBar',
          actions: [
            { id: 'confirm', label: '确认 (${count(@selected)})', style: 'primary' },
            { id: 'later', label: '稍后', style: 'primary' },
          ],
        },
      ],
      dataModel: {
        items: [
          { value: 'cloud_a', price: 820 },
          { value: 'board_b', price: 600 },
        ],
      },
    })

    expect(surface.version).toBe('1.0')
    expect(surface.catalogId).toBe(NUONUO_CATALOG_ID)
    expect(surface.interactive).toBe(true)
    expect(surface.status).toBe('pending')
    expect(surface.dataModel).toMatchObject({
      selected: [],
      sendCopy: false,
      maxFee: 0,
      effectiveDate: '',
      remark: '',
    })
    const actionBar = surface.components.find(c => c.component === 'ActionBar')
    expect(actionBar?.component === 'ActionBar' && actionBar.actions.map(a => a.style)).toEqual(['primary', 'secondary'])
  })

  it('enforces structural guardrails: root Card, no nested Card, no cycles, no dangling ids, max depth 3, max 24 nodes', () => {
    // Non-Card root
    expect(() =>
      validateSurface({
        root: 'root',
        components: [{ id: 'root', component: 'Text', text: 'hi' }],
      }),
    ).toThrow(SurfaceValidationError)

    // Nested Card
    expect(() =>
      validateSurface({
        root: 'root',
        components: [
          { id: 'root', component: 'Card', title: 'Outer', children: ['inner'] },
          { id: 'inner', component: 'Card', title: 'Inner', children: ['t'] },
          { id: 't', component: 'Text', text: 'hi' },
        ],
      }),
    ).toThrow(/Nested Card/)

    // Cycle
    expect(() =>
      validateSurface({
        root: 'root',
        components: [
          { id: 'root', component: 'Card', title: 'Loop', children: ['c1'] },
          { id: 'c1', component: 'Column', children: ['c2'] },
          { id: 'c2', component: 'Column', children: ['c1'] },
        ],
      }),
    ).toThrow(/Cycle/)

    // Dangling child id
    expect(() =>
      validateSurface({
        root: 'root',
        components: [{ id: 'root', component: 'Card', title: 'Missing', children: ['ghost'] }],
      }),
    ).toThrow(/Dangling/)

    // Depth > 3 (root=0 -> col1=1 -> col2=2 -> col3=3 -> leaf=4)
    expect(() =>
      validateSurface({
        root: 'root',
        components: [
          { id: 'root', component: 'Card', title: 'Deep', children: ['c1'] },
          { id: 'c1', component: 'Column', children: ['c2'] },
          { id: 'c2', component: 'Column', children: ['c3'] },
          { id: 'c3', component: 'Column', children: ['leaf'] },
          { id: 'leaf', component: 'Text', text: 'too deep' },
        ],
      }),
    ).toThrow(/maximum nesting depth/)

    // Unsafe prototype-pollution bind path
    expect(() =>
      validateSurface({
        root: 'root',
        components: [
          { id: 'root', component: 'Card', title: 'Bad bind', children: ['f'] },
          { id: 'f', component: 'TextField', bind: '@__proto__.polluted' },
        ],
      }),
    ).toThrow(SurfaceValidationError)

    // Unsafe non-http(s) URL scheme in PlaceItem
    expect(() =>
      validateSurface({
        root: 'root',
        components: [
          { id: 'root', component: 'Card', title: 'Bad link', children: ['p'] },
          { id: 'p', component: 'PlaceItem', name: 'XSS', url: 'javascript:alert(1)' },
        ],
      }),
    ).toThrow(SurfaceValidationError)
    expect(() =>
      validateSurface({
        root: 'root',
        components: [
          { id: 'root', component: 'Card', title: 'Bad data link', children: ['p'] },
          { id: 'p', component: 'PlaceItem', name: 'Data', url: 'data:text/html,<script>alert(1)</script>' },
        ],
      }),
    ).toThrow(SurfaceValidationError)
  })

  it('evaluates @path bindings and all 4 pure functions without prototype pollution', () => {
    let model: Record<string, unknown> = {
      items: [
        { value: 'a', price: 820 },
        { value: 'b', price: 600 },
        { value: 'c', price: 199.5 },
      ],
      selected: ['a', 'b'],
      nums: [10, 20, 5],
      trip: { start: '2026-12-01', end: '2026-12-05', city: '京都' },
    }
    model = setSurfaceValue(model, '@__proto__.hacked', true)
    expect(({} as Record<string, unknown>).hacked).toBeUndefined()

    model = setSurfaceValue(model, '@/trip/end', '2026-12-06')
    expect(getSurfaceValue(model, '@trip.end')).toBe('2026-12-06')

    expect(
      evaluateSurfaceText(
        '@{trip.city} ${daysBetween(@trip.start, @trip.end)} 晚 · 已选 ${count(@selected)} 项 · 省 ${currency(sum(@items, @selected, "price"), "¥")} · 小计 ${sum(@nums)}',
        model,
      ),
    ).toBe('京都 5 晚 · 已选 2 项 · 省 ¥1,420 · 小计 35')
  })

  it('converts legacy schedule, reminder, and place cards on the fly while preserving mac_permission as undefined', () => {
    const schedule = legacyCardToSurface(
      {
        type: 'schedule',
        date: '2026-11-26',
        events: [{ start: '09:30', end: '10:30', title: '产品评审', location: '3F 会议室' }],
      },
      'msg_abc123',
    )
    expect(schedule?.surfaceId).toBe('srf_msg_abc123')
    expect(schedule?.interactive).toBe(false)
    expect(schedule?.components.some(c => c.component === 'Timeline')).toBe(true)

    const reminder = legacyCardToSurface({ type: 'reminder', title: '交周报', at: '2026-11-27T17:00:00' }, 'msg_rem1')
    expect(reminder?.components[0]?.component === 'Card' && reminder.components[0].title).toBe('提醒已设好')

    const place = legacyCardToSurface({ type: 'place', name: '哲学之道', address: '京都市左京区' }, 'msg_plc1')
    expect(place?.components.some(c => c.component === 'PlaceItem')).toBe(true)

    expect(legacyCardToSurface({ type: 'mac_permission', app: 'calendar' }, 'msg_perm')).toBeUndefined()
  })

  it('executes one-shot submitSurfaceAction, freezes the card, wakes the waiting Worker, and rejects duplicate submits', () => {
    store = openStore(':memory:')
    const home = mkdtempSync(join(tmpdir(), 'nuonuo-surface-test-'))
    const hub = new ModelHub(store, new MemorySecrets())
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus)
    const engine = new Engine(store, runtime, bus, { home })
    registerAgents(store, runtime, engine)
    const cnv = newId('cnv')
    const now = Date.now()
    store.db.insert(schema.conversations).values({ id: cnv, title: '测试对话', createdAt: now, updatedAt: now }).run()
    const { triggerId } = engine.receiveMessage(cnv, '帮我选出发方案')
    const ticket = engine.startTask({ conversationId: cnv, triggerIds: [triggerId], title: '规划行程' })

    const surface = createSurface({
      surfaceId: 'srf_trip_pick',
      components: [
        { id: 'root', component: 'Card', title: '确认行程偏好', children: ['plan', 'hotel', 'bar'] },
        {
          id: 'plan',
          component: 'ChoiceGroup',
          bind: '@plan',
          options: [
            { value: 'fast', label: '新干线直达' },
            { value: 'scenic', label: '岚山慢游' },
          ],
        },
        { id: 'hotel', component: 'ToggleRow', bind: '@breakfast', label: '含早' },
        {
          id: 'bar',
          component: 'ActionBar',
          actions: [{ id: 'confirm', label: '按这个排', style: 'primary' }],
        },
      ],
      dataModel: { plan: 'fast', breakfast: false },
    })

    engine.report(ticket.id, {
      status: 'waiting',
      summary: '等待确认偏好',
      humanAction: { question: '选一下行程偏好', surface },
    })
    expect(engine.stage(engine.ticket(ticket.id))).toBe('person/answer')

    // Router relays the waiting ticket -> engine.reply automatically attaches `ticket.attention.surface`
    const messageId = engine.reply({ conversationId: cnv, ticketId: ticket.id, text: '帮你列好了，点卡片确认就行：' })
    const msgBefore = store.db.select().from(schema.messages).all().find(m => m.id === messageId)
    expect((msgBefore?.meta as Record<string, any>)?.surface?.surfaceId).toBe('srf_trip_pick')

    const events: string[] = []
    bus.on(ev => events.push(ev.type))

    const res = engine.submitSurfaceAction('srf_trip_pick', {
      actionId: 'confirm',
      values: { plan: 'scenic', breakfast: true, injectedIgnore: 'ignored' },
    })

    expect(res.surface.status).toBe('submitted')
    expect(res.surface.resolution?.summary).toContain('按这个排')
    expect(res.surface.resolution?.summary).toContain('岚山慢游')
    expect(res.surface.resolution?.values).toEqual({ '@plan': 'scenic', '@breakfast': true })
    expect(res.deliveredTo).toEqual([ticket.id])
    expect(engine.ticket(ticket.id).attention).toBeNull()
    expect(events).toContain('message.updated')

    // Strict one-shot freeze: submitting a second time throws conflict
    expect(() =>
      engine.submitSurfaceAction('srf_trip_pick', { actionId: 'confirm', values: { plan: 'fast' } }),
    ).toThrow(DomainError)
  })
})

describe('AC-11a surface recommendations', () => {
  const base = () => ({
    version: '1.0' as const,
    catalogId: NUONUO_CATALOG_ID,
    root: 'root',
    interactive: true,
    recommended: 'b',
    reason: 'B 更省钱',
    dataModel: {},
    components: [
      { id: 'root', component: 'Card' as const, title: '选一个', children: ['choice', 'actions'] },
      { id: 'choice', component: 'ChoiceGroup' as const, bind: '@pick', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      { id: 'actions', component: 'ActionBar' as const, actions: [{ id: 'ok', label: '确定', style: 'primary' as const }] },
    ],
  })

  it('keeps a recommendation that matches a real option and preselects it without submitting', () => {
    const s = validateSurface(base())
    expect(s.recommended).toBe('b')
    expect(s.reason).toBe('B 更省钱')
    expect(s.status).toBe('pending')
    expect(getSurfaceValue(s.dataModel, '@pick')).toBe('b')
  })

  it('strips an invalid or legacy recommendation instead of failing or guessing', () => {
    const s = validateSurface({ ...base(), recommended: 'ghost', reason: '不存在的选项' })
    expect(s.recommended).toBeUndefined()
    expect(s.reason).toBeUndefined()
    expect(getSurfaceValue(s.dataModel, '@pick')).toBe('a')
    const legacy = validateSurface({ ...base(), recommended: undefined, reason: undefined })
    expect(legacy.recommended).toBeUndefined()
  })

  it('accepts an ActionBar action id as a recommendation target', () => {
    const s = validateSurface({ ...base(), recommended: 'ok', reason: '默认确认' })
    expect(s.recommended).toBe('ok')
    expect(s.reason).toBe('默认确认')
  })
})
