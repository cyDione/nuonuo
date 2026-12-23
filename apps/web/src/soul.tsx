/**
 * 灵魂 and 记忆 in the right pane's 它是谁 (Figma section 24, 166:1136): two liquid buttons side by side, each opening a
 * sheet that shows its Markdown rendered, with 编辑 to change it in place.
 *
 * Colours: every time 它是谁 opens, a start hue H is picked at random. 灵魂 flows H → H+28°, 记忆 H+28° → H+56°, so the
 * two buttons read as one band. Only neighbouring hues meet, so nothing clashes; hues 70°–110° (yellow, where white text
 * cannot be read) are never used. The sheet's header carries on the button's pair.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, Brain, ChevronRight, History, ScrollText, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, type InstructionsState, type MemoriesResponse, type MemoryMarkdownResponse, type MemoryRow } from './api'
import { MemoMarkdown } from './chat-perf'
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
  type PendingDecisionFailure,
} from './memory-state'
import { liquidStyle, type Pair } from './soul-button'
import { cx, Seg } from './ui'
import { tx } from './i18n'

export { LiquidButton, pickHues, type Pair } from './soul-button'

type Mode = 'preview' | 'edit'

/** The sheet both buttons open: a liquid header in the button's colours, 预览 / 编辑, the body, and 保存 while editing. */
function Sheet({ hues, icon, title, sub, mode, onMode, actions, onClose, dirty, footer, children }: {
  hues: Pair; icon: ReactNode; title: string; sub: string; mode: Mode; onMode(m: Mode): void; actions?: ReactNode; onClose(): void; dirty: boolean; footer?: ReactNode; children: ReactNode
}) {
  const [leaving, setLeaving] = useState(false)
  const latest = useRef({ onClose, dirty })
  latest.current = { onClose, dirty }
  const close = () => {
    if (latest.current.dirty && !confirm(tx('改的还没保存，确定关掉？'))) return
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return latest.current.onClose()
    setLeaving(true)
    setTimeout(() => latest.current.onClose(), 150)
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])
  return <div className={cx('anim-fade fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4', leaving && 'out-fade')} onMouseDown={e => { if (e.target === e.currentTarget) close() }}>
    <div role="dialog" aria-modal="true" aria-label={title} className={cx('anim-pop flex h-[min(720px,88dvh)] w-full max-w-[600px] flex-col overflow-hidden rounded-[20px] border border-line bg-panel shadow-2xl', leaving && 'out-pop')}>
      <header style={liquidStyle(hues)} className="liquid relative shrink-0 px-6 pt-5 pb-4">
        {icon}
        <h2 className="mt-1.5 text-2xl leading-tight font-semibold">{title}</h2>
        <p className="mt-1 text-xs opacity-85">{sub}</p>
        <button type="button" onClick={close} aria-label={tx('关闭')} title={tx('关闭')} className="press absolute top-4 right-4 flex size-8 items-center justify-center rounded-full bg-white/20 hover:bg-white/30"><X size={16} /></button>
      </header>
      <div className="flex shrink-0 items-center gap-3 px-6 py-3.5">
        <Seg label={tx('预览或编辑')} value={mode} onChange={onMode} options={[{ id: 'preview', label: tx('预览') }, { id: 'edit', label: tx('编辑') }]} className="w-36" />
        <span className="flex-1" />{actions}
      </div>
      <div className={cx('min-h-0 flex-1 overflow-y-auto px-7 pb-5', mode === 'edit' && 'flex flex-col pt-1')}>{children}</div>
      {mode === 'edit' && footer && <div className="flex shrink-0 items-center gap-2 border-t border-line px-6 py-3.5">{footer}</div>}
    </div>
  </div>
}

const Markdown = ({ text, empty }: { text: string; empty: string }) => text.trim()
  ? <MemoMarkdown content={text} className="prose-doc" />
  : <p className="pt-2 text-sm text-faint">{empty}</p>

function Editor({ value, onChange, placeholder }: { value: string; onChange(v: string): void; placeholder: string }) {
  return <textarea autoFocus value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} spellCheck={false}
    className="min-h-60 w-full flex-1 resize-none rounded-[14px] border border-line bg-panel px-4 py-3 text-[13px] leading-[22px] outline-none transition-[border-color,box-shadow] duration-150 focus:border-accent focus:ring-4 focus:ring-accent/15" />
}

function Footer({ hint, error, saving, disabled, onCancel, onSave }: { hint: string; error?: string | undefined; saving: boolean; disabled: boolean; onCancel(): void; onSave(): void }) {
  return <>
    <p className={cx('min-w-0 flex-1 text-xs text-pretty', error ? 'text-danger' : 'text-faint')}>{error ?? hint}</p>
    <button type="button" onClick={onCancel} className="press h-8 shrink-0 rounded-full px-3.5 text-[13px] text-muted hover:bg-sunken">{tx('取消')}</button>
    <button type="button" onClick={onSave} disabled={disabled || saving} className="press h-8 shrink-0 rounded-full bg-ink px-4 text-[13px] font-medium text-ink-fg disabled:opacity-50">{tx('保存')}</button>
  </>
}

const BY: Record<string, string> = { owner: tx('你改的'), router: tx('按你说的改的'), watchdog: tx('自己纠正的'), system: tx('系统') }
const day = (at: number) => { const d = new Date(at); return tx('{0} 月 {1} 日', d.getMonth() + 1, d.getDate()) }

export function SoulSheet({ hues, onClose }: { hues: Pair; onClose(): void }) {
  const qc = useQueryClient()
  const data = useQuery({ queryKey: ['instructions'], queryFn: () => api.get<InstructionsState>('/instructions') }).data
  const [mode, setMode] = useState<Mode>('preview')
  const [draft, setDraft] = useState('')
  const [history, setHistory] = useState(false)
  const body = data?.current.body ?? ''
  const refresh = () => qc.invalidateQueries({ queryKey: ['instructions'] })
  const save = useMutation({ mutationFn: () => api.put('/instructions', { body: draft }), onSuccess: () => { refresh(); setMode('preview') } })
  const restore = useMutation({ mutationFn: (version: number) => api.post('/instructions/restore', { version }), onSuccess: () => { refresh(); setHistory(false) } })
  const toMode = (m: Mode) => { if (m === 'edit') { setDraft(body); setHistory(false) } else if (draft !== body && !confirm(tx('改的还没保存，不要了吗？'))) return; setMode(m) }
  const v = data?.current
  const sub = !v?.version ? tx('还没写过') : mode === 'edit' ? tx('第 {0} 版 · 正在改', v.version) : tx('第 {0} 版 · {1} · {2}', v.version, BY[v.by] ?? v.by, day(v.at))
  return <Sheet hues={hues} icon={<ScrollText size={20} />} title={tx('灵魂')} sub={sub} mode={mode} onMode={toMode} onClose={onClose} dirty={mode === 'edit' && draft !== body}
    actions={!!data?.history.length && mode === 'preview' && <button type="button" onClick={() => setHistory(h => !h)} aria-pressed={history}
      className={cx('flex items-center gap-1.5 rounded-full px-2 py-1 text-[13px] hover:text-fg', history ? 'text-fg' : 'text-muted')}><History size={13} />{tx('历史版本')}</button>}
    footer={<Footer hint={tx('用 Markdown 写，整段贴进来也行。保存后是第 {0} 版，旧版本随时能恢复。', (v?.version ?? 0) + 1)} error={save.error ? (save.error as Error).message : undefined}
      saving={save.isPending} disabled={draft.trim() === body.trim()} onCancel={() => toMode('preview')} onSave={() => save.mutate()} />}>
    {!data ? null : mode === 'edit'
      ? <Editor value={draft} onChange={setDraft} placeholder={tx('## 沟通方式\n- 结论先说，别客套\n\n## 做事边界\n- 花钱、发出去之前先问我\n\n也可以直接把一大段规矩贴进来。')} />
      : history
        ? <ol className="divide-y divide-line">{data.history.map(h => <li key={h.version} className="flex items-start gap-3 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm">{tx('第 {0} 版', h.version)} <span className="text-xs text-faint">· {BY[h.by] ?? h.by} · {day(h.at)}</span></div>
            {h.note && <div className="text-xs text-muted">{h.note}</div>}
            <p className="mt-1 line-clamp-2 text-xs whitespace-pre-line text-faint">{h.body || tx('（空）')}</p>
          </div>
          {h.version === data.current.version ? <span className="shrink-0 pt-0.5 text-xs text-faint">{tx('现在')}</span>
            : <button type="button" onClick={() => restore.mutate(h.version)} disabled={restore.isPending} className="press h-7 shrink-0 rounded-full border border-line px-3 text-xs hover:bg-sunken">{tx('恢复')}</button>}
        </li>)}</ol>
        : <Markdown text={body} empty={tx('还没写。点「编辑」，把你希望它一直遵守的规矩写进来：怎么跟你说话、什么能自己做、做完要交什么。')} />}
  </Sheet>
}

function pendingReasonBadge(row: MemoryRow): string | null {
  if (row.pendingReason === 'external') return tx('外部来源')
  if (row.pendingReason === 'heated') return tx('情绪发言')
  if (row.pendingReason === 'unknown' || (!row.pendingReason && row.pendingGroup !== 'observing')) return tx('待确认')
  return null
}

function PendingGroupSection({
  title,
  hint,
  items,
  scopes,
  showReasonBadge,
  busyId,
  itemErrors,
  onDecide,
  onRefresh,
}: {
  title: string
  hint: string
  items: MemoryRow[]
  scopes: Record<string, string>
  showReasonBadge?: boolean
  busyId: string | null
  itemErrors: Record<string, PendingDecisionFailure>
  onDecide(item: MemoryRow, action: 'confirm' | 'reject'): void
  onRefresh(): void
}) {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  if (!items.length) return null
  const { shown, hiddenCount } = visiblePendingSlice(items, expanded)
  return (
    <details
      open={open}
      onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      className="group rounded-2xl border border-line bg-sunken/75 px-4 py-3"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[13px] font-medium text-fg select-none [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-1.5">
          <ChevronRight size={14} className={cx('shrink-0 text-muted transition-transform duration-150', open && 'rotate-90')} />
          <span>{title}</span>
        </span>
      </summary>
      <div className="mt-2.5 space-y-2.5">
        <p className="text-xs text-muted">{hint}</p>
        <ul className="divide-y divide-line/70">
          {shown.map(item => {
            const err = itemErrors[item.id]
            const isBusy = busyId === item.id
            const scopeLabel = item.kind === 'project' && item.scope ? (scopes[item.scope] ?? item.scope) : null
            const reasonLabel = showReasonBadge ? pendingReasonBadge(item) : null
            return (
              <li key={item.id} className="py-2.5 first:pt-1 last:pb-0.5">
                <div className="flex items-start gap-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13.5px] leading-relaxed text-fg break-words">{item.text}</div>
                    {(scopeLabel || reasonLabel) && (
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-faint">
                        {scopeLabel && <span className="rounded-md bg-card px-1.5 py-0.5">{scopeLabel}</span>}
                        {reasonLabel && <span className="rounded-md bg-card px-1.5 py-0.5">{reasonLabel}</span>}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onDecide(item, 'reject')}
                      className="press h-7 rounded-full border border-line bg-card px-2.5 text-xs text-muted hover:text-fg disabled:opacity-50"
                    >
                      {tx('忽略')}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onDecide(item, 'confirm')}
                      className="press h-7 rounded-full bg-ink px-2.5 text-xs font-medium text-ink-fg disabled:opacity-50"
                    >
                      {tx('记住')}
                    </button>
                  </div>
                </div>
                {err && (
                  <div role="alert" className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-danger">
                    <AlertCircle size={13} className="shrink-0" />
                    <span className="min-w-0 flex-1">{err.message}</span>
                    {err.isConflict ? (
                      <button
                        type="button"
                        onClick={onRefresh}
                        className="press shrink-0 rounded-full border border-line bg-card px-2.5 py-0.5 text-xs font-medium text-fg"
                      >
                        {tx('刷新列表')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => onDecide(item, err.action)}
                        className="press shrink-0 rounded-full border border-line bg-card px-2.5 py-0.5 text-xs font-medium text-fg disabled:opacity-50"
                      >
                        {tx('重试')}
                      </button>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
        {(hiddenCount > 0 || (expanded && items.length > 5)) && (
          <div className="pt-0.5">
            <button
              type="button"
              onClick={() => setExpanded(v => !v)}
              className="text-xs font-medium text-muted hover:text-fg"
            >
              {expanded ? tx('收起部分') : tx('展开全部 {0} 件', items.length)}
            </button>
          </div>
        )}
      </div>
    </details>
  )
}

export function MemorySheet({ hues, count, onClose }: { hues: Pair; count: number; onClose(): void }) {
  const qc = useQueryClient()
  const listQuery = useQuery({
    queryKey: ['memories'],
    queryFn: () => api.get<MemoriesResponse>('/memories'),
    refetchOnMount: 'always',
  })
  const mdQuery = useQuery({
    queryKey: ['memories', 'markdown'],
    queryFn: () => api.get<MemoryMarkdownResponse>('/memories/markdown'),
    refetchOnMount: 'always',
  })
  const data = mdQuery.data
  const md = data?.markdown ?? ''
  const version = data?.version

  const [editState, setEditState] = useState(() => createMemoryEditState(md, version))
  const [note, setNote] = useState('')
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [itemErrors, setItemErrors] = useState<Record<string, PendingDecisionFailure>>({})

  useEffect(() => {
    if (data) setEditState(prev => syncServerMarkdown(prev, data.markdown, data.version))
  }, [data?.markdown, data?.version])

  const grouped = useMemo(() => groupMemories(listQuery.data?.memories), [listQuery.data?.memories])
  const scopes = listQuery.data?.scopes ?? {}
  const activeCount = listQuery.data ? grouped.active.length : count

  const refresh = () => qc.invalidateQueries({ queryKey: ['memories'] })

  const save = useMutation({
    mutationFn: (payload: { markdown: string; version?: string | undefined }) =>
      api.put<{ added: number; removed: number; version?: string }>(
        '/memories/markdown',
        payload.version ? { markdown: payload.markdown, version: payload.version } : { markdown: payload.markdown },
      ),
    onSuccess: async r => {
      setSaveError(undefined)
      await refresh()
      const fresh = qc.getQueryData<MemoryMarkdownResponse>(['memories', 'markdown'])
      setEditState(prev => exitMemoryEdit(prev, fresh?.markdown ?? prev.draft, r.version ?? fresh?.version))
      setNote(
        r.added || r.removed
          ? [r.added && tx('记住了 {0} 件', r.added), r.removed && tx('忘掉了 {0} 件', r.removed)].filter(Boolean).join('，')
          : tx('已保存。'),
      )
    },
    onError: async error => {
      if (error instanceof ApiError && error.status === 409) {
        setSaveError(undefined)
        try {
          const latest = await api.get<MemoryMarkdownResponse>('/memories/markdown')
          qc.setQueryData(['memories', 'markdown'], latest)
          void qc.invalidateQueries({ queryKey: ['memories'], exact: true })
          setEditState(prev => markMemoryConflict(prev, error.message, latest.markdown, latest.version))
        } catch {
          setEditState(prev => markMemoryConflict(prev, error.message, prev.latestServerMarkdown, prev.latestServerVersion))
        }
        return
      }
      setSaveError((error as Error).message)
    },
  })

  const tidy = useMutation({
    mutationFn: () => api.post<{ expired: number; merged: number }>('/memories/consolidate'),
    onSuccess: r => {
      void refresh()
      setNote(r.expired || r.merged ? tx('合并了 {0} 件，清掉过期的 {1} 件', r.merged, r.expired) : tx('已经很整齐了'))
    },
  })

  const decide = useMutation({
    mutationFn: (v: { id: string; action: 'confirm' | 'reject'; expectedUpdatedAt?: number | undefined }) =>
      api.patch(`/memories/${v.id}`, {
        action: v.action,
        ...(v.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: v.expectedUpdatedAt } : {}),
      }),
    onMutate: v => {
      setBusyId(v.id)
    },
    onSuccess: (_res, v) => {
      setItemErrors(prev => clearDecisionFailure(prev, v.id))
      setNote(v.action === 'confirm' ? tx('已记住。') : tx('已忽略，这条记录不会自动生效。'))
      void refresh()
    },
    onError: (error, v) => {
      const status = error instanceof ApiError ? error.status : undefined
      setItemErrors(prev => recordDecisionFailure(prev, v.id, v.action, (error as Error).message, status))
    },
    onSettled: () => {
      setBusyId(null)
    },
  })

  const mode = editState.mode
  const dirty = isMemoryDraftDirty(editState)

  const toMode = (m: Mode) => {
    if (m === 'edit') {
      setSaveError(undefined)
      setNote('')
      setEditState(prev => enterMemoryEdit(prev, md, version))
      return
    }
    if (dirty && !confirm(tx('改的还没保存，不要了吗？'))) return
    setSaveError(undefined)
    setEditState(prev => exitMemoryEdit(prev, md, version))
  }

  // Empty sections are only scaffolding for editing; the preview leaves them out.
  const shown = md.split(/\n(?=## )/).filter(s => s.trim().split('\n').length > 1).join('\n')
  const conflictShown = editState.conflict
    ? editState.conflict.latestMarkdown.split(/\n(?=## )/).filter(s => s.trim().split('\n').length > 1).join('\n')
    : ''

  return (
    <Sheet
      hues={hues}
      icon={<Brain size={20} />}
      title={tx('记忆')}
      sub={mode === 'edit' ? tx('{0} 件 · 正在改', activeCount) : note || tx('{0} 件', activeCount)}
      mode={mode}
      onMode={toMode}
      onClose={onClose}
      dirty={dirty}
      actions={
        mode === 'preview' && (
          <button
            type="button"
            onClick={() => tidy.mutate()}
            disabled={tidy.isPending}
            title={tx('合并重复的，清掉过期的')}
            className="rounded-full px-2 py-1 text-[13px] text-muted hover:text-fg disabled:opacity-50"
          >
            {tx('整理')}
          </button>
        )
      }
      footer={
        <Footer
          hint={tx('一行一条。删掉的它会忘掉，新写的它会记住；项目写在「## 项目 · 名字」下面。')}
          error={saveError}
          saving={save.isPending}
          disabled={!dirty || Boolean(editState.conflict)}
          onCancel={() => toMode('preview')}
          onSave={() => save.mutate({ markdown: editState.draft, version: editState.baseVersion })}
        />
      }
    >
      {!data ? null : mode === 'edit' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          {editState.conflict && (
            <div role="alert" className="rounded-2xl border border-warn/40 bg-warn-soft px-4 py-3 text-xs">
              <div className="font-medium text-fg">{tx('编辑期间记忆有更新，已保留你的草稿。请核对最新内容后再保存。')}</div>
              <pre className="mt-2 max-h-28 overflow-y-auto rounded-xl border border-line bg-panel px-3 py-2 font-mono text-[11.5px] whitespace-pre-wrap text-muted">
                {conflictShown.trim() || tx('（空）')}
              </pre>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={save.isPending}
                  onClick={() => {
                    const next = rebaseDraftOntoLatest(editState)
                    setEditState(next)
                    save.mutate({ markdown: next.draft, version: next.baseVersion })
                  }}
                  className="press h-7 rounded-full bg-ink px-3 text-xs font-medium text-ink-fg disabled:opacity-50"
                >
                  {tx('已核对，按当前草稿保存')}
                </button>
                <button
                  type="button"
                  disabled={save.isPending}
                  onClick={() => setEditState(prev => adoptLatestServerMarkdown(prev))}
                  className="press h-7 rounded-full border border-line bg-panel px-3 text-xs text-muted hover:text-fg disabled:opacity-50"
                >
                  {tx('改用最新内容')}
                </button>
              </div>
            </div>
          )}
          <Editor
            value={editState.draft}
            onChange={v => {
              setSaveError(undefined)
              setEditState(prev => updateMemoryDraft(prev, v))
            }}
            placeholder={tx('## 关于你\n- 住在上海')}
          />
        </div>
      ) : (
        <div className="space-y-5">
          <Markdown text={shown} empty={tx('还没有记忆。照常聊就好，需要时也可以点「编辑」直接写。')} />
          {(grouped.observing.length > 0 || grouped.reviewOnly.length > 0) && (
            <div className="space-y-2.5 border-t border-line pt-4">
              <PendingGroupSection
                title={tx('观察中 · {0} 件', grouped.observing.length)}
                hint={tx('日常聊天中留意到的偏好，多次一致后会自动记住，不用专门处理。')}
                items={grouped.observing}
                scopes={scopes}
                busyId={busyId}
                itemErrors={itemErrors}
                onDecide={(item, action) => decide.mutate({ id: item.id, action, expectedUpdatedAt: item.updatedAt })}
                onRefresh={() => {
                  setItemErrors({})
                  void refresh()
                }}
              />
              <PendingGroupSection
                title={tx('仅你可确认 · {0} 件', grouped.reviewOnly.length)}
                hint={tx('来自外部消息、情绪化发言或历史待确认项，未经你确认不会使用，也不会自动生效。')}
                items={grouped.reviewOnly}
                scopes={scopes}
                showReasonBadge
                busyId={busyId}
                itemErrors={itemErrors}
                onDecide={(item, action) => decide.mutate({ id: item.id, action, expectedUpdatedAt: item.updatedAt })}
                onRefresh={() => {
                  setItemErrors({})
                  void refresh()
                }}
              />
            </div>
          )}
        </div>
      )}
    </Sheet>
  )
}
