/**
 * 数据和隐私 (Figma 21 · 15): where everything is kept (only on this computer), how long chats are kept, the raw records
 * (events and review decisions, v7), exporting it all, and clearing memories or chats. Clearing asks first and cannot be undone.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, type Health, type PrivacySettings } from '../api'
import { authedFetch } from '../connection'
import { desktop, isMacDesktop } from '../shell'
import { Btn, Page, Row, Section, SelectInput } from './kit'
import { RawRecords } from './RawRecords'
import { tx } from '../i18n'

const KEEP: { id: PrivacySettings['keep']; label: string }[] = [{ id: 'forever', label: tx('一直保留') }, { id: '365', label: tx('一年') }, { id: '90', label: tx('90 天') }, { id: '30', label: tx('30 天') }]

export function DataPrivacy() {
  const qc = useQueryClient()
  const health = useQuery({ queryKey: ['health'], queryFn: () => api.get<Health>('/health') }).data
  const privacy = useQuery({ queryKey: ['privacy'], queryFn: () => api.get<{ settings: PrivacySettings }>('/settings/privacy') }).data?.settings
  const setKeep = useMutation({ mutationFn: (keep: PrivacySettings['keep']) => api.put('/settings/privacy', { keep }), onSettled: () => qc.invalidateQueries({ queryKey: ['privacy'] }) })
  const [copied, setCopied] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const clearMemories = useMutation({ mutationFn: () => api.del<{ removed: number }>('/memories'),
    onSuccess: r => { setDone(tx('已清除 {0} 条记忆。', r?.removed ?? 0)); qc.invalidateQueries({ queryKey: ['memories'] }) } })
  const clearChats = useMutation({ mutationFn: () => api.del<{ removed: number }>('/conversations'),
    onSuccess: r => { setDone(tx('已清除 {0} 条聊天记录。', r?.removed ?? 0)); qc.invalidateQueries() } })
  const reveal = async () => {
    if (!health?.home) return
    if (desktop?.reveal) { await desktop.reveal(health.home); return }
    await navigator.clipboard?.writeText(health.home).catch(() => {})
    setCopied(true)
  }
  const exportData = async () => {
    const res = await authedFetch('/export')
    if (!res.ok) return
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `nuonuo-export-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  }
  return <Page title={tx('数据和隐私')}>
    <Section title={tx('存储位置')}>
      <Row label={tx('数据目录')} sub={<span className="font-mono break-all">{health?.home ?? '…'}</span>}>
        <Btn onClick={reveal} disabled={!health}>{desktop?.reveal ? (isMacDesktop ? tx('在访达中显示') : tx('打开文件夹')) : copied ? tx('已复制') : tx('复制路径')}</Btn>
      </Row>
      <Row label={tx('本地存储')} sub={tx('聊天、记忆和文件保存在本机；调用模型时，仅将相关对话发送给所选的模型服务')} />
    </Section>
    {privacy && <Section title={tx('记录')} foot={tx('每小时清理超过保留期限的消息；主聊保留，但早期消息会被移除。')}>
      <Row label={tx('聊天记录保留')}>
        <SelectInput value={privacy.keep} onChange={e => { const keep = e.target.value as PrivacySettings['keep']; if (keep === 'forever' || confirm(tx('超过{0}的聊天记录会被删掉，不能恢复。继续？', KEEP.find(k => k.id === keep)!.label))) setKeep.mutate(keep) }}>
          {KEEP.map(k => <option key={k.id} value={k.id}>{k.label}</option>)}
        </SelectInput>
      </Row>
    </Section>}
    <RawRecords />
    <Section title={tx('导出和清除')} foot={done ?? tx('清除后无法恢复。如需备份，请先导出。')}>
      <Row label={tx('导出全部数据')} sub={tx('将聊天、记忆、目标、动态、定时任务和任务记录导出为一个 JSON 文件；不含 API Key')}>
        <Btn onClick={() => void exportData()}>{tx('导出')}</Btn>
      </Row>
      <Row label={tx('清除全部记忆')} sub={tx('已保存的关于你的记忆，包括待确认项')}>
        <Btn tone="danger" disabled={clearMemories.isPending} onClick={() => { if (confirm(tx('清除已保存的全部记忆？不能恢复。'))) clearMemories.mutate() }}>{tx('清除')}</Btn>
      </Row>
      <Row label={tx('清除全部聊天')} sub={tx('删除所有侧聊并清空主聊；进行中的任务将停止')}>
        <Btn tone="danger" disabled={clearChats.isPending} onClick={() => { if (confirm(tx('清除全部聊天记录？所有侧聊将被删除，主聊将被清空，进行中的任务将停止。此操作不可恢复。'))) clearChats.mutate() }}>{tx('清除')}</Btn>
      </Row>
      {(clearMemories.error || clearChats.error) && <Row label={<span className="text-danger">{((clearMemories.error ?? clearChats.error) as Error).message}</span>} />}
    </Section>
  </Page>
}
