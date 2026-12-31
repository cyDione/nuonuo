/**
 * Per-window collapse state for navigational groups (left threads, right activity, settings groups).
 *
 * The store is intentionally memory-only: it lives for the lifetime of the window, survives route changes and
 * drawer/sidebar remounts, and never writes localStorage, client prefs or the API. Pane width/open state
 * (`sa-panes-v15` / `shell.tsx`) is completely separate and untouched by these helpers.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'

export interface GroupCollapseState {
  /** Explicit manual choices made by the user in this window: group id -> open. */
  manual: Readonly<Record<string, boolean>>
  /** Last selection key per domain, so a deep link opens its group once and the user may collapse it again. */
  lastSelection: Readonly<Record<string, string>>
}

export const emptyGroupCollapseState: GroupCollapseState = Object.freeze({ manual: {}, lastSelection: {} })

export function isGroupOpen(state: GroupCollapseState, id: string, defaultOpen: boolean): boolean {
  return state.manual[id] ?? defaultOpen
}

/** Toggle one group only; other groups, pane width and pane open/closed state are unaffected. */
export function toggleGroupState(state: GroupCollapseState, id: string, defaultOpen: boolean): GroupCollapseState {
  const next = !isGroupOpen(state, id, defaultOpen)
  return { ...state, manual: { ...state.manual, [id]: next } }
}

export function setGroupOpenState(state: GroupCollapseState, id: string, open: boolean): GroupCollapseState {
  if (state.manual[id] === open) return state
  return { ...state, manual: { ...state.manual, [id]: open } }
}

/**
 * Reveal the group of a newly selected item. Runs once per selection key: background polling/SSE that re-renders
 * the same selection does not re-open a group the user collapsed. Passing an empty selection clears the domain so
 * returning to the same item later locates it again.
 */
export function syncSelectionState(
  state: GroupCollapseState,
  domain: string,
  selectionKey: string | null | undefined,
  groupId: string | null | undefined,
): GroupCollapseState {
  const key = selectionKey ?? ''
  const prev = state.lastSelection[domain] ?? ''
  if (!key) {
    if (!prev) return state
    return { ...state, lastSelection: { ...state.lastSelection, [domain]: '' } }
  }
  // `undefined` means the list data has not resolved yet: keep the selection unconsumed so the next frame (once
  // the item's group is known) can still open it. `null` means resolved to no collapsible group.
  if (groupId === undefined) return state
  const token = groupId === null ? `${key}\0` : `${key}\0${groupId}`
  if (prev === token) return state
  // A selection outside any collapsible group (main chat, unrelated list) still advances the token so moving back
  // into a group later counts as a new selection, but it does not change any group's open state.
  if (groupId === null) return { ...state, lastSelection: { ...state.lastSelection, [domain]: token } }
  return {
    manual: { ...state.manual, [groupId]: true },
    lastSelection: { ...state.lastSelection, [domain]: token },
  }
}

/** Clears the remembered selection for one domain while keeping every manual group choice. */
export function clearSelectionState(state: GroupCollapseState, domain: string): GroupCollapseState {
  if (!state.lastSelection[domain]) return state
  return { ...state, lastSelection: { ...state.lastSelection, [domain]: '' } }
}

export interface EffectiveGroupOpenOptions {
  state: GroupCollapseState
  id: string
  defaultOpen: boolean
  /** While a search is active the expanded view is temporary and never written back to manual state. */
  searchActive?: boolean
  /** Whether the group has any search match (only used when searchActive is true). */
  hasMatch?: boolean
}

export function effectiveGroupOpen({ state, id, defaultOpen, searchActive, hasMatch }: EffectiveGroupOpenOptions): boolean {
  if (searchActive) return Boolean(hasMatch)
  return isGroupOpen(state, id, defaultOpen)
}

/** Shared contract for a group header button: it reports its expanded state and controls its panel. */
export function groupHeaderAria(open: boolean, panelId: string) {
  return { type: 'button' as const, 'aria-expanded': open, 'aria-controls': panelId }
}

/** When a group is about to collapse, focus inside its panel returns to the header button. */
export function focusReturnTarget(activeInsidePanel: boolean, headId: string): string | null {
  return activeInsidePanel ? headId : null
}

// ── In-memory module store (useSyncExternalStore) ───────────────────────────

let state: GroupCollapseState = emptyGroupCollapseState
const listeners = new Set<() => void>()

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const getSnapshot = () => state

function commit(next: GroupCollapseState) {
  if (next === state) return
  state = next
  for (const listener of listeners) listener()
}

export function getGroupCollapseState(): GroupCollapseState {
  return state
}

export function toggleGroup(id: string, defaultOpen: boolean) {
  commit(toggleGroupState(state, id, defaultOpen))
}

export function setGroupOpen(id: string, open: boolean) {
  commit(setGroupOpenState(state, id, open))
}

export function syncGroupSelection(domain: string, selectionKey: string | null | undefined, groupId: string | null | undefined) {
  commit(syncSelectionState(state, domain, selectionKey, groupId))
}

export function clearGroupSelection(domain: string) {
  commit(clearSelectionState(state, domain))
}

/** Test helper: clears this window's remembered choices. */
export function resetGroupCollapse() {
  commit(emptyGroupCollapseState)
}

export function useGroupCollapseState(): GroupCollapseState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useGroupOpen(id: string, defaultOpen: boolean, opts?: { searchActive?: boolean; hasMatch?: boolean }): boolean {
  const snapshot = useGroupCollapseState()
  return effectiveGroupOpen({
    state: snapshot,
    id,
    defaultOpen,
    ...(opts?.searchActive !== undefined ? { searchActive: opts.searchActive } : {}),
    ...(opts?.hasMatch !== undefined ? { hasMatch: opts.hasMatch } : {}),
  })
}

/** Call from a list/sidebar component: opens the active item's group whenever the selected item changes. */
export function useGroupSelection(
  domain: string,
  selectionKey: string | null | undefined,
  groupId: string | null | undefined,
  opts?: { clearOnUnmount?: boolean },
) {
  const key = selectionKey ?? ''
  const clearOnUnmount = Boolean(opts?.clearOnUnmount)
  useEffect(() => {
    syncGroupSelection(domain, key, groupId)
    if (!clearOnUnmount) return undefined
    return () => { clearGroupSelection(domain) }
  }, [domain, key, groupId, clearOnUnmount])
}

export interface CollapsibleGroup {
  open: boolean
  toggle(): void
  headerProps: { id: string; type: 'button'; 'aria-expanded': boolean; 'aria-controls': string }
  panelId: string
  headId: string
}

export function useCollapsibleGroup(
  id: string,
  defaultOpen: boolean,
  opts?: { searchActive?: boolean; hasMatch?: boolean },
): CollapsibleGroup {
  const open = useGroupOpen(id, defaultOpen, opts)
  const searchActive = Boolean(opts?.searchActive)
  const toggle = useCallback(() => {
    if (searchActive) return
    toggleGroup(id, defaultOpen)
  }, [id, defaultOpen, searchActive])
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, '-')
  const panelId = `group-panel-${safe}`
  const headId = `group-head-${safe}`
  const headerProps = useMemo(() => ({ id: headId, ...groupHeaderAria(open, panelId) }), [headId, panelId, open])
  return { open, toggle, headerProps, panelId, headId }
}

/** Moves focus back to the group header when the element that is about to be hidden still holds focus. */
export function returnFocusIfInside(panel: HTMLElement | null, head: HTMLElement | null): boolean {
  if (!panel || !head) return false
  const active = typeof document !== 'undefined' ? document.activeElement : null
  if (active && panel.contains(active)) {
    head.focus()
    return true
  }
  return false
}
