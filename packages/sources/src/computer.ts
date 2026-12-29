/**
 * Cloud computers (云电脑): a Linux machine of 糯糯's own somewhere else, which a plugin connects. The plugin only says how
 * to reach one provider's machine (its state, waking it, running one command); everything else is shared here, so a new
 * provider is a small adapter, like a chat app under the Channel layer:
 *
 * - waking and probing: before use the machine is woken if it sleeps, probed, and kept awake while a task uses it;
 * - its own space: with sudo, an account `nuonuo` (in the docker group, without sudo) whose home is on the persistent
 *   disk, so the owner's own files, browser and sessions on that machine stay untouched;
 * - the tools: a shell with background jobs, moving files between the task folder here and there, and a browser service
 *   with several Chromium profiles and named tabs open at once;
 * - being the default: unless the owner chose 本机 in 执行, a worker's `shell` runs there and the local one becomes
 *   `local_shell` (see `computerExtension`).
 */
import type { Blobs, TurnContext } from '@nuonuo/agent-runtime'
import { resolveInside, SNAPSHOT_SCRIPT } from '@nuonuo/agent-runtime'
import type { AgentExtensions, Ticket } from '@nuonuo/core'
import { tool, type ToolSet } from 'ai'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, posix } from 'node:path'
import { z } from 'zod'
import { BROWSER_SH, BROWSERD_SOURCE } from './computer-browserd'
import type { PluginContext } from './plugins'

// ── What a provider plugin implements ──────────────────────────────────────

export interface ComputerCapabilities {
  /** The login user may `sudo -n`: nuonuo gets an account of its own. Without it, nuonuo works in a folder of the login user. */
  sudo: boolean
  /** Docker is installed. */
  docker: boolean
  /** The machine pauses by itself when idle (and is woken before use). */
  sleeps: boolean
  /** A folder on a disk that survives restarts; nuonuo's space is `<dataDir>/nuonuo`. */
  dataDir: string
  /** The longest one `exec` may take, in seconds. */
  maxExecSeconds: number
  /** Variables set for every command (e.g. to keep browsers off the owner's screen). */
  env?: Record<string, string>
  /** Graphical X11 desktop on the machine (e.g. `{ display: ':1', width: 1280, height: 800 }`). */
  desktop?: boolean | { display: string; width?: number; height?: number }
}

export type ComputerState = 'ready' | 'asleep' | 'waking' | 'off' | 'unconfigured' | 'error'

export interface ComputerStatus {
  state: ComputerState
  /** The machine's name at the provider. */
  name?: string
  /** One line for the owner (why it is off, which plan…). */
  detail?: string
  /** When waking is refused for a while (a provider's cooldown). */
  retryAfterSeconds?: number
}

export interface ComputerExecRequest {
  /** A bash command line, run as the machine's login user. */
  command: string
  stdin?: string
  timeoutSeconds: number
}

export interface ComputerExecResult { exitCode: number; stdout: string; stderr: string; timedOut?: boolean; truncated?: boolean }

/** A cloud computer provider, declared in a plugin's `computers`. Every method gets the plugin's own context. */
export interface ComputerKind<Ctx = PluginContext> {
  /** Lowercase letters, digits, `-` and `_`; unique among providers. */
  id: string
  title: string
  description?: string
  capabilities: ComputerCapabilities
  /** Where the machine is now, without waking it. */
  status(ctx: Ctx): Promise<ComputerStatus>
  /** Wakes or starts it and waits until it runs (or says why it cannot). */
  wake(ctx: Ctx): Promise<ComputerStatus>
  exec(ctx: Ctx, request: ComputerExecRequest): Promise<ComputerExecResult>
  /** Keeps it from pausing for `seconds` while a task waits on it silently (renewed while the task uses it). */
  keepAwake?(ctx: Ctx, request: { key: string; seconds: number }): Promise<void>
  /** Starts (and installs if needed) the graphical desktop so X11 is running. */
  startDesktop?(ctx: Ctx): Promise<void>
  /** Returns a browser-embeddable stream URL for the graphical desktop (e.g. noVNC). */
  desktopUrl?(ctx: Ctx, opts?: { viewOnly?: boolean }): Promise<{ url: string; expiresAt?: string }>
  /** Notifies the provider when the owner takes over or hands back the desktop. */
  desktopControl?(ctx: Ctx, action: 'takeover' | 'handback'): Promise<void>
}

/** Identity with checks, for plugins: `sdk.defineComputer({...})`. */
export function defineComputer<Ctx = PluginContext>(kind: ComputerKind<Ctx>): ComputerKind<Ctx> {
  const problem = computerProblem(kind)
  if (problem) throw new Error(problem)
  return kind
}

export function computerProblem(kind: unknown): string | undefined {
  const k = kind as Partial<ComputerKind<unknown>> | undefined
  if (!k || typeof k !== 'object') return '云电脑必须是对象'
  if (typeof k.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(k.id)) return `云电脑 id「${String(k?.id)}」不合法`
  if (typeof k.title !== 'string' || !k.title) return `云电脑 ${k.id} 缺少 title`
  for (const m of ['status', 'wake', 'exec'] as const) if (typeof k[m] !== 'function') return `云电脑 ${k.id} 缺少 ${m}`
  const c = k.capabilities
  if (!c || typeof c.dataDir !== 'string' || !c.dataDir.startsWith('/') || typeof c.maxExecSeconds !== 'number') return `云电脑 ${k.id} 的 capabilities 不完整（dataDir、maxExecSeconds）`
  if (c.env !== undefined) {
    if (!c.env || typeof c.env !== 'object' || Array.isArray(c.env)) return `云电脑 ${k.id} 的 env 必须是对象`
    for (const [key, value] of Object.entries(c.env)) {
      if (typeof value !== 'string' || !isSafeEnvKey(key)) return `云电脑 ${k.id} 的环境变量「${key}」不合法`
    }
  }
  return undefined
}

/** A provider with its plugin's context bound, as the service uses it. */
export interface BoundComputer {
  id: string
  title: string
  description?: string
  pluginId: string
  capabilities: ComputerCapabilities
  status(): Promise<ComputerStatus>
  wake(): Promise<ComputerStatus>
  exec(request: ComputerExecRequest): Promise<ComputerExecResult>
  keepAwake?(request: { key: string; seconds: number }): Promise<void>
  startDesktop?(): Promise<void>
  desktopUrl?(opts?: { viewOnly?: boolean }): Promise<{ url: string; expiresAt?: string }>
  desktopControl?(action: 'takeover' | 'handback'): Promise<void>
}

export type DesktopAction =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; double?: boolean }
  | { type: 'move'; x: number; y: number }
  | { type: 'drag'; fromX: number; fromY: number; toX: number; toY: number }
  | { type: 'scroll'; direction?: 'up' | 'down' | 'left' | 'right'; amount?: number; dy?: number; dx?: number }
  | { type: 'type'; text: string }
  | { type: 'paste'; text: string }
  | { type: 'press'; key: string }
  | { type: 'key'; key: string }
  | { type: 'goto'; url: string }
  | { type: 'reload' }

// ── The shared layer ───────────────────────────────────────────────────────

/** Bumped when the setup below changes, so every machine is set up again once. */
const SETUP_REVISION = 2
export function setupVersionOf(c: Pick<BoundComputer, 'capabilities'>): string {
  return createHash('sha256')
    .update(`${SETUP_REVISION}\n${BROWSERD_SOURCE}\n${BROWSER_SH}\n${SNAPSHOT_SCRIPT}\n${JSON.stringify(c.capabilities.env ?? {})}\n${JSON.stringify(c.capabilities.desktop ?? null)}`)
    .digest('hex')
    .slice(0, 12)
}
const PLAYWRIGHT = 'playwright-core@1'
const ACCOUNT = 'nuonuo'
/** Re-probe a machine after this long without a successful command. */
const READY_FOR_MS = 60_000
const LEASE_SECONDS = 900
const OUTPUT_LIMIT = 60_000
const CHUNK = 256 * 1024
const FILE_LIMIT = 100 * 1024 * 1024

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64')
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const UNSAFE_ENV_KEY = /^(?:LD_|DYLD_|NODE_|BASH_|ENV$|IFS$|PATH$|SHELLOPTS$|BASHOPTS$|PS4$|PROMPT_COMMAND$|CDPATH$|GLOBIGNORE$)/
const isSafeEnvKey = (key: string) => ENV_KEY.test(key) && !UNSAFE_ENV_KEY.test(key)

function envExports(env: Record<string, string>): string {
  return Object.entries(env).map(([key, value]) => {
    if (!isSafeEnvKey(key)) throw new ComputerError(`不安全的云电脑环境变量：${key}`)
    return `export ${key}=${q(value)}`
  }).join('\n')
}

function webUrlProblem(raw: string): string | undefined {
  if (raw === 'about:blank') return undefined
  try {
    const url = new URL(raw)
    if (url.protocol === 'http:' || url.protocol === 'https:') return undefined
  } catch { /* 不是合法网址 */ }
  return '只支持 http/https 网址'
}

function checkBrowserUrl(raw: string): string {
  const problem = webUrlProblem(raw)
  if (problem) throw new ComputerError(problem)
  return raw
}

const isWebUrl = (raw: string) => !webUrlProblem(raw)

export class ComputerError extends Error {}

export interface ComputerView extends ComputerStatus { id: string; title: string; description?: string; pluginId: string; workspace: string; capabilities: ComputerCapabilities }

export interface BrowserTab { name: string; url: string; title: string; handoff?: boolean }
export interface BrowserInfo { name: string; tabs: BrowserTab[]; idleSeconds: number }

interface Session { readyAt: number; desktopReadyAt: number; readyPromise?: Promise<void>; setup?: Promise<void>; desktop?: Promise<void> }

const XDO_BUTTONS = { left: 1, middle: 2, right: 3 } as const
const XDO_WHEEL = { up: 4, down: 5, left: 6, right: 7 } as const
const XDO_KEYS: Record<string, string> = {
  enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'space', ' ': 'space',
  backspace: 'BackSpace', delete: 'Delete', del: 'Delete', insert: 'Insert', home: 'Home', end: 'End',
  pageup: 'Prior', pagedown: 'Next', arrowup: 'Up', up: 'Up', arrowdown: 'Down', down: 'Down',
  arrowleft: 'Left', left: 'Left', arrowright: 'Right', right: 'Right',
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift',
  meta: 'super', cmd: 'super', command: 'super', super: 'super', win: 'super',
  '+': 'plus', '-': 'minus', '=': 'equal', '/': 'slash', '\\': 'backslash', '.': 'period', ',': 'comma',
  ';': 'semicolon', ':': 'colon', "'": 'apostrophe', '"': 'quotedbl', '[': 'bracketleft', ']': 'bracketright', '`': 'grave',
}

export function mapXdoKey(raw: string): string {
  if (raw === ' ') return 'space'
  if (raw === '+') return 'plus'
  const parts = raw.replace(/\+\+$/, '+plus').split('+').filter(Boolean)
  if (!parts.length) throw new ComputerError(`无效的按键：${JSON.stringify(raw)}`)
  const hasShift = parts.some(p => p.toLowerCase() === 'shift')
  return parts.map(part => {
    const lower = part.toLowerCase()
    if (XDO_KEYS[lower]) return XDO_KEYS[lower]
    if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return lower.toUpperCase()
    if (/\s/.test(part)) throw new ComputerError(`无效的按键：${JSON.stringify(raw)}`)
    if (parts.length > 1 && !hasShift && /^[A-Z]$/.test(part)) return lower
    return part
  }).join('+')
}

function px(name: string, v: number): number {
  if (!Number.isFinite(v)) throw new ComputerError(`无效的坐标 ${name}：${v}`)
  return Math.max(0, Math.min(16384, Math.round(v)))
}

const cleanBrowserTitle = (raw: string): string =>
  raw.trim().replace(/\s*-\s*(Chromium(\s+Web\s+Browser)?|Google\s+Chrome)\s*$/i, '').trim()

export class Computers {
  private sessions = new Map<string, Session>()
  private leases = new Map<string, number>()
  private desktopHandoffs = new Set<string>()
  private desktopEpochs = new Map<string, number>()
  private lastDesktopUrls = new Map<string, string>()

  constructor(private list: () => BoundComputer[], private now: () => number = Date.now) {}

  setDesktopHandoff(c: BoundComputer, active: boolean): void {
    const had = this.desktopHandoffs.has(c.id)
    if (active === had) return
    if (active) this.desktopHandoffs.add(c.id)
    else this.desktopHandoffs.delete(c.id)
    this.desktopEpochs.set(c.id, (this.desktopEpochs.get(c.id) ?? 0) + 1)
  }

  hasDesktopHandoff(c: BoundComputer): boolean {
    return this.desktopHandoffs.has(c.id)
  }

  /** Monotonic per-computer desktop handoff generation; both entering and leaving a handoff advance it. */
  desktopEpoch(c: BoundComputer): number {
    return this.desktopEpochs.get(c.id) ?? 0
  }

  private assertDesktopAllowed(c: BoundComputer, startEpoch: number, owner?: boolean): void {
    if (!owner && (this.desktopHandoffs.has(c.id) || this.desktopEpoch(c) !== startEpoch)) {
      throw new ComputerError('主人正在接管云电脑桌面，等交还后再继续')
    }
  }

  all(): BoundComputer[] {
    const seen = new Set<string>()
    return this.list().filter(c => !seen.has(c.id) && seen.add(c.id))
  }

  /** The computer tasks use: the first connected provider. */
  current(): BoundComputer | undefined { return this.all()[0] }

  get(id: string): BoundComputer {
    const c = this.all().find(x => x.id === id)
    if (!c) throw new ComputerError(`没有云电脑 ${id}（插件没开？）`)
    return c
  }

  /** nuonuo's own folder on that machine. */
  workspace(c: BoundComputer): string { return posix.join(c.capabilities.dataDir, ACCOUNT) }
  taskDir(c: BoundComputer, ticketId: string): string { return posix.join(this.workspace(c), 'tasks', ticketId) }

  async views(): Promise<ComputerView[]> {
    return Promise.all(this.all().map(async c => {
      const status = await c.status().catch(error => ({ state: 'error' as const, detail: (error as Error).message }))
      return { id: c.id, title: c.title, ...(c.description ? { description: c.description } : {}), pluginId: c.pluginId, workspace: this.workspace(c), capabilities: c.capabilities, ...status }
    }))
  }

  /** Wakes the machine if needed, checks that it answers, and sets nuonuo's space up the first time (or after an update). */
  async ready(c: BoundComputer): Promise<void> {
    const s = this.session(c)
    if (this.now() - s.readyAt < READY_FOR_MS) {
      if (c.capabilities.desktop) await this.ensureDesktop(c)
      return
    }
    s.readyPromise ??= (async () => {
      s.desktopReadyAt = 0
      let st = await c.status()
      if (st.state === 'unconfigured') throw new ComputerError(st.detail ?? `${c.title} 还没设置好：在插件设置里填好再试`)
      if (st.state !== 'ready') st = await c.wake()
      if (st.state !== 'ready') {
        const wait = st.retryAfterSeconds ? `，大约 ${Math.ceil(st.retryAfterSeconds / 60)} 分钟后再试` : ''
        throw new ComputerError(`${c.title} 现在用不了（${st.detail ?? st.state}）${wait}`)
      }
      const as = c.capabilities.sudo ? `sudo -n -u ${ACCOUNT} ` : ''
      const probe = await c.exec({ command: `echo __nuonuo_ok__; ${as}cat ${q(`${this.workspace(c)}/.computer/version`)} 2>/dev/null`, timeoutSeconds: 30 })
      if (!probe.stdout.includes('__nuonuo_ok__')) throw new ComputerError(`${c.title} 没有回应：${(probe.stderr || probe.stdout).slice(0, 200)}`)
      if (probe.stdout.split('\n')[1]?.trim() !== setupVersionOf(c)) {
        s.setup ??= this.setup(c).finally(() => { s.setup = undefined })
        await s.setup
      }
      if (c.capabilities.desktop) await this.ensureDesktop(c)
      s.readyAt = this.now()
    })().finally(() => { s.readyPromise = undefined })
    await s.readyPromise
  }

  /** Ensures the graphical X11 desktop is running and accessible to nuonuo's account. */
  async ensureDesktop(c: BoundComputer): Promise<void> {
    if (!c.capabilities.desktop) return
    const s = this.session(c)
    if (s.desktopReadyAt > 0 && this.now() - s.desktopReadyAt < READY_FOR_MS) return
    s.desktop ??= (async () => {
      await c.startDesktop?.()
      if (c.capabilities.sudo) {
        const display = this.displayOf(c)
        const w = this.workspace(c)
        const xauth = posix.join(w, '.Xauthority')
        await c.exec({
          timeoutSeconds: 30,
          command: [
            `DISPLAY=${q(display)} xhost +SI:localuser:${ACCOUNT} >/dev/null 2>&1 || true`,
            `if [ -f "$HOME/.Xauthority" ]; then sudo -n cp "$HOME/.Xauthority" ${q(xauth)} && sudo -n chown ${ACCOUNT}:${ACCOUNT} ${q(xauth)} && sudo -n chmod 600 ${q(xauth)}; fi`,
            `sudo -n pkill -u ${ACCOUNT} -f "browserd.mjs|remote-debugging-pipe" >/dev/null 2>&1 || pkill -u ${ACCOUNT} -f "browserd.mjs|remote-debugging-pipe" >/dev/null 2>&1 || true`,
          ].join('\n'),
        })
      } else {
        await c.exec({
          timeoutSeconds: 15,
          command: `pkill -u "$(id -u)" -f "browserd.mjs|remote-debugging-pipe" >/dev/null 2>&1 || true`,
        })
      }
      s.desktopReadyAt = this.now()
    })().finally(() => { s.desktop = undefined })
    await s.desktop
  }

  private desktopEnv(c: BoundComputer): string {
    return `export DISPLAY=${q(this.displayOf(c))}; U="$(id -u)"; [ -d "/run/user/$U" ] && export XDG_RUNTIME_DIR="/run/user/$U"; [ -S "/run/user/$U/bus" ] && export DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$U/bus"`
  }

  /** Runs a script on the graphical desktop as the desktop login user once ready; one retry if it went to sleep in between. */
  private async execDesktop(c: BoundComputer, script: string, opts: { stdin?: string; timeoutSeconds: number; guard?: () => void }): Promise<ComputerExecResult> {
    await this.ready(c)
    await this.ensureDesktop(c)
    const timeoutSeconds = Math.min(opts.timeoutSeconds, c.capabilities.maxExecSeconds)
    const req: ComputerExecRequest = {
      command: `${this.desktopEnv(c)}; ${script}`,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      timeoutSeconds,
    }
    try {
      opts.guard?.()
      return await c.exec(req)
    } catch (error) {
      if (!/not.?running|asleep|suspend|waking|409/i.test((error as Error).message)) throw error
      this.stale(c)
      await this.ready(c)
      await this.ensureDesktop(c)
      opts.guard?.()
      return c.exec(req)
    }
  }

  /** Forget that the machine was ready (it went to sleep under us). */
  stale(c: BoundComputer): void {
    const s = this.session(c)
    s.readyAt = 0
    s.desktopReadyAt = 0
  }

  private displayOf(c: BoundComputer): string {
    const d = c.capabilities.desktop
    if (typeof d === 'object' && d?.display) return d.display
    return c.capabilities.env?.DISPLAY || ':1'
  }

  private session(c: BoundComputer): Session {
    let s = this.sessions.get(c.id)
    if (!s) this.sessions.set(c.id, s = { readyAt: 0, desktopReadyAt: 0 })
    return s
  }

  /** The account (or folder), the browser service and its helper script. */
  private async setup(c: BoundComputer): Promise<void> {
    const w = this.workspace(c)
    if (c.capabilities.sudo) {
      const r = await c.exec({ timeoutSeconds: 60, command: [
        'set -e',
        `id ${ACCOUNT} >/dev/null 2>&1 || sudo -n useradd --home-dir ${q(w)} --create-home --shell /bin/bash ${ACCOUNT}`,
        `if getent group docker >/dev/null; then sudo -n usermod -aG docker ${ACCOUNT}; fi`,
        `sudo -n mkdir -p ${q(w)}`, `sudo -n chown ${ACCOUNT}:${ACCOUNT} ${q(w)}`, `sudo -n chmod 750 ${q(w)}`,
      ].join('\n') })
      if (r.exitCode !== 0) throw new ComputerError(`在 ${c.title} 上建 ${ACCOUNT} 账户失败：${(r.stderr || r.stdout).slice(0, 300)}`)
    }
    const files: [string, string][] = [['browserd.mjs', BROWSERD_SOURCE], ['browser.sh', BROWSER_SH], ['snapshot.js', SNAPSHOT_SCRIPT],
      ['package.json', JSON.stringify({ name: 'nuonuo-computer', private: true, type: 'module' })]]
    const script = [
      'set -e', `W=${q(w)}`, 'D="$W/.computer"', 'mkdir -p "$D/jobs" "$D/browsers" "$W/tasks"',
      ...files.map(([name, body]) => `printf %s ${b64(body)} | base64 -d > "$D/${name}"`),
      'chmod +x "$D/browser.sh"',
      '[ -s "$D/token" ] || (head -c 32 /dev/urandom | base64 | tr -dc A-Za-z0-9 | head -c 32 > "$D/token")', 'chmod 600 "$D/token"',
      // A browser service started by the previous version keeps its old code: stop it; the next call starts the new one.
      'pkill -u "$(id -u)" -f "node browserd.mjs" >/dev/null 2>&1 || true',
      `echo ${setupVersionOf(c)} > "$D/version"`,
    ].join('\n')
    const r = await this.raw(c, script, { timeoutSeconds: 60, viaStdin: true })
    if (r.exitCode !== 0) throw new ComputerError(`在 ${c.title} 上准备 nuonuo 的空间失败：${(r.stderr || r.stdout).slice(0, 300)}`)
  }

  /** Runs a script in nuonuo's space (as its account when there is one), from a fresh login shell. */
  private raw(c: BoundComputer, script: string, opts: { stdin?: string; timeoutSeconds: number; viaStdin?: boolean }): Promise<ComputerExecResult> {
    const env = envExports(c.capabilities.env ?? {})
    const body = `${env ? `${env}\n` : ''}export NUONUO_HOME=${q(this.workspace(c))}\nmkdir -p "$NUONUO_HOME" && cd "$NUONUO_HOME"\n${script}`
    const as = c.capabilities.sudo ? `sudo -n -u ${ACCOUNT} -H ` : ''
    const timeoutSeconds = Math.min(opts.timeoutSeconds, c.capabilities.maxExecSeconds)
    // A long script (setup) travels on stdin; a command line carries the others, so their own stdin stays free.
    return opts.viaStdin
      ? c.exec({ command: `${as}bash -l -s`, stdin: body, timeoutSeconds })
      : c.exec({ command: `${as}bash -lc "$(printf %s ${b64(body)} | base64 -d)"`, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}), timeoutSeconds })
  }

  /** Runs a script in nuonuo's space once the machine is ready; one retry if it went to sleep in between. */
  async run(c: BoundComputer, script: string, opts: { stdin?: string; timeoutSeconds: number }): Promise<ComputerExecResult> {
    await this.ready(c)
    try { return await this.raw(c, script, opts) } catch (error) {
      if (!/not.?running|asleep|suspend|waking|409/i.test((error as Error).message)) throw error
      this.stale(c)
      await this.ready(c)
      return this.raw(c, script, opts)
    }
  }

  /** Keeps the machine awake while a task uses it (renewed at most every two minutes). */
  touch(c: BoundComputer, key: string): void {
    if (!c.keepAwake) return
    const k = `${c.id}:${key}`
    if (this.now() - (this.leases.get(k) ?? 0) < 120_000) return
    this.leases.set(k, this.now())
    void c.keepAwake({ key, seconds: LEASE_SECONDS }).catch(() => {})
  }

  // ── Shell with background jobs ───────────────────────────────────────────

  /**
   * Starts a command as a job (so it survives the call), waits up to `waitSeconds` for it, and returns its output so far.
   * The job ends after `timeoutSeconds` at the latest.
   */
  async start(c: BoundComputer, command: string, opts: { cwd: string; env?: Record<string, string>; waitSeconds: number; timeoutSeconds: number }): Promise<JobResult> {
    const id = `cj${this.now().toString(36)}${randomBytes(2).toString('hex')}`
    const env = envExports(opts.env ?? {})
    const job = `cd ${q(opts.cwd)} || exit 97\n${env}\n${command}\n`
    const script = [
      'J="$NUONUO_HOME/.computer/jobs"', 'mkdir -p "$J"', `mkdir -p ${q(opts.cwd)}`,
      `printf %s ${b64(job)} | base64 -d > "$J/${id}.sh"`,
      `(_sid() { if command -v setsid >/dev/null 2>&1; then setsid "$@"; else perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- "$@"; fi; }; _sid nohup bash -c 'echo $$ > "$1.pid"; if command -v timeout >/dev/null 2>&1; then timeout -k 10 ${Math.max(1, Math.round(opts.timeoutSeconds))} bash -l "$1.sh" > "$1.log" 2>&1 < /dev/null; else bash -l "$1.sh" > "$1.log" 2>&1 < /dev/null; fi; echo $? > "$1.exit"' _ "$J/${id}" > /dev/null 2>&1 < /dev/null &)`,
      waitFor(id, opts.waitSeconds), report(id),
    ].join('\n')
    const r = await this.run(c, script, { timeoutSeconds: opts.waitSeconds + 30 })
    return parseJob(id, r)
  }

  async job(c: BoundComputer, id: string, waitSeconds = 0): Promise<JobResult> {
    if (!/^cj[0-9a-z]+$/.test(id)) throw new ComputerError(`没有任务 ${id}`)
    const r = await this.run(c, ['J="$NUONUO_HOME/.computer/jobs"', `[ -f "$J/${id}.sh" ] || { echo __MISSING__; exit 0; }`, waitFor(id, waitSeconds), report(id)].join('\n'), { timeoutSeconds: waitSeconds + 30 })
    if (r.stdout.startsWith('__MISSING__')) throw new ComputerError(`没有任务 ${id}`)
    return parseJob(id, r)
  }

  async stopJob(c: BoundComputer, id: string): Promise<boolean> {
    if (!/^cj[0-9a-z]+$/.test(id)) return false
    const r = await this.run(c, `J="$NUONUO_HOME/.computer/jobs"; [ -f "$J/${id}.exit" ] && { echo done; exit 0; }; P=$(cat "$J/${id}.pid" 2>/dev/null) && (pkill -TERM -s "$P" 2>/dev/null || kill -TERM -"$P" 2>/dev/null || kill -TERM "$P" 2>/dev/null) && { sleep 0.5; [ -f "$J/${id}.exit" ] || echo 143 > "$J/${id}.exit"; echo stopped; }`, { timeoutSeconds: 20 })
    return r.stdout.includes('stopped')
  }

  // ── Files ────────────────────────────────────────────────────────────────

  async upload(c: BoundComputer, local: string, remote: string): Promise<number> {
    const size = statSync(local).size
    if (size > FILE_LIMIT) throw new ComputerError(`文件太大（${Math.round(size / 1048576)} MB），一次最多 100 MB`)
    const data = readFileSync(local)
    await this.run(c, `mkdir -p ${q(posix.dirname(remote))} && : > ${q(remote)}`, { timeoutSeconds: 20 })
    for (let off = 0; off === 0 || off < data.length; off += CHUNK) {
      const r = await this.run(c, `base64 -d >> ${q(remote)}`, { stdin: b64(data.subarray(off, off + CHUNK)), timeoutSeconds: 120 })
      if (r.exitCode !== 0) throw new ComputerError(`写入 ${remote} 失败：${r.stderr.slice(0, 200)}`)
      if (data.length === 0) break
    }
    return data.length
  }

  async download(c: BoundComputer, remote: string, local: string): Promise<number> {
    const head = await this.run(c, `[ -f ${q(remote)} ] && wc -c < ${q(remote)}`, { timeoutSeconds: 20 })
    const size = Number(head.stdout.trim())
    if (head.exitCode !== 0 || !head.stdout.trim() || !Number.isFinite(size)) throw new ComputerError(`云电脑上没有文件 ${remote}`)
    if (size > FILE_LIMIT) throw new ComputerError(`文件太大（${Math.round(size / 1048576)} MB），一次最多 100 MB`)
    const parts: Buffer[] = []
    for (let off = 0; off < size; off += CHUNK) {
      const r = await this.run(c, `tail -c +${off + 1} ${q(remote)} | head -c ${CHUNK} | base64 | tr -d '\\r\\n'`, { timeoutSeconds: 120 })
      if (r.exitCode !== 0 || r.truncated) throw new ComputerError(`读取 ${remote} 失败：${r.stderr.slice(0, 200) || '输出被截断'}`)
      parts.push(Buffer.from(r.stdout.trim(), 'base64'))
    }
    mkdirSync(dirname(local), { recursive: true })
    const data = Buffer.concat(parts)
    writeFileSync(local, data)
    return data.length
  }

  // ── Browsers & graphical desktop ─────────────────────────────────────────

  async focusBrowserWindow(c: BoundComputer): Promise<void> {
    if (!c.capabilities.desktop) return
    await this.execDesktop(c, 'W=$(xdotool search --onlyvisible --class "chromium|chrome" 2>/dev/null | tail -1); [ -n "$W" ] && xdotool windowactivate "$W" >/dev/null 2>&1 || true', { timeoutSeconds: 10 }).catch(() => {})
  }

  /**
   * Opens or focuses the native desktop `Chromium Web Browser` on `DISPLAY` as the desktop login user (zero Playwright/CDP/WebDriver flags,
   * sharing the desktop session's SingletonLock, DBus bus, and `/data/home/.config/chromium` profile).
   */
  async openDesktopBrowser(c: BoundComputer, url?: string, opts?: { owner?: boolean }): Promise<{ running: boolean; title: string; url: string }> {
    if (!c.capabilities.desktop) throw new ComputerError(`${c.title} 没有图形桌面`)
    if (url) checkBrowserUrl(url)
    if (!opts?.owner && this.desktopHandoffs.has(c.id)) {
      throw new ComputerError('主人正在接管浏览器，等交还后再继续')
    }
    const startEpoch = this.desktopEpoch(c)
    const guard = () => this.assertDesktopAllowed(c, startEpoch, opts?.owner)
    const hasUrl = Boolean(url && url !== 'about:blank')
    const launch = hasUrl
      ? `setsid nohup "$B" -- ${q(url!)} >/dev/null 2>&1 < /dev/null &`
      : 'W=$(xdotool search --onlyvisible --class "chromium|chrome" 2>/dev/null | tail -1); [ -n "$W" ] || (setsid nohup "$B" >/dev/null 2>&1 < /dev/null &)'
    const script = [
      'B=$(command -v chromium || command -v chromium-browser || command -v google-chrome || command -v google-chrome-stable || true)',
      '[ -n "$B" ] || { echo __NO_BROWSER__; exit 0; }',
      launch,
      'for i in $(seq 1 16); do W=$(xdotool search --onlyvisible --class "chromium|chrome" 2>/dev/null | tail -1); [ -n "$W" ] && break; sleep 0.25; done',
      'if [ -n "$W" ]; then xdotool windowactivate "$W" >/dev/null 2>&1 || true; xdotool getwindowname "$W" 2>/dev/null || true; fi',
    ].join('\n')
    const r = await this.execDesktop(c, script, { timeoutSeconds: 30, guard })
    this.assertDesktopAllowed(c, startEpoch, opts?.owner)
    if (r.stdout.includes('__NO_BROWSER__')) {
      throw new ComputerError(`${c.title} 上没有找到原生 Chromium 或 Chrome 浏览器`)
    }
    if (hasUrl) this.lastDesktopUrls.set(c.id, url!)
    const rawTitle = r.stdout.trim().split('\n').pop() ?? ''
    const title = cleanBrowserTitle(rawTitle) || 'Chromium Web Browser'
    return {
      running: true,
      title,
      url: hasUrl ? url! : (this.lastDesktopUrls.get(c.id) ?? ''),
    }
  }

  /** Queries whether a native Chromium/Chrome window is visible on `DISPLAY`, without waking a sleeping machine. */
  async desktopBrowserStatus(c: BoundComputer, opts?: { owner?: boolean }): Promise<{ running: boolean; title: string; url: string; handoff: boolean }> {
    const handoff = this.desktopHandoffs.has(c.id)
    if (!c.capabilities.desktop) return { running: false, title: '', url: '', handoff }
    if (!opts?.owner && handoff) return { running: false, title: '', url: '', handoff: true }
    const startEpoch = this.desktopEpoch(c)
    const script = [
      this.desktopEnv(c),
      'W=$(xdotool search --onlyvisible --class "chromium|chrome" 2>/dev/null | tail -1)',
      'if [ -z "$W" ]; then echo __CLOSED__; exit 0; fi',
      'echo __OPEN__',
      'xdotool getwindowname "$W" 2>/dev/null || true',
    ].join('\n')
    const r = await c.exec({ command: script, timeoutSeconds: 15 }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }))
    if (!opts?.owner && (this.desktopHandoffs.has(c.id) || this.desktopEpoch(c) !== startEpoch)) {
      return { running: false, title: '', url: '', handoff: true }
    }
    const lines = r.stdout.trim().split('\n')
    if (r.exitCode !== 0 || lines[0]?.trim() !== '__OPEN__') {
      this.lastDesktopUrls.delete(c.id)
      return { running: false, title: '', url: '', handoff }
    }
    const rawTitle = lines.slice(1).join(' ').trim()
    const title = cleanBrowserTitle(rawTitle) || 'Chromium Web Browser'
    return { running: true, title, url: this.lastDesktopUrls.get(c.id) ?? '', handoff }
  }

  /** Closes the native Chromium/Chrome windows on `DISPLAY` and clears handoff/URL state. */
  async closeDesktopBrowser(c: BoundComputer, opts?: { owner?: boolean }): Promise<boolean> {
    const owner = Boolean(opts?.owner)
    if (!owner && this.desktopHandoffs.has(c.id)) {
      throw new ComputerError('主人正在接管云电脑桌面，等交还后再继续')
    }
    const startEpoch = this.desktopEpoch(c)
    const guard = () => this.assertDesktopAllowed(c, startEpoch, owner)
    if (!c.capabilities.desktop) {
      if (owner) {
        this.setDesktopHandoff(c, false)
        this.lastDesktopUrls.delete(c.id)
      }
      return false
    }
    const script = [
      'WS=$(xdotool search --onlyvisible --class "chromium|chrome" 2>/dev/null || true)',
      'for W in $WS; do xdotool windowclose "$W" >/dev/null 2>&1 || true; done',
      'sleep 0.5',
      'pkill -u "$(id -u)" -TERM -f "/usr/lib/chromium|/usr/bin/chromium|google-chrome" >/dev/null 2>&1 || true',
    ].join('\n')
    const r = await this.execDesktop(c, script, { timeoutSeconds: 20, guard })
    this.assertDesktopAllowed(c, startEpoch, owner)
    if (r.exitCode === 0) {
      if (owner) this.setDesktopHandoff(c, false)
      this.lastDesktopUrls.delete(c.id)
    }
    return r.exitCode === 0
  }

  async browser<T = Record<string, unknown>>(c: BoundComputer, request: Record<string, unknown>): Promise<T> {
    if (request.op === 'open' && typeof request.url === 'string') checkBrowserUrl(request.url)
    const action = request.action as { type?: unknown; url?: unknown } | undefined
    if (request.op === 'input' && action?.type === 'goto' && typeof action.url === 'string') checkBrowserUrl(action.url)
    const install = `[ -d "$NUONUO_HOME/.computer/node_modules/playwright-core" ] || (cd "$NUONUO_HOME/.computer" && npm install ${PLAYWRIGHT} --silent --no-audit --no-fund >/dev/null 2>&1) || { echo '{"ok":false,"error":"在云电脑上安装 playwright-core 失败（没有 node/npm，或连不上 npm）"}'; exit 0; }`
    const r = await this.run(c, `${install}\nbash "$NUONUO_HOME/.computer/browser.sh"`, { stdin: JSON.stringify(request), timeoutSeconds: 200 })
    let out: { ok?: boolean; error?: string } & Record<string, unknown>
    try { out = JSON.parse(r.stdout.trim().split('\n').pop() || '{}') } catch { throw new ComputerError(`浏览器服务没有回应：${(r.stderr || r.stdout).slice(0, 300)}`) }
    if (!out.ok) throw new ComputerError(out.error || '浏览器出错')
    return out as T
  }

  /** Captures a PNG screenshot of the full X11 graphical desktop (`DISPLAY`). */
  async desktopScreenshot(c: BoundComputer, opts?: { owner?: boolean }): Promise<Buffer> {
    if (!c.capabilities.desktop) throw new ComputerError(`${c.title} 没有图形桌面`)
    if (!opts?.owner && this.desktopHandoffs.has(c.id)) {
      throw new ComputerError('主人正在接管云电脑桌面，等交还后再继续')
    }
    const startEpoch = this.desktopEpoch(c)
    const guard = () => this.assertDesktopAllowed(c, startEpoch, opts?.owner)
    const id = `${this.now().toString(36)}${randomBytes(3).toString('hex')}`
    const script = [
      'set -e',
      `F="/tmp/nuonuo-shot-${id}.png"`,
      'trap \'rm -f "$F"\' EXIT',
      'if command -v scrot >/dev/null 2>&1; then scrot -o "$F"; elif command -v import >/dev/null 2>&1; then import -window root "png:$F"; else echo "云电脑上没有截图工具（需要 scrot 或 ImageMagick import）" >&2; exit 127; fi',
      'base64 < "$F" | tr -d "\\r\\n"',
    ].join('\n')
    const r = await this.execDesktop(c, script, { timeoutSeconds: 30, guard })
    this.assertDesktopAllowed(c, startEpoch, opts?.owner)
    if (r.exitCode !== 0 || r.truncated) {
      throw new ComputerError(`截取云电脑桌面失败：${(r.stderr || r.stdout).trim().slice(0, 300) || '截图输出被截断'}`)
    }
    return Buffer.from(r.stdout.trim(), 'base64')
  }

  /** Sends pointer or keyboard input to the X11 graphical desktop (`DISPLAY`) via `xdotool`. */
  async desktopInput(c: BoundComputer, action: DesktopAction, opts?: { owner?: boolean }): Promise<void> {
    if (!c.capabilities.desktop) throw new ComputerError(`${c.title} 没有图形桌面`)
    if (!opts?.owner && this.desktopHandoffs.has(c.id)) {
      throw new ComputerError('主人正在接管云电脑桌面，等交还后再继续')
    }
    if (action.type === 'goto') {
      checkBrowserUrl(action.url)
      await this.openDesktopBrowser(c, action.url, opts)
      return
    }
    const startEpoch = this.desktopEpoch(c)
    const guard = () => this.assertDesktopAllowed(c, startEpoch, opts?.owner)
    let cmd = ''
    let stdin: string | undefined
    switch (action.type) {
      case 'click': {
        const button = XDO_BUTTONS[action.button ?? 'left']
        if (!button) throw new ComputerError(`不支持的鼠标按键：${String(action.button)}`)
        const repeat = action.double ? ' --repeat 2 --delay 80' : ''
        cmd = `xdotool mousemove ${px('x', action.x)} ${px('y', action.y)} click${repeat} ${button}`
        break
      }
      case 'move':
        cmd = `xdotool mousemove ${px('x', action.x)} ${px('y', action.y)}`
        break
      case 'drag':
        cmd = `xdotool mousemove ${px('fromX', action.fromX)} ${px('fromY', action.fromY)} mousedown 1 sleep 0.1 mousemove ${px('toX', action.toX)} ${px('toY', action.toY)} sleep 0.1 mouseup 1`
        break
      case 'scroll': {
        let wheel: number
        let n: number
        if (action.direction) {
          wheel = XDO_WHEEL[action.direction]
          if (!wheel) throw new ComputerError(`不支持的滚动方向：${String(action.direction)}`)
          n = Math.max(1, Math.min(100, Math.round(action.amount ?? 3)))
        } else {
          const dx = Number(action.dx ?? 0)
          const dy = Number(action.dy ?? 0)
          if (!dx && !dy) return
          const horiz = Math.abs(dx) > Math.abs(dy)
          const dir = horiz ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up')
          wheel = XDO_WHEEL[dir]
          n = Math.max(1, Math.min(20, Math.round(Math.abs(horiz ? dx : dy) / 100) || 1))
        }
        cmd = `xdotool click --repeat ${n} --delay 30 ${wheel}`
        break
      }
      case 'type':
      case 'paste': {
        if (!action.text) return
        const delay = action.type === 'paste' ? 2 : 12
        const nonAscii = /[^\x20-\x7e\t\n\r]/.test(action.text)
        cmd = nonAscii || action.type === 'paste'
          ? `if command -v xclip >/dev/null 2>&1; then xclip -selection clipboard -i >/dev/null 2>&1 && sleep 0.05 && xdotool key --clearmodifiers ctrl+v; elif command -v xsel >/dev/null 2>&1; then xsel --clipboard --input >/dev/null 2>&1 && sleep 0.05 && xdotool key --clearmodifiers ctrl+v; else xdotool type --delay ${delay} --file -; fi`
          : `xdotool type --delay ${delay} --file -`
        stdin = action.text
        break
      }
      case 'press':
      case 'key':
        cmd = `xdotool key -- ${q(mapXdoKey(action.key))}`
        break
      case 'reload':
        cmd = `xdotool key -- 'F5'`
        break
    }
    const r = await this.execDesktop(c, cmd, { ...(stdin !== undefined ? { stdin } : {}), timeoutSeconds: 30, guard })
    this.assertDesktopAllowed(c, startEpoch, opts?.owner)
    if (r.exitCode !== 0) throw new ComputerError(`云电脑桌面操作失败：${(r.stderr || r.stdout).trim().slice(0, 300)}`)
  }
}

export interface JobResult { id: string; status: 'running' | 'exited' | 'timeout'; exitCode: number | null; output: string }

const waitFor = (id: string, seconds: number) => seconds > 0 ? `for i in $(seq 1 ${Math.round(seconds * 4)}); do [ -f "$J/${id}.exit" ] && break; sleep 0.25; done` : ':'
const report = (id: string) => `if [ -f "$J/${id}.exit" ]; then echo "__EXIT__$(cat "$J/${id}.exit")"; else echo __RUNNING__; fi; tail -c ${OUTPUT_LIMIT} "$J/${id}.log" 2>/dev/null`

function parseJob(id: string, r: ComputerExecResult): JobResult {
  if (r.exitCode !== 0 && !/__EXIT__|__RUNNING__/.test(r.stdout)) throw new ComputerError(`云电脑执行失败：${(r.stderr || r.stdout).slice(0, 300)}`)
  const nl = r.stdout.indexOf('\n')
  const first = nl < 0 ? r.stdout : r.stdout.slice(0, nl)
  const output = nl < 0 ? '' : r.stdout.slice(nl + 1)
  if (first.startsWith('__RUNNING__')) return { id, status: 'running', exitCode: null, output }
  const code = Number(first.replace('__EXIT__', '').trim())
  return { id, status: code === 124 || code === 137 ? 'timeout' : 'exited', exitCode: Number.isFinite(code) ? code : null, output }
}

// ── The agents' side ───────────────────────────────────────────────────────

export type GateDecision = { action: 'allow' } | { action: 'block'; reason: string } | { action: 'escalate'; approvalId: string; reason: string }

export interface ComputerExtensionOptions {
  blobs: Blobs
  /** 执行 → 执行环境: 'auto' makes the cloud computer the default when one is connected; 'local' keeps this machine. */
  mode(): 'auto' | 'local'
  /** How long a command may run in the foreground before it moves to the background, and its hard limit. */
  limits(): { foregroundSeconds: number; timeoutMinutes: number }
  /** The review of a command (the Reviewer's gateShell with `remote`). */
  gate?(ticket: Ticket, sessionId: string, command: string, input: Record<string, unknown>): Promise<GateDecision>
  /** Hands a finished background job to the worker's session (as the local shell does). */
  push(sessionId: string, payload: unknown): void
}

/** What the approval executor gets for an approved command (`tool: 'computer'`). */
export interface ComputerApprovalInput { computer: string; command: string; cwd: string; ticketId: string }

/** Runs a command the owner approved, in the foreground (up to the provider's limit). */
export async function runApproved(computers: Computers, input: Record<string, unknown>): Promise<string> {
  const c = computers.get(String(input.computer))
  const r = await computers.start(c, String(input.command), { cwd: String(input.cwd), waitSeconds: Math.min(540, c.capabilities.maxExecSeconds - 40), timeoutSeconds: 3600 })
  return r.status === 'running' ? `[${r.id} 仍在运行，用 job_status 查看]\n${r.output}` : `[退出码 ${r.exitCode}]\n${r.output || '（无输出）'}`
}

/** The tools and prompt for workers. Called per task; nothing when no cloud computer is connected. */
export function computerExtension(computers: Computers, opts: ComputerExtensionOptions): AgentExtensions & { shellOverride(ticket: Ticket, ctx: TurnContext): ToolSet | undefined } {
  const isDefault = () => opts.mode() !== 'local' && Boolean(computers.current())
  const watching = new Set<string>()

  const watch = (c: BoundComputer, sessionId: string, job: JobResult, command: string) => {
    if (watching.has(job.id)) return
    watching.add(job.id)
    const deadline = Date.now() + opts.limits().timeoutMinutes * 60_000 + 60_000
    let delay = 10_000
    const tick = async () => {
      try {
        const r = await computers.job(c, job.id)
        if (r.status !== 'running') {
          watching.delete(job.id)
          opts.push(sessionId, { type: 'job', jobId: job.id, command, status: r.status, exitCode: r.exitCode, output: opts.blobs.spill('shell-output', r.output || '（无输出）') })
          return
        }
      } catch { /* asleep or unreachable for a moment: try again later */ }
      if (Date.now() > deadline) { watching.delete(job.id); return }
      delay = Math.min(60_000, delay * 1.5)
      setTimeout(tick, delay).unref?.()
    }
    setTimeout(tick, delay).unref?.()
  }

  const render = (r: JobResult, label: string) => {
    const head = r.status === 'running'
      ? `[${r.id} 仍在运行，已转入后台。完成后结果会作为新消息送达；无需等待，可以先做别的。用 ${label}job_status 查看进度，${label}job_stop 终止。]`
      : `[${r.id} ${r.status === 'exited' ? `退出码 ${r.exitCode}` : '超时被终止'}]`
    return `${head}\n${opts.blobs.spill('shell-output', r.output || '（无输出）')}`
  }

  const shellTools = (ticket: Ticket, ctx: TurnContext, prefix: string): ToolSet => {
    const c = () => { const x = computers.current(); if (!x) throw new ComputerError('云电脑没有连接'); computers.touch(x, ticket.id); return x }
    const cwdOf = (x: BoundComputer, cwd?: string) => {
      const root = computers.taskDir(x, ticket.id)
      if (!cwd) return root
      const full = posix.resolve(root, cwd)
      if (full !== root && !full.startsWith(root + '/')) throw new ComputerError('云电脑里只能用任务文件夹里的目录')
      return full
    }
    return {
      [`${prefix}shell`]: tool({
        description: `Run a bash command on your cloud computer (${computers.current()?.title ?? ''}), in your task folder there unless cwd says otherwise. Internet and docker work there. With background: true it starts and returns at once; otherwise commands still running after ${Math.max(20, opts.limits().foregroundSeconds)}s move to the background and their result arrives later as a message — never sleep or poll in a loop. Hard limit ${opts.limits().timeoutMinutes} minutes.`,
        inputSchema: z.object({ command: z.string().min(1), background: z.boolean().optional(), cwd: z.string().optional().describe('A folder on the cloud computer (relative to your task folder there)') }),
        execute: async ({ command, background, cwd }) => {
          const x = c()
          const dir = cwdOf(x, cwd)
          const input: ComputerApprovalInput = { computer: x.id, command, cwd: dir, ticketId: ticket.id }
          const decision = opts.gate ? await opts.gate(ticket, ctx.session.id, command, { ...input }) : { action: 'allow' as const }
          if (decision.action === 'block') throw new ComputerError(`审核拦截了这条命令：${decision.reason}。不要换个写法绕过；需要的话用 report(waiting, human_action) 问主人。`)
          if (decision.action === 'escalate') return `[需要主人批准（${decision.approvalId}）：${decision.reason}。命令还没有执行。主人批准后它会在云电脑上运行，结果作为新消息送达。先做不依赖它的部分，或者 report(progress) 后结束本轮等待。]`
          const r = await computers.start(x, command, { cwd: dir, env: { NUONUO_TICKET: ticket.id }, waitSeconds: background ? 0 : Math.max(20, opts.limits().foregroundSeconds), timeoutSeconds: opts.limits().timeoutMinutes * 60 })
          if (r.status === 'running') watch(x, ctx.session.id, r, command)
          return render(r, prefix)
        },
      }),
      [`${prefix}job_status`]: tool({
        description: 'Show the status and latest output of a background job on the cloud computer.',
        inputSchema: z.object({ job_id: z.string() }),
        execute: async ({ job_id }) => render(await computers.job(c(), job_id), prefix),
      }),
      [`${prefix}job_stop`]: tool({
        description: 'Stop a background job on the cloud computer.',
        inputSchema: z.object({ job_id: z.string() }),
        execute: async ({ job_id }) => (await computers.stopJob(c(), job_id) ? `已终止 ${job_id}` : `${job_id} 不在运行`),
      }),
    }
  }

  const otherTools = (ticket: Ticket): ToolSet => {
    const c = () => { const x = computers.current(); if (!x) throw new ComputerError('云电脑没有连接'); computers.touch(x, ticket.id); return x }
    const local = (path: string) => {
      try { return resolveInside(ticket.directory, path) }
      catch (cause) { throw new ComputerError('本机这边只能用工作目录里的文件', { cause }) }
    }
    const remote = (x: BoundComputer, path: string) => {
      const root = computers.taskDir(x, ticket.id)
      const full = posix.resolve(root, path)
      if (full !== root && !full.startsWith(root + '/')) throw new ComputerError('云电脑里只能用任务文件夹里的文件')
      return full
    }
    const where = z.object({
      browser: z.string().regex(/^[\w.-]{1,40}$/).optional().describe('Which browser (a separate profile with its own logins and cookies); default "main"'),
      tab: z.string().regex(/^[\w.-]{1,40}$/).optional().describe('Which tab in that browser; default is this task\'s own tab'),
    })
    const target = (x: { browser?: string | undefined; tab?: string | undefined }) => ({ browser: x.browser ?? 'main', tab: x.tab ?? ticket.id.replace(/[^\w.-]/g, '_').slice(0, 40) })
    type PageView = { title: string; url: string; items: string[]; text: string }
    const page = (r: { page: PageView }, t: { browser: string; tab: string }) =>
      `浏览器 ${t.browser} / 标签页 ${t.tab}\n页面：${r.page.title}\n地址：${r.page.url}\n\n可操作元素（用 ref 点击或输入）：\n${r.page.items.join('\n') || '（无）'}\n\n正文：\n${opts.blobs.spill('page-text', r.page.text, 6_000)}`
    const act = (op: string, schema: z.ZodObject<any>, description: string) => tool({
      description, inputSchema: schema.extend(where.shape),
      execute: async (input: Record<string, unknown>) => {
        const t = target(input as { browser?: string; tab?: string })
        return page(await computers.browser<{ page: PageView }>(c(), { ...input, ...t, op, owner: false }), t)
      },
    })
    const hasDesktop = Boolean(computers.current()?.capabilities.desktop)
    return {
      computer_upload: tool({
        description: 'Copy a file from your local working directory to the cloud computer (to your task folder there unless `to` says otherwise).',
        inputSchema: z.object({ path: z.string().describe('Path in the local working directory'), to: z.string().optional().describe('Path on the cloud computer') }),
        execute: async ({ path, to }) => { const x = c(); const dest = remote(x, to ?? path.split(/[\\/]/).pop()!); const n = await computers.upload(x, local(path), dest); return `已上传 ${n} 字节到云电脑 ${dest}` },
      }),
      computer_download: tool({
        description: 'Copy a file from the cloud computer into your local working directory (deliverables must end up there).',
        inputSchema: z.object({ path: z.string().describe('Path on the cloud computer (relative to your task folder there)'), to: z.string().optional().describe('Path in the local working directory') }),
        execute: async ({ path, to }) => { const x = c(); const dest = local(to ?? posix.basename(path)); const n = await computers.download(x, remote(x, path), dest); return `已下载 ${n} 字节到 ${dest}` },
      }),
      ...(hasDesktop ? {
        computer_browser_open: tool({
          description: 'Open a URL in the native Chromium Web Browser on your cloud computer\'s 1280×800 graphical desktop (sharing logins with the owner, zero automation flags) and return a live screenshot of the desktop.',
          inputSchema: z.object({ url: z.string().url().refine(isWebUrl, '只支持 http/https 网址') }),
          execute: async ({ url }) => {
            const x = c()
            const opened = await computers.openDesktopBrowser(x, url, { owner: false })
            await new Promise(r => setTimeout(r, 1200))
            if (computers.hasDesktopHandoff(x)) throw new ComputerError('主人正在接管云电脑桌面，等交还后再继续')
            const buf = await computers.desktopScreenshot(x, { owner: false })
            if (computers.hasDesktopHandoff(x)) throw new ComputerError('主人正在接管云电脑桌面，等交还后再继续')
            return {
              title: opened.title || 'Chromium Web Browser',
              url: opened.url || url,
              image: buf.toString('base64'),
              mediaType: 'image/png',
            }
          },
          toModelOutput: ({ output }) => ({
            type: 'content',
            value: [
              { type: 'text', text: `已在云电脑原生 Chromium Web Browser 打开：${output.title} (${output.url})。请根据下方 1280×800 桌面截图，使用 computer_desktop_click / _type / _press / _scroll / _screenshot 操控页面。` },
              { type: 'image-data', data: output.image, mediaType: output.mediaType },
            ],
          }),
        }),
        computer_browser_tabs: tool({
          description: 'Check whether the native Chromium Web Browser is open on the cloud computer\'s graphical desktop and show its window title and URL.',
          inputSchema: z.object({}),
          execute: async () => {
            const x = c()
            await computers.ready(x)
            if (computers.hasDesktopHandoff(x)) throw new ComputerError('主人正在接管云电脑桌面，等交还后再继续')
            const s = await computers.desktopBrowserStatus(x, { owner: false })
            if (s.handoff || computers.hasDesktopHandoff(x)) throw new ComputerError('主人正在接管云电脑桌面，等交还后再继续')
            return s.running ? `desktop：\n  - browser: ${s.title}${s.url ? ` ${s.url}` : ''}` : '（没有打开的浏览器）'
          },
        }),
        computer_browser_close: tool({
          description: 'Close the native Chromium Web Browser on the cloud computer\'s graphical desktop. Logins stay saved.',
          inputSchema: z.object({}),
          execute: async () => (await computers.closeDesktopBrowser(c(), { owner: false }) ? '已关闭' : '没有打开的浏览器'),
        }),
        computer_desktop_screenshot: tool({
          description: 'Capture the full graphical desktop screen (1280×800) of your cloud computer — shows the native Chromium Web Browser, file pickers/dialogs, canvas UIs, and desktop apps. With `save`, also writes a PNG under screenshots/ in the local working directory.',
          inputSchema: z.object({ save: z.string().regex(/^[\w-]{1,40}$/).optional().describe('File name (without .png) under screenshots/') }),
          execute: async ({ save }) => {
            const x = c()
            const buf = await computers.desktopScreenshot(x, { owner: false })
            if (computers.hasDesktopHandoff(x)) throw new ComputerError('主人正在接管云电脑桌面，等交还后再继续')
            let saved = ''
            if (save) { const file = local(`screenshots/${save}.png`); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, buf); saved = file }
            return { image: buf.toString('base64'), mediaType: 'image/png', saved }
          },
          toModelOutput: ({ output }) => ({ type: 'content', value: [
            { type: 'text', text: `云电脑桌面截图${output.saved ? `（已保存 ${output.saved}）` : ''}` },
            { type: 'image-data', data: output.image, mediaType: output.mediaType },
          ] }),
        }),
        computer_desktop_click: tool({
          description: 'Click at pixel coordinates (x, y) on the cloud computer\'s 1280×800 graphical desktop.',
          inputSchema: z.object({ x: z.number(), y: z.number(), button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional() }),
          execute: async ({ x, y, button, double }) => {
            await computers.desktopInput(c(), { type: 'click', x, y, ...(button ? { button } : {}), ...(double ? { double } : {}) }, { owner: false })
            return `已在云电脑桌面 (${Math.round(x)}, ${Math.round(y)}) 点击`
          },
        }),
        computer_desktop_move: tool({
          description: 'Move the mouse pointer to (x, y) on the cloud computer\'s 1280×800 graphical desktop.',
          inputSchema: z.object({ x: z.number(), y: z.number() }),
          execute: async ({ x, y }) => {
            await computers.desktopInput(c(), { type: 'move', x, y }, { owner: false })
            return `已移动鼠标到 (${Math.round(x)}, ${Math.round(y)})`
          },
        }),
        computer_desktop_drag: tool({
          description: 'Drag with the left mouse button from (from_x, from_y) to (to_x, to_y) on the cloud computer\'s graphical desktop.',
          inputSchema: z.object({ from_x: z.number(), from_y: z.number(), to_x: z.number(), to_y: z.number() }),
          execute: async ({ from_x, from_y, to_x, to_y }) => {
            await computers.desktopInput(c(), { type: 'drag', fromX: from_x, fromY: from_y, toX: to_x, toY: to_y }, { owner: false })
            return `已从 (${Math.round(from_x)}, ${Math.round(from_y)}) 拖拽到 (${Math.round(to_x)}, ${Math.round(to_y)})`
          },
        }),
        computer_desktop_scroll: tool({
          description: 'Scroll the mouse wheel on the cloud computer\'s graphical desktop (`amount` notches, default 3).',
          inputSchema: z.object({ direction: z.enum(['up', 'down', 'left', 'right']), amount: z.number().int().min(1).max(100).optional() }),
          execute: async ({ direction, amount }) => {
            await computers.desktopInput(c(), { type: 'scroll', direction, ...(amount !== undefined ? { amount } : {}) }, { owner: false })
            return `已在桌面滚动（${direction}）`
          },
        }),
        computer_desktop_type: tool({
          description: 'Type text into the focused window on the cloud computer\'s graphical desktop. Never type the owner\'s passwords or payment details.',
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ text }) => {
            await computers.desktopInput(c(), { type: 'type', text }, { owner: false })
            return `已输入 ${text.length} 个字符`
          },
        }),
        computer_desktop_press: tool({
          description: 'Press a key or chord on the cloud computer\'s graphical desktop (e.g. "Enter", "Escape", "ctrl+l").',
          inputSchema: z.object({ key: z.string().min(1) }),
          execute: async ({ key }) => {
            await computers.desktopInput(c(), { type: 'press', key }, { owner: false })
            return `已按键 ${key}`
          },
        }),
      } : {
        computer_browser_open: act('open', z.object({ url: z.string().url().refine(isWebUrl, '只支持 http/https 网址') }), 'Open a URL in a browser on your cloud computer. Returns the page text and its interactive elements with refs. Several browsers (separate logins) and tabs can be open at once.'),
        computer_browser_snapshot: act('snapshot', z.object({}), 'Read a cloud browser tab again: text and interactive elements with refs.'),
        computer_browser_click: act('click', z.object({ ref: z.string().regex(/^e\d+$/) }), 'Click an element by its ref from the latest snapshot of that tab.'),
        computer_browser_type: act('type', z.object({ ref: z.string().regex(/^e\d+$/), text: z.string(), submit: z.boolean().optional() }), 'Type into an input by its ref (replacing its value); submit presses Enter afterwards. Never type the owner\'s passwords or payment details.'),
        computer_browser_press: act('press', z.object({ key: z.string().min(1).describe('e.g. Enter, Escape, PageDown, Control+A') }), 'Press a key in a cloud browser tab.'),
        computer_browser_scroll: act('scroll', z.object({ dy: z.number().optional().describe('Pixels down (negative: up); default 600') }), 'Scroll a cloud browser tab.'),
        computer_browser_back: act('back', z.object({}), 'Go back in a cloud browser tab.'),
        computer_browser_eval: tool({
          description: 'Run a JavaScript expression in a cloud browser tab and return its value as text (to extract data from a page).',
          inputSchema: z.object({ expression: z.string().min(1) }).extend(where.shape),
          execute: async input => { const t = target(input); const r = await computers.browser<{ value: string }>(c(), { ...input, ...t, op: 'evaluate', owner: false }); return opts.blobs.spill('page-eval', r.value, 12_000) },
        }),
        computer_browser_screenshot: tool({
          description: 'Look at a cloud browser tab: returns a screenshot you can see. With save, it is also stored in the local working directory (for reports).',
          inputSchema: z.object({ full_page: z.boolean().optional(), save: z.string().regex(/^[\w-]{1,40}$/).optional().describe('File name (without .jpg) under screenshots/') }).extend(where.shape),
          execute: async input => {
            const t = target(input)
            const r = await computers.browser<{ image: string; mediaType: string; url: string; title: string }>(c(), { ...t, fullPage: Boolean(input.full_page), op: 'screenshot', owner: false })
            let saved = ''
            if (input.save) { const file = local(`screenshots/${input.save}.jpg`); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, Buffer.from(r.image, 'base64')); saved = file }
            return { ...r, saved }
          },
          toModelOutput: ({ output }) => ({ type: 'content', value: [
            { type: 'text', text: `${output.title} ${output.url}${output.saved ? `（已保存 ${output.saved}）` : ''}` },
            { type: 'image-data', data: output.image, mediaType: output.mediaType },
          ] }),
        }),
        computer_browser_tabs: tool({
          description: 'List the browsers open on the cloud computer and their tabs.',
          inputSchema: z.object({}),
          execute: async () => {
            const r = await computers.browser<{ browsers: BrowserInfo[] }>(c(), { op: 'list', owner: false })
            return r.browsers.length ? r.browsers.map(b => `${b.name}：\n${b.tabs.map(t => t.handoff ? `  - ${t.name}: （主人正在接管，暂不可查看）` : `  - ${t.name}: ${t.title} ${t.url}`).join('\n') || '  （没有标签页）'}`).join('\n') : '（没有打开的浏览器）'
          },
        }),
        computer_browser_close: tool({
          description: 'Close a tab (or, without tab, a whole browser) on the cloud computer. Logins stay saved.',
          inputSchema: z.object({ browser: where.shape.browser, tab: z.string().regex(/^[\w.-]{1,40}$/).optional() }),
          execute: async ({ browser, tab }) => (await computers.browser<{ closed: boolean }>(c(), { op: 'close', browser: browser ?? 'main', ...(tab ? { tab } : {}), owner: false })).closed ? '已关闭' : '没有这个标签页',
        }),
      }),
      computer_status: tool({
        description: 'Show whether the cloud computer is awake, and wake it.',
        inputSchema: z.object({}),
        execute: async () => {
          const x = c()
          await computers.ready(x)
          const r = await computers.run(x, 'echo "磁盘：$(df -h "$NUONUO_HOME" | tail -1 | awk \'{print $4" 可用 / "$2}\')"; echo "内存：$(free -h | awk \'/Mem/{print $7" 可用 / "$2}\')"; command -v docker >/dev/null && echo "docker：$(docker ps -q 2>/dev/null | wc -l) 个容器在运行"', { timeoutSeconds: 30 })
          return `${x.title} 在线。nuonuo 的空间：${computers.workspace(x)}\n${r.stdout.trim()}`
        },
      }),
    }
  }

  const prompt = (ticket: Ticket) => {
    const c = computers.current()
    if (!c) return undefined
    const def = isDefault()
    const w = computers.workspace(c)
    const hasDesktop = Boolean(c.capabilities.desktop)
    return `## 云电脑（${c.title}）${def ? '：你的默认执行环境' : ''}
You have a Linux computer of your own in the cloud. ${def ? '`shell` (with job_status / job_stop) runs there' : '`computer_shell` (with computer_job_status / computer_job_stop) runs there'}, ${c.capabilities.sudo ? `as the account \`${ACCOUNT}\` (no sudo)` : 'in nuonuo\'s own folder'}, home ${w}; your task folder there is ${computers.taskDir(c, ticket.id)} and commands start in it. Internet works there${c.capabilities.docker ? '; so does docker (label your containers with `--label nuonuo=1` and leave other containers alone)' : ''}. The owner also uses this machine: stay inside ${w} and never touch other accounts' files or processes. ${c.capabilities.sleeps ? 'It sleeps when idle; the tools wake it (the first call can take ~10 s).' : ''}
- Files: read_file / write_file / edit_file / list_dir work on the LOCAL working directory ${ticket.directory}, not on the cloud computer. Move files with computer_upload / computer_download; deliverables must end up in the local folder.
- ${def ? '`local_shell` runs on the owner\'s own machine: use it only when the work needs the owner\'s local folders, repositories or apps.' : 'Your `shell` runs on the owner\'s machine; use the cloud computer for downloads, installs, docker, long jobs and anything that needs the internet.'}
${hasDesktop
  ? `- Browsing & Graphical desktop (1280×800): Your cloud computer runs the native desktop \`Chromium Web Browser\` (zero automation flags, sharing logins and cookies with the owner). Use \`computer_browser_open\` to open a URL in the native \`Chromium Web Browser\` and see the screen immediately, then use \`computer_desktop_screenshot\`, \`computer_desktop_click\`, \`computer_desktop_type\`, \`computer_desktop_press\`, \`computer_desktop_scroll\`, \`computer_desktop_move\`, and \`computer_desktop_drag\` to look at the 1280×800 screen and interact like a human (clicking coordinates, typing text, pressing shortcuts like \`ctrl+l\`, \`ctrl+t\`, \`ctrl+w\`, \`Enter\`). When login, 2FA, captcha or payment is needed, call \`report(waiting, human_action)\` so the owner can take over the live desktop browser in the web UI's「浏览器」pane.${def ? ' Use `computer_browser_open` and `computer_desktop_*` by default; `browser_*` is the owner\'s local browser with their own logins: use it only when specifically needed on the owner\'s machine.' : ''}`
  : `- Browsing: computer_browser_* drive Chromium on the cloud computer. Several browsers (\`browser\`: separate profiles, each keeping its own logins) with named tabs (\`tab\`) can be open at once, so you can work on several sites side by side; by default you get your own tab in browser "main". The owner can watch your live tabs and take over directly in the web UI's「浏览器」pane when login, 2FA, captcha or payment is needed (report(waiting, human_action) to ask them to take over). ${def ? 'Use computer_browser_* for browsing by default; browser_* is the owner\'s local browser with their own logins: use it only when specifically needed on the owner\'s machine.' : ''}`}`
  }

  return {
    workerTools: (ticket, ctx) => !computers.current() ? {} : isDefault() ? otherTools(ticket) : { ...shellTools(ticket, ctx, 'computer_'), ...otherTools(ticket) },
    workerPrompt: ticket => prompt(ticket),
    routerPrompt: () => {
      const c = computers.current()
      if (!c) return ''
      const hasDesktop = Boolean(c.capabilities.desktop)
      return `## 云电脑\nWorkers have a cloud computer of their own (${c.title}): internet, a shell${c.capabilities.docker ? ', docker' : ''}${hasDesktop ? ', a 1280×800 graphical desktop running the native desktop Chromium Web Browser (zero automation flags, sharing logins with the owner, which the owner can view or take over in real time from the「浏览器」pane)' : ' and several browsers at once (which the owner can view or take over from the「浏览器」pane)'}. Requests that need browsing, downloads, installing software or long-running jobs are tasks (start_task).`
    },
    shellOverride: (ticket, ctx) => isDefault() ? shellTools(ticket, ctx, '') : undefined,
  }
}
