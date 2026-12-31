/** Small shared controls built on the theme tokens in index.css. */
import { Component, type ButtonHTMLAttributes, type ErrorInfo, type ReactNode } from 'react'
import { locale, tx } from './i18n'

const cx = (...parts: (string | false | undefined | null)[]) => parts.filter(Boolean).join(' ')
export { cx }

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'ink'
export function Button({ variant = 'secondary', size = 'md', className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md' }) {
  return <button {...props} className={cx(
    'press inline-flex items-center justify-center gap-1.5 rounded-full font-medium disabled:opacity-50 disabled:pointer-events-none whitespace-nowrap',
    size === 'sm' ? 'h-8 px-3 text-xs' : 'h-10 px-4 text-sm',
    variant === 'primary' && 'bg-accent text-accent-fg hover:opacity-90',
    variant === 'ink' && 'bg-ink text-ink-fg hover:opacity-90',
    variant === 'secondary' && 'border border-line bg-panel hover:border-faint',
    variant === 'ghost' && 'hover:bg-sunken text-muted hover:text-fg',
    variant === 'danger' && 'border border-line bg-panel text-danger hover:border-danger',
    className)} />
}

/** A round icon-only button; the label doubles as its tooltip and accessible name. */
export function IconButton({ label, onClick, children, className }: { label: string; onClick(): void; children: ReactNode; className?: string }) {
  return <button onClick={onClick} aria-label={label} title={label} className={cx('press inline-flex size-8 shrink-0 items-center justify-center rounded-full text-faint hover:bg-sunken hover:text-fg', className)}>{children}</button>
}

export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="anim-rise flex flex-col items-center justify-center gap-3 px-4 py-16 text-center sm:py-20">
    {icon && <div className="mb-1 flex size-12 items-center justify-center rounded-2xl bg-sunken text-muted">{icon}</div>}
    <div className="font-display text-base font-semibold">{title}</div>
    {children && <div className="max-w-xs text-[13px] leading-5 text-muted">{children}</div>}
    {action && <div className="mt-2">{action}</div>}
  </div>
}

export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidUpdate(prevProps: { resetKey?: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null })
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ui]', error, info.componentStack)
  }

  render() {
    if (!this.state.error) return this.props.children
    return <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-4 p-8 text-center">
      <div className="font-display text-base font-semibold text-fg">{tx('页面加载遇到问题')}</div>
      <p className="max-w-md text-[13px] leading-5 break-words text-muted">{this.state.error.message || tx('可能是网络波动导致模块加载失败')}</p>
      <div className="flex gap-2">
        <Button size="sm" onClick={() => this.setState({ error: null })}>{tx('重试')}</Button>
        <Button size="sm" variant="ink" onClick={() => location.reload()}>{tx('刷新页面')}</Button>
      </div>
    </div>
  }
}

export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`)

export const fmtNum = (n: number | null | undefined) => (n ?? 0).toLocaleString(locale)
export const fmtUsd = (n: number | null | undefined) => (n == null ? '—' : `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`)

/** A segmented control: a grey track with a white block that slides to the chosen option (equal-width options). */
export function Seg<T extends string>({ value, options, onChange, label, className }: { value: T; options: { id: T; label: ReactNode; dot?: boolean }[]; onChange(v: T): void; label: string; className?: string }) {
  const i = Math.max(0, options.findIndex(o => o.id === value))
  return <div role="radiogroup" aria-label={label} className={cx('relative flex rounded-full bg-sunken p-[3px]', className)}>
    <span aria-hidden className="seg-thumb absolute top-[3px] bottom-[3px] left-[3px] rounded-full bg-panel shadow-[0_1px_2px_rgb(0_0_0/0.08),0_0_0_0.5px_rgb(0_0_0/0.04)]"
      style={{ width: `calc((100% - 6px) / ${options.length})`, transform: `translateX(${i * 100}%)` }} />
    {options.map(o => <button key={o.id} role="radio" aria-checked={o.id === value} onClick={() => onChange(o.id)}
      className={cx('relative z-10 flex h-7 flex-1 items-center justify-center rounded-full px-3 text-[13px] transition-colors duration-150', o.id === value ? 'font-medium text-fg' : 'text-muted hover:text-fg')}>
      {o.label}{o.dot && <span className="absolute top-1 right-[calc(50%-18px)] size-1.5 rounded-full bg-accent" />}
    </button>)}
  </div>
}
