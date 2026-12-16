import { tool } from 'ai'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { z } from 'zod'
import pkg from '../../package.json' with { type: 'json' }
import type { Blobs } from '../blobs'

/** Crude HTML → text: enough for docs and articles; scripts, styles and tags are dropped. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

const MAX_WEB_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5

const parseIPv4 = (host: string): number[] | null => {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return null
  const parts = m.slice(1).map(Number)
  return parts.every(n => n <= 255) ? parts : null
}

/** Cloud metadata endpoints: never reachable, even from an explicit owner task. */
export function isMetadataHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (h === 'metadata.google.internal' || h === 'metadata') return true
  if (h === 'fd00:ec2::254') return true
  const v4 = parseIPv4(h)
  return Boolean(v4 && v4[0] === 169 && v4[1] === 254)
}

/** Loopback, private, link-local and otherwise non-public addresses. */
export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  const v4 = parseIPv4(h)
  if (v4) {
    const [a, b] = v4 as [number, number, number, number]
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19))
  }
  if (isIP(h) === 6) {
    if (h === '::' || h === '::1') return true
    if (/^f[cd]/.test(h)) return true
    if (/^fe[89ab]/.test(h)) return true
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPrivateHost(mapped[1]!)
    const mappedHex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (mappedHex) {
      const hi = parseInt(mappedHex[1]!, 16)
      const lo = parseInt(mappedHex[2]!, 16)
      return isPrivateHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
    }
  }
  return false
}

/** Rejects non-http(s) URLs, cloud metadata and (for restricted tasks) loopback/private hosts. */
export function assertFetchUrl(url: URL, restricted = false): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只支持 http/https')
  if (url.username || url.password) throw new Error('URL 不能包含用户名或密码')
  if (isMetadataHost(url.hostname)) throw new Error('禁止访问云元数据地址')
  if (restricted && isPrivateHost(url.hostname)) throw new Error('此任务不允许访问回环或内网地址')
}

async function assertResolvedAllowed(url: URL, restricted: boolean): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return
  let addrs: { address: string }[]
  try { addrs = await lookup(host, { all: true, verbatim: true }) } catch { return }
  for (const { address } of addrs) {
    if (isMetadataHost(address)) throw new Error('禁止访问云元数据地址')
    if (restricted && isPrivateHost(address)) throw new Error('此任务不允许访问回环或内网地址')
  }
}

/** Reads a response body up to `maxBytes`; aborts the stream instead of buffering an oversized body. */
export async function readBodyCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`响应过大（超过 ${Math.round(maxBytes / 1024)} KB）`)
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new Error(`响应过大（超过 ${Math.round(maxBytes / 1024)} KB）`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
  return out
}

export interface FetchLimitedOptions {
  restricted?: boolean
  maxBytes?: number
  maxRedirects?: number
  timeoutMs?: number
  headers?: Record<string, string>
  fetchImpl?: typeof fetch
}

export interface FetchLimitedResult { status: number; url: string; contentType: string; bytes: Uint8Array }

/**
 * Fetches a URL with a streaming byte cap and validates every redirect hop: only http(s), never an https→http downgrade,
 * never cloud metadata, and (when `restricted`) never loopback/private addresses.
 */
export async function fetchWithRedirects(input: string, opts: FetchLimitedOptions = {}): Promise<FetchLimitedResult> {
  const maxBytes = opts.maxBytes ?? MAX_WEB_BYTES
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS
  const restricted = opts.restricted ?? false
  const f = opts.fetchImpl ?? fetch
  let current = new URL(input)
  let previousProtocol = current.protocol
  for (let hop = 0; ; hop++) {
    assertFetchUrl(current, restricted)
    if (hop > 0 && previousProtocol === 'https:' && current.protocol === 'http:') throw new Error('禁止从 https 重定向降级到 http')
    await assertResolvedAllowed(current, restricted)
    const res = await f(current.href, { headers: opts.headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000), redirect: 'manual' })
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {})
      if (hop >= maxRedirects) throw new Error('重定向次数过多')
      previousProtocol = current.protocol
      current = new URL(location, current)
      continue
    }
    const bytes = await readBodyCapped(res, maxBytes)
    const contentType = res.headers.get('content-type') ?? ''
    return { status: res.status, url: current.href, contentType, bytes }
  }
}

export function webTools(blobs: Blobs, opts: { restricted?: boolean } = {}) {
  return {
    web_fetch: tool({
      description: 'Fetch a URL (http/https) and return its text content. HTML is converted to plain text.',
      inputSchema: z.object({ url: z.string().url() }),
      execute: async ({ url }) => {
        const res = await fetchWithRedirects(url, { restricted: opts.restricted, headers: { 'user-agent': `nuonuo/${pkg.version} (+local personal agent)` } })
        const body = new TextDecoder('utf-8').decode(res.bytes)
        const text = res.contentType.includes('html') ? htmlToText(body) : body
        return blobs.spill('web', `[${res.status} ${res.contentType}] ${res.url}\n\n${text}`)
      },
    }),
  }
}
