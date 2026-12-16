/**
 * How the window looks on this device: light, dark or following the system, the theme colour, and whether task details
 * show the raw tool calls. Kept in localStorage and applied to <html> as data-theme / data-accent.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { authedFetch, getConnection } from './connection'
import { tx } from './i18n'

export type Theme = 'light' | 'dark' | 'system'
export type AccentId = 'berry' | 'ink' | 'mint' | 'sea' | 'grape' | 'slate'
/** The six theme colours (Figma section 22, 设置 → 通用). 莓红 is the default and matches 糯糯. */
export const ACCENTS: { id: AccentId; label: string; color: string }[] = [
  { id: 'berry', label: tx('莓红'), color: '#d43d6d' },
  { id: 'ink', label: tx('墨'), color: '#141414' },
  { id: 'mint', label: tx('薄荷'), color: '#13857a' },
  { id: 'sea', label: tx('海蓝'), color: '#3d6fe0' },
  { id: 'grape', label: tx('葡萄'), color: '#7a5cc8' },
  { id: 'slate', label: tx('石板'), color: '#5b6b80' },
]

export type TextSize = 'small' | 'normal' | 'large'
export type VoiceRate = 'slow' | 'normal' | 'fast'
/** In-window shortcuts (设置 → 快捷键), as "Mod+K" style strings; Mod is ⌘ on macOS and Ctrl elsewhere. */
export interface Keys { search: string; newChat: string; mainChat: string; pane: string; settings: string }
export const DEFAULT_KEYS: Keys = { search: 'Mod+K', newChat: 'Mod+N', mainChat: 'Mod+1', pane: 'Mod+I', settings: 'Mod+,' }

export interface Prefs {
  theme: Theme; accent: AccentId
  /** 设置 → 通用 */
  text: TextSize; reduceMotion: boolean
  /** 设置 → 语音 */
  voiceInput: boolean; voiceLang: string; autoSend: boolean; readAloud: boolean; voiceName: string; voiceRate: VoiceRate
  keys: Keys
}
const DEFAULTS: Prefs = {
  theme: 'system', accent: 'berry', text: 'normal', reduceMotion: false,
  voiceInput: true, voiceLang: 'zh-CN', autoSend: false, readAloud: false, voiceName: '', voiceRate: 'normal', keys: DEFAULT_KEYS,
}
const KEY = 'sa-prefs'

function load(): Prefs {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Prefs>
    const p = { ...DEFAULTS, ...saved }
    if (!ACCENTS.some(a => a.id === p.accent)) p.accent = DEFAULTS.accent
    if (!['light', 'dark', 'system'].includes(p.theme)) p.theme = DEFAULTS.theme
    if (!['small', 'normal', 'large'].includes(p.text)) p.text = DEFAULTS.text
    p.keys = { ...DEFAULT_KEYS, ...saved.keys }
    return p
  } catch { return DEFAULTS }
}

let prefs = load()
const listeners = new Set<() => void>()

/** Puts the theme and the accent on <html>; called before the first render so the page never flashes the wrong colours. */
export function applyPrefs(p: Prefs = prefs) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (p.theme === 'system') delete root.dataset.theme
  else root.dataset.theme = p.theme
  const isDark = p.theme === 'dark' || (p.theme === 'system' && typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  root.classList.toggle('dark', isDark)
  root.dataset.accent = p.accent
  if (p.text === 'normal') delete root.dataset.text
  else root.dataset.text = p.text
  if (p.reduceMotion) root.dataset.motion = 'reduce'
  else delete root.dataset.motion
}

/** Subscribes to the effective dark-mode state (`data-theme`, `.dark`, user pref, and OS `prefers-color-scheme`). */
export function useIsDark(): boolean {
  const { theme } = usePrefs()
  const compute = () => {
    if (typeof document === 'undefined') return false
    const root = document.documentElement
    if (root.dataset.theme === 'light') return false
    if (root.dataset.theme === 'dark' || root.classList.contains('dark')) return true
    if (theme === 'dark') return true
    if (theme === 'light') return false
    return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
  }
  const [dark, setDark] = useState(compute)
  useEffect(() => {
    setDark(compute())
    const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null
    const update = () => setDark(compute())
    mq?.addEventListener?.('change', update)
    const obs = typeof MutationObserver !== 'undefined' ? new MutationObserver(update) : null
    obs?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] })
    return () => {
      mq?.removeEventListener?.('change', update)
      obs?.disconnect()
    }
  }, [theme])
  return dark
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
/** Whether a key press is the shortcut `combo` ("Mod+Shift+K"). */
export function matchesKey(e: KeyboardEvent, combo: string): boolean {
  if (!combo) return false
  const parts = combo.split('+')
  const key = parts.pop()!
  const want = new Set(parts)
  const mod = isMac ? e.metaKey : e.ctrlKey
  if (want.has('Mod') !== mod || want.has('Shift') !== e.shiftKey || want.has('Alt') !== e.altKey) return false
  if ((isMac ? e.ctrlKey : e.metaKey) && !want.has('Ctrl')) return false
  return e.key.length === 1 ? e.key.toUpperCase() === key.toUpperCase() || e.code === `Key${key.toUpperCase()}` || e.code === `Digit${key}` : e.key === key
}
/** "Mod+Shift+K" → "⌘ ⇧ K" on macOS, "Ctrl Shift K" elsewhere. */
/** ⌘ on a Mac, Ctrl elsewhere, for labels that name the main modifier. */
export const MOD = isMac ? '⌘' : 'Ctrl'
export function keyLabel(combo: string): string[] {
  if (!combo) return []
  return combo.split('+').map(k => k === 'Mod' ? (isMac ? '⌘' : 'Ctrl') : k === 'Shift' ? (isMac ? '⇧' : 'Shift') : k === 'Alt' ? (isMac ? '⌥' : 'Alt')
    : k === 'Ctrl' || k === 'Control' ? (isMac ? '⌃' : 'Ctrl') : k === 'CommandOrControl' ? (isMac ? '⌘' : 'Ctrl') : k === 'Space' ? 'Space' : k.length === 1 ? k.toUpperCase() : k)
}
/** A key press as a shortcut string, or null while only modifiers are held. Needs a modifier. */
export function comboOf(e: KeyboardEvent): string | null {
  if (['Meta', 'Control', 'Shift', 'Alt'].includes(e.key)) return null
  const mods = [(isMac ? e.metaKey : e.ctrlKey) && 'Mod', isMac && e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean) as string[]
  if (!mods.length) return null
  const key = e.code === 'Space' ? 'Space' : /^Key[A-Z]$/.test(e.code) ? e.code.slice(3) : /^Digit\d$/.test(e.code) ? e.code.slice(5) : e.key.length === 1 ? e.key.toUpperCase() : e.key
  return [...mods, key].join('+')
}

export function setPrefs(patch: Partial<Prefs>, opts?: { fromServer?: boolean }) {
  prefs = { ...prefs, ...patch }
  try { localStorage.setItem(KEY, JSON.stringify(prefs)) } catch { /* private mode */ }
  applyPrefs()
  for (const l of listeners) l()
  if (!opts?.fromServer && typeof window !== 'undefined' && typeof fetch === 'function' && getConnection().status === 'ready' && getConnection().scopes.includes('admin')) {
    const syncable: Record<string, unknown> = { broadcast: false }
    if (patch.theme !== undefined) syncable.theme = patch.theme
    if (patch.accent !== undefined) syncable.accent = patch.accent
    if (patch.text !== undefined) syncable.text = patch.text
    if (patch.reduceMotion !== undefined) syncable.reduceMotion = patch.reduceMotion
    if (patch.voiceInput !== undefined) syncable.voiceInput = patch.voiceInput
    if (patch.voiceLang !== undefined) syncable.voiceLang = patch.voiceLang
    if (patch.autoSend !== undefined) syncable.autoSend = patch.autoSend
    if (patch.readAloud !== undefined) syncable.readAloud = patch.readAloud
    if (patch.voiceRate !== undefined) syncable.voiceRate = patch.voiceRate
    if (Object.keys(syncable).length > 1) {
      void authedFetch('/settings/client-prefs', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(syncable),
      }).catch(() => {})
    }
  }
}

// Another window of the app (the quick-ask window, a second tab) changed them: follow along without a reload.
if (typeof window !== 'undefined') {
  applyPrefs()
  window.addEventListener('storage', e => {
    if (e.key !== KEY) return
    prefs = load()
    applyPrefs()
    for (const l of listeners) l()
  })
  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener?.('change', () => {
      applyPrefs()
      for (const l of listeners) l()
    })
  }
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    const obs = new MutationObserver(() => {
      const root = document.documentElement
      const dt = root.dataset.theme
      const sysDark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches
      const isDark = dt === 'dark' ? true : dt === 'light' ? false : (prefs.theme === 'dark' || (prefs.theme === 'system' && sysDark))
      if (root.classList.contains('dark') !== isDark) root.classList.toggle('dark', isDark)
    })
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  }
}

export const getPrefs = () => prefs
export const usePrefs = () => useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l) }, () => prefs)
