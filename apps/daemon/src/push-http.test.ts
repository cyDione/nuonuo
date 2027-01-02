import { createHmac, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { schema } from '@nuonuo/db'
import { createApp } from './app'
import { FULL_ADMIN_SCOPES, type AuthTokenBundle } from './auth-service'
import { resolveConfig } from './config'
import { exportAll } from './data'
import { decryptPushToken } from './push-crypto'
import { createRuntime, type Runtime } from './runtime'
import { requiredScopeFor } from './v1-rbac'

const LOCAL_KEY = 'test-local-admin-key-push'
const BASE = 'http://127.0.0.1:7420'
const { privateKey: TEST_PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const TEST_AES_KEY = Buffer.alloc(32, 11)
const PEPPER = 'test-pepper-placeholder'
const FULL_ENV: NodeJS.ProcessEnv = {
  NUONUO_HUAWEI_PUSH_PROJECT_ID: 'test-project-id',
  NUONUO_HUAWEI_PUSH_KEY_ID: 'test-key-id',
  NUONUO_HUAWEI_PUSH_SUB_ACCOUNT: 'test-sub-account',
  NUONUO_HUAWEI_PUSH_PRIVATE_KEY: TEST_PRIVATE_KEY,
  NUONUO_HUAWEI_PUSH_TOKEN_PEPPER: PEPPER,
  NUONUO_HUAWEI_PUSH_TOKEN_AES_KEY: TEST_AES_KEY.toString('base64'),
  NUONUO_HUAWEI_PUSH_OAUTH_URL: 'https://oauth-login.cloud.huawei.com/oauth2/v3/token',
  NUONUO_HUAWEI_PUSH_API_BASE: 'https://push-api.cloud.huawei.com',
}
const TOKEN = `push_token_${'c'.repeat(40)}`
const TOKEN_2 = `push_token_${'d'.repeat(40)}`
const VALID_BODY = {
  provider: 'huawei',
  platform: 'harmonyos',
  token: TOKEN,
  bundleName: 'com.nuonuo.DioneStudio',
  environment: 'production',
}

interface RecordedRequest { url: string; method: string; headers: Record<string, string>; body: string }

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

function fakeHuawei(sendResponder?: (req: RecordedRequest, state: { sendCalls: number }) => Response | Promise<Response>) {
  const requests: RecordedRequest[] = []
  const state = { sendCalls: 0 }
  const fetchImpl = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input.url)
    const headers: Record<string, string> = {}
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k.toLowerCase()] = String(v)
    }
    const body = typeof init?.body === 'string' ? init.body : ''
    const req: RecordedRequest = { url, method: String(init?.method ?? 'GET'), headers, body }
    requests.push(req)
    if (url.includes('/oauth2/v3/token')) {
      return jsonResponse({ access_token: `access-${requests.length}`, expires_in: 3600, token_type: 'Bearer' })
    }
    state.sendCalls++
    if (sendResponder) return sendResponder(req, state)
    return jsonResponse({ code: '80000000', msg: 'Success', requestId: `req-${state.sendCalls}` })
  }) as typeof fetch
  return { fetchImpl, requests, state }
}

const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

async function boot(options: { pushEnv?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {}) {
  process.env.NUONUO_HOME = mkdtempSync(join(tmpdir(), 'push-http-'))
  process.env.NUONUO_SECRETS = 'file'
  delete process.env.NUONUO_WEB
  const rt = await createRuntime(resolveConfig({ port: 7420 }), {
    lock: false,
    pushEnv: options.pushEnv ?? {},
    ...(options.fetch ? { pushFetch: options.fetch } : {}),
  })
  closers.push(() => rt.close())
  const app = createApp(rt, LOCAL_KEY)
  return { rt, app }
}

function deviceSession(rt: Runtime, scopes: string[] = ['chat', 'notices'], name = 'Harmony'): AuthTokenBundle {
  return rt.auth.issueDeviceSession({ name, kind: 'phone' }, scopes as any, {}, 'test')
}

function call(app: ReturnType<typeof createApp>, path: string, token: string | undefined, init: RequestInit = {}) {
  const headers: Record<string, string> = {
    host: '127.0.0.1:7420',
    'content-type': 'application/json',
    ...(init.headers as Record<string, string> | undefined),
  }
  if (token) headers.authorization = `Bearer ${token}`
  return app.request(`${BASE}${path}`, { ...init, headers })
}

const putPush = (app: ReturnType<typeof createApp>, token: string, deviceId: string, body: unknown) =>
  call(app, `/v1/devices/${deviceId}/push`, token, { method: 'PUT', body: JSON.stringify(body) })

const helloFeatures = async (app: ReturnType<typeof createApp>, token: string): Promise<string[]> => {
  const res = await call(app, '/v1/hello', token)
  expect(res.status).toBe(200)
  return ((await res.json()) as { features: string[] }).features
}

describe('RBAC: only push sub-routes are delegated to route-level ownership checks', () => {
  it('returns null for /devices/:id/push and its sub-paths while keeping other /devices* routes admin-only', () => {
    for (const path of ['/devices/dev_1/push', '/devices/dev_1/push/deliveries', '/devices/dev_1/push/test']) {
      expect(requiredScopeFor(path, 'GET'), path).toBeNull()
      expect(requiredScopeFor(path, 'PUT'), path).toBeNull()
      expect(requiredScopeFor(path, 'POST'), path).toBeNull()
      expect(requiredScopeFor(path, 'DELETE'), path).toBeNull()
    }
    for (const path of ['/devices', '/devices/dev_1', '/devices/dev_1/pushx', '/push/deliveries']) {
      expect(requiredScopeFor(path, 'GET'), path).toBe('admin')
    }
  })
})

describe('AC1: /v1/hello Huawei Push feature gate', () => {
  it('omits push.huawei.v1 when unconfigured or partially configured, and declares it only when fully ready', async () => {
    const unconfigured = await boot({ pushEnv: {} })
    expect(await helloFeatures(unconfigured.app, deviceSession(unconfigured.rt).accessToken)).not.toContain('push.huawei.v1')

    const partial = await boot({ pushEnv: { ...FULL_ENV, NUONUO_HUAWEI_PUSH_TOKEN_AES_KEY: '' } })
    expect(await helloFeatures(partial.app, deviceSession(partial.rt).accessToken)).not.toContain('push.huawei.v1')

    const badKey = await boot({ pushEnv: { ...FULL_ENV, NUONUO_HUAWEI_PUSH_PRIVATE_KEY: 'not a private key' } })
    expect(await helloFeatures(badKey.app, deviceSession(badKey.rt).accessToken)).not.toContain('push.huawei.v1')

    const fake = fakeHuawei()
    const ready = await boot({ pushEnv: FULL_ENV, fetch: fake.fetchImpl })
    expect(await helloFeatures(ready.app, deviceSession(ready.rt).accessToken)).toContain('push.huawei.v1')
  })
})

describe('AC2/AC3: PUT /v1/devices/:deviceId/push', () => {
  it('requires Bearer auth, own device, strict whitelist validation and never echoes the token', async () => {
    const fake = fakeHuawei()
    const { rt, app } = await boot({ pushEnv: FULL_ENV, fetch: fake.fetchImpl })
    const owner = deviceSession(rt)
    const other = deviceSession(rt, ['chat', 'notices'], 'Other')
    const admin = deviceSession(rt, FULL_ADMIN_SCOPES, 'Admin')
    const deviceId = owner.device.id

    expect((await app.request(`${BASE}/v1/devices/${deviceId}/push`, { method: 'PUT', body: JSON.stringify(VALID_BODY) })).status).toBe(401)
    expect((await putPush(app, owner.accessToken, other.device.id, VALID_BODY)).status).toBe(403)
    expect((await putPush(app, admin.accessToken, deviceId, VALID_BODY)).status).toBe(403)

    const ok = await putPush(app, owner.accessToken, deviceId, { ...VALID_BODY, token: `  ${TOKEN}  ` })
    expect(ok.status).toBe(200)
    const body = await ok.json() as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['environment', 'ok', 'platform', 'provider', 'registered', 'updatedAt', 'version'].sort())
    expect(body).toMatchObject({
      ok: true, registered: true, provider: 'huawei', platform: 'harmonyos', environment: 'production', version: 1,
    })
    expect(typeof body.updatedAt).toBe('number')
    const okText = JSON.stringify(body)
    expect(okText).not.toContain(TOKEN)
    expect(okText).not.toContain(createHmac('sha256', PEPPER).update(TOKEN).digest('hex'))

    const rows = rt.store.db.select().from(schema.pushRegistrations).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.tokenDigest).toBe(createHmac('sha256', PEPPER).update(TOKEN).digest('hex'))
    expect(rows[0]!.tokenCiphertext).not.toContain(TOKEN)
    expect(JSON.stringify(rows[0])).not.toContain(TOKEN)
    expect(decryptPushToken(TEST_AES_KEY, {
      ciphertext: rows[0]!.tokenCiphertext, nonce: rows[0]!.tokenNonce, tag: rows[0]!.tokenTag,
    })).toBe(TOKEN)

    // Debug builds with the allowlisted bundle are accepted too.
    const debug = await putPush(app, owner.accessToken, deviceId, { ...VALID_BODY, token: TOKEN_2, environment: 'debug' })
    expect(debug.status).toBe(200)
    expect(await debug.json()).toMatchObject({ environment: 'debug', version: 2 })

    const badCases: Record<string, unknown>[] = [
      { ...VALID_BODY, provider: 'apns' },
      { ...VALID_BODY, platform: 'android' },
      { ...VALID_BODY, token: 'short-token' },
      { ...VALID_BODY, token: 'x'.repeat(513) },
      { ...VALID_BODY, bundleName: 'com.evil.App' },
      { ...VALID_BODY, environment: 'staging' },
      { ...VALID_BODY, extra: true },
    ]
    for (const bad of badCases) {
      const res = await putPush(app, owner.accessToken, deviceId, bad)
      expect(res.status, JSON.stringify(bad).slice(0, 60)).toBe(400)
      const text = await res.text()
      expect(text).not.toContain(TOKEN)
      expect(text).not.toContain(TOKEN.slice(0, 24))
    }

    // A 31-character token (after trim) is rejected.
    const shortToken = `t${'z'.repeat(30)}`
    const shortRes = await putPush(app, owner.accessToken, deviceId, { ...VALID_BODY, token: ` ${shortToken} ` })
    expect(shortRes.status).toBe(400)
    expect(await shortRes.text()).not.toContain(shortToken)

    // Unknown keys never echo their original value or token-like key names back in the error message.
    const unknownValue = `Bearer ${TOKEN} 密码是hunter2`
    const unknownRes = await putPush(app, owner.accessToken, deviceId, { ...VALID_BODY, extra: unknownValue })
    expect(unknownRes.status).toBe(400)
    const unknownText = await unknownRes.text()
    expect(unknownText).not.toContain(TOKEN)
    expect(unknownText).not.toContain('hunter2')
    expect(unknownText).not.toContain('extra')

    const tokenKeyRes = await putPush(app, owner.accessToken, deviceId, { ...VALID_BODY, [TOKEN]: 'leaked-value' })
    expect(tokenKeyRes.status).toBe(400)
    const tokenKeyText = await tokenKeyRes.text()
    expect(tokenKeyText).not.toContain(TOKEN)
    expect(tokenKeyText).not.toContain('leaked-value')

    // Malformed known fields with a token-like value are also sanitized.
    const badTokenRes = await putPush(app, owner.accessToken, deviceId, { ...VALID_BODY, token: { leaked: TOKEN } })
    expect(badTokenRes.status).toBe(400)
    expect(await badTokenRes.text()).not.toContain(TOKEN)
  })

  it('keeps same-token PUT idempotent, bumps version on rotation, and revokes the old binding on cross-device move', async () => {
    const fake = fakeHuawei()
    const { rt, app } = await boot({ pushEnv: FULL_ENV, fetch: fake.fetchImpl })
    const deviceA = deviceSession(rt, ['chat', 'notices'].filter(s => s !== 'notices'), 'A')
    const deviceB = deviceSession(rt, ['chat', 'notices'], 'B')

    const first = await (await putPush(app, deviceA.accessToken, deviceA.device.id, VALID_BODY)).json() as any
    await new Promise(resolve => setTimeout(resolve, 5))
    const repeat = await (await putPush(app, deviceA.accessToken, deviceA.device.id, VALID_BODY)).json() as any
    expect(repeat.version).toBe(first.version)
    expect(repeat.updatedAt).toBeGreaterThanOrEqual(first.updatedAt)
    expect(rt.store.db.select().from(schema.pushRegistrations).all().filter(r => r.revokedAt === null)).toHaveLength(1)

    const rotated = await (await putPush(app, deviceA.accessToken, deviceA.device.id, { ...VALID_BODY, token: TOKEN_2 })).json() as any
    expect(rotated.version).toBe(first.version + 1)

    const moved = await putPush(app, deviceB.accessToken, deviceB.device.id, { ...VALID_BODY, token: TOKEN_2 })
    expect(moved.status).toBe(200)
    const rows = rt.store.db.select().from(schema.pushRegistrations).all()
    const rowA = rows.find(r => r.deviceId === deviceA.device.id)!
    const rowB = rows.find(r => r.deviceId === deviceB.device.id)!
    expect(rowA.revokedAt).not.toBeNull()
    expect(rowB.revokedAt).toBeNull()
    expect(rows.filter(r => r.revokedAt === null)).toHaveLength(1)
  })

  it('returns 409 push_not_configured when Huawei Push is not configured', async () => {
    const { rt, app } = await boot({ pushEnv: {} })
    const owner = deviceSession(rt)
    const res = await putPush(app, owner.accessToken, owner.device.id, VALID_BODY)
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: { code: 'push_not_configured' } })
    // DELETE remains idempotent even when unconfigured.
    const del = await call(app, `/v1/devices/${owner.device.id}/push`, owner.accessToken, { method: 'DELETE' })
    expect(del.status).toBe(200)
  })
})

describe('AC4: DELETE and lifecycle cascades', () => {
  it('allows owner or admin idempotent DELETE and rejects other devices', async () => {
    const fake = fakeHuawei()
    const { rt, app } = await boot({ pushEnv: FULL_ENV, fetch: fake.fetchImpl })
    const owner = deviceSession(rt)
    const other = deviceSession(rt, ['chat', 'notices'], 'Other')
    const admin = deviceSession(rt, FULL_ADMIN_SCOPES, 'Admin')
    const deviceId = owner.device.id
    await putPush(app, owner.accessToken, deviceId, VALID_BODY)

    expect((await call(app, `/v1/devices/${deviceId}/push`, other.accessToken, { method: 'DELETE' })).status).toBe(403)

    const first = await call(app, `/v1/devices/${deviceId}/push`, owner.accessToken, { method: 'DELETE' })
    expect(first.status).toBe(200)
    const firstBody = await first.json() as any
    expect(firstBody).toMatchObject({ ok: true, unregistered: true })
    expect(rt.store.db.select().from(schema.pushRegistrations).all()[0]!.revokedAt).not.toBeNull()

    await new Promise(resolve => setTimeout(resolve, 5))
    const second = await call(app, `/v1/devices/${deviceId}/push`, owner.accessToken, { method: 'DELETE' })
    expect(second.status).toBe(200)
    expect((await second.json() as any).updatedAt).toBe(firstBody.updatedAt)

    await putPush(app, owner.accessToken, deviceId, { ...VALID_BODY, token: TOKEN_2 })
    const adminDelete = await call(app, `/v1/devices/${deviceId}/push`, admin.accessToken, { method: 'DELETE' })
    expect(adminDelete.status).toBe(200)
    expect(rt.push.activeRegistrationFor(deviceId)).toBeUndefined()
  })

  it('cascades revocation on logout, device removal and refresh-token replay', async () => {
    const fake = fakeHuawei()
    const { rt, app } = await boot({ pushEnv: FULL_ENV, fetch: fake.fetchImpl })

    // 1. logout with no remaining active session
    const a = deviceSession(rt)
    await putPush(app, a.accessToken, a.device.id, VALID_BODY)
    expect(rt.push.activeRegistrationFor(a.device.id)).toBeDefined()
    const logout = await call(app, '/v1/auth/logout', a.accessToken, { method: 'POST' })
    expect(logout.status).toBe(204)
    expect(rt.push.activeRegistrationFor(a.device.id)).toBeUndefined()

    // 2. admin device removal
    const admin = deviceSession(rt, FULL_ADMIN_SCOPES, 'Admin')
    const b = deviceSession(rt, ['chat', 'notices'], 'B')
    await putPush(app, b.accessToken, b.device.id, { ...VALID_BODY, token: TOKEN_2 })
    expect(rt.push.activeRegistrationFor(b.device.id)).toBeDefined()
    const remove = await call(app, `/v1/devices/${b.device.id}`, admin.accessToken, { method: 'DELETE' })
    expect(remove.status).toBe(204)
    expect(rt.push.activeRegistrationFor(b.device.id)).toBeUndefined()

    // 3. refresh token replay revokes the family and cascades to push
    const c = deviceSession(rt, ['chat', 'notices'], 'C')
    const tokenC = `push_token_${'e'.repeat(40)}`
    await putPush(app, c.accessToken, c.device.id, { ...VALID_BODY, token: tokenC })
    expect(rt.push.activeRegistrationFor(c.device.id)).toBeDefined()
    const refreshed = await call(app, '/v1/auth/refresh', undefined, {
      method: 'POST', body: JSON.stringify({ refreshToken: c.refreshToken }),
    })
    expect(refreshed.status).toBe(200)
    const replay = await call(app, '/v1/auth/refresh', undefined, {
      method: 'POST', body: JSON.stringify({ refreshToken: c.refreshToken }), headers: { 'user-agent': 'replay-check' },
    })
    expect(replay.status).toBe(401)
    expect(await replay.json()).toMatchObject({ error: { code: 'token_reused' } })
    expect(rt.push.activeRegistrationFor(c.device.id)).toBeUndefined()
  })
})

describe('AC5/AC6/AC7/AC9: test trigger, V3 payload, idempotency and sanitized receipts', () => {
  it('triggers idempotent test pushes, sends fixed V3 payloads and exposes sanitized delivery queries', async () => {
    const fake = fakeHuawei()
    const { rt, app } = await boot({ pushEnv: FULL_ENV, fetch: fake.fetchImpl })
    const owner = deviceSession(rt)
    const other = deviceSession(rt, ['chat', 'notices'], 'Other')
    const admin = deviceSession(rt, FULL_ADMIN_SCOPES, 'Admin')
    const deviceId = owner.device.id

    const unregistered = await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, { method: 'POST', body: JSON.stringify({}) })
    expect(unregistered.status).toBe(404)
    expect(await unregistered.json()).toMatchObject({ error: { code: 'push_not_registered' } })

    expect((await putPush(app, owner.accessToken, deviceId, VALID_BODY)).status).toBe(200)

    expect((await call(app, `/v1/devices/${deviceId}/push/test`, other.accessToken, { method: 'POST', body: JSON.stringify({}) })).status).toBe(403)
    expect((await call(app, `/v1/devices/${deviceId}/push/test`, admin.accessToken, { method: 'POST', body: JSON.stringify({ idempotencyKey: 'admin-test-1' }) })).status).toBe(200)

    const before = fake.state.sendCalls
    const sendsBefore = fake.requests.filter(r => r.url.includes('/messages:send')).length
    const firstRes = await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, {
      method: 'POST', body: JSON.stringify({ idempotencyKey: 'test-key-1' }),
    })
    expect(firstRes.status).toBe(200)
    const first = await firstRes.json() as any
    expect(first).toMatchObject({
      ok: true, deduplicated: false,
      delivery: { idempotencyKey: 'test-key-1', status: 'accepted', code: '80000000', reasonKey: 'ok', attempt: 1, testMessage: true },
    })
    expect(first.delivery.requestId).toBeTruthy()
    expect(JSON.stringify(first)).not.toContain(TOKEN)

    const oauthReq = fake.requests.find(r => r.url.includes('/oauth2/v3/token'))!
    expect(oauthReq.method).toBe('POST')
    expect(oauthReq.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(oauthReq.body).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer')
    const sends = fake.requests.filter(r => r.url.includes('/messages:send'))
    expect(sends).toHaveLength(sendsBefore + 1)
    const sendReq = sends.at(-1)!
    expect(sendReq.url).toBe('https://push-api.cloud.huawei.com/v3/test-project-id/messages:send')
    expect(sendReq.headers.authorization).toMatch(/^Bearer access-\d+$/)
    expect(sendReq.headers.authorization).not.toContain('eyJ')
    expect(sendReq.headers['push-type']).toBe('0')
    const payload = JSON.parse(sendReq.body)
    expect(payload.validate_only).toBe(false)
    expect(payload.message.token).toEqual([TOKEN])
    expect(payload.message.notification.category).toBe('MARKETING')
    expect(payload.message.notification.clickAction).toEqual({ actionType: 0 })
    expect(payload.message.notification).not.toHaveProperty('action')
    expect(payload.message.notification.title).toBe('糯糯')
    expect(payload.message.notification.body).toBe('这是一条测试通知。')
    expect(payload.message.notification.title).not.toContain(TOKEN)
    expect(payload.message.notification.body).not.toContain(TOKEN)
    expect(payload.message.pushOptions.testMessage).toBe(true)
    expect(typeof payload.message.pushOptions.ttl).toBe('string')
    expect(sendReq.body).not.toContain('PUSH_TEST_PERMISSIONS')

    // Same explicit idempotency key deduplicates and never sends again.
    const duplicateRes = await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, {
      method: 'POST', body: JSON.stringify({ idempotencyKey: 'test-key-1' }),
    })
    const duplicate = await duplicateRes.json() as any
    expect(duplicate).toMatchObject({ ok: true, deduplicated: true })
    expect(duplicate.delivery.requestId).toBe(first.delivery.requestId)
    expect(fake.state.sendCalls).toBe(before + 1)

    // A new key triggers a new send; omitted keys are repeatable too.
    const secondRes = await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, {
      method: 'POST', body: JSON.stringify({ idempotencyKey: 'test-key-2', testMessage: false }),
    })
    const second = await secondRes.json() as any
    expect(second.delivery.requestId).not.toBe(first.delivery.requestId)
    expect(fake.state.sendCalls).toBe(before + 2)
    await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, { method: 'POST', body: JSON.stringify({}) })
    await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, { method: 'POST', body: JSON.stringify({}) })
    expect(fake.state.sendCalls).toBe(before + 4)

    // Clients cannot inject title/body/action/uri/clickAction: the server keeps fixed test copy.
    const forbiddenExtras: Record<string, unknown>[] = [
      { title: '自定义标题' },
      { body: '自定义正文' },
      { action: 'com.example.ACTION' },
      { uri: 'https://example.test/x' },
      { clickAction: { actionType: 1 } },
      { title: `审批 ${TOKEN}` },
    ]
    for (const [index, extra] of forbiddenExtras.entries()) {
      const key = `reject-extra-${index}`
      const rejected = await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, {
        method: 'POST', body: JSON.stringify({ idempotencyKey: key, ...extra }),
      })
      expect(rejected.status, JSON.stringify(extra)).toBe(400)
      expect(await rejected.text()).not.toContain(TOKEN)
      expect(rt.push.findDeliveryByKey(key)).toBeUndefined()
    }
    expect(fake.state.sendCalls).toBe(before + 4)

    // Owner delivery query: sanitized fields only, filters work.
    const queryRes = await call(app, `/v1/devices/${deviceId}/push/deliveries?requestId=${encodeURIComponent(first.delivery.requestId)}`, owner.accessToken)
    expect(queryRes.status).toBe(200)
    const query = await queryRes.json() as { deliveries: any[] }
    expect(query.deliveries).toHaveLength(1)
    expect(query.deliveries[0]).toMatchObject({ idempotencyKey: 'test-key-1', status: 'accepted', requestId: first.delivery.requestId })
    expect(Object.keys(query.deliveries[0]).sort()).toEqual([
      'attempt', 'code', 'createdAt', 'deviceId', 'id', 'idempotencyKey', 'provider', 'reasonKey', 'requestId', 'status', 'testMessage', 'updatedAt',
    ])
    expect(JSON.stringify(query)).not.toContain(TOKEN)
    expect((await call(app, `/v1/devices/${deviceId}/push/deliveries`, other.accessToken)).status).toBe(403)
    expect((await call(app, `/v1/devices/${deviceId}/push/deliveries`, admin.accessToken)).status).toBe(200)
    expect((await call(app, `/v1/devices/${deviceId}/push/deliveries?idempotencyKey=test-key-2`, owner.accessToken)).status).toBe(200)

    // Admin global query; non-admin is denied by RBAC.
    const global = await call(app, `/v1/push/deliveries?requestId=${encodeURIComponent(first.delivery.requestId)}`, admin.accessToken)
    expect(global.status).toBe(200)
    expect(((await global.json()) as any).deliveries).toHaveLength(1)
    expect((await call(app, '/v1/push/deliveries', owner.accessToken)).status).toBe(403)

    // exportAll never includes push ciphertext or receipts.
    const exported = exportAll(rt.store, { app: 'nuonuo' })
    expect(exported).not.toHaveProperty('push_registrations')
    expect(exported).not.toHaveProperty('push_deliveries')
    expect(JSON.stringify(exported)).not.toContain(TOKEN)
  })

  it('returns 409 for test trigger when unconfigured', async () => {
    const { rt, app } = await boot({ pushEnv: {} })
    const owner = deviceSession(rt)
    const res = await call(app, `/v1/devices/${owner.device.id}/push/test`, owner.accessToken, { method: 'POST', body: JSON.stringify({}) })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: { code: 'push_not_configured' } })
  })

  it('sanitizes invalid-token receipts, revokes the registration immediately and stops further sends', async () => {
    const fake = fakeHuawei((_req, state) => jsonResponse({
      code: '80100000',
      msg: JSON.stringify({ success: 0, failure: 1, illegalTokens: [TOKEN] }),
      requestId: `rid-bad-${state.sendCalls}`,
    }))
    const { rt, app } = await boot({ pushEnv: FULL_ENV, fetch: fake.fetchImpl })
    const owner = deviceSession(rt)
    const deviceId = owner.device.id
    await putPush(app, owner.accessToken, deviceId, VALID_BODY)

    const res = await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, {
      method: 'POST', body: JSON.stringify({ idempotencyKey: 'bad-token-1' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.delivery).toMatchObject({
      status: 'invalidated', code: '80100000', reasonKey: 'illegalTokens', attempt: 1, requestId: 'rid-bad-1',
    })
    expect(JSON.stringify(body)).not.toContain(TOKEN)
    expect(fake.state.sendCalls).toBe(1)

    // Registration is revoked; delivery rows contain no raw token or Huawei msg.
    expect(rt.push.activeRegistrationFor(deviceId)).toBeUndefined()
    const deliveries = rt.store.sqlite.prepare('SELECT * FROM push_deliveries').all()
    expect(JSON.stringify(deliveries)).not.toContain(TOKEN)
    expect(JSON.stringify(deliveries)).not.toContain('illegalTokens":["')
    expect(JSON.stringify(rt.store.db.select().from(schema.pushRegistrations).all())).not.toContain(TOKEN)

    const next = await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, {
      method: 'POST', body: JSON.stringify({ idempotencyKey: 'bad-token-2' }),
    })
    expect(next.status).toBe(404)
    expect(fake.state.sendCalls).toBe(1)
  })

  it('schedules a transient failure at 1s and completes on retry with the same delivery', async () => {
    const fake = fakeHuawei((_req, state) => {
      if (state.sendCalls === 1) return jsonResponse({ msg: 'bad gateway' }, 503)
      return jsonResponse({ code: '80000000', msg: 'Success', requestId: 'req-retry-ok' })
    })
    const { rt, app } = await boot({ pushEnv: FULL_ENV, fetch: fake.fetchImpl })
    const owner = deviceSession(rt)
    const deviceId = owner.device.id
    await putPush(app, owner.accessToken, deviceId, VALID_BODY)

    const res = await call(app, `/v1/devices/${deviceId}/push/test`, owner.accessToken, {
      method: 'POST', body: JSON.stringify({ idempotencyKey: 'transient-1' }),
    })
    const body = await res.json() as any
    expect(body.delivery).toMatchObject({ status: 'pending', attempt: 1, reasonKey: 'http_503' })
    const effect = rt.store.sqlite.prepare("SELECT due_at FROM effects WHERE kind = 'push.send'").get() as { due_at: number } | undefined
    expect(effect).toBeDefined()
    expect(effect!.due_at - Date.now()).toBeGreaterThan(0)
    expect(effect!.due_at - Date.now()).toBeLessThanOrEqual(1200)

    await new Promise(resolve => setTimeout(resolve, 1150))
    await rt.effects.tick()
    const done = rt.push.getDelivery(body.delivery.id)!
    expect(done).toMatchObject({ status: 'accepted', attempt: 2, requestId: 'req-retry-ok', reasonKey: 'ok' })
    expect(fake.state.sendCalls).toBe(2)
  })
})
