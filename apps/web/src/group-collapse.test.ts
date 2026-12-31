import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearGroupSelection,
  clearSelectionState,
  effectiveGroupOpen,
  emptyGroupCollapseState,
  focusReturnTarget,
  getGroupCollapseState,
  groupHeaderAria,
  isGroupOpen,
  resetGroupCollapse,
  setGroupOpen,
  syncGroupSelection,
  syncSelectionState,
  toggleGroup,
  toggleGroupState,
} from './group-collapse'

describe('group-collapse pure state machine', () => {
  it('toggles one group independently without touching other groups or defaults', () => {
    let state = emptyGroupCollapseState
    // Defaults: side open, outside/archived closed.
    expect(isGroupOpen(state, 'threads:side', true)).toBe(true)
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(false)
    expect(isGroupOpen(state, 'threads:archived', false)).toBe(false)

    state = toggleGroupState(state, 'threads:side', true)
    expect(isGroupOpen(state, 'threads:side', true)).toBe(false)
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(false)

    state = toggleGroupState(state, 'threads:outside', false)
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(true)
    expect(isGroupOpen(state, 'threads:side', true)).toBe(false)
    expect(isGroupOpen(state, 'threads:archived', false)).toBe(false)
  })

  it('opens the active item group on deep link, then lets the user collapse it again', () => {
    let state = emptyGroupCollapseState
    // Deep link to a side chat: its group opens.
    state = syncSelectionState(state, 'threads', 'cnv_side_1', 'threads:side')
    expect(isGroupOpen(state, 'threads:side', false)).toBe(true)

    // User manually collapses the group while still viewing that chat.
    state = toggleGroupState(state, 'threads:side', false)
    expect(isGroupOpen(state, 'threads:side', false)).toBe(false)

    // Background refresh / SSE re-render with the same selection does not steal it back.
    const afterRefresh = syncSelectionState(state, 'threads', 'cnv_side_1', 'threads:side')
    expect(afterRefresh).toBe(state)
    expect(isGroupOpen(afterRefresh, 'threads:side', false)).toBe(false)
  })

  it('re-opens the destination group when a new item is selected', () => {
    let state = emptyGroupCollapseState
    state = toggleGroupState(state, 'threads:outside', false) // keep closed
    state = syncSelectionState(state, 'threads', 'cnv_out_1', 'threads:outside')
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(true)

    state = toggleGroupState(state, 'threads:outside', false)
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(false)

    // Selecting a different external chat changes the selection key -> reveals the group again.
    state = syncSelectionState(state, 'threads', 'cnv_out_2', 'threads:outside')
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(true)
  })

  it('clears the domain when leaving a route so returning to the same item locates it again', () => {
    let state = emptyGroupCollapseState
    state = syncSelectionState(state, 'threads', 'cnv_1', 'threads:side')
    state = toggleGroupState(state, 'threads:side', true)
    expect(isGroupOpen(state, 'threads:side', true)).toBe(false)

    // Navigate away (no active chat): selection key clears, manual choice stays recorded.
    state = syncSelectionState(state, 'threads', null, null)
    expect(state.manual['threads:side']).toBe(false)
    expect(state.lastSelection['threads']).toBe('')

    // Coming back to the same chat locates it.
    state = syncSelectionState(state, 'threads', 'cnv_1', 'threads:side')
    expect(isGroupOpen(state, 'threads:side', true)).toBe(true)
  })

  it('keeps manual state across route changes and drawer unmount/remount (module store)', () => {
    resetGroupCollapse()
    toggleGroup('threads:side', true)
    setGroupOpen('settings:models', true)
    // Simulate leaving and remounting: state lives in the module, not in component state.
    expect(getGroupCollapseState().manual['threads:side']).toBe(false)
    expect(getGroupCollapseState().manual['settings:models']).toBe(true)
    resetGroupCollapse()
    expect(getGroupCollapseState()).toEqual(emptyGroupCollapseState)
  })

  it('temporarily expands search matches without writing manual state, then restores on clear', () => {
    let state = emptyGroupCollapseState
    state = toggleGroupState(state, 'threads:side', true) // user closed side
    state = toggleGroupState(state, 'threads:outside', false) // user opened outside

    // Search active: matching group shows expanded, non-matching stays closed.
    expect(effectiveGroupOpen({ state, id: 'threads:side', defaultOpen: true, searchActive: true, hasMatch: true })).toBe(true)
    expect(effectiveGroupOpen({ state, id: 'threads:outside', defaultOpen: false, searchActive: true, hasMatch: false })).toBe(false)
    // Manual state is untouched by the temporary search view.
    expect(state.manual['threads:side']).toBe(false)
    expect(state.manual['threads:outside']).toBe(true)

    // Clearing search restores the pre-search manual choices.
    expect(effectiveGroupOpen({ state, id: 'threads:side', defaultOpen: true, searchActive: false })).toBe(false)
    expect(effectiveGroupOpen({ state, id: 'threads:outside', defaultOpen: false, searchActive: false })).toBe(true)
  })

  it('keeps the newly selected group open after clearing search while restoring the others', () => {
    let state = emptyGroupCollapseState
    state = toggleGroupState(state, 'settings:models', true) // user closed models
    state = toggleGroupState(state, 'settings:apps', false) // user opened apps
    // During search the user jumps to an MCP page in the 连接 group.
    state = syncSelectionState(state, 'settings', 'mcp', 'settings:connect')

    // Clear search: connect stays open because it holds the new selection; manual choices for the rest survive.
    expect(effectiveGroupOpen({ state, id: 'settings:connect', defaultOpen: false, searchActive: false })).toBe(true)
    expect(effectiveGroupOpen({ state, id: 'settings:models', defaultOpen: false, searchActive: false })).toBe(false)
    expect(effectiveGroupOpen({ state, id: 'settings:apps', defaultOpen: false, searchActive: false })).toBe(true)
  })

  it('tracks selections outside any group without changing manual state, and ignores unchanged keys', () => {
    let state = emptyGroupCollapseState
    const outside = syncSelectionState(state, 'threads', 'cnv_main', null)
    expect(outside.manual).toEqual({})
    expect(outside.lastSelection['threads']).toBe('cnv_main\0')

    state = syncSelectionState(outside, 'threads', 'cnv_side', 'threads:side')
    expect(isGroupOpen(state, 'threads:side', false)).toBe(true)
    const again = syncSelectionState(state, 'threads', 'cnv_side', 'threads:side')
    expect(again).toBe(state)
  })

  it('cold deep link waits for list data before consuming the selection, then opens once and respects manual collapse', () => {
    let state = emptyGroupCollapseState
    // Frame 1: the route knows activeId, but the conversation list has not resolved yet -> groupId is undefined.
    state = syncSelectionState(state, 'threads', 'cnv_out_1', undefined)
    expect(state).toBe(emptyGroupCollapseState)
    expect(state.lastSelection['threads']).toBeUndefined()
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(false)

    // Frame 2: data resolved and the active chat belongs to 来自外部.
    state = syncSelectionState(state, 'threads', 'cnv_out_1', 'threads:outside')
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(true)
    expect(state.lastSelection['threads']).toBe('cnv_out_1\0threads:outside')

    // User collapses the group manually.
    state = toggleGroupState(state, 'threads:outside', false)
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(false)

    // Polling / SSE re-render with the same selection and resolved group must not steal it back.
    expect(syncSelectionState(state, 'threads', 'cnv_out_1', 'threads:outside')).toBe(state)
    expect(isGroupOpen(state, 'threads:outside', false)).toBe(false)

    // An unresolved group never advances or overwrites the remembered selection.
    expect(syncSelectionState(state, 'threads', 'cnv_out_2', undefined)).toBe(state)
    expect(state.lastSelection['threads']).toBe('cnv_out_1\0threads:outside')
  })

  it('exposes aria-expanded and focus-return contracts for collapsible group headers', () => {
    const closed = groupHeaderAria(false, 'group-panel-threads-side')
    expect(closed).toEqual({ type: 'button', 'aria-expanded': false, 'aria-controls': 'group-panel-threads-side' })
    const open = groupHeaderAria(true, 'group-panel-threads-side')
    expect(open['aria-expanded']).toBe(true)

    // Focus inside the panel that is about to hide returns to the header button id.
    expect(focusReturnTarget(true, 'group-head-threads-side')).toBe('group-head-threads-side')
    // Focus elsewhere stays where it is.
    expect(focusReturnTarget(false, 'group-head-threads-side')).toBeNull()
  })
})

describe('group-collapse module store', () => {
  beforeEach(() => resetGroupCollapse())

  it('syncs selection through the store and preserves user collapse across repeated syncs', () => {
    syncGroupSelection('settings', 'usage', 'settings:models')
    expect(getGroupCollapseState().manual['settings:models']).toBe(true)

    toggleGroup('settings:models', false)
    expect(getGroupCollapseState().manual['settings:models']).toBe(false)

    // Same selection again (poll / rerender): must not re-open.
    syncGroupSelection('settings', 'usage', 'settings:models')
    expect(getGroupCollapseState().manual['settings:models']).toBe(false)
  })

  it('clears the settings selection on unmount so re-entering the same tab opens its group while manual choices survive', () => {
    // Enter settings on persona (助理 group), collapse 助理 manually, and open 应用 manually.
    syncGroupSelection('settings', 'persona', 'settings:assistant')
    toggleGroup('settings:assistant', true)
    setGroupOpen('settings:apps', true)
    expect(getGroupCollapseState().manual['settings:assistant']).toBe(false)
    expect(getGroupCollapseState().manual['settings:apps']).toBe(true)

    // Leaving settings runs the unmount cleanup: selection cleared, manual map untouched.
    expect(clearSelectionState(getGroupCollapseState(), 'settings')).not.toBe(getGroupCollapseState())
    clearGroupSelection('settings')
    expect(getGroupCollapseState().lastSelection['settings']).toBe('')
    expect(getGroupCollapseState().manual['settings:assistant']).toBe(false)
    expect(getGroupCollapseState().manual['settings:apps']).toBe(true)

    // Re-entering the same tab reveals its group; the other manual choice is preserved.
    syncGroupSelection('settings', 'persona', 'settings:assistant')
    expect(getGroupCollapseState().manual['settings:assistant']).toBe(true)
    expect(getGroupCollapseState().manual['settings:apps']).toBe(true)
  })
})
