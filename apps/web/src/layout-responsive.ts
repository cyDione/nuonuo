/**
 * Pure responsive side-pane budget state machine (zero DOM coupling).
 *
 * Coordinates left thread pane and right companion pane across viewport widths so the center chat stage
 * never gets crushed below `MIN_CHAT_STAGE` and narrow-window scrim drawers never flash open when shrinking
 * across the desktop docking breakpoint (`1280px`).
 */

export const MOBILE_BREAKPOINT = 768
export const DOCK_BREAKPOINT = 1280
export const RAIL_OFFSET = 88
export const RESIZER_WIDTH = 8
export const MIN_CHAT_STAGE = 640

export const PANE_LIMITS = {
  left: { min: 240, max: 360, initial: 280 },
  right: { min: 330, max: 460, initial: 376 },
} as const

export type PaneSide = 'left' | 'right'

export interface Panes {
  left: number
  right: number
  leftOpen: boolean
  rightOpen: boolean
}

export interface SavedPanePrefs {
  left?: number
  right?: number
  leftOpen?: boolean
  rightOpen?: boolean
}

export interface PaneStoreState extends Panes {
  /** User's desktop wide-screen preference for the right companion pane (persisted to localStorage). */
  desiredRightOpen: boolean
  /** Whether the left pane was auto-folded by shrinking below the dual-pane budget in >= 1280px. */
  leftAutoFolded: boolean
  /** Last processed viewport width for directional breakpoint crossing detection. */
  viewportWidth: number
}

export interface ViewportResizeResult {
  state: PaneStoreState
  /** Signals `shell.tsx` to close the narrow-window `PaneDrawer` overlay (`openActivity(false)`). */
  closeActivityDrawer: boolean
}

function normalizeViewportWidth(viewportWidth: number): number {
  return typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth > 0
    ? viewportWidth
    : DOCK_BREAKPOINT
}

function clampInitialWidth(value: unknown, limits: { min: number; max: number; initial: number }): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return limits.initial
  return Math.round(Math.min(limits.max, Math.max(limits.min, value)))
}

/** Whether a desktop viewport (`>= 1280px`) can comfortably fit both docked panes plus `MIN_CHAT_STAGE`. */
export function canFitBothPanes(viewportWidth: number, left: number, right: number): boolean {
  return (
    viewportWidth >= DOCK_BREAKPOINT &&
    viewportWidth - RAIL_OFFSET - left - right - RESIZER_WIDTH * 2 >= MIN_CHAT_STAGE
  )
}

/**
 * Clamps a docked pane width within `[limits.min, limits.max]` and guarantees a single docked pane on `>= 1280px`
 * never shrinks the center chat stage below `MIN_CHAT_STAGE`.
 */
export function clampDockedWidth(
  viewportWidth: number,
  sideWidth: number,
  limits: { min: number; max: number },
): number {
  const safeWidth = typeof sideWidth === 'number' && Number.isFinite(sideWidth) ? sideWidth : limits.min
  const clamped = Math.round(Math.min(limits.max, Math.max(limits.min, safeWidth)))
  if (viewportWidth < DOCK_BREAKPOINT) return clamped
  const singlePaneBudget = Math.floor(viewportWidth - RAIL_OFFSET - RESIZER_WIDTH - MIN_CHAT_STAGE)
  const effectiveMax = Math.max(limits.min, Math.min(limits.max, singlePaneBudget))
  return Math.min(clamped, effectiveMax)
}

/** Builds the initial pane store state for a given viewport width and optional persisted preferences. */
export function createInitialPaneState(viewportWidth: number, saved?: SavedPanePrefs): PaneStoreState {
  const vw = normalizeViewportWidth(viewportWidth)
  const left = clampDockedWidth(vw, clampInitialWidth(saved?.left, PANE_LIMITS.left), PANE_LIMITS.left)
  const right = clampDockedWidth(vw, clampInitialWidth(saved?.right, PANE_LIMITS.right), PANE_LIMITS.right)
  const desiredRightOpen = typeof saved?.rightOpen === 'boolean' ? saved.rightOpen : true

  if (vw < DOCK_BREAKPOINT) {
    return {
      left,
      right,
      leftOpen: false,
      rightOpen: false,
      desiredRightOpen,
      leftAutoFolded: false,
      viewportWidth: vw,
    }
  }

  const rightOpen = desiredRightOpen
  const wantLeft = typeof saved?.leftOpen === 'boolean' ? saved.leftOpen : false
  const leftOpen = wantLeft && rightOpen && !canFitBothPanes(vw, left, right) ? false : wantLeft

  return {
    left,
    right,
    leftOpen,
    rightOpen,
    desiredRightOpen,
    leftAutoFolded: false,
    viewportWidth: vw,
  }
}

/** Transitions pane open/fold states when the browser window resizes. */
export function applyViewportResize(state: PaneStoreState, nextWidth: number): ViewportResizeResult {
  if (typeof nextWidth !== 'number' || !Number.isFinite(nextWidth) || nextWidth <= 0) {
    return { state, closeActivityDrawer: false }
  }
  if (nextWidth === state.viewportWidth) {
    return { state, closeActivityDrawer: false }
  }

  const wasDesktop = state.viewportWidth >= DOCK_BREAKPOINT
  const isDesktop = nextWidth >= DOCK_BREAKPOINT
  const wasTabletOrUp = state.viewportWidth >= MOBILE_BREAKPOINT
  const isTabletOrUp = nextWidth >= MOBILE_BREAKPOINT

  // Case 1: Desktop (>= 1280px) shrunk below 1280px.
  // Immediately close leftOpen (prevents FloatingThreadDrawer scrim flash) and unmount hidden RightPane,
  // while preserving desiredRightOpen so widening back can restore the desktop right pane.
  if (wasDesktop && !isDesktop) {
    return {
      state: {
        ...state,
        leftOpen: false,
        rightOpen: false,
        leftAutoFolded: false,
        viewportWidth: nextWidth,
      },
      closeActivityDrawer: false,
    }
  }

  // Case 2: Staying below 1280px (tablet <-> phone).
  if (!wasDesktop && !isDesktop) {
    const leftOpen = wasTabletOrUp && !isTabletOrUp ? false : state.leftOpen
    return {
      state: {
        ...state,
        leftOpen,
        rightOpen: false,
        leftAutoFolded: false,
        viewportWidth: nextWidth,
      },
      closeActivityDrawer: false,
    }
  }

  // Case 3: Narrow (< 1280px) widened back to desktop (>= 1280px).
  // Close any narrow floating thread drawer, restore desktop right-pane preference, and dismiss PaneDrawer.
  if (!wasDesktop && isDesktop) {
    return {
      state: {
        ...state,
        leftOpen: false,
        rightOpen: state.desiredRightOpen,
        leftAutoFolded: false,
        viewportWidth: nextWidth,
      },
      closeActivityDrawer: true,
    }
  }

  // Case 4: Resizing within desktop (>= 1280px).
  const bothFit = canFitBothPanes(nextWidth, state.left, state.right)
  if (!bothFit) {
    if (state.leftOpen && state.rightOpen) {
      return {
        state: {
          ...state,
          leftOpen: false,
          leftAutoFolded: true,
          viewportWidth: nextWidth,
        },
        closeActivityDrawer: false,
      }
    }
    if (!state.leftOpen && !state.rightOpen && state.desiredRightOpen) {
      return {
        state: {
          ...state,
          rightOpen: true,
          viewportWidth: nextWidth,
        },
        closeActivityDrawer: false,
      }
    }
    return {
      state: {
        ...state,
        viewportWidth: nextWidth,
      },
      closeActivityDrawer: false,
    }
  }

  // Wide enough for both panes (>= 1400px with default widths): restore suppressed right pane and auto-folded left pane.
  const rightOpen = state.rightOpen || state.desiredRightOpen
  const leftOpen = state.leftOpen || state.leftAutoFolded
  return {
    state: {
      ...state,
      leftOpen,
      rightOpen,
      leftAutoFolded: false,
      viewportWidth: nextWidth,
    },
    closeActivityDrawer: false,
  }
}

/** Handles explicit user toggling of the left or right pane. */
export function applyTogglePane(state: PaneStoreState, side: PaneSide, explicitOpen?: boolean): PaneStoreState {
  const isDesktop = state.viewportWidth >= DOCK_BREAKPOINT

  if (side === 'left') {
    const nextLeft = explicitOpen ?? !state.leftOpen
    let rightOpen = state.rightOpen

    if (isDesktop) {
      if (nextLeft && state.rightOpen && !canFitBothPanes(state.viewportWidth, state.left, state.right)) {
        // Mutual exclusion in desktop single-pane budget zone: yield right pane temporarily without altering desiredRightOpen.
        rightOpen = false
      } else if (!nextLeft && !state.rightOpen && state.desiredRightOpen) {
        // Closing left pane restores the temporarily yielded right pane.
        rightOpen = true
      }
    }

    return {
      ...state,
      leftOpen: nextLeft,
      rightOpen,
      leftAutoFolded: false,
    }
  }

  // Explicit toggle of right pane updates user's desktop preference.
  if (!isDesktop) {
    const nextDesired = explicitOpen ?? !state.desiredRightOpen
    return {
      ...state,
      rightOpen: false,
      desiredRightOpen: nextDesired,
    }
  }

  const nextRight = explicitOpen ?? !state.rightOpen
  let leftOpen = state.leftOpen
  let leftAutoFolded = state.leftAutoFolded

  if (nextRight && state.leftOpen && !canFitBothPanes(state.viewportWidth, state.left, state.right)) {
    leftOpen = false
    leftAutoFolded = false
  }

  return {
    ...state,
    leftOpen,
    rightOpen: nextRight,
    desiredRightOpen: nextRight,
    leftAutoFolded,
  }
}

/** Handles dragging or resetting a docked pane width while preserving `MIN_CHAT_STAGE`. */
export function applyResizePaneWidth(state: PaneStoreState, side: PaneSide, width: number): PaneStoreState {
  const limits = PANE_LIMITS[side]
  const safeWidth = typeof width === 'number' && Number.isFinite(width) ? width : limits.initial
  const nextWidth = clampDockedWidth(state.viewportWidth, safeWidth, limits)
  const nextLeft = side === 'left' ? nextWidth : state.left
  const nextRight = side === 'right' ? nextWidth : state.right

  let leftOpen = state.leftOpen
  let rightOpen = state.rightOpen
  let leftAutoFolded = state.leftAutoFolded

  if (
    state.viewportWidth >= DOCK_BREAKPOINT &&
    leftOpen &&
    rightOpen &&
    !canFitBothPanes(state.viewportWidth, nextLeft, nextRight)
  ) {
    if (side === 'right') {
      leftOpen = false
      leftAutoFolded = true
    } else {
      rightOpen = false
    }
  }

  return {
    ...state,
    left: nextLeft,
    right: nextRight,
    leftOpen,
    rightOpen,
    leftAutoFolded,
  }
}

/** Serializes durable user preferences for `localStorage['sa-panes-v15']`. */
export function serializePanePrefs(state: PaneStoreState): Panes {
  return {
    left: state.left,
    right: state.right,
    leftOpen: state.viewportWidth >= DOCK_BREAKPOINT ? state.leftOpen : false,
    rightOpen: state.desiredRightOpen,
  }
}
