import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from './App'
import { api, type Health } from './api'
import * as connection from './connection'
import { tx } from './i18n'
import { ErrorBoundary } from './ui'

afterEach(async () => {
  await connection.disconnectCurrent(false)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps the current shell through a failed health poll and refresh until the session is rejected', async () => {
  vi.stubGlobal('location', new URL('https://example.test/#/quick'))
  vi.stubGlobal('BroadcastChannel', undefined)
  // Supply the store snapshot for server rendering and stop at the lazy page boundaries.
  vi.spyOn(connection, 'useConnection').mockImplementation(connection.getConnection)
  vi.spyOn(ErrorBoundary.prototype, 'render').mockImplementation(function (this: ErrorBoundary) {
    return this.props.resetKey
  })
  // Each static render remounts App. Preserve the query result as a mounted tab would.
  const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } })
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(App)))
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const bundle = (version: number, sessionId = 'session') => Response.json({
    accessToken: `access-${version}`, expiresAt: Date.now() + 900_000,
    session: { id: sessionId }, device: { id: 'device', scopes: ['chat'] },
  })
  fetch.mockResolvedValueOnce(bundle(1))
  await connection.refreshSession()
  const profile = connection.getConnection().activeProfileId
  expect(render()).toContain(tx('正在连接服务…'))
  const queryKey = client.getQueryCache().find({ queryKey: ['health'], exact: false })!.queryKey
  const poll = () => client.fetchQuery({ queryKey, queryFn: () => api.get<Health>('/health') })

  fetch.mockRejectedValueOnce(new TypeError('offline'))
  await expect(poll()).rejects.toThrow('offline')
  expect(render()).toContain(tx('重试连接'))
  fetch.mockResolvedValueOnce(Response.json({ ok: true }))
  await poll()
  expect(render()).toBe('quick')

  fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
  await expect(poll()).rejects.toMatchObject({ status: 401 })
  expect(connection.getConnection()).toMatchObject({ status: 'ready', networkError: 'HTTP 503' })
  expect(render()).toBe('quick')

  fetch.mockResolvedValueOnce(bundle(2))
  await connection.refreshSession(undefined, { staleToken: 'access-1' })
  expect(connection.getConnection().networkError).toBeNull()
  expect(render()).toBe('quick')
  fetch.mockRejectedValueOnce(new TypeError('offline'))
  await expect(poll()).rejects.toThrow('offline')
  expect(render()).toBe('quick')

  fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  await expect(poll()).rejects.toMatchObject({ status: 401 })
  expect(render()).toBe('connect')

  // Even if the previous result remains cached, a new session on the same profile must verify itself.
  fetch.mockResolvedValueOnce(bundle(3, 'new-session'))
  await connection.refreshSession()
  expect(connection.getConnection()).toMatchObject({ activeProfileId: profile, sessionId: 'new-session' })
  expect(client.getQueryData(queryKey)).toEqual({ ok: true })
  expect(render()).toContain(tx('正在连接服务…'))
})
