import { describe, expect, it } from 'vitest'
import {
  applyResizePaneWidth,
  applyTogglePane,
  applyViewportResize,
  canFitBothPanes,
  clampDockedWidth,
  createInitialPaneState,
  DOCK_BREAKPOINT,
  MIN_CHAT_STAGE,
  MOBILE_BREAKPOINT,
  PANE_LIMITS,
  RAIL_OFFSET,
  RESIZER_WIDTH,
  serializePanePrefs,
} from './layout-responsive'

describe('layout-responsive constants and budget helpers', () => {
  it('exports expected breakpoints, layout constants, and pane limits', () => {
    expect(MOBILE_BREAKPOINT).toBe(768)
    expect(DOCK_BREAKPOINT).toBe(1280)
    expect(RAIL_OFFSET).toBe(88)
    expect(RESIZER_WIDTH).toBe(8)
    expect(MIN_CHAT_STAGE).toBe(640)
    expect(PANE_LIMITS).toEqual({
      left: { min: 240, max: 360, initial: 280 },
      right: { min: 330, max: 460, initial: 376 },
    })
  })

  it('computes dual-pane fit threshold accurately for default and custom pane widths', () => {
    // 88 + 280 + 376 + 16 + 640 = 1400
    expect(canFitBothPanes(1400, 280, 376)).toBe(true)
    expect(canFitBothPanes(1399, 280, 376)).toBe(false)
    expect(canFitBothPanes(1279, 240, 330)).toBe(false)
    // Minimum widths: 88 + 240 + 330 + 16 + 640 = 1314
    expect(canFitBothPanes(1314, 240, 330)).toBe(true)
    expect(canFitBothPanes(1313, 240, 330)).toBe(false)
    // Maximum widths: 88 + 360 + 460 + 16 + 640 = 1564
    expect(canFitBothPanes(1564, 360, 460)).toBe(true)
    expect(canFitBothPanes(1563, 360, 460)).toBe(false)
  })

  it('clamps docked widths within limits and protects MIN_CHAT_STAGE on desktop', () => {
    expect(clampDockedWidth(1440, 100, PANE_LIMITS.left)).toBe(240)
    expect(clampDockedWidth(1440, 500, PANE_LIMITS.left)).toBe(360)
    expect(clampDockedWidth(1440, 412.6, PANE_LIMITS.right)).toBe(413)
    expect(clampDockedWidth(1440, Number.NaN, PANE_LIMITS.right)).toBe(330)
    // On 1280px, single-pane budget is 1280 - 88 - 8 - 640 = 544
    expect(clampDockedWidth(1280, 580, { min: 330, max: 600 })).toBe(544)
    expect(clampDockedWidth(1024, 580, { min: 330, max: 600 })).toBe(580)
  })
})

describe('createInitialPaneState', () => {
  it('opens right pane by default on wide desktop and keeps left pane closed', () => {
    const state = createInitialPaneState(1440)
    expect(state).toEqual({
      left: 280,
      right: 376,
      leftOpen: false,
      rightOpen: true,
      desiredRightOpen: true,
      leftAutoFolded: false,
      viewportWidth: 1440,
    })
  })

  it('allows both panes on wide desktop when saved preferences request both', () => {
    const state = createInitialPaneState(1500, { left: 300, right: 400, leftOpen: true, rightOpen: true })
    expect(state.left).toBe(300)
    expect(state.right).toBe(400)
    expect(state.leftOpen).toBe(true)
    expect(state.rightOpen).toBe(true)
    expect(state.desiredRightOpen).toBe(true)
  })

  it('prioritizes right pane and folds left pane on 1280..1399px cold start when saved wants both', () => {
    const state = createInitialPaneState(1320, { leftOpen: true, rightOpen: true })
    expect(state.leftOpen).toBe(false)
    expect(state.rightOpen).toBe(true)
    expect(state.desiredRightOpen).toBe(true)
  })

  it('honors saved leftOpen on 1320px when saved rightOpen is false', () => {
    const state = createInitialPaneState(1320, { leftOpen: true, rightOpen: false })
    expect(state.leftOpen).toBe(true)
    expect(state.rightOpen).toBe(false)
    expect(state.desiredRightOpen).toBe(false)
  })

  it('never mounts left overlay or hidden right pane on narrow (< 1280px) cold start while retaining desiredRightOpen', () => {
    const tablet = createInitialPaneState(1024, { leftOpen: true, rightOpen: true })
    expect(tablet.leftOpen).toBe(false)
    expect(tablet.rightOpen).toBe(false)
    expect(tablet.desiredRightOpen).toBe(true)

    const phone = createInitialPaneState(390, { leftOpen: true, rightOpen: false })
    expect(phone.leftOpen).toBe(false)
    expect(phone.rightOpen).toBe(false)
    expect(phone.desiredRightOpen).toBe(false)
  })

  it('sanitizes out-of-range or invalid saved widths', () => {
    const state = createInitialPaneState(1600, { left: 50, right: 999 })
    expect(state.left).toBe(240)
    expect(state.right).toBe(460)

    const invalid = createInitialPaneState(1600, { left: Number.NaN, right: Number.POSITIVE_INFINITY })
    expect(invalid.left).toBe(280)
    expect(invalid.right).toBe(376)
  })
})

describe('applyViewportResize', () => {
  it('immediately closes leftOpen (no scrim flash) and unmounts rightOpen when shrinking below 1280px while preserving desiredRightOpen', () => {
    const initial = createInitialPaneState(1500, { leftOpen: true, rightOpen: true })
    const res = applyViewportResize(initial, 1024)

    expect(res.closeActivityDrawer).toBe(false)
    expect(res.state.leftOpen).toBe(false)
    expect(res.state.leftAutoFolded).toBe(false)
    expect(res.state.rightOpen).toBe(false)
    expect(res.state.desiredRightOpen).toBe(true)
    expect(res.state.viewportWidth).toBe(1024)
  })

  it('closes narrow floating left drawer when shrinking below mobile breakpoint (768px)', () => {
    let state = createInitialPaneState(1024)
    state = applyTogglePane(state, 'left', true)
    expect(state.leftOpen).toBe(true)

    // Staying in tablet keeps floating drawer open
    const mid = applyViewportResize(state, 900)
    expect(mid.state.leftOpen).toBe(true)

    // Crossing below 768px dismisses leftOpen
    const phone = applyViewportResize(mid.state, 640)
    expect(phone.state.leftOpen).toBe(false)
    expect(phone.state.rightOpen).toBe(false)
    expect(phone.closeActivityDrawer).toBe(false)
  })

  it('closes narrow drawers and restores desired right pane when widening back to >= 1280px', () => {
    const desktop = createInitialPaneState(1440, { rightOpen: true })
    const narrowed = applyViewportResize(desktop, 1024).state
    const withDrawer = applyTogglePane(narrowed, 'left', true)
    expect(withDrawer.leftOpen).toBe(true)
    expect(withDrawer.rightOpen).toBe(false)

    const widened = applyViewportResize(withDrawer, 1440)
    expect(widened.closeActivityDrawer).toBe(true)
    expect(widened.state.leftOpen).toBe(false)
    expect(widened.state.rightOpen).toBe(true)
    expect(widened.state.desiredRightOpen).toBe(true)
  })

  it('does not re-open right pane on resize round-trip when user explicitly closed it', () => {
    let state = createInitialPaneState(1440, { rightOpen: true })
    state = applyTogglePane(state, 'right', false)
    expect(state.rightOpen).toBe(false)
    expect(state.desiredRightOpen).toBe(false)

    const narrow = applyViewportResize(state, 1024).state
    expect(narrow.rightOpen).toBe(false)
    expect(narrow.desiredRightOpen).toBe(false)

    const wide = applyViewportResize(narrow, 1440)
    expect(wide.closeActivityDrawer).toBe(true)
    expect(wide.state.rightOpen).toBe(false)
    expect(wide.state.desiredRightOpen).toBe(false)
  })

  it('auto-folds left pane when shrinking from dual-pane (>= 1400px) to single-pane desktop (1280..1399px) and restores on widen', () => {
    const wide = createInitialPaneState(1600, { leftOpen: true, rightOpen: true })
    const shrunk = applyViewportResize(wide, 1320)

    expect(shrunk.closeActivityDrawer).toBe(false)
    expect(shrunk.state.leftOpen).toBe(false)
    expect(shrunk.state.leftAutoFolded).toBe(true)
    expect(shrunk.state.rightOpen).toBe(true)

    const restored = applyViewportResize(shrunk.state, 1500)
    expect(restored.closeActivityDrawer).toBe(false)
    expect(restored.state.leftOpen).toBe(true)
    expect(restored.state.leftAutoFolded).toBe(false)
    expect(restored.state.rightOpen).toBe(true)
  })

  it('restores mutually suppressed right pane when widening from single-pane desktop (1320px) to dual-pane (>= 1400px)', () => {
    let state = createInitialPaneState(1320, { rightOpen: true })
    state = applyTogglePane(state, 'left', true)
    expect(state.leftOpen).toBe(true)
    expect(state.rightOpen).toBe(false)
    expect(state.desiredRightOpen).toBe(true)

    const widened = applyViewportResize(state, 1480)
    expect(widened.state.leftOpen).toBe(true)
    expect(widened.state.rightOpen).toBe(true)
    expect(widened.state.desiredRightOpen).toBe(true)
  })

  it('handles full multi-breakpoint round-trip cleanly (1600 -> 1320 -> 1024 -> 600 -> 1024 -> 1440)', () => {
    let state = createInitialPaneState(1600, { leftOpen: true, rightOpen: true })
    state = applyViewportResize(state, 1320).state
    expect(state).toMatchObject({ leftOpen: false, leftAutoFolded: true, rightOpen: true, desiredRightOpen: true })

    state = applyViewportResize(state, 1024).state
    expect(state).toMatchObject({ leftOpen: false, leftAutoFolded: false, rightOpen: false, desiredRightOpen: true })

    state = applyViewportResize(state, 600).state
    expect(state).toMatchObject({ leftOpen: false, rightOpen: false, desiredRightOpen: true })

    state = applyViewportResize(state, 1024).state
    expect(state).toMatchObject({ leftOpen: false, rightOpen: false, desiredRightOpen: true })

    const back = applyViewportResize(state, 1440)
    expect(back.closeActivityDrawer).toBe(true)
    expect(back.state).toMatchObject({ leftOpen: false, rightOpen: true, desiredRightOpen: true })
  })

  it('returns state unchanged when viewport width is identical or invalid', () => {
    const state = createInitialPaneState(1440)
    expect(applyViewportResize(state, 1440)).toEqual({ state, closeActivityDrawer: false })
    expect(applyViewportResize(state, 0)).toEqual({ state, closeActivityDrawer: false })
    expect(applyViewportResize(state, Number.NaN)).toEqual({ state, closeActivityDrawer: false })
  })
})

describe('applyTogglePane', () => {
  it('allows opening and closing FloatingThreadDrawer via left toggle in 768..1279px', () => {
    const initial = createInitialPaneState(1024)
    const opened = applyTogglePane(initial, 'left')
    expect(opened.leftOpen).toBe(true)
    expect(opened.rightOpen).toBe(false)
    expect(opened.desiredRightOpen).toBe(true)

    const closed = applyTogglePane(opened, 'left')
    expect(closed.leftOpen).toBe(false)
    expect(closed.rightOpen).toBe(false)
    expect(closed.desiredRightOpen).toBe(true)
  })

  it('enforces mutual exclusion in 1280..1399px and restores desired right pane when left closes', () => {
    const initial = createInitialPaneState(1320, { rightOpen: true })
    expect(initial).toMatchObject({ leftOpen: false, rightOpen: true, desiredRightOpen: true })

    // Opening left yields right temporarily without mutating desiredRightOpen
    const leftOpened = applyTogglePane(initial, 'left', true)
    expect(leftOpened).toMatchObject({ leftOpen: true, rightOpen: false, desiredRightOpen: true })

    // Closing left restores right pane automatically
    const leftClosed = applyTogglePane(leftOpened, 'left', false)
    expect(leftClosed).toMatchObject({ leftOpen: false, rightOpen: true, desiredRightOpen: true })
  })

  it('does not auto-open right pane on closing left if user had desiredRightOpen=false', () => {
    let state = createInitialPaneState(1320, { rightOpen: false })
    state = applyTogglePane(state, 'left', true)
    expect(state).toMatchObject({ leftOpen: true, rightOpen: false, desiredRightOpen: false })

    state = applyTogglePane(state, 'left', false)
    expect(state).toMatchObject({ leftOpen: false, rightOpen: false, desiredRightOpen: false })
  })

  it('mutually folds left pane when opening right pane in 1280..1399px and syncs desiredRightOpen', () => {
    let state = createInitialPaneState(1320, { leftOpen: true, rightOpen: false })
    expect(state).toMatchObject({ leftOpen: true, rightOpen: false, desiredRightOpen: false })

    state = applyTogglePane(state, 'right', true)
    expect(state).toMatchObject({ leftOpen: false, rightOpen: true, desiredRightOpen: true, leftAutoFolded: false })

    state = applyTogglePane(state, 'right', false)
    expect(state).toMatchObject({ leftOpen: false, rightOpen: false, desiredRightOpen: false })
  })

  it('allows independent toggles when >= 1400px dual-pane budget holds', () => {
    let state = createInitialPaneState(1500, { rightOpen: true })
    state = applyTogglePane(state, 'left', true)
    expect(state).toMatchObject({ leftOpen: true, rightOpen: true, desiredRightOpen: true })

    state = applyTogglePane(state, 'right', false)
    expect(state).toMatchObject({ leftOpen: true, rightOpen: false, desiredRightOpen: false })
  })

  it('keeps rightOpen false when toggling right below 1280px while updating desiredRightOpen', () => {
    const initial = createInitialPaneState(1024, { rightOpen: true })
    const toggled = applyTogglePane(initial, 'right', false)
    expect(toggled.rightOpen).toBe(false)
    expect(toggled.desiredRightOpen).toBe(false)
  })
})

describe('applyResizePaneWidth', () => {
  it('clamps pane widths within PANE_LIMITS', () => {
    const state = createInitialPaneState(1600, { leftOpen: true, rightOpen: true })
    expect(applyResizePaneWidth(state, 'left', 120).left).toBe(240)
    expect(applyResizePaneWidth(state, 'left', 500).left).toBe(360)
    expect(applyResizePaneWidth(state, 'right', 200).right).toBe(330)
    expect(applyResizePaneWidth(state, 'right', 600).right).toBe(460)
  })

  it('auto-folds left pane with leftAutoFolded=true when widening right pane breaks dual-pane budget', () => {
    // At 1440px: 280 + 376 fits (680px chat), but 280 + 460 leaves 596px < 640px
    const state = createInitialPaneState(1440, { leftOpen: true, rightOpen: true })
    const resized = applyResizePaneWidth(state, 'right', 460)

    expect(resized).toMatchObject({
      left: 280,
      right: 460,
      leftOpen: false,
      leftAutoFolded: true,
      rightOpen: true,
      desiredRightOpen: true,
    })

    // Widening window later restores left pane once 280 + 460 fits (>= 1484px)
    const widened = applyViewportResize(resized, 1500).state
    expect(widened).toMatchObject({ leftOpen: true, leftAutoFolded: false, rightOpen: true })
  })

  it('temporarily hides right pane without changing desiredRightOpen when widening left pane breaks dual-pane budget', () => {
    // At 1440px: 360 + 376 leaves 600px < 640px
    const state = createInitialPaneState(1440, { leftOpen: true, rightOpen: true })
    const resized = applyResizePaneWidth(state, 'left', 360)

    expect(resized).toMatchObject({
      left: 360,
      right: 376,
      leftOpen: true,
      rightOpen: false,
      desiredRightOpen: true,
    })

    // Closing left pane restores right pane
    const afterClose = applyTogglePane(resized, 'left', false)
    expect(afterClose).toMatchObject({ leftOpen: false, rightOpen: true, desiredRightOpen: true })
  })

  it('keeps both panes open when dragging within dual-pane budget', () => {
    const state = createInitialPaneState(1600, { leftOpen: true, rightOpen: true })
    const resized = applyResizePaneWidth(state, 'right', 450)
    expect(resized).toMatchObject({ right: 450, leftOpen: true, rightOpen: true })
  })
})

describe('serializePanePrefs', () => {
  it('persists desktop leftOpen and desiredRightOpen even when right pane is temporarily yielded', () => {
    let state = createInitialPaneState(1320, { rightOpen: true })
    state = applyTogglePane(state, 'left', true)
    expect(state).toMatchObject({ leftOpen: true, rightOpen: false, desiredRightOpen: true })

    expect(serializePanePrefs(state)).toEqual({
      left: 280,
      right: 376,
      leftOpen: true,
      rightOpen: true,
    })
  })

  it('never persists narrow-viewport temporary leftOpen and keeps desktop desiredRightOpen intact', () => {
    let state = createInitialPaneState(1024, { rightOpen: true })
    state = applyTogglePane(state, 'left', true)
    expect(state).toMatchObject({ leftOpen: true, rightOpen: false, desiredRightOpen: true })

    expect(serializePanePrefs(state)).toEqual({
      left: 280,
      right: 376,
      leftOpen: false,
      rightOpen: true,
    })
  })
})
