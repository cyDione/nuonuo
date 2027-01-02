import type { LanguageModelV4, LanguageModelV4Usage } from '@ai-sdk/provider'
import { APICallError } from '@ai-sdk/provider'
import { openStore, type Store } from '@nuonuo/db'
import { generateText, streamText } from 'ai'
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isSecretEnvName } from './env'
import type { ModelFactory } from './factory'
import { guessModelKind, ModelHub } from './hub'
import { resolveRole, ROLE_IDS, RoleConfigSchema } from './roles'
import { FileSecrets, KeychainMigratingSecrets, KeychainSecrets, MemorySecrets, openSecretStore } from './secrets'

const usage = (input: number, output: number): LanguageModelV4Usage => ({
  inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
})
const textResult = (text: string) => ({
  content: [{ type: 'text' as const, text }], finishReason: { unified: 'stop' as const, raw: 'stop' }, usage: usage(10, 5), warnings: [],
})
const overloaded = () => new APICallError({ message: 'overloaded', url: 'x', requestBodyValues: {}, statusCode: 529, isRetryable: true })
const unauthorized = () => new APICallError({ message: 'bad key', url: 'x', requestBodyValues: {}, statusCode: 401, isRetryable: false })

let store: Store
afterEach(() => store?.close())

function setup(models: Record<string, LanguageModelV4>) {
  store = openStore(':memory:')
  const secrets = new MemorySecrets()
  const seenKeys: (string | undefined)[] = []
  const factory: ModelFactory = {
    language: (_p, key, model) => { seenKeys.push(key); const m = models[model]; if (!m) throw new Error(`no mock ${model}`); return m },
    embedding: () => { throw new Error('unused') },
  }
  let clock = new Date('2026-11-04T10:00:00').getTime()
  const hub = new ModelHub(store, secrets, factory, () => clock)
  return { hub, secrets, seenKeys, advance: (ms: number) => { clock += ms } }
}

describe('resolveRole', () => {
  const cfg = (providerId: string, model: string, extra = {}) => RoleConfigSchema.parse({ chain: [{ providerId, model }], ...extra })
  it('inherits along the layer chain and keeps the asked layer limits', () => {
    const configs = { router: cfg('p', 'small', { temperature: 0.2 }), subagent: RoleConfigSchema.parse({ dailyTokenLimit: 100 }) }
    expect(resolveRole('subagent', configs)).toMatchObject({ source: 'router', config: { temperature: 0.2, dailyTokenLimit: 100 } })
    expect(resolveRole('worker', configs)?.source).toBe('router')
  })
  it('leaves optional layers off without their own model, while voice inherits router by default and can be switched off', () => {
    expect(resolveRole('filter', { router: cfg('p', 'small') })).toBeUndefined()
    expect(resolveRole('embedding', { router: cfg('p', 'small') })).toBeUndefined()
    expect(resolveRole('filter', { filter: cfg('p', 'tiny', { enabled: false }) })).toBeUndefined()
    expect(resolveRole('voice', { router: cfg('p', 'small') })).toMatchObject({
      role: 'voice',
      source: 'router',
      config: { chain: [{ providerId: 'p', model: 'small' }], reasoning: 'none' },
    })
    expect(resolveRole('voice', { router: cfg('p', 'small'), voice: cfg('p', 'vivid', { temperature: 0.88 }) })).toMatchObject({
      role: 'voice',
      source: 'voice',
      config: { chain: [{ providerId: 'p', model: 'vivid' }], reasoning: 'none', temperature: 0.88 },
    })
    expect(resolveRole('voice', { router: cfg('p', 'small'), voice: RoleConfigSchema.parse({ enabled: false }) })).toBeUndefined()
  })
})

describe('ModelHub', () => {
  it('stores keys only in the secret store and hands them to the factory', async () => {
    const { hub, secrets, seenKeys } = setup({ m: new MockLanguageModelV4({ doGenerate: textResult('hi') }) })
    const p = hub.createProvider({ kind: 'anthropic', name: 'A', apiKey: 'sk-secret-1234' })
    expect(p).toMatchObject({ hasKey: true, keyHint: '…1234' })
    expect(JSON.stringify(store.sqlite.prepare('select * from providers').all())).not.toContain('sk-secret')
    hub.saveRole('router', { chain: [{ providerId: p.id, model: 'm' }] })
    const result = await generateText({ model: hub.model('router'), prompt: 'x' })
    expect(result.text).toBe('hi')
    expect(seenKeys).toEqual(['sk-secret-1234'])
    hub.updateProvider(p.id, { apiKey: null })
    expect(secrets.get(`provider:${p.id}`)).toBeUndefined()
  })

  it('applies layer defaults and records usage', async () => {
    const mock = new MockLanguageModelV4({ doGenerate: textResult('ok') })
    const { hub } = setup({ m: mock })
    const p = hub.createProvider({ kind: 'openai', name: 'O', apiKey: 'k' })
    hub.saveRole('worker', { chain: [{ providerId: p.id, model: 'm' }], reasoning: 'high', maxOutputTokens: 777, temperature: 0.3 })
    await generateText({ model: hub.model('worker', { ref: 'tkt_1' }), prompt: 'x' })
    expect(mock.doGenerateCalls[0]).toMatchObject({ reasoning: 'high', maxOutputTokens: 777, temperature: 0.3 })
    expect(hub.usageSince(0)).toEqual([expect.objectContaining({ role: 'worker', model: 'm', calls: 1, inputTokens: 10, outputTokens: 5 })])
  })

  it('falls back on retryable errors but not on auth errors', async () => {
    const flaky = new MockLanguageModelV4({ doGenerate: async () => { throw overloaded() } })
    const denied = new MockLanguageModelV4({ doGenerate: async () => { throw unauthorized() } })
    const good = new MockLanguageModelV4({ doGenerate: textResult('backup') })
    const { hub } = setup({ flaky, denied, good })
    const p = hub.createProvider({ kind: 'openai', name: 'O', apiKey: 'k' })
    hub.saveRole('router', { chain: [{ providerId: p.id, model: 'flaky' }, { providerId: p.id, model: 'good' }] })
    expect((await generateText({ model: hub.model('router'), prompt: 'x', maxRetries: 0 })).text).toBe('backup')
    hub.saveRole('router', { chain: [{ providerId: p.id, model: 'denied' }, { providerId: p.id, model: 'good' }] })
    await expect(generateText({ model: hub.model('router'), prompt: 'x', maxRetries: 0 })).rejects.toThrow('bad key')
    expect(hub.usageSince(0).find(r => r.model === 'flaky')).toMatchObject({ calls: 1, failures: 1 })
  })

  it('records streamed usage and enforces the daily token budget', async () => {
    const streaming = new MockLanguageModelV4({
      doStream: async () => ({ stream: convertArrayToReadableStream([
        { type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: 'he' }, { type: 'text-delta', id: '1', delta: 'llo' },
        { type: 'text-end', id: '1' }, { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: usage(60, 50) },
      ]) }),
    })
    const { hub, advance } = setup({ s: streaming })
    const p = hub.createProvider({ kind: 'openai', name: 'O', apiKey: 'k' })
    hub.saveRole('router', { chain: [{ providerId: p.id, model: 's' }], dailyTokenLimit: 100 })
    const result = streamText({ model: hub.model('router'), prompt: 'x' })
    expect(await result.text).toBe('hello')
    expect(hub.usageToday('router').tokens).toBe(110)
    await expect(generateText({ model: hub.model('router'), prompt: 'x' })).rejects.toThrow(/daily token limit/)
    advance(24 * 3600_000)
    expect(hub.usageToday('router').tokens).toBe(0)
  })

  it('refuses to send a stored key to a new origin unless a new key is supplied', () => {
    const { hub } = setup({})
    const p = hub.createProvider({ kind: 'openai-compatible', name: 'GW', baseUrl: 'https://gw.example/v1', apiKey: 'sk-old' })
    expect(() => hub.updateProvider(p.id, { baseUrl: 'https://evil.example/v1' })).toThrow(/重新填写 API Key/)
    expect(hub.getProvider(p.id).baseUrl).toBe('https://gw.example/v1')
    // Same origin (even a different path) keeps the key.
    expect(hub.updateProvider(p.id, { baseUrl: 'https://gw.example/v2' }).hasKey).toBe(true)
    // Changing the origin together with a fresh key is allowed and stores the new key.
    expect(hub.updateProvider(p.id, { baseUrl: 'https://gw2.example/v1', apiKey: 'sk-new' }).hasKey).toBe(true)
    // Adding a decisions endpoint on another origin would leak the key there too.
    expect(() => hub.updateProvider(p.id, { options: { decisionsUrl: 'https://other.example/decisions' } })).toThrow(/重新填写 API Key/)
    expect(hub.updateProvider(p.id, { options: { decisionsUrl: 'https://gw2.example/decisions' } }).hasKey).toBe(true)
    // Removing the decisions endpoint falls back to the base origin, which already receives the key.
    expect(hub.updateProvider(p.id, { options: {} }).hasKey).toBe(true)
    // Removing the key altogether is never blocked.
    expect(hub.updateProvider(p.id, { apiKey: null, baseUrl: 'https://third.example/v1' }).hasKey).toBe(false)
  })

  it('drops a deleted provider from every layer chain', () => {
    const { hub } = setup({})
    const a = hub.createProvider({ kind: 'openai', name: 'A', apiKey: 'k' })
    const b = hub.createProvider({ kind: 'openai', name: 'B', apiKey: 'k' })
    hub.saveRole('router', { chain: [{ providerId: a.id, model: 'x' }, { providerId: b.id, model: 'y' }] })
    hub.deleteProvider(a.id)
    expect(hub.roleConfigs().router?.chain).toEqual([{ providerId: b.id, model: 'y' }])
    expect(() => hub.saveRole('router', { chain: [{ providerId: a.id, model: 'x' }] })).toThrow(/no provider/)
  })
})

describe('FileSecrets', () => {
  it('encrypts at rest and survives reopening', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-secrets-'))
    new FileSecrets(dir).set('provider:x', 'sk-plaintext-value')
    expect(readFileSync(join(dir, 'secrets.enc')).toString('latin1')).not.toContain('sk-plaintext')
    const reopened = new FileSecrets(dir)
    expect(reopened.get('provider:x')).toBe('sk-plaintext-value')
    reopened.delete('provider:x')
    expect(new FileSecrets(dir).get('provider:x')).toBeUndefined()
  })

  it('keeps the secrets directory private, avoids prototype keys, and caches decrypted values across writes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-secrets-'))
    const store = new FileSecrets(dir)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(store.get('constructor')).toBeUndefined()
    expect(store.get('__proto__')).toBeUndefined()
    store.set('provider:a', 'one')
    expect(store.get('provider:a')).toBe('one')
    store.set('provider:a', 'two')
    expect(store.get('provider:a')).toBe('two')
    store.delete('provider:a')
    expect(store.get('provider:a')).toBeUndefined()
    // The in-memory cache agrees with what a fresh process would read from disk.
    expect(new FileSecrets(dir).get('provider:a')).toBeUndefined()
  })
})

describe('isSecretEnvName', () => {
  it('strips token-bearing names, agent sockets and URLs that embed credentials', () => {
    expect(isSecretEnvName('SSH_AUTH_SOCK')).toBe(true)
    expect(isSecretEnvName('GITHUB_COOKIE')).toBe(true)
    expect(isSecretEnvName('DB_PASSPHRASE')).toBe(true)
    expect(isSecretEnvName('DATABASE_URL', 'postgres://app:hunter2@db.internal:5432/app')).toBe(true)
    expect(isSecretEnvName('SOME_URL', 'https://user:pass@example.com/path')).toBe(true)
    expect(isSecretEnvName('PUBLIC_URL', 'https://example.com/@team')).toBe(false)
    expect(isSecretEnvName('HOME', '/Users/me')).toBe(false)
  })
  it('strips the entire Huawei Push configuration namespace from worker environments', () => {
    for (const name of [
      'NUONUO_HUAWEI_PUSH_PROJECT_ID',
      'NUONUO_HUAWEI_PUSH_KEY_ID',
      'NUONUO_HUAWEI_PUSH_SUB_ACCOUNT',
      'NUONUO_HUAWEI_PUSH_PRIVATE_KEY',
      'NUONUO_HUAWEI_PUSH_SERVICE_ACCOUNT',
      'NUONUO_HUAWEI_PUSH_TOKEN_PEPPER',
      'NUONUO_HUAWEI_PUSH_TOKEN_AES_KEY',
      'NUONUO_HUAWEI_PUSH_BUNDLE_ALLOWLIST',
      'NUONUO_HUAWEI_PUSH_OAUTH_URL',
      'NUONUO_HUAWEI_PUSH_API_BASE',
    ]) {
      expect(isSecretEnvName(name), name).toBe(true)
    }
  })
})

describe('keychain names', () => {
  it('moves a key saved under the old service name (super-assistant) to nuonuo on first read', () => {
    const items = new Map([['super-assistant/provider:a', 'sk-a']])
    class Entry {
      constructor(private service: string, private account: string) {}
      private get key() { return `${this.service}/${this.account}` }
      getPassword() { return items.get(this.key) }
      setPassword(v: string) { items.set(this.key, v) }
      deletePassword() { items.delete(this.key) }
    }
    const store = new KeychainSecrets(Entry)
    expect(store.get('provider:a')).toBe('sk-a')
    expect([...items]).toEqual([['nuonuo/provider:a', 'sk-a']])
    expect(store.get('provider:b')).toBeUndefined()
  })
})

describe('macOS secrets', () => {
  it('uses the encrypted file and moves a Keychain key into it on first read, touching the Keychain once', () => {
    const items = new Map([['provider:old', 'sk-old']])
    let reads = 0
    class Entry {
      constructor(private service: string, private account: string) {}
      getPassword() { reads++; return items.get(this.account) }
      setPassword(v: string) { items.set(this.account, v) }
      deletePassword() { items.delete(this.account) }
    }
    const dir = mkdtempSync(join(tmpdir(), 'sa-secrets-'))
    const store = new KeychainMigratingSecrets(new FileSecrets(dir), new KeychainSecrets(Entry))
    expect(store.get('provider:old')).toBe('sk-old')
    expect(store.get('provider:old')).toBe('sk-old')
    expect(store.get('provider:none')).toBeUndefined()
    expect(store.get('provider:none')).toBeUndefined()
    // provider:none is looked up under the new and the old (super-assistant) Keychain name, once.
    expect(reads).toBe(3)
    store.set('provider:new', 'sk-new')
    expect(items.has('provider:new')).toBe(false)
    expect(new FileSecrets(dir).get('provider:old')).toBe('sk-old')
    expect(new KeychainMigratingSecrets(new FileSecrets(dir), new KeychainSecrets(Entry)).get('provider:old')).toBe('sk-old')
    expect(reads).toBe(3)
  })

  it('defaults to the file store on macOS unless the keychain is asked for', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-secrets-'))
    const { store } = await openSecretStore(dir, undefined, 'darwin')
    expect(store.backend).toBe('file')
  })

  it('returns pure FileSecrets with 0 Keychain accesses when secrets.enc already exists on macOS', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-home-enc-'))
    writeFileSync(join(home, 'state.db'), '')
    new FileSecrets(join(home, 'secrets')).set('provider:existing', 'sk-existing')

    let keyringCalls = 0
    const { store } = await openSecretStore(home, undefined, 'darwin', async () => {
      keyringCalls++
      throw new Error('keyring must not be imported when secrets.enc exists')
    })
    expect(store).toBeInstanceOf(FileSecrets)
    expect(store).not.toBeInstanceOf(KeychainMigratingSecrets)
    expect(store.get('provider:existing')).toBe('sk-existing')
    expect(store.get('provider:missing')).toBeUndefined()
    expect(keyringCalls).toBe(0)

    const { store: defaultStore } = await openSecretStore(home, undefined, 'darwin')
    expect(defaultStore).toBeInstanceOf(FileSecrets)
    expect(defaultStore.get('provider:missing')).toBeUndefined()
  })

  it('returns pure FileSecrets with 0 Keychain accesses on a fresh macOS directory without state.db', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-home-fresh-'))
    let keyringCalls = 0
    const { store } = await openSecretStore(home, undefined, 'darwin', async () => {
      keyringCalls++
      throw new Error('keyring must not be imported on a fresh install without state.db')
    })
    expect(store).toBeInstanceOf(FileSecrets)
    expect(store).not.toBeInstanceOf(KeychainMigratingSecrets)
    expect(store.get('provider:missing')).toBeUndefined()
    expect(keyringCalls).toBe(0)

    const { store: defaultStore } = await openSecretStore(home, undefined, 'darwin')
    expect(defaultStore).toBeInstanceOf(FileSecrets)
    expect(defaultStore.get('provider:missing')).toBeUndefined()
  })

  it('never touches Keychain on macOS by default even when state.db exists without secrets.enc, unless migrate-keychain is requested', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-home-existing-db-'))
    writeFileSync(join(home, 'state.db'), '')
    let keyringCalls = 0
    const { store } = await openSecretStore(home, undefined, 'darwin', async () => {
      keyringCalls++
      throw new Error('keyring must not be imported by default on macOS')
    })
    expect(store).toBeInstanceOf(FileSecrets)
    expect(store).not.toBeInstanceOf(KeychainMigratingSecrets)
    expect(keyringCalls).toBe(0)

    class StubEntry {
      getPassword() { return null }
      setPassword() {}
      deletePassword() {}
    }
    const { store: migrating } = await openSecretStore(home, 'migrate-keychain', 'darwin', async () => {
      keyringCalls++
      return { Entry: StubEntry }
    })
    expect(migrating).toBeInstanceOf(KeychainMigratingSecrets)
    expect(keyringCalls).toBe(1)
  })

  it('persists tried refs in migrated.json across restarts and trips the circuit breaker immediately on Keychain denial', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-home-migrate-'))
    writeFileSync(join(home, 'state.db'), '')
    const secretsDir = join(home, 'secrets')
    let reads = 0
    class EmptyEntry {
      constructor(private service: string, private account: string) {}
      getPassword() { reads++; return null }
      setPassword() {}
      deletePassword() {}
    }

    // 1. First instance looks up missing provider:none once (checks nuonuo + super-assistant = 2 reads) and writes migrated.json
    const first = new KeychainMigratingSecrets(new FileSecrets(secretsDir), new KeychainSecrets(EmptyEntry, false))
    expect(first.get('provider:none')).toBeUndefined()
    expect(reads).toBe(2)
    const migratedFile = join(secretsDir, 'migrated.json')
    expect(existsSync(migratedFile)).toBe(true)
    expect(statSync(migratedFile).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(migratedFile, 'utf8'))).toEqual({ tried: ['provider:none'] })

    // 2. Second instance (simulating process restart) reloads migrated.json and does +0 Keychain reads for provider:none
    const second = new KeychainMigratingSecrets(new FileSecrets(secretsDir), new KeychainSecrets(EmptyEntry, false))
    expect(second.get('provider:none')).toBeUndefined()
    expect(reads).toBe(2)

    // And openSecretStore on a home with migrated.json skips KeychainMigratingSecrets altogether
    const { store: reopened } = await openSecretStore(home, undefined, 'darwin')
    expect(reopened).toBeInstanceOf(FileSecrets)

    // 3. Circuit breaker: when Keychain getPassword() throws (user clicks "Deny" on super-assistant prompt), immediately abort all subsequent reads
    const denyDir = mkdtempSync(join(tmpdir(), 'sa-secrets-deny-'))
    let denyPrompts = 0
    class DenyEntry {
      constructor(private service: string, private account: string) {}
      getPassword() {
        denyPrompts++
        if (this.service === 'super-assistant') throw new Error('User canceled / errSecAuthFailed (-128)')
        return null
      }
      setPassword() {}
      deletePassword() {}
    }
    const migrating = new KeychainMigratingSecrets(new FileSecrets(denyDir), new KeychainSecrets(DenyEntry, false))
    expect(migrating.get('provider:legacy-1')).toBeUndefined()
    // 1 read on 'nuonuo' (null) + 1 read on 'super-assistant' (throws) = 2 reads total
    expect(denyPrompts).toBe(2)
    expect(JSON.parse(readFileSync(join(denyDir, 'migrated.json'), 'utf8'))).toEqual({
      tried: ['provider:legacy-1'],
      aborted: true,
    })

    // Subsequent queries for other unknown refs in the same process OR after restart trigger +0 Keychain calls
    expect(migrating.get('provider:legacy-2')).toBeUndefined()
    expect(migrating.get('source:gmail:runtime:refresh_token')).toBeUndefined()
    expect(denyPrompts).toBe(2)

    const afterRestart = new KeychainMigratingSecrets(new FileSecrets(denyDir), new KeychainSecrets(DenyEntry, false))
    expect(afterRestart.get('provider:legacy-3')).toBeUndefined()
    expect(denyPrompts).toBe(2)
  })
})

describe('environment providers', () => {
  it('keeps environment keys bound to their configured origins', () => {
    store = openStore(':memory:')
    const hub = new ModelHub(store, new MemorySecrets())
    const [id] = hub.syncEnvProviders({ OPENAI_API_KEY: 'fixture' })
    const baseUrl = 'https://api.openai.com/v2'
    expect(hub.updateProvider(id!, { baseUrl }).baseUrl).toBe(baseUrl)
    expect(() => hub.updateProvider(id!, { baseUrl: 'https://other.example/v1' })).toThrow(/环境变量/)
    expect(() => hub.updateProvider(id!, { options: { decisionsUrl: 'https://other.example/decisions' } })).toThrow(/环境变量/)
    expect(hub.getProvider(id!)).toMatchObject({ baseUrl, options: {} })
  })

  it('registers env keys as read-only providers without copying them, and sets a default model once', async () => {
    store = openStore(':memory:')
    const { EnvAwareSecrets } = await import('./env')
    const env = { OPENAI_API_KEY: 'sk-env-openai-5678' }
    const inner = new MemorySecrets()
    const seen: (string | undefined)[] = []
    const hub = new ModelHub(store, new EnvAwareSecrets(inner, env), {
      language: (_p, key) => { seen.push(key); return new MockLanguageModelV4({ doGenerate: textResult('ok') }) },
      embedding: () => { throw new Error('unused') },
    })
    const [id] = hub.syncEnvProviders(env)
    expect(hub.syncEnvProviders(env)).toEqual([])
    expect(hub.listProviders()[0]).toMatchObject({ kind: 'openai', hasKey: true, keyHint: '…5678', keyEnv: 'OPENAI_API_KEY' })
    expect(JSON.stringify(store.sqlite.prepare('select * from providers').all())).not.toContain('sk-env')
    expect(() => hub.updateProvider(id!, { apiKey: 'other' })).toThrow(/环境变量/)
    expect(hub.applyDefaultModel(id!, 'test-model')).toBe(true)
    for (const role of ['router', 'worker', 'subagent', 'reviewer', 'watchdog', 'summarizer', 'vision'] as const) {
      expect(hub.resolve(role)?.config.chain[0]?.model, role).toBe('test-model')
    }
    expect(hub.resolve('filter')).toBeUndefined()
    expect(hub.applyDefaultModel(id!, 'other-model')).toBe(false)
    await generateText({ model: hub.model('router'), prompt: 'x' })
    expect(seen).toEqual(['sk-env-openai-5678'])
  })
})

describe('testModel', () => {
  it('tests embedding models through the embeddings endpoint, not chat', async () => {
    store = openStore(':memory:')
    const languageCalls: string[] = []
    const embedded: string[][] = []
    const hub = new ModelHub(store, new MemorySecrets(), {
      language: (_p, _k, model) => { languageCalls.push(model); throw new Error('chat endpoint used') },
      embedding: (_p, _k, model) => ({
        specificationVersion: 'v4', provider: 'mock', modelId: model, maxEmbeddingsPerCall: 8, supportsParallelCalls: true,
        doEmbed: async ({ values }) => { embedded.push(values); return { embeddings: values.map(() => [0.1, 0.2, 0.3]), warnings: [] } },
      }),
    })
    const p = hub.createProvider({ kind: 'openai-compatible', name: 'SF', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'k' })
    const result = await hub.testModel({ providerId: p.id, model: 'BAAI/bge-m3' }, 'embedding')
    expect(result).toMatchObject({ ok: true, text: '3 维向量' })
    expect(embedded).toEqual([['ping']])
    expect(languageCalls).toEqual([])
  })

  it('explains a missing model on the embedding layer', async () => {
    store = openStore(':memory:')
    const missing = new APICallError({ message: 'SiliconFlow: Model does not exist. Please check it carefully.', url: 'x', requestBodyValues: {}, statusCode: 400 })
    const hub = new ModelHub(store, new MemorySecrets(), {
      language: () => { throw new Error('unused') },
      embedding: (_p, _k, model) => ({
        specificationVersion: 'v4', provider: 'mock', modelId: model, maxEmbeddingsPerCall: 8, supportsParallelCalls: true,
        doEmbed: async () => { throw missing },
      }),
    })
    const p = hub.createProvider({ kind: 'openai-compatible', name: 'SF', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'k' })
    const result = await hub.testModel({ providerId: p.id, model: 'Qwen/Qwen3-8B' }, 'embedding')
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toMatch(/400 .*Model does not exist[\s\S]*向量层需要 embedding 模型/)
  })

  it('guesses the kind from the model id when none is given (the provider page)', async () => {
    store = openStore(':memory:')
    const used: string[] = []
    const hub = new ModelHub(store, new MemorySecrets(), {
      language: () => { used.push('language'); throw new Error('chat endpoint used') },
      embedding: (_p, _k, model) => ({
        specificationVersion: 'v4', provider: 'mock', modelId: model, maxEmbeddingsPerCall: 8, supportsParallelCalls: true,
        doEmbed: async ({ values }) => { used.push('embedding'); return { embeddings: values.map(() => [0.1, 0.2]), warnings: [] } },
      }),
    })
    const p = hub.createProvider({ kind: 'openai-compatible', name: 'SF', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'k' })
    expect(await hub.testModel({ providerId: p.id, model: 'BAAI/bge-m3' })).toMatchObject({ ok: true, text: '2 维向量' })
    expect(used).toEqual(['embedding'])
  })
})

describe('guessModelKind', () => {
  it('recognises common embedding model ids', () => {
    for (const m of ['text-embedding-3-small', 'BAAI/bge-m3', 'bge-large-zh-v1.5', 'nomic-embed-text', 'intfloat/e5-mistral-7b-instruct', 'thenlper/gte-large', 'gemini-embedding-001'])
      expect(guessModelKind(m), m).toBe('embedding')
    for (const m of ['gpt-5', 'claude-sonnet-5-5', 'Qwen/Qwen3-8B', 'gemini-3-pro', 'llama-3.3-70b'])
      expect(guessModelKind(m), m).toBe('language')
  })
})

describe('decision models (TypeSafe Jev)', () => {
  it('may only serve the review layer, and the main model is not replaced by it', () => {
    store = openStore(':memory:')
    const hub = new ModelHub(store, new MemorySecrets(), { language: () => { throw new Error('x') }, embedding: () => { throw new Error('x') } })
    const llm = hub.createProvider({ kind: 'openai', name: 'o', apiKey: 'k' })
    const jev = hub.createProvider({ kind: 'typesafe', name: 'TypeSafe', apiKey: 'k' })
    expect(() => hub.saveRole('router', { chain: [{ providerId: jev.id, model: 'jev-latest' }] })).toThrow(/决策模型，只能用于审核/)
    hub.saveRole('router', { chain: [{ providerId: llm.id, model: 'm' }] })
    expect(hub.usesDecisionModel('reviewer')).toBe(false)
    hub.saveRole('reviewer', { chain: [{ providerId: jev.id, model: 'jev-latest' }] })
    expect(hub.usesDecisionModel('reviewer')).toBe(true)
  })

  it('posts state and questions to /systemone with the key, and surfaces HTTP errors as API errors', async () => {
    const { decisionEndpoints, systemOneClient } = await import('./systemone')
    const seen: { url: string; init: RequestInit }[] = []
    const ok = systemOneClient(decisionEndpoints(null, 'typesafe'), 'sk-1', {}, (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response(JSON.stringify({ model: 'jev-1', answers: { d: { type: 'noul', noul: 0.9 } } }), { status: 200 })
    }) as any)
    expect(await ok({ model: 'jev-latest', state: 's', questions: { d: { type: 'noul', instructions: 'x' } } })).toMatchObject({ answers: { d: { noul: 0.9 } } })
    expect(seen[0]!.url).toBe('https://api.typesafe.ai/v1/systemone')
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer sk-1')
    const busy = systemOneClient('https://example.test/v1/', 'k', {}, (async () => new Response('{"error":"overloaded"}', { status: 529 })) as any)
    const error = await busy({ model: 'jev-latest', state: 's', questions: { d: { type: 'noul' } } }).catch(e => e)
    expect(APICallError.isInstance(error) && error.statusCode === 529 && error.isRetryable).toBe(true)
  })
})

describe('Jev through a multi-provider gateway', () => {
  it('recognises Jev model names, but not the chat router', async () => {
    const { isDecisionModel } = await import('./catalog')
    for (const id of ['jev-latest', 'typesafe/jev-1.13', 'group/jev', 'JEV-preview']) expect(isDecisionModel('openai-compatible', id)).toBe(true)
    for (const id of ['typesafe/jev-router', 'deepseek-v4.1-flash', 'group/jevons-7b']) expect(isDecisionModel('openai-compatible', id)).toBe(false)
    expect(isDecisionModel('typesafe', 'anything')).toBe(true)
  })

  it('lets the review layer use a gateway\'s Jev model, and only the review layer', () => {
    store = openStore(':memory:')
    const hub = new ModelHub(store, new MemorySecrets(), { language: () => { throw new Error('x') }, embedding: () => { throw new Error('x') } })
    const gw = hub.createProvider({ kind: 'openai-compatible', name: '聚合网关', baseUrl: 'https://gw.example/v1', apiKey: 'k' })
    hub.saveRole('router', { chain: [{ providerId: gw.id, model: 'group/deepseek-v4.1-flash' }] })
    expect(() => hub.saveRole('worker', { chain: [{ providerId: gw.id, model: 'typesafe/jev-1.13' }] })).toThrow(/决策模型/)
    expect(hub.usesDecisionModel('reviewer')).toBe(false)
    hub.saveRole('reviewer', { chain: [{ providerId: gw.id, model: 'typesafe/jev-1.13' }] })
    expect(hub.usesDecisionModel('reviewer')).toBe(true)
  })

  it('finds the gateway\'s decisions endpoint and remembers it', async () => {
    const { decisionEndpoints, systemOneClient } = await import('./systemone')
    expect(decisionEndpoints('https://openrouter.ai/api/v1', 'openai-compatible')).toContain('https://openrouter.ai/api/alpha/decisions')
    expect(decisionEndpoints('https://gw.example/v1', 'openai-compatible', 'https://gw.example/custom/decide')).toEqual(['https://gw.example/custom/decide'])
    const hits: string[] = []
    const fetchImpl = (async (url: string) => {
      hits.push(url)
      return url.endsWith('/v1/decisions')
        ? new Response(JSON.stringify({ model: 'typesafe/jev-1.13', answers: { d: { type: 'choice', choice: 'allow', confidence: 0.9, probabilities: {} } } }), { status: 200 })
        : new Response('{"error":{"message":"Invalid URL"}}', { status: 404 })
    }) as any
    const client = systemOneClient(decisionEndpoints('https://gw2.example/v1', 'openai-compatible'), 'k', {}, fetchImpl)
    const request = { model: 'typesafe/jev-1.13', state: 's', questions: { d: { type: 'choice' as const, criteria: { allow: 'a' } } } }
    expect((await client(request)).answers.d).toMatchObject({ choice: 'allow' })
    expect(hits).toEqual(['https://gw2.example/v1/systemone', 'https://gw2.example/v1/decisions'])
    await client(request)
    expect(hits.at(-1)).toBe('https://gw2.example/v1/decisions')
    expect(hits).toHaveLength(3)
    const none = systemOneClient(['https://gw3.example/v1/systemone'], 'k', {}, (async () => new Response('nope', { status: 404 })) as any)
    await expect(none(request)).rejects.toThrow(/没有找到决策接口/)
  })

  it('adds a missing /v1 to the base URL and explains a 401 from a gateway\'s web page', async () => {
    const { decisionEndpoints, systemOneClient } = await import('./systemone')
    expect(decisionEndpoints('https://magpie.example', 'typesafe')).toEqual(['https://magpie.example/v1/systemone'])
    expect(decisionEndpoints('https://magpie.example/', 'openai-compatible')[0]).toBe('https://magpie.example/v1/systemone')
    expect(decisionEndpoints('https://magpie.example/v1/systemone', 'typesafe')).toEqual(['https://magpie.example/v1/systemone'])
    expect(decisionEndpoints('https://api.typesafe.ai/v1', 'typesafe')).toEqual(['https://api.typesafe.ai/v1/systemone'])
    const request = { model: 'jev-latest', state: 's', questions: { d: { type: 'noul' as const } } }
    const page = systemOneClient(['https://gw4.example/systemone'], 'k', {}, (async () => new Response('open the link magpie web printed', { status: 401, statusText: 'Unauthorized' })) as any)
    await expect(page(request)).rejects.toThrow(/Base URL 可能指向了网页.*\/v1/)
    const badKey = systemOneClient(['https://gw5.example/v1/systemone'], 'k', {}, (async () => new Response('{"error":{"message":"not an enabled key"}}', { status: 401, statusText: 'Unauthorized' })) as any)
    await expect(badKey(request)).rejects.toThrow(/检查 API Key/)
  })

  it('offers the gateway\'s Jev on the review layer even when /models does not list it, and only there', async () => {
    store = openStore(':memory:')
    let live: string[] | Error = ['group/deepseek-v4.1-flash', 'gpt-x']
    let calls = 0
    const factory: ModelFactory = {
      language: () => { throw new Error('unused') }, embedding: () => { throw new Error('unused') },
      listModels: async () => { calls++; if (live instanceof Error) throw live; return live },
    }
    const hub = new ModelHub(store, new MemorySecrets(), factory)
    const gw = hub.createProvider({ kind: 'openai-compatible', name: '聚合网关', baseUrl: 'https://gw.example/v1', apiKey: 'k' })
    expect((await hub.modelOptions(gw.id, 'reviewer')).models).toEqual(['jev-latest', 'gpt-x', 'group/deepseek-v4.1-flash'])
    expect((await hub.modelOptions(gw.id, 'router')).models).toEqual(['gpt-x', 'group/deepseek-v4.1-flash'])
    live = ['gpt-x', 'typesafe/jev-1.13']
    // The gateway names its own Jev, so the generic suggestion is not added beside it.
    expect((await hub.modelOptions(gw.id, 'reviewer')).models).toEqual(['typesafe/jev-1.13', 'gpt-x'])
    expect((await hub.modelOptions(gw.id, 'worker')).models).toEqual(['gpt-x'])
    // A failure falls back to the last list the provider gave and says why; every call asks the provider again, so a retry
    // picks up a fixed key.
    live = new Error('401 Unauthorized')
    const failed = await hub.modelOptions(gw.id, 'reviewer')
    expect(failed).toMatchObject({ models: ['typesafe/jev-1.13', 'gpt-x'], error: '401 Unauthorized' })
    expect(failed.cachedAt).toBeTypeOf('number')
    live = ['gpt-y']
    expect(await hub.modelOptions(gw.id, 'reviewer')).toMatchObject({ models: ['jev-latest', 'gpt-y'] })
    expect(calls).toBe(6)
    const ts = hub.createProvider({ kind: 'typesafe', name: 'TypeSafe', apiKey: 'k' })
    expect((await hub.modelOptions(ts.id, 'reviewer')).models).toEqual(['jev-latest', 'gpt-y'])
  })

  it('lists live models newest first and never offers a hard-coded model id beside them', async () => {
    store = openStore(':memory:')
    const { parseModelCatalog } = await import('./discovery')
    // Anthropic dates models with ISO `created_at`, OpenAI-style lists with `created` in seconds.
    const anthropic = parseModelCatalog({ data: [{ id: 'claude-old', created_at: '2025-01-01T00:00:00Z' }, { id: 'claude-new', created_at: '2026-10-01T00:00:00Z' }] }, 'anthropic')
    expect(anthropic.map(m => m.id)).toEqual(['claude-new', 'claude-old'])
    expect(parseModelCatalog({ data: [{ id: 'a', created: 1_700_000_000 }, { id: 'b', created: 1_790_000_000 }, { id: 'c' }] }).map(m => m.id)).toEqual(['b', 'a', 'c'])
    const factory: ModelFactory = { language: () => { throw new Error('unused') }, embedding: () => { throw new Error('unused') }, listModels: async () => anthropic }
    const hub = new ModelHub(store, new MemorySecrets(), factory)
    const p = hub.createProvider({ kind: 'anthropic', name: 'Anthropic', apiKey: 'k' })
    expect((await hub.modelOptions(p.id, 'router')).models).toEqual(['claude-new', 'claude-old'])
  })

  it('starts a new install on a model picked from the live list, and only when no layer is set', async () => {
    store = openStore(':memory:')
    const { pickDefaultModel } = await import('./discovery')
    const t = (id: string, created?: number, type: 'chat' | 'embedding' = 'chat') => ({ id, type, ...(created ? { created } : {}) })
    expect(pickDefaultModel([t('gpt-a', 1), t('gpt-b-realtime', 9), t('gpt-b-mini', 8), t('gpt-b', 7), t('text-embedding-z', 10, 'embedding')])).toBe('gpt-b')
    expect(pickDefaultModel([t('gemini-2.5-pro'), t('gemini-10-pro'), t('gemini-10-flash-lite'), t('gemini-11-pro-preview')])).toBe('gemini-10-pro')
    expect(pickDefaultModel([t('llama-3.3-70b'), t('qwen3-8b')])).toBe('llama-3.3-70b')
    expect(pickDefaultModel([t('bge-m3', undefined, 'embedding')])).toBeUndefined()
    let live: { id: string; type: 'chat'; created: number }[] | Error = [t('m-old', 1) as any, t('m-new', 2) as any]
    const factory: ModelFactory = { language: () => { throw new Error('unused') }, embedding: () => { throw new Error('unused') },
      listModels: async () => { if (live instanceof Error) throw live; return live } }
    const hub = new ModelHub(store, new MemorySecrets(), factory)
    const p = hub.createProvider({ kind: 'openai', name: 'OpenAI', apiKey: 'k' })
    expect(await hub.applyLiveDefault(p.id)).toBe('m-new')
    expect(hub.resolve('worker')?.config.chain[0]).toEqual({ providerId: p.id, model: 'm-new' })
    live = [t('m-newer', 3) as any]
    expect(await hub.applyLiveDefault(p.id)).toBeUndefined()
    expect(hub.resolve('router')?.config.chain[0]?.model).toBe('m-new')
    const ts = hub.createProvider({ kind: 'typesafe', name: 'TypeSafe', apiKey: 'k' })
    hub.saveRole('router', { enabled: true, chain: [] })
    expect(await hub.applyLiveDefault(ts.id)).toBeUndefined()
  })

  it('lists every model of an aggregation gateway with its type, and puts the layer\'s kind first', async () => {
    store = openStore(':memory:')
    const live = [{ id: 'group/deepseek-v4.1-flash', type: 'chat' as const }, { id: 'siliconflow/BAAI/bge-m3', type: 'embedding' as const },
      { id: 'siliconflow/BAAI/bge-reranker-v2-m3', type: 'rerank' as const }, { id: 'typesafe/jev-latest', type: 'decision' as const }]
    const factory: ModelFactory = { language: () => { throw new Error('unused') }, embedding: () => { throw new Error('unused') }, listModels: async () => live }
    const hub = new ModelHub(store, new MemorySecrets(), factory)
    const gw = hub.createProvider({ kind: 'openai-compatible', name: '聚合网关', baseUrl: 'https://gw.example/v1', apiKey: 'k' })
    const all = await hub.modelOptions(gw.id)
    expect(all.models).toEqual(['group/deepseek-v4.1-flash', 'siliconflow/BAAI/bge-m3', 'siliconflow/BAAI/bge-reranker-v2-m3', 'typesafe/jev-latest'])
    expect(all.types).toMatchObject({ 'siliconflow/BAAI/bge-m3': 'embedding', 'typesafe/jev-latest': 'decision', 'group/deepseek-v4.1-flash': 'chat' })
    expect((await hub.modelOptions(gw.id, 'embedding')).models).toEqual(['siliconflow/BAAI/bge-m3', 'group/deepseek-v4.1-flash', 'siliconflow/BAAI/bge-reranker-v2-m3'])
    expect((await hub.modelOptions(gw.id, 'reviewer')).models[0]).toBe('typesafe/jev-latest')
    expect((await hub.modelOptions(gw.id, 'router')).models[0]).toBe('group/deepseek-v4.1-flash')
  })

  it('finds embedding models OpenRouter keeps off /models, and the Jev a gateway serves on its decision endpoint', async () => {
    const { listProviderModels } = await import('./factory')
    const hits: string[] = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      hits.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'openai/gpt-x', architecture: { modality: 'text->text', output_modalities: ['text'] } }] })
      if (url.endsWith('/embeddings/models')) return Response.json({ data: [{ id: 'cohere/embed-5-fast', architecture: { modality: 'text+image->embeddings', output_modalities: ['embeddings'] } }, { id: 'qwen/qwen3-emb-8b' }] })
      if (url.endsWith('/v1/systemone')) return Response.json({ error: { message: 'magpie knows no Jev model "?"; name the provider before it, like typesafe/jev-latest' } }, { status: 404 })
      return Response.json({ error: { message: 'not found' } }, { status: 404 })
    }) as typeof fetch
    const p = { id: 'p', kind: 'openai-compatible' as const, name: 'gw', baseUrl: 'https://gw.example/v1', secretRef: null, options: {} }
    expect(await listProviderModels(p, 'k', fetchImpl)).toEqual([
      { id: 'cohere/embed-5-fast', type: 'embedding', vision: true }, { id: 'openai/gpt-x', type: 'chat', vision: false },
      { id: 'qwen/qwen3-emb-8b', type: 'embedding' }, { id: 'typesafe/jev-latest', type: 'decision' }])
    expect(hits).toContain('POST https://gw.example/v1/systemone')
    // No decision endpoint and no embeddings list: just /models, and a failed /models still fails.
    const plain = (async (url: string) => url.endsWith('/v1/models') ? Response.json({ data: [{ id: 'm' }] }) : new Response('<html>', { status: 404 })) as typeof fetch
    expect(await listProviderModels(p, 'k', plain)).toEqual([{ id: 'm', type: 'chat' }])
    await expect(listProviderModels(p, 'k', (async () => new Response('', { status: 401, statusText: 'Unauthorized' })) as typeof fetch)).rejects.toThrow('401')
  })

  it('types models from list metadata and from their ids', async () => {
    const { parseModelCatalog, typeFromId, jevIdsIn } = await import('./discovery')
    expect(parseModelCatalog({ data: [
      { id: 'a', type: 'embedding' }, { id: 'b', sub_type: 'reranker' }, { id: 'c', type: 'model', native_endpoints: ['/v1/chat/completions'] },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }, { id: 'siliconflow/BAAI/bge-m3', type: 'model' },
    ] })).toEqual([{ id: 'a', type: 'embedding' }, { id: 'b', type: 'rerank' }, { id: 'c', type: 'chat' },
      { id: 'siliconflow/BAAI/bge-m3', type: 'embedding' }, { id: 'text-embedding-004', type: 'embedding' }])
    expect(['gpt-6', 'deepseek-v4.1-flash', 'claude-sonnet-5-5', 'jev-router'].map(m => typeFromId(m))).toEqual(['chat', 'chat', 'chat', 'chat'])
    expect(['BAAI/bge-reranker-v2-m3', 'jev-latest', 'whisper-1', 'dall-e-3', 'sora-2'].map(m => typeFromId(m))).toEqual(['rerank', 'decision', 'audio', 'image', 'video'])
    expect(jevIdsIn('name the provider before it, like typesafe/jev-latest.')).toEqual(['typesafe/jev-latest'])
    expect(jevIdsIn('unknown model gpt-x')).toEqual([])
  })
})

describe('reasoning defaults, auto intent, capabilities and 400 self-healing', () => {
  it('assigns per-layer default reasoning without polluting inherited layers, and maps background intents accurately', async () => {
    const { defaultReasoningOf } = await import('./roles')
    expect(defaultReasoningOf('router')).toBe('auto')
    expect(defaultReasoningOf('voice')).toBe('none')
    expect(defaultReasoningOf('worker')).toBe('high')
    expect(defaultReasoningOf('subagent')).toBe('high')
    expect(defaultReasoningOf('reviewer')).toBe('low')
    expect(defaultReasoningOf('watchdog')).toBe('low')
    expect(defaultReasoningOf('summarizer')).toBe('auto')
    expect(defaultReasoningOf('filter')).toBe('none')
    expect(defaultReasoningOf('vision')).toBe('low')

    const mock = new MockLanguageModelV4({ doGenerate: textResult('ok') })
    const { hub } = setup({ 'claude-sonnet-4-6': mock })
    const p = hub.createProvider({ kind: 'anthropic', name: 'Anthropic', apiKey: 'k' })
    // Even if router is set to 'low' or left as default 'auto', worker/subagent inheriting router's model keep 'high'.
    hub.saveRole('router', { chain: [{ providerId: p.id, model: 'claude-sonnet-4-6' }], temperature: 0.4 })
    expect(hub.resolve('router')?.config.reasoning).toBe('auto')
    expect(hub.resolve('worker')?.config.reasoning).toBe('high')
    expect(hub.resolve('subagent')?.config.reasoning).toBe('high')
    expect(hub.resolve('reviewer')?.config.reasoning).toBe('low')
    expect(hub.resolve('summarizer')?.config.reasoning).toBe('auto')

    await generateText({ model: hub.model('worker'), prompt: 'implement feature' })
    // Worker defaults to 'high'; on Anthropic, active thinking strips temperature to avoid 400 conflicts.
    expect(mock.doGenerateCalls.at(-1)?.reasoning).toBe('high')
    expect(mock.doGenerateCalls.at(-1)?.temperature).toBeUndefined()

    const intents = [
      ['triage', 'none'],
      ['distill', 'low'],
      ['ideas', 'medium'],
      ['goals', 'medium'],
      ['title', 'none'],
      ['compact', 'none'],
    ] as const
    for (const [intent, expected] of intents) {
      await generateText({ model: hub.model('summarizer', { intent }), prompt: 'background job' })
      expect(mock.doGenerateCalls.at(-1)?.reasoning, intent).toBe(expected)
    }
  })

  it('evaluates router auto reasoning in <1ms: none for casual/dispatch, low for medium/disambiguation, high for deep architecture analysis', async () => {
    const mock = new MockLanguageModelV4({ doGenerate: textResult('ok') })
    const { hub } = setup({ 'gpt-5.2': mock })
    const p = hub.createProvider({ kind: 'openai', name: 'OpenAI', apiKey: 'k' })
    hub.saveRole('router', { chain: [{ providerId: p.id, model: 'gpt-5.2' }] })

    for (const casual of ['早', '在吗', '好，开始吧', '帮我打开百度查一下天气', '<report ticket_id="tkt_1" status="ready">任务已完成</report>']) {
      await generateText({ model: hub.model('router'), prompt: casual })
      expect(mock.doGenerateCalls.at(-1)?.reasoning, casual).toBe('none')
    }

    for (const deep of [
      '请深入对比这两个微服务架构方案的优缺点，并给出根因排查与重构设计规划',
      '<message trigger_id="trg_1" source="webchat">\ntext:\n为什么这里的分布式锁在高并发下会出现死锁？请分析原理并对比权衡方案\n</message>\n<now>2026-11-17</now>',
      '<report ticket_id="tkt_1" status="failed">err 1</report>\n<report ticket_id="tkt_2" status="blocked">err 2</report>',
    ]) {
      await generateText({ model: hub.model('router'), prompt: deep })
      expect(mock.doGenerateCalls.at(-1)?.reasoning, deep).toBe('high')
    }
  })

  it('aligns model capabilities: fixed -high suffix omits reasoning, and pure reasoning models clamp none to low', async () => {
    const fixedMock = new MockLanguageModelV4({ doGenerate: textResult('ok') })
    const o3Mock = new MockLanguageModelV4({ doGenerate: textResult('ok') })
    const r1Mock = new MockLanguageModelV4({ doGenerate: textResult('ok') })
    const { hub } = setup({ 'gemini-4-argon-high': fixedMock, o3: o3Mock, 'deepseek-reasoner': r1Mock })
    const gw = hub.createProvider({ kind: 'openai-compatible', name: 'GW', baseUrl: 'https://gw.example/v1', apiKey: 'k' })

    const fixedRef = { providerId: gw.id, model: 'gemini-4-argon-high' }
    expect(hub.reasoningInfo(fixedRef)).toEqual({ supported: false, fixedById: true, canDisable: false, levels: [] })
    hub.saveRole('worker', { chain: [fixedRef], reasoning: 'high' })
    await generateText({ model: hub.model('worker'), prompt: 'run' })
    expect(fixedMock.doGenerateCalls[0]?.reasoning).toBeUndefined()

    for (const [modelId, mock] of [['o3', o3Mock], ['deepseek-reasoner', r1Mock]] as const) {
      const ref = { providerId: gw.id, model: modelId }
      const info = hub.reasoningInfo(ref)
      expect(info.supported).toBe(true)
      expect(info.canDisable).toBe(false)
      expect(info.levels).not.toContain('none')
      hub.saveRole('router', { chain: [ref], reasoning: 'none' })
      await generateText({ model: hub.model('router'), prompt: '在吗' })
      expect(mock.doGenerateCalls.at(-1)?.reasoning, modelId).toBe('low')
    }
  })

  it('self-heals on 400 reasoning errors (downgrading none -> low or stripping unsupported reasoning) and caches in SQLite KV', async () => {
    const minLowCalls: (string | undefined)[] = []
    const unsupportedCalls: (string | undefined)[] = []
    const minLowModel = new MockLanguageModelV4({
      doGenerate: async opts => {
        minLowCalls.push(opts.reasoning as string | undefined)
        if (opts.reasoning === 'none') {
          throw new APICallError({ message: "Invalid value: 'none'. Supported values are: 'low', 'medium', 'high'.", url: 'x', requestBodyValues: {}, statusCode: 400, isRetryable: false })
        }
        return textResult('healed-low')
      },
    })
    const legacyModel = new MockLanguageModelV4({
      doGenerate: async opts => {
        unsupportedCalls.push(opts.reasoning as string | undefined)
        if (opts.reasoning !== undefined) {
          throw new APICallError({ message: 'Unknown parameter: reasoning_effort', url: 'x', requestBodyValues: {}, statusCode: 400, isRetryable: false })
        }
        return textResult('healed-strip')
      },
    })

    const { hub } = setup({ 'custom-reasoner': minLowModel, 'custom-legacy': legacyModel })
    const gw = hub.createProvider({ kind: 'openai-compatible', name: 'GW', baseUrl: 'https://gw.example/v1', apiKey: 'k' })

    // 1. 400 Invalid value: 'none' -> auto-upgrades to 'low', succeeds without recording a failure, and caches minLevel: 'low'
    const reasonerRef = { providerId: gw.id, model: 'custom-reasoner' }
    hub.saveRole('router', { chain: [reasonerRef], reasoning: 'none' })
    const r1 = await generateText({ model: hub.model('router'), prompt: 'hi', maxRetries: 0 })
    expect(r1.text).toBe('healed-low')
    expect(minLowCalls).toEqual(['none', 'low'])
    expect(hub.reasoningInfo(reasonerRef).canDisable).toBe(false)
    expect(hub.reasoningInfo(reasonerRef).levels).not.toContain('none')
    expect(hub.usageSince(0).find(u => u.model === 'custom-reasoner')).toMatchObject({ calls: 1, failures: 0 })

    // Next call uses cached minLevel: 'low' directly without sending 'none'
    await generateText({ model: hub.model('router'), prompt: 'hi again', maxRetries: 0 })
    expect(minLowCalls).toEqual(['none', 'low', 'low'])

    // 2. 400 Unknown parameter: reasoning_effort -> strips reasoning, succeeds, and permanently caches unsupported: true
    const legacyRef = { providerId: gw.id, model: 'custom-legacy' }
    hub.saveRole('worker', { chain: [legacyRef], reasoning: 'high' })
    const r2 = await generateText({ model: hub.model('worker'), prompt: 'work', maxRetries: 0 })
    expect(r2.text).toBe('healed-strip')
    expect(unsupportedCalls).toEqual(['high', undefined])
    expect(hub.reasoningInfo(legacyRef)).toEqual({ supported: false, fixedById: false, canDisable: true, levels: [] })
    expect(hub.usageSince(0).find(u => u.model === 'custom-legacy')).toMatchObject({ calls: 1, failures: 0 })

    // Next call skips reasoning parameter altogether
    await generateText({ model: hub.model('worker'), prompt: 'work again', maxRetries: 0 })
    expect(unsupportedCalls).toEqual(['high', undefined, undefined])
  })
})
