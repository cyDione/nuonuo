import { AgentRuntime, Bus } from '@nuonuo/agent-runtime'
import { newId, openStore, schema, type Store } from '@nuonuo/db'
import { MemorySecrets, ModelHub } from '@nuonuo/models'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { registerAgents } from './agents'
import { DomainError, Engine, ROUTER_SESSION } from './engine'
import {
  containsSecretSignal,
  createSurface,
  detectSensitiveSurface,
  evaluateSurfaceText,
  getSurfaceValue,
  HIDDEN_SENSITIVE_SUMMARY,
  isSensitiveSurfaceBrief,
  legacyCardToSurface,
  NUONUO_CATALOG_ID,
  projectSurfaceForRead,
  sanitizeSurfaceActionText,
  sanitizeTriggerForRead,
  setSurfaceValue,
  summarizeSurfaceResolution,
  SurfaceValidationError,
  synthesizeSurface,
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

describe('AC-06/07/08 ordinary Surface secret boundary & read-time projection', () => {
  const sensitiveSurfaceRaw = (overrides: Record<string, unknown> = {}) => ({
    version: '1.0' as const,
    surfaceId: 'srf_sensitive',
    catalogId: NUONUO_CATALOG_ID,
    root: 'root',
    interactive: true,
    components: [
      { id: 'root', component: 'Card' as const, title: '连接 Linear', children: ['username', 'apiKey', 'actions'] },
      { id: 'username', component: 'TextField' as const, bind: '@username', label: '用户名' },
      { id: 'apiKey', component: 'TextField' as const, bind: '@apiKey', label: 'API Key' },
      { id: 'actions', component: 'ActionBar' as const, actions: [{ id: 'save', label: '保存', style: 'primary' as const }] },
    ],
    dataModel: { username: '', apiKey: '' },
    ...overrides,
  })

  it('detects secret fields in Chinese/English labels, binds, placeholders and card context while exempting non-secret metadata', () => {
    const detection = detectSensitiveSurface(sensitiveSurfaceRaw())
    expect(detection.hasSensitiveInput).toBe(true)
    expect(detection.sensitiveBinds).toEqual(['@apiKey'])
    expect(detection.sensitiveComponents).toEqual(['apiKey'])

    expect(detectSensitiveSurface({
      components: [
        { id: 'root', component: 'Card', title: '设置', children: ['note'] },
        { id: 'note', component: 'TextField', bind: '@remark', label: '备注' },
      ],
    }).hasSensitiveInput).toBe(false)

    // Context-driven: a card asking for an API key flags an unlabeled @value field.
    expect(detectSensitiveSurface({
      components: [
        { id: 'root', component: 'Card', title: '填写 API Key', children: ['value'] },
        { id: 'value', component: 'TextField', bind: '@value', placeholder: '请输入' },
      ],
    }).sensitiveBinds).toEqual(['@value'])

    // Chinese password, private key, token and max_tokens whitelist.
    for (const label of ['登录密码', 'SSH 私钥', '访问令牌', '口令']) {
      expect(detectSensitiveSurface({
        components: [
          { id: 'root', component: 'Card', title: '配置', children: ['f'] },
          { id: 'f', component: 'TextField', bind: '@value', label },
        ],
      }).hasSensitiveInput).toBe(true)
    }
    expect(detectSensitiveSurface({
      components: [
        { id: 'root', component: 'Card', title: '模型配置', children: ['f'] },
        { id: 'f', component: 'TextField', bind: '@max_tokens', label: 'max_tokens' },
      ],
    }).hasSensitiveInput).toBe(false)
    expect(detectSensitiveSurface({
      components: [
        { id: 'root', component: 'Card', title: '设置', children: ['u'] },
        { id: 'u', component: 'TextField', bind: '@username', label: '用户名' },
      ],
    }).hasSensitiveInput).toBe(false)
  })

  it('rejects sensitive Surfaces in validateSurface and refuses sensitive SurfaceBriefs before synthesis', async () => {
    expect(() => validateSurface(sensitiveSurfaceRaw())).toThrow(SurfaceValidationError)
    expect(() => validateSurface(sensitiveSurfaceRaw())).toThrow(/普通交互卡片禁止收集密码/)
    // Legacy read mode stays permissive for stored JSON parsing.
    expect(validateSurface(sensitiveSurfaceRaw(), { allowLegacySensitiveRead: true }).surfaceId).toBe('srf_sensitive')

    expect(isSensitiveSurfaceBrief({ goal: '收集用户名和 API Key', interactive: true })).toBe(true)
    expect(isSensitiveSurfaceBrief({ goal: '输入登录密码', interactive: true })).toBe(true)
    expect(isSensitiveSurfaceBrief({ goal: 'Enter the owner OpenAI API key', interactive: true })).toBe(true)
    expect(isSensitiveSurfaceBrief({ goal: 'Choose a subscription to cancel', interactive: true })).toBe(false)
    expect(isSensitiveSurfaceBrief({ goal: 'Show the saved API key settings page', interactive: false })).toBe(false)

    // synthesizeSurface short-circuits sensitive briefs without calling the model.
    const hub = { resolve: () => undefined } as unknown as ModelHub
    expect(await synthesizeSurface(hub, 'router', { goal: '填写 API Key', interactive: true })).toBeUndefined()
  })

  it('keeps ordinary non-sensitive TextField values out of the resolution summary and dynamic action label', () => {
    const surface = createSurface({
      surfaceId: 'srf_note',
      components: [
        { id: 'root', component: 'Card', title: '提交备注', children: ['pick', 'note', 'actions'] },
        { id: 'pick', component: 'ChoiceGroup', bind: '@pick', options: [{ value: 'a', label: '方案 A' }, { value: 'b', label: '方案 B' }] },
        { id: 'note', component: 'TextField', bind: '@note', label: '备注' },
        { id: 'actions', component: 'ActionBar', actions: [{ id: 'ok', label: '提交（@{note}）', style: 'primary' }] },
      ],
    })
    const res = summarizeSurfaceResolution(surface, 'ok', { pick: 'b', note: 'my private note text' })
    expect(res.sanitizedValues).toEqual({ '@pick': 'b', '@note': 'my private note text' })
    expect(res.mergedDataModel.note).toBe('my private note text')
    expect(res.summary).not.toContain('my private note text')
    expect(res.summary).toContain('方案 B')
    expect(res.label).toBe('提交（）')

    const textOnly = createSurface({
      surfaceId: 'srf_note_only',
      components: [
        { id: 'root', component: 'Card', title: '备注', children: ['note', 'actions'] },
        { id: 'note', component: 'TextField', bind: '@note', label: '备注' },
        { id: 'actions', component: 'ActionBar', actions: [{ id: 'ok', label: '保存', style: 'primary' }] },
      ],
    })
    expect(summarizeSurfaceResolution(textOnly, 'ok', { note: 'hello' }).summary).toBe('已提交')
  })

  it('projects legacy sensitive Surfaces for read without losing non-secret username metadata', () => {
    const legacy = {
      ...validateSurface(sensitiveSurfaceRaw(), { allowLegacySensitiveRead: true }),
      status: 'submitted' as const,
      dataModel: { username: 'alice', apiKey: 'sk-synth-9999' },
      resolution: {
        actionId: 'save',
        label: '保存',
        values: { '@username': 'alice', '@apiKey': 'sk-synth-9999' },
        summary: '提交（用户名: alice · API Key: sk-synth-9999）',
        at: 1,
      },
    }
    const ui = projectSurfaceForRead(legacy, 'ui')
    expect(ui.dataModel.apiKey).toBe('')
    expect(ui.dataModel.username).toBe('alice')
    expect(ui.resolution?.values['@apiKey']).toBe('')
    expect(ui.resolution?.values['@username']).toBe('alice')
    expect(ui.resolution?.summary).toBe('提交（用户名: alice · API Key: [REDACTED]）')
    expect(JSON.stringify(ui)).not.toContain('sk-synth-9999')

    const exported = projectSurfaceForRead(legacy, 'export')
    expect(exported.resolution?.values['@apiKey']).toBe('[REDACTED]')
    expect(exported.resolution?.values['@username']).toBe('alice')
    expect(JSON.stringify(exported)).not.toContain('sk-synth-9999')

    // Ordinary submitted TextField: ui hides value and summary, export/model keep business text.
    const ordinary = {
      ...createSurface({
        surfaceId: 'srf_ordinary_note',
        components: [
          { id: 'root', component: 'Card', title: '备注', children: ['note', 'actions'] },
          { id: 'note', component: 'TextField', bind: '@note', label: '备注' },
          { id: 'actions', component: 'ActionBar', actions: [{ id: 'ok', label: '保存', style: 'primary' }] },
        ],
      }),
      status: 'submitted' as const,
      dataModel: { note: 'plain remark' },
      resolution: { actionId: 'ok', label: '保存', values: { '@note': 'plain remark' }, summary: '保存', at: 1 },
    }
    const ordinaryUi = projectSurfaceForRead(ordinary, 'ui')
    expect(ordinaryUi.dataModel.note).toBe('')
    expect(ordinaryUi.resolution?.summary).toBe('已提交')
    expect(projectSurfaceForRead(ordinary, 'export').dataModel.note).toBe('plain remark')
    expect(projectSurfaceForRead(ordinary, 'model').resolution?.summary).toBe('保存')
  })

  it('redacts legacy surface_action trigger text and meta while preserving free chat and username metadata', () => {
    const legacySurface = validateSurface(sensitiveSurfaceRaw(), { allowLegacySensitiveRead: true })
    const lookup = (id: string) => (id === legacySurface.surfaceId ? legacySurface : undefined)
    const triggerText = [
      '提交（用户名: alice · API Key: sk-synth-9999）',
      '<surface_action surface_id="srf_sensitive" action_id="save" label="保存">{"@username":"alice","@apiKey":"sk-synth-9999"}</surface_action>',
    ].join('\n')
    const trigger = { text: triggerText, meta: { surfaceId: 'srf_sensitive', actionId: 'save', values: { '@username': 'alice', '@apiKey': 'sk-synth-9999' } } }
    const safe = sanitizeTriggerForRead(trigger, lookup)
    expect(safe.text).not.toContain('sk-synth-9999')
    expect(safe.text).toContain('alice')
    expect(safe.text).toContain('[REDACTED]')
    expect(safe.text.split('\n')[0]).toBe('提交（用户名: alice · API Key: [REDACTED]）')
    expect((safe.meta as { values: Record<string, unknown> }).values['@apiKey']).toBe('[REDACTED]')
    expect((safe.meta as { values: Record<string, unknown> }).values['@username']).toBe('alice')

    // Orphan trigger (no surface lookup) still redacts by JSON key and rewrites the summary line.
    const orphan = sanitizeTriggerForRead(trigger)
    expect(orphan.text).not.toContain('sk-synth-9999')
    expect(orphan.text.split('\n')[0]).toBe('提交（用户名: alice · API Key: [REDACTED]）')
    expect(sanitizeSurfaceActionText(triggerText)).not.toContain('"@apiKey":"sk-synth-9999"')
    // Free natural-language chat is never touched.
    const free = '请把 sk-synth-9999 放到别处讨论'
    expect(sanitizeSurfaceActionText(free)).toBe(free)
    expect(sanitizeTriggerForRead({ text: free, meta: {} }, lookup).text).toBe(free)
  })

  it('rejects legacy sensitive surface submission before any write and never echoes submitted values', () => {
    const s = openStore(':memory:')
    store = s
    const home = mkdtempSync(join(tmpdir(), 'nuonuo-surface-secret-'))
    const hub = new ModelHub(store, new MemorySecrets())
    const bus = new Bus()
    runtime = new AgentRuntime(store, hub, bus)
    const engine = new Engine(store, runtime, bus, { home })
    registerAgents(store, runtime, engine)
    const cnv = newId('cnv')
    const now = Date.now()
    s.db.insert(schema.conversations).values({ id: cnv, title: '测试对话', createdAt: now, updatedAt: now }).run()
    const legacy = validateSurface(sensitiveSurfaceRaw({ surfaceId: 'srf_legacy_pending' }), { allowLegacySensitiveRead: true })
    const msgId = newId('msg')
    s.db.insert(schema.messages).values({
      id: msgId, conversationId: cnv, role: 'assistant', content: '请填写', meta: { surface: legacy }, createdAt: now,
    }).run()

    const counts = () => ({
      triggers: s.db.select().from(schema.triggers).all().length,
      messages: s.db.select().from(schema.messages).all().length,
      tickets: s.db.select().from(schema.tickets).all().length,
      inbox: s.db.select().from(schema.sessionInbox).all().length,
    })
    const before = counts()
    let error: unknown
    try {
      engine.submitSurfaceAction('srf_legacy_pending', { actionId: 'save', values: { username: 'alice', apiKey: 'sk-synth-7777' } })
    } catch (e) { error = e }
    expect(error).toBeInstanceOf(DomainError)
    expect((error as DomainError).code).toBe('invalid')
    expect((error as Error).message).not.toContain('sk-synth-7777')
    expect((error as Error).message).not.toContain('alice')
    expect(counts()).toEqual(before)
    expect(JSON.stringify(s.db.select().from(schema.messages).all())).not.toContain('sk-synth-7777')
    expect(JSON.stringify(s.db.select().from(schema.triggers).all())).not.toContain('sk-synth-7777')
  })
})

describe('R1 AC-06 compound secret signals, brief without verb & legacy engine paths', () => {
  it('detects no-separator compounds, key phrases, login codes and Chinese/English adjacency while keeping non-secret fields', () => {
    const flagged = [
      'accesstoken', 'refreshToken', 'authtoken', 'idtoken', 'privatekey', 'sshkey', 'signingkey',
      'clientsecret', 'appsecret', 'secretkey', 'accesskey', 'appkey', 'access key', 'app key',
      'auth key', 'master key', '登录验证码', '动态码', '请输入API Key',
    ]
    for (const label of flagged) {
      expect(containsSecretSignal(label), label).toBe(true)
    }
    for (const safe of ['username', 'account', '备注', 'max_tokens', 'token_limit', '模型 token 数量上限', '选择方案']) {
      expect(containsSecretSignal(safe), safe).toBe(false)
    }
    expect(detectSensitiveSurface({
      components: [
        { id: 'root', component: 'Card', title: '配置', children: ['f'] },
        { id: 'f', component: 'TextField', bind: '@accessToken', label: '请输入API Key' },
      ],
    }).sensitiveBinds).toEqual(['@accessToken'])
  })

  it('rejects sensitive SurfaceBriefs without an input verb and inspects data keys/strings', () => {
    expect(isSensitiveSurfaceBrief({ goal: 'API Key 设置卡片', interactive: true })).toBe(true)
    expect(isSensitiveSurfaceBrief({ goal: 'Choose a plan', interactive: true, data: { label: 'API Key' } })).toBe(true)
    expect(isSensitiveSurfaceBrief({ goal: 'Choose a plan', interactive: true, data: { fields: [{ bind: '@refreshToken' }] } })).toBe(true)
    expect(isSensitiveSurfaceBrief({ goal: 'Choose a plan', interactive: true, data: { hint: '请输入密码' } })).toBe(true)
    expect(isSensitiveSurfaceBrief({ goal: 'Choose a plan', interactive: true, data: { options: ['A', 'B'] } })).toBe(false)
  })

  it('sanitizes multiple, orphan, generic-value, contextual and corrupt surface_action blocks while preserving tags/usernames', () => {
    const lookup = (id: string) => id === 'srf_ctx' ? {
      version: '1.0' as const, surfaceId: 'srf_ctx', catalogId: NUONUO_CATALOG_ID, root: 'root', interactive: true,
      components: [
        { id: 'root', component: 'Card' as const, title: '填写 API Key', children: ['value', 'username'] },
        { id: 'value', component: 'TextField' as const, bind: '@value', placeholder: '请输入' },
        { id: 'username', component: 'TextField' as const, bind: '@username', label: '用户名' },
      ],
      dataModel: {},
    } : undefined
    const wrapped = [
      '<owner_message trigger_id="trg_1" source="webchat">',
      '提交（用户名: alice · API Key: sk-synth-1111）',
      '<surface_action surface_id="srf_ctx" action_id="save" label="保存">{"@username":"alice","@value":"sk-synth-1111"}</surface_action>',
      '</owner_message>',
      '<owner_message trigger_id="trg_2" source="webchat">',
      '提交（用户名: bob · API Key: sk-synth-2222）',
      '<surface_action surface_id="srf_orphan" action_id="save" label="保存">{"@username":"bob","@apiKey":"sk-synth-2222"}</surface_action>',
      '</owner_message>',
      '<owner_message trigger_id="trg_3" source="webchat">',
      '提交（用户名: carol · Password: hunter2）',
      '<surface_action surface_id="srf_broken" action_id="save" label="保存">{not-json</surface_action>',
      '</owner_message>',
      '<message trigger_id="trg_4" source="webchat">unrelated text 保留</message>',
    ].join('\n')
    const safe = sanitizeSurfaceActionText(wrapped, lookup)
    expect(safe).not.toContain('sk-synth-1111')
    expect(safe).not.toContain('sk-synth-2222')
    expect(safe).not.toContain('hunter2')
    expect(safe).toContain('<owner_message trigger_id="trg_1" source="webchat">')
    expect(safe).toContain('alice')
    expect(safe).toContain('bob')
    expect(safe).toContain('carol')
    expect(safe).toContain('unrelated text 保留')
    expect(safe.match(/\[REDACTED\]/g)?.length).toBeGreaterThanOrEqual(3)
    // Corrupt payload with a sensitive summary is fully redacted.
    expect(safe).not.toContain('{not-json')
  })

  it('blocks legacy sensitive cards in answerAttention/report and keeps text replies alive when reply auto-attaches', () => {
    const s = openStore(':memory:')
    store = s
    const home = mkdtempSync(join(tmpdir(), 'nuonuo-r1-legacy-'))
    const hub = new ModelHub(s, new MemorySecrets())
    const bus = new Bus()
    runtime = new AgentRuntime(s, hub, bus)
    const engine = new Engine(s, runtime, bus, { home })
    registerAgents(s, runtime, engine)
    const at = Date.now()
    const cnvId = newId('cnv')
    const threadId = `webchat:${cnvId}`
    const sessionId = newId('ses')
    const triggerId = newId('trg')
    const ticketId = newId('tkt')
    s.db.insert(schema.conversations).values({ id: cnvId, title: '合成', createdAt: at, updatedAt: at }).run()
    s.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: cnvId, meta: {}, createdAt: at }).run()
    s.db.insert(schema.sessions).values({ id: sessionId, role: 'worker', modelRole: 'worker', ticketId, state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    s.db.insert(schema.triggers).values({ id: triggerId, threadId, source: 'webchat', actor: 'owner', human: true, text: '请填', meta: {}, disposition: {}, at }).run()
    const legacy = validateSurface({
      version: '1.0' as const, surfaceId: 'srf_legacy_engine', catalogId: NUONUO_CATALOG_ID, root: 'root', interactive: true,
      components: [
        { id: 'root', component: 'Card' as const, title: '连接 Linear', children: ['username', 'apiKey', 'actions'] },
        { id: 'username', component: 'TextField' as const, bind: '@username', label: '用户名' },
        { id: 'apiKey', component: 'TextField' as const, bind: '@apiKey', label: 'API Key' },
        { id: 'actions', component: 'ActionBar' as const, actions: [{ id: 'save', label: '保存', style: 'primary' as const }] },
      ],
      dataModel: { username: '', apiKey: '' },
    }, { allowLegacySensitiveRead: true })
    s.db.insert(schema.tickets).values({
      id: ticketId, name: 'legacy', title: '旧任务', note: null, threadId, origin: { triggerIds: [triggerId] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [triggerId], at },
      directory: home, sessionId, latestReport: null,
      attention: { kind: 'question', question: '填写', at, surface: legacy }, ended: null, createdAt: at, updatedAt: at,
    }).run()

    const counts = () => ({
      triggers: s.db.select().from(schema.triggers).all().length,
      messages: s.db.select().from(schema.messages).all().length,
      reports: s.db.select().from(schema.reports).all().length,
    })
    const before = counts()
    expect(() => engine.answerAttention(ticketId, { text: 'sk-synth-3333' })).toThrow(DomainError)
    expect(() => engine.report(ticketId, { status: 'waiting', summary: '等待', humanAction: { question: '填写', surface: legacy } })).toThrow(DomainError)
    expect(counts()).toEqual(before)

    // Text reply auto-attach must drop the legacy sensitive card instead of throwing.
    const messageId = engine.reply({ conversationId: cnvId, ticketId, text: '请到设置页配置凭据。' })
    const msg = s.db.select().from(schema.messages).all().find(m => m.id === messageId)
    expect(msg?.content).toBe('请到设置页配置凭据。')
    expect((msg?.meta as { surface?: unknown }).surface).toBeUndefined()
  })
})


describe('R1 follow-up: fail-closed projection & report/latest_report surface lookup', () => {
  it('fails closed when components are malformed or inspection throws, preserving only non-secret metadata', () => {
    const base = {
      version: '1.0' as const, surfaceId: 'srf_broken_projection', catalogId: NUONUO_CATALOG_ID, root: 'root', interactive: true, status: 'submitted' as const,
      components: null as any,
      dataModel: { username: 'alice', apiKey: 'sk-synth-broken-1111', nested: { password: 'hunter2', account: 'alice-acct' } },
      resolution: {
        actionId: 'save', label: '保存 sk-synth-broken-1111',
        values: { '@username': 'alice', '@apiKey': 'sk-synth-broken-1111', '@value': 'sk-synth-broken-2222' },
        summary: '提交（用户名: alice · API Key: sk-synth-broken-1111）', at: 1,
      },
    }
    const ui = projectSurfaceForRead(base as any, 'ui')
    const uiJson = JSON.stringify(ui)
    expect(uiJson).not.toContain('sk-synth-broken-1111')
    expect(uiJson).not.toContain('sk-synth-broken-2222')
    expect(uiJson).not.toContain('hunter2')
    expect(uiJson).toContain('alice')
    expect(ui.resolution?.summary).toBe(HIDDEN_SENSITIVE_SUMMARY)
    expect(ui.resolution?.values['@username']).toBe('alice')
    expect(ui.resolution?.values['@apiKey']).toBe('')

    const exported = projectSurfaceForRead(base as any, 'export')
    expect(JSON.stringify(exported)).not.toContain('sk-synth-broken-1111')
    expect(exported.resolution?.values['@apiKey']).toBe('[REDACTED]')

    // A getter that throws during inspection must still return a redacted snapshot, never the original secret.
    const throwing: any = { version: '1.0', surfaceId: 'srf_throwing', catalogId: NUONUO_CATALOG_ID, root: 'root', interactive: true, dataModel: { username: 'alice', apiKey: 'sk-synth-throw-3333' }, resolution: base.resolution }
    Object.defineProperty(throwing, 'components', { get() { throw new Error('boom') }, enumerable: true })
    const safe = projectSurfaceForRead(throwing, 'export')
    expect(JSON.stringify(safe)).not.toContain('sk-synth-throw-3333')
    expect(safe.components).toEqual([])
  })

  it('looks up surfaces from reports.human_action and tickets.latest_report when attention is cleared', () => {
    const s = openStore(':memory:')
    store = s
    const home = mkdtempSync(join(tmpdir(), 'nuonuo-r1-lookup-'))
    const hub = new ModelHub(s, new MemorySecrets())
    const bus = new Bus()
    runtime = new AgentRuntime(s, hub, bus)
    const engine = new Engine(s, runtime, bus, { home })
    registerAgents(s, runtime, engine)

    const sensitive = (surfaceId: string) => validateSurface({
      version: '1.0', surfaceId, catalogId: NUONUO_CATALOG_ID, root: 'root', interactive: true,
      components: [
        { id: 'root', component: 'Card', title: '填写 API Key', children: ['username', 'value', 'actions'] },
        { id: 'username', component: 'TextField', bind: '@username', label: '用户名' },
        { id: 'value', component: 'TextField', bind: '@value', placeholder: '请输入' },
        { id: 'actions', component: 'ActionBar', actions: [{ id: 'save', label: '保存', style: 'primary' }] },
      ],
      dataModel: {},
    }, { allowLegacySensitiveRead: true })

    const at = Date.now()
    const cnvId = newId('cnv')
    const threadId = `webchat:${cnvId}`
    const sessionId = newId('ses')
    s.db.insert(schema.conversations).values({ id: cnvId, title: '合成', createdAt: at, updatedAt: at }).run()
    s.db.insert(schema.threads).values({ id: threadId, source: 'webchat', ref: cnvId, meta: {}, createdAt: at }).run()
    s.db.insert(schema.sessions).values({ id: sessionId, role: 'worker', modelRole: 'worker', ticketId: 'tkt_latest', state: 'idle', meta: {}, createdAt: at, updatedAt: at }).run()
    const reportSurface = sensitive('srf_report_only')
    const latestSurface = sensitive('srf_latest_only')
    s.db.insert(schema.tickets).values({
      id: 'tkt_latest', name: 't', title: '旧任务', note: null, threadId, origin: { triggerIds: [] },
      mandate: { by: 'owner', strength: 'explicit', triggerIds: [], at }, directory: home, sessionId,
      latestReport: { status: 'waiting', summary: '等待', humanAction: { question: '填写', surface: latestSurface } },
      attention: null, ended: null, createdAt: at, updatedAt: at,
    }).run()
    s.db.insert(schema.reports).values({
      ticketId: 'tkt_latest', assignmentId: null, status: 'waiting', summary: '等待',
      humanAction: { question: '填写', surface: reportSurface }, at,
    }).run()

    expect(engine.surfaceForRead('srf_latest_only')?.surfaceId).toBe('srf_latest_only')
    expect(engine.surfaceForRead('srf_report_only')?.surfaceId).toBe('srf_report_only')

    const wrapped = [
      '提交（用户名: alice · API Key: sk-synth-report-4444）',
      '<surface_action surface_id="srf_report_only" action_id="save" label="保存">{"@username":"alice","@value":"sk-synth-report-4444"}</surface_action>',
    ].join('\n')
    const safe = sanitizeTriggerForRead({ text: wrapped, meta: { surfaceId: 'srf_report_only', values: { '@username': 'alice', '@value': 'sk-synth-report-4444' } } }, id => engine.surfaceForRead(id))
    expect(safe.text).not.toContain('sk-synth-report-4444')
    expect(safe.text).toContain('alice')
    expect((safe.meta as { values: Record<string, unknown> }).values['@value']).toBe('[REDACTED]')
    expect((safe.meta as { values: Record<string, unknown> }).values['@username']).toBe('alice')

    // The agents history projector uses the same lookup, so report-only surfaces are redacted in real replayed history too.
    s.db.insert(schema.sessionEvents).values({
      sessionId: ROUTER_SESSION, kind: 'message', payload: { role: 'user', content: `<owner_message trigger_id="trg_r">\n${wrapped}\n</owner_message>` }, at,
    }).run()
    const historyJson = JSON.stringify(runtime.history(ROUTER_SESSION))
    expect(historyJson).not.toContain('sk-synth-report-4444')
    expect(historyJson).toContain('alice')
  })
})

describe('R1 follow-up B2: fail-closed components when resolution getter throws', () => {
  it('redacts Card/Text/KeyValue/ActionBar static fields and keeps safe surfaceId in ui/export/model', () => {
    const surface: any = {
      version: '1.0', surfaceId: 'srf_getter_components', catalogId: NUONUO_CATALOG_ID, root: 'root', interactive: true, status: 'submitted',
      components: [
        { id: 'root', component: 'Card', title: 'API Key: sk-synth-comp-card', subtitle: 'sk-synth-comp-sub', badge: 'sk-synth-comp-badge', children: ['text', 'kv', 'actions'] },
        { id: 'text', component: 'Text', text: 'sk-synth-comp-text' },
        { id: 'kv', component: 'KeyValue', label: 'API Key', value: 'sk-synth-comp-kv', sublabel: 'sk-synth-comp-sub2' },
        { id: 'actions', component: 'ActionBar', actions: [{ id: 'save', label: '保存 sk-synth-comp-action', style: 'primary' }] },
      ],
      dataModel: { username: 'alice', apiKey: 'sk-synth-comp-data' },
    }
    Object.defineProperty(surface, 'resolution', { get() { throw new Error('resolution getter boom') }, enumerable: true })
    for (const mode of ['ui', 'export', 'model'] as const) {
      const safe = projectSurfaceForRead(surface, mode)
      const json = JSON.stringify(safe)
      expect(json, mode).not.toContain('sk-synth-comp')
      expect(safe.surfaceId, mode).toBe('srf_getter_components')
      expect(safe.components.length, mode).toBe(4)
      expect(safe.dataModel.username, mode).toBe('alice')
      const card = safe.components.find(c => c.component === 'Card') as any
      expect(card.title, mode).toBe('[REDACTED]')
      expect(card.subtitle, mode).toBe('')
      const kv = safe.components.find(c => c.component === 'KeyValue') as any
      expect(kv.value, mode).toBe('[REDACTED]')
      const actions = safe.components.find(c => c.component === 'ActionBar') as any
      expect(actions.actions[0].label, mode).toBe('[REDACTED]')
    }
  })
})
