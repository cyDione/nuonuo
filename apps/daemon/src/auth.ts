/**
 * HTTP security middlewares for the decoupled v1 daemon:
 * - Local-machine-only CLI admin key (`<home>/local-admin.key`, mode 0600, strictly loopback TCP only)
 * - CORS support for external/desktop clients using Bearer tokens (plus same-origin credentials for --web)
 * - WebUI gate (disabled by default; enabled explicitly via `--web` / `NUONUO_WEB=1`)
 * - Bearer Access Token + Scope RBAC enforcement + optional ephemeral single-path resource ticket
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import type { Context, MiddlewareHandler } from 'hono'
import { AuthError, FULL_ADMIN_SCOPES, hasScope, PROTOCOL_VERSION, safeEqual, type AuthPrincipal, type AuthService, type Scope } from './auth-service'
import { isLoopback, type DaemonConfig } from './config'

export const REFRESH_COOKIE = 'nuonuo_refresh'
export const LOCAL_ADMIN_HEADER = 'x-nuonuo-local-admin'

/** Machine-local key used ONLY by the local CLI (`nuonuo pair`, `nuonuo devices`, `nuonuo status`) over loopback. */
export function loadLocalAdminKey(home: string): string {
  const file = join(home, 'local-admin.key')
  if (!existsSync(file)) {
    try {
      writeFileSync(file, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
    }
  }
  chmodSync(file, 0o600)
  return readFileSync(file, 'utf8').trim()
}

export function rotateLocalAdminKey(home: string): string {
  writeFileSync(join(home, 'local-admin.key'), randomBytes(32).toString('base64url'), { mode: 0o600 })
  return loadLocalAdminKey(home)
}

const PROXY_FORWARD_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
] as const

function hasProxyHeaders(c: Context): boolean {
  return PROXY_FORWARD_HEADERS.some(h => Boolean(c.req.header(h)))
}

/**
 * True when the immediate TCP peer is a loopback interface (or in socketless in-memory unit tests).
 * Used to decide whether reverse-proxy headers (`X-Forwarded-*`) may be trusted at all.
 */
export function isSocketLoopback(c: Context): boolean {
  const raw = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress
  if (!raw) return true
  const normalized = raw.replace(/^::ffff:/, '')
  return isLoopback(normalized)
}

/**
 * Extracts peer IP from Node server incoming socket.
 * `X-Forwarded-For` is trusted ONLY when the immediate TCP peer is loopback (e.g., local Caddy/Nginx/Cloudflared)
 * or in socketless in-memory unit tests, preventing direct LAN/WAN clients from spoofing IPs to bypass rate limits.
 */
export function clientIp(c: Context): string {
  const raw = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress
  const normalized = raw?.replace(/^::ffff:/, '')
  if (isSocketLoopback(c)) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
    if (forwarded) return forwarded
  }
  return normalized || '127.0.0.1'
}

/**
 * True ONLY for direct local-machine connections (loopback TCP peer with NO reverse-proxy forwarding headers).
 * Requests arriving through a local reverse proxy (Caddy/Nginx/Cloudflared) carry forwarding headers and MUST
 * return false so `x-nuonuo-local-admin` is never exposed to proxied remote traffic.
 */
export function isLoopbackSocket(c: Context): boolean {
  if (hasProxyHeaders(c)) return false
  return isSocketLoopback(c)
}

/**
 * True when an IP literal belongs to loopback, RFC1918 private LAN (`10/8`, `172.16/12`, `192.168/16`),
 * CGNAT / Tailscale (`100.64/10`), or IPv6 loopback / ULA / link-local (`::1`, `fc00::/7`, `fe80::/10`).
 */
export function isPrivateNetworkAddress(raw: string): boolean {
  const cleaned = raw.trim().replace(/^\[|\]$/g, '').split('%')[0]?.replace(/^::ffff:/i, '') ?? ''
  if (!cleaned) return false
  if (cleaned === 'localhost' || cleaned === '::1') return true
  const kind = isIP(cleaned)
  if (kind === 4) {
    const parts = cleaned.split('.').map(Number)
    const a = parts[0]!
    const b = parts[1]!
    if (a === 127 || a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (kind === 6) {
    const lower = cleaned.toLowerCase()
    if (lower === '::1') return true
    if (lower.startsWith(':')) return false
    const firstWord = Number.parseInt(lower.split(':')[0] || '0', 16)
    if (Number.isNaN(firstWord)) return false
    // fc00::/7 (Unique Local) or fe80::/10 (Link-Local)
    return (firstWord & 0xfe00) === 0xfc00 || (firstWord & 0xffc0) === 0xfe80
  }
  return false
}

/**
 * True when the immediate TCP peer is loopback or a private LAN / container / Tailscale address
 * (or in socketless in-memory unit tests). Never used to relax `isLoopbackSocket` or `clientIp`.
 */
export function isPrivateNetworkSocket(c: Context): boolean {
  const raw = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress
  if (!raw) return true
  return isPrivateNetworkAddress(raw)
}

function parseHttpOrigin(raw: string | undefined): URL | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed.toLowerCase() === 'null') return null
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null
    return u
  } catch {
    return null
  }
}

function safeOriginString(raw: string): string | null {
  return parseHttpOrigin(raw)?.origin ?? null
}

function hostHasPort(host: string): boolean {
  return host.startsWith('[') ? host.includes(']:') : host.includes(':')
}

function applyForwardedPort(host: string | undefined, port: string | undefined, proto: string): string | undefined {
  if (!host || !port || hostHasPort(host)) return host
  const cleanPort = port.trim()
  if (!/^\d+$/.test(cleanPort)) return host
  if ((proto === 'https' && cleanPort === '443') || (proto === 'http' && cleanPort === '80')) return host
  return `${host}:${cleanPort}`
}

function parseForwardedHeader(raw: string | undefined): { proto?: string; host?: string } {
  const first = raw?.split(',')[0]
  if (!first) return {}
  let proto: string | undefined
  let host: string | undefined
  for (const part of first.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim().toLowerCase()
    const v = part.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1').trim()
    if (!v) continue
    if (k === 'proto') proto = v.toLowerCase()
    else if (k === 'host') host = v
  }
  return { ...(proto ? { proto } : {}), ...(host ? { host } : {}) }
}

function extractForwardedOrigin(c: Context): { proto?: string; host?: string; port?: string } {
  const std = parseForwardedHeader(c.req.header('forwarded'))
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() || std.proto
  const host = c.req.header('x-forwarded-host')?.split(',')[0]?.trim() || std.host
  const port = c.req.header('x-forwarded-port')?.split(',')[0]?.trim()
  return {
    ...(proto ? { proto } : {}),
    ...(host ? { host } : {}),
    ...(port ? { port } : {}),
  }
}

export type CookieOriginConfig = Pick<DaemonConfig, 'devOrigins' | 'trustedOrigins'>

/**
 * Checks whether `Origin` matches the server's own HTTP origin, configured `devOrigins` / `trustedOrigins`,
 * a loopback reverse proxy, or a private-network reverse proxy carrying browser-enforced `Sec-Fetch-Site: same-origin`.
 *
 * Prevents cross-port `SameSite` origins (e.g. `http://127.0.0.1:3000` -> `http://127.0.0.1:7420`, where browsers send
 * `Sec-Fetch-Site: same-site`) and cross-site pages (`Sec-Fetch-Site: cross-site`) from reading or redeeming the
 * `HttpOnly` `nuonuo_refresh` cookie.
 */
export function isTrustedCookieOrigin(c: Context, config?: CookieOriginConfig): boolean {
  const rawOrigin = c.req.header('origin')?.trim()
  const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase()
  if (!rawOrigin) {
    return !secFetchSite || secFetchSite === 'same-origin' || secFetchSite === 'none'
  }

  const parsedOrigin = parseHttpOrigin(rawOrigin)
  const normalizedOrigin = parsedOrigin?.origin ?? rawOrigin.replace(/\/+$/, '')
  if (config?.devOrigins?.some(o => (safeOriginString(o) ?? o.replace(/\/+$/, '')) === normalizedOrigin)) return true
  if (config?.trustedOrigins?.some(o => (safeOriginString(o) ?? o.replace(/\/+$/, '')) === normalizedOrigin)) return true
  if (!parsedOrigin) return false

  const directProto = c.req.url.startsWith('https://') ? 'https' : 'http'
  const directHost = c.req.header('host')?.trim()
  const directOrigin = directHost ? safeOriginString(`${directProto}://${directHost}`) : new URL(c.req.url).origin
  if (directOrigin === parsedOrigin.origin) return true

  const fwd = extractForwardedOrigin(c)
  if (isSocketLoopback(c)) {
    const proto = fwd.proto || directProto
    const host = applyForwardedPort(fwd.host || directHost, fwd.port, proto)
    if (host && safeOriginString(`${proto}://${host}`) === parsedOrigin.origin) return true
  }

  // LAN / Docker / Tailscale reverse proxy forwarding same-origin browser WebUI traffic:
  // `Sec-Fetch-Site` is a W3C Forbidden Request Header that browsers set to `same-origin` ONLY when
  // the document's (scheme, host, port) strictly equals the fetched URL's (scheme, host, port).
  if (isPrivateNetworkSocket(c) && secFetchSite === 'same-origin') {
    const originProto = parsedOrigin.protocol.slice(0, -1)
    if (fwd.proto || fwd.host) {
      const candidateProto = fwd.proto || originProto
      if (candidateProto !== originProto) return false
      if (fwd.host) {
        const candidateHost = applyForwardedPort(fwd.host, fwd.port, candidateProto)!
        if (safeOriginString(`${candidateProto}://${candidateHost}`) === parsedOrigin.origin) return true
        if (!hostHasPort(fwd.host) && !fwd.port && fwd.host.toLowerCase() === parsedOrigin.hostname) return true
        return false
      }
      // `X-Forwarded-Proto` matched without `X-Forwarded-Host` (proxy either kept `Host` or rewrote `Host` to upstream).
      return true
    }
    if (directHost) {
      const candidateHost = applyForwardedPort(directHost, fwd.port, originProto)!
      if (safeOriginString(`${originProto}://${candidateHost}`) === parsedOrigin.origin) return true
      if (!hostHasPort(directHost) && !fwd.port && directHost.toLowerCase() === parsedOrigin.hostname) return true
    }
    if (hasProxyHeaders(c)) return true
  }

  return false
}

/**
 * Determines whether `nuonuo_refresh` cookie should carry the `Secure` attribute.
 * Honors `X-Forwarded-Proto` / `Forwarded` from loopback or trusted private-network reverse proxies,
 * falling back to the verified `Origin` scheme so HTTPS proxies set `Secure` while plain HTTP proxies do not.
 */
export function isSecureRequest(c: Context, config?: CookieOriginConfig): boolean {
  if (c.req.url.startsWith('https://')) return true
  const trusted = isTrustedCookieOrigin(c, config)
  if (trusted) {
    const parsedOrigin = parseHttpOrigin(c.req.header('origin'))
    if (parsedOrigin) return parsedOrigin.protocol === 'https:'
  }
  if (isSocketLoopback(c) || (isPrivateNetworkSocket(c) && trusted)) {
    const fwd = extractForwardedOrigin(c)
    if (fwd.proto === 'https' || fwd.proto === 'http') return fwd.proto === 'https'
  }
  return false
}

/**
 * Bearer CORS for `/v1/*`:
 * - Same-origin (`--web`) and explicit `devOrigins` / `trustedOrigins` get credentialed CORS so `HttpOnly` refresh cookies work.
 * - All external origins (`app://nuonuo`, hosted Web UIs, third-party apps) get `Access-Control-Allow-Origin: *`
 *   WITHOUT `Access-Control-Allow-Credentials`, preventing cross-port localhost cookie exfiltration while keeping
 *   `Authorization: Bearer` + JSON `{ refreshToken }` open to all clients.
 */
export function v1Cors(config?: CookieOriginConfig): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header('origin')
    const credentialed = Boolean(origin && isTrustedCookieOrigin(c, config))
    const headers: Record<string, string> = {
      'access-control-allow-origin': credentialed && origin ? origin : '*',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type, last-event-id, x-http-method-override, x-nuonuo-client',
      'access-control-expose-headers': 'x-nuonuo-protocol',
      'access-control-max-age': '86400',
      ...(credentialed ? { 'access-control-allow-credentials': 'true', vary: 'Origin' } : {}),
    }
    if (c.req.method === 'OPTIONS') return c.body(null, 204, headers)
    await next()
    for (const [k, v] of Object.entries(headers)) c.res.headers.set(k, v)
    c.res.headers.set('x-nuonuo-protocol', PROTOCOL_VERSION)
  }
}

/**
 * Headless-by-default gate: when `config.web` is false, blocks static WebUI HTML/assets while leaving `/v1/*` and
 * plugin public callbacks open.
 */
export function webUiGate(config: DaemonConfig): MiddlewareHandler {
  return async (c, next) => {
    const p = c.req.path
    if (config.web || p.startsWith('/v1/') || p === '/v1' || p.startsWith('/plugin/') || p.startsWith('/plugin-window/')) {
      return next()
    }
    return c.json(
      {
        error: {
          code: 'web_ui_disabled',
          message: '服务端 WebUI 未启用。使用 `nuonuo start --web`（或设置 NUONUO_WEB=1）开启，或直接通过桌面端/客户端连接 /v1 接口。',
        },
      },
      404,
    )
  }
}

export type AuthEnv = { Variables: { principal: AuthPrincipal } }

const LOCAL_PRINCIPAL: AuthPrincipal = {
  sessionId: 'local_cli',
  deviceId: 'local_cli',
  device: {
    id: 'local_cli',
    name: 'Local CLI',
    kind: 'cli',
    display: 'full',
    scopes: FULL_ADMIN_SCOPES,
    createdAt: 0,
    lastSeenAt: null,
    revokedAt: null,
  },
  scopes: FULL_ADMIN_SCOPES,
  isLocalAdmin: true,
}

/** Authenticates a request via Bearer Access Token, loopback local-admin key, or (opt-in) ephemeral resource ticket. */
export function authenticateRequest(
  c: Context,
  auth: AuthService,
  localAdminKey?: string,
  opts: { allowResourceTicket?: boolean } = {},
): AuthPrincipal | undefined {
  const localKey = c.req.header(LOCAL_ADMIN_HEADER)
  if (localKey && localAdminKey && isLoopbackSocket(c) && safeEqual(localKey, localAdminKey)) {
    return LOCAL_PRINCIPAL
  }
  const bearer = c.req.header('authorization')?.replace(/^Bearer\s+/i, '').trim() ?? ''
  if (bearer) {
    return auth.authenticateAccessToken(bearer)
  }
  if (opts.allowResourceTicket && c.req.method === 'GET') {
    const ticket = c.req.query('ticket')
    if (ticket) return auth.verifyResourceTicket(ticket, c.req.path)
  }
  return undefined
}

export function requireAuth(
  auth: AuthService,
  localAdminKey?: string,
  opts: { scope?: Scope; allowResourceTicket?: boolean } = {},
): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const principal = authenticateRequest(c, auth, localAdminKey, opts)
    if (!principal) {
      throw new AuthError(401, 'unauthorized', '未认证或令牌已过期，请刷新会话或重新登录')
    }
    if (opts.scope && !hasScope(principal.scopes, opts.scope)) {
      throw new AuthError(403, 'forbidden', `当前设备没有「${opts.scope}」权限`)
    }
    c.set('principal', principal)
    await next()
  }
}
