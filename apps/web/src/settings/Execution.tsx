/**
 * 安全和执行 (Figma v7, 23 · I; was 规则与审核 + 执行环境): how many things run at once, command timeouts, the Docker sandbox,
 * blocked commands, and the regex shortcuts the reviewer applies before thinking. The rules in your own words and who decides
 * live in the right pane's 权限; the record of every decision in 数据和隐私 · 原始记录.
 * 执行环境 (Figma 32): whether commands run on the cloud computer (default when one is connected) or on this machine, the
 * computer's state with 唤醒, and the browsers 糯糯 has open there. Provider settings (API key, machine) stay in 插件.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Cloud, Globe, Puzzle } from 'lucide-react'
import { api, safeExternalUrl, type ComputerBrowser, type ComputerView, type ExecutionSettings, type ReviewSettings } from '../api'
import { Area, Block, Btn, Choice, NumberInput, Page, Pill, Row, SaveBar, Section, TextInput } from './kit'
import { tx } from '../i18n'

const narrowRow = 'max-sm:flex-wrap max-sm:gap-y-2 max-sm:[&>*:last-child]:w-full max-sm:[&>*:last-child]:justify-start'
const narrowChoice = 'max-sm:!w-full max-sm:[&>button]:!min-w-0 max-sm:[&>button]:!h-auto max-sm:[&>button]:!whitespace-normal max-sm:[&>button]:!px-1.5 max-sm:[&>button]:!py-1 max-sm:[&>button]:!leading-4'

export function Execution() {
  const qc = useQueryClient()
  const query = useQuery({ queryKey: ['execution'], queryFn: () => api.get<{ settings: ExecutionSettings; defaults: ExecutionSettings }>('/settings/execution') })
  const [base, setDraft] = useState<ExecutionSettings | null>(null)
  const [blocked, setBlocked] = useState('')
  useEffect(() => { if (query.data) { setDraft(query.data.settings); setBlocked(query.data.settings.blockedCommands.join('\n')) } }, [query.data])
  const save = useMutation({ mutationFn: (s: ExecutionSettings) => api.put('/settings/execution', s), onSuccess: () => qc.invalidateQueries({ queryKey: ['execution'] }) })
  if (!base || !query.data) return <Page title={tx('安全和执行')}><div /></Page>
  const draft = { ...base, blockedCommands: blocked.split(/\s+/).filter(Boolean) }
  const dirty = JSON.stringify(draft) !== JSON.stringify(query.data.settings)
  const num = (k: 'maxWorkers' | 'foregroundSeconds' | 'timeoutMinutes') => ({ value: draft[k], onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, [k]: Number(e.target.value) }) })
  const sandbox = (patch: Partial<ExecutionSettings['sandbox']>) => setDraft({ ...draft, sandbox: { ...draft.sandbox, ...patch } })
  return <Page title={tx('安全和执行')}>
    <Environment value={draft.environment ?? 'auto'} onChange={environment => setDraft({ ...draft, environment })} />
    <Section title={tx('任务')} foot={tx('每个任务使用独立工作目录。文件夹访问权限在右侧「权限」中设置。')}>
      <Row label={tx('同时执行的任务数')} sub={tx('始终为消息保留 1 个并发名额')}><NumberInput min={1} max={16} {...num('maxWorkers')} aria-label={tx('同时执行的任务数')} /></Row>
      <Row className={narrowRow} label={tx('命令转入后台等待时间')} sub={tx('超过后命令在后台继续，任务继续处理其他工作')}><NumberInput min={1} max={600} suffix={tx('秒')} className="w-[96px]" {...num('foregroundSeconds')} aria-label={tx('命令转入后台等待时间')} /></Row>
      <Row className={narrowRow} label={tx('单条命令超时时间')}><NumberInput min={1} suffix={tx('分钟')} className="w-[108px]" {...num('timeoutMinutes')} aria-label={tx('单条命令超时时间')} /></Row>
    </Section>
    <Section title={tx('Docker 沙箱')} foot={tx('沙箱可访问任务工作目录、已授权文件夹（按授权读写）和只读上传文件。')}>
      <Row className={narrowRow} label={tx('适用范围')}>
        <Choice label={tx('适用范围')} value={draft.sandbox.mode} onChange={mode => sandbox({ mode })} options={[{ id: 'off', label: tx('关闭') }, { id: 'external', label: tx('外部来源任务') }, { id: 'all', label: tx('所有任务') }]} className={narrowChoice} />
      </Row>
      <Row className={narrowRow} label={tx('镜像')}><TextInput className="font-mono max-sm:!w-full" value={draft.sandbox.image} onChange={e => sandbox({ image: e.target.value })} /></Row>
      <Row className={narrowRow} label={tx('网络')}><Choice label={tx('网络')} value={draft.sandbox.network} onChange={network => sandbox({ network })} options={[{ id: 'bridge', label: tx('允许联网') }, { id: 'none', label: tx('断网') }]} className={narrowChoice} /></Row>
    </Section>
    <Section title={tx('禁止的命令')} foot={tx('按命令名拦截明显误操作，不构成隔离边界；详细权限规则在右侧「权限」中设置。')}>
      <Block>
        <div className="mb-2.5 text-sm">{tx('每行一个命令名')}</div>
        <Area className="font-mono" value={blocked} onChange={e => setBlocked(e.target.value)} />
      </Block>
    </Section>
    <SaveBar dirty={dirty} pending={save.isPending} error={save.error} onReset={() => { setDraft(query.data!.settings); setBlocked(query.data!.settings.blockedCommands.join('\n')) }} onSave={() => save.mutate(draft)} />
    <Patterns />
  </Page>
}

/** 执行环境: the choice, each cloud computer with its state, and 糯糯's browsers on it. */
function Environment({ value, onChange }: { value: 'auto' | 'local'; onChange(v: 'auto' | 'local'): void }) {
  const list = useQuery({ queryKey: ['computers'], queryFn: () => api.get<{ computers: ComputerView[] }>('/computers'), refetchInterval: 30_000 })
  if (!list.data) return null
  const computers = list.data.computers
  if (!computers.length) return <Section title={tx('执行环境')} foot={tx('云电脑提供 Linux 环境，可联网、安装软件、运行 Docker，并支持多个浏览器。')}>
    <Row className={narrowRow} label={tx('命令执行位置')} sub={tx('请先安装云电脑插件（如 Instabox）。')}>
      <Choice label={tx('命令执行位置')} value="local" onChange={() => {}} options={[{ id: 'auto', label: tx('云电脑') }, { id: 'local', label: tx('本机') }]} className="pointer-events-none opacity-60 max-sm:w-full" />
    </Row>
    <Row href="#/settings/plugins" icon={<Puzzle size={17} />} label={tx('安装云电脑插件')} sub={<>{tx('在「插件 → 安装插件」里填')} <span className="font-mono">cyDione/nuonuo/tree/main/plugins/instabox</span></>} />
  </Section>
  const anyDesktop = computers.some(c => Boolean(c.capabilities?.desktop))
  return <Section title={tx('执行环境')} foot={anyDesktop ? tx('空闲时休眠，打开桌面时唤醒。API key 在「插件」设置。') : tx('空闲时休眠，使用前唤醒。API key 和设备在「插件」设置。')}>
    <Row className={narrowRow} label={tx('命令执行位置')} sub={value === 'local' ? tx('任务命令在本机运行；需要联网或 Docker 时可使用云电脑') : tx('任务命令默认在云电脑运行，可联网并使用 Docker，无法访问本机文件夹')}>
      <Choice label={tx('命令执行位置')} value={value} onChange={onChange} options={[{ id: 'auto', label: tx('云电脑') }, { id: 'local', label: tx('本机') }]} className="max-sm:w-full" />
    </Row>
    {computers.map(c => <Computer key={c.id} computer={c} />)}
  </Section>
}

function Computer({ computer: c }: { computer: ComputerView }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const wake = useMutation({ mutationFn: () => api.post(`/computers/${encodeURIComponent(c.id)}/wake`, {}), onSettled: () => qc.invalidateQueries({ queryKey: ['computers'] }) })
  const openDesktop = useMutation({
    mutationFn: () => api.post<{ ok: boolean; url: string | null }>(`/computers/${encodeURIComponent(c.id)}/desktop`, { viewOnly: true }),
    onSuccess: r => { const safe = safeExternalUrl(r.url); if (safe) window.open(safe, '_blank', 'noopener,noreferrer') },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['computers'] })
      void qc.invalidateQueries({ queryKey: ['browsers'] })
    },
  })
  const hasDesktop = Boolean(c.capabilities?.desktop)
  const ready = c.state === 'ready'
  const browsers = useQuery({ queryKey: ['computer-browsers', c.id], queryFn: () => api.get<{ browsers: ComputerBrowser[]; asleep?: boolean }>(`/computers/${encodeURIComponent(c.id)}/browsers`), enabled: ready, refetchInterval: open ? 15_000 : false })
  const close = useMutation({ mutationFn: (name: string) => api.post(`/computers/${encodeURIComponent(c.id)}/browsers/${encodeURIComponent(name)}/close`, {}), onSettled: () => qc.invalidateQueries({ queryKey: ['computer-browsers', c.id] }) })
  const minutes = c.retryAfterSeconds ? Math.max(1, Math.ceil(c.retryAfterSeconds / 60)) : 0
  const status = wake.isPending || c.state === 'waking' ? <Pill tone="warn">{tx('正在唤醒')}</Pill>
    : ready ? <Pill tone="ok">{tx('在线')}</Pill>
    : c.state === 'unconfigured' ? <><Pill tone="danger">{tx('未配置')}</Pill><a href="#/settings/plugins" className="inline-flex h-[28px] items-center rounded-[8px] border border-line bg-card px-3 text-[13px] font-medium hover:border-faint">{tx('去设置')}</a></>
    : minutes ? <Pill tone="warn">{tx('冷却中 · {0} 分钟后可用', minutes)}</Pill>
    : c.state === 'error' ? <><Pill tone="danger">{tx('连接失败')}</Pill><Btn onClick={() => wake.mutate()}>{tx('重试')}</Btn></>
    : <><Pill>{c.state === 'off' ? tx('关机') : tx('休眠中')}</Pill><Btn onClick={() => wake.mutate()}>{tx('唤醒')}</Btn></>
  const actionError = (openDesktop.error as Error | null)?.message ?? (wake.error as Error | null)?.message
  const sub = c.state === 'unconfigured' || c.state === 'error' ? actionError ?? c.detail ?? tx('请在插件设置中配置 API Key')
    : actionError ?? [c.name, tx('工作区 {0}', c.workspace)].filter(Boolean).join(' · ')
  const list = browsers.data?.browsers ?? []
  const tabs = list.reduce((n, b) => n + b.tabs.length, 0)
  return <>
    <Row className={narrowRow} icon={<Cloud size={17} />} label={c.title} sub={<span className={openDesktop.error ? 'line-clamp-1 text-danger' : 'line-clamp-1'}>{sub}</span>}>
      {status}
      {hasDesktop && c.state !== 'unconfigured' && (
        <Btn onClick={() => openDesktop.mutate()} disabled={openDesktop.isPending || Boolean(minutes)}>
          {openDesktop.isPending ? tx('正在打开…') : tx('打开桌面')}
        </Btn>
      )}
    </Row>
    {c.state !== 'unconfigured' && <>
      <button type="button" onClick={() => ready && setOpen(o => !o)} aria-expanded={ready ? open : undefined} disabled={!ready}
        className="flex min-h-[52px] w-full items-center gap-3 py-2.5 text-left disabled:cursor-default">
        <span className="flex size-5 shrink-0 items-center justify-center"><Globe size={17} /></span>
        <span className="min-w-0 flex-1"><span className="block text-sm">{tx('浏览器')}</span><span className="mt-0.5 block text-xs text-muted">{hasDesktop ? tx('云桌面中打开，右侧「浏览器」可查看或接管') : tx('无头运行，不显示在本机桌面')}</span></span>
        <span className="shrink-0 text-[13px] text-muted">{!ready ? tx('在线后可查看') : browsers.isLoading ? '…' : list.length ? tx('{0} 个浏览器 · {1} 个标签页', list.length, tabs) : tx('无打开的浏览器')}</span>
        {ready && (open ? <ChevronDown size={16} className="shrink-0 text-faint" /> : <ChevronRight size={16} className="shrink-0 text-faint" />)}
      </button>
      {open && ready && list.map(b => <Block key={b.name} className="pl-8">
        <div className="flex items-center gap-2">
          <Globe size={14} className="shrink-0 text-muted" />
          <span className="font-mono text-[13px]">{b.name}</span>
          <span className="text-xs text-faint">{tx('{0} 个标签页', b.tabs.length)}</span>
          <span className="flex-1" />
          <Btn onClick={() => close.mutate(b.name)} disabled={close.isPending && close.variables === b.name}>{tx('关闭')}</Btn>
        </div>
        {b.tabs.map(t => <div key={t.name} className="mt-1.5 flex min-w-0 items-baseline gap-2 pl-[22px] text-xs">
          <span className="shrink-0 font-mono text-faint">{t.name}</span>
          <span className="truncate">{t.title || t.url}</span>
          <span className="truncate font-mono text-faint">{t.url}</span>
        </div>)}
      </Block>)}
    </>}
  </>
}

const lines = (v: string) => v.split('\n').map(s => s.trim()).filter(Boolean)

/** 审核捷径: regexes that allow or block before the reviewer thinks about it. For technical users; closed by default. */
function Patterns() {
  const qc = useQueryClient()
  const query = useQuery({ queryKey: ['review'], queryFn: () => api.get<{ settings: ReviewSettings; defaults: ReviewSettings }>('/settings/review') })
  const saved = query.data?.settings
  const [draft, setDraft] = useState<{ allow: string; deny: string } | null>(null)
  const [open, setOpen] = useState<'allow' | 'deny' | null>(null)
  const text = (s: Pick<ReviewSettings, 'allow' | 'deny'>) => ({ allow: s.allow.join('\n'), deny: s.deny.join('\n') })
  useEffect(() => { if (saved) setDraft(text(saved)) }, [JSON.stringify(saved && text(saved))])
  const save = useMutation({ mutationFn: (s: ReviewSettings) => api.put('/settings/review', s), onSuccess: () => qc.invalidateQueries({ queryKey: ['review'] }) })
  if (!saved || !draft) return null
  const next = { ...saved, allow: lines(draft.allow), deny: lines(draft.deny) }
  const dirty = JSON.stringify(text(next)) !== JSON.stringify(text(saved))
  const regex = (key: 'allow' | 'deny', label: string) => <>
    <Row label={label} sub={tx('正则，每行一条')} onClick={() => setOpen(o => (o === key ? null : key))}><span className="text-[13px] text-muted">{tx('{0} 条', lines(draft[key]).length)}</span></Row>
    {open === key && <Block><Area className="font-mono" value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })}
      placeholder={key === 'allow' ? '^git push origin nuonuo/' : 'push .*\\b(main|master)\\b'} /></Block>}
  </>
  return <>
    <Section title={tx('审核匹配规则')} foot={tx('匹配这些正则的命令将跳过模型审核。读取密码和密钥的命令始终禁止，无法修改。')}>
      {regex('allow', tx('直接放行'))}
      {regex('deny', tx('直接拦截'))}
    </Section>
    <SaveBar dirty={dirty} pending={save.isPending} error={save.error} onReset={() => setDraft(text(saved))} onSave={() => save.mutate(next)} />
  </>
}
