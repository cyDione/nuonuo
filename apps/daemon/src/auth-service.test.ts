/**
 * Security test suite for the unified v1 authentication kernel:
 * - One-time pairing codes & 10-failure lockout
 * - Short-lived Access Tokens & single-use Refresh Token rotation
 * - Refresh replay detection -> full token-family revocation + audit log
 * - Owner password scrypt hashing & sliding-window rate limiting
 * - WebAuthn Passkey origin security checks & challenge lifecycle
 * - Ephemeral single-path resource tickets
 * - Default-deny RBAC route scope enforcement
 */
import { Hono } from 'hono'
import { openStore } from '@nuonuo/db'
import { describe, expect, it } from 'vitest'
import { AuthError, AuthService, buildPairUri, FULL_ADMIN_SCOPES } from './auth-service'
import {
  authenticateRequest,
  clientIp,
  isLoopbackSocket,
  isPrivateNetworkAddress,
  isSecureRequest,
  isTrustedCookieOrigin,
  LOCAL_ADMIN_HEADER,
  REFRESH_COOKIE,
  v1Cors,
  type AuthEnv,
} from './auth'
import { mountAuthRoutes } from './auth-routes'
import { PasskeyService, resolveWebAuthnContext } from './passkey'
import { allowsResourceTicket, eventAllowedForScopes, requiredScopeFor } from './v1-rbac'

describe('AuthService security guarantees', () => {
  it('issues one-time pairing codes, exchanges for rotating tokens, and locks out after 10 failures', () => {
    const store = openStore(':memory:')
    try {
      const auth = new AuthService(store)
      const issued = auth.createPairingCode({ admin: true, name: 'My Mac' })
      expect(issued.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
      expect(buildPairUri('https://nuonuo.example.com/', issued.code)).toBe(
        `nuonuo://pair?server=${encodeURIComponent('https://nuonuo.example.com')}&code=${encodeURIComponent(issued.code)}`,
      )

      const bundle = auth.exchangePairingCode(issued.code, { name: 'Ignored', kind: 'desktop' }, { ip: '127.0.0.1' })
      expect(bundle.accessToken).toMatch(/^nna_/)
      expect(bundle.refreshToken).toMatch(/^nnr_/)
      expect(bundle.device.name).toBe('My Mac')
      expect(bundle.device.scopes).toEqual(FULL_ADMIN_SCOPES)

      // Pairing code is strictly single-use.
      expect(() => auth.exchangePairingCode(issued.code, { name: 'Retry', kind: 'desktop' })).toThrow(/不对或已过期/)

      // 10 failures void all pending codes and return 429.
      const pending = auth.createPairingCode({ scopes: ['chat'] })
      for (let i = 0; i < 9; i++) {
        expect(() => auth.exchangePairingCode('ZZZZ-ZZZZ', { name: 'attacker' })).toThrow()
      }
      expect(() => auth.exchangePairingCode(pending.code, { name: 'victim' })).toThrow(/错误次数过多/)
    } finally {
      store.close()
    }
  })

  it('rotates refresh tokens and revokes the entire session family when an old refresh token is replayed', () => {
    const store = openStore(':memory:')
    try {
      const auth = new AuthService(store)
      const { code } = auth.createPairingCode({ admin: true })
      const initial = auth.exchangePairingCode(code, { name: 'Laptop', kind: 'desktop' })

      // Normal rotation succeeds; old access token becomes invalid immediately because accessVersion incremented.
      const rotated = auth.refresh(initial.refreshToken, { ip: '10.0.0.2' })
      expect(rotated.refreshToken).not.toBe(initial.refreshToken)
      expect(rotated.accessToken).not.toBe(initial.accessToken)
      expect(auth.authenticateAccessToken(initial.accessToken)).toBeUndefined()
      expect(auth.authenticateAccessToken(rotated.accessToken)?.deviceId).toBe(initial.device.id)

      // Attacker replays the already-rotated initial refresh token -> triggers family-wide revocation!
      expect(() => auth.refresh(initial.refreshToken, { ip: '203.0.113.9' })).toThrow(/重放/)

      // Both the newer access token and newer refresh token in that family are now dead.
      expect(auth.authenticateAccessToken(rotated.accessToken)).toBeUndefined()
      expect(() => auth.refresh(rotated.refreshToken)).toThrow(/重放|无效/)
      expect(auth.listAudit().some(a => a.event === 'replay_detected')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('enforces access token expiration and immediate device revocation', () => {
    const store = openStore(':memory:')
    let now = 1_700_000_000_000
    try {
      const auth = new AuthService(store, { now: () => now, accessTtlMs: 10_000 })
      const { code } = auth.createPairingCode({ scopes: ['chat'] })
      const b = auth.exchangePairingCode(code, { name: 'Phone', kind: 'phone' })
      expect(auth.authenticateAccessToken(b.accessToken)).toBeDefined()

      // Past expiry -> rejected.
      now += 11_000
      expect(auth.authenticateAccessToken(b.accessToken)).toBeUndefined()

      // Refresh yields a fresh valid access token.
      const b2 = auth.refresh(b.refreshToken)
      expect(auth.authenticateAccessToken(b2.accessToken)).toBeDefined()

      // Revoking the device immediately kills both access and refresh tokens.
      expect(auth.revokeDevice(b.device.id)).toBe(true)
      expect(auth.authenticateAccessToken(b2.accessToken)).toBeUndefined()
      expect(() => auth.refresh(b2.refreshToken)).toThrow()
    } finally {
      store.close()
    }
  })

  it('hashes owner passwords with scrypt, enforces minimum length, and rate-limits failed logins per IP', async () => {
    const store = openStore(':memory:')
    try {
      const auth = new AuthService(store)
      expect(auth.hasPassword()).toBe(false)
      await expect(auth.setPassword('short')).rejects.toThrow(/8 位/)
      await auth.setPassword('correct-horse-battery-staple')
      expect(auth.hasPassword()).toBe(true)

      const ok = await auth.loginWithPassword('correct-horse-battery-staple', { name: 'Browser', kind: 'web' }, { ip: '127.0.0.1' })
      expect(ok.device.scopes).toEqual(FULL_ADMIN_SCOPES)

      for (let i = 0; i < 8; i++) {
        await expect(auth.loginWithPassword('wrong-pass', { name: 'Attacker', kind: 'web' }, { ip: '198.51.100.5' })).rejects.toThrow(/密码错误/)
      }
      await expect(auth.loginWithPassword('correct-horse-battery-staple', { name: 'Attacker', kind: 'web' }, { ip: '198.51.100.5' })).rejects.toThrow(/错误次数过多/)

      auth.clearPassword()
      expect(auth.hasPassword()).toBe(false)
    } finally {
      store.close()
    }
  })

  it('validates single-path ephemeral resource tickets strictly by path, use count, and TTL', () => {
    const store = openStore(':memory:')
    let now = 1_700_000_000_000
    try {
      const auth = new AuthService(store, { now: () => now })
      const b = auth.issueDeviceSession({ name: 'Web', kind: 'web' }, ['chat'], {}, 'test')
      const principal = auth.authenticateAccessToken(b.accessToken)!
      const { ticket } = auth.createResourceTicket('/v1/uploads/upl_1', principal, 2)

      // Wrong path rejected (and does not consume ticket).
      expect(auth.verifyResourceTicket(ticket, '/v1/uploads/upl_2')).toBeUndefined()
      // Exact path succeeds twice, fails on third use.
      expect(auth.verifyResourceTicket(ticket, '/v1/uploads/upl_1')?.deviceId).toBe(b.device.id)
      expect(auth.verifyResourceTicket(ticket, '/v1/uploads/upl_1')?.deviceId).toBe(b.device.id)
      expect(auth.verifyResourceTicket(ticket, '/v1/uploads/upl_1')).toBeUndefined()

      // Expired ticket rejected.
      const { ticket: expiring } = auth.createResourceTicket('/v1/artifacts/art_1', principal, 2)
      now += 31_000
      expect(auth.verifyResourceTicket(expiring, '/v1/artifacts/art_1')).toBeUndefined()

      // Query parameters in ticket request path are stripped so `/v1/browsers/screenshot?key=...` matches `/v1/browsers/screenshot`.
      const { ticket: shotTicket } = auth.createResourceTicket('/v1/browsers/screenshot?key=local%3A1', principal, 2)
      expect(auth.verifyResourceTicket(shotTicket, '/v1/browsers/screenshot')?.deviceId).toBe(b.device.id)
    } finally {
      store.close()
    }
  })

  it('allows idempotent mobile refresh retry within 15s when response was lost, while still revoking real replays', () => {
    const store = openStore(':memory:')
    let now = 1_700_000_000_000
    try {
      const auth = new AuthService(store, { now: () => now })
      const b = auth.issueDeviceSession({ name: 'Pura X', kind: 'phone' }, FULL_ADMIN_SCOPES, { ip: '10.0.0.120', userAgent: 'HarmonyOS' }, 'pair_exchanged')

      // Phone sends refresh, server rotates, but phone loses HTTP response before saving or using rotated token.
      const r1 = auth.refresh(b.refreshToken, { ip: '10.0.0.120', userAgent: 'HarmonyOS' })
      now += 3_000
      // Retry within 15s from same IP + UA returns the exact same bundle without revoking family.
      const r1Retry = auth.refresh(b.refreshToken, { ip: '10.0.0.120', userAgent: 'HarmonyOS' })
      expect(r1Retry.refreshToken).toBe(r1.refreshToken)
      expect(r1Retry.accessToken).toBe(r1.accessToken)

      // Once the phone uses the new access token, replaying the old refresh token immediately revokes the family.
      expect(auth.authenticateAccessToken(r1.accessToken)?.deviceId).toBe(b.device.id)
      expect(() => auth.refresh(b.refreshToken, { ip: '10.0.0.120', userAgent: 'HarmonyOS' })).toThrow(/重放/)
      expect(auth.authenticateAccessToken(r1.accessToken)).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('enforces HTTPS / localhost origin requirements for WebAuthn Passkeys', async () => {
    expect(resolveWebAuthnContext('https://nuonuo.example.com', undefined)).toEqual({
      rpID: 'nuonuo.example.com',
      origin: 'https://nuonuo.example.com',
    })
    expect(resolveWebAuthnContext('http://localhost:5173', undefined)).toEqual({
      rpID: 'localhost',
      origin: 'http://localhost:5173',
    })
    expect(resolveWebAuthnContext('http://127.0.0.1:7420', undefined)).toEqual({
      rpID: 'localhost',
      origin: 'http://127.0.0.1:7420',
    })
    expect(() => resolveWebAuthnContext('http://192.168.1.50:7420', undefined)).toThrow(/HTTPS/)

    const store = openStore(':memory:')
    try {
      const auth = new AuthService(store)
      const passkeys = new PasskeyService(auth)
      const reg = await passkeys.beginRegistration({ rpID: 'localhost', origin: 'http://localhost:7420' })
      expect(reg.challengeId).toMatch(/^pkc_/)
      expect(reg.options.rp.id).toBe('localhost')
      await expect(passkeys.beginLogin({ rpID: 'localhost', origin: 'http://localhost:7420' })).rejects.toThrow(/尚未绑定/)
    } finally {
      store.close()
    }
  })
})

describe('v1 default-deny RBAC matrix', () => {
  it('maps narrow scopes explicitly and defaults every unknown or sensitive route to admin', () => {
    expect(requiredScopeFor('/hello', 'GET')).toBeNull()
    expect(requiredScopeFor('/events', 'GET')).toBeNull()
    expect(requiredScopeFor('/conversations/main/messages', 'POST')).toBe('chat')
    expect(requiredScopeFor('/uploads/upl_1', 'GET')).toBe('chat')
    expect(requiredScopeFor('/artifacts/art_1', 'GET')).toBe('chat')
    expect(requiredScopeFor('/artifacts', 'GET')).toBe('tasks:read')
    expect(requiredScopeFor('/surfaces/catalog', 'GET')).toBe('chat')
    expect(requiredScopeFor('/surfaces/srf_1/action', 'POST')).toBe('chat')
    expect(requiredScopeFor('/approvals', 'GET')).toBe('approvals')
    expect(requiredScopeFor('/tickets', 'GET')).toBe('tasks:read')
    expect(requiredScopeFor('/tickets/tkt_1/stop', 'POST')).toBe('tasks:write')
    expect(requiredScopeFor('/providers', 'GET')).toBe('admin')
    expect(requiredScopeFor('/settings/execution', 'PUT')).toBe('admin')
    expect(requiredScopeFor('/devices', 'GET')).toBe('admin')
    expect(requiredScopeFor('/some-future-unmapped-endpoint', 'POST')).toBe('admin')

    expect(allowsResourceTicket('/uploads/upl_1', 'GET')).toBe(true)
    expect(allowsResourceTicket('/uploads/upl_1', 'DELETE')).toBe(false)
    expect(allowsResourceTicket('/providers', 'GET')).toBe(false)

    expect(eventAllowedForScopes({ type: 'message.created', conversationId: 'c', messageId: 'm' }, ['chat'])).toBe(true)
    expect(eventAllowedForScopes({ type: 'settings.updated', keys: ['roles'] }, ['chat', 'tasks:read'])).toBe(false)
    expect(eventAllowedForScopes({ type: 'settings.updated', keys: ['roles'] }, ['admin'])).toBe(true)
  })
})

describe('CORS credential isolation & X-Forwarded-For anti-spoofing', () => {
  it('blocks cross-port localhost origins from redeeming nuonuo_refresh cookies or reading credentialed CORS', async () => {
    const store = openStore(':memory:')
    try {
      const auth = new AuthService(store)
      const passkeys = new PasskeyService(auth)
      const config = { home: '/tmp', host: '127.0.0.1', port: 7420, web: true, dev: false, devOrigins: ['http://localhost:5173'], sources: { host: 'default', port: 'default', web: 'flag' } as const }
      const app = new Hono()
      app.onError((err, c) => err instanceof AuthError ? c.json({ error: { code: err.code } }, err.status) : c.json({ error: { code: 'internal' } }, 500))
      const v1 = new Hono<AuthEnv>()
      v1.use('*', v1Cors(config))
      mountAuthRoutes(v1, { auth, passkeys, config, bus: { emit() {} } } as any, undefined, () => 7420)
      app.route('/v1', v1)

      const bundle = auth.issueDeviceSession({ name: 'Browser', kind: 'web' }, FULL_ADMIN_SCOPES, {}, 'test')

      // 1. Untrusted sibling port (http://127.0.0.1:3000) trying to ride SameSite cookie is rejected with 403 and no Allow-Credentials.
      const crossPort = await app.request('http://127.0.0.1:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7420',
          origin: 'http://127.0.0.1:3000',
          cookie: `${REFRESH_COOKIE}=${bundle.refreshToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      })
      expect(crossPort.status).toBe(403)
      expect(crossPort.headers.get('access-control-allow-credentials')).toBeNull()

      // 2. External client (e.g. app://nuonuo) passing explicit refreshToken in JSON body succeeds with wildcard CORS (no credentials).
      const explicitBody = await app.request('http://127.0.0.1:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7420',
          origin: 'app://nuonuo',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ refreshToken: bundle.refreshToken }),
      })
      expect(explicitBody.status).toBe(200)
      expect(explicitBody.headers.get('access-control-allow-origin')).toBe('*')
      expect(explicitBody.headers.get('access-control-allow-credentials')).toBeNull()
      const next = await explicitBody.json() as { refreshToken: string }

      // 3. Same-origin WebUI (http://127.0.0.1:7420) CAN use nuonuo_refresh cookie with Allow-Credentials.
      const sameOrigin = await app.request('http://127.0.0.1:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7420',
          origin: 'http://127.0.0.1:7420',
          cookie: `${REFRESH_COOKIE}=${next.refreshToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      })
      expect(sameOrigin.status).toBe(200)
      expect(sameOrigin.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:7420')
      expect(sameOrigin.headers.get('access-control-allow-credentials')).toBe('true')
    } finally {
      store.close()
    }
  })

  it('ignores spoofed X-Forwarded-For headers from non-loopback TCP peers while honoring local reverse proxies', async () => {
    const app = new Hono()
    app.get('/ip', c => c.json({ ip: clientIp(c), trusted: isTrustedCookieOrigin(c) }))

    // Direct LAN peer trying to spoof X-Forwarded-For: must return real socket IP 192.168.1.99.
    const lanRes = await app.request('http://192.168.1.10:7420/ip', {
      headers: { 'x-forwarded-for': '8.8.8.8' },
    }, { incoming: { socket: { remoteAddress: '::ffff:192.168.1.99' } } })
    expect(await lanRes.json()).toEqual({ ip: '192.168.1.99', trusted: true })

    // Loopback reverse proxy (127.0.0.1) forwarding real client IP: honored.
    const proxyRes = await app.request('http://127.0.0.1:7420/ip', {
      headers: { 'x-forwarded-for': '203.0.113.5, 127.0.0.1' },
    }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } })
    expect(await proxyRes.json()).toEqual({ ip: '203.0.113.5', trusted: true })
  })

  it('rejects reverse-proxy forwarded requests as loopback, ignores non-loopback X-Forwarded-Host/Proto, and hides x-nuonuo-local-admin from CORS', async () => {
    const app = new Hono()
    app.use('/cors/*', v1Cors())
    app.get('/cors/ping', c => c.json({ ok: true }))
    app.get('/check', c => c.json({
      loopback: isLoopbackSocket(c),
      trusted: isTrustedCookieOrigin(c),
    }))

    // Real loopback request without proxy headers -> loopback = true.
    const direct = await app.request('http://127.0.0.1:7420/check', {}, { incoming: { socket: { remoteAddress: '127.0.0.1' } } })
    expect(await direct.json()).toEqual({ loopback: true, trusted: true })

    // Loopback TCP peer carrying proxy forwarding headers -> MUST NOT be treated as local loopback.
    for (const [k, v] of [
      ['x-forwarded-for', '203.0.113.10'],
      ['cf-connecting-ip', '203.0.113.10'],
      ['forwarded', 'for=203.0.113.10'],
      ['x-real-ip', '203.0.113.10'],
      ['x-forwarded-host', 'nuonuo.example.com'],
      ['x-forwarded-proto', 'https'],
    ] as const) {
      const proxied = await app.request('http://127.0.0.1:7420/check', {
        headers: { [k]: v },
      }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } })
      expect((await proxied.json() as any).loopback, `header ${k} must disable loopback trust`).toBe(false)
    }

    // Non-loopback attacker spoofing Origin + X-Forwarded-Host/Proto cannot match cookie origin.
    const spoofed = await app.request('http://192.168.1.10:7420/check', {
      headers: {
        host: '192.168.1.10:7420',
        origin: 'https://evil.example',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
      },
    }, { incoming: { socket: { remoteAddress: '192.168.1.99' } } })
    expect(await spoofed.json()).toEqual({ loopback: false, trusted: false })

    // CORS preflight must NOT advertise x-nuonuo-local-admin.
    const preflight = await app.request('http://127.0.0.1:7420/cors/ping', {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example.com' },
    })
    expect((preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase()).not.toContain('x-nuonuo-local-admin')
  })

  it('classifies private LAN / Docker / Tailscale / IPv6 addresses accurately without trusting public IPs', () => {
    for (const priv of [
      '127.0.0.1',
      'localhost',
      '10.0.0.11',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '100.64.0.1',
      '100.127.255.254',
      '::ffff:10.0.0.11',
      '::1',
      'fd12:3456:789a::1',
      'fc00::1',
      'fe80::1%en0',
    ]) {
      expect(isPrivateNetworkAddress(priv), `${priv} should be private`).toBe(true)
    }

    for (const pub of [
      '8.8.8.8',
      '1.1.1.1',
      '203.0.113.50',
      '172.15.255.255',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '192.169.1.1',
      '2001:db8::1',
      'fc::1',
      '127.evil.example',
    ]) {
      expect(isPrivateNetworkAddress(pub), `${pub} should be public`).toBe(false)
    }
  })

  it('supports LAN/Docker reverse-proxy HttpOnly cookie login & rotation with Sec-Fetch-Site: same-origin while keeping security redlines intact', async () => {
    const store = openStore(':memory:')
    try {
      const auth = new AuthService(store)
      await auth.setPassword('owner-lan-pass-123')
      const passkeys = new PasskeyService(auth)
      const config = {
        home: '/tmp',
        host: '0.0.0.0',
        port: 7420,
        web: true,
        dev: false,
        devOrigins: [] as string[],
        trustedOrigins: ['https://public-cdn.example.com'],
        sources: { host: 'flag', port: 'default', web: 'flag' } as const,
      }
      const localAdminKey = 'secret-local-cli-key'
      const app = new Hono()
      app.onError((err, c) => err instanceof AuthError ? c.json({ error: { code: err.code, message: err.message } }, err.status) : c.json({ error: { code: 'internal' } }, 500))
      const v1 = new Hono<AuthEnv>()
      v1.use('*', v1Cors(config))
      v1.get('/whoami', c => {
        const p = authenticateRequest(c, auth, localAdminKey)
        return c.json({ isLocalAdmin: Boolean(p?.isLocalAdmin), ip: clientIp(c), loopback: isLoopbackSocket(c), secure: isSecureRequest(c, config) })
      })
      mountAuthRoutes(v1, { auth, passkeys, config, bus: { emit() {} } } as any, localAdminKey, () => 7420)
      app.route('/v1', v1)

      const lanProxySocket = { incoming: { socket: { remoteAddress: '::ffff:10.0.0.11' } } }
      const dockerProxySocket = { incoming: { socket: { remoteAddress: '172.18.0.2' } } }
      const publicProxySocket = { incoming: { socket: { remoteAddress: '203.0.113.50' } } }

      // 1. LAN HTTPS reverse proxy (`10.0.0.11` -> `10.0.0.49:7420`): login sets Secure HttpOnly cookie & cookieSet: true.
      const loginRes = await app.request('http://10.0.0.49:7420/v1/auth/password/login', {
        method: 'POST',
        headers: {
          host: '10.0.0.49:7420',
          origin: 'https://nuonuo.home.lan',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'nuonuo.home.lan',
          'x-forwarded-for': '198.51.100.88',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ password: 'owner-lan-pass-123', cookie: true }),
      }, lanProxySocket)
      expect(loginRes.status).toBe(200)
      expect(loginRes.headers.get('access-control-allow-origin')).toBe('https://nuonuo.home.lan')
      expect(loginRes.headers.get('access-control-allow-credentials')).toBe('true')
      const setCookie1 = loginRes.headers.get('set-cookie') ?? ''
      expect(setCookie1).toContain(`${REFRESH_COOKIE}=nnr_`)
      expect(setCookie1).toContain('HttpOnly')
      expect(setCookie1).toContain('SameSite=Strict')
      expect(setCookie1).toContain('Secure')
      const loginData = await loginRes.json() as { refreshToken: string; cookieSet: boolean; session: { id: string } }
      expect(loginData.cookieSet).toBe(true)

      // 1b. Security redline: LAN reverse proxy NEVER grants `x-nuonuo-local-admin` and NEVER trusts spoofed X-Forwarded-For in clientIp.
      const redlineRes = await app.request('http://10.0.0.49:7420/v1/whoami', {
        headers: {
          [LOCAL_ADMIN_HEADER]: localAdminKey,
          origin: 'https://nuonuo.home.lan',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'nuonuo.home.lan',
          'x-forwarded-for': '1.2.3.4',
          'sec-fetch-site': 'same-origin',
        },
      }, lanProxySocket)
      expect(await redlineRes.json()).toEqual({
        isLocalAdmin: false,
        ip: '10.0.0.11',
        loopback: false,
        secure: true,
      })

      // 2. 13-minute proactive / F5 cookie refresh through LAN HTTPS reverse proxy rotates cleanly (`token_refreshed`).
      const refreshRes = await app.request('http://10.0.0.49:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '10.0.0.49:7420',
          origin: 'https://nuonuo.home.lan',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'nuonuo.home.lan',
          'sec-fetch-site': 'same-origin',
          cookie: `${REFRESH_COOKIE}=${loginData.refreshToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      }, lanProxySocket)
      expect(refreshRes.status).toBe(200)
      const refreshData = await refreshRes.json() as { refreshToken: string; cookieSet: boolean }
      expect(refreshData.cookieSet).toBe(true)
      expect(refreshData.refreshToken).not.toBe(loginData.refreshToken)
      expect(refreshRes.headers.get('set-cookie') ?? '').toContain('Secure')
      expect(auth.listAudit().some(a => a.event === 'token_refreshed' && a.sessionId === loginData.session.id)).toBe(true)

      // 3. Minimal HTTP LAN/Docker proxy (keeps Host, omits X-Forwarded-Proto): trusted, sets cookie WITHOUT `Secure` flag.
      const minimalHttpRes = await app.request('http://172.18.0.3:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: 'nuonuo.local:8080',
          origin: 'http://nuonuo.local:8080',
          'sec-fetch-site': 'same-origin',
          cookie: `${REFRESH_COOKIE}=${refreshData.refreshToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      }, dockerProxySocket)
      expect(minimalHttpRes.status).toBe(200)
      const minimalHttpCookie = minimalHttpRes.headers.get('set-cookie') ?? ''
      expect(minimalHttpCookie).toContain(`${REFRESH_COOKIE}=nnr_`)
      expect(minimalHttpCookie).not.toContain('Secure')
      const afterHttp = await minimalHttpRes.json() as { refreshToken: string; cookieSet: boolean }
      expect(afterHttp.cookieSet).toBe(true)

      // 4. Cross-port `same-site` and cross-site `cross-site` requests MUST still be rejected with 403 `origin_mismatch`.
      const crossPortLan = await app.request('http://10.0.0.49:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '10.0.0.49:7420',
          origin: 'http://10.0.0.49:3000',
          'sec-fetch-site': 'same-site',
          cookie: `${REFRESH_COOKIE}=${afterHttp.refreshToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      }, lanProxySocket)
      expect(crossPortLan.status).toBe(403)
      expect((await crossPortLan.json() as any).error.code).toBe('origin_mismatch')
      expect(crossPortLan.headers.get('access-control-allow-credentials')).toBeNull()

      const crossSiteProxy = await app.request('http://10.0.0.49:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '10.0.0.49:7420',
          origin: 'https://evil.example',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'nuonuo.home.lan',
          'sec-fetch-site': 'cross-site',
          cookie: `${REFRESH_COOKIE}=${afterHttp.refreshToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      }, lanProxySocket)
      expect(crossSiteProxy.status).toBe(403)
      expect(crossSiteProxy.headers.get('access-control-allow-credentials')).toBeNull()

      // 5. Untrusted public IP proxy returns `cookieSet: false` (no Set-Cookie) on login so frontend falls back cleanly;
      //    explicitly configured `NUONUO_TRUSTED_ORIGINS` (`https://public-cdn.example.com`) succeeds with `Secure` cookie.
      const untrustedPubLogin = await app.request('http://10.0.0.49:7420/v1/auth/password/login', {
        method: 'POST',
        headers: {
          host: '10.0.0.49:7420',
          origin: 'https://unlisted-public.example.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ password: 'owner-lan-pass-123', cookie: true }),
      }, publicProxySocket)
      expect(untrustedPubLogin.status).toBe(200)
      expect(untrustedPubLogin.headers.get('set-cookie')).toBeNull()
      expect((await untrustedPubLogin.json() as any).cookieSet).toBe(false)

      const trustedPubRefresh = await app.request('http://10.0.0.49:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '10.0.0.49:7420',
          origin: 'https://public-cdn.example.com',
          cookie: `${REFRESH_COOKIE}=${afterHttp.refreshToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      }, publicProxySocket)
      expect(trustedPubRefresh.status).toBe(200)
      expect(trustedPubRefresh.headers.get('access-control-allow-credentials')).toBe('true')
      expect(trustedPubRefresh.headers.get('set-cookie') ?? '').toContain('Secure')
      const afterPub = await trustedPubRefresh.json() as { refreshToken: string }

      // 5b. Multi-layer HTTPS proxy (`NUONUO_TRUSTED_ORIGINS` outer HTTPS -> inner Docker/LAN HTTP proxy setting `X-Forwarded-Proto: http`)
      //     MUST still preserve `Secure` on the cookie based on the verified `https://` Origin (F-02 regression).
      const multiLayerHttpsRes = await app.request('http://172.18.0.3:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '172.18.0.3:7420',
          origin: 'https://public-cdn.example.com',
          'x-forwarded-proto': 'http',
          cookie: `${REFRESH_COOKIE}=${afterPub.refreshToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      }, dockerProxySocket)
      expect(multiLayerHttpsRes.status).toBe(200)
      expect(multiLayerHttpsRes.headers.get('set-cookie') ?? '').toContain('Secure')
      const afterMultiLayer = await multiLayerHttpsRes.json() as { refreshToken: string }

      // 5c. Stripped `Origin` header with browser `Sec-Fetch-Site: same-site` or `cross-site` MUST fail closed with 403 (F-04 regression).
      for (const badSite of ['same-site', 'cross-site'] as const) {
        const strippedOriginRes = await app.request('http://10.0.0.49:7420/v1/auth/refresh', {
          method: 'POST',
          headers: {
            host: '10.0.0.49:7420',
            'sec-fetch-site': badSite,
            cookie: `${REFRESH_COOKIE}=${afterMultiLayer.refreshToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ cookie: true }),
        }, lanProxySocket)
        expect(strippedOriginRes.status).toBe(403)
        expect((await strippedOriginRes.json() as any).error.code).toBe('origin_mismatch')
      }

      // 6. Distinguish `missing_refresh` (no token delivered) vs `invalid_refresh` (bad token).
      const missingRes = await app.request('http://10.0.0.49:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '10.0.0.49:7420',
          origin: 'http://10.0.0.49:7420',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      }, lanProxySocket)
      expect(missingRes.status).toBe(401)
      expect((await missingRes.json() as any).error.code).toBe('missing_refresh')

      const invalidRes = await app.request('http://10.0.0.49:7420/v1/auth/refresh', {
        method: 'POST',
        headers: {
          host: '10.0.0.49:7420',
          origin: 'http://10.0.0.49:7420',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ refreshToken: 'nnr_nonexistent_token' }),
      }, lanProxySocket)
      expect(invalidRes.status).toBe(401)
      expect((await invalidRes.json() as any).error.code).toBe('invalid_refresh')
    } finally {
      store.close()
    }
  })

  it('clears pairing lockout when an operator mints a fresh pairing code and rate-limits current-password checks', async () => {
    const store = openStore(':memory:')
    try {
      const auth = new AuthService(store)
      for (let i = 0; i < 10; i++) {
        expect(() => auth.exchangePairingCode('ZZZZ-ZZZZ', { name: 'attacker' })).toThrow()
      }
      // Locked out right after 10 failures.
      expect(() => auth.exchangePairingCode('YYYY-YYYY', { name: 'attacker' })).toThrow(/错误次数过多/)

      // Minting a brand-new pairing code lifts the lockout so the owner can pair immediately.
      const fresh = auth.createPairingCode({ admin: true, name: 'Owner Phone' })
      const exchanged = auth.exchangePairingCode(fresh.code, { name: 'Owner Phone', kind: 'phone' })
      expect(exchanged.accessToken).toMatch(/^nna_/)

      // assertCurrentPassword enforces password verification & rate limit.
      await auth.setPassword('owner-strong-pass-123')
      await expect(auth.assertCurrentPassword('owner-strong-pass-123', { ip: '10.0.0.5' })).resolves.toBeUndefined()
      for (let i = 0; i < 8; i++) {
        await expect(auth.assertCurrentPassword('wrong-password', { ip: '10.0.0.6' })).rejects.toThrow(/当前密码不正确/)
      }
      await expect(auth.assertCurrentPassword('owner-strong-pass-123', { ip: '10.0.0.6' })).rejects.toThrow(/错误次数过多/)
    } finally {
      store.close()
    }
  })
})
