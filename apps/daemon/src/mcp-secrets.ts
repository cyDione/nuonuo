/**
 * MCP settings secret hygiene: sensitive `env`/`headers` values live in the SecretStore
 * (`mcp:<server>:<env|header>:<key>`), while SQLite KV and `GET /v1/settings/mcp` only ever see `'••••••'`.
 * Pure `${ENV_VAR}` placeholders stay in KV so the daemon can expand them from its own environment.
 */
import { isSecretMcpKey, MCP_SECRET_MASK, mcpSecretRef, type McpServerConfig } from '@nuonuo/agent-runtime'
import { DomainError } from '@nuonuo/core'
import { kvGet, kvSet, type Store } from '@nuonuo/db'
import type { SecretStore } from '@nuonuo/models'

export const MCP_SETTINGS_KEY = 'settings:mcp'
const ENV_PLACEHOLDER = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/

/** A value that is exactly one `${VAR}` reference is kept in KV and expanded from the daemon environment. */
export const isEnvPlaceholder = (value: string): boolean => ENV_PLACEHOLDER.test(String(value ?? '').trim())

const SLOTS = ['env', 'header'] as const
type Slot = (typeof SLOTS)[number]

const slotMap = (server: McpServerConfig, slot: Slot): Record<string, string> | undefined =>
  slot === 'env' ? server.env : server.headers

const setSlotMap = (server: McpServerConfig, slot: Slot, value: Record<string, string>): void => {
  if (slot === 'env') server.env = value
  else server.headers = value
}

/** Full origin (scheme + host + port) of a URL, lowercased; empty when missing or invalid. */
const originOf = (raw: string | undefined): string => {
  if (!raw) return ''
  try { return new URL(raw).origin.toLowerCase() } catch { return '' }
}

/** Copies servers for API responses, masking any sensitive value that is not a pure placeholder or already masked. */
export function publicMcpServers(servers: readonly McpServerConfig[]): McpServerConfig[] {
  return servers.map(server => {
    const out: McpServerConfig = { ...server }
    for (const slot of SLOTS) {
      const source = slotMap(server, slot)
      if (!source) continue
      const masked: Record<string, string> = {}
      for (const [key, value] of Object.entries(source)) {
        const sensitive = value === MCP_SECRET_MASK || isSecretMcpKey(slot, key, value)
        masked[key] = sensitive && !isEnvPlaceholder(value) ? MCP_SECRET_MASK : value
      }
      setSlotMap(out, slot, masked)
    }
    return out
  })
}

/**
 * Moves legacy plaintext sensitive env/headers out of `kv['settings:mcp']` into the SecretStore and rewrites the
 * stored values as `'••••••'`. Idempotent; returns how many values were migrated.
 */
export function migrateMcpSecrets(store: Store, secrets: SecretStore): number {
  const servers = kvGet<McpServerConfig[]>(store, MCP_SETTINGS_KEY) ?? []
  let migrated = 0
  const next = servers.map(server => {
    const out: McpServerConfig = { ...server }
    for (const slot of SLOTS) {
      const source = slotMap(server, slot)
      if (!source) continue
      const rewritten: Record<string, string> = {}
      for (const [key, value] of Object.entries(source)) {
        if (value === MCP_SECRET_MASK || isEnvPlaceholder(value) || !isSecretMcpKey(slot, key, value)) {
          rewritten[key] = value
          continue
        }
        secrets.set(mcpSecretRef(server.name, slot, key), value)
        rewritten[key] = MCP_SECRET_MASK
        migrated++
      }
      setSlotMap(out, slot, rewritten)
    }
    return out
  })
  if (migrated > 0) kvSet(store, MCP_SETTINGS_KEY, next)
  return migrated
}

/**
 * Marks an MCP env/header slot as masked after its secret was filled in through a credential input card, so the
 * manager resolves the new SecretStore value on the next sync.
 */
export function activateMcpSecret(store: Store, serverName: string, slot: Slot, key: string): void {
  const servers = kvGet<McpServerConfig[]>(store, MCP_SETTINGS_KEY) ?? []
  let changed = false
  const next = servers.map(server => {
    if (server.name !== serverName) return server
    const source = { ...(slotMap(server, slot) ?? {}) }
    if (source[key] === MCP_SECRET_MASK) return server
    source[key] = MCP_SECRET_MASK
    const out: McpServerConfig = { ...server }
    setSlotMap(out, slot, source)
    changed = true
    return out
  })
  if (changed) kvSet(store, MCP_SETTINGS_KEY, next)
}

/**
 * Validates and persists the owner's MCP server list:
 * - real sensitive values are written to the SecretStore and replaced with `'••••••'` in KV;
 * - `'••••••'` keeps the previously stored secret, but an HTTP server whose URL hostname changed may not reuse a
 *   masked sensitive header (prevents moving a stored header secret to another origin);
 * - removing a server, renaming it or removing a key deletes the matching SecretStore entries.
 */
export function saveMcpServers(store: Store, secrets: SecretStore, servers: readonly McpServerConfig[]): McpServerConfig[] {
  const previous = kvGet<McpServerConfig[]>(store, MCP_SETTINGS_KEY) ?? []
  const writes = new Map<string, string>()
  const next: McpServerConfig[] = servers.map(server => {
    const prev = previous.find(p => p.name === server.name)
    const out: McpServerConfig = { ...server }
    for (const slot of SLOTS) {
      const source = slotMap(server, slot)
      if (!source) continue
      const rewritten: Record<string, string> = {}
      for (const [key, value] of Object.entries(source)) {
        const sensitive = value === MCP_SECRET_MASK || isSecretMcpKey(slot, key, value)
        if (!sensitive || isEnvPlaceholder(value)) {
          rewritten[key] = value
          continue
        }
        const ref = mcpSecretRef(server.name, slot, key)
        if (value === MCP_SECRET_MASK) {
          if (slot === 'header' && server.transport === 'http') {
            // A stored header secret is pinned to its exact origin (scheme + host + port). Reusing a masked value
            // across a protocol downgrade, port change, host change, or from stdio / a missing URL is refused.
            const nextOrigin = originOf(server.url)
            const prevOrigin = prev && prev.transport === 'http' ? originOf(prev.url) : ''
            if (!nextOrigin || !prevOrigin || prevOrigin !== nextOrigin) {
              throw new DomainError('invalid', `修改 MCP 服务「${server.name}」的地址来源（协议、域名或端口）后必须重新填写请求头 ${key}`)
            }
          }
          if (!secrets.get(ref)) {
            throw new DomainError('invalid', `MCP 服务「${server.name}」的${slot === 'env' ? '环境变量' : '请求头'} ${key} 缺少密钥，请重新填写`)
          }
          rewritten[key] = MCP_SECRET_MASK
          continue
        }
        writes.set(ref, value)
        rewritten[key] = MCP_SECRET_MASK
      }
      setSlotMap(out, slot, rewritten)
    }
    return out
  })

  // Secret refs that are no longer referenced by the new list (deleted server, renamed server, removed key).
  const keptRefs = new Set<string>()
  for (const server of next) {
    for (const slot of SLOTS) {
      for (const [key, value] of Object.entries(slotMap(server, slot) ?? {})) {
        if (value === MCP_SECRET_MASK) keptRefs.add(mcpSecretRef(server.name, slot, key))
      }
    }
  }
  const deletes = new Set<string>()
  for (const server of previous) {
    for (const slot of SLOTS) {
      for (const [key, value] of Object.entries(slotMap(server, slot) ?? {})) {
        if (value !== MCP_SECRET_MASK && !isSecretMcpKey(slot, key, value)) continue
        const ref = mcpSecretRef(server.name, slot, key)
        if (!keptRefs.has(ref)) deletes.add(ref)
      }
    }
  }
  for (const ref of deletes) if (!writes.has(ref)) secrets.delete(ref)
  for (const [ref, value] of writes) secrets.set(ref, value)
  kvSet(store, MCP_SETTINGS_KEY, next)
  return next
}
