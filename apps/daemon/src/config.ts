import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'

import pkg from '../package.json' with { type: 'json' }
import { resolveHome } from './legacy'

/** From apps/daemon/package.json; a release tag must match it (the release workflow checks). */
export const VERSION: string = pkg.version
export const DEFAULT_PORT = 7420
export const DEFAULT_HOST = '127.0.0.1'

export type ConfigSource = 'flag' | 'env' | 'file' | 'default'

export interface DaemonConfig {
  home: string
  port: number
  /**
   * The address the service listens on. Loopback (the default) keeps it on this machine; another address (0.0.0.0 for
   * every interface) exposes the authenticated `/v1/*` API to the network.
   */
  host: string
  /** Whether the daemon also serves the built-in WebUI static files. Off by default; enable via `--web` or `NUONUO_WEB=1`. */
  web: boolean
  /** Where host, port, and web came from, so settings can show when a flag or env var overrides the saved config. */
  sources: { host: ConfigSource; port: ConfigSource; web: ConfigSource }
  dev: boolean
  /** Extra origins allowed in dev mode (Vite dev server). */
  devOrigins: string[]
  /** Extra origins explicitly trusted for credentialed WebUI cookies (via `NUONUO_TRUSTED_ORIGINS`). */
  trustedOrigins?: string[]
}

/** What settings (or `nuonuo config`) saves in `<home>/config.json`; applied on the next start. */
export interface SavedConfig { host?: string; port?: number; web?: boolean }

/** NUONUO_HOME, else ~/.nuonuo (or ~/.super-assistant until `start` moves it; see legacy.ts). */
export const homeDir = () => resolveHome()

export function readSavedConfig(home: string): SavedConfig {
  try {
    const raw = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as SavedConfig
    return {
      ...(typeof raw.host === 'string' && raw.host.trim() ? { host: raw.host.trim() } : {}),
      ...(validPort(raw.port) ? { port: raw.port } : {}),
      ...(typeof raw.web === 'boolean' ? { web: raw.web } : {}),
    }
  } catch { return {} }
}

export function writeSavedConfig(home: string, patch: SavedConfig): SavedConfig {
  if (patch.host !== undefined && !validHost(patch.host)) throw new Error(`无效的监听地址：${patch.host}`)
  if (patch.port !== undefined && !validPort(patch.port)) throw new Error(`无效的端口：${patch.port}（1–65535）`)
  const next = { ...readSavedConfig(home), ...patch }
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'config.json'), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

export const validPort = (port: unknown): port is number => Number.isInteger(port) && (port as number) >= 0 && (port as number) <= 65535
/** An IPv4/IPv6 literal or a host name; the service binds to it, so anything else would only fail later. */
export const validHost = (host: string) => isIP(host) !== 0 || /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host)
export const isLoopback = (host: string) => host === 'localhost' || host === '::1' || /^127\./.test(host)
export const isWildcard = (host: string) => host === '0.0.0.0' || host === '::'

/** The address to reach a service listening on `host` from this machine: loopback for a wildcard bind. */
export function connectHost(host: string): string {
  const h = isWildcard(host) ? '127.0.0.1' : host
  return h.includes(':') ? `[${h}]` : h
}

/** URLs for a service listening on `host`: the interface addresses for a wildcard bind, else the address itself. */
export function networkUrls(host: string, port: number): string[] {
  if (isLoopback(host)) return []
  if (!isWildcard(host)) return [`http://${connectHost(host)}:${port}`]
  const v6 = host === '::'
  return Object.values(networkInterfaces()).flat()
    .filter(a => a && !a.internal && (a.family === 'IPv4' || (v6 && a.family === 'IPv6' && !a.address.startsWith('fe80'))))
    .map(a => `http://${a!.family === 'IPv6' ? `[${a!.address}]` : a!.address}:${port}`)
}

function parseEnvBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return undefined
}

/** Parses comma-separated `NUONUO_TRUSTED_ORIGINS` into normalized `http(s)://host[:port]` origins. */
export function parseTrustedOrigins(raw: string | undefined): string[] {
  if (!raw) return []
  const out: string[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '')
    if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null') continue
    try {
      const u = new URL(trimmed)
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== 'null') {
        if (!out.includes(u.origin)) out.push(u.origin)
      }
    } catch {
      // Ignore malformed entries rather than failing daemon startup.
    }
  }
  return out
}

export function resolveConfig(opts: { port?: number; host?: string; web?: boolean; dev?: boolean } = {}): DaemonConfig {
  const home = homeDir()
  const saved = readSavedConfig(home)
  const envPort = Number(process.env.NUONUO_PORT)
  const envHost = process.env.NUONUO_HOST?.trim()
  const envWeb = parseEnvBool(process.env.NUONUO_WEB)
  const [port, portSource]: [number, ConfigSource] = opts.port !== undefined ? [opts.port, 'flag']
    : validPort(envPort) && process.env.NUONUO_PORT ? [envPort, 'env']
    : saved.port !== undefined ? [saved.port, 'file'] : [DEFAULT_PORT, 'default']
  const [host, hostSource]: [string, ConfigSource] = opts.host ? [opts.host, 'flag']
    : envHost ? [envHost, 'env'] : saved.host ? [saved.host, 'file'] : [DEFAULT_HOST, 'default']
  const [web, webSource]: [boolean, ConfigSource] = opts.web !== undefined ? [opts.web, 'flag']
    : envWeb !== undefined ? [envWeb, 'env']
    : saved.web !== undefined ? [saved.web, 'file'] : [false, 'default']
  if (!validPort(port)) throw new Error(`无效的端口：${port}（1–65535）`)
  if (!validHost(host)) throw new Error(`无效的监听地址：${host}`)
  const dev = Boolean(opts.dev)
  return {
    home,
    port,
    host,
    web,
    sources: { host: hostSource, port: portSource, web: webSource },
    dev,
    devOrigins: dev ? ['http://localhost:5173', 'http://127.0.0.1:5173'] : [],
    trustedOrigins: parseTrustedOrigins(process.env.NUONUO_TRUSTED_ORIGINS),
  }
}

/**
 * Loads `<home>/env` (KEY=value lines) into the environment, without overriding what is already set. A service started
 * at login (launchd / systemd) does not see the shell's exports, so keys such as OPENAI_API_KEY live here instead.
 * The file holds secrets: it is kept at mode 0600.
 */
export function loadEnvFile(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const file = join(home, 'env')
  if (!existsSync(file)) return []
  try { if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600) } catch { /* best effort */ }
  const loaded: string[] = []
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    const value = m[2]!.replace(/^(['"])(.*)\1$/, '$2')
    if (env[m[1]!] === undefined) { env[m[1]!] = value; loaded.push(m[1]!) }
  }
  return loaded
}
