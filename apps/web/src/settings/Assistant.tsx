/**
 * 主动 (Figma v7, 23 · I): how proactive it is, dynamic mood & diary switches, the strategy in the owner's own words, and
 * its pace — how much it does quietly at once and per day, whose events it ignores, and the quiet hours when it does not
 * reach out. Its name, look and live mood view sit in the right pane's 它是谁.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api, type AttentionOverview, type IdeaSettings, type NotifySettings, type ProactiveSettings } from '../api'
import { useMood } from '../mood'
import { cx } from '../ui'
import { Area, Block, Btn, Choice, Foot, NumberInput, Page, Row, SaveBar, Section, TextInput, Toggle } from './kit'
import { useNotify } from './hooks'
import { locale, tx } from '../i18n'

const MODES: { id: ProactiveSettings['mode']; label: string }[] = [{ id: 'off', label: tx('关闭') }, { id: 'observe', label: tx('仅观察') }, { id: 'auto', label: tx('主动执行') }]
const CADENCES: { id: IdeaSettings['cadence']; label: string }[] = [{ id: 'daily', label: tx('每天早上') }, { id: 'weekly', label: tx('每周一次') }, { id: 'off', label: tx('关闭') }]
const BY: Record<string, string> = { owner: tx('手动修改'), router: tx('按对话修改'), watchdog: tx('巡检修正') }

export function AssistantPage() {
  const qc = useQueryClient()
  const proactive = useQuery({ queryKey: ['proactive'], queryFn: () => api.get<{ settings: ProactiveSettings; defaults: ProactiveSettings }>('/settings/proactive') }).data
  const notify = useNotify()
  const saveProactive = useMutation({
    mutationFn: (patch: Partial<ProactiveSettings>) => api.put('/settings/proactive', { ...proactive!.settings, ...patch }),
    onMutate: patch => qc.setQueryData<{ settings: ProactiveSettings }>(['proactive'], old => old && { ...old, settings: { ...old.settings, ...patch } }),
    onSettled: () => { qc.invalidateQueries({ queryKey: ['proactive'] }); qc.invalidateQueries({ queryKey: ['activity'] }) },
  })
  const ideas = useQuery({ queryKey: ['ideas'], queryFn: () => api.get<{ settings: IdeaSettings }>('/ideas') }).data?.settings
  const attention = useQuery({ queryKey: ['attention'], queryFn: () => api.get<AttentionOverview>('/attention'), retry: false }).data
  const { view: mood, update: toggleMood } = useMood()
  const setCadence = useMutation({
    mutationFn: (cadence: IdeaSettings['cadence']) => api.put('/settings/ideas', { cadence }),
    onMutate: cadence => qc.setQueryData<{ settings: IdeaSettings }>(['ideas'], old => old && { ...old, settings: { ...old.settings, cadence } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ideas'] }),
  })
  const [strategy, setStrategy] = useState('')
  const [ignore, setIgnore] = useState('')
  useEffect(() => { if (proactive) { setStrategy(proactive.settings.strategy); setIgnore(proactive.settings.ignoreActors.join(', ')) } }, [proactive?.settings.version, proactive?.settings.strategy])
  if (!proactive) return <Page title={tx('主动')}><div /></Page>
  const s = proactive.settings
  const budget = (k: 'concurrent' | 'daily', v: string) => { const n = Math.max(1, Number(v) || 1); if (n !== s.budget[k]) saveProactive.mutate({ budget: { ...s.budget, [k]: n } }) }
  const quiet = notify.data?.settings.quiet
  const setQuiet = (patch: Partial<NotifySettings['quiet']>) => quiet && notify.save({ quiet: { ...quiet, ...patch } })
  return <Page title={tx('主动')}>
    <Section title={tx('主动模式')}>
      <Row label={tx('主动程度')} sub={tx('关闭：不主动处理 · 仅观察：发现变化时通知 · 主动执行：自动处理可执行事项')}>
        <Choice label={tx('主动程度')} value={s.mode} onChange={mode => saveProactive.mutate({ mode })} options={MODES} className="w-[260px]" />
      </Row>
      {ideas && <Row label={tx('点子')}>
        <Choice label={tx('点子')} value={ideas.cadence} onChange={c => setCadence.mutate(c)} options={CADENCES} className="w-[280px]" />
      </Row>}
    </Section>

    {mood && <Section title={tx('个性与心境')} foot={tx('关闭后仍应用性格与表达基调；心境不再随对话变化，也不生成日记。')}>
      <Row label={tx('心境变化')} sub={tx('调节心境、精力、耐心和信任的变化')}>
        <Toggle label={tx('心境变化')} checked={mood.enabled} disabled={toggleMood.isPending} onChange={enabled => toggleMood.mutate({ enabled })} />
      </Row>
      <Row label={tx('心境日记')} sub={tx('记录对话中的感受，仅在涉及感受时作为回复参考')} className={cx(!mood.enabled && 'opacity-50')}>
        <Toggle label={tx('心境日记')} checked={mood.enabled && mood.config.diary} disabled={!mood.enabled || toggleMood.isPending} onChange={diary => toggleMood.mutate({ config: { diary } })} />
      </Row>
    </Section>}

    <Section title={tx('主动策略')}>
      <Block>
        <div className="mb-2.5 flex flex-wrap items-center gap-3">
          <span className="min-w-0 flex-1 text-sm">{tx('描述需要主动处理和忽略的事项')}</span>
          <Btn onClick={() => setStrategy(proactive.defaults.strategy)}>{tx('填入示例')}</Btn>
        </div>
        <Area value={strategy} onChange={e => setStrategy(e.target.value)} className="min-h-[92px]" />
      </Block>
      <div className="flex flex-wrap items-center gap-2 px-1 pb-3">
        <span className="mr-auto text-xs text-faint">{s.version ? tx('第 {0} 版{1}{2}', s.version, s.by ? ` · ${BY[s.by] ?? s.by}` : '', s.at ? ` · ${new Date(s.at).toLocaleString(locale, { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : '') : tx('暂无修改')}</span>
        <SaveBar dirty={strategy !== s.strategy} pending={saveProactive.isPending} error={saveProactive.error} onReset={() => setStrategy(s.strategy)} onSave={() => saveProactive.mutate({ strategy })} />
      </div>
    </Section>

    <Section title={tx('节奏')} foot={tx('各来源的「主动监测」开关在来源设置中单独管理。')}>
      <Row label={tx('最大并发任务数')}>
        <NumberInput key={`c${s.budget.concurrent}`} min={1} max={10} defaultValue={s.budget.concurrent} onBlur={e => budget('concurrent', e.target.value)} aria-label={tx('最大并发任务数')} />
      </Row>
      <Row label={tx('每日最大启动任务数')}>
        <NumberInput key={`d${s.budget.daily}`} min={1} max={200} defaultValue={s.budget.daily} onBlur={e => budget('daily', e.target.value)} aria-label={tx('每日最大启动任务数')} />
      </Row>
      <Row label={tx('忽略的账号')} sub={tx('使用逗号分隔，例如机器人账号')}>
        <TextInput value={ignore} placeholder="dependabot, renovate" onChange={e => setIgnore(e.target.value)}
          onBlur={() => { const list = ignore.split(/[,，]/).map(x => x.trim()).filter(Boolean); if (list.join() !== s.ignoreActors.join()) saveProactive.mutate({ ignoreActors: list }) }} />
      </Row>
      {quiet && <Row label={tx('安静时间')} sub={tx('这段时间暂停通知，待确认事项除外')}>
        <span className={cx('flex items-center gap-1 text-[13px]', !quiet.on && 'text-faint')}>
          <input type="time" aria-label={tx('从')} value={quiet.from} onChange={e => e.target.value && setQuiet({ from: e.target.value })} className="h-[30px] rounded-[8px] border border-line bg-card px-1.5 text-[13px] outline-none" />
          –
          <input type="time" aria-label={tx('到')} value={quiet.to} onChange={e => e.target.value && setQuiet({ to: e.target.value })} className="h-[30px] rounded-[8px] border border-line bg-card px-1.5 text-[13px] outline-none" />
        </span>
        <Toggle label={tx('安静时间')} checked={quiet.on} onChange={on => setQuiet({ on })} />
      </Row>}
      {attention && <Row label={tx('提醒与后台检查')} sub={attention.muted ? tx('已静音：普通提醒停止，后台检查照常') : tx('普通提醒开启；静音只停普通提醒，暂停后台检查在右侧「活动」里按范围设。')}>
        <span className={cx('text-[12px]', attention.muted ? 'text-warn' : 'text-faint')}>{attention.pauses.length ? tx('已暂停 {0} 项后台检查', attention.pauses.length) : tx('无暂停')}</span>
      </Row>}
    </Section>
    {saveProactive.error && strategy === s.strategy && <Foot><span className="text-danger">{(saveProactive.error as Error).message}</span></Foot>}
  </Page>
}
