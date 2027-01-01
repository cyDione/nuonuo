/**
 * 数据和隐私 (设置 → 数据和隐私): how long chats are kept, exporting everything as one JSON file, and clearing memories
 * or chats. Secrets never leave the keychain, so an export holds no API keys.
 */
import { CREDENTIAL_SAVED_SUMMARY, projectSurfaceForRead, type NuonuoSurface } from '@nuonuo/core'
import { kvGet, kvSet, type Store } from '@nuonuo/db'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

export const RETENTION = ['forever', '365', '90', '30'] as const
export const PrivacySchema = z.object({ keep: z.enum(RETENTION) })
export type PrivacySettings = z.infer<typeof PrivacySchema>
const KEY = 'settings:privacy'
const DAY = 86_400_000

export const privacySettings = (store: Store): PrivacySettings => ({ keep: 'forever', ...kvGet<Partial<PrivacySettings>>(store, KEY) })
export function savePrivacySettings(store: Store, patch: Partial<PrivacySettings>): PrivacySettings {
  const next = PrivacySchema.parse({ ...privacySettings(store), ...patch })
  kvSet(store, KEY, next)
  return next
}

function removeUploadFiles(ids: string[], uploadsDir?: string): void {
  if (!uploadsDir || !ids.length) return
  for (const id of ids) {
    try { rmSync(join(uploadsDir, id), { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/** Deletes upload rows whose owning message or conversation is gone (or stale unsent uploads older than `staleBefore`), plus their disk folders. */
export function cleanupOrphanUploads(store: Store, uploadsDir?: string, staleBefore?: number): number {
  const rows = store.sqlite.prepare(`SELECT id FROM uploads
    WHERE (message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = uploads.message_id))
       OR (conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = uploads.conversation_id))
       ${staleBefore !== undefined ? 'OR (message_id IS NULL AND created_at < ?)' : ''}`)
    .all(...(staleBefore !== undefined ? [staleBefore] : [])) as { id: string }[]
  if (!rows.length) return 0
  const ids = rows.map(r => r.id)
  store.atomic(() => {
    const stmt = store.sqlite.prepare('DELETE FROM uploads WHERE id = ?')
    for (const id of ids) stmt.run(id)
  })
  removeUploadFiles(ids, uploadsDir)
  return ids.length
}

/** Deletes all uploads linked to a specific conversation (DB rows + `<uploadsDir>/<id>` directories). */
export function deleteConversationUploads(store: Store, conversationId: string, uploadsDir?: string): number {
  const rows = store.sqlite.prepare(`SELECT id FROM uploads
    WHERE conversation_id = ?
       OR message_id IN (SELECT id FROM messages WHERE conversation_id = ?)`)
    .all(conversationId, conversationId) as { id: string }[]
  if (!rows.length) return 0
  const ids = rows.map(r => r.id)
  store.atomic(() => {
    const stmt = store.sqlite.prepare('DELETE FROM uploads WHERE id = ?')
    for (const id of ids) stmt.run(id)
  })
  removeUploadFiles(ids, uploadsDir)
  return ids.length
}

/**
 * Deletes chat messages older than the kept period, then the side chats left empty (never the main chat, never one with
 * work still open), and removes any orphaned upload files. Returns how many messages went.
 */
export function pruneChats(store: Store, main: string, open: (conversationId: string) => boolean, now = Date.now(), uploadsDir?: string): number {
  const { keep } = privacySettings(store)
  if (keep === 'forever') return 0
  const cutoff = now - Number(keep) * DAY
  const removed = store.sqlite.prepare('DELETE FROM messages WHERE created_at < ?').run(cutoff).changes
  const empty = store.sqlite.prepare('SELECT id FROM conversations WHERE id != ? AND updated_at < ? AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id)').all(main, cutoff) as { id: string }[]
  for (const { id } of empty) if (!open(id)) store.sqlite.prepare('DELETE FROM conversations WHERE id = ?').run(id)
  cleanupOrphanUploads(store, uploadsDir)
  return removed
}

const TABLES: { name: string; drop?: string[] }[] = [
  { name: 'conversations' }, { name: 'messages' }, { name: 'memories', drop: ['embedding'] }, { name: 'goals' }, { name: 'goal_log' },
  { name: 'feed' }, { name: 'routines' }, { name: 'artifacts' }, { name: 'tickets' }, { name: 'reports' }, { name: 'audit_log' },
  // Credential metadata only: secret values live in the SecretStore, and even the reference column is omitted.
  { name: 'credentials', drop: ['secret_ref'] }, { name: 'credential_requests' },
]

function parseJsonColumn(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try { return JSON.parse(raw) } catch { return raw }
}

function projectExportSurfaceHolder(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value
  const surface = (value as { surface?: NuonuoSurface }).surface
  if (!surface) return value
  return { ...(value as Record<string, unknown>), surface: projectSurfaceForRead(surface, 'export') }
}

/** Read-time redaction of exported rows (never mutates SQLite): legacy sensitive Surfaces and credential summaries. */
function projectExportRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  if (table === 'messages') {
    const meta = parseJsonColumn(row.meta)
    if (meta && typeof meta === 'object' && !Array.isArray(meta) && (meta as { surface?: unknown }).surface) {
      const next = projectExportSurfaceHolder(meta)
      return { ...row, meta: typeof row.meta === 'string' ? JSON.stringify(next) : next }
    }
    return row
  }
  if (table === 'tickets') {
    const next: Record<string, unknown> = { ...row }
    const attention = parseJsonColumn(row.attention)
    if (attention && typeof attention === 'object') {
      const projected = projectExportSurfaceHolder(attention)
      if (projected !== attention) next.attention = typeof row.attention === 'string' ? JSON.stringify(projected) : projected
    }
    const latest = parseJsonColumn(row.latest_report)
    if (latest && typeof latest === 'object' && (latest as { humanAction?: unknown }).humanAction) {
      const humanAction = projectExportSurfaceHolder((latest as { humanAction: unknown }).humanAction)
      if (humanAction !== (latest as { humanAction: unknown }).humanAction) {
        const projected = { ...(latest as Record<string, unknown>), humanAction }
        next.latest_report = typeof row.latest_report === 'string' ? JSON.stringify(projected) : projected
      }
    }
    return next
  }
  if (table === 'reports') {
    const humanAction = parseJsonColumn(row.human_action)
    if (humanAction && typeof humanAction === 'object') {
      const projected = projectExportSurfaceHolder(humanAction)
      if (projected !== humanAction) {
        return { ...row, human_action: typeof row.human_action === 'string' ? JSON.stringify(projected) : projected }
      }
    }
    return row
  }
  if (table === 'credential_requests' && row.status === 'submitted') {
    return { ...row, resolved_summary: CREDENTIAL_SAVED_SUMMARY, account_preset: null }
  }
  return row
}

/** Everything that is the owner's, as plain rows. Model provider keys stay in the keychain and are not part of it. */
export function exportAll(store: Store, extra: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...extra, exportedAt: new Date().toISOString() }
  for (const t of TABLES) {
    try {
      out[t.name] = (store.sqlite.prepare(`SELECT * FROM ${t.name}`).all() as Record<string, unknown>[]).map(row => {
        const r = { ...row }
        for (const k of t.drop ?? []) delete r[k]
        return projectExportRow(t.name, r)
      })
    } catch { /* table from a newer or older version */ }
  }
  return out
}

/** The owner's side chats, which 清除全部聊天 removes (not the main chat, not ones kept for the system such as the watchdog's). */
export const sideChats = (store: Store, keep: string[]): string[] =>
  (store.sqlite.prepare("SELECT id FROM conversations WHERE source = 'webchat'").all() as { id: string }[]).map(r => r.id).filter(id => !keep.includes(id))

/** 清除全部聊天: every message goes; side chats go too, and the main chat keeps its place but starts empty. */
export function clearChats(store: Store, keep: string[], uploadsDir?: string): number {
  const removed = store.atomic(() => {
    const n = store.sqlite.prepare('DELETE FROM messages').run().changes
    for (const id of sideChats(store, keep)) store.sqlite.prepare('DELETE FROM conversations WHERE id = ?').run(id)
    return n
  })
  cleanupOrphanUploads(store, uploadsDir)
  return removed
}

/** How long the runtime's own bookkeeping is kept; the owner's chats follow 聊天记录保留 instead. */
export const RUNTIME_KEEP = { inboxDays: 7, jobsDays: 30, markersDays: 30, blobsDays: 90, authSessionsDays: 30, staleUploadsDays: 1 } as const

/**
 * Trims what the runtime piles up on its own: delivered inbox rows, finished background commands, tool-call markers
 * (only needed to spot calls a crash interrupted), spilled tool output, expired/revoked auth sessions, and orphaned uploads.
 * Task records, reports, artifacts and conversation history are left alone. A `recall` of a removed blob answers that it is gone.
 */
export function pruneRuntime(store: Store, now = Date.now(), keep = RUNTIME_KEEP, uploadsDir?: string): Record<string, number> {
  const before = (days: number) => now - days * DAY
  const counts = store.atomic(() => ({
    inbox: store.sqlite.prepare('DELETE FROM session_inbox WHERE taken_at IS NOT NULL AND taken_at < ?').run(before(keep.inboxDays)).changes,
    jobs: store.sqlite.prepare("DELETE FROM jobs WHERE status != 'running' AND COALESCE(ended_at, started_at) < ?").run(before(keep.jobsDays)).changes,
    markers: store.sqlite.prepare(`DELETE FROM session_events WHERE kind = 'marker' AND at < ?
      AND json_extract(payload, '$.type') IN ('tool-start', 'tool-end')
      AND session_id NOT IN (SELECT id FROM sessions WHERE state = 'running')`).run(before(keep.markersDays)).changes,
    blobs: store.sqlite.prepare('DELETE FROM blobs WHERE created_at < ?').run(before(keep.blobsDays)).changes,
    authSessions: store.sqlite.prepare('DELETE FROM auth_sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?')
      .run(before(keep.authSessionsDays), before(keep.authSessionsDays)).changes,
  }))
  const uploads = cleanupOrphanUploads(store, uploadsDir, before(keep.staleUploadsDays))
  return { ...counts, uploads }
}
