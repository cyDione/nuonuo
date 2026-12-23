/** Drizzle table definitions. The SQL in migrations.ts is the source of truth for the on-disk shape; keep both in sync. */
import { sql } from 'drizzle-orm'
import { integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

const now = sql`(unixepoch('subsec') * 1000)`

export const kv = sqliteTable('kv', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull(),
  updatedAt: integer('updated_at').notNull().default(now),
})

/** A configured model provider. The API key itself lives in the secret store; `secretRef` names it. */
export const providers = sqliteTable('providers', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  baseUrl: text('base_url'),
  secretRef: text('secret_ref'),
  options: text('options', { mode: 'json' }).$type<Record<string, unknown>>().notNull().default({}),
  createdAt: integer('created_at').notNull().default(now),
  updatedAt: integer('updated_at').notNull().default(now),
})

/** One row per execution layer (router, worker, ...), holding its model chain and limits as JSON. */
export const modelRoles = sqliteTable('model_roles', {
  role: text('role').primaryKey(),
  config: text('config', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  updatedAt: integer('updated_at').notNull().default(now),
})

export const usageLedger = sqliteTable('usage_ledger', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  at: integer('at').notNull(),
  role: text('role').notNull(),
  providerId: text('provider_id').notNull(),
  model: text('model').notNull(),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  reasoningTokens: integer('reasoning_tokens').notNull().default(0),
  costUsd: real('cost_usd'),
  ref: text('ref'),
  ok: integer('ok', { mode: 'boolean' }).notNull().default(true),
  error: text('error'),
})

/** Durable side-effect queue: one row per (kind, key); a row is deleted once its handler succeeds. */
export const effects = sqliteTable('effects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  kind: text('kind').notNull(),
  key: text('key').notNull(),
  payload: text('payload', { mode: 'json' }).notNull(),
  attempts: integer('attempts').notNull().default(0),
  dueAt: integer('due_at').notNull(),
  lastError: text('last_error'),
  createdAt: integer('created_at').notNull().default(now),
}, t => [uniqueIndex('effects_kind_key').on(t.kind, t.key)])

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
  archived: integer('archived', { mode: 'boolean' }).notNull().default(false),
  /** `webchat` for the owner's own topics; an external source (`github`, `cron`) for a thread mirrored into the web. */
  source: text('source').notNull().default('webchat'),
  threadId: text('thread_id'),
  /** `agent` when the agent opened it (a routine, a GitHub thread, a notification). */
  origin: text('origin').notNull().default('owner'),
  meta: text('meta', { mode: 'json' }).$type<Record<string, unknown>>().notNull().default({}),
  lastReadAt: integer('last_read_at').notNull().default(0),
  createdAt: integer('created_at').notNull().default(now),
  updatedAt: integer('updated_at').notNull().default(now),
})

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  role: text('role', { enum: ['user', 'assistant', 'system', 'event'] }).notNull(),
  content: text('content').notNull(),
  meta: text('meta', { mode: 'json' }).$type<Record<string, unknown>>().notNull().default({}),
  ticketId: text('ticket_id'),
  triggerId: text('trigger_id'),
  createdAt: integer('created_at').notNull().default(now),
})

const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>()

export const threads = sqliteTable('threads', {
  id: text('id').primaryKey(),
  source: text('source').notNull(),
  ref: text('ref').notNull(),
  meta: json<Record<string, unknown>>('meta').notNull().default({}),
  createdAt: integer('created_at').notNull(),
})

export const triggers = sqliteTable('triggers', {
  id: text('id').primaryKey(),
  threadId: text('thread_id').notNull(),
  source: text('source').notNull(),
  actor: text('actor').notNull(),
  human: integer('human', { mode: 'boolean' }).notNull(),
  text: text('text').notNull(),
  meta: json<Record<string, unknown>>('meta').notNull().default({}),
  disposition: json<Record<string, unknown>>('disposition').notNull().default({}),
  at: integer('at').notNull(),
})

export const tickets = sqliteTable('tickets', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  title: text('title').notNull(),
  note: text('note'),
  threadId: text('thread_id').notNull(),
  origin: json<{ triggerIds: string[] }>('origin').notNull(),
  mandate: json<Record<string, unknown>>('mandate').notNull(),
  directory: text('directory').notNull(),
  sessionId: text('session_id').notNull(),
  latestReport: json<Record<string, unknown> | null>('latest_report'),
  attention: json<Record<string, unknown> | null>('attention'),
  ended: json<Record<string, unknown> | null>('ended'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const subscriptions = sqliteTable('subscriptions', {
  ticketId: text('ticket_id').notNull(),
  threadId: text('thread_id').notNull(),
  kind: text('kind').notNull().default('own'),
  createdAt: integer('created_at').notNull(),
  closed: json<{ at: number; outcome: string } | null>('closed'),
})

export const routines = sqliteTable('routines', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  schedule: text('schedule').notNull(),
  prompt: text('prompt').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  conversationId: text('conversation_id'),
  lastFiredAt: integer('last_fired_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const assignments = sqliteTable('assignments', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id').notNull(),
  status: text('status').notNull(),
  reason: text('reason').notNull(),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
  endReason: text('end_reason'),
})

export const reports = sqliteTable('reports', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticketId: text('ticket_id').notNull(),
  assignmentId: text('assignment_id'),
  status: text('status').notNull(),
  summary: text('summary').notNull(),
  humanAction: json<Record<string, unknown> | null>('human_action'),
  at: integer('at').notNull(),
})

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  role: text('role').notNull(),
  modelRole: text('model_role').notNull(),
  ticketId: text('ticket_id'),
  state: text('state').notNull().default('idle'),
  meta: json<Record<string, unknown>>('meta').notNull().default({}),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const sessionEvents = sqliteTable('session_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: text('session_id').notNull(),
  kind: text('kind').notNull(),
  payload: json<any>('payload').notNull(),
  at: integer('at').notNull(),
})

export const sessionInbox = sqliteTable('session_inbox', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: text('session_id').notNull(),
  payload: json<any>('payload').notNull(),
  human: integer('human', { mode: 'boolean' }).notNull().default(false),
  wake: integer('wake', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at').notNull(),
  takenAt: integer('taken_at'),
})

export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  command: text('command').notNull(),
  cwd: text('cwd').notNull(),
  status: text('status').notNull(),
  background: integer('background', { mode: 'boolean' }).notNull().default(false),
  exitCode: integer('exit_code'),
  output: text('output').notNull().default(''),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
  pid: integer('pid'),
})

export const blobs = sqliteTable('blobs', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  content: text('content').notNull(),
  meta: json<Record<string, unknown>>('meta').notNull().default({}),
  createdAt: integer('created_at').notNull(),
})

export const approvals = sqliteTable('approvals', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id').notNull(),
  sessionId: text('session_id').notNull(),
  tool: text('tool').notNull(),
  input: json<Record<string, unknown>>('input').notNull(),
  risk: text('risk').notNull(),
  reason: text('reason').notNull(),
  status: text('status', { enum: ['pending', 'approved', 'executing', 'executed', 'interrupted', 'denied', 'expired'] }).notNull().default('pending'),
  decidedBy: text('decided_by'),
  note: text('note'),
  createdAt: integer('created_at').notNull(),
  decidedAt: integer('decided_at'),
})

export const auditLog = sqliteTable('audit_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  at: integer('at').notNull(),
  ticketId: text('ticket_id'),
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  tool: text('tool'),
  input: text('input'),
  risk: text('risk'),
  decision: text('decision').notNull(),
  reason: text('reason'),
})

/** A file a task delivered (relative to its working directory). */
export const artifacts = sqliteTable('artifacts', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id').notNull(),
  path: text('path').notNull(),
  name: text('name').notNull(),
  size: integer('size').notNull(),
  createdAt: integer('created_at').notNull(),
})

/** A file the owner attached to a message; kept under <home>/uploads/<id>/ and readable by workers. */
export const uploads = sqliteTable('uploads', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id'),
  messageId: text('message_id'),
  name: text('name').notNull(),
  mime: text('mime').notNull(),
  size: integer('size').notNull(),
  path: text('path').notNull(),
  createdAt: integer('created_at').notNull(),
})

/** One independent owner dialogue batch supporting an observing memory entry (stores IDs only, never raw chat text). */
export interface MemoryEvidenceRecord {
  batchId: string
  conversationId?: string
  messageIds: string[]
  triggerIds: string[]
  confidence: number
  at: number
}

export type MemoryPendingReason = 'observing' | 'external' | 'heated' | 'unverified' | 'unknown'

/** One long-term memory entry: what it says, where it came from, how far it is trusted, and how long it holds. */
export const memories = sqliteTable('memories', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['profile', 'project', 'episodic', 'lesson'] }).notNull(),
  scope: text('scope'),
  text: text('text').notNull(),
  status: text('status', { enum: ['active', 'pending', 'superseded', 'expired', 'rejected', 'deleted'] }).notNull(),
  trust: text('trust', { enum: ['user', 'system', 'external'] }).notNull(),
  confidence: real('confidence').notNull().default(1),
  pendingReason: text('pending_reason').$type<MemoryPendingReason | null>(),
  evidence: json<MemoryEvidenceRecord[]>('evidence').notNull().default([]),
  sourceRefs: json<string[]>('source_refs').notNull().default([]),
  supersedes: json<string[]>('supersedes').notNull().default([]),
  createdBy: text('created_by').notNull(),
  validFrom: integer('valid_from').notNull(),
  expiresAt: integer('expires_at'),
  supersededBy: text('superseded_by'),
  embedding: json<number[] | null>('embedding'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

/** "Allow for this task": an approval the owner extended to the rest of one task. */
export const grants = sqliteTable('grants', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id').notNull(),
  tool: text('tool').notNull(),
  key: text('key').notNull(),
  label: text('label').notNull(),
  createdAt: integer('created_at').notNull(),
  revokedAt: integer('revoked_at'),
})

/** A kind of action the owner said to just do from now on, in any task (「以后这类直接做」 on an approval card), until revoked in 权限. */
export const standingGrants = sqliteTable('standing_grants', {
  id: text('id').primaryKey(),
  tool: text('tool').notNull(),
  key: text('key').notNull(),
  label: text('label').notNull(),
  createdAt: integer('created_at').notNull(),
  revokedAt: integer('revoked_at'),
})

/** A long-running aim of the owner's (目标): an amount toward a target, or days kept out of a number of days. */
export const goals = sqliteTable('goals', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  icon: text('icon').notNull().default('target'),
  style: text('style').$type<'amount' | 'days'>().notNull().default('amount'),
  unit: text('unit').notNull().default(''),
  current: real('current').notNull().default(0),
  target: real('target').notNull(),
  note: text('note'),
  headline: json<{ value: string; unit?: string; note?: string } | null>('headline'),
  pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
  /** A step of a bigger goal (子目标). */
  parentId: text('parent_id'),
  /** The owner's order (drag); unset ones follow by creation. */
  position: real('position'),
  status: text('status').$type<'active' | 'done' | 'dropped'>().notNull().default('active'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

/** What the assistant did toward a goal ("23:00 提醒你放下手机"), with the progress it added, if any. */
export const goalLog = sqliteTable('goal_log', {
  id: text('id').primaryKey(),
  goalId: text('goal_id').notNull(),
  at: integer('at').notNull(),
  text: text('text').notNull(),
  delta: real('delta'),
})

/** 动态: a change in something the assistant watches for the owner (a price drop, a reply, the weather on a trip day). */
export const feed = sqliteTable('feed', {
  id: text('id').primaryKey(),
  at: integer('at').notNull(),
  title: text('title').notNull(),
  text: text('text').notNull().default(''),
  icon: text('icon').notNull().default('bell'),
  /** The big colour card, for the one change that matters most: a number that moved, what it was, and its recent values. */
  card: json<{ label?: string; value: number; was?: number; unit?: string; note?: string; series?: number[] } | null>('card'),
  /** One button; pressing it says `say` to the assistant in the main chat, as the owner. */
  action: json<{ label: string; say: string } | null>('action'),
  conversationId: text('conversation_id'),
  ticketId: text('ticket_id'),
  seen: integer('seen', { mode: 'boolean' }).notNull().default(false),
  /** The owner's 👍 (up) or 👎 (down); it tunes what gets posted. */
  reaction: text('reaction').$type<'up' | 'down'>(),
  /** 收藏: kept past the two weeks. */
  saved: integer('saved', { mode: 'boolean' }).notNull().default(false),
  dismissed: integer('dismissed', { mode: 'boolean' }).notNull().default(false),
})

/** Authenticated client devices (desktop, web, phone, watch, speaker, CLI, third-party apps). */
export const authDevices = sqliteTable('auth_devices', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  platform: text('platform'),
  display: text('display').notNull().default('full'),
  scopes: json<string[]>('scopes').notNull().default([]),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at'),
  revokedAt: integer('revoked_at'),
})

/** Refresh token sessions with strict single-use rotation and family-wide replay revocation. */
export const authSessions = sqliteTable('auth_sessions', {
  id: text('id').primaryKey(),
  familyId: text('family_id').notNull(),
  deviceId: text('device_id').notNull(),
  refreshHash: text('refresh_hash').notNull(),
  retiredHashes: json<string[]>('retired_hashes').notNull().default([]),
  accessVersion: integer('access_version').notNull().default(1),
  expiresAt: integer('expires_at').notNull(),
  rotatedAt: integer('rotated_at'),
  revokedAt: integer('revoked_at'),
  revokeReason: text('revoke_reason'),
  ip: text('ip'),
  userAgent: text('user_agent'),
  createdAt: integer('created_at').notNull(),
})

/** Registered WebAuthn Passkeys for passwordless owner authentication on HTTPS / localhost. */
export const authPasskeys = sqliteTable('auth_passkeys', {
  id: text('id').primaryKey(),
  credentialId: text('credential_id').notNull(),
  publicKey: text('public_key').notNull(),
  counter: integer('counter').notNull().default(0),
  transports: json<string[]>('transports').notNull().default([]),
  deviceType: text('device_type'),
  backedUp: integer('backed_up', { mode: 'boolean' }).notNull().default(false),
  name: text('name').notNull(),
  createdAt: integer('created_at').notNull(),
  lastUsedAt: integer('last_used_at'),
})

/** Security audit trail for pairing, login, refresh rotation, replay alerts, and revocations. */
export const authAudit = sqliteTable('auth_audit', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  at: integer('at').notNull(),
  event: text('event').notNull(),
  deviceId: text('device_id'),
  sessionId: text('session_id'),
  ip: text('ip'),
  detail: text('detail'),
})
