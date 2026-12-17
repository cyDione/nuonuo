/**
 * Fetching a plugin's files: from a local folder, a GitHub repository (optionally a sub-folder of it), an npm package or a
 * .tgz URL. Nothing here runs plugin code; the files land in a staging folder that the PluginManager then moves into place.
 * Tarballs are read with a small built-in reader so the app needs no tar dependency: only plain files and folders are
 * written, and every path must stay inside the target.
 */
import { cpSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

/**
 * The npm registry plugins and their dependencies come from: `NUONUO_NPM_REGISTRY`, else npm's own `npm_config_registry`
 * (a mirror such as https://registry.npmmirror.com), else the public registry. Read at call time.
 */
export function npmRegistry(env: NodeJS.ProcessEnv = process.env): string {
  return (env.NUONUO_NPM_REGISTRY?.trim() || env.npm_config_registry?.trim() || 'https://registry.npmjs.org').replace(/\/+$/, '')
}

export type PluginOrigin =
  | { kind: 'folder'; path: string }
  | { kind: 'github'; repo: string; ref?: string; subdir?: string }
  | { kind: 'npm'; name: string; version?: string }
  | { kind: 'url'; url: string }

const MAX_DOWNLOAD = 50 * 1024 * 1024
const MAX_UNPACKED = 200 * 1024 * 1024
const MAX_METADATA = 20 * 1024 * 1024
const MAX_FILES = 5_000

export const NPM_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const GH_PART = /^[A-Za-z0-9_.-]+$/
const GH_UI = new Set(['blob', 'raw', 'issues', 'pull', 'pulls', 'commit', 'commits', 'releases', 'actions', 'discussions', 'wiki', 'pulse', 'security'])
const OFFICIAL_REPO = ['cyDione', 'nuonuo'] as const

/** Reads what the owner typed: a path, `github:owner/repo#ref`, a github.com URL, `owner/repo[/subdir]`, `plugins/<name>`, an npm name or a .tgz URL. */
export function parseOrigin(input: string, cwd = process.cwd()): PluginOrigin {
  const s = input.trim()
  if (!s) throw new Error('请填写插件地址')
  if (s.startsWith('~/') || s === '~') return { kind: 'folder', path: join(homedir(), s.slice(1)) }
  if (isAbsolute(s) || /^[A-Za-z]:[\\/]/.test(s)) return { kind: 'folder', path: resolve(s) }
  if (s.startsWith('./') || s.startsWith('../')) return { kind: 'folder', path: resolve(cwd, s) }
  if (s.startsWith('npm:')) return npm(s.slice(4))
  if (s.startsWith('@')) return npm(s)
  if (s.startsWith('github:')) return githubSpec(s.slice(7))
  if (/^(?:www\.)?github\.com\//i.test(s)) return parseOrigin(`https://${s}`, cwd)
  if (/^https?:\/\//i.test(s)) {
    const url = new URL(s)
    if (url.username || url.password) throw new Error('地址不能包含账号密码')
    if (url.protocol !== 'https:') throw new Error('只支持 https 下载')
    if ((url.hostname === 'github.com' || url.hostname === 'www.github.com') && !/\.(tgz|tar\.gz)$/i.test(url.pathname)) {
      const hashRef = url.hash ? decodeURIComponent(url.hash.slice(1)) : undefined
      return githubParts(url.pathname, hashRef)
    }
    return { kind: 'url', url: url.href }
  }
  const official = s.match(/^(plugins\/[A-Za-z0-9_./-]+?)\/?(?:#(.*))?$/)
  if (official) {
    const sub = official[1]!
    const ref = official[2]
    if (ref === '') throw new Error('分支或标签名不合法')
    if (sub.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('目录不合法')
    const local = resolve(cwd, sub)
    if (!ref && existsSync(join(local, 'package.json')) && statSync(local).isDirectory()) return { kind: 'folder', path: local }
    return github(OFFICIAL_REPO[0], OFFICIAL_REPO[1], ref, sub)
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+(?:#.*)?$/.test(s)) return githubSpec(s)
  return npm(s)
}

function githubSpec(spec: string): PluginOrigin {
  const hash = spec.indexOf('#')
  const pathPart = hash >= 0 ? spec.slice(0, hash) : spec
  const hashRef = hash >= 0 ? spec.slice(hash + 1) : undefined
  if (hash >= 0 && !hashRef) throw new Error('分支或标签名不合法')
  return githubParts(pathPart, hashRef)
}

function githubParts(pathname: string, hashRef?: string): PluginOrigin {
  const trimmed = pathname.replace(/^\/+|\/+$/g, '')
  if (trimmed.includes('//')) throw new Error('目录不合法')
  const [owner, rawRepo, seg, ref, ...rest] = trimmed.split('/').filter(Boolean)
  if (!owner || !rawRepo) throw new Error('GitHub 地址要包含仓库，例如 https://github.com/owner/repo')
  const repo = rawRepo.replace(/\.git$/, '')
  if (seg === 'tree') return github(owner, repo, hashRef || ref, rest.join('/') || undefined)
  if (seg && GH_UI.has(seg)) throw new Error('GitHub 地址只支持仓库首页或 /tree/<分支>/<目录>')
  const subdir = [seg, ref, ...rest].filter(Boolean).join('/') || undefined
  return github(owner, repo, hashRef, subdir)
}

function github(owner: string, repo: string, ref?: string, subdir?: string): PluginOrigin {
  if (!GH_PART.test(owner) || !GH_PART.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') throw new Error('GitHub 仓库名不合法')
  if (ref !== undefined && !/^[A-Za-z0-9_./-]+$/.test(ref)) throw new Error('分支或标签名不合法')
  if (subdir !== undefined && (subdir.split('/').some(p => !p || p === '..' || p === '.'))) throw new Error('目录不合法')
  return { kind: 'github', repo: `${owner}/${repo}`, ...(ref ? { ref } : {}), ...(subdir ? { subdir } : {}) }
}

function npm(spec: string): PluginOrigin {
  const at = spec.lastIndexOf('@')
  const [name, version] = at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, undefined]
  if (!NPM_NAME.test(name)) throw new Error(`看不懂「${spec}」：请填文件夹路径、GitHub 仓库、npm 包名或 .tgz 网址`)
  if (version !== undefined && !/^[A-Za-z0-9._+~^<>=| -]+$/.test(version)) throw new Error('版本号不合法')
  return { kind: 'npm', name, ...(version ? { version } : {}) }
}

/** Puts the plugin's files into `into` (an empty folder) and returns the folder that holds its package.json. */
export async function fetchPlugin(origin: PluginOrigin, into: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  mkdirSync(into, { recursive: true })
  if (origin.kind === 'folder') {
    if (!existsSync(origin.path) || !statSync(origin.path).isDirectory()) throw new Error(`找不到文件夹 ${origin.path}`)
    cpSync(origin.path, into, { recursive: true, filter: src => !src.split(sep).includes('.git') })
    return into
  }
  let url: string
  if (origin.kind === 'github') url = `https://codeload.github.com/${origin.repo}/tar.gz/${origin.ref ? encodeURI(origin.ref) : 'HEAD'}`
  else if (origin.kind === 'npm') url = await npmTarball(origin, fetchImpl)
  else url = origin.url
  extractTarball(await download(url, fetchImpl), into)
  const root = origin.kind === 'github' && origin.subdir ? join(into, origin.subdir) : into
  if (!existsSync(join(root, 'package.json'))) throw new Error(origin.kind === 'github' && origin.subdir ? `仓库里的 ${origin.subdir} 没有 package.json` : '下载的内容里没有 package.json')
  return root
}

async function npmTarball(origin: { name: string; version?: string }, fetchImpl: typeof fetch): Promise<string> {
  if (!NPM_NAME.test(origin.name)) throw new Error(`npm 包名「${origin.name}」不合法`)
  const { body } = await fetchBuffer(`${npmRegistry()}/${origin.name.replace('/', '%2F')}`, fetchImpl, { maxBytes: MAX_METADATA, timeoutMs: 30_000, headers: { accept: 'application/json' }, notFound: `npm 上没有 ${origin.name}` })
  let meta: { 'dist-tags'?: Record<string, string>; versions?: Record<string, { dist?: { tarball?: string } }> }
  try { meta = JSON.parse(body.toString('utf8')) as typeof meta } catch { throw new Error(`npm 返回的 ${origin.name} 信息无法解析`) }
  const version = origin.version ? meta['dist-tags']?.[origin.version] ?? origin.version : meta['dist-tags']?.latest
  const tarball = version ? meta.versions?.[version]?.dist?.tarball : undefined
  if (!tarball || typeof tarball !== 'string') throw new Error(`npm 上没有 ${origin.name}@${origin.version ?? 'latest'}`)
  checkDownloadUrl(tarball)
  return tarball
}

function checkDownloadUrl(raw: string): URL {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error(`下载地址不合法：${raw}`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`只支持 http/https 下载：${raw}`)
  if (url.username || url.password) throw new Error('下载地址不能包含账号密码')
  return url
}

async function readLimited(res: Response, maxBytes: number, tooLarge: string): Promise<Buffer> {
  const lengthHeader = res.headers.get('content-length')
  const declared = Number(lengthHeader)
  if (lengthHeader && Number.isFinite(declared) && declared > maxBytes) throw new Error(tooLarge)
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(tooLarge)
        }
        chunks.push(value)
      }
    } finally {
      try { reader.releaseLock?.() } catch {}
    }
    return Buffer.concat(chunks, total)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > maxBytes) throw new Error(tooLarge)
  return buf
}

export async function fetchBuffer(url: string, fetchImpl: typeof fetch, opts: { maxBytes: number; timeoutMs: number; headers?: Record<string, string>; notFound?: string }): Promise<{ body: Buffer; url: string }> {
  let current = checkDownloadUrl(url)
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(current.href, { signal: AbortSignal.timeout(opts.timeoutMs), redirect: 'manual', ...(opts.headers ? { headers: opts.headers } : {}) })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) throw new Error(`下载失败（${res.status}）：${current.href}`)
      if (hop >= 5) throw new Error('重定向次数太多')
      let next: URL
      try { next = new URL(location, current) } catch { throw new Error('重定向地址不合法') }
      if (current.protocol === 'https:' && next.protocol === 'http:') throw new Error('不能从 https 跳转到 http')
      current = checkDownloadUrl(next.href)
      continue
    }
    if (res.status === 404 && opts.notFound) throw new Error(opts.notFound)
    if (!res.ok) throw new Error(`下载失败（${res.status}）：${current.href}`)
    return { body: await readLimited(res, opts.maxBytes, '插件包太大（超过 50 MB）'), url: current.href }
  }
}

export async function download(url: string, fetchImpl: typeof fetch): Promise<Buffer> {
  return (await fetchBuffer(url, fetchImpl, { maxBytes: MAX_DOWNLOAD, timeoutMs: 120_000 })).body
}

/**
 * Unpacks a .tar.gz into `into`, dropping the archive's top folder (npm's `package/`, GitHub's `repo-sha/`). Links,
 * devices and anything that would land outside `into` are skipped or refused.
 */
export function extractTarball(gz: Buffer, into: string): void {
  let tar: Buffer
  try { tar = gunzipSync(gz, { maxOutputLength: MAX_UNPACKED }) } catch (error) { throw new Error(`插件包不是有效的 .tar.gz：${(error as Error).message}`) }
  const root = resolve(into)
  let offset = 0
  let files = 0
  let headers = 0
  let longName: string | undefined
  let paxPath: string | undefined
  const str = (b: Buffer) => { const end = b.indexOf(0); return b.subarray(0, end < 0 ? b.length : end).toString('utf8') }
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(b => b === 0)) break
    if (++headers > 100_000) throw new Error('插件包里的条目太多')
    const sizeText = str(header.subarray(124, 136)).trim()
    if (sizeText && !/^[0-7]+$/.test(sizeText)) throw new Error('插件包已损坏')
    const size = sizeText ? parseInt(sizeText, 8) : 0
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_UNPACKED) throw new Error('插件包已损坏')
    const type = String.fromCharCode(header[156]!)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    const next = dataStart + Math.ceil(size / 512) * 512
    if (dataEnd > tar.length || next > tar.length) throw new Error('插件包已损坏')
    const body = tar.subarray(dataStart, dataEnd)
    offset = next
    if (type === 'L') { longName = str(body); continue }
    if (type === 'x') { paxPath = body.toString('utf8').match(/^\d+ path=(.*)$/m)?.[1]; continue }
    if (type === 'g') continue
    const prefix = header.subarray(257, 263).toString() === 'ustar\0' || header.subarray(257, 262).toString() === 'ustar' ? str(header.subarray(345, 500)) : ''
    const name = paxPath ?? longName ?? (prefix ? `${prefix}/${str(header.subarray(0, 100))}` : str(header.subarray(0, 100)))
    longName = paxPath = undefined
    if (type !== '0' && type !== '\0' && type !== '5') continue
    if (!name || name.length > 4096) throw new Error('插件包已损坏')
    const rel = name.split('/').slice(1).join('/')
    if (!rel) continue
    const target = resolve(root, normalize(rel))
    if (target !== root && !target.startsWith(root + sep)) throw new Error(`插件包里有不安全的路径：${name}`)
    if (type === '5') { mkdirSync(target, { recursive: true }); continue }
    if (++files > MAX_FILES) throw new Error('插件包里的文件太多')
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body)
  }
  if (offset < tar.length && tar.length - offset < 512 && tar.subarray(offset).some(b => b !== 0)) throw new Error('插件包已损坏')
}
