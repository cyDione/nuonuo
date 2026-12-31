/**
 * 点子 (Figma v6, 18c): a few things 糯糯 could do for you, thought up from what you talked about, your goals and what
 * changed. Cards sit on one equal-width two-column grid measured from the container's own width; 「你可能还想」 is a
 * quiet list below it. Each card can be put away with ×, and kinds you keep putting away come up less. 「去做」 opens a
 * side chat that starts with the card's offer. Cards come in one after another (fade and rise).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Loader2, Sparkles, X } from 'lucide-react'
import { useEffect } from 'react'
import { api, ApiError, type Idea, type IdeaBatch, type IdeaSettings } from './api'
import { go } from './route'
import { useIdeas } from './queries'
import { tx } from './i18n'

export { useIdeas } from './queries'

const CADENCE: Record<IdeaSettings['cadence'], string> = { daily: tx('每日更新'), weekly: tx('每周更新'), off: tx('已关闭自动更新') }

export function IdeasPage() {
  const qc = useQueryClient()
  const { data } = useIdeas()
  const batch = data?.batch
  const settings = data?.settings
  useEffect(() => { if (batch && !batch.seen) void api.post('/ideas/seen').then(() => qc.invalidateQueries({ queryKey: ['ideas'] })) }, [batch?.at, batch?.seen])
  const refresh = useMutation({ mutationFn: () => api.post('/ideas/refresh'), onSettled: () => qc.invalidateQueries({ queryKey: ['ideas'] }) })

  const cards = (batch?.cards ?? []).filter(c => !c.dismissed && !c.done)
  const more = (batch?.more ?? []).filter(m => !m.done)
  const left = cards.length + more.length

  return <div className="h-full overflow-y-auto">
    <div className="mx-auto max-w-[61rem] px-4 pt-8 pb-16 md:px-6">
      <header className="anim-rise">
        <h1 className="font-display text-3xl font-semibold">{tx('点子')}</h1>
        {settings && <p className="mt-1.5 text-sm text-muted">{CADENCE[settings.cadence]}</p>}
      </header>

      {batch && left > 0 && <div className="content-container mt-7">
        {cards.length > 0 && <div className="grid grid-cols-1 items-stretch gap-4 @min-[576px]:grid-cols-2">
          {cards.map((idea, i) => <Card key={idea.id} idea={idea} index={i} />)}
        </div>}
        {more.length > 0 && <div className="mt-5"><More items={more} /></div>}
      </div>}

      {data && (!batch || !left) && <div className="mt-8 flex flex-col items-start gap-3 rounded-[24px] bg-card px-6 py-6">
        <p className="text-sm text-muted">{!batch ? tx('暂无可展示的点子。可在聊天中补充偏好和目标后重新生成。') : tx('本批点子已处理完。')}</p>
        <button onClick={() => refresh.mutate()} disabled={refresh.isPending}
          className="press flex items-center gap-1.5 rounded-full bg-ink px-4 py-2 text-[13px] font-medium text-ink-fg disabled:opacity-60">
          {refresh.isPending ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}{refresh.isPending ? tx('生成中…') : tx('生成点子')}
        </button>
        {refresh.error && <p className="text-xs text-warn">{refresh.error instanceof ApiError ? refresh.error.message : tx('生成失败，请稍后重试')}</p>}
      </div>}
    </div>
  </div>
}

function useGo() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.post<{ conversationId: string }>(`/ideas/${id}/go`),
    onSuccess: r => { qc.invalidateQueries({ queryKey: ['ideas'] }); qc.invalidateQueries({ queryKey: ['conversations'] }); go(`/c/${r.conversationId}`) },
  })
}

function Card({ idea, index }: { idea: Idea; index: number }) {
  const qc = useQueryClient()
  const start = useGo()
  const dismiss = useMutation({ mutationFn: () => api.post(`/ideas/${idea.id}/dismiss`), onSuccess: () => qc.invalidateQueries({ queryKey: ['ideas'] }) })
  return <div data-tone={idea.tone} className="flow feed-in relative flex min-h-[200px] min-w-0 flex-col rounded-[22px] px-5 pt-5 pb-5" style={{ animationDelay: `${index * 70}ms` }}>
    <div className="relative flex items-start gap-3">
      <span className="min-w-0 flex-1 truncate text-xs opacity-85">{idea.label}</span>
      <button onClick={() => dismiss.mutate()} disabled={dismiss.isPending} aria-label={tx('忽略此点子')} title={tx('忽略此点子（减少同类推荐）')}
        className="press -mt-1 -mr-1.5 flex size-7 shrink-0 items-center justify-center rounded-full opacity-80 hover:bg-white/15 hover:opacity-100"><X size={15} /></button>
    </div>
    <p className="relative mt-3 text-[16px] leading-[1.65] font-semibold break-words text-pretty">{idea.text}</p>
    <div className="relative mt-auto pt-5">
      <button onClick={() => start.mutate(idea.id)} disabled={start.isPending}
        className="press max-w-full rounded-full bg-white px-3.5 py-1.5 text-left text-[13px] font-medium break-words whitespace-normal text-[#1a1a1a] disabled:opacity-70">{start.isPending ? tx('启动中…') : idea.action}</button>
    </div>
  </div>
}

function More({ items }: { items: IdeaBatch['more'] }) {
  const start = useGo()
  return <div className="feed-in rounded-[22px] bg-card px-5 pt-4 pb-2" style={{ animationDelay: '350ms' }}>
    <div className="text-xs text-muted">{tx('更多建议')}</div>
    <div className="mt-1.5">{items.map(m => <button key={m.id} onClick={() => start.mutate(m.id)} disabled={start.isPending}
      className="group flex w-full items-center gap-2 py-2.5 text-left text-sm">
      <span className="min-w-0 flex-1 truncate">{m.text}</span>
      <ChevronRight size={15} className="shrink-0 text-faint transition-transform duration-200 ease-out group-hover:translate-x-0.5" />
    </button>)}</div>
  </div>
}
