/**
 * 通知 (Figma 21 · 12): which changes reach you as a banner, and how — banner, sound, the number on the app icon — with a
 * test. Things waiting for your OK always notify. Quiet hours are on 助理.
 */
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { api, type AttentionOverview, type IdeaSettings, type NotifySettings, type PauseAgreementView, type PauseRoutineView, type PauseSourceView, type PauseTaskView } from '../api'
import { notificationsEnabled, setNotifications } from '../live'
import { usePersona } from '../persona'
import { desktop, isMacDesktop } from '../shell'
import { Btn, Page, Row, Section, SelectInput, Toggle } from './kit'
import { playChime } from '../sounds'
import { useNotify } from './hooks'
import { tx } from '../i18n'

const CADENCE: Record<IdeaSettings['cadence'], string> = { daily: tx('每日更新'), weekly: tx('每周更新'), off: tx('已关闭点子更新') }

export function Notifications() {
  const persona = usePersona()
  const notify = useNotify()
  const attention = useQuery({ queryKey: ['attention'], queryFn: () => api.get<AttentionOverview>('/attention'), retry: false })
  const ideas = useQuery({ queryKey: ['ideas'], queryFn: () => api.get<{ settings: IdeaSettings }>('/ideas') }).data?.settings
  const [browser, setBrowser] = useState(notificationsEnabled())
  const supported = typeof Notification !== 'undefined'
  const test = useMutation({
    mutationFn: async () => {
      if (!desktop && !browser) { const on = await setNotifications(true); setBrowser(on); if (!on) throw new Error(tx('浏览器没有允许通知')) }
      return api.post('/notifications/test')
    },
  })
  const s = notify.data?.settings
  if (!s) return <Page title={tx('通知')}><div /></Page>
  const toggle = (key: keyof Omit<NotifySettings, 'quiet' | 'tone' | 'muted'>, label: string, sub?: string) =>
    <Row label={label} sub={sub}><Toggle label={label} checked={s[key]} onChange={v => notify.save({ [key]: v })} /></Row>
  const muted = Boolean(s.muted)
  const impact = attention.data?.muteImpact
  return <Page title={tx('通知')}>
    <Section title={tx('静音')} foot={tx('「静音」只停普通提醒；「暂停后台检查」会停止选中范围的定时读取、事件复核和模型调用，在右侧「活动」里按范围设置。')}>
      <Row label={tx('静音')} sub={tx('只停普通提醒；定时检查、模型复核、站内结果和审批照常')}>
        <Toggle label={tx('静音')} checked={muted} onChange={v => notify.save({ muted: v })} />
      </Row>
      <div className={`flex items-start gap-2 px-1 py-1 text-[12px] leading-5 ${muted ? 'text-warn' : 'text-muted'}`}>
        <span className="mt-2 size-1.5 shrink-0 rounded-full bg-current" />
        <span className="min-w-0 flex-1 break-words">{muted ? tx('已静音：普通提醒已停止，后台检查与站内结果照常更新。') : tx('普通提醒开启：普通变化会在对话停顿或下一次晨报汇总告知。')}</span>
      </div>
      <div className="space-y-1 rounded-xl bg-sunken px-3 py-2.5 text-[12px] leading-5 text-muted">
        <div className="break-words">{tx('已停用：普通横幅与聊天渠道提醒')}</div>
        <div className="break-words">{tx('照常：定时读取与核实、模型复核与起草、站内动态与跟进结果')}</div>
        <div className="break-words">{tx('不受影响：待确认审批、手动测试通知')}</div>
        {impact && <AgreementList followups={impact.agreements.followups} routines={impact.agreements.routines} sources={impact.agreements.sources} tasks={impact.agreements.tasks} />}
      </div>
    </Section>
    {!desktop && <Section title={tx('这个浏览器')} foot={tx('网页在后台时发送系统通知，前台运行时不发送。')}>
      <Row label={tx('允许浏览器通知')} sub={!supported ? tx('这个浏览器不支持通知') : browser ? tx('已允许') : tx('启用时浏览器将请求通知权限')}>
        <Toggle label={tx('允许浏览器通知')} disabled={!supported} checked={browser} onChange={async on => setBrowser(await setNotifications(on))} />
      </Row>
    </Section>}
    <Section title={tx('通知类型')}>
      {toggle('message', tx('助手消息'), tx('回复、已完成任务和定时任务结果'))}
      {toggle('price', tx('价格、到货提醒'), tx('关注的数字发生变化'))}
      {toggle('feed', tx('新动态'))}
      {toggle('ideas', tx('点子'), ideas ? CADENCE[ideas.cadence] : undefined)}
      <Row label={tx('待确认事项')} sub={tx('付费或对外发送前需要确认')}><span className="text-[13px] text-faint">{tx('始终通知，无法关闭')}</span></Row>
    </Section>
    <Section title={tx('通知方式')} foot={tx('安静时间在「主动」中设置；期间仅发送待确认事项通知。')}>
      {toggle('banner', tx('横幅'), tx('关闭后仅显示待确认事项横幅'))}
      {toggle('sound', tx('声音'))}
      {s.sound && <Row label={tx('提示音')} sub={s.tone === 'nuonuo' ? tx('{0}语音：普通消息两个升调，待确认事项三个升调', persona.name) : tx('使用系统通知声音')}>
        <span className="flex items-center gap-2">
          {s.tone === 'nuonuo' && <Btn onClick={() => playChime('message')}>{tx('试听')}</Btn>}
          <SelectInput value={s.tone} onChange={e => notify.save({ tone: e.target.value as NotifySettings['tone'] })}>
            <option value="nuonuo">{tx('{0}', persona.name)}</option><option value="system">{tx('系统')}</option>
          </SelectInput>
        </span>
      </Row>}
      {desktop && toggle('badge', isMacDesktop ? tx('Dock 图标上的数字') : tx('任务栏图标上的数字'), tx('显示待确认事项数量'))}
      <Row label={tx('测试')} sub={test.error ? <span className="text-danger">{(test.error as Error).message}</span> : test.isSuccess ? tx('已发送{0}', !desktop ? tx('；如未收到，请检查系统通知设置') : '') : undefined}>
        <Btn disabled={test.isPending || (!desktop && !supported)} onClick={() => test.mutate()}>{tx('发一条测试通知')}</Btn>
      </Row>
    </Section>
  </Page>
}

/** Compact list of agreements affected by mute / pause, readable on narrow screens. */
export function AgreementList({ followups, routines, sources, tasks = [] }: { followups: PauseAgreementView[]; routines: PauseRoutineView[]; sources: PauseSourceView[]; tasks?: PauseTaskView[] }) {
  if (!followups.length && !routines.length && !sources.length && !tasks.length) return <div className="text-faint">{tx('没有受影响的约定')}</div>
  return <div className="mt-1.5 space-y-1">
    <div className="text-[11px] text-faint">{tx('涉及的约定')}</div>
    {followups.map(f => <div key={f.id} className="flex min-w-0 flex-wrap items-center gap-x-1.5">
      <span className="shrink-0 rounded-full bg-card px-2 py-0.5 text-[11px] text-fg">{tx('跟进')}</span>
      <span className="min-w-0 break-all">{f.targetLabel || f.targetEmail}</span>
      {f.paused && <span className="shrink-0 text-[11px] text-warn">{tx('已暂停')}</span>}
    </div>)}
    {routines.map(r => <div key={r.id} className="flex min-w-0 flex-wrap items-center gap-x-1.5">
      <span className="shrink-0 rounded-full bg-card px-2 py-0.5 text-[11px] text-fg">{tx('定时任务')}</span>
      <span className="min-w-0 break-all">{r.name} · {r.schedule}</span>
    </div>)}
    {sources.map(src => <div key={src.id} className="flex min-w-0 flex-wrap items-center gap-x-1.5">
      <span className="shrink-0 rounded-full bg-card px-2 py-0.5 text-[11px] text-fg">{tx('来源')}</span>
      <span className="min-w-0 break-all">{src.title}</span>
    </div>)}
    {tasks.map(t => <div key={t.id} className="flex min-w-0 flex-wrap items-center gap-x-1.5">
      <span className="shrink-0 rounded-full bg-card px-2 py-0.5 text-[11px] text-fg">{tx('任务')}</span>
      <span className="min-w-0 break-all">{t.title}</span>
    </div>)}
  </div>
}
