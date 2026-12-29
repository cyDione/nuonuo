import { describe, expect, it, vi } from 'vitest'
import type { BrowserOpenResult, BrowsersOverview } from './api'
import { BrowserSession, taskBrowserTarget } from './browser-session'

const page = { key: 'local:web_1', url: 'https://example.test/' }
const desktop = { key: 'cloud:work:desktop:root', computerId: 'work', hasDesktop: true }
const task = { key: 'local:tkt_1' }
const handoff = '/browsers/handoff'
const input = '/browsers/input'
const handback = '/browsers/return'

function setup(taskTarget?: BrowserOpenResult) {
  const post = vi.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({ ok: true }))
  const session = new BrowserSession(<T>(path: string, body?: unknown) => post(path, body) as Promise<T>, taskTarget)
  return { session, post }
}

describe('browser preview and explicit takeover', () => {
  it('selects the task tab before a shared cloud desktop, even if the desktop is listed first', () => {
    const overview: BrowsersOverview = {
      available: true,
      computer: { id: 'work', title: 'Cloud', state: 'ready', hasDesktop: true },
      pages: [
        { ...desktop, key: 'cloud:work:desktop:browser', kind: 'cloud', browser: 'desktop', tab: 'browser', url: '', title: '', handoff: false },
        { ...task, kind: 'local', browser: 'local', tab: 'tkt_1', url: '', title: '', hasDesktop: false, handoff: false },
      ],
    }
    expect(taskBrowserTarget('tkt_1', overview).key).toBe(task.key)
    expect(taskBrowserTarget('tkt_2', overview).key).toBe('cloud:work:desktop:browser')
  })

  it.each([page, desktop, { key: 'local:main', url: 'about:blank' }])('preview of $key never controls or returns the page', async target => {
    const { session, post } = setup()
    session.preview(target)
    session.preview(task)
    expect(session.snapshot()).toEqual({ target, mode: 'preview' })
    await session.input({ type: 'reload' })
    await session.input({ type: 'paste', text: 'hello' })
    await session.handBack()
    session.close()
    session.detach()
    expect(session.snapshot()).toBeNull()
    expect(post).not.toHaveBeenCalled()
  })

  it('keeps task preview through StrictMode mount cleanup and does not resume on dismissal', () => {
    const { session, post } = setup(task)
    session.detach()
    expect(session.snapshot()).toEqual({ target: task, mode: 'preview' })
    session.close()
    expect(post).not.toHaveBeenCalled()
  })

  it('allows one explicit takeover and gates input until success, including during return', async () => {
    const { session, post } = setup()
    session.preview(page)
    const pending = session.takeOver()
    expect(session.snapshot()?.mode).toBe('requesting')
    const duplicate = session.takeOver()
    const action = { type: 'click', x: 8, y: 9 } as const
    const earlyInput = session.input(action)
    await Promise.all([pending, duplicate, earlyInput])
    expect(session.snapshot()?.mode).toBe('active')
    await session.input(action)
    session.requestHandBack()
    expect(session.snapshot()).toMatchObject({ mode: 'active', confirmReturn: true })
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }], [input, { key: page.key, mode: 'page', action }]])
    const releasing = session.handBack()
    await session.input(action)
    await session.handBack()
    expect(await releasing).toBe(true)
    session.close()
    expect(post.mock.calls).toEqual([
      [handoff, { key: page.key }],
      [input, { key: page.key, mode: 'page', action }],
      [handback, { key: page.key }],
    ])
  })

  it('supports one-click takeover from the pane and releases only once on close or unmount', async () => {
    const { session, post } = setup()
    const pending = session.takeOver(page)
    await session.takeOver(page)
    await pending
    session.detach()
    session.close()
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }], [handback, { key: page.key }]])
  })

  it('preserves read-only desktop after failure and can retry without reacquiring on navigation', async () => {
    const { session, post } = setup()
    post.mockRejectedValueOnce(new Error('offline'))
    session.preview(desktop)
    await session.takeOver()
    expect(session.snapshot()).toEqual({ target: desktop, mode: 'preview', error: 'offline' })
    await session.input({ type: 'reload' })
    await session.takeOver()
    expect(session.snapshot()?.mode).toBe('active')
    expect(session.snapshot()?.error).toBeUndefined()
    const key = 'cloud:work:desktop:browser'
    post.mockResolvedValueOnce({ ok: true, key })
    const action = { type: 'goto', url: page.url } as const
    await session.input(action)
    expect(session.snapshot()?.target.key).toBe(key)
    session.requestHandBack()
    await session.handBack()
    session.close()
    expect(post.mock.calls).toEqual([
      [handoff, { key: desktop.key }],
      [handoff, { key: desktop.key }],
      [input, { key: desktop.key, mode: 'page', action }],
      [handback, { key }],
    ])
  })

  it('does not return a failed takeover', async () => {
    const { session, post } = setup()
    post.mockResolvedValueOnce({ ok: false })
    await session.takeOver(desktop)
    expect(session.snapshot()?.mode).toBe('preview')
    session.close()
    expect(post.mock.calls).toEqual([[handoff, { key: desktop.key }]])
  })

  it('releases a late ad-hoc success after unmount without reopening the page', async () => {
    const { session, post } = setup()
    const pending = session.takeOver(page)
    session.detach()
    await pending
    expect(session.snapshot()).toBeNull()
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }], [handback, { key: page.key }]])
  })

  it('never wakes a task on close or late success, but supports explicit return and retry', async () => {
    const { session, post } = setup(task)
    const pending = session.takeOver()
    session.detach()
    await pending
    expect(session.snapshot()).toBeNull()
    expect(post.mock.calls).toEqual([[handoff, { key: task.key }]])
    const reopened = setup(task)
    await reopened.session.takeOver()
    reopened.post.mockRejectedValueOnce(new Error('offline'))
    reopened.session.requestHandBack()
    expect(await reopened.session.handBack()).toBe(false)
    expect(reopened.session.snapshot()).toMatchObject({ mode: 'active', error: 'offline' })
    reopened.session.requestHandBack()
    expect(await reopened.session.handBack()).toBe(true)
    reopened.session.close()
    expect(reopened.post.mock.calls).toEqual([
      [handoff, { key: task.key }],
      [handback, { key: task.key }],
      [handback, { key: task.key }],
    ])
  })

  it('requires the form-residue reminder before hand-back and keeps the takeover active on failure', async () => {
    const { session, post } = setup()
    session.preview(page)
    await session.takeOver()
    expect(session.snapshot()?.mode).toBe('active')
    expect(await session.handBack()).toBe(false)
    expect(session.snapshot()?.mode).toBe('active')
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }]])

    session.requestHandBack()
    expect(session.snapshot()).toMatchObject({ mode: 'active', confirmReturn: true })
    session.cancelHandBack()
    expect(session.snapshot()).toMatchObject({ target: { key: page.key, url: page.url }, mode: 'active' })
    expect(session.snapshot()?.confirmReturn).toBeUndefined()
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }]])

    post.mockRejectedValueOnce(new Error('network down'))
    session.requestHandBack()
    expect(await session.handBack()).toBe(false)
    expect(session.snapshot()).toMatchObject({ target: { key: page.key, url: page.url }, mode: 'active', confirmReturn: false, error: 'network down' })

    session.requestHandBack()
    expect(await session.handBack()).toBe(true)
    expect(session.snapshot()?.mode).toBe('returning')
    session.close()
    expect(post.mock.calls).toEqual([
      [handoff, { key: page.key }],
      [handback, { key: page.key }],
      [handback, { key: page.key }],
    ])
  })

  it('re-entering a preview of a handed-off target stays read-only and never clears the server lock', async () => {
    const handedOff = { ...page, handoff: true }
    const { session, post } = setup()
    session.preview(handedOff)
    expect(session.snapshot()).toEqual({ target: handedOff, mode: 'preview' })
    await session.input({ type: 'click', x: 1, y: 2 })
    await session.handBack()
    session.detach()
    session.close()
    expect(post).not.toHaveBeenCalled()
  })

  it('does not send a duplicate handoff or return while a request is in flight', async () => {
    const { session, post } = setup()
    let resolveHandoff!: (value: unknown) => void
    post.mockImplementationOnce(() => new Promise(resolve => { resolveHandoff = resolve }))
    session.preview(page)
    const first = session.takeOver()
    await session.takeOver()
    await session.takeOver(page)
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }]])
    resolveHandoff({ ok: true, url: page.url, title: 't' })
    await first
    expect(session.snapshot()?.mode).toBe('active')

    let resolveReturn!: (value: unknown) => void
    post.mockImplementationOnce(() => new Promise(resolve => { resolveReturn = resolve }))
    session.requestHandBack()
    const returning = session.handBack()
    session.requestHandBack()
    expect(await session.handBack()).toBe(false)
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }], [handback, { key: page.key }]])
    resolveReturn({ ok: true })
    expect(await returning).toBe(true)
  })

  it('closes preview with zero requests but routes active X/Escape/backdrop dismiss through the residue reminder', async () => {
    const previewSetup = setup()
    previewSetup.session.preview(page)
    expect(previewSetup.session.requestDismiss()).toBe('close')
    previewSetup.session.close()
    expect(previewSetup.post).not.toHaveBeenCalled()

    const { session, post } = setup()
    session.preview(page)
    await session.takeOver()
    expect(session.snapshot()?.mode).toBe('active')
    expect(session.requestDismiss()).toBe('remind')
    expect(session.snapshot()).toMatchObject({ mode: 'active', confirmReturn: true })
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }]])
    // Repeated X / Escape / backdrop keeps the reminder open and never returns silently.
    expect(session.requestDismiss()).toBe('remind')
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }]])
    session.cancelHandBack()
    expect(session.snapshot()?.mode).toBe('active')
    expect(session.requestDismiss()).toBe('remind')
    expect(await session.handBack()).toBe(true)
    session.close()
    expect(post.mock.calls).toEqual([[handoff, { key: page.key }], [handback, { key: page.key }]])

    const taskSetup = setup(task)
    await taskSetup.session.takeOver()
    expect(taskSetup.session.requestDismiss()).toBe('remind')
    expect(taskSetup.session.snapshot()).toMatchObject({ mode: 'active', confirmReturn: true })
    expect(taskSetup.post.mock.calls).toEqual([[handoff, { key: task.key }]])
  })
})
