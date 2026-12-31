import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  ApiError,
  credentialApprovalScopes,
  credentialRequestGrantOptions,
  credentialSecretHint,
  credentialTargetHosts,
  defaultCredentialPolicy,
  formatKeyValueLines,
  isConflictError,
  isCredentialRequestSubmittable,
  isMaskedSecretValue,
  parseHostsInput,
  parseKeyValueLines,
  type CredentialRequestView,
  type CredentialTarget,
  type Ticket,
} from './api'
import { tx } from './i18n'
import { CredentialRequestCard, NeedsYou, approvalsToTickets, groupOwnerAsks, pendingCredentialRequests, renderApprovalCard } from './tasks'

const mockConnection = vi.hoisted(() => ({ scopes: [] as string[] }))
vi.mock('./connection', () => ({
  getConnection: () => ({ scopes: mockConnection.scopes }),
  useConnection: () => ({ scopes: mockConnection.scopes }),
}))

const wrap = (node: ReactNode) => createElement(QueryClientProvider, { client: new QueryClient() }, node)
const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const vaultTarget: CredentialTarget = { type: 'vault', kind: 'api_key', name: 'Linear API', service: 'linear', hosts: ['api.linear.app'] }

const request = (overrides: Partial<CredentialRequestView> = {}): CredentialRequestView => ({
  id: 'crq_1',
  conversationId: 'cnv_1',
  ticketId: null,
  sessionId: null,
  title: '填写 Linear API Key',
  reason: '访问 Linear 查询项目',
  target: vaultTarget,
  accountPreset: null,
  status: 'pending',
  grantScope: null,
  credentialId: null,
  resolvedSummary: null,
  decidedBy: null,
  createdAt: 1,
  resolvedAt: null,
  canSubmit: true,
  ...overrides,
})

const baseTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
  id: 'tkt_cred',
  title: '同步 Linear 项目',
  name: '同步 Linear 项目',
  note: null,
  stage: 'person/approve',
  stageLabel: '待确认',
  conversationId: 'cnv_1',
  source: 'webchat',
  directory: '/tmp/work',
  latestReport: null,
  attention: null,
  approvals: [],
  ended: null,
  createdAt: 1,
  updatedAt: 2,
  proactive: false,
  why: null,
  ...overrides,
})

const credentialApproval = (standing: boolean, withCard = false): Ticket['approvals'][number] => ({
  id: 'apv_1',
  command: 'GET https://api.linear.app/me',
  reason: '使用凭据「Linear API」访问 api.linear.app 需要你确认',
  risk: 'external',
  createdAt: 1,
  standing,
  credentialUse: true,
  details: {
    object: '凭据「Linear API」',
    action: '代签 GET 请求',
    content: 'GET https://api.linear.app/me',
    attachments: [],
    amount: null,
    rows: [
      { label: '对象', value: '凭据「Linear API」' },
      { label: '动作', value: '代签 GET 请求' },
      { label: '域名', value: 'api.linear.app' },
      { label: '账号', value: 'me@example.com' },
    ],
    truncated: false,
  },
  ...(withCard ? { card: { title: '使用凭据', rows: [], confirm: '确认' } } : {}),
})

describe('credential policy and routing helpers', () => {
  it('defaults every credential kind to ask and normalizes host input', () => {
    expect(defaultCredentialPolicy()).toBe('ask')
    expect(parseHostsInput('API.Linear.app,\n api.linear.app  foo.com\n')).toEqual(['api.linear.app', 'foo.com'])
    expect(parseHostsInput('   ')).toEqual([])
  })

  it('always masks login passwords and uses the server hint for API keys', () => {
    expect(credentialSecretHint({ kind: 'login', secretHint: '••••9f2a' })).toBe('••••••')
    expect(credentialSecretHint({ kind: 'api_key', secretHint: '••••9f2a' })).toBe('••••9f2a')
    expect(credentialSecretHint({ kind: 'api_key', secretHint: '' })).toBe('••••••')
  })

  it('offers only once for source/plugin/mcp targets and both scopes for vault targets', () => {
    expect(credentialRequestGrantOptions(vaultTarget)).toEqual(['once', 'always'])
    expect(credentialRequestGrantOptions({ type: 'source', sourceId: 's', sourceTitle: 'S', fieldKey: 'k', fieldLabel: 'K' })).toEqual(['once'])
    expect(credentialRequestGrantOptions({ type: 'plugin', pluginId: 'p', pluginName: 'P', fieldKey: 'k', fieldLabel: 'K' })).toEqual(['once'])
    expect(credentialRequestGrantOptions({ type: 'mcp', serverName: 'm', slot: 'header', key: 'Authorization' })).toEqual(['once'])
    expect(credentialTargetHosts(vaultTarget)).toEqual(['api.linear.app'])
    expect(credentialTargetHosts({ type: 'mcp', serverName: 'm', slot: 'env', key: 'TOKEN' })).toEqual([])
  })

  it('hides 永久允许 unless a credential approval is explicitly standing', () => {
    expect(credentialApprovalScopes({ credentialUse: true, standing: true })).toEqual(['once', 'always'])
    expect(credentialApprovalScopes({ credentialUse: true })).toEqual(['once'])
    expect(credentialApprovalScopes({ credentialUse: true, standing: undefined })).toEqual(['once'])
    expect(credentialApprovalScopes({ credentialUse: true, standing: false })).toEqual(['once'])
    expect(credentialApprovalScopes({ credentialUse: false, standing: true })).toEqual([])
  })

  it('gates submission by status, canSubmit and admin scopes, and detects 409 conflicts', () => {
    expect(isCredentialRequestSubmittable({ status: 'pending', canSubmit: true })).toBe(true)
    expect(isCredentialRequestSubmittable({ status: 'pending' })).toBe(true)
    expect(isCredentialRequestSubmittable({ status: 'pending', canSubmit: false })).toBe(false)
    expect(isCredentialRequestSubmittable({ status: 'submitted', canSubmit: true })).toBe(false)
    expect(isCredentialRequestSubmittable({ status: 'pending' }, ['admin', 'chat'])).toBe(true)
    expect(isCredentialRequestSubmittable({ status: 'pending' }, [])).toBe(true)
    expect(isCredentialRequestSubmittable({ status: 'pending' }, ['chat', 'tasks:read'])).toBe(false)
    expect(isCredentialRequestSubmittable({ status: 'pending', canSubmit: true }, ['chat'])).toBe(false)
    expect(isConflictError(new ApiError(409, 'conflict', 'already handled'))).toBe(true)
    expect(isConflictError(new ApiError(400, 'invalid', 'bad'))).toBe(false)
    expect(isConflictError(new Error('409'))).toBe(false)
  })

  it('keeps masked MCP values intact when formatting and parsing KEY=VALUE lines', () => {
    const text = formatKeyValueLines({ Authorization: '••••••', 'X-Trace': '1' })
    expect(text).toBe('Authorization=••••••\nX-Trace=1')
    const parsed = parseKeyValueLines(text)
    expect(parsed.Authorization).toBe('••••••')
    expect(isMaskedSecretValue(parsed.Authorization)).toBe(true)
    expect(parsed['X-Trace']).toBe('1')
    expect(parseKeyValueLines('=bad\n\nTOKEN=••••••')).toEqual({ TOKEN: '••••••' })
  })
})

describe('CredentialRequestCard rendering', () => {
  it('shows deterministic facts, a password field and the vault 仅本次 / 永久允许 choice', () => {
    const html = renderToStaticMarkup(wrap(createElement(CredentialRequestCard, { request: request() })))
    expect(html).toContain(tx('用途'))
    expect(html).toContain('访问 Linear 查询项目')
    expect(html).toContain('api.linear.app')
    expect(html).toContain(tx('凭据库'))
    expect(html).toContain('type="password"')
    expect(html).toMatch(/autocomplete="off"/i)
    expect(html).toContain(tx('仅本次'))
    expect(html).toContain(tx('永久允许'))
    expect(html).toContain(tx('永久允许仅限绑定域名，外部写操作与付款仍需确认。'))
    expect(html).toContain(tx('取消'))
  })

  it('renders a read-only admin notice without any form when canSubmit is false', () => {
    const html = renderToStaticMarkup(wrap(createElement(CredentialRequestCard, { request: request({ canSubmit: false }) })))
    expect(html).toContain(tx('请在管理员设备填写此凭据'))
    expect(html).not.toContain('<input')
    expect(html).not.toContain(tx('永久允许'))
    expect(html).not.toContain(tx('取消'))
  })

  it('fails closed for non-admin scopes even when the server omits canSubmit', () => {
    mockConnection.scopes = ['chat', 'tasks:read']
    try {
      const pending = request({ canSubmit: undefined })
      expect(isCredentialRequestSubmittable(pending, mockConnection.scopes)).toBe(false)
      const html = renderToStaticMarkup(wrap(createElement(CredentialRequestCard, { request: pending })))
      expect(html).toContain(tx('请在管理员设备填写此凭据'))
      expect(html).not.toContain('<input')
      expect(html).not.toContain(tx('永久允许'))
      expect(html).not.toContain(tx('取消'))
    } finally {
      mockConnection.scopes = []
    }
  })

  it('explains source / plugin / mcp targets without inventing vault scope options', () => {
    const sourceHtml = renderToStaticMarkup(wrap(createElement(CredentialRequestCard, {
      request: request({ target: { type: 'source', sourceId: 'github', sourceTitle: 'GitHub', fieldKey: 'token', fieldLabel: 'Access Token' } }),
    })))
    expect(sourceHtml).toContain(escHtml(tx('将保存到来源「{0}」的「{1}」。', 'GitHub', 'Access Token')))
    expect(sourceHtml).not.toContain(tx('永久允许'))
    expect(sourceHtml).not.toContain(tx('授权范围'))
    expect(sourceHtml).toContain('type="password"')

    const mcpHtml = renderToStaticMarkup(wrap(createElement(CredentialRequestCard, {
      request: request({ target: { type: 'mcp', serverName: 'notion', slot: 'header', key: 'Authorization' } }),
    })))
    expect(mcpHtml).toContain(escHtml(tx('将保存到 MCP 服务「{0}」的{1} {2}。', 'notion', tx('请求头'), 'Authorization')))
    expect(mcpHtml).not.toContain(tx('永久允许'))
  })

  it('freezes into a read-only summary after submission', () => {
    const html = renderToStaticMarkup(wrap(createElement(CredentialRequestCard, {
      request: request({ status: 'submitted', grantScope: 'always', resolvedSummary: 'Linear API · ••••9f2a · 永久允许' }),
    })))
    expect(html).toContain(tx('已保存'))
    expect(html).toContain('Linear API · ••••9f2a · 永久允许')
    expect(html).toContain(tx('授权范围：{0}', tx('永久允许')))
    expect(html).not.toContain('<input')
  })
})

describe('credential use approval cards and NeedsYou', () => {
  it('shows 仅本次 / 永久允许 / 取消 for standing credential approvals', () => {
    const html = renderToStaticMarkup(wrap(renderApprovalCard(baseTicket({ approvals: [credentialApproval(true, true)] }))))
    expect(html).toContain(tx('凭据使用确认'))
    expect(html).toContain('使用凭据「Linear API」访问 api.linear.app 需要你确认')
    expect(html).toContain('api.linear.app')
    expect(html).toContain('me@example.com')
    expect(html).toContain(tx('仅本次'))
    expect(html).toContain(tx('永久允许'))
    expect(html).toContain(tx('取消'))
  })

  it('never shows 永久允许 when standing is false (external write or spending)', () => {
    const html = renderToStaticMarkup(wrap(renderApprovalCard(baseTicket({ approvals: [credentialApproval(false, true)] }))))
    expect(html).toContain(tx('仅本次'))
    expect(html).toContain(tx('取消'))
    expect(html).not.toContain(tx('永久允许'))
  })

  it('keeps the NeedsYou fallback card consistent with the structured card', () => {
    const qc = new QueryClient()
    const standingHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc },
      createElement(NeedsYou, { t: baseTicket({ approvals: [credentialApproval(true)] }), onAnswer: () => undefined })))
    expect(standingHtml).toContain(tx('凭据使用确认'))
    expect(standingHtml).toContain(tx('仅本次'))
    expect(standingHtml).toContain(tx('永久允许'))
    expect(standingHtml).toContain(tx('取消'))

    const writeHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc },
      createElement(NeedsYou, { t: baseTicket({ approvals: [credentialApproval(false)] }), onAnswer: () => undefined })))
    expect(writeHtml).toContain(tx('仅本次'))
    expect(writeHtml).not.toContain(tx('永久允许'))
  })

  it('deduplicates credential requests by crq_* and lets Chat hide cards it already rendered', () => {
    const pending = request()
    const t = baseTicket({ credentialRequests: [pending, { ...pending }] })
    expect(pendingCredentialRequests(t).map(r => r.id)).toEqual(['crq_1'])
    expect(pendingCredentialRequests(t, new Set(['crq_1']))).toEqual([])
    expect(pendingCredentialRequests(baseTicket({ credentialRequests: [request({ status: 'submitted' })] }))).toEqual([])

    const qc = new QueryClient()
    const visible = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc },
      createElement(NeedsYou, { t, onAnswer: () => undefined })))
    expect(visible).toContain('访问 Linear 查询项目')
    const hidden = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc },
      createElement(NeedsYou, { t, hideCredentialIds: new Set(['crq_1']), onAnswer: () => undefined })))
    expect(hidden).not.toContain('访问 Linear 查询项目')
  })

  it('keeps tickets with pending credential requests in priority even when they also have an ordinary question', () => {
    const withCard = baseTicket({
      id: 'tkt_card',
      stage: 'person/answer',
      attention: { question: '要哪种格式？', options: ['A', 'B'], at: 10 },
      credentialRequests: [request()],
    })
    const deferredWithCard = baseTicket({
      id: 'tkt_card_deferred',
      stage: 'person/answer',
      attention: { question: '颜色？', options: ['红', '蓝'], at: 20 },
      attentionDeferredAt: 1_700_000_000_000,
      credentialRequests: [request()],
    })
    const groups = groupOwnerAsks([withCard, deferredWithCard])
    expect(groups.priority.map(t => t.id)).toEqual(['tkt_card', 'tkt_card_deferred'])
    expect(groups.questions).toEqual([])
    expect(groups.deferred).toEqual([])
  })

  it('preserves credentialUse through the lightweight approvals fallback', () => {
    const tickets = approvalsToTickets([{
      id: 'apv_9', ticketId: 'tkt_9', taskId: 'tkt_9', task: '同步 Linear', tool: 'credential_fetch',
      action: 'GET https://api.linear.app/me', risk: 'external', reason: '使用凭据需要确认', createdAt: 1,
      standing: true, credentialUse: true,
    }])
    expect(tickets[0]!.approvals[0]!.credentialUse).toBe(true)
    expect(tickets[0]!.approvals[0]!.standing).toBe(true)
  })
})
