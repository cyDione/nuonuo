import { constants, createHmac, generateKeyPairSync, verify } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { Effects, openStore, schema, type Store } from '@nuonuo/db'
import { workerEnv } from '@nuonuo/agent-runtime'
import { loadHuaweiPushConfig, parsePushAesKey, type HuaweiPushConfig } from './push-config'
import { decryptPushToken, encryptPushToken, sanitizePushText, sanitizeReasonKey, stripKnownSecrets, tokenDigest } from './push-crypto'
import {
  buildHuaweiPayload,
  HuaweiPushClient,
  HUAWEI_PUSH_RETRY_DELAYS_MS,
  type HuaweiSendResult,
} from './push-huawei'
import { PushService, pushNoticeSink } from './push-service'

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const TEST_AES_KEY = Buffer.alloc(32, 9)
const FULL_ENV: NodeJS.ProcessEnv = {
  NUONUO_HUAWEI_PUSH_PROJECT_ID: 'test-project-id',
  NUONUO_HUAWEI_PUSH_KEY_ID: 'test-key-id',
  NUONUO_HUAWEI_PUSH_SUB_ACCOUNT: 'test-sub-account',
  NUONUO_HUAWEI_PUSH_PRIVATE_KEY: TEST_PRIVATE_KEY,
  NUONUO_HUAWEI_PUSH_TOKEN_PEPPER: 'test-pepper-placeholder',
  NUONUO_HUAWEI_PUSH_TOKEN_AES_KEY: TEST_AES_KEY.toString('base64'),
  NUONUO_HUAWEI_PUSH_OAUTH_URL: 'https://oauth-login.cloud.huawei.com/oauth2/v3/token',
  NUONUO_HUAWEI_PUSH_API_BASE: 'https://push-api.cloud.huawei.com',
}
const TOKEN = `push_token_${'a'.repeat(40)}`
const TOKEN_2 = `push_token_${'b'.repeat(40)}`

function testConfig(overrides: Partial<HuaweiPushConfig> = {}): HuaweiPushConfig {
  const loaded = loadHuaweiPushConfig(FULL_ENV)
  if (!loaded.config) throw new Error('test config missing')
  return { ...loaded.config, ...overrides }
}

interface RecordedRequest { url: string; method: string; headers: Record<string, string>; body: string }

function fakeFetch(handler: (req: RecordedRequest, index: number) => Response | Promise<Response>) {
  const requests: RecordedRequest[] = []
  const fetchImpl = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input.url)
    const headers: Record<string, string> = {}
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k.toLowerCase()] = String(v)
    }
    const body = typeof init?.body === 'string' ? init.body : ''
    const req: RecordedRequest = { url, method: String(init?.method ?? 'GET'), headers, body }
    requests.push(req)
    return handler(req, requests.length - 1)
  }) as typeof fetch
  return { fetchImpl, requests }
}

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

function defaultHuaweiHandler(req: RecordedRequest, index: number): Response {
  if (req.url.includes('/oauth2/v3/token')) {
    return jsonResponse({ access_token: `oauth-access-token-${index}`, expires_in: 3600, token_type: 'Bearer' })
  }
  return jsonResponse({ code: '80000000', msg: 'Success', requestId: `req-${index}` })
}

describe('Huawei Push configuration', () => {
  it('is ready only with all four service account fields, pepper, 32-byte AES key and valid endpoints', () => {
    expect(loadHuaweiPushConfig(FULL_ENV).ready).toBe(true)
    expect(loadHuaweiPushConfig({}).ready).toBe(false)
    for (const key of [
      'NUONUO_HUAWEI_PUSH_PROJECT_ID',
      'NUONUO_HUAWEI_PUSH_KEY_ID',
      'NUONUO_HUAWEI_PUSH_SUB_ACCOUNT',
      'NUONUO_HUAWEI_PUSH_PRIVATE_KEY',
      'NUONUO_HUAWEI_PUSH_TOKEN_PEPPER',
      'NUONUO_HUAWEI_PUSH_TOKEN_AES_KEY',
    ]) {
      const env = { ...FULL_ENV }
      delete env[key]
      expect(loadHuaweiPushConfig(env).ready, key).toBe(false)
    }
  })

  it('rejects malformed private keys, wrong-size AES keys and invalid endpoints', () => {
    expect(loadHuaweiPushConfig({ ...FULL_ENV, NUONUO_HUAWEI_PUSH_PRIVATE_KEY: 'not-a-key' }).ready).toBe(false)
    expect(loadHuaweiPushConfig({ ...FULL_ENV, NUONUO_HUAWEI_PUSH_TOKEN_AES_KEY: Buffer.alloc(16, 1).toString('base64') }).ready).toBe(false)
    expect(loadHuaweiPushConfig({ ...FULL_ENV, NUONUO_HUAWEI_PUSH_TOKEN_PEPPER: '   ' }).ready).toBe(false)
    expect(loadHuaweiPushConfig({ ...FULL_ENV, NUONUO_HUAWEI_PUSH_OAUTH_URL: 'not-a-url' }).ready).toBe(false)
    expect(loadHuaweiPushConfig({ ...FULL_ENV, NUONUO_HUAWEI_PUSH_API_BASE: 'ftp://bad' }).ready).toBe(false)
  })

  it('requires HTTPS endpoints without credentials, query strings or fragments', () => {
    for (const bad of [
      'http://oauth-login.cloud.huawei.com/oauth2/v3/token',
      'http://push-api.cloud.huawei.com',
      'https://user:pass@oauth-login.cloud.huawei.com/oauth2/v3/token',
      'https://user@push-api.cloud.huawei.com',
      'https://oauth-login.cloud.huawei.com/oauth2/v3/token?debug=1',
      'https://push-api.cloud.huawei.com#fragment',
    ]) {
      expect(loadHuaweiPushConfig({ ...FULL_ENV, NUONUO_HUAWEI_PUSH_OAUTH_URL: bad }).ready, bad).toBe(false)
      expect(loadHuaweiPushConfig({ ...FULL_ENV, NUONUO_HUAWEI_PUSH_API_BASE: bad }).ready, bad).toBe(false)
    }
    expect(loadHuaweiPushConfig({ ...FULL_ENV, NUONUO_HUAWEI_PUSH_OAUTH_URL: 'https://oauth.example.test/token' }).ready).toBe(true)
    expect(loadHuaweiPushConfig({ ...FULL_ENV, NUONUO_HUAWEI_PUSH_API_BASE: 'https://push.example.test' }).ready).toBe(true)
  })

  it('accepts the service account JSON blob and always keeps the default bundle allowlist', () => {
    const env: NodeJS.ProcessEnv = {
      NUONUO_HUAWEI_PUSH_SERVICE_ACCOUNT: JSON.stringify({
        project_id: 'json-project',
        key_id: 'json-key',
        sub_account: 'json-sub',
        private_key: TEST_PRIVATE_KEY,
      }),
      NUONUO_HUAWEI_PUSH_TOKEN_PEPPER: 'pepper',
      NUONUO_HUAWEI_PUSH_TOKEN_AES_KEY: TEST_AES_KEY.toString('hex'),
      NUONUO_HUAWEI_PUSH_BUNDLE_ALLOWLIST: 'com.example.Extra',
    }
    const loaded = loadHuaweiPushConfig(env)
    expect(loaded.ready).toBe(true)
    expect(loaded.config).toMatchObject({ projectId: 'json-project', keyId: 'json-key', subAccount: 'json-sub' })
    expect(loaded.config?.bundleAllowlist).toEqual(['com.nuonuo.DioneStudio', 'com.example.Extra'])
  })

  it('parses 32-byte AES keys from base64, base64url, hex and raw text', () => {
    expect(parsePushAesKey(TEST_AES_KEY.toString('base64'))?.equals(TEST_AES_KEY)).toBe(true)
    expect(parsePushAesKey(TEST_AES_KEY.toString('base64url'))?.equals(TEST_AES_KEY)).toBe(true)
    expect(parsePushAesKey(TEST_AES_KEY.toString('hex'))?.equals(TEST_AES_KEY)).toBe(true)
    expect(parsePushAesKey('k'.repeat(32))?.length).toBe(32)
    expect(parsePushAesKey('too-short')).toBeUndefined()
    expect(parsePushAesKey(undefined)).toBeUndefined()
  })
})

describe('Push token cryptography and redaction', () => {
  it('indexes tokens with HMAC-SHA256(pepper) and never leaks the raw value', () => {
    const pepper = Buffer.from('pepper-one')
    const digest = tokenDigest(pepper, TOKEN)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(digest).toBe(createHmac('sha256', pepper).update(TOKEN).digest('hex'))
    expect(digest).not.toContain(TOKEN)
    expect(tokenDigest(pepper, TOKEN_2)).not.toBe(digest)
    expect(tokenDigest(Buffer.from('pepper-two'), TOKEN)).not.toBe(digest)
  })

  it('encrypts tokens with AES-256-GCM, random nonces and authenticated tags', () => {
    const first = encryptPushToken(TEST_AES_KEY, TOKEN)
    const second = encryptPushToken(TEST_AES_KEY, TOKEN)
    expect(first.nonce).not.toBe(second.nonce)
    expect(first.ciphertext).not.toBe(second.ciphertext)
    expect(first.ciphertext).not.toContain(TOKEN)
    expect(decryptPushToken(TEST_AES_KEY, first)).toBe(TOKEN)
    expect(decryptPushToken(TEST_AES_KEY, second)).toBe(TOKEN)
    // Tampered tag / wrong key fail closed.
    expect(() => decryptPushToken(TEST_AES_KEY, { ...first, tag: Buffer.alloc(16, 1).toString('base64') })).toThrow()
    expect(() => decryptPushToken(Buffer.alloc(32, 3), first)).toThrow()
  })

  it('strips tokens, bearer credentials and credential-like assignments from text', () => {
    const dirty = `通知 ${TOKEN} Authorization: Bearer abc.def token=secret-value nna_abc.def`
    const clean = stripKnownSecrets(dirty, [TOKEN])
    expect(clean).not.toContain(TOKEN)
    expect(clean).not.toContain('abc.def')
    expect(clean).not.toContain('secret-value')
    expect(sanitizePushText(`${TOKEN}   hello\nworld`, [TOKEN])).toBe('[REDACTED] hello world')
    expect(sanitizeReasonKey('noRight')).toBe('noRight')
    expect(sanitizeReasonKey('token with spaces')).toBeUndefined()
    expect(sanitizeReasonKey(`reason ${TOKEN}`, [TOKEN])).toBeUndefined()
  })

  it('strips URL-encoded tokens, JWTs, PEM keys, provider key prefixes and natural-language passphrases', () => {
    const secret = 'push/token+with=chars'
    const encoded = encodeURIComponent(secret)
    expect(stripKnownSecrets(`echo ${encoded}`, [secret])).not.toContain(encoded)

    const jwt = 'eyJhbGciOiJQUzI1NiJ9.eyJpc3MiOiJzdWIifQ.c2lnbmF0dXJl'
    const pem = `-----BEGIN PRIVATE KEY-----\nMIIE${'A'.repeat(40)}\n-----END PRIVATE KEY-----`
    const samples = [
      jwt,
      pem,
      'sk-live-1234567890abcdef',
      'ghp_1234567890abcdefABCDEF',
      'gho_1234567890abcdefABCDEF',
      'ghu_1234567890abcdefABCDEF',
      'ghs_1234567890abcdefABCDEF',
      'github_pat_11ABCDEF_0123456789abcdef',
      'xoxb-1234567890-abcdef',
      'AKIAIOSFODNN7EXAMPLE',
      '密码是abc12345',
      '口令：hunter2',
      '密钥为 sk-hidden-value',
      '私钥=my-private-material',
      '令牌 token-123456',
      '验证码 123456',
      'password is hunter2',
    ]
    for (const sample of samples) {
      const cleaned = stripKnownSecrets(`通知 ${sample} 结束`, [secret])
      expect(cleaned, sample).toContain('[REDACTED]')
      expect(cleaned, sample).not.toContain('1234567890abcdef')
      expect(cleaned, sample).not.toContain('abc12345')
      expect(cleaned, sample).not.toContain('hunter2')
      expect(cleaned, sample).not.toContain('my-private-material')
      expect(cleaned, sample).not.toContain('token-123456')
      expect(cleaned, sample).not.toContain('123456')
      expect(cleaned, sample).not.toContain('MIIE')
      expect(cleaned, sample).not.toContain(jwt)
      expect(cleaned, sample).not.toContain('AKIAIOSFODNN7EXAMPLE')
      expect(cleaned, sample).not.toContain('sk-live')
    }
  })

  it('removes the whole Huawei Push environment namespace from worker shells', () => {
    const env = workerEnv({}, {
      PATH: '/bin',
      NUONUO_HUAWEI_PUSH_PROJECT_ID: 'p',
      NUONUO_HUAWEI_PUSH_KEY_ID: 'k',
      NUONUO_HUAWEI_PUSH_SUB_ACCOUNT: 's',
      NUONUO_HUAWEI_PUSH_PRIVATE_KEY: TEST_PRIVATE_KEY,
      NUONUO_HUAWEI_PUSH_TOKEN_PEPPER: 'pepper',
      NUONUO_HUAWEI_PUSH_TOKEN_AES_KEY: TEST_AES_KEY.toString('base64'),
      NUONUO_HUAWEI_PUSH_BUNDLE_ALLOWLIST: 'com.nuonuo.DioneStudio',
      NUONUO_HUAWEI_PUSH_OAUTH_URL: 'https://oauth-login.cloud.huawei.com/oauth2/v3/token',
      NUONUO_HUAWEI_PUSH_API_BASE: 'https://push-api.cloud.huawei.com',
    })
    expect(env).toEqual({ PATH: '/bin', NUONUO_WORKER: '1' })
  })
})

describe('Huawei Push V3 payload and client', () => {
  it('builds a fixed ALERT payload with clickAction.actionType=0 and scrubbed title/body', () => {
    const payload = buildHuaweiPayload(TOKEN, {
      title: `审批 ${TOKEN}`,
      body: 'Bearer secret-token should go',
      testMessage: false,
    })
    const message = payload.message as any
    expect(payload.validate_only).toBe(false)
    expect(message.token).toEqual([TOKEN])
    expect(message.notification.category).toBe('MARKETING')
    expect(message.notification.clickAction).toEqual({ actionType: 0 })
    expect(message.notification).not.toHaveProperty('action')
    expect(message.notification.title).not.toContain(TOKEN)
    expect(message.notification.body).not.toContain('secret-token')
    expect(message.pushOptions).toEqual({ testMessage: false, ttl: '3600s' })
    expect(JSON.stringify(payload)).not.toContain('PUSH_TEST_PERMISSIONS')
  })

  it('signs a PS256 JWT assertion with kid/typ/fixed official aud and refreshes it 300 seconds before expiry', () => {
    let now = 1_798_700_000_000
    // Even when the OAuth request endpoint is overridden, the assertion audience stays Huawei's official token URL.
    const client = new HuaweiPushClient({
      config: testConfig({ oauthUrl: 'https://oauth.example.test/oauth2/v3/token' }),
      fetch: fakeFetch(defaultHuaweiHandler).fetchImpl,
      now: () => now,
    })
    const first = client.jwtAssertion()
    const [headerB64, payloadB64, sigB64] = first.split('.')
    const header = JSON.parse(Buffer.from(headerB64!, 'base64url').toString('utf8'))
    const payload = JSON.parse(Buffer.from(payloadB64!, 'base64url').toString('utf8'))
    expect(header).toEqual({ kid: 'test-key-id', typ: 'JWT', alg: 'PS256' })
    expect(payload.iss).toBe('test-sub-account')
    expect(payload.aud).toBe('https://oauth-login.cloud.huawei.com/oauth2/v3/token')
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(3600)
    expect(payload.exp - payload.iat).toBe(3600)
    expect(verify('sha256', Buffer.from(`${headerB64}.${payloadB64}`), {
      key: TEST_PUBLIC_KEY,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    }, Buffer.from(sigB64!, 'base64url'))).toBe(true)

    // Reused while more than 300 seconds remain, regenerated at the 300-second boundary.
    expect(client.jwtAssertion()).toBe(first)
    now += 3299 * 1000
    expect(client.jwtAssertion()).toBe(first)
    now += 1000
    const refreshed = client.jwtAssertion()
    expect(refreshed).not.toBe(first)
  })

  it('exchanges the PS256 assertion for an access_token and sends V3 with Bearer access_token + push-type: 0', async () => {
    const requests = fakeFetch(defaultHuaweiHandler)
    let now = 1_798_700_000_000
    const config = testConfig()
    const client = new HuaweiPushClient({ config, fetch: requests.fetchImpl, now: () => now })
    const result = await client.send(TOKEN, { title: '糯糯', body: '有一条新的待处理事项', testMessage: false })
    expect(result).toMatchObject({ outcome: 'accepted', code: '80000000', requestId: 'req-1', reasonKey: 'ok' })

    expect(requests.requests).toHaveLength(2)
    const [oauth, send] = requests.requests
    expect(oauth!.url).toBe('https://oauth-login.cloud.huawei.com/oauth2/v3/token')
    expect(oauth!.method).toBe('POST')
    expect(oauth!.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(oauth!.body).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer')
    const assertion = decodeURIComponent(/assertion=([^&]+)/.exec(oauth!.body)![1]!)
    expect(JSON.parse(Buffer.from(assertion.split('.')[0]!, 'base64url').toString('utf8')).alg).toBe('PS256')

    expect(send!.url).toBe('https://push-api.cloud.huawei.com/v3/test-project-id/messages:send')
    expect(send!.headers.authorization).toBe('Bearer oauth-access-token-0')
    expect(send!.headers.authorization).not.toContain(assertion)
    expect(send!.headers['push-type']).toBe('0')
    const body = JSON.parse(send!.body)
    expect(body.message.token).toEqual([TOKEN])
    expect(body.message.notification.clickAction).toEqual({ actionType: 0 })
    expect(body.message.pushOptions.testMessage).toBe(false)

    // Cached access token: a second send makes no new OAuth call.
    await client.send(TOKEN, { title: '糯糯', body: 'again' })
    expect(requests.requests.filter(r => r.url.includes('/oauth2/v3/token'))).toHaveLength(1)
    // At 300 seconds before expiry the access token is refreshed with a new assertion.
    now += 3300 * 1000
    await client.send(TOKEN, { title: '糯糯', body: 'after refresh' })
    const oauthCalls = requests.requests.filter(r => r.url.includes('/oauth2/v3/token'))
    expect(oauthCalls).toHaveLength(2)
    expect(oauthCalls[1]!.body).not.toBe(oauthCalls[0]!.body)
  })

  it('re-exchanges once on 401 and retries with the new access token, then stops', async () => {
    let oauthCalls = 0
    let sendCalls = 0
    const { fetchImpl, requests } = fakeFetch(req => {
      if (req.url.includes('/oauth2/v3/token')) {
        oauthCalls++
        return jsonResponse({ access_token: `at-${oauthCalls}`, expires_in: 3600, token_type: 'Bearer' })
      }
      sendCalls++
      if (sendCalls === 1) return jsonResponse({ code: '80200003', msg: 'token expired' }, 401)
      return jsonResponse({ code: '80000000', msg: 'Success', requestId: 'rid-retry' })
    })
    const client = new HuaweiPushClient({ config: testConfig(), fetch: fetchImpl, now: () => 1_798_700_000_000 })
    const result = await client.send(TOKEN, { title: '糯糯', body: 'x' })
    expect(result).toMatchObject({ outcome: 'accepted', requestId: 'rid-retry' })
    expect(oauthCalls).toBe(2)
    expect(sendCalls).toBe(2)
    expect(requests.filter(r => r.url.includes('messages:send')).map(r => r.headers.authorization)).toEqual(['Bearer at-1', 'Bearer at-2'])

    let alwaysFailOauth = 0
    let alwaysFailSend = 0
    const failing = fakeFetch(req => {
      if (req.url.includes('/oauth2/v3/token')) {
        alwaysFailOauth++
        return jsonResponse({ access_token: `at-${alwaysFailOauth}`, expires_in: 3600, token_type: 'Bearer' })
      }
      alwaysFailSend++
      return jsonResponse({ code: '80200003', msg: 'unauthorized' }, 401)
    })
    const client2 = new HuaweiPushClient({ config: testConfig(), fetch: failing.fetchImpl, now: () => 1_798_700_000_000 })
    const second = await client2.send(TOKEN, { title: '糯糯', body: 'x' })
    expect(second).toMatchObject({ outcome: 'permanent', reasonKey: 'unauthorized', httpStatus: 401 })
    expect(alwaysFailOauth).toBe(2)
    expect(alwaysFailSend).toBe(2)
  })

  it('parses and sanitizes Huawei responses: illegalTokens echo never leaves the client', async () => {
    const scenarios: { status: number; body: unknown; expected: Partial<HuaweiSendResult> }[] = [
      {
        status: 200,
        body: { code: '80100000', msg: JSON.stringify({ success: 0, failure: 1, illegalTokens: [TOKEN] }), requestId: 'rid-bad' },
        expected: { outcome: 'invalid_token', code: '80100000', requestId: 'rid-bad', reasonKey: 'illegalTokens' },
      },
      {
        status: 400,
        body: { code: '80300007', msg: `illegal token ${TOKEN}`, requestId: 'rid-7' },
        expected: { outcome: 'invalid_token', code: '80300007', requestId: 'rid-7', reasonKey: 'tokenInvalid' },
      },
      {
        status: 200,
        body: { code: '81000001', msg: 'internal error', requestId: 'rid-1' },
        expected: { outcome: 'retryable', code: '81000001', reasonKey: 'internalError' },
      },
      {
        status: 200,
        body: { code: '80300029', msg: 'too many', requestId: 'rid-2' },
        expected: { outcome: 'retryable', code: '80300029', reasonKey: 'tooManyRequests' },
      },
      { status: 502, body: { msg: 'bad gateway' }, expected: { outcome: 'retryable', reasonKey: 'http_502' } },
      { status: 503, body: {}, expected: { outcome: 'retryable', reasonKey: 'http_503' } },
      {
        status: 400,
        body: { code: '80200003', msg: `permission denied for ${TOKEN}` },
        expected: { outcome: 'permanent', code: '80200003', reasonKey: 'authError' },
      },
    ]
    for (const scenario of scenarios) {
      const { fetchImpl } = fakeFetch(req => {
        if (req.url.includes('/oauth2/v3/token')) return jsonResponse({ access_token: 'at', expires_in: 3600 })
        return jsonResponse(scenario.body, scenario.status)
      })
      const client = new HuaweiPushClient({ config: testConfig(), fetch: fetchImpl, now: () => 1_798_700_000_000 })
      const result = await client.send(TOKEN, { title: '糯糯', body: 'x' })
      expect(result, JSON.stringify(scenario.expected)).toMatchObject(scenario.expected)
      expect(JSON.stringify(result)).not.toContain(TOKEN)
    }

    const network = fakeFetch(req => {
      if (req.url.includes('/oauth2/v3/token')) return jsonResponse({ access_token: 'at', expires_in: 3600 })
      throw new Error('socket hang up')
    })
    const client = new HuaweiPushClient({ config: testConfig(), fetch: network.fetchImpl, now: () => 1_798_700_000_000 })
    expect(await client.send(TOKEN, { title: '糯糯', body: 'x' })).toMatchObject({ outcome: 'retryable', reasonKey: 'network' })
  })

  it('classifies OAuth network/502/503 as retryable and OAuth 4xx or missing access_token as permanent', async () => {
    const cases: {
      name: string
      oauth: () => Response
      expected: Partial<HuaweiSendResult>
    }[] = [
      { name: 'network', oauth: () => { throw new Error('connect ETIMEDOUT') }, expected: { outcome: 'retryable', reasonKey: 'oauth_network' } },
      { name: '502', oauth: () => jsonResponse({ error: 'bad gateway' }, 502), expected: { outcome: 'retryable', reasonKey: 'oauth_http_502', httpStatus: 502 } },
      { name: '503', oauth: () => jsonResponse({ error: 'unavailable' }, 503), expected: { outcome: 'retryable', reasonKey: 'oauth_http_503', httpStatus: 503 } },
      { name: '400', oauth: () => jsonResponse({ error: 'invalid_request' }, 400), expected: { outcome: 'permanent', reasonKey: 'oauth_failed', httpStatus: 400 } },
      { name: '401', oauth: () => jsonResponse({ error: 'invalid_client' }, 401), expected: { outcome: 'permanent', reasonKey: 'oauth_failed', httpStatus: 401 } },
      { name: 'missing token', oauth: () => jsonResponse({ expires_in: 3600 }, 200), expected: { outcome: 'permanent', reasonKey: 'oauth_failed' } },
    ]
    for (const item of cases) {
      const { fetchImpl, requests } = fakeFetch(req => {
        if (req.url.includes('/oauth2/v3/token')) return item.oauth()
        return jsonResponse({ code: '80000000', msg: 'Success', requestId: 'should-not-send' })
      })
      const client = new HuaweiPushClient({ config: testConfig(), fetch: fetchImpl, now: () => 1_798_700_000_000 })
      const result = await client.send(TOKEN, { title: '糯糯', body: 'x' })
      expect(result, item.name).toMatchObject(item.expected)
      expect(requests.filter(r => r.url.includes('messages:send')), item.name).toHaveLength(0)
    }
  })

  it('drops malformed or token-bearing code/requestId instead of persisting them', async () => {
    const { fetchImpl } = fakeFetch(req => {
      if (req.url.includes('/oauth2/v3/token')) return jsonResponse({ access_token: 'at', expires_in: 3600 })
      return jsonResponse({
        code: `80${TOKEN}`,
        msg: 'bad',
        requestId: `rid ${TOKEN} with spaces`,
      }, 400)
    })
    const client = new HuaweiPushClient({ config: testConfig(), fetch: fetchImpl, now: () => 1_798_700_000_000 })
    const result = await client.send(TOKEN, { title: '糯糯', body: 'x' })
    expect(result.code).toBeUndefined()
    expect(result.requestId).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain(TOKEN)
    expect(result.outcome).toBe('permanent')
    expect(result.reasonKey).toBe('http_400')
  })
})

describe('PushService (DB, idempotency, retry and receipts)', () => {
  const stores: Store[] = []
  afterEach(() => { for (const store of stores.splice(0)) store.close() })

  function setup(handler: (req: RecordedRequest, index: number) => Response | Promise<Response> = defaultHuaweiHandler) {
    const store = openStore(':memory:')
    stores.push(store)
    let clock = 1_798_700_000_000
    const effects = new Effects(store, () => clock)
    const config = testConfig()
    const { fetchImpl, requests } = fakeFetch(handler)
    const client = new HuaweiPushClient({ config, fetch: fetchImpl, now: () => clock })
    const push = new PushService(store, effects, { config, client, now: () => clock })
    push.wire()
    return {
      store, effects, push, requests, config,
      advance: (ms: number) => { clock += ms },
      now: () => clock,
    }
  }

  const input = (token = TOKEN) => ({
    provider: 'huawei' as const,
    platform: 'harmonyos' as const,
    token,
    bundleName: 'com.nuonuo.DioneStudio',
    environment: 'production' as const,
  })

  it('stores only HMAC digest + AES-256-GCM ciphertext, stays idempotent and atomically moves tokens across devices', () => {
    const { store, push, config, advance } = setup()
    const first = push.register('dev_a', input())
    expect(first).toEqual({ ok: true, registered: true, provider: 'huawei', platform: 'harmonyos', environment: 'production', version: 1, updatedAt: expect.any(Number) })
    expect(JSON.stringify(first)).not.toContain(TOKEN)

    const rows = store.db.select().from(schema.pushRegistrations).all()
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.tokenDigest).toBe(createHmac('sha256', config.tokenPepper).update(TOKEN).digest('hex'))
    expect(row.tokenCiphertext).not.toContain(TOKEN)
    expect(decryptPushToken(config.tokenAesKey, { ciphertext: row.tokenCiphertext, nonce: row.tokenNonce, tag: row.tokenTag })).toBe(TOKEN)
    // No plaintext token anywhere in the raw row.
    expect(JSON.stringify(row)).not.toContain(TOKEN)

    advance(1000)
    const again = push.register('dev_a', input())
    expect(again.version).toBe(1)
    expect(again.updatedAt).toBe(first.updatedAt + 1000)
    expect(store.db.select().from(schema.pushRegistrations).all()).toHaveLength(1)

    advance(1000)
    const rotated = push.register('dev_a', input(TOKEN_2))
    expect(rotated.version).toBe(2)
    const rotatedRow = store.db.select().from(schema.pushRegistrations).get()!
    expect(decryptPushToken(config.tokenAesKey, { ciphertext: rotatedRow.tokenCiphertext, nonce: rotatedRow.tokenNonce, tag: rotatedRow.tokenTag })).toBe(TOKEN_2)

    // Same token on a new device revokes the old binding in the same transaction.
    advance(1000)
    const moved = push.register('dev_b', input(TOKEN_2))
    expect(moved.version).toBe(1)
    const all = store.db.select().from(schema.pushRegistrations).all()
    const devA = all.find(r => r.deviceId === 'dev_a')!
    const devB = all.find(r => r.deviceId === 'dev_b')!
    expect(devA.revokedAt).not.toBeNull()
    expect(devB.revokedAt).toBeNull()
    expect(all.filter(r => r.revokedAt === null)).toHaveLength(1)
    expect(push.activeRegistrationFor('dev_a')).toBeUndefined()
    expect(push.activeRegistrationFor('dev_b')?.deviceId).toBe('dev_b')

    // Re-registering on dev_a revokes dev_b's active binding and revives dev_a with a higher version.
    advance(1000)
    const back = push.register('dev_a', input(TOKEN_2))
    expect(back.version).toBe(3)
    expect(push.activeRegistrationFor('dev_a')?.deviceId).toBe('dev_a')
    expect(push.activeRegistrationFor('dev_b')).toBeUndefined()
  })

  it('unregisters idempotently and revokes all active bindings for lifecycle events', () => {
    const { push, advance } = setup()
    push.register('dev_a', input())
    const first = push.unregister('dev_a')
    expect(first).toEqual({ ok: true, unregistered: true, updatedAt: expect.any(Number) })
    advance(5000)
    const second = push.unregister('dev_a')
    expect(second.updatedAt).toBe(first.updatedAt)
    const unknown = push.unregister('dev_unknown')
    expect(unknown.ok).toBe(true)
    expect(unknown.unregistered).toBe(true)

    push.register('dev_a', input())
    expect(push.revokeForDevice('dev_a')).toBe(1)
    expect(push.activeRegistrationFor('dev_a')).toBeUndefined()
    expect(push.revokeForDevice('dev_a')).toBe(0)
  })

  it('deduplicates notifications by business idempotency key and sends via Effects', async () => {
    const { push, effects, requests, advance } = setup()
    push.register('dev_a', input())
    const first = push.notify({ deviceId: 'dev_a', idempotencyKey: 'approval:a:created', title: '糯糯', body: '有一条新的待处理事项' })
    const duplicate = push.notify({ deviceId: 'dev_a', idempotencyKey: 'approval:a:created', title: '糯糯', body: '有一条新的待处理事项' })
    expect(first?.id).toBe(duplicate?.id)
    expect(effects.health().find(h => h.kind === 'push.send')?.pending).toBe(1)
    await effects.tick()
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(1)
    const sent = push.findDeliveryByKey('approval:a:created')!
    expect(sent.status).toBe('accepted')
    expect(sent.attempt).toBe(1)
    expect(sent.requestId).toBe('req-1')
    expect(sent.reasonKey).toBe('ok')
    // Re-enqueueing the same business key after completion never sends again.
    advance(10_000)
    push.notify({ deviceId: 'dev_a', idempotencyKey: 'approval:a:created', title: '糯糯', body: 'again' })
    await effects.tick()
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(1)
  })

  it('retries only transient failures at 1s / 5s / 30s, at most three retries', async () => {
    let sendCalls = 0
    const { push, effects, advance, now } = setup(req => {
      if (req.url.includes('/oauth2/v3/token')) return jsonResponse({ access_token: 'at', expires_in: 3600 })
      sendCalls++
      return jsonResponse({ code: '81000001', msg: 'internal' }, 200)
    })
    push.register('dev_a', input())
    const created = push.notify({ deviceId: 'dev_a', idempotencyKey: 'retry:key', title: '糯糯', body: 'x' })!
    expect(HUAWEI_PUSH_RETRY_DELAYS_MS).toEqual([1000, 5000, 30_000])

    await effects.tick()
    expect(sendCalls).toBe(1)
    expect(push.getDelivery(created.id)).toMatchObject({ status: 'pending', attempt: 1, reasonKey: 'internalError', code: '81000001' })
    const firstDue = (storeEffectDueAt(push) ?? 0) - now()
    expect(firstDue).toBe(1000)

    advance(999); await effects.tick()
    expect(sendCalls).toBe(1)
    advance(1); await effects.tick()
    expect(sendCalls).toBe(2)
    expect(push.getDelivery(created.id)?.attempt).toBe(2)
    expect((storeEffectDueAt(push) ?? 0) - now()).toBe(5000)

    advance(4999); await effects.tick()
    expect(sendCalls).toBe(2)
    advance(1); await effects.tick()
    expect(sendCalls).toBe(3)
    expect(push.getDelivery(created.id)?.attempt).toBe(3)
    expect((storeEffectDueAt(push) ?? 0) - now()).toBe(30_000)

    advance(30_000); await effects.tick()
    expect(sendCalls).toBe(4)
    expect(push.getDelivery(created.id)).toMatchObject({ status: 'failed', attempt: 4 })
    expect(storeEffectDueAt(push)).toBeUndefined()
    advance(60_000); await effects.tick()
    expect(sendCalls).toBe(4)
  })

  it('retries OAuth transient failures (network/502/503) with the same 1s backoff and stops on OAuth 4xx', async () => {
    let oauthCalls = 0
    const { push, effects, requests, advance, now } = setup(req => {
      if (req.url.includes('/oauth2/v3/token')) {
        oauthCalls++
        if (oauthCalls === 1) return jsonResponse({ error: 'unavailable' }, 503)
        return jsonResponse({ access_token: 'at-ok', expires_in: 3600 })
      }
      return jsonResponse({ code: '80000000', msg: 'Success', requestId: 'req-after-oauth-retry' })
    })
    push.register('dev_a', input())
    const delivery = push.notify({ deviceId: 'dev_a', idempotencyKey: 'oauth-retry:key', title: '糯糯', body: 'x' })!
    await effects.tick()
    expect(oauthCalls).toBe(1)
    expect(push.getDelivery(delivery.id)).toMatchObject({ status: 'pending', attempt: 1, reasonKey: 'oauth_http_503' })
    expect((storeEffectDueAt(push) ?? 0) - now()).toBe(1000)
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(0)

    advance(1000); await effects.tick()
    expect(oauthCalls).toBe(2)
    expect(push.getDelivery(delivery.id)).toMatchObject({ status: 'accepted', attempt: 2, requestId: 'req-after-oauth-retry' })
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(1)

    // OAuth 400 is permanent: no retry is scheduled.
    let badOauthCalls = 0
    const permanent = setup(req => {
      if (req.url.includes('/oauth2/v3/token')) {
        badOauthCalls++
        return jsonResponse({ error: 'invalid_request' }, 400)
      }
      return jsonResponse({ code: '80000000', msg: 'Success', requestId: 'never' })
    })
    permanent.push.register('dev_b', input())
    const failed = permanent.push.notify({ deviceId: 'dev_b', idempotencyKey: 'oauth-400:key', title: '糯糯', body: 'x' })!
    await permanent.effects.tick()
    expect(badOauthCalls).toBe(1)
    expect(permanent.push.getDelivery(failed.id)).toMatchObject({ status: 'failed', attempt: 1, reasonKey: 'oauth_failed' })
    expect(storeEffectDueAt(permanent.push)).toBeUndefined()
  })

  it('revokes the registration on invalid-token receipts without retrying, and stops pending deliveries', async () => {
    let mode: 'invalid' | 'ok' = 'invalid'
    const { push, effects, requests, advance } = setup(req => {
      if (req.url.includes('/oauth2/v3/token')) return jsonResponse({ access_token: 'at', expires_in: 3600 })
      if (mode === 'invalid') {
        return jsonResponse({ code: '80100000', msg: JSON.stringify({ success: 0, failure: 1, illegalTokens: [TOKEN] }), requestId: 'rid-invalid' })
      }
      return jsonResponse({ code: '80000000', msg: 'Success', requestId: 'rid-ok' })
    })
    push.register('dev_a', input())
    const triggered = await push.triggerTest('dev_a', { idempotencyKey: 'test-invalid' })
    expect(triggered?.delivery).toMatchObject({
      status: 'invalidated', code: '80100000', requestId: 'rid-invalid', reasonKey: 'illegalTokens', attempt: 1,
    })
    expect(JSON.stringify(triggered)).not.toContain(TOKEN)
    expect(push.activeRegistrationFor('dev_a')).toBeUndefined()
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(1)
    expect(storeEffectDueAt(push)).toBeUndefined()
    await effects.tick()
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(1)

    // A pending delivery scheduled before revocation is invalidated without any network call.
    push.register('dev_b', input())
    mode = 'ok'
    const pending = push.notify({ deviceId: 'dev_b', idempotencyKey: 'pending:key', title: '糯糯', body: 'x' })!
    push.revokeForDevice('dev_b')
    advance(1000)
    await effects.tick()
    expect(push.getDelivery(pending.id)).toMatchObject({ status: 'invalidated', reasonKey: 'registration_revoked', attempt: 0 })
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(1)
  })

  it('treats permanent errors as final and never retries them', async () => {
    const { push, effects, requests } = setup(req => {
      if (req.url.includes('/oauth2/v3/token')) return jsonResponse({ access_token: 'at', expires_in: 3600 })
      return jsonResponse({ code: '80200003', msg: `denied ${TOKEN}` }, 400)
    })
    push.register('dev_a', input())
    const delivery = push.notify({ deviceId: 'dev_a', idempotencyKey: 'perm:key', title: '糯糯', body: 'x' })!
    await effects.tick()
    expect(push.getDelivery(delivery.id)).toMatchObject({ status: 'failed', attempt: 1, code: '80200003', reasonKey: 'authError' })
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(1)
    expect(storeEffectDueAt(push)).toBeUndefined()
  })

  it('makes test triggers repeatable and idempotent by explicit key, with requestId visible', async () => {
    const { push, requests } = setup()
    expect(await push.triggerTest('dev_a', {})).toBeUndefined()
    push.register('dev_a', input())
    const first = await push.triggerTest('dev_a', { idempotencyKey: 'test-key-1' })
    expect(first?.created).toBe(true)
    expect(first?.delivery).toMatchObject({ status: 'accepted', idempotencyKey: 'test-key-1', testMessage: true, attempt: 1 })
    expect(first?.delivery.requestId).toBeTruthy()
    const duplicate = await push.triggerTest('dev_a', { idempotencyKey: 'test-key-1' })
    expect(duplicate?.created).toBe(false)
    expect(duplicate?.delivery.requestId).toBe(first?.delivery.requestId)
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(1)

    const second = await push.triggerTest('dev_a', { idempotencyKey: 'test-key-2' })
    expect(second?.created).toBe(true)
    expect(second?.delivery.requestId).not.toBe(first?.delivery.requestId)
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(2)

    await push.triggerTest('dev_a', {})
    await push.triggerTest('dev_a', {})
    expect(requests.filter(r => r.url.includes('messages:send'))).toHaveLength(4)
  })

  it('lists sanitized delivery receipts with requestId / idempotencyKey / device filters', async () => {
    const { push } = setup()
    push.register('dev_a', input())
    push.register('dev_b', input(TOKEN_2))
    await push.triggerTest('dev_a', { idempotencyKey: 'a-1' })
    await push.triggerTest('dev_b', { idempotencyKey: 'b-1' })
    const all = push.listDeliveries({})
    expect(all).toHaveLength(2)
    expect(all[0]).not.toHaveProperty('token')
    expect(JSON.stringify(all)).not.toContain(TOKEN)
    expect(push.listDeliveries({ deviceId: 'dev_a' })).toHaveLength(1)
    expect(push.listDeliveries({ idempotencyKey: 'b-1' })[0]?.deviceId).toBe('dev_b')
    const requestId = all[0]!.requestId!
    expect(push.listDeliveries({ requestId })).toHaveLength(1)
    expect(push.listDeliveries({ limit: 1 })).toHaveLength(1)
  })

  it('notice sink forwards only generic text, never notice body or private content', async () => {
    const { push, effects, requests } = setup()
    push.register('dev_a', input())
    const sink = pushNoticeSink(push)
    sink.deliver({
      type: 'notice', id: 'notice-1', kind: 'approval', title: '审批', body: '审批私密明文 SECRET-APPROVAL',
      hash: '/waiting', silent: true, chime: false,
    })
    await effects.tick()
    const send = requests.find(r => r.url.includes('messages:send'))!
    const body = JSON.parse(send.body)
    expect(body.message.notification.title).toBe('糯糯')
    expect(body.message.notification.body).not.toContain('SECRET-APPROVAL')
    expect(body.message.notification.clickAction).toEqual({ actionType: 0 })
    expect(body.message.pushOptions.testMessage).toBe(false)
    const delivery = push.listDeliveries({ idempotencyKey: 'notice:notice-1:dev_a' })[0]!
    expect(delivery.status).toBe('accepted')
    expect(JSON.stringify(delivery)).not.toContain('SECRET-APPROVAL')
  })
})

function storeEffectDueAt(push: PushService): number | undefined {
  const store = (push as unknown as { store: Store }).store
  const row = store.sqlite.prepare("SELECT due_at FROM effects WHERE kind = 'push.send' LIMIT 1").get() as { due_at: number } | undefined
  return row?.due_at
}
