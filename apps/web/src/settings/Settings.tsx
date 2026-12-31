/**
 * 设置窗口 (Figma v6, section 21; ⌘,): the whole window, with its own sidebar. 返回聊天 at the top (or Esc) goes back to
 * where you were; 搜索设置 narrows the list. Five groups: 助理 · 连接 · 安全 · 模型 · 应用. Pages here have no motion.
 * What lives elsewhere stays there (Figma v7): name, look, personality, soul and memory in the right pane's 它是谁; what it
 * may do on its own and the rules in the right pane's 权限. 主动程度, 点子, the sandbox and raw records are here (主动,
 * 安全和执行, 数据和隐私).
 */
import { Activity, AlarmClock, Bell, ChevronLeft, ChevronRight, Cpu, Info, Keyboard, KeyRound, Lock, Mic, Plug, Puzzle, Search, Server, Settings as Cog, ShieldCheck, Smile } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { leaveSettings, type SettingsTab } from '../route'
import { isMacDesktop } from '../shell'
import { returnFocusIfInside, useCollapsibleGroup, useGroupSelection } from '../group-collapse'
import { cx } from '../ui'
import { tx } from '../i18n'

const AssistantPage = lazy(() => import('./Assistant').then(m => ({ default: m.AssistantPage })))
const Routines = lazy(() => import('./Routines').then(m => ({ default: m.Routines })))
const Sources = lazy(() => import('./Sources').then(m => ({ default: m.Sources })))
const Plugins = lazy(() => import('./Plugins').then(m => ({ default: m.Plugins })))
const Mcp = lazy(() => import('./Mcp').then(m => ({ default: m.Mcp })))
const Credentials = lazy(() => import('./Credentials').then(m => ({ default: m.Credentials })))
const Execution = lazy(() => import('./Execution').then(m => ({ default: m.Execution })))
const Providers = lazy(() => import('./Providers').then(m => ({ default: m.Providers })))
const Roles = lazy(() => import('./Roles').then(m => ({ default: m.Roles })))
const Usage = lazy(() => import('./Usage').then(m => ({ default: m.Usage })))
const General = lazy(() => import('./General').then(m => ({ default: m.General })))
const Notifications = lazy(() => import('./Notifications').then(m => ({ default: m.Notifications })))
const Voice = lazy(() => import('./Voice').then(m => ({ default: m.Voice })))
const Shortcuts = lazy(() => import('./Shortcuts').then(m => ({ default: m.Shortcuts })))
const DataPrivacy = lazy(() => import('./DataPrivacy').then(m => ({ default: m.DataPrivacy })))
const System = lazy(() => import('./System').then(m => ({ default: m.System })))

/** Each page, with the words on it that 搜索设置 should find. */
type Tab = { id: SettingsTab; label: string; icon: ReactNode; words: string }
type Group = { key: string; title: string; tabs: Tab[] }
const GROUPS: Group[] = [
  { key: 'assistant', title: tx('助理'), tabs: [
    { id: 'persona', label: tx('主动'), icon: <Smile size={17} />, words: tx('主动 主动程度 主动模式 仅观察 主动执行 只留意 点子 策略 节奏 并发 每天 忽略 账号 安静时间 心境 个性 心情 情绪 日记 姿态') },
    { id: 'routines', label: tx('定时任务'), icon: <AlarmClock size={17} />, words: tx('定时 cron 每天 简报 周报 提醒') },
  ] },
  { key: 'connect', title: tx('连接'), tabs: [
    { id: 'sources', label: tx('来源'), icon: <Plug size={17} />, words: tx('GitHub Gmail Telegram 飞书 Discord 企业微信 钉钉 Slack RSS 授权 唤起词 仓库 同步 主动监测 主动留意') },
    { id: 'plugins', label: tx('插件'), icon: <Puzzle size={17} />, words: tx('第三方 插件 plugins') },
    { id: 'mcp', label: tx('MCP 工具'), icon: <Server size={17} />, words: tx('MCP 工具 服务 notion filesystem') },
    { id: 'credentials', label: tx('凭据'), icon: <KeyRound size={17} />, words: tx('凭据 账号 密码 API Key 密钥 域名 认证头 每次询问 永久允许') },
  ] },
  { key: 'security', title: tx('安全'), tabs: [
    { id: 'execution', label: tx('安全和执行'), icon: <ShieldCheck size={17} />, words: tx('审核 放行 拦截 正则 并发 超时 命令 Docker 沙箱 镜像 网络 禁止 云电脑 执行环境 本机 浏览器 Instabox 唤醒') },
  ] },
  { key: 'models', title: tx('模型'), tabs: [
    { id: 'providers', label: tx('模型供应商'), icon: <KeyRound size={17} />, words: tx('API key 密钥 Base URL 网关 价格 连通 OpenAI Anthropic') },
    { id: 'roles', label: tx('分层模型'), icon: <Cpu size={17} />, words: tx('主 Agent 执行 子任务 过滤 审核 看门狗 摘要 向量 视觉 备用 预算') },
    { id: 'usage', label: tx('用量'), icon: <Activity size={17} />, words: tx('调用 token 费用 缓存') },
  ] },
  { key: 'apps', title: tx('应用'), tabs: [
    { id: 'general', label: tx('通用'), icon: <Cog size={17} />, words: tx('外观 浅色 深色 主题色 颜色 开机 启动 菜单栏 关掉窗口 语言 字号 动态效果') },
    { id: 'notifications', label: tx('通知'), icon: <Bell size={17} />, words: tx('通知 价格 动态 点子 确认 横幅 声音 Dock 数字 测试') },
    { id: 'voice', label: tx('语音'), icon: <Mic size={17} />, words: tx('语音 输入 识别 语言 自动发送 朗读 声音 语速') },
    { id: 'shortcuts', label: tx('快捷键'), icon: <Keyboard size={17} />, words: tx('快捷键 主窗口 快问 搜索 新侧聊 主聊 右侧栏') },
    { id: 'data', label: tx('数据和隐私'), icon: <Lock size={17} />, words: tx('数据目录 隐私 聊天记录 保留 原始记录 事件 审计 审核记录 导出 清除 记忆') },
    { id: 'system', label: tx('系统和更新'), icon: <Info size={17} />, words: tx('版本 更新 渠道 服务 重启 密钥 网页版 局域网 端口 看门狗 环境检查') },
  ] },
]
const TABS = GROUPS.flatMap(g => g.tabs)

/** One sidebar group: independently collapsible, opens on deep link / current page, temp-expands while searching. */
function SettingsGroup({ group, currentId, searching }: { group: Group; currentId: SettingsTab; searching: boolean }) {
  const containsCurrent = group.tabs.some(t => t.id === currentId)
  const state = useCollapsibleGroup(`settings:${group.key}`, containsCurrent, { searchActive: searching, hasMatch: true })
  const panel = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLButtonElement>(null)
  const open = searching ? true : state.open
  return <div className="mt-4 first:mt-1">
    <button
      ref={head}
      {...state.headerProps}
      aria-expanded={open}
      onClick={() => {
        if (searching) return
        if (state.open) returnFocusIfInside(panel.current, head.current)
        state.toggle()
      }}
      className={cx(
        'flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium',
        searching ? 'cursor-default text-muted' : 'text-muted hover:bg-card/50 hover:text-fg',
      )}
    >
      {!searching && <ChevronRight size={12} className={cx('shrink-0 transition-transform duration-150', open && 'rotate-90')} />}
      <span>{group.title}</span>
      <span className="font-normal text-faint tabular-nums">{group.tabs.length}</span>
      <span className="flex-1" />
      {!open && containsCurrent && <span className="text-[11px] font-normal text-accent">{tx('当前')}</span>}
    </button>
    <div ref={panel} id={state.panelId} hidden={!open} className="mt-0.5 space-y-0.5">
      {group.tabs.map(t => <a key={t.id} href={`#/settings/${t.id}`} aria-current={t.id === currentId ? 'page' : undefined}
        className={cx('flex h-[32px] items-center gap-2.5 rounded-xl px-2.5 text-sm', t.id === currentId ? 'bg-card font-medium text-fg shadow-2xs ring-1 ring-[var(--ceramic-border)]' : 'text-muted hover:bg-card/60 hover:text-fg')}>
        <span className="shrink-0 text-fg">{t.icon}</span>{t.label}</a>)}
    </div>
  </div>
}

export function Settings({ tab, item }: { tab: SettingsTab; item?: string }) {
  const current = TABS.find(t => t.id === tab) ?? TABS[0]!
  const [q, setQ] = useState('')
  const term = q.trim().toLowerCase()
  const searching = term.length > 0
  const groups = useMemo(() => {
    if (!term) return GROUPS
    return GROUPS.map(g => ({ ...g, tabs: g.tabs.filter(t => `${g.title} ${t.label} ${t.words}`.toLowerCase().includes(term)) })).filter(g => g.tabs.length)
  }, [term])
  const currentGroupKey = GROUPS.find(g => g.tabs.some(t => t.id === current.id))?.key ?? GROUPS[0]!.key
  useGroupSelection('settings', current.id, `settings:${currentGroupKey}`, { clearOnUnmount: true })

  // Esc goes back to the parent settings list when an item is open, or back to the chat otherwise.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role="dialog"]')) return
      const el = document.activeElement as HTMLElement | null
      if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) { el.blur(); return }
      if (item) { location.hash = `#/settings/${tab}`; return }
      leaveSettings()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [tab, item])
  useEffect(() => { document.getElementById('settings-main')?.scrollTo(0, 0) }, [tab, item])

  return <div className="settings-static sky-stage flex h-dvh">
    <nav aria-label={tx('设置')} className="settings-nav flex w-[238px] shrink-0 flex-col max-md:hidden">
      <div className={cx('drag flex h-[52px] shrink-0 items-center px-3', isMacDesktop ? 'justify-end pl-[84px]' : 'justify-start')}>
        <button type="button" onClick={leaveSettings} className="no-drag flex h-[30px] items-center gap-0.5 rounded-full border border-[var(--ceramic-border)] bg-card pr-3 pl-2 text-[13px] font-medium shadow-2xs hover:opacity-85">
          <ChevronLeft size={16} />{tx('返回聊天')} </button>
      </div>
      <div className="px-3 pb-2">
        <label className="flex h-[34px] items-center gap-2 rounded-full border border-[var(--ceramic-border)] bg-card/85 px-3 text-muted shadow-2xs">
          <Search size={14} className="shrink-0" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder={tx('搜索设置')} aria-label={tx('搜索设置')} className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-faint" />
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4">
        {groups.map(g => <SettingsGroup key={g.key} group={g} currentId={current.id} searching={searching} />)}
        {!groups.length && <p className="px-2.5 pt-3 text-xs text-faint">{tx('没有找到「{0}」', q.trim())}</p>}
      </div>
    </nav>

    <div id="settings-main" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      {/* Phones: back, and the pages as a list. */}
      <div className="sticky top-0 z-10 flex items-center gap-2 bg-bg/85 px-4 pt-[env(safe-area-inset-top)] backdrop-blur md:hidden">
        <button type="button" onClick={leaveSettings} className="flex h-12 items-center gap-0.5 text-sm"><ChevronLeft size={18} />{tx('返回')}</button>
        <select aria-label={tx('设置分区')} className="ml-auto h-9 rounded-[10px] bg-sunken px-2 text-sm" value={current.id} onChange={e => { location.hash = `/settings/${e.target.value}` }}>
          {GROUPS.map(g => <optgroup key={g.key} label={g.title}>{g.tabs.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}</optgroup>)}
        </select>
      </div>
      <div className={cx('mx-auto px-4 pt-8 pb-16 md:px-8 md:pt-[52px]', tab === 'usage' ? 'max-w-[1080px]' : 'max-w-[720px]')}>
        <Suspense fallback={null}>
          {tab === 'persona' && <AssistantPage />}
          {tab === 'routines' && <Routines />}
          {tab === 'sources' && <Sources {...(item ? { item } : {})} />}
          {tab === 'plugins' && <Plugins />}
          {tab === 'mcp' && <Mcp {...(item ? { item } : {})} />}
          {tab === 'credentials' && <Credentials />}
          {tab === 'execution' && <Execution />}
          {tab === 'providers' && <Providers {...(item ? { item } : {})} />}
          {tab === 'roles' && <Roles {...(item ? { item } : {})} />}
          {tab === 'usage' && <Usage />}
          {tab === 'general' && <General />}
          {tab === 'notifications' && <Notifications />}
          {tab === 'voice' && <Voice />}
          {tab === 'shortcuts' && <Shortcuts />}
          {tab === 'data' && <DataPrivacy />}
          {tab === 'system' && <System />}
        </Suspense>
      </div>
    </div>
  </div>
}
