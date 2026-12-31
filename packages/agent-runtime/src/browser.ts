/**
 * The agent's browser (Grok Bot's "agent with a computer", on the owner's own machine): one persistent Chromium profile,
 * so a site the owner logged into once stays logged in for every task; one page per task.
 *
 * Handoff: when a page needs the owner (login, 2FA, captcha, payment), the worker asks, and the owner operates the same page
 * from the web UI — a live screenshot they click and type into — then hands it back. That works on a headless machine and
 * from a phone alike.
 */
import { tool } from 'ai'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { Blobs } from './blobs'
import { isMetadataHost, isPrivateHost } from './tools/web'

type Context = import('playwright-core').BrowserContext
type Page = import('playwright-core').Page

const CANDIDATES = [
  '/opt/pw-browsers/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
]

export async function findBrowser(): Promise<string | undefined> {
  if (process.env.NUONUO_BROWSER) return process.env.NUONUO_BROWSER
  try {
    const { chromium } = await import('playwright-core')
    const bundled = chromium.executablePath()
    if (bundled && existsSync(bundled)) return bundled
  } catch { /* not installed for this version */ }
  return CANDIDATES.find(p => existsSync(p))
}

/** Marks visible interactive elements with refs and returns a compact text view of the page. */
export const SNAPSHOT_SCRIPT = `(() => {
  const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' }
  const nodes = [...document.querySelectorAll('a[href], button, input, select, textarea, [role=button], [role=link], [role=checkbox], [contenteditable=true]')].filter(visible)
  let n = 0
  const items = nodes.slice(0, 200).map(el => {
    const ref = 'e' + (++n)
    el.setAttribute('data-sa-ref', ref)
    const tag = el.tagName.toLowerCase()
    const type = el.getAttribute('type')
    const isPassword = tag === 'input' && (type || '').toLowerCase() === 'password'
    const labelSource = isPassword
      ? (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '')
      : (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '')
    const label = labelSource.trim().replace(/\\s+/g, ' ').slice(0, 80)
    const filled = isPassword && el.value ? ' [已填写]' : ''
    const extra = tag === 'a' ? ' -> ' + (el.getAttribute('href') || '').slice(0, 100) : ''
    return '[' + ref + '] ' + tag + (type ? '[' + type + ']' : '') + ' "' + label + '"' + filled + extra
  })
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim()
  return { title: document.title, url: location.href, items, text }
})()`

export type BrowserInputAction =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; double?: boolean }
  | { type: 'drag'; fromX: number; fromY: number; toX: number; toY: number }
  | { type: 'type'; text: string }
  | { type: 'paste'; text: string }
  | { type: 'key'; key: string }
  | { type: 'goto'; url: string }
  | { type: 'scroll'; dy: number; dx?: number }
  | { type: 'reload' }

/** Only http(s) URLs may be opened in the browser: never file://, javascript: or other local schemes. */
export function assertBrowserUrl(url: string, restricted = false): string {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error('只支持 http/https 地址') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('只支持 http/https 地址')
  if (isMetadataHost(parsed.hostname)) throw new Error('禁止访问云元数据地址')
  if (restricted && isPrivateHost(parsed.hostname)) throw new Error('此任务不允许访问回环或内网地址')
  return parsed.href
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1'])

/** Removes a secret (and its URL/JSON escaped forms) from error text before it leaves the host. */
function redactSecret(text: string, secret: string): string {
  let out = String(text ?? '')
  if (!secret) return out
  const variants = new Set<string>([secret])
  try { variants.add(encodeURIComponent(secret)) } catch { /* ignore */ }
  try { variants.add(JSON.stringify(secret).slice(1, -1)) } catch { /* ignore */ }
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (variant) out = out.split(variant).join('[REDACTED_CREDENTIAL]')
  }
  return out
}

/** Validates the page a credential may be filled into: exact bound host, https (loopback http only), never metadata. */
export function assertCredentialPageUrl(url: string, allowedHosts: readonly string[], restricted = false): URL {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error('当前页面地址无效') }
  if (isMetadataHost(parsed.hostname)) throw new Error('禁止访问云元数据地址')
  if (restricted && isPrivateHost(parsed.hostname)) throw new Error('此任务不允许访问回环或内网地址')
  const host = parsed.hostname.toLowerCase()
  const allowed = new Set(allowedHosts.map(h => h.trim().toLowerCase()).filter(Boolean))
  if (!allowed.has(host)) throw new Error(`当前页面域名 ${host} 不在凭据绑定的域名内`)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(host))) {
    throw new Error('凭据只能填入 https 页面（或显式绑定的本机地址）')
  }
  return parsed
}

export interface BrowserToolOptions {
  /** Block loopback/private targets (tainted, external, proactive, sandbox network none). */
  restricted?: boolean
  /** When set, browser_open is refused with this message (silent proactive / network-isolated tasks). */
  disabledReason?: string
}

/** Pages the owner is operating right now, with a monotonic epoch per page so in-flight results can be discarded. */
class HandoffSet extends Set<string> {
  private epochs = new Map<string, number>()

  add(value: string): this {
    if (!this.has(value)) {
      super.add(value)
      this.bump(value)
    }
    return this
  }

  delete(value: string): boolean {
    const had = super.delete(value)
    if (had) this.bump(value)
    return had
  }

  clear(): void {
    for (const value of [...this]) {
      super.delete(value)
      this.bump(value)
    }
  }

  /** Advances the generation without changing membership (e.g. an unexpected page/context close). */
  advance(value: string): void {
    this.bump(value)
  }

  epochOf(value: string): number {
    return this.epochs.get(value) ?? 0
  }

  private bump(value: string): void {
    this.epochs.set(value, this.epochOf(value) + 1)
  }
}

export class BrowserManager {
  private context?: Promise<Context>
  private pages = new Map<string, Page>()
  /** Tasks whose page the owner is operating right now. */
  readonly handoffs = new HandoffSet()
  /** Pages explicitly opened/activated by the owner (kept in listPages even at about:blank until closed). */
  readonly ownerPages = new Set<string>()
  /** What each task did in its tab, with a small picture after each step (活动 shows them). Last 30 per task. */
  private stepLog = new Map<string, { at: number; action: string; url: string; title: string; shot?: Buffer }[]>()

  constructor(private profileDir: string, private executablePath?: () => Promise<string | undefined>) {}

  markOwnerPage(id: string): void {
    this.ownerPages.add(id)
  }

  /** Monotonic per-page handoff generation; both entering and leaving a handoff advance it. */
  handoffEpoch(ticketId: string): number {
    return this.handoffs.epochOf(ticketId)
  }

  private assertNoHandoff(ticketId: string, epoch: number): void {
    if (this.handoffs.has(ticketId) || this.handoffs.epochOf(ticketId) !== epoch) {
      throw new Error('主人正在操作这个页面，等交还后再继续')
    }
  }

  private async ctx(): Promise<Context> {
    if (!this.context) {
      this.context = (async () => {
        const { chromium } = await import('playwright-core')
        const executablePath = await (this.executablePath ?? findBrowser)()
        if (!executablePath) throw new Error('找不到可用的 Chromium/Chrome。安装 Google Chrome，或设置 NUONUO_BROWSER 指向浏览器可执行文件')
        mkdirSync(this.profileDir, { recursive: true })
        const context = await chromium.launchPersistentContext(this.profileDir, {
          executablePath, headless: true, viewport: { width: 1280, height: 800 }, locale: 'zh-CN',
          args: ['--no-first-run', '--no-default-browser-check'],
        })
        context.on('close', () => this.onContextClosed())
        return context
      })()
      this.context.catch(() => { this.context = undefined })
    }
    return this.context
  }

  /** Unexpected browser context close: retire in-flight work, but keep an active owner handoff lock until explicit return/close. */
  private onContextClosed(): void {
    const ids = new Set([...this.pages.keys(), ...this.handoffs])
    for (const id of ids) this.handoffs.advance(id)
    this.context = undefined
    this.pages.clear()
    this.ownerPages.clear()
  }

  async page(ticketId: string): Promise<Page> {
    const existing = this.pages.get(ticketId)
    if (existing && !existing.isClosed()) return existing
    const page = await (await this.ctx()).newPage()
    this.pages.set(ticketId, page)
    page.on('close', () => {
      if (this.pages.get(ticketId) === page) {
        this.pages.delete(ticketId)
        this.ownerPages.delete(ticketId)
        this.handoffs.advance(ticketId)
      }
    })
    return page
  }

  hasPage(ticketId: string): boolean {
    const page = this.pages.get(ticketId)
    return Boolean(page && !page.isClosed())
  }

  /** Lists all open pages managed by this local browser instance (for the RightPane「浏览器」view). */
  async listPages(): Promise<{ id: string; url: string; title: string; handoff: boolean }[]> {
    const out: { id: string; url: string; title: string; handoff: boolean }[] = []
    for (const [id, page] of [...this.pages.entries()]) {
      if (page.isClosed()) {
        this.pages.delete(id)
        this.ownerPages.delete(id)
        this.handoffs.advance(id)
        continue
      }
      const url = page.url()
      const handoff = this.handoffs.has(id)
      if (url === 'about:blank' && !handoff && !this.ownerPages.has(id)) continue
      out.push({ id, url, title: await page.title().catch(() => ''), handoff })
    }
    return out
  }

  private async readSnapshot(ticketId: string, epoch?: number): Promise<{ title: string; url: string; items: string[]; text: string }> {
    const page = await this.page(ticketId)
    if (epoch !== undefined) this.assertNoHandoff(ticketId, epoch)
    return await page.evaluate(SNAPSHOT_SCRIPT) as { title: string; url: string; items: string[]; text: string }
  }

  private formatSnapshot(s: { title: string; url: string; items: string[]; text: string }, blobs?: Blobs): string {
    const text = blobs ? blobs.spill('page-text', s.text, 6_000) : s.text.slice(0, 6_000)
    return `页面：${s.title}\n地址：${s.url}\n\n可操作元素（用 ref 点击或输入）：\n${s.items.join('\n') || '（无）'}\n\n正文：\n${text}`
  }

  async snapshot(ticketId: string, blobs?: Blobs): Promise<string> {
    return this.formatSnapshot(await this.readSnapshot(ticketId), blobs)
  }

  async screenshot(ticketId: string, opts: { fullPage?: boolean } = {}): Promise<Buffer> {
    return (await this.page(ticketId)).screenshot({ type: 'png', fullPage: Boolean(opts.fullPage) })
  }

  private async guardedScreenshot(ticketId: string, opts: { fullPage?: boolean }, epoch: number): Promise<Buffer> {
    const page = await this.page(ticketId)
    this.assertNoHandoff(ticketId, epoch)
    const buf = await page.screenshot({ type: 'png', fullPage: Boolean(opts.fullPage) })
    this.assertNoHandoff(ticketId, epoch)
    return buf
  }

  /** The owner's input during a handoff: pointer, keyboard, scroll, reload, or navigation. */
  async input(ticketId: string, action: BrowserInputAction) {
    const page = await this.page(ticketId)
    if (action.type === 'click') {
      await page.mouse.click(action.x, action.y, { button: action.button ?? 'left', clickCount: action.double ? 2 : 1 })
    } else if (action.type === 'drag') {
      await page.mouse.move(action.fromX, action.fromY)
      await page.mouse.down()
      await page.mouse.move(action.toX, action.toY, { steps: 8 })
      await page.mouse.up()
    } else if (action.type === 'type') {
      await page.keyboard.type(action.text, { delay: 20 })
    } else if (action.type === 'paste') {
      await page.keyboard.insertText(action.text)
    } else if (action.type === 'key') {
      await page.keyboard.press(action.key)
    } else if (action.type === 'scroll') {
      await page.mouse.wheel(action.dx ?? 0, action.dy)
    } else if (action.type === 'reload') {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 })
    } else {
      await page.goto(assertBrowserUrl(action.url), { waitUntil: 'domcontentloaded', timeout: 30_000 })
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => {})
    return { url: page.url(), title: await page.title().catch(() => '') }
  }

  async closePage(ticketId: string): Promise<void> {
    await this.pages.get(ticketId)?.close().catch(() => {})
    this.pages.delete(ticketId)
    this.handoffs.delete(ticketId)
    this.ownerPages.delete(ticketId)
  }

  /** Records a step the agent took, with a small JPEG of the page after it. */
  async record(ticketId: string, action: string, epoch?: number): Promise<void> {
    if (epoch !== undefined) this.assertNoHandoff(ticketId, epoch)
    const page = this.pages.get(ticketId)
    if (!page || page.isClosed()) return
    const shot = await page.screenshot({ type: 'jpeg', quality: 50, scale: 'css' }).catch(() => undefined)
    const title = await page.title().catch(() => '')
    if (epoch !== undefined) this.assertNoHandoff(ticketId, epoch)
    const list = this.stepLog.get(ticketId) ?? []
    list.push({ at: Date.now(), action, url: page.url(), title, ...(shot ? { shot } : {}) })
    this.stepLog.set(ticketId, list.slice(-30))
  }

  steps(ticketId: string): { n: number; at: number; action: string; url: string; title: string; shot: boolean }[] {
    return (this.stepLog.get(ticketId) ?? []).map((s, n) => ({ n, at: s.at, action: s.action, url: s.url, title: s.title, shot: Boolean(s.shot) }))
  }

  stepShot(ticketId: string, n: number): Buffer | undefined { return this.stepLog.get(ticketId)?.[n]?.shot }

  /** Where the task's tab is now (看它的浏览器). */
  async state(ticketId: string): Promise<{ url: string; title: string; handoff: boolean } | null> {
    const page = this.pages.get(ticketId)
    if (!page || page.isClosed()) return null
    return { url: page.url(), title: await page.title().catch(() => ''), handoff: this.handoffs.has(ticketId) }
  }

  async close(): Promise<void> {
    const context = this.context
    this.context = undefined
    this.pages.clear()
    this.ownerPages.clear()
    if (context) await (await context).close().catch(() => {})
  }

  /**
   * Host-side credential fill: validates the page host against the credential's bound hosts, checks the handoff epoch
   * before and after every async step, fills the password (and optional username) directly into the DOM, and records
   * only a redacted action label. Never returns or logs the secret.
   */
  async fillCredential(ticketId: string, opts: {
    allowedHosts: readonly string[]
    account?: string | null
    usernameRef?: string
    passwordRef: string
    secret: string
    submitRef?: string
    name?: string
    restricted?: boolean
  }): Promise<{ hostname: string }> {
    try {
      const epoch = this.handoffEpoch(ticketId)
      this.assertNoHandoff(ticketId, epoch)
      const page = await this.page(ticketId)
      this.assertNoHandoff(ticketId, epoch)
      const restricted = opts.restricted === true
      const validateUrl = () => assertCredentialPageUrl(page.url(), opts.allowedHosts, restricted)
      let url = validateUrl()
      const pw = page.locator(`[data-sa-ref="${opts.passwordRef}"]`).first()
      const assertPasswordField = async () => {
        const type = await pw.getAttribute('type', { timeout: 2_000 }).catch(() => null)
        this.assertNoHandoff(ticketId, epoch)
        if ((type || '').toLowerCase() !== 'password') throw new Error('目标输入框不是密码框')
        if (typeof pw.isVisible === 'function' && !(await pw.isVisible().catch(() => false))) throw new Error('目标密码框不可见')
        this.assertNoHandoff(ticketId, epoch)
      }
      await assertPasswordField()
      // Re-validate after the async DOM checks: the page must not have navigated to another host.
      url = validateUrl()
      if (opts.account && opts.usernameRef) {
        const user = page.locator(`[data-sa-ref="${opts.usernameRef}"]`).first()
        this.assertNoHandoff(ticketId, epoch)
        await user.fill(opts.account)
        this.assertNoHandoff(ticketId, epoch)
        url = validateUrl()
        // The username fill must not have swapped the password field for a plain text one.
        await assertPasswordField()
        url = validateUrl()
      }
      await pw.fill(opts.secret)
      this.assertNoHandoff(ticketId, epoch)
      url = validateUrl()
      if (opts.submitRef) {
        await page.click(`[data-sa-ref="${opts.submitRef}"]`, { timeout: 10_000 })
        await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {})
        this.assertNoHandoff(ticketId, epoch)
      }
      const hostname = url.hostname.toLowerCase()
      await this.record(ticketId, `已向 ${hostname} 填入凭据「${opts.name ?? '凭据'}」`, epoch)
      return { hostname }
    } catch (error) {
      // Playwright call logs can include fill("secret"); never let the plaintext escape through an error.
      throw new Error(redactSecret(error instanceof Error ? error.message : String(error), opts.secret))
    }
  }

  /** The worker's browser tools for one task. */
  tools(ticketId: string, workspace: string, blobs: Blobs, requestHandoff: (reason: string) => void, opts: BrowserToolOptions = {}) {
    const guard = () => { if (this.handoffs.has(ticketId)) throw new Error('主人正在操作这个页面，等交还后再继续') }
    return {
      browser_open: tool({
        description: 'Open a URL in your browser tab (a persistent profile: sites the owner logged into stay logged in). Returns the page text and its interactive elements with refs.',
        inputSchema: z.object({ url: z.string().url() }),
        execute: async ({ url }) => {
          guard()
          if (opts.disabledReason) throw new Error(opts.disabledReason)
          const epoch = this.handoffEpoch(ticketId)
          const target = assertBrowserUrl(url, opts.restricted)
          const page = await this.page(ticketId)
          this.assertNoHandoff(ticketId, epoch)
          await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 })
          await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {})
          this.assertNoHandoff(ticketId, epoch)
          await this.record(ticketId, `打开 ${target}`, epoch)
          const s = await this.readSnapshot(ticketId, epoch)
          this.assertNoHandoff(ticketId, epoch)
          return this.formatSnapshot(s, blobs)
        },
      }),
      browser_snapshot: tool({
        description: 'Read the current page again: text and interactive elements with refs.',
        inputSchema: z.object({}),
        execute: async () => {
          guard()
          const epoch = this.handoffEpoch(ticketId)
          const s = await this.readSnapshot(ticketId, epoch)
          this.assertNoHandoff(ticketId, epoch)
          return this.formatSnapshot(s, blobs)
        },
      }),
      browser_click: tool({
        description: 'Click an element by its ref from the latest snapshot.',
        inputSchema: z.object({ ref: z.string().regex(/^e\d+$/) }),
        execute: async ({ ref }) => {
          guard()
          const epoch = this.handoffEpoch(ticketId)
          const page = await this.page(ticketId)
          this.assertNoHandoff(ticketId, epoch)
          const label = await page.locator(`[data-sa-ref="${ref}"]`).first().innerText({ timeout: 2_000 }).catch(() => '')
          this.assertNoHandoff(ticketId, epoch)
          await page.click(`[data-sa-ref="${ref}"]`, { timeout: 10_000 })
          await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {})
          this.assertNoHandoff(ticketId, epoch)
          await this.record(ticketId, `点了「${label.trim().slice(0, 30) || ref}」`, epoch)
          const s = await this.readSnapshot(ticketId, epoch)
          this.assertNoHandoff(ticketId, epoch)
          return this.formatSnapshot(s, blobs)
        },
      }),
      browser_type: tool({
        description: 'Type into an input by its ref (replacing its value); submit presses Enter afterwards. Never type passwords or payment details: ask for a handoff instead.',
        inputSchema: z.object({ ref: z.string().regex(/^e\d+$/), text: z.string(), submit: z.boolean().optional() }),
        execute: async ({ ref, text, submit }) => {
          guard()
          const epoch = this.handoffEpoch(ticketId)
          const page = await this.page(ticketId)
          this.assertNoHandoff(ticketId, epoch)
          const secret = (await page.locator(`[data-sa-ref="${ref}"]`).first().getAttribute('type', { timeout: 2_000 }).catch(() => null)) === 'password'
          this.assertNoHandoff(ticketId, epoch)
          await page.fill(`[data-sa-ref="${ref}"]`, text, { timeout: 10_000 })
          if (submit) { await page.press(`[data-sa-ref="${ref}"]`, 'Enter'); await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {}) }
          this.assertNoHandoff(ticketId, epoch)
          await this.record(ticketId, `${secret ? '输入了密码' : `输入「${text.slice(0, 30)}」`}${submit ? '并提交' : ''}`, epoch)
          const s = await this.readSnapshot(ticketId, epoch)
          this.assertNoHandoff(ticketId, epoch)
          return this.formatSnapshot(s, blobs)
        },
      }),
      browser_screenshot: tool({
        description: 'Save a screenshot of the current page into the working directory and return its path (for reports and verification).',
        inputSchema: z.object({ name: z.string().regex(/^[\w-]{1,40}$/).optional(), full_page: z.boolean().optional() }),
        execute: async ({ name, full_page }) => {
          guard()
          const epoch = this.handoffEpoch(ticketId)
          const buf = await this.guardedScreenshot(ticketId, { fullPage: Boolean(full_page) }, epoch)
          const dir = join(workspace, 'screenshots')
          mkdirSync(dir, { recursive: true })
          const file = join(dir, `${name ?? `shot-${Date.now()}`}.png`)
          const { writeFileSync } = await import('node:fs')
          this.assertNoHandoff(ticketId, epoch)
          writeFileSync(file, buf)
          return `已保存 ${file}`
        },
      }),
      request_handoff: tool({
        description: 'Ask the owner to take over your browser tab (to log in, pass 2FA or a captcha, or confirm a payment). They operate the same page from the web UI and hand it back; you are woken then. End your turn after calling this.',
        inputSchema: z.object({ reason: z.string().min(4).describe('What the owner should do, in Chinese') }),
        execute: async ({ reason }) => {
          if (!this.hasPage(ticketId)) throw new Error('先用 browser_open 打开需要主人操作的页面')
          requestHandoff(reason)
          return { ok: true, note: '已请求主人接管，这就是本轮的汇报：不要再调用 report，直接结束本轮；交还后你会收到消息。' }
        },
      }),
    }
  }
}
