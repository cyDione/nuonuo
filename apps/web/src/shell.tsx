/**
 * The window around the pages (Figma "v4 · 桌面端"): side panes that resize by dragging and fold away, the desktop app's
 * title bar area, scrollbars that show while scrolling, and the pointer-following tilt used by cards.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  applyResizePaneWidth,
  applyTogglePane,
  applyViewportResize,
  clampDockedWidth,
  createInitialPaneState,
  DOCK_BREAKPOINT,
  PANE_LIMITS,
  serializePanePrefs,
  type Panes,
  type PaneSide,
  type PaneStoreState,
  type SavedPanePrefs,
} from './layout-responsive'
import { getActivityOpen, openActivity } from './live'
import { getPrefs, matchesKey } from './prefs'
import { cx } from './ui'
import { tx } from './i18n'

/** The desktop app's own settings (设置 → 通用 · 快捷键). */
export interface DesktopPrefs { tray: boolean; close: 'hide' | 'quit'; summon: string; quick: string; openAtLogin: boolean; registered: { summon?: boolean; quick?: boolean } }
export interface LocalDeployDetect {
  platform: string
  daemonRunning: { pid: number; host: string; port: number; web: boolean } | null
  hasCli: boolean
  cliPath: string | null
  hasNode: boolean
  nodeVersion: string | null
  hasDocker: boolean
  dockerRunning: boolean
}
export interface LocalDeployResult {
  ok: boolean
  serverUrl?: string
  pairCode?: string
  error?: string
}
interface DesktopBridge {
  isDesktop: true
  platform: string
  setBadge?(n: number): void
  on?(event: string, fn: (value: unknown) => void): void
  quick?(action: 'hide' | 'open', hash?: string): void
  prefs?: { get(): Promise<DesktopPrefs>; set(patch: Partial<Omit<DesktopPrefs, 'registered'>>): Promise<DesktopPrefs> }
  reveal?(path: string): Promise<string>
  pickFolder?(): Promise<string | undefined>
  update?: { install(): Promise<string> }
  vault?: {
    list(): Promise<{ profiles: any[]; activeId: string | null; encryptionAvailable: boolean; backend?: 'safeStorage' | 'aes-256-gcm' }>
    save(profile: any, refreshToken?: string): Promise<void>
    getRefreshToken(profileId: string): Promise<string | undefined>
    setActive(profileId: string | null): Promise<void>
    remove(profileId: string): Promise<void>
    setActiveSession?(session: { id: string; baseUrl: string; accessToken: string } | null): Promise<void>
  }
  deploy?: {
    detect(): Promise<LocalDeployDetect>
    startLocal(opts?: { web?: boolean; host?: string; port?: number }): Promise<LocalDeployResult>
    startDocker(opts?: { web?: boolean; port?: number }): Promise<LocalDeployResult>
    stopLocal(): Promise<{ ok: boolean }>
    onLog(fn: (line: string) => void): () => void
  }
}
export const desktop = typeof window !== 'undefined' ? (window as { nuonuoDesktop?: DesktopBridge }).nuonuoDesktop : undefined
export const isMacDesktop = desktop?.platform === 'darwin'

// ── Pane sizes, remembered per device ───────────────────────────────────────
export type { Panes, PaneSide }
const STORAGE_KEY = 'sa-panes-v15'

const currentViewportWidth = () => (typeof window !== 'undefined' ? window.innerWidth : DOCK_BREAKPOINT)

const loadPaneState = (): PaneStoreState => {
  // v15 Spatial Architecture C: floating pill rail is always present on the left, the thread drawer (leftOpen)
  // tucks away by default, and the collapsible right companion pane starts open on wide desktop viewports.
  const vw = currentViewportWidth()
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null
    const saved = raw ? (JSON.parse(raw) as SavedPanePrefs) : undefined
    return createInitialPaneState(vw, saved)
  } catch {
    return createInitialPaneState(vw)
  }
}

let paneState: PaneStoreState = loadPaneState()
let paneSnapshot: Panes = {
  left: paneState.left,
  right: paneState.right,
  leftOpen: paneState.leftOpen,
  rightOpen: paneState.rightOpen,
}
let dockedSnapshot = paneState.viewportWidth >= DOCK_BREAKPOINT
const paneListeners = new Set<() => void>()
const dockListeners = new Set<() => void>()

function samePublicPanes(a: Panes, b: Panes): boolean {
  return a.left === b.left && a.right === b.right && a.leftOpen === b.leftOpen && a.rightOpen === b.rightOpen
}

function samePaneStore(a: PaneStoreState, b: PaneStoreState): boolean {
  return (
    a.left === b.left &&
    a.right === b.right &&
    a.leftOpen === b.leftOpen &&
    a.rightOpen === b.rightOpen &&
    a.desiredRightOpen === b.desiredRightOpen &&
    a.leftAutoFolded === b.leftAutoFolded &&
    a.viewportWidth === b.viewportWidth
  )
}

function commitPaneState(next: PaneStoreState, persist = true) {
  if (samePaneStore(paneState, next)) return
  const prevSnapshot = paneSnapshot
  const prevDocked = dockedSnapshot
  paneState = next
  if (persist) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(serializePanePrefs(paneState))) } catch { /* private mode */ }
  }
  const nextSnapshot: Panes = {
    left: paneState.left,
    right: paneState.right,
    leftOpen: paneState.leftOpen,
    rightOpen: paneState.rightOpen,
  }
  const nextDocked = paneState.viewportWidth >= DOCK_BREAKPOINT
  if (!samePublicPanes(prevSnapshot, nextSnapshot)) {
    paneSnapshot = nextSnapshot
    for (const l of paneListeners) l()
  }
  if (prevDocked !== nextDocked) {
    dockedSnapshot = nextDocked
    for (const l of dockListeners) l()
  }
}

export const usePanes = (): Panes =>
  useSyncExternalStore(l => { paneListeners.add(l); return () => paneListeners.delete(l) }, () => paneSnapshot)

/** Whether the current viewport width uses docked desktop side panes (`>= 1280px`). */
export const useIsDocked = (): boolean =>
  useSyncExternalStore(l => { dockListeners.add(l); return () => dockListeners.delete(l) }, () => dockedSnapshot)

export const togglePane = (side: PaneSide, open?: boolean) => {
  commitPaneState(applyTogglePane(paneState, side, open), true)
}

function resizePaneWidth(side: PaneSide, width: number) {
  commitPaneState(applyResizePaneWidth(paneState, side, width), true)
}

/** Keyboard shortcuts are used many times a day, so what they do happens at once, without the folding animation. */
function instantly(fn: () => void) {
  if (typeof document === 'undefined') { fn(); return }
  const root = document.documentElement
  root.dataset.instant = ''
  fn()
  requestAnimationFrame(() => requestAnimationFrame(() => delete root.dataset.instant))
}

/** Keeps docked panes and narrow-window drawers synchronized as the browser window is resized. */
export function useResponsivePanes() {
  useEffect(() => {
    let frame = 0
    const sync = () => {
      const prev = paneState
      const { state: next, closeActivityDrawer } = applyViewportResize(prev, window.innerWidth)
      const publicChanged =
        prev.left !== next.left ||
        prev.right !== next.right ||
        prev.leftOpen !== next.leftOpen ||
        prev.rightOpen !== next.rightOpen
      if (publicChanged) {
        instantly(() => commitPaneState(next, false))
      } else if (!samePaneStore(prev, next)) {
        commitPaneState(next, false)
      }
      if (closeActivityDrawer) openActivity(false)
    }
    const onResize = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(sync)
    }
    sync()
    addEventListener('resize', onResize, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      removeEventListener('resize', onResize)
    }
  }, [])
}

/**
 * ⌘\ folds the left pane; the right pane, a new side chat and the main chat follow 设置 → 快捷键 (⌘I, ⌘N, ⌘1 by
 * default; Ctrl on Windows and Linux).
 */
export function usePaneShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const keys = getPrefs().keys
      if (matchesKey(e, keys.pane)) {
        e.preventDefault()
        if (paneState.viewportWidth >= DOCK_BREAKPOINT) instantly(() => togglePane('right'))
        else openActivity(!getActivityOpen())
      }
      else if (matchesKey(e, keys.newChat)) { e.preventDefault(); location.hash = '/new' }
      else if (matchesKey(e, keys.mainChat)) { e.preventDefault(); location.hash = '/' }
      else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === '\\') { e.preventDefault(); instantly(() => togglePane('left')) }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])
}

/** A side pane: animates its width when it opens or folds, and keeps its content at full width while it does. */
export function Pane({ side, className, children }: { side: PaneSide; className?: string; children: React.ReactNode }) {
  const p = usePanes()
  const open = side === 'left' ? p.leftOpen : p.rightOpen
  const width = side === 'left' ? p.left : p.right
  const { shown } = usePresence(open, 250)
  return <div className={cx('pane relative flex shrink-0', className)} data-open={open} data-pane={side}
    style={{ width: open ? width : 0, ['--pane-shift' as string]: side === 'left' ? '-12px' : '12px' }} aria-hidden={!open || undefined} {...(!open ? { inert: true } : {})}>
    <div className="pane-inner flex h-full shrink-0" style={{ width }}>{(open || shown) ? children : null}</div>
  </div>
}

/**
 * The gap between two panes: drag to resize (the width shows while dragging), drag below the minimum to fold the pane,
 * double-click to restore the default width.
 */
export function Resizer({ side }: { side: PaneSide }) {
  const ref = useRef<HTMLDivElement>(null)
  const tip = useRef<HTMLSpanElement>(null)
  const p = usePanes()
  const open = side === 'left' ? p.leftOpen : p.rightOpen
  if (!open) return null
  const limits = PANE_LIMITS[side]
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    const el = ref.current!
    const pane = document.querySelector<HTMLElement>(`[data-pane="${side}"]`)
    const inner = pane?.firstElementChild as HTMLElement | null
    const startX = e.clientX, start = side === 'left' ? paneState.left : paneState.right
    let width = start, fold = false
    el.setPointerCapture(e.pointerId)
    el.dataset.dragging = ''
    pane?.setAttribute('data-dragging', '')
    document.body.classList.add('resizing')
    const move = (ev: PointerEvent) => {
      const dx = side === 'left' ? ev.clientX - startX : startX - ev.clientX
      const raw = start + dx
      fold = raw < limits.min - 56
      width = clampDockedWidth(window.innerWidth, raw, limits)
      if (pane) { pane.style.width = `${fold ? Math.max(0, raw) : width}px`; pane.style.opacity = fold ? '0.5' : '' }
      if (inner) inner.style.width = `${width}px`
      if (tip.current) { tip.current.textContent = fold ? tx('收起') : `${width}`; tip.current.style.opacity = '1' }
    }
    const up = () => {
      el.removeEventListener('pointermove', move)
      delete el.dataset.dragging
      pane?.removeAttribute('data-dragging')
      document.body.classList.remove('resizing')
      // Leave the inline sizes at what React is about to render, so nothing jumps.
      if (pane) { pane.style.width = `${fold ? 0 : width}px`; pane.style.opacity = '' }
      if (inner) inner.style.width = `${fold ? start : width}px`
      if (tip.current) tip.current.style.opacity = '0'
      if (fold) togglePane(side, false)
      else resizePaneWidth(side, width)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up, { once: true })
    el.addEventListener('pointercancel', up, { once: true })
  }
  return <div ref={ref} role="separator" aria-orientation="vertical" aria-label={side === 'left' ? tx('调整侧栏宽度') : tx('调整右栏宽度')} title={tx('拖动调整宽度 · 双击恢复')}
    className="resizer no-drag" onPointerDown={onDown} onDoubleClick={() => resizePaneWidth(side, limits.initial)}>
    <span ref={tip} className={cx('pointer-events-none absolute top-1/2 -mt-3 rounded-md bg-ink px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-ink-fg tabular-nums opacity-0 transition-opacity', side === 'left' ? 'left-3' : 'right-3')} />
  </div>
}

/**
 * The top drag strip of the main window on desktop (drag it to move the window, clear of macOS traffic lights).
 */
export function TopBar({ children, right, className }: { children?: React.ReactNode; right?: React.ReactNode; className?: string }) {
  return <div className={cx('drag flex h-11 shrink-0 items-center gap-2 px-4', isMacDesktop && 'lights-room pl-[84px]', className)}>
    <div className="flex min-w-0 flex-1 items-center gap-2.5">{children}</div>
    {right}
  </div>
}

// ── Scrollbars show while scrolling ─────────────────────────────────────────
export function useScrollingClass() {
  useEffect(() => {
    const states = new WeakMap<Element, { timer: ReturnType<typeof setTimeout>; lastAt: number }>()
    const onScroll = (e: Event) => {
      const el = e.target instanceof Element ? e.target : document.scrollingElement
      if (!el) return
      const now = performance.now()
      const prev = states.get(el)
      if (prev && now - prev.lastAt < 200) return
      if (!el.classList.contains('is-scrolling')) el.classList.add('is-scrolling')
      if (prev) clearTimeout(prev.timer)
      const timer = setTimeout(() => {
        el.classList.remove('is-scrolling')
        states.delete(el)
      }, 1000)
      states.set(el, { timer, lastAt: now })
    }
    addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => removeEventListener('scroll', onScroll, { capture: true })
  }, [])
}

/** Marks the page as running in the desktop app (title bar area, drag regions, dimmed when the window is in the background). */
export function useDesktopChrome() {
  useEffect(() => {
    if (!desktop) return
    const root = document.documentElement
    root.classList.add('desktop', `desktop-${desktop.platform}`)
    desktop.on?.('focus', v => root.classList.toggle('blurred', !v))
    desktop.on?.('fullscreen', v => root.classList.toggle('fullscreen', Boolean(v)))
  }, [])
}

// ── Pointer tilt ────────────────────────────────────────────────────────────
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches || matchMedia('(hover: none)').matches
/** Leans a card toward the pointer (at most `max` degrees) and moves a soft light under it. Pair with the `tilt` class. */
export function useTilt<T extends HTMLElement>(max = 3) {
  const ref = useRef<T>(null)
  useEffect(() => {
    const el = ref.current
    if (!el || still()) return
    let frame = 0
    const move = (e: PointerEvent) => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const r = el.getBoundingClientRect()
        const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height
        el.dataset.hover = ''
        el.style.setProperty('--mx', `${x * 100}%`)
        el.style.setProperty('--my', `${y * 100}%`)
        el.style.setProperty('--ry', `${(x - 0.5) * 2 * max}deg`)
        el.style.setProperty('--rx', `${(0.5 - y) * 2 * max * 0.7}deg`)
        el.style.setProperty('--ty', '-2px')
      })
    }
    const leave = () => {
      cancelAnimationFrame(frame)
      delete el.dataset.hover
      for (const k of ['--rx', '--ry', '--ty']) el.style.removeProperty(k)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerleave', leave)
    return () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerleave', leave); cancelAnimationFrame(frame) }
  }, [max])
  return ref
}

/**
 * Keeps something on screen while it animates out: returns the value to render (the last non-empty one while closing)
 * and whether it is on its way out, so drawers and sheets close with motion instead of vanishing.
 */
export function usePresence<T>(value: T | null | undefined | false, ms = 220): { shown: T | null; leaving: boolean } {
  const [state, setState] = useState<{ shown: T | null; leaving: boolean }>({ shown: value || null, leaving: false })
  useEffect(() => {
    if (value) { setState({ shown: value, leaving: false }); return }
    if (!state.shown) return
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { setState({ shown: null, leaving: false }); return }
    setState(s => ({ ...s, leaving: true }))
    const t = setTimeout(() => setState({ shown: null, leaving: false }), ms)
    return () => clearTimeout(t)
  }, [value])
  return state
}
