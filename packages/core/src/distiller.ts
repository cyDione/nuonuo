/**
 * The memory side path (Grok Bot): after a conversation goes quiet, its new messages are triaged by a cheap model
 * (keep / review / drop), and only what passes is distilled into 0–3 entries with verified owner message citations.
 *
 * - Uncertain owner preferences (`profile` / `project`, 0.5 ≤ confidence < 0.8) enter silent `observing` pending and
 *   auto-promote once corroborated across two independent, non-overlapping owner dialogue batches.
 * - Explicit lasting corrections (`relation: "correct"`) replace active facts of strictly the same `kind` and `scope`
 *   whose version has not drifted; temporary one-off exceptions (`relation: "temporary_exception"`) and ambiguous
 *   conflicts (`relation: "uncertain"`) never overwrite active facts.
 * - Model calls run outside SQLite transactions; snapshot verification, writes, promotions, superseding, and cursor
 *   advancement run inside one synchronous `store.atomic()` transaction.
 */
import { kvGet, kvSet, schema, type Store } from '@nuonuo/db'
import type { ModelHub } from '@nuonuo/models'
import { and, asc, eq, gt, inArray } from 'drizzle-orm'
import { z } from 'zod'
import {
  hasNegationPolarityFlip,
  hasNegationText,
  isHearsayText,
  isHeatedText,
  isTemporaryExceptionText,
  jaccard,
  MEMORY_CLEARED_AT_KEY,
  MEMORY_KINDS,
  REVIEW_AT,
  tokens,
  WRITE_AT,
  type Memory,
  type MemoryEvidence,
  type MemoryTrust,
} from './memory'
import { generateStructured } from './structured'

export const DISTILL_RELATIONS = ['new', 'support', 'correct', 'temporary_exception', 'uncertain'] as const
export type DistillRelation = (typeof DISTILL_RELATIONS)[number]

const TRIAGE_PROMPT = `You decide whether a stretch of conversation between the owner and their assistant contains anything worth keeping in long-term memory.
Worth keeping: lasting facts or preferences the owner states about themselves, their work or how they want things done (including mild or repeated signals that corroborate an earlier preference, or explicit updates to an earlier preference); decisions and conventions of a project; events that matter for the coming weeks (a trip, a deadline); lessons the assistant verified.
Not worth keeping: small talk, one-off requests ("只有今天…", "这次先…"), the content of results, assistant restatements without the owner saying so, or anything only other people claimed.
Answer keep (clearly stated lasting fact/correction), review (possible preference worth observing or corroborating), or drop, with your confidence 0..1 that something here deserves memory.`

const DISTILL_PROMPT = `Distil 0–3 long-term memory entries from the conversation below. Each entry: one short, self-contained sentence in the owner's language (Chinese by default), written as a fact ("主人…" / "项目…"), with:
- relation:
  - "new": a new fact or preference not yet covered by Existing active entries or Observing candidates.
  - "support": the owner's own words in THIS conversation batch independently express or confirm an entry in Observing candidates (set candidate_id to that mem_… id; different wording/paraphrase counts, assistant restatement does NOT).
  - "correct": the owner explicitly changed a lasting habit or fact ("以后都改用…", "不再…") that replaces an entry in Existing active entries (set replaces / candidate_id to that mem_… id).
  - "temporary_exception": a one-off override for today or this task only ("只有今天先…", "这次先…"); it applies only once and must NOT overwrite long-term memory.
  - "uncertain": ambiguous or unclear conflict with an Existing active entry; keep the original active entry untouched.
- kind: profile (lasting facts/preferences of the owner) | project (a convention or decision of this conversation's project) | episodic (something happening or decided that matters for a while) | lesson (how to do the job better, verified)
- confidence 0..1: how sure you are that the owner holds this as a lasting fact/preference. Plainly stated lasting rule → ≥ 0.85; mild/implicit preference → 0.55..0.78. Sweeping vows blurted out in anger or distress ("我不干了", "再也不用 X 了") are venting: skip or give confidence ≤ 0.7.
- message_ids: ids (msg_…) of the owner's messages in this conversation that express this entry (never cite assistant messages).
- quote: short exact snippet from the owner's message proving the owner said it.
- hearsay: true when the message merely quotes or relays what someone else, an email, or an external source claimed about the owner.
- ttl_days: integer 1..365 for episodic entries.
- replaces: ids of Existing active entries that an explicit "correct" entry replaces.
Do not repeat Existing active entries. Never include secrets. Statements by other people or assistant echoes are not facts about the owner.`

const TRIAGE_FIELDS = `- decision: one of "keep", "review", "drop"
- confidence: number from 0 to 1`

const DISTILL_FIELDS = `- entries: array of 0 to 3 objects, each with
  - relation: one of "new", "support", "correct", "temporary_exception", "uncertain" (default "new")
  - text: string, the entry itself (one sentence)
  - kind: one of "profile", "project", "episodic", "lesson"
  - confidence: number from 0 to 1
  - candidate_id: optional mem_… id from Observing candidates (for "support") or Existing active entries (for "correct"/"temporary_exception"/"uncertain")
  - replaces: optional array of Existing active entry ids this explicit correction replaces
  - message_ids: optional array of owner msg_… ids from this conversation supporting this entry
  - quote: optional verbatim snippet from the owner's message
  - hearsay: optional boolean, true if relaying another person's or email's claim
  - ttl_days: integer 1..365, only for episodic entries (omit otherwise)
Nothing worth keeping → {"entries": []}`

const Triage = z.object({ decision: z.enum(['keep', 'review', 'drop']), confidence: z.number().min(0).max(1) })
const Distilled = z.object({
  entries: z.array(z.object({
    relation: z.enum(DISTILL_RELATIONS).optional(),
    text: z.string().min(2).max(300),
    kind: z.enum(MEMORY_KINDS),
    confidence: z.number().min(0).max(1),
    candidate_id: z.string().max(80).optional(),
    ttl_days: z.number().int().min(1).max(365).optional(),
    replaces: z.array(z.string()).max(5).optional(),
    message_ids: z.array(z.string()).max(10).optional(),
    quote: z.string().max(300).optional(),
    hearsay: z.boolean().optional(),
  })).max(3),
})

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
const compact = (s: string) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')

function readClearedCutoff(store: Store): { at: number; maxMsgAt: number } {
  const raw = kvGet<number | { at?: number; maxMsgAt?: number }>(store, MEMORY_CLEARED_AT_KEY)
  if (typeof raw === 'number') return { at: raw, maxMsgAt: raw }
  return { at: raw?.at ?? 0, maxMsgAt: raw?.maxMsgAt ?? 0 }
}

function quoteMatchesMessages(quote: string, contents: readonly string[]): boolean {
  const q = norm(quote).toLowerCase()
  if (!q) return false
  if (contents.some(c => norm(c).toLowerCase().includes(q))) return true
  const cq = compact(quote)
  if (cq.length < 3) return false
  return contents.some(c => compact(c).includes(cq))
}

export class Distiller {
  constructor(
    private store: Store,
    private hub: ModelHub,
    private memory: Memory,
    private scopeOf: (conversationId: string) => string | undefined,
    private isHeated?: (fromMs: number, toMs: number) => boolean,
  ) {}

  private role(preferred: 'filter' | 'summarizer') { return this.hub.resolve(preferred) ? preferred : 'router' }

  /** Distils the messages a conversation received since the last run. Returns what was added or promoted. */
  async distill(conversationId: string): Promise<{ triage: string; added: { id: string; status: string }[] }> {
    const cursorKey = `memory:cursor:${conversationId}`
    const since = kvGet<number>(this.store, cursorKey) ?? 0
    const rows = this.store.db.select().from(schema.messages)
      .where(and(eq(schema.messages.conversationId, conversationId), gt(schema.messages.createdAt, since))).orderBy(asc(schema.messages.createdAt)).all()
      .filter(m => (m.role === 'user' || m.role === 'assistant') && !(m.meta as { recalled?: boolean }).recalled)
    if (!rows.length) return { triage: 'empty', added: [] }
    const last = rows.at(-1)!.createdAt

    const clearedBefore = readClearedCutoff(this.store)
    if (clearedBefore.maxMsgAt >= last) {
      kvSet(this.store, cursorKey, last)
      return { triage: 'cleared', added: [] }
    }
    const preTombstoneIds = new Set(
      this.store.db.select({ id: schema.memories.id }).from(schema.memories)
        .where(inArray(schema.memories.status, ['rejected', 'deleted'])).all().map(r => r.id),
    )

    const owner = (m: typeof rows[number]) => {
      if (m.role !== 'user') return false
      const meta = m.meta as { source?: string; actor?: string }
      return (meta.source ?? 'webchat') === 'webchat' && (!meta.actor || meta.actor === 'owner')
    }
    const ownerRows = rows.filter(owner)
    if (!ownerRows.length) { kvSet(this.store, cursorKey, last); return { triage: 'no-owner-words', added: [] } }

    const transcript = rows.map(m =>
      `[${m.id}] ${owner(m) ? 'owner' : m.role === 'assistant' ? 'assistant' : `${(m.meta as { actor?: string }).actor ?? 'someone'} (not the owner)`}: ${m.content.replace(/\s+/g, ' ').slice(0, 800)}`,
    ).join('\n').slice(-8_000)

    const triage = await generateStructured(this.hub, this.role('filter'), {
      system: TRIAGE_PROMPT,
      prompt: transcript,
      schema: Triage,
      fields: TRIAGE_FIELDS,
      example: { decision: 'drop', confidence: 0.2 },
      ref: conversationId,
      intent: 'triage',
      maxOutputTokens: 1_024,
    })
    if (triage.decision === 'drop' || triage.confidence < 0.3) {
      kvSet(this.store, cursorKey, last)
      return { triage: triage.decision, added: [] }
    }

    const scope = this.scopeOf(conversationId)
    const trust: MemoryTrust = rows.every(m => m.role === 'assistant' || owner(m)) ? 'user' : 'external'
    const heated = Boolean(this.isHeated?.(ownerRows[0]!.createdAt, last)) || ownerRows.some(m => isHeatedText(m.content))

    const existing = (await this.memory.recall(transcript, { scope, k: 12 }))
      .filter(m => m.kind !== 'project' || (Boolean(scope) && m.scope === scope))
    const observing = trust === 'user' && !heated
      ? await this.memory.observingCandidates(transcript, { scope, k: 8 })
      : []

    const activeSnapshot = new Map(existing.map(m => [m.id, m]))
    const observingSnapshot = new Map(observing.map(m => [m.id, m]))

    const promptSections = [
      `Existing active entries:\n${existing.map(m => `- [${m.id} ${m.kind}] ${m.text}`).join('\n') || '（无）'}`,
      ...(observing.length
        ? [`Observing candidates (unconfirmed earlier signals in this exact scope):\n${observing.map(m => `- [${m.id} ${m.kind}] ${m.text}`).join('\n')}`]
        : []),
      `Conversation${scope ? ` (project ${this.memory.scopeName(scope)})` : ''}:\n${transcript}`,
    ]

    const output = await generateStructured(this.hub, this.role('summarizer'), {
      system: DISTILL_PROMPT,
      ref: conversationId,
      intent: 'distill',
      maxOutputTokens: 4_096,
      prompt: promptSections.join('\n\n'),
      schema: Distilled,
      fields: DISTILL_FIELDS,
      example: { entries: [{ relation: 'new', text: '主人习惯用中文交流，回复要简洁', kind: 'profile', confidence: 0.9, message_ids: [ownerRows[0]!.id], quote: ownerRows[0]!.content.slice(0, 24) }] },
    })

    const ownerById = new Map(ownerRows.map(m => [m.id, m]))
    const batchOwnerMsgIds = ownerRows.map(m => m.id)
    const batchTriggerIds = ownerRows.map(m => m.triggerId).filter((id): id is string => Boolean(id))
    const batchId = `distill:${conversationId}:${ownerRows[0]!.id}:${ownerRows.at(-1)!.id}`
    const assistantContents = rows.filter(m => m.role === 'assistant').map(m => m.content)
    const assistantTokens = tokens(assistantContents.join('\n'))

    return this.store.atomic(() => {
      // Idempotency & race guards: re-verify cursor and bulk-clear watermark inside the synchronous commit transaction.
      const currentSince = kvGet<number>(this.store, cursorKey) ?? 0
      if (currentSince >= last) return { triage: triage.decision, added: [] }
      const clearedNow = readClearedCutoff(this.store)
      if (clearedNow.at !== clearedBefore.at || clearedNow.maxMsgAt >= last) {
        kvSet(this.store, cursorKey, last)
        return { triage: triage.decision, added: [] }
      }

      // Entries rejected or deleted mid-flight OR during the post-message debounce window must never be resurrected.
      const allTombstones = this.store.db.select({
        id: schema.memories.id,
        kind: schema.memories.kind,
        scope: schema.memories.scope,
        text: schema.memories.text,
        sourceRefs: schema.memories.sourceRefs,
        evidence: schema.memories.evidence,
        createdAt: schema.memories.createdAt,
        updatedAt: schema.memories.updatedAt,
      }).from(schema.memories)
        .where(inArray(schema.memories.status, ['rejected', 'deleted']))
        .all()

      const corroboratedInBatch = new Set<string>()
      const added: { id: string; status: string }[] = []

      for (const e of output.entries) {
        const kind = e.kind === 'project' && !scope ? 'profile' : e.kind
        const entryScope = kind === 'project' ? scope : undefined
        const singleConfidence = triage.decision === 'review' ? Math.min(e.confidence, 0.79) : e.confidence
        if (singleConfidence < REVIEW_AT) continue

        // 1. Validate real owner message citations from THIS batch (assistant/external/outside IDs are rejected).
        let citedOwnerRows = ownerRows
        if (e.message_ids && e.message_ids.length > 0) {
          citedOwnerRows = e.message_ids.map(id => ownerById.get(id)).filter((m): m is typeof ownerRows[number] => Boolean(m))
          if (!citedOwnerRows.length) continue
        }
        const citedContents = citedOwnerRows.map(m => m.content)
        const quoteMatchedOwner = e.quote ? quoteMatchesMessages(e.quote, citedContents) : false
        if (e.quote && !quoteMatchedOwner) continue

        // 2. Deterministic anti-assistant-echo guard even when `quote` is omitted.
        const ownerCombined = norm(citedContents.join('\n'))
        if (!ownerCombined || (ownerCombined.length < 3 && !quoteMatchedOwner)) continue
        const entryTokens = tokens(e.text)
        const ownerTok = tokens(ownerCombined)
        let ownerOverlap = 0
        for (const t of entryTokens) if (ownerTok.has(t)) ownerOverlap++
        let assistantOverlap = 0
        for (const t of entryTokens) if (assistantTokens.has(t)) assistantOverlap++
        if (!quoteMatchedOwner && ownerOverlap === 0 && assistantOverlap >= 2) continue

        // 3. Temporary one-off exceptions apply only to the current turn and never write or overwrite long-term memory.
        const evidenceText = e.quote ? `${e.quote}\n${ownerCombined}` : ownerCombined
        if (e.relation === 'temporary_exception' || isTemporaryExceptionText(evidenceText)) continue

        // 4. Hearsay / third-party attribution is isolated as external (`review_only`), never auto-promoted.
        const hearsay = Boolean(e.hearsay) || isHearsayText(evidenceText)
        const entryTrust: MemoryTrust = hearsay ? 'external' : trust

        // 5. Never resurrect a memory the user rejected or deleted mid-flight or after these messages were sent.
        const citedMaxAt = Math.max(...citedOwnerRows.map(m => m.createdAt))
        const citedRefSet = new Set([
          ...citedOwnerRows.map(m => m.id),
          ...citedOwnerRows.map(m => m.triggerId).filter((id): id is string => Boolean(id)),
        ])
        const normText = norm(e.text)
        const tombstoned = allTombstones.some(t => {
          const refsBatch =
            (t.sourceRefs ?? []).some(ref => citedRefSet.has(ref)) ||
            (t.evidence ?? []).some(ev => ev.messageIds.some(id => citedRefSet.has(id)) || ev.triggerIds.some(id => citedRefSet.has(id)))
          const postMessageDeletion = t.createdAt <= citedMaxAt && citedMaxAt <= t.updatedAt
          const midFlightDeletion = !preTombstoneIds.has(t.id)
          if (!refsBatch && !postMessageDeletion && !midFlightDeletion) return false
          return (
            t.kind === kind &&
            (t.scope ?? null) === (entryScope ?? null) &&
            (norm(t.text) === normText || jaccard(tokens(t.text), entryTokens) >= 0.75)
          )
        })
        if (tombstoned) continue

        const obsTarget = e.candidate_id ? observingSnapshot.get(e.candidate_id) : undefined
        const rawActiveTargetIds = [
          ...new Set([
            ...(e.replaces ?? []),
            ...(e.candidate_id && !obsTarget ? [e.candidate_id] : []),
          ]),
        ]
        const activeTargets = rawActiveTargetIds.filter(id => {
          const snap = activeSnapshot.get(id)
          if (!snap) return false
          // Do not overwrite an entry the owner manually edited after these messages were sent.
          if (snap.createdBy === 'owner' && snap.createdAt <= citedMaxAt && citedMaxAt < snap.updatedAt) return false
          return true
        })

        const relation: DistillRelation =
          e.relation ??
          (obsTarget ? 'support' : rawActiveTargetIds.length > 0 ? 'correct' : 'new')

        // 6. Ambiguous conflicts preserve existing active memories without overwriting them.
        if (relation === 'uncertain') continue

        // 7. Corroborate an `observing` candidate (same kind + exact same scope + clean calm owner batch + no negation flip, max once per batch).
        if (relation === 'support') {
          if (entryTrust !== 'user' || heated || !obsTarget) continue
          if (obsTarget.kind !== kind || (obsTarget.scope ?? null) !== (entryScope ?? null)) continue
          if (obsTarget.createdBy === 'owner' && obsTarget.createdAt <= citedMaxAt && citedMaxAt < obsTarget.updatedAt) continue
          if (hasNegationPolarityFlip(obsTarget.text, e.text)) continue
          if (e.quote && !hasNegationText(obsTarget.text) && hasNegationText(e.quote)) continue
          // Also protect against assistant echoing the candidate's own words when the owner said nothing related.
          const candTokens = tokens(obsTarget.text)
          let candOwnerOverlap = 0
          for (const t of candTokens) if (ownerTok.has(t)) candOwnerOverlap++
          let candAssistantOverlap = 0
          for (const t of candTokens) if (assistantTokens.has(t)) candAssistantOverlap++
          if (!quoteMatchedOwner && ownerOverlap === 0 && candOwnerOverlap === 0 && candAssistantOverlap >= 2) continue

          if (corroboratedInBatch.has(obsTarget.id)) continue
          corroboratedInBatch.add(obsTarget.id)
          const ev: MemoryEvidence = {
            batchId,
            conversationId,
            messageIds: citedOwnerRows.map(m => m.id),
            triggerIds: batchTriggerIds,
            confidence: singleConfidence,
            at: this.memory.currentTime(),
          }
          const res = this.memory.corroborate(obsTarget.id, {
            evidence: ev,
            batchOwnerMsgIds,
            batchTriggerIds,
            expectedUpdatedAt: obsTarget.updatedAt,
            refinedText: e.text,
          })
          if (res.status !== 'skipped') added.push({ id: res.id, status: res.status })
          continue
        }

        // 8. Explicit lasting correction of active memory(s).
        if (rawActiveTargetIds.length > 0) {
          if (entryTrust === 'user' && !heated) {
            // Uncertain observations (< 0.8) or invisible/stale replacement targets must never overwrite or duplicate active facts.
            if (singleConfidence < WRITE_AT || !activeTargets.length) continue
            const expectedMap = new Map(activeTargets.map(id => [id, activeSnapshot.get(id)!.updatedAt]))
            const res = this.memory.correctActive({
              kind,
              scope: entryScope,
              text: e.text,
              targetIds: activeTargets,
              expectedUpdatedAt: expectedMap,
              confidence: singleConfidence,
              sources: citedOwnerRows.map(m => m.id).slice(-5),
              createdBy: 'distiller',
            })
            if ((res.status === 'active' || res.status === 'exists') && res.id) {
              added.push({ id: res.id, status: res.status })
            }
            continue
          }
          // External or heated turns cannot overwrite active facts directly; queue in `review_only` pending for manual decision.
          try {
            const r = this.memory.add({
              kind,
              text: e.text,
              scope: entryScope,
              trust: entryTrust,
              confidence: singleConfidence,
              heated,
              hearsay,
              sources: citedOwnerRows.map(m => m.id).slice(-5),
              createdBy: 'distiller',
              ttlDays: e.ttl_days,
              supersedes: activeTargets,
            })
            if (r.status !== 'dropped') added.push({ id: r.id, status: r.status })
          } catch { /* secret or invalid text: skip */ }
          continue
        }

        // If `relation === 'correct'` targeted an `observing` candidate (`obsTarget`) instead of an active entry:
        // - High-confidence explicit rule (>= 0.8) falls through to save as active and retires the contradicted `obsTarget`.
        // - Low-confidence observation (< 0.8) contradicting `obsTarget` does NOT corroborate `obsTarget`; records as its own new observation.

        // 9. New entry (`active` if trusted calm >= 0.8, silent `observing` if calm owner profile/project 0.5..0.79, else `review_only`).
        const effectiveConf = singleConfidence
        const ev: MemoryEvidence | undefined =
          entryTrust === 'user' && !heated && effectiveConf < WRITE_AT && (kind === 'profile' || kind === 'project')
            ? {
                batchId,
                conversationId,
                messageIds: citedOwnerRows.map(m => m.id),
                triggerIds: batchTriggerIds,
                confidence: effectiveConf,
                at: this.memory.currentTime(),
              }
            : undefined
        try {
          const r = this.memory.add({
            kind,
            text: e.text,
            scope: entryScope,
            trust: entryTrust,
            confidence: effectiveConf,
            heated,
            hearsay,
            ...(ev ? { evidence: ev, batchOwnerMsgIds, batchTriggerIds } : {}),
            sources: citedOwnerRows.map(m => m.id).slice(-5),
            createdBy: 'distiller',
            ttlDays: e.ttl_days,
          })
          if (r.status !== 'dropped') {
            if (ev) corroboratedInBatch.add(r.id)
            if (
              relation === 'correct' &&
              obsTarget &&
              r.status === 'active' &&
              obsTarget.kind === kind &&
              (obsTarget.scope ?? null) === (entryScope ?? null)
            ) {
              this.store.db.update(schema.memories)
                .set({ status: 'superseded', supersededBy: r.id, updatedAt: this.memory.currentTime() })
                .where(and(eq(schema.memories.id, obsTarget.id), eq(schema.memories.status, 'pending'))).run()
            }
            added.push({ id: r.id, status: r.status })
          }
        } catch { /* secret or invalid text: skip */ }
      }

      kvSet(this.store, cursorKey, last)
      return { triage: triage.decision, added }
    })
  }
}
