/**
 * Pure state helpers for MemorySheet (`soul.tsx`):
 * - Classifies pending memories into `observing` vs `review_only` (conservatively falling back to `review_only` when an
 *   older daemon omits `pendingGroup`).
 * - Slices collapsed/expanded pending lists.
 * - Protects an active edit draft from being overwritten by background query refetches, and tracks 409 version conflicts
 *   so the user never loses unsaved edits.
 * - Tracks per-item failed manual actions (`confirm` / `reject`) so content stays visible for retry.
 */
import type { MemoryRow } from './api'

export const PENDING_PREVIEW_LIMIT = 5

export interface GroupedMemories {
  active: MemoryRow[]
  observing: MemoryRow[]
  reviewOnly: MemoryRow[]
}

export function groupMemories(rows: readonly MemoryRow[] | undefined): GroupedMemories {
  const active: MemoryRow[] = []
  const observing: MemoryRow[] = []
  const reviewOnly: MemoryRow[] = []
  for (const row of rows ?? []) {
    if (row.status === 'active') {
      active.push(row)
    } else if (row.status === 'pending') {
      if (row.pendingGroup === 'observing') observing.push(row)
      else reviewOnly.push(row)
    }
  }
  return { active, observing, reviewOnly }
}

export function visiblePendingSlice<T>(
  items: readonly T[],
  expanded: boolean,
  limit = PENDING_PREVIEW_LIMIT,
): { shown: T[]; hiddenCount: number } {
  if (expanded || items.length <= limit) {
    return { shown: [...items], hiddenCount: 0 }
  }
  return { shown: items.slice(0, limit), hiddenCount: items.length - limit }
}

export interface MemoryConflictInfo {
  message: string
  latestMarkdown: string
  latestVersion: string | undefined
}

export interface MemoryEditState {
  mode: 'preview' | 'edit'
  draft: string
  baseMarkdown: string
  baseVersion: string | undefined
  latestServerMarkdown: string
  latestServerVersion: string | undefined
  conflict: MemoryConflictInfo | null
}

export function createMemoryEditState(markdown = '', version?: string): MemoryEditState {
  return {
    mode: 'preview',
    draft: markdown,
    baseMarkdown: markdown,
    baseVersion: version,
    latestServerMarkdown: markdown,
    latestServerVersion: version,
    conflict: null,
  }
}

export function enterMemoryEdit(state: MemoryEditState, markdown: string, version?: string): MemoryEditState {
  return {
    ...state,
    mode: 'edit',
    draft: markdown,
    baseMarkdown: markdown,
    baseVersion: version,
    latestServerMarkdown: markdown,
    latestServerVersion: version,
    conflict: null,
  }
}

/**
 * Syncs newly refetched server Markdown. In `edit` mode, `draft`, `baseMarkdown`, and `baseVersion` are strictly
 * preserved so background distillation or SSE invalidations never reset what the user is typing or silently bypass 409 detection.
 */
export function syncServerMarkdown(state: MemoryEditState, serverMarkdown: string, serverVersion?: string): MemoryEditState {
  if (state.mode === 'edit') {
    if (state.latestServerMarkdown === serverMarkdown && state.latestServerVersion === serverVersion) return state
    return {
      ...state,
      latestServerMarkdown: serverMarkdown,
      latestServerVersion: serverVersion,
    }
  }
  if (
    state.baseMarkdown === serverMarkdown &&
    state.baseVersion === serverVersion &&
    state.latestServerMarkdown === serverMarkdown &&
    state.latestServerVersion === serverVersion
  ) {
    return state
  }
  return {
    ...state,
    draft: serverMarkdown,
    baseMarkdown: serverMarkdown,
    baseVersion: serverVersion,
    latestServerMarkdown: serverMarkdown,
    latestServerVersion: serverVersion,
    conflict: null,
  }
}

export function updateMemoryDraft(state: MemoryEditState, draft: string): MemoryEditState {
  return { ...state, draft }
}

export function markMemoryConflict(
  state: MemoryEditState,
  message: string,
  latestMarkdown: string,
  latestVersion?: string,
): MemoryEditState {
  return {
    ...state,
    latestServerMarkdown: latestMarkdown,
    latestServerVersion: latestVersion,
    conflict: {
      message,
      latestMarkdown,
      latestVersion,
    },
  }
}

/** Keeps the user's draft intact while rebasing `baseVersion` onto the newly reviewed server snapshot so Save can proceed. */
export function rebaseDraftOntoLatest(state: MemoryEditState): MemoryEditState {
  const latestMd = state.conflict?.latestMarkdown ?? state.latestServerMarkdown
  const latestVer = state.conflict?.latestVersion ?? state.latestServerVersion
  return {
    ...state,
    baseMarkdown: latestMd,
    baseVersion: latestVer,
    conflict: null,
  }
}

/** Replaces the draft with the latest server Markdown when the user chooses to reload from server. */
export function adoptLatestServerMarkdown(state: MemoryEditState): MemoryEditState {
  const latestMd = state.conflict?.latestMarkdown ?? state.latestServerMarkdown
  const latestVer = state.conflict?.latestVersion ?? state.latestServerVersion
  return {
    ...state,
    draft: latestMd,
    baseMarkdown: latestMd,
    baseVersion: latestVer,
    conflict: null,
  }
}

export function exitMemoryEdit(state: MemoryEditState, serverMarkdown: string, serverVersion?: string): MemoryEditState {
  return createMemoryEditState(serverMarkdown, serverVersion)
}

export function isMemoryDraftDirty(state: MemoryEditState): boolean {
  return state.mode === 'edit' && state.draft !== state.baseMarkdown
}

export interface PendingDecisionFailure {
  action: 'confirm' | 'reject'
  message: string
  isConflict: boolean
}

export function recordDecisionFailure(
  prev: Readonly<Record<string, PendingDecisionFailure>>,
  id: string,
  action: 'confirm' | 'reject',
  message: string,
  status?: number,
): Record<string, PendingDecisionFailure> {
  return {
    ...prev,
    [id]: {
      action,
      message,
      isConflict: status === 409 || status === 404,
    },
  }
}

export function clearDecisionFailure(
  prev: Readonly<Record<string, PendingDecisionFailure>>,
  id: string,
): Record<string, PendingDecisionFailure> {
  if (!(id in prev)) return prev as Record<string, PendingDecisionFailure>
  const next = { ...prev }
  delete next[id]
  return next
}
