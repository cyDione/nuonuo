import { openStore, type Store } from '@nuonuo/db'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Blobs } from './blobs'
import { assertBrowserUrl, BrowserManager, findBrowser } from './browser'

const PAGE = `<!doctype html><html><head><title>登录测试</title></head><body>
<h1>欢迎</h1><form onsubmit="event.preventDefault(); document.getElementById('out').textContent = '你好，' + document.getElementById('name').value">
<input id="name" placeholder="名字"><button type="submit">提交</button></form><p id="out"></p>
<a href="/other">另一页</a></body></html>`

let server: Server
let base = ''
let store: Store
const available = await findBrowser()

beforeAll(async () => {
  server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(req.url === '/other' ? '<title>另一页</title><p>第二页</p>' : PAGE))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  store = openStore(':memory:')
})
afterAll(() => { server?.close(); store?.close() })

describe('browser URL safety', () => {
  it('allows only http(s) URLs and never cloud metadata or, when restricted, loopback/private hosts', () => {
    expect(() => assertBrowserUrl('file:///etc/passwd')).toThrow(/只支持 http\/https/)
    expect(() => assertBrowserUrl('javascript:alert(1)')).toThrow(/只支持 http\/https/)
    expect(() => assertBrowserUrl('http://169.254.169.254/latest/meta-data')).toThrow(/云元数据/)
    expect(() => assertBrowserUrl('http://127.0.0.1:3000', true)).toThrow(/回环或内网/)
    expect(() => assertBrowserUrl('http://localhost:3000', true)).toThrow(/回环或内网/)
    expect(assertBrowserUrl('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000/')
  })
  it('refuses browser_open before launching a browser when the task disables it', async () => {
    const browser = new BrowserManager(mkdtempSync(join(tmpdir(), 'sa-profile-')))
    const tools = browser.tools('tkt_off', mkdtempSync(join(tmpdir(), 'sa-ws-')), new Blobs(store), () => {}, { disabledReason: '静默任务不能使用浏览器' })
    await expect((tools.browser_open as any).execute({ url: 'http://127.0.0.1:1/' }, {})).rejects.toThrow(/静默任务/)
    await browser.close()
  })
})

describe.skipIf(!available)('BrowserManager', () => {  it('opens, reads, types, clicks and screenshots; the owner can drive the same page during a handoff', async () => {
    const browser = new BrowserManager(mkdtempSync(join(tmpdir(), 'sa-profile-')))
    const workspace = mkdtempSync(join(tmpdir(), 'sa-ws-'))
    let handoff = ''
    const tools = browser.tools('tkt_a', workspace, new Blobs(store), reason => { handoff = reason })
    const run = (t: any, input: any) => t.execute(input, { toolCallId: 'x', messages: [] })
    try {
      const opened: string = await run(tools.browser_open, { url: base })
      expect(opened).toContain('页面：登录测试')
      const input = /\[(e\d+)\] input "名字"/.exec(opened)![1]
      const typed: string = await run(tools.browser_type, { ref: input, text: '小明', submit: true })
      expect(typed).toContain('你好，小明')
      const link = /\[(e\d+)\] a "另一页"/.exec(typed)![1]
      expect(await run(tools.browser_click, { ref: link })).toContain('第二页')
      expect(await run(tools.browser_screenshot, { name: 'check' })).toContain('check.png')
      expect(readdirSync(join(workspace, 'screenshots'))).toEqual(['check.png'])

      await run(tools.request_handoff, { reason: '请登录' })
      expect(handoff).toBe('请登录')
      browser.handoffs.add('tkt_a')
      expect(await browser.listPages()).toEqual([expect.objectContaining({ id: 'tkt_a', title: '另一页', handoff: true })])
      await expect(run(tools.browser_open, { url: base })).rejects.toThrow(/主人正在操作/)
      // The owner drives the page: navigate, click, scroll, reload.
      await browser.input('tkt_a', { type: 'goto', url: base })
      await browser.input('tkt_a', { type: 'click', x: 60, y: 90, button: 'left', double: true })
      await browser.input('tkt_a', { type: 'drag', fromX: 20, fromY: 20, toX: 80, toY: 80 })
      await browser.input('tkt_a', { type: 'scroll', dy: 120, dx: 0 })
      expect(await browser.input('tkt_a', { type: 'reload' })).toMatchObject({ title: '登录测试' })
      const png = await browser.screenshot('tkt_a')
      expect(png.subarray(1, 4).toString()).toBe('PNG')
      browser.handoffs.delete('tkt_a')
      expect(await browser.listPages()).toEqual([expect.objectContaining({ id: 'tkt_a', title: '登录测试', handoff: false })])
      expect(await browser.snapshot('tkt_a')).toContain('登录测试')
      await browser.closePage('tkt_a')
      expect(await browser.listPages()).toEqual([])

      // Owner-activated blank page stays visible in listPages even when handoff is false, until closed
      await browser.page('main')
      expect(await browser.listPages()).toEqual([])
      browser.markOwnerPage('main')
      expect(await browser.listPages()).toEqual([expect.objectContaining({ id: 'main', url: 'about:blank', handoff: false })])
      await browser.closePage('main')
      expect(await browser.listPages()).toEqual([])
    } finally {
      await browser.close()
    }
  }, 60_000)
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fakePage(overrides: Record<string, any> = {}) {
  return {
    isClosed: () => false,
    url: () => 'https://secret.example/login',
    title: async () => '秘密页面',
    evaluate: async () => ({ title: '秘密页面', url: 'https://secret.example/login', items: ['[e1] input "密码"'], text: '密码：hunter2 验证码：123456' }),
    screenshot: async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    goto: async () => {},
    waitForLoadState: async () => {},
    locator: () => ({ first: () => ({ innerText: async () => '登录', getAttribute: async () => 'password' }) }),
    click: async () => {},
    fill: async () => {},
    press: async () => {},
    ...overrides,
  }
}

const runTool = (t: any, input: any) => t.execute(input, { toolCallId: 'x', messages: [] })
const blobCount = () => (store.sqlite.prepare('select count(*) as n from blobs').get() as { n: number }).n

describe('BrowserManager handoff isolation (fake page)', () => {
  it('keeps preview read-only, blocks every model tool while handed off, and leaves other tabs usable', async () => {
    const browser = new BrowserManager(mkdtempSync(join(tmpdir(), 'sa-profile-')))
    const workspace = mkdtempSync(join(tmpdir(), 'sa-ws-'))
    const page = fakePage()
    ;(browser as any).pages.set('tkt_guard', page)
    ;(browser as any).pages.set('tkt_other', fakePage())
    const tools = browser.tools('tkt_guard', workspace, new Blobs(store), () => {})
    const otherTools = browser.tools('tkt_other', mkdtempSync(join(tmpdir(), 'sa-ws-')), new Blobs(store), () => {})
    try {
      expect(browser.handoffs.has('tkt_guard')).toBe(false)
      expect(await runTool(tools.browser_open, { url: 'https://secret.example/login' })).toContain('秘密页面')
      expect(browser.handoffs.has('tkt_guard')).toBe(false)
      expect(await runTool(tools.browser_snapshot, {})).toContain('密码：hunter2')
      expect(await runTool(tools.browser_screenshot, { name: 'before' })).toContain('before.png')
      expect(browser.steps('tkt_guard').length).toBe(1)

      const blobsBefore = blobCount()
      const stepsBefore = browser.steps('tkt_guard').length
      browser.handoffs.add('tkt_guard')
      await expect(runTool(tools.browser_open, { url: 'https://secret.example/login' })).rejects.toThrow(/主人正在操作/)
      await expect(runTool(tools.browser_snapshot, {})).rejects.toThrow(/主人正在操作/)
      await expect(runTool(tools.browser_click, { ref: 'e1' })).rejects.toThrow(/主人正在操作/)
      await expect(runTool(tools.browser_type, { ref: 'e1', text: 'x' })).rejects.toThrow(/主人正在操作/)
      await expect(runTool(tools.browser_screenshot, { name: 'leak' })).rejects.toThrow(/主人正在操作/)
      expect(readdirSync(join(workspace, 'screenshots'))).toEqual(['before.png'])
      expect(blobCount()).toBe(blobsBefore)
      expect(browser.steps('tkt_guard').length).toBe(stepsBefore)

      expect(await runTool(otherTools.browser_snapshot, {})).toContain('秘密页面')
      browser.handoffs.delete('tkt_guard')
      expect(await runTool(tools.browser_snapshot, {})).toContain('秘密页面')
    } finally {
      await browser.close()
    }
  })

  it('discards in-flight snapshot/screenshot/open/click results when a handoff starts or ends mid-flight', async () => {
    const browser = new BrowserManager(mkdtempSync(join(tmpdir(), 'sa-profile-')))
    try {
      const workspace = mkdtempSync(join(tmpdir(), 'sa-ws-'))
      const snapGate = deferred<any>()
      const shotGate = deferred<Buffer>()
      const gotoGate = deferred<void>()
      const clickGate = deferred<void>()
      const page = fakePage({
        evaluate: () => snapGate.promise,
        screenshot: () => shotGate.promise,
        goto: () => gotoGate.promise,
        click: () => clickGate.promise,
      })
      ;(browser as any).pages.set('tkt_inflight', page)
      const tools = browser.tools('tkt_inflight', workspace, new Blobs(store), () => {})
      const blobsBefore = blobCount()

      const snapshot = runTool(tools.browser_snapshot, {})
      browser.handoffs.add('tkt_inflight')
      snapGate.resolve({ title: '秘密页面', url: 'https://secret.example/login', items: [], text: '密码：hunter2' })
      await expect(snapshot).rejects.toThrow(/主人正在操作/)
      expect(blobCount()).toBe(blobsBefore)

      // Entering and leaving a handoff mid-flight still advances the epoch and discards the result.
      const snapGate2 = deferred<any>()
      page.evaluate = () => snapGate2.promise
      browser.handoffs.delete('tkt_inflight')
      const snapshot2 = runTool(tools.browser_snapshot, {})
      browser.handoffs.add('tkt_inflight')
      browser.handoffs.delete('tkt_inflight')
      snapGate2.resolve({ title: '秘密页面', url: 'https://secret.example/login', items: [], text: '密码：hunter2' })
      await expect(snapshot2).rejects.toThrow(/主人正在操作/)
      expect(blobCount()).toBe(blobsBefore)

      const shot = runTool(tools.browser_screenshot, { name: 'leak' })
      browser.handoffs.add('tkt_inflight')
      shotGate.resolve(Buffer.from([137, 80, 78, 71]))
      await expect(shot).rejects.toThrow(/主人正在操作/)
      expect(existsSync(join(workspace, 'screenshots'))).toBe(false)

      browser.handoffs.delete('tkt_inflight')
      const opened = runTool(tools.browser_open, { url: 'https://secret.example/login' })
      browser.handoffs.add('tkt_inflight')
      gotoGate.resolve()
      await expect(opened).rejects.toThrow(/主人正在操作/)
      expect(browser.steps('tkt_inflight')).toEqual([])

      browser.handoffs.delete('tkt_inflight')
      const clicked = runTool(tools.browser_click, { ref: 'e1' })
      browser.handoffs.add('tkt_inflight')
      clickGate.resolve()
      await expect(clicked).rejects.toThrow(/主人正在操作/)
      expect(browser.steps('tkt_inflight')).toEqual([])
      expect(blobCount()).toBe(blobsBefore)
    } finally {
      await browser.close()
    }
  })

  it('blocks in-flight click/type side effects before they touch the page once a handoff starts', async () => {
    const browser = new BrowserManager(mkdtempSync(join(tmpdir(), 'sa-profile-')))
    try {
      let clicks = 0
      let fills = 0
      const labelGate = deferred<string>()
      const attrGate = deferred<string | null>()
      const page = fakePage({
        click: async () => { clicks++ },
        fill: async () => { fills++ },
        locator: () => ({ first: () => ({ innerText: () => labelGate.promise, getAttribute: () => attrGate.promise }) }),
      })
      ;(browser as any).pages.set('tkt_side', page)
      const tools = browser.tools('tkt_side', mkdtempSync(join(tmpdir(), 'sa-ws-')), new Blobs(store), () => {})

      const click = runTool(tools.browser_click, { ref: 'e1' })
      await new Promise(r => setTimeout(r, 0))
      browser.handoffs.add('tkt_side')
      labelGate.resolve('登录')
      await expect(click).rejects.toThrow(/主人正在操作/)
      expect(clicks).toBe(0)

      browser.handoffs.delete('tkt_side')
      const type = runTool(tools.browser_type, { ref: 'e1', text: 'secret' })
      await new Promise(r => setTimeout(r, 0))
      browser.handoffs.add('tkt_side')
      attrGate.resolve('password')
      await expect(type).rejects.toThrow(/主人正在操作/)
      expect(fills).toBe(0)
    } finally {
      await browser.close()
    }
  })

  it('keeps the handoff lock on unexpected page/context close, advances the epoch, and recovers only after explicit return', async () => {
    const browser = new BrowserManager(mkdtempSync(join(tmpdir(), 'sa-profile-')))
    try {
      let closed = false
      const page = fakePage({ isClosed: () => closed })
      ;(browser as any).pages.set('tkt_n3', page)
      const tools = browser.tools('tkt_n3', mkdtempSync(join(tmpdir(), 'sa-ws-')), new Blobs(store), () => {})

      // Unexpected page close while handed off: lock stays, model stays blocked.
      browser.handoffs.add('tkt_n3')
      closed = true
      expect(await browser.listPages()).toEqual([])
      expect(browser.handoffs.has('tkt_n3')).toBe(true)
      await expect(runTool(tools.browser_snapshot, {})).rejects.toThrow(/主人正在操作/)

      // In-flight snapshot is discarded when the page closes unexpectedly (epoch advances).
      browser.handoffs.delete('tkt_n3')
      const evalGate = deferred<any>()
      let closed2 = false
      ;(browser as any).pages.set('tkt_n3', fakePage({ isClosed: () => closed2, evaluate: () => evalGate.promise }))
      const inflight = runTool(tools.browser_snapshot, {})
      await new Promise(r => setTimeout(r, 0))
      closed2 = true
      await browser.listPages()
      evalGate.resolve({ title: '秘密页面', url: 'https://secret.example/login', items: [], text: '密码：hunter2' })
      await expect(inflight).rejects.toThrow(/主人正在操作/)

      // Unexpected BrowserContext close while handed off: epoch advances, lock stays, model stays blocked.
      browser.handoffs.add('tkt_n3')
      ;(browser as any).pages.set('tkt_n3', fakePage())
      const epochBefore = browser.handoffEpoch('tkt_n3')
      ;(browser as any).onContextClosed()
      expect(browser.handoffEpoch('tkt_n3')).toBe(epochBefore + 1)
      expect(browser.handoffs.has('tkt_n3')).toBe(true)
      expect(browser.hasPage('tkt_n3')).toBe(false)
      await expect(runTool(tools.browser_snapshot, {})).rejects.toThrow(/主人正在操作/)

      // Only an explicit owner return clears the lock and lets the model use a fresh page again.
      browser.handoffs.delete('tkt_n3')
      ;(browser as any).pages.set('tkt_n3', fakePage())
      expect(await runTool(tools.browser_snapshot, {})).toContain('秘密页面')
    } finally {
      await browser.close()
    }
  })
})
