/**
 * Huawei Push domain service: device registration/revocation, delivery receipts, idempotent test triggers and the
 * durable send pipeline (Effects kind `push.send`). Raw tokens exist only while hashing, encrypting or building one
 * outgoing payload; every persisted/logged/returned value is a digest, ciphertext or sanitized metadata.
 */
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm'
import { Later, newId, schema, type Effects, type Store } from '@nuonuo/db'
import type { HuaweiPushConfig } from './push-config'
import { decryptPushToken, encryptPushToken, sanitizePushText, tokenDigest } from './push-crypto'
import {
  HUAWEI_PUSH_RETRY_DELAYS_MS,
  HuaweiPushClient,
  type HuaweiSendResult,
  type PushNotification,
} from './push-huawei'
import type { NoticeSink } from './notices'

export type PushDeliveryStatus = 'pending' | 'accepted' | 'failed' | 'invalidated'

export interface PushDeliveryView {
  id: string
  idempotencyKey: string
  deviceId: string
  provider: string
  status: PushDeliveryStatus
  code: string | null
  requestId: string | null
  reasonKey: string | null
  attempt: number
  testMessage: boolean
  createdAt: number
  updatedAt: number
}

export interface PushRegistrationInput {
  provider: 'huawei'
  platform: 'harmonyos'
  token: string
  bundleName: string
  environment: 'production' | 'debug'
}

export interface PushRegisterResult {
  ok: true
  registered: true
  provider: string
  platform: string
  environment: string
  version: number
  updatedAt: number
}

export interface PushUnregisterResult {
  ok: true
  unregistered: true
  updatedAt: number
}

export interface PushDeliveryQuery {
  requestId?: string | undefined
  idempotencyKey?: string | undefined
  deviceId?: string | undefined
  limit?: number | undefined
}

export interface PushServiceOptions {
  config?: HuaweiPushConfig | undefined
  missing?: string[] | undefined
  client?: HuaweiPushClient | undefined
  now?: (() => number) | undefined
}

type RegistrationRow = typeof schema.pushRegistrations.$inferSelect
type DeliveryRow = typeof schema.pushDeliveries.$inferSelect

interface PushSendPayload {
  deliveryId: string
  notification?: PushNotification | undefined
}

const MAX_DELIVERY_LIMIT = 100
const DEFAULT_DELIVERY_LIMIT = 20

export function toDeliveryView(row: DeliveryRow): PushDeliveryView {
  return {
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    deviceId: row.deviceId,
    provider: row.provider,
    status: row.status as PushDeliveryStatus,
    code: row.code,
    requestId: row.requestId,
    reasonKey: row.reasonKey,
    attempt: row.attempt,
    testMessage: row.testMessage,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export class PushService {
  readonly config: HuaweiPushConfig | undefined
  readonly missing: string[]
  readonly client: HuaweiPushClient | undefined
  private wired = false

  constructor(
    private readonly store: Store,
    private readonly effects: Effects,
    private readonly options: PushServiceOptions = {},
  ) {
    this.config = options.config
    this.missing = options.missing ?? []
    this.client = options.config ? (options.client ?? new HuaweiPushClient({ config: options.config })) : undefined
  }

  now(): number {
    return this.options.now ? this.options.now() : Date.now()
  }

  /** True only when every Huawei setting is valid and the `push.send` effect handler is wired. */
  isReady(): boolean {
    return Boolean(this.config && this.client && this.wired)
  }

  /** Registers the durable send handler. Safe to call once per service instance. */
  wire(): void {
    if (this.wired) return
    this.effects.handle<PushSendPayload>('push.send', async payload => {
      const { retryDelayMs } = await this.attemptDelivery(payload.deliveryId, payload.notification)
      if (retryDelayMs !== undefined) throw new Later(retryDelayMs)
    }, { concurrency: 4 })
    this.wired = true
  }

  // ── Registration ────────────────────────────────────────────────────────────

  register(deviceId: string, input: PushRegistrationInput): PushRegisterResult {
    const config = this.requireConfig()
    const now = this.now()
    const token = input.token
    const digest = tokenDigest(config.tokenPepper, token)
    const encrypted = encryptPushToken(config.tokenAesKey, token)
    const provider = input.provider

    return this.store.atomic(() => {
      // A token moving to another device revokes the old binding in the same transaction.
      this.store.db.update(schema.pushRegistrations)
        .set({ revokedAt: now, updatedAt: now })
        .where(and(
          eq(schema.pushRegistrations.tokenDigest, digest),
          isNull(schema.pushRegistrations.revokedAt),
          ne(schema.pushRegistrations.deviceId, deviceId),
        ))
        .run()

      const active = this.store.db.select().from(schema.pushRegistrations)
        .where(and(
          eq(schema.pushRegistrations.deviceId, deviceId),
          eq(schema.pushRegistrations.provider, provider),
          isNull(schema.pushRegistrations.revokedAt),
        ))
        .get()

      if (active) {
        const sameToken = active.tokenDigest === digest
        const version = sameToken ? active.version : active.version + 1
        const patch = sameToken
          ? {
              platform: input.platform,
              bundleName: input.bundleName,
              environment: input.environment,
              updatedAt: now,
            }
          : {
              platform: input.platform,
              bundleName: input.bundleName,
              environment: input.environment,
              tokenDigest: digest,
              tokenCiphertext: encrypted.ciphertext,
              tokenNonce: encrypted.nonce,
              tokenTag: encrypted.tag,
              version,
              revokedAt: null,
              updatedAt: now,
            }
        this.store.db.update(schema.pushRegistrations).set(patch)
          .where(eq(schema.pushRegistrations.id, active.id)).run()
        return {
          ok: true, registered: true, provider, platform: input.platform,
          environment: input.environment, version, updatedAt: now,
        }
      }

      // No active binding: revive the latest revoked row for this device/provider so version keeps increasing.
      const previous = this.store.db.select().from(schema.pushRegistrations)
        .where(and(
          eq(schema.pushRegistrations.deviceId, deviceId),
          eq(schema.pushRegistrations.provider, provider),
        ))
        .orderBy(desc(schema.pushRegistrations.updatedAt), desc(schema.pushRegistrations.createdAt))
        .get()
      if (previous) {
        const version = previous.version + 1
        this.store.db.update(schema.pushRegistrations).set({
          platform: input.platform,
          bundleName: input.bundleName,
          environment: input.environment,
          tokenDigest: digest,
          tokenCiphertext: encrypted.ciphertext,
          tokenNonce: encrypted.nonce,
          tokenTag: encrypted.tag,
          version,
          revokedAt: null,
          updatedAt: now,
        }).where(eq(schema.pushRegistrations.id, previous.id)).run()
        return {
          ok: true, registered: true, provider, platform: input.platform,
          environment: input.environment, version, updatedAt: now,
        }
      }

      this.store.db.insert(schema.pushRegistrations).values({
        id: newId('psh'),
        deviceId,
        provider,
        platform: input.platform,
        bundleName: input.bundleName,
        environment: input.environment,
        tokenDigest: digest,
        tokenCiphertext: encrypted.ciphertext,
        tokenNonce: encrypted.nonce,
        tokenTag: encrypted.tag,
        version: 1,
        createdAt: now,
        updatedAt: now,
        revokedAt: null,
      }).run()
      return {
        ok: true, registered: true, provider, platform: input.platform,
        environment: input.environment, version: 1, updatedAt: now,
      }
    })
  }

  unregister(deviceId: string, provider = 'huawei'): PushUnregisterResult {
    const now = this.now()
    return this.store.atomic(() => {
      const active = this.store.db.select().from(schema.pushRegistrations)
        .where(and(
          eq(schema.pushRegistrations.deviceId, deviceId),
          eq(schema.pushRegistrations.provider, provider),
          isNull(schema.pushRegistrations.revokedAt),
        ))
        .all()
      let updatedAt = now
      if (active.length > 0) {
        for (const row of active) {
          this.store.db.update(schema.pushRegistrations)
            .set({ revokedAt: now, updatedAt: now })
            .where(eq(schema.pushRegistrations.id, row.id)).run()
        }
      } else {
        const latest = this.store.db.select().from(schema.pushRegistrations)
          .where(and(eq(schema.pushRegistrations.deviceId, deviceId), eq(schema.pushRegistrations.provider, provider)))
          .orderBy(desc(schema.pushRegistrations.updatedAt), desc(schema.pushRegistrations.createdAt))
          .get()
        if (latest?.revokedAt) updatedAt = latest.revokedAt
      }
      return { ok: true, unregistered: true, updatedAt }
    })
  }

  /** Lifecycle cascade (logout, device removal, refresh replay): revoke every active binding for a device. */
  revokeForDevice(deviceId: string): number {
    const now = this.now()
    const result = this.store.db.update(schema.pushRegistrations)
      .set({ revokedAt: now, updatedAt: now })
      .where(and(eq(schema.pushRegistrations.deviceId, deviceId), isNull(schema.pushRegistrations.revokedAt)))
      .run()
    return result.changes
  }

  activeRegistrationFor(deviceId: string, provider = 'huawei'): RegistrationRow | undefined {
    return this.store.db.select().from(schema.pushRegistrations)
      .where(and(
        eq(schema.pushRegistrations.deviceId, deviceId),
        eq(schema.pushRegistrations.provider, provider),
        isNull(schema.pushRegistrations.revokedAt),
      ))
      .get()
  }

  activeRegistrations(provider = 'huawei'): RegistrationRow[] {
    return this.store.db.select().from(schema.pushRegistrations)
      .where(and(eq(schema.pushRegistrations.provider, provider), isNull(schema.pushRegistrations.revokedAt)))
      .all()
  }

  // ── Deliveries & queries ────────────────────────────────────────────────────

  findDeliveryByKey(idempotencyKey: string): PushDeliveryView | undefined {
    const row = this.store.db.select().from(schema.pushDeliveries)
      .where(eq(schema.pushDeliveries.idempotencyKey, idempotencyKey)).get()
    return row ? toDeliveryView(row) : undefined
  }

  getDelivery(id: string): PushDeliveryView | undefined {
    const row = this.store.db.select().from(schema.pushDeliveries)
      .where(eq(schema.pushDeliveries.id, id)).get()
    return row ? toDeliveryView(row) : undefined
  }

  listDeliveries(query: PushDeliveryQuery = {}): PushDeliveryView[] {
    const requested = query.limit === undefined || !Number.isFinite(query.limit) ? DEFAULT_DELIVERY_LIMIT : Math.floor(query.limit)
    const limit = Math.max(1, Math.min(requested, MAX_DELIVERY_LIMIT))
    const conditions = []
    if (query.deviceId) conditions.push(eq(schema.pushDeliveries.deviceId, query.deviceId))
    if (query.requestId) conditions.push(eq(schema.pushDeliveries.requestId, query.requestId))
    if (query.idempotencyKey) conditions.push(eq(schema.pushDeliveries.idempotencyKey, query.idempotencyKey))
    const where = conditions.length > 0 ? and(...conditions) : sql`1 = 1`
    return this.store.db.select().from(schema.pushDeliveries)
      .where(where)
      .orderBy(desc(schema.pushDeliveries.createdAt), desc(schema.pushDeliveries.id))
      .limit(limit)
      .all()
      .map(toDeliveryView)
  }

  // ── Sending ─────────────────────────────────────────────────────────────────

  /**
   * Queues a production push (idempotent by `idempotencyKey`). Returns undefined when push is not ready or the
   * device has no active registration.
   */
  notify(input: {
    deviceId: string
    idempotencyKey: string
    title: string
    body: string
    ttlSeconds?: number
    provider?: string
  }): PushDeliveryView | undefined {
    if (!this.isReady()) return undefined
    const existing = this.findDeliveryByKey(input.idempotencyKey)
    if (existing) return existing
    const provider = input.provider ?? 'huawei'
    if (!this.activeRegistrationFor(input.deviceId, provider)) return undefined
    const now = this.now()
    const notification: PushNotification = {
      title: sanitizePushText(input.title, [], 80) || '糯糯',
      body: sanitizePushText(input.body, [], 200) || '有一条新的待处理事项',
      testMessage: false,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
    }
    return this.createAndEnqueue(input.deviceId, provider, input.idempotencyKey, false, notification, now, true)
  }

  /**
   * Test trigger: a supplied `idempotencyKey` deduplicates (the existing delivery is returned without another send);
   * a new or omitted key sends again. The first attempt runs synchronously so the caller gets `requestId` right away.
   */
  async triggerTest(deviceId: string, input: {
    idempotencyKey?: string | undefined
    title?: string | undefined
    body?: string | undefined
    testMessage?: boolean | undefined
    ttlSeconds?: number | undefined
  }): Promise<{ delivery: PushDeliveryView; created: boolean } | undefined> {
    const key = input.idempotencyKey?.trim() || `push-test:${newId('pdl')}`
    const existing = this.findDeliveryByKey(key)
    if (existing) return { delivery: existing, created: false }
    if (!this.isReady()) return undefined
    if (!this.activeRegistrationFor(deviceId)) return undefined
    const notification: PushNotification = {
      title: sanitizePushText(input.title, [], 80) || '糯糯',
      body: sanitizePushText(input.body, [], 200) || '这是一条测试通知。',
      testMessage: input.testMessage !== false,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
    }
    const now = this.now()
    const delivery = this.createAndEnqueue(deviceId, 'huawei', key, notification.testMessage === true, notification, now, false)
    if (!delivery) return undefined
    // First attempt synchronously; transient failures are handed to Effects with the 1s/5s/30s schedule.
    const { retryDelayMs } = await this.attemptDelivery(delivery.id, notification)
    if (retryDelayMs !== undefined) {
      this.store.atomic(() => {
        this.effects.enqueue('push.send', key, { deliveryId: delivery.id, notification }, retryDelayMs)
      })
    }
    const current = this.getDelivery(delivery.id)
    return { delivery: current ?? delivery, created: true }
  }

  private createAndEnqueue(
    deviceId: string,
    provider: string,
    idempotencyKey: string,
    testMessage: boolean,
    notification: PushNotification,
    now: number,
    enqueueEffect: boolean,
  ): PushDeliveryView | undefined {
    return this.store.atomic(() => {
      const existing = this.store.db.select().from(schema.pushDeliveries)
        .where(eq(schema.pushDeliveries.idempotencyKey, idempotencyKey)).get()
      if (existing) return toDeliveryView(existing)
      const id = newId('pdl')
      this.store.db.insert(schema.pushDeliveries).values({
        id,
        idempotencyKey,
        deviceId,
        provider,
        status: 'pending',
        code: null,
        requestId: null,
        reasonKey: null,
        attempt: 0,
        testMessage,
        createdAt: now,
        updatedAt: now,
      }).run()
      if (enqueueEffect) this.effects.enqueue('push.send', idempotencyKey, { deliveryId: id, notification })
      const row = this.store.db.select().from(schema.pushDeliveries).where(eq(schema.pushDeliveries.id, id)).get()
      return row ? toDeliveryView(row) : undefined
    })
  }

  /**
   * Runs one send attempt for a delivery. Returns `retryDelayMs` when the failure is transient and another attempt
   * is allowed (up to three retries at 1s/5s/30s); all terminal states are persisted and return `{}`.
   */
  async attemptDelivery(deliveryId: string, notification?: PushNotification): Promise<{ retryDelayMs?: number }> {
    const delivery = this.store.db.select().from(schema.pushDeliveries)
      .where(eq(schema.pushDeliveries.id, deliveryId)).get()
    if (!delivery || delivery.status !== 'pending') return {}
    const now = this.now()
    const registration = this.activeRegistrationFor(delivery.deviceId, delivery.provider)
    if (!registration) {
      this.finishDelivery(delivery.id, {
        status: 'invalidated',
        reasonKey: delivery.reasonKey ?? 'registration_revoked',
        attempt: delivery.attempt,
        updatedAt: now,
      })
      return {}
    }
    const config = this.config
    const client = this.client
    if (!config || !client) {
      this.finishDelivery(delivery.id, { status: 'failed', reasonKey: 'push_not_configured', attempt: delivery.attempt, updatedAt: now })
      return {}
    }
    let token: string
    try {
      token = decryptPushToken(config.tokenAesKey, {
        ciphertext: registration.tokenCiphertext,
        nonce: registration.tokenNonce,
        tag: registration.tokenTag,
      })
    } catch {
      this.finishDelivery(delivery.id, { status: 'failed', reasonKey: 'token_decrypt_failed', attempt: delivery.attempt, updatedAt: now })
      return {}
    }
    const attempt = delivery.attempt + 1
    const result: HuaweiSendResult = await client.send(token, {
      title: notification?.title ?? '糯糯',
      body: notification?.body ?? '有一条新的待处理事项',
      testMessage: delivery.testMessage,
      ...(notification?.ttlSeconds !== undefined ? { ttlSeconds: notification.ttlSeconds } : {}),
    })
    const at = this.now()
    const common = {
      code: result.code ?? null,
      requestId: result.requestId ?? null,
      reasonKey: result.reasonKey,
      attempt,
      updatedAt: at,
    }
    if (result.outcome === 'accepted') {
      this.finishDelivery(delivery.id, { ...common, status: 'accepted' })
      return {}
    }
    if (result.outcome === 'invalid_token') {
      this.store.atomic(() => {
        this.finishDelivery(delivery.id, { ...common, status: 'invalidated' })
        this.store.db.update(schema.pushRegistrations)
          .set({ revokedAt: at, updatedAt: at })
          .where(and(eq(schema.pushRegistrations.id, registration.id), isNull(schema.pushRegistrations.revokedAt)))
          .run()
      })
      return {}
    }
    if (result.outcome === 'permanent') {
      this.finishDelivery(delivery.id, { ...common, status: 'failed' })
      return {}
    }
    // Transient failure: retry only while attempts remain (initial attempt + 3 retries at 1s / 5s / 30s).
    const delay = HUAWEI_PUSH_RETRY_DELAYS_MS[attempt - 1]
    if (delay !== undefined) {
      this.finishDelivery(delivery.id, { ...common, status: 'pending' })
      return { retryDelayMs: delay }
    }
    this.finishDelivery(delivery.id, { ...common, status: 'failed' })
    return {}
  }

  private finishDelivery(id: string, patch: {
    status: PushDeliveryStatus
    code?: string | null
    requestId?: string | null
    reasonKey?: string | null
    attempt: number
    updatedAt: number
  }): void {
    this.store.db.update(schema.pushDeliveries).set(patch).where(eq(schema.pushDeliveries.id, id)).run()
  }

  private requireConfig(): HuaweiPushConfig {
    if (!this.config) throw new Error('Huawei Push is not configured')
    return this.config
  }
}

/** Notice sink: forwards only generic, private-content-free text to registered devices. */
export function pushNoticeSink(push: PushService): NoticeSink {
  return {
    id: 'push',
    deliver(notice) {
      if (!push.isReady()) return
      try {
        const title = '糯糯'
        const body = notice.kind === 'approval' ? '有一条待你确认的事项'
          : notice.kind === 'test' ? '这是一条测试通知。'
          : '有一条新的动态，打开糯糯查看。'
        for (const registration of push.activeRegistrations()) {
          push.notify({
            deviceId: registration.deviceId,
            idempotencyKey: `notice:${notice.id}:${registration.deviceId}`,
            title,
            body,
          })
        }
      } catch (error) {
        console.error('[push] notice sink', error instanceof Error ? error.message : error)
      }
    },
  }
}
