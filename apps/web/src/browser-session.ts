import type { api, BrowserHandoffResult, BrowserInputAction, BrowserInputResult, BrowserOpenResult, BrowsersOverview } from './api'
import { tx } from './i18n'

export type BrowserView = {
  target: BrowserOpenResult
  mode: 'preview' | 'requesting' | 'active' | 'returning'
  error?: string
  /** Set after the owner clicks hand-back, until they confirm the form-residue check or keep working. */
  confirmReturn?: boolean
}

/** A shared desktop can be present alongside the task's own local or cloud tab. */
export function taskBrowserTarget(ticketId: string, overview?: BrowsersOverview): BrowserOpenResult {
  const pages = overview?.pages ?? []
  const computer = overview?.computer
  return pages.find(p => p.tab === ticketId || p.key.endsWith(`:${ticketId}`))
    ?? pages.find(p => p.kind === 'cloud' && p.browser === 'desktop')
    ?? { key: computer?.hasDesktop ? `cloud:${computer.id}:desktop:browser` : `local:${ticketId}` }
}

/** A session belongs to one pane or task card. Polls never change the selected target. */
export class BrowserSession {
  private view: BrowserView | null
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly post: typeof api.post,
    private readonly taskTarget?: BrowserOpenResult,
  ) {
    this.view = taskTarget ? { target: taskTarget, mode: 'preview' } : null
  }

  snapshot = () => this.view
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private update(view: BrowserView | null) {
    this.view = view
    for (const listener of this.listeners) listener()
  }

  preview(target: BrowserOpenResult) {
    if (!this.view) this.update({ target, mode: 'preview' })
  }

  async takeOver(directTarget?: BrowserOpenResult) {
    if (directTarget ? this.view : this.view?.mode !== 'preview') return
    const target = directTarget ?? this.view?.target
    if (!target) return
    const pending: BrowserView = { target, mode: 'requesting' }
    this.update(pending)
    try {
      const res = await this.post<BrowserHandoffResult>('/browsers/handoff', { key: target.key })
      if (!res.ok) throw new Error(tx('接管失败，请重试'))
      if (this.view !== pending) {
        // The pane unmounted during the request. Only release a successful ad-hoc handoff.
        if (!this.taskTarget) this.release(target.key)
        return
      }
      this.update({ target: { ...target, ...res, key: target.key }, mode: 'active' })
    } catch (e) {
      if (this.view === pending) this.update({ target, mode: 'preview', error: (e as Error).message })
    }
  }

  async input(action: BrowserInputAction) {
    const current = this.view
    if (current?.mode !== 'active') return
    const res = await this.post<BrowserInputResult>('/browsers/input', { key: current.target.key, mode: 'page', action })
    if (this.view !== current) return
    // Navigating from desktop:root returns the browser key under the same desktop lock.
    if (res.key && res.key !== current.target.key) {
      this.update({ ...current, target: { ...current.target, key: res.key } })
    }
    return res
  }

  /** First click on 交还给糯糯: ask the owner to check for form residue before anything is sent. */
  requestHandBack() {
    const current = this.view
    if (current?.mode !== 'active' || current.confirmReturn) return
    this.update({ ...current, confirmReturn: true, error: undefined })
  }

  cancelHandBack() {
    const current = this.view
    if (current?.mode !== 'active' || !current.confirmReturn) return
    this.update({ target: current.target, mode: 'active' })
  }

  /** UI close (X / Escape / backdrop): preview closes with no requests; active takeover asks for the form-residue reminder first. */
  requestDismiss(): 'close' | 'remind' | 'ignore' {
    const current = this.view
    if (!current) return 'close'
    if (current.mode === 'preview') return 'close'
    if (current.mode === 'active') {
      this.requestHandBack()
      return 'remind'
    }
    return 'ignore'
  }

  async handBack() {
    const current = this.view
    if (current?.mode !== 'active' || !current.confirmReturn) return false
    const pending: BrowserView = { target: current.target, mode: 'returning' }
    this.update(pending)
    try {
      await this.post('/browsers/return', { key: current.target.key })
      return true
    } catch (e) {
      if (this.view === pending) this.update({ ...current, confirmReturn: false, error: (e as Error).message })
      return false
    }
  }

  private release(key: string) {
    void this.post('/browsers/return', { key }).catch(() => {})
  }

  // React StrictMode replays mount cleanup. A task's initial preview has nothing to release.
  detach = () => {
    if (this.view && this.view.mode !== 'preview') this.close()
  }

  close() {
    const current = this.view
    this.update(null)
    if (current?.mode === 'active' && !this.taskTarget) this.release(current.target.key)
  }
}
