import { describe, expect, it } from 'vitest'
import type { MemoryRow } from './api'
import {
  adoptLatestServerMarkdown,
  clearDecisionFailure,
  createMemoryEditState,
  enterMemoryEdit,
  exitMemoryEdit,
  groupMemories,
  isMemoryDraftDirty,
  markMemoryConflict,
  rebaseDraftOntoLatest,
  recordDecisionFailure,
  syncServerMarkdown,
  updateMemoryDraft,
  visiblePendingSlice,
} from './memory-state'

describe('memory-state helpers', () => {
  it('groups active, observing, and review_only entries, conservatively placing legacy rows without pendingGroup into reviewOnly', () => {
    const rows: MemoryRow[] = [
      { id: 'm1', kind: 'profile', text: '住在上海', status: 'active', pendingGroup: null },
      { id: 'm2', kind: 'profile', text: '周报先看结论', status: 'pending', pendingGroup: 'observing', pendingReason: 'observing' },
      { id: 'm3', kind: 'profile', text: '邮件提到的习惯', status: 'pending', pendingGroup: 'review_only', pendingReason: 'external' },
      // Older daemon omitting `pendingGroup` -> conservatively placed in reviewOnly
      { id: 'm4', kind: 'profile', text: '旧服务端待确认项', status: 'pending' },
      { id: 'm5', kind: 'profile', text: '已忽略项', status: 'rejected' },
    ]
    const grouped = groupMemories(rows)
    expect(grouped.active.map(m => m.id)).toEqual(['m1'])
    expect(grouped.observing.map(m => m.id)).toEqual(['m2'])
    expect(grouped.reviewOnly.map(m => m.id)).toEqual(['m3', 'm4'])
  })

  it('caps collapsed pending preview at 5 items and reveals all when expanded', () => {
    const items = [1, 2, 3, 4, 5, 6, 7]
    expect(visiblePendingSlice(items, false)).toEqual({ shown: [1, 2, 3, 4, 5], hiddenCount: 2 })
    expect(visiblePendingSlice(items, true)).toEqual({ shown: [1, 2, 3, 4, 5, 6, 7], hiddenCount: 0 })
  })

  it('preserves user draft and original baseVersion across background refetches and recovers cleanly from 409 conflict', () => {
    let state = createMemoryEditState('## 关于你\n- 住在上海\n', 'v1')
    state = enterMemoryEdit(state, '## 关于你\n- 住在上海\n', 'v1')
    state = updateMemoryDraft(state, '## 关于你\n- 住在上海\n- 喜欢黑咖啡\n')
    expect(isMemoryDraftDirty(state)).toBe(true)

    // Background distillation updates active memories to v2 while user is typing
    state = syncServerMarkdown(state, '## 关于你\n- 住在上海\n- 周报先看结论\n', 'v2')
    expect(state.draft).toBe('## 关于你\n- 住在上海\n- 喜欢黑咖啡\n')
    expect(state.baseVersion).toBe('v1')
    expect(state.latestServerVersion).toBe('v2')

    // First save hits 409 -> draft stays intact and conflict shows latest v2 markdown
    state = markMemoryConflict(state, '编辑期间记忆有更新', '## 关于你\n- 住在上海\n- 周报先看结论\n', 'v2')
    expect(state.draft).toBe('## 关于你\n- 住在上海\n- 喜欢黑咖啡\n')
    expect(state.conflict).toMatchObject({ latestVersion: 'v2' })

    // Option A: user merges or confirms keeping their draft -> rebases onto v2 without losing draft
    const rebased = rebaseDraftOntoLatest(state)
    expect(rebased.draft).toBe('## 关于你\n- 住在上海\n- 喜欢黑咖啡\n')
    expect(rebased.baseVersion).toBe('v2')
    expect(rebased.conflict).toBeNull()

    // Option B: user adopts latest server markdown -> resets draft cleanly to v2
    const adopted = adoptLatestServerMarkdown(state)
    expect(adopted.draft).toBe('## 关于你\n- 住在上海\n- 周报先看结论\n')
    expect(adopted.baseVersion).toBe('v2')
    expect(adopted.conflict).toBeNull()
    expect(isMemoryDraftDirty(adopted)).toBe(false)

    // Exiting edit returns to preview synced with server
    const preview = exitMemoryEdit(rebased, '## 关于你\n- 住在上海\n- 喜欢黑咖啡\n', 'v3')
    expect(preview.mode).toBe('preview')
    expect(preview.baseVersion).toBe('v3')
  })

  it('retains failed manual item decisions for retry and marks 409/404 as stale conflicts', () => {
    let errors = recordDecisionFailure({}, 'mem_1', 'confirm', '网络超时', 503)
    expect(errors.mem_1).toEqual({ action: 'confirm', message: '网络超时', isConflict: false })

    errors = recordDecisionFailure(errors, 'mem_2', 'reject', '状态已变化', 409)
    expect(errors.mem_2).toEqual({ action: 'reject', message: '状态已变化', isConflict: true })

    errors = clearDecisionFailure(errors, 'mem_1')
    expect(errors.mem_1).toBeUndefined()
    expect(errors.mem_2).toBeDefined()
  })
})
