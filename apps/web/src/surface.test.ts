import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { tx } from './i18n'
import { detectSensitiveSurface, SurfaceView, type NuonuoSurface } from './surface'

const wrap = (node: ReactNode) => createElement(QueryClientProvider, { client: new QueryClient() }, node)

const sensitiveSurface = (overrides: Partial<NuonuoSurface> = {}): NuonuoSurface => ({
  version: '1.0',
  surfaceId: 'srf_web_sensitive',
  catalogId: 'https://nuonuo.ai/catalogs/core/v1/catalog.json',
  root: 'root',
  interactive: true,
  status: 'pending',
  components: [
    { id: 'root', component: 'Card', title: '连接 Linear', children: ['username', 'apiKey', 'actions'] },
    { id: 'username', component: 'TextField', bind: '@username', label: '用户名' },
    { id: 'apiKey', component: 'TextField', bind: '@apiKey', label: 'API Key' },
    { id: 'actions', component: 'ActionBar', actions: [{ id: 'save', label: '保存', style: 'primary' }] },
  ],
  dataModel: { username: 'alice', apiKey: 'sk-synth-9999' },
  ...overrides,
})

const plainSurface = (overrides: Partial<NuonuoSurface> = {}): NuonuoSurface => ({
  version: '1.0',
  surfaceId: 'srf_web_plain',
  catalogId: 'https://nuonuo.ai/catalogs/core/v1/catalog.json',
  root: 'root',
  interactive: true,
  status: 'pending',
  components: [
    { id: 'root', component: 'Card', title: '备注 @{note}', children: ['note', 'actions'] },
    { id: 'note', component: 'TextField', bind: '@note', label: '备注' },
    { id: 'actions', component: 'ActionBar', actions: [{ id: 'ok', label: '提交', style: 'primary' }] },
  ],
  dataModel: { note: '' },
  ...overrides,
})

describe('SurfaceView secret boundary & completion folding', () => {
  it('mirrors sensitive-field detection and blocks sensitive pending forms with a real credential settings entry', () => {
    expect(detectSensitiveSurface(sensitiveSurface()).sensitiveBinds).toEqual(['@apiKey'])
    const html = renderToStaticMarkup(wrap(createElement(SurfaceView, { surface: sensitiveSurface() })))
    expect(html).not.toContain('<input')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('sk-synth-9999')
    expect(html).toContain(tx('普通表单不能填写密码、API Key 或令牌。'))
    expect(html).toContain('#/settings/credentials')
    expect(html).not.toContain(tx('保存'))
  })

  it('shows an honest hidden/not-stored notice for historical sensitive submitted surfaces and never claims saved', () => {
    const html = renderToStaticMarkup(wrap(createElement(SurfaceView, {
      surface: sensitiveSurface({
        status: 'submitted',
        resolution: {
          actionId: 'save', label: '保存',
          values: { '@username': 'alice', '@apiKey': 'sk-synth-9999' },
          summary: '提交（用户名: alice · API Key: sk-synth-9999）', at: 1,
        },
      }),
    })))
    expect(html).not.toContain('sk-synth-9999')
    expect(html).not.toContain('<input')
    expect(html).toContain(tx('此旧表单包含敏感字段，内容已隐藏且未存入凭据库；请在「设置 → 凭据」中重新配置。'))
    expect(html).not.toContain(tx('已安全保存'))
    expect(html).toContain('#/settings/credentials')
  })

  it('keeps ordinary pending TextField inputs usable and folds them after submission without leaking the text or dynamic title', () => {
    const pending = renderToStaticMarkup(wrap(createElement(SurfaceView, { surface: plainSurface() })))
    expect(pending).toContain('<input')
    expect(pending).toContain(tx('提交'))

    const submitted = renderToStaticMarkup(wrap(createElement(SurfaceView, {
      surface: plainSurface({
        status: 'submitted',
        dataModel: { note: 'plain private remark' },
        resolution: { actionId: 'ok', label: '提交', values: { '@note': 'plain private remark' }, summary: '提交', at: 1 },
      }),
    })))
    expect(submitted).not.toContain('<input')
    expect(submitted).not.toContain('<textarea')
    expect(submitted).not.toContain('plain private remark')
    expect(submitted.match(new RegExp(tx('已提交'), 'g'))?.length).toBe(1)
    expect(submitted).not.toContain('备注 plain private remark')
  })

  it('treats a secret summary with a generic @value bind as sensitive and redacts it from display', () => {
    const surface = sensitiveSurface({
      status: 'submitted',
      components: [
        { id: 'root', component: 'Card', title: '配置', children: ['username', 'value', 'actions'] },
        { id: 'username', component: 'TextField', bind: '@username', label: '用户名' },
        { id: 'value', component: 'TextField', bind: '@value', placeholder: '请输入' },
        { id: 'actions', component: 'ActionBar', actions: [{ id: 'save', label: '保存', style: 'primary' }] },
      ],
      dataModel: { username: 'alice', value: 'sk-synth-9999' },
      resolution: {
        actionId: 'save', label: '保存',
        values: { '@username': 'alice', '@value': 'sk-synth-9999' },
        summary: '提交（用户名: alice · API Key: sk-synth-9999）', at: 1,
      },
    })
    expect(detectSensitiveSurface(surface).hasSensitiveInput).toBe(true)
    const html = renderToStaticMarkup(wrap(createElement(SurfaceView, { surface })))
    expect(html).not.toContain('sk-synth-9999')
    expect(html).not.toContain('<input')
    expect(html).toContain(tx('此旧表单包含敏感字段，内容已隐藏且未存入凭据库；请在「设置 → 凭据」中重新配置。'))
  })
})
