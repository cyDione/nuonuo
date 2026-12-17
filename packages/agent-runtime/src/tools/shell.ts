import { tool } from 'ai'
import { z } from 'zod'
import type { Blobs } from '../blobs'
import { shellFor, type Jobs } from '../jobs'

export interface ShellOptions {
  sessionId: string
  cwd: string
  env: Record<string, string>
  /** After this long a command moves to the background and the call returns. */
  foregroundMs: number
  /** Hard limit for any command, background included. */
  timeoutMs: number
  blocked: string[]
  signal: AbortSignal
  /** Review before running: allow, block with a reason, or hand to the owner (the command runs on approval). */
  gate?: (command: string) => Promise<{ action: 'allow' } | { action: 'block'; reason: string } | { action: 'escalate'; approvalId: string; reason: string }>
  /** Wraps the command for the execution tier (e.g. inside a Docker sandbox). */
  wrap?: (command: string) => string
}

const WRAPPERS = new Set(['env', 'command', 'nohup', 'exec', 'time', 'nice'])

/** Splits a command line into simple-command word lists, honoring quotes and backslash escapes (so `'sudo'` / `\sudo` is still `sudo`). */
function commandWords(command: string): string[][] {
  const segments: string[][] = []
  let words: string[] = []
  let cur = ''
  let inWord = false
  let quote: "'" | '"' | null = null
  const pushWord = () => { if (inWord) { words.push(cur); cur = ''; inWord = false } }
  const pushSegment = () => { pushWord(); if (words.length) { segments.push(words); words = [] } }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (quote === "'") {
      if (c === "'") quote = null
      else cur += c
      inWord = true
      continue
    }
    if (quote === '"') {
      if (c === '"') { quote = null; continue }
      if (c === '\\' && i + 1 < command.length && /["\\$`\n]/.test(command[i + 1]!)) { cur += command[++i]!; inWord = true; continue }
      cur += c
      inWord = true
      continue
    }
    if (c === "'" || c === '"') { quote = c; inWord = true; continue }
    if (c === '\\' && i + 1 < command.length) { cur += command[++i]!; inWord = true; continue }
    if (/[;&|()\n`$<>]/.test(c)) { pushSegment(); continue }
    if (/\s/.test(c)) { pushWord(); continue }
    cur += c
    inWord = true
  }
  pushSegment()
  return segments
}

/** The program of each simple command, by basename: `/usr/bin/sudo` is still `sudo`; quotes/escapes and `env`/`command`/`nohup` wrappers are looked through. */
const firstWords = (command: string) => commandWords(command).flatMap(words => {
  let i = 0
  while (i < words.length) {
    const word = words[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { i++; continue }
    const base = word.split('/').pop()!
    if (!WRAPPERS.has(base)) return [base]
    i++
    while (i < words.length) {
      const next = words[i]!
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) { i++; continue }
      if (next === '--') { i++; break }
      if (!next.startsWith('-')) break
      i++
      if ((base === 'nice' || base === 'env') && ['-n', '-u', '-C', '-S', '-a'].includes(next)) i++
    }
  }
  return []
}).filter(Boolean)

export function shellTools(jobs: Jobs, blobs: Blobs, opts: ShellOptions) {
  const render = (r: { jobId: string; status: string; exitCode: number | null; output: string; durationMs: number }) => {
    const head = r.status === 'running'
      ? `[${r.jobId} 仍在运行，已转入后台（${Math.round(r.durationMs / 1000)}s）。完成后结果会作为新消息送达；无需等待，可以先做别的。用 job_status 查看进度，job_stop 终止。]`
      : `[${r.jobId} ${r.status === 'exited' ? `退出码 ${r.exitCode}` : r.status === 'timeout' ? '超时被终止' : '被终止'}，用时 ${(r.durationMs / 1000).toFixed(1)}s]`
    return `${head}\n${blobs.spill('shell-output', r.output || '（无输出）')}`
  }
  return {
    shell: tool({
      description: `Run a ${shellFor('')[0] === 'powershell.exe' ? 'PowerShell' : 'bash'} command in the task's working directory. With background: true it starts and returns at once (use it for builds, test suites, servers, downloads); otherwise commands still running after ${Math.round(opts.foregroundMs / 1000)}s move to the background. A background command's result arrives later as a message — never sleep or poll in a loop; job_stop ends it. Hard limit ${Math.round(opts.timeoutMs / 60000)} minutes.`,
      inputSchema: z.object({ command: z.string().min(1), background: z.boolean().optional().describe('Start it and return immediately (asynchronous start)') }),
      execute: async ({ command, background }) => {
        const hit = firstWords(command).find(word => opts.blocked.includes(word))
        if (hit) throw new Error(`命令 ${hit} 在这个执行环境中被禁止`)
        const decision = opts.gate ? await opts.gate(command) : { action: 'allow' as const }
        if (decision.action === 'block') throw new Error(`审核拦截了这条命令：${decision.reason}。不要换个写法绕过；需要的话用 report(waiting, human_action) 问主人。`)
        if (decision.action === 'escalate') {
          return `[需要主人批准（${decision.approvalId}）：${decision.reason}。命令还没有执行。主人批准后它会自动运行，结果作为新消息送达；被拒绝也会通知你。先做不依赖它的部分，或者 report(progress) 后结束本轮等待。]`
        }
        const run = opts.wrap ? opts.wrap(command) : command
        return render(await jobs.run({ sessionId: opts.sessionId, command: run, cwd: opts.cwd, env: opts.env, foregroundMs: background ? 0 : opts.foregroundMs, timeoutMs: opts.timeoutMs, signal: opts.signal }))
      },
    }),
    job_status: tool({
      description: 'Show the status and latest output of a background job.',
      inputSchema: z.object({ job_id: z.string() }),
      execute: async ({ job_id }) => {
        const r = jobs.status(opts.sessionId, job_id)
        if (!r) throw new Error(`没有 ${job_id}`)
        return render({ ...r, output: r.output.slice(-6_000) })
      },
    }),
    job_stop: tool({
      description: 'Stop a background job.',
      inputSchema: z.object({ job_id: z.string() }),
      execute: async ({ job_id }) => (jobs.stop(opts.sessionId, job_id) ? `已终止 ${job_id}` : `${job_id} 不在运行`),
    }),
  }
}
