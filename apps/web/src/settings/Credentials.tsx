/**
 * 凭据 (设置 → 连接 → 凭据): saved API keys and login accounts. Secrets go straight to the daemon's encrypted store and
 * never come back; every credential asks first by default. The 「其他连接凭据」 group is a read-only summary with links
 * to the pages that own providers, sources, plugins and MCP services.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound, Plus } from 'lucide-react'
import { useState } from 'react'
import {
  api,
  credentialSecretHint,
  defaultCredentialPolicy,
  parseHostsInput,
  type CredentialAuthConfig,
  type CredentialKind,
  type CredentialPolicy,
  type CredentialView,
  type CredentialsResponse,
} from '../api'
import { useConnection } from '../connection'
import { Area, Block, Btn, Choice, Page, Pill, Row, Section, TextInput } from './kit'
import { tx } from '../i18n'

type EditorMode = 'new' | 'edit' | 'rotate'
type Editor = { mode: EditorMode; id?: string }

interface Draft {
  name: string
  service: string
  kind: CredentialKind
  account: string
  hostsText: string
  scheme: CredentialAuthConfig['scheme']
  headerName: string
  policy: CredentialPolicy
}

const sameHosts = (a: readonly string[], b: readonly string[]) => {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every(h => set.has(h))
}

const kindLabel = (kind: CredentialKind) => (kind === 'login' ? tx('账号与密码') : 'API Key')
const policyLabel = (policy: CredentialPolicy) => (policy === 'always' ? tx('永久允许') : tx('每次询问'))

function draftOf(c?: CredentialView): Draft {
  return {
    name: c?.name ?? '',
    service: c?.service ?? '',
    kind: c?.kind ?? 'api_key',
    account: c?.account ?? '',
    hostsText: (c?.hosts ?? []).join('\n'),
    scheme: c?.authConfig?.scheme ?? 'bearer',
    headerName: c?.authConfig?.headerName ?? '',
    policy: c?.policy ?? defaultCredentialPolicy(),
  }
}

function useIsAdmin(): boolean {
  const scopes = useConnection().scopes
  return scopes.length === 0 || scopes.includes('admin')
}

export function Credentials() {
  const isAdmin = useIsAdmin()
  if (!isAdmin) {
    return <Page title={tx('凭据')}>
      <Section>
        <Row icon={<KeyRound size={18} />} label={tx('请在管理员设备查看和管理凭据')} />
      </Section>
    </Page>
  }
  return <CredentialsAdmin />
}

function CredentialsAdmin() {
  const qc = useQueryClient()
  const query = useQuery({
    queryKey: ['credentials'],
    queryFn: () => api.get<CredentialsResponse>('/credentials'),
  })
  const [editor, setEditor] = useState<Editor | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const del = useMutation({
    mutationFn: (id: string) => api.del(`/credentials/${encodeURIComponent(id)}`),
    onSuccess: () => {
      setConfirmDelete(null)
      setEditor(current => (current?.id && current.id === confirmDelete ? null : current))
      void qc.invalidateQueries({ queryKey: ['credentials'] })
      void qc.invalidateQueries({ queryKey: ['grants'] })
    },
  })
  if (!query.data) {
    return <Page title={tx('凭据')}>
      {query.error ? <Section><Row label={tx('读取凭据失败')} sub={(query.error as Error).message} /></Section> : <div />}
    </Page>
  }
  const { credentials, connections } = query.data
  const selected = editor?.id ? credentials.find(c => c.id === editor.id) : undefined
  const sourcesText = connections.authorizedSources.length
    ? tx('已授权：{0}', connections.authorizedSources.map(s => (s.account ? `${s.title}（${s.account}）` : s.title)).join('、'))
    : tx('暂无已授权来源')
  return <Page
    title={tx('凭据')}
    action={<Btn tone="ink" className="h-[32px] rounded-[10px]" onClick={() => { setConfirmDelete(null); setEditor({ mode: 'new' }) }}><Plus size={15} />{tx('新增凭据')}</Btn>}
  >
    <Section title={tx('已保存凭据')} foot={tx('永久允许仅限绑定域名读取或登录填表，外部写操作与付款仍需按审核规则确认。')}>
      {credentials.map(c => <div key={c.id} className="border-b border-line/60 py-3 last:border-b-0">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-[1_1_12rem]">
            <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
              <span className="min-w-0 truncate">{c.name}</span>
              <Pill tone={c.policy === 'always' ? 'accent' : 'neutral'}>{policyLabel(c.policy)}</Pill>
            </div>
            <div className="mt-0.5 text-xs break-words text-muted">
              {c.service} · {kindLabel(c.kind)}
              {c.account ? ` · ${c.account}` : ''} · {credentialSecretHint(c)}
            </div>
            <div className="mt-0.5 text-xs break-words text-muted">{tx('绑定域名：{0}', c.hosts.join('、'))}</div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Btn onClick={() => { setConfirmDelete(null); setEditor({ mode: 'edit', id: c.id }) }}>{tx('编辑')}</Btn>
            <Btn onClick={() => { setConfirmDelete(null); setEditor({ mode: 'rotate', id: c.id }) }}>{tx('轮换密钥')}</Btn>
            <Btn tone="danger" onClick={() => setConfirmDelete(c.id)}>{tx('删除')}</Btn>
          </div>
        </div>
        {confirmDelete === c.id && <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          <span className="min-w-0 flex-1">{tx('删除「{0}」后，使用它的任务需要重新填写。', c.name)}</span>
          <Btn tone="danger" disabled={del.isPending} onClick={() => del.mutate(c.id)}>{tx('确认删除')}</Btn>
          <Btn onClick={() => setConfirmDelete(null)}>{tx('取消')}</Btn>
        </div>}
      </div>)}
      {!credentials.length && <Row icon={<KeyRound size={18} />} label={tx('暂无已保存凭据')} sub={tx('点击右上角「新增凭据」添加 API Key 或账号与密码。')} />}
    </Section>

    {editor && <Section title={editor.mode === 'new' ? tx('新增凭据') : editor.mode === 'rotate' ? tx('轮换密钥') : tx('编辑凭据')}>
      <CredentialEditor
        key={`${editor.mode}:${editor.id ?? 'new'}`}
        mode={editor.mode}
        {...(selected ? { credential: selected } : {})}
        onDone={() => setEditor(null)}
      />
    </Section>}

    <Section title={tx('其他连接凭据')} foot={tx('模型供应商、来源授权、插件与 MCP 服务分别在对应设置页管理。')}>
      <Row icon={<KeyRound size={18} />} href="#/settings/providers" label={tx('模型供应商')} sub={tx('已配置 {0} 个模型供应商', connections.providersCount)} />
      <Row icon={<KeyRound size={18} />} href="#/settings/sources" label={tx('来源授权')} sub={sourcesText} />
      <Row icon={<KeyRound size={18} />} href="#/settings/mcp" label={tx('MCP 工具')} sub={tx('已配置 {0} 个 MCP 服务', connections.mcpCount)} />
      <Row icon={<KeyRound size={18} />} href="#/settings/plugins" label={tx('插件')} sub={tx('插件密钥在插件设置中管理')} />
    </Section>
  </Page>
}

function CredentialEditor({ mode, credential, onDone }: { mode: EditorMode; credential?: CredentialView; onDone(): void }) {
  const qc = useQueryClient()
  const [draft, setDraft] = useState<Draft>(() => draftOf(credential))
  const [secret, setSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const originalHosts = credential?.hosts ?? []
  const hosts = parseHostsInput(draft.hostsText)
  const hostsChanged = mode === 'edit' && !sameHosts(hosts, originalHosts)
  const accountChanged = mode === 'edit' && ((draft.account.trim() || null) !== (credential?.account ?? null))
  const targetChanged = hostsChanged || accountChanged
  const currentHint = credential ? credentialSecretHint(credential) : ''

  const setHostsText = (value: string) => setDraft(d => ({
    ...d,
    hostsText: value,
    ...(mode === 'edit' && !sameHosts(parseHostsInput(value), originalHosts) ? { policy: 'ask' as CredentialPolicy } : {}),
  }))
  const setAccount = (value: string) => setDraft(d => ({
    ...d,
    account: value,
    ...(mode === 'edit' && (value.trim() || null) !== (credential?.account ?? null) ? { policy: 'ask' as CredentialPolicy } : {}),
  }))

  const save = useMutation({
    mutationFn: async () => {
      const name = draft.name.trim()
      const service = draft.service.trim()
      if (!name) throw new Error(tx('请填写名称'))
      if (!service) throw new Error(tx('请填写服务标识'))
      if (mode !== 'rotate' && !hosts.length) throw new Error(tx('请至少绑定一个域名'))
      if (mode !== 'edit' && !secret) throw new Error(tx('请填写密钥'))
      if (mode === 'edit' && hostsChanged && !secret) throw new Error(tx('修改绑定域名时必须同时重新填写密钥'))
      if (mode === 'edit' && targetChanged && draft.policy === 'always' && !secret) {
        throw new Error(tx('修改绑定域名或账号后，如需永久允许请同时重新填写密钥'))
      }
      if (mode === 'rotate') {
        if (!secret) throw new Error(tx('请填写新密钥'))
        return api.patch<{ credential: CredentialView }>(`/credentials/${encodeURIComponent(credential!.id)}`, { secret })
      }
      const authConfig = draft.kind === 'api_key'
        ? { scheme: draft.scheme, ...(draft.scheme === 'header' ? { headerName: draft.headerName.trim() || 'X-API-Key' } : {}) }
        : undefined
      if (mode === 'new') {
        return api.post<{ credential: CredentialView }>('/credentials', {
          name,
          service,
          kind: draft.kind,
          account: draft.account.trim() || null,
          hosts,
          ...(authConfig ? { authConfig } : {}),
          policy: draft.policy,
          secret,
        })
      }
      return api.patch<{ credential: CredentialView }>(`/credentials/${encodeURIComponent(credential!.id)}`, {
        name,
        service,
        account: draft.account.trim() || null,
        hosts,
        ...(authConfig ? { authConfig } : {}),
        policy: draft.policy,
        ...(secret ? { secret } : {}),
      })
    },
    onSuccess: () => {
      setSecret('')
      void qc.invalidateQueries({ queryKey: ['credentials'] })
      void qc.invalidateQueries({ queryKey: ['grants'] })
      onDone()
    },
    onError: e => setError(e instanceof Error ? e.message : String(e)),
  })

  const secretRow = <>
    <div className="text-sm">{draft.kind === 'login' ? tx('密码') : tx('API Key')}</div>
    <div className="mt-0.5 mb-2 text-xs text-muted">
      {mode === 'edit'
        ? tx('当前密钥：{0}；留空表示不修改。', currentHint)
        : mode === 'rotate'
          ? tx('当前密钥：{0}；输入新密钥后保存，旧密钥将被替换。', currentHint)
          : tx('密钥仅保存到加密凭据库，不会出现在聊天记录或模型上下文中。')}
    </div>
    <div className="flex flex-wrap items-center gap-1.5">
      <TextInput
        type={showSecret ? 'text' : 'password'}
        autoComplete="off"
        spellCheck={false}
        value={secret}
        onChange={e => setSecret(e.target.value)}
        placeholder={mode === 'edit' ? tx('留空表示不修改') : tx('输入密钥')}
        aria-label={draft.kind === 'login' ? tx('密码') : tx('API Key')}
        className="w-[220px] font-mono"
      />
      <Btn onClick={() => setShowSecret(v => !v)}>{showSecret ? tx('隐藏') : tx('显示')}</Btn>
    </div>
  </>

  if (mode === 'rotate') {
    return <div>
      <Row label={tx('名称')}><span className="text-sm text-muted">{credential?.name}</span></Row>
      <Row label={tx('服务')}><span className="text-sm text-muted">{credential?.service}</span></Row>
      <Row label={tx('绑定域名')}><span className="max-w-[260px] text-right text-sm break-words text-muted">{credential?.hosts.join('、')}</span></Row>
      <Block>{secretRow}</Block>
      <Block className="flex flex-wrap items-center justify-end gap-2">
        {error && <span className="mr-auto text-xs text-danger">{error}</span>}
        <Btn onClick={onDone}>{tx('取消')}</Btn>
        <Btn tone="ink" disabled={save.isPending} onClick={() => { setError(null); save.mutate() }}>{tx('保存')}</Btn>
      </Block>
    </div>
  }

  return <div>
    <Row label={tx('名称')}>
      <TextInput value={draft.name} placeholder={tx('例如：Linear API')} onChange={e => setDraft(d => ({ ...d, name: e.target.value }))} aria-label={tx('名称')} />
    </Row>
    <Row label={tx('服务')} sub={tx('服务标识或主域名，例如 linear')}>
      <TextInput value={draft.service} placeholder="linear" onChange={e => setDraft(d => ({ ...d, service: e.target.value }))} aria-label={tx('服务')} className="font-mono" />
    </Row>
    <Row label={tx('类型')} sub={mode === 'edit' ? tx('凭据类型创建后不可修改') : undefined}>
      {mode === 'edit'
        ? <span className="text-sm text-muted">{kindLabel(draft.kind)}</span>
        : <Choice
            label={tx('类型')}
            value={draft.kind}
            options={[{ id: 'api_key', label: 'API Key' }, { id: 'login', label: tx('账号与密码') }]}
            onChange={kind => setDraft(d => ({ ...d, kind }))}
          />}
    </Row>
    <Row label={draft.kind === 'login' ? tx('账号') : tx('账号（可选）')} sub={draft.kind === 'login' ? tx('登录用户名或邮箱') : tx('Basic 认证时作为用户名')}>
      <TextInput value={draft.account} placeholder={draft.kind === 'login' ? 'name@example.com' : tx('可留空')} onChange={e => setAccount(e.target.value)} aria-label={draft.kind === 'login' ? tx('账号') : tx('账号（可选）')} />
    </Row>
    <Block>
      <div className="text-sm">{tx('绑定域名')}</div>
      <div className="mt-0.5 mb-2 text-xs text-muted">
        {tx('精确主机名，每行一个，不支持通配符；除本机地址外仅允许 HTTPS。')}
        {hostsChanged ? ` ${tx('修改绑定域名后需要重新填写密钥。')}` : ''}
      </div>
      <Area
        className="min-h-[56px] font-mono"
        value={draft.hostsText}
        placeholder={'api.linear.app\nlinear.app'}
        onChange={e => setHostsText(e.target.value)}
        aria-label={tx('绑定域名')}
      />
    </Block>
    {draft.kind === 'api_key' && <>
      <Row label={tx('认证方式')}>
        <Choice
          label={tx('认证方式')}
          value={draft.scheme}
          options={[{ id: 'bearer', label: tx('Bearer 认证') }, { id: 'header', label: tx('自定义请求头') }, { id: 'basic', label: tx('Basic 认证') }]}
          onChange={scheme => setDraft(d => ({ ...d, scheme }))}
        />
      </Row>
      {draft.scheme === 'header' && <Row label={tx('请求头名称')} sub={tx('例如 X-API-Key')}>
        <TextInput value={draft.headerName} placeholder="X-API-Key" onChange={e => setDraft(d => ({ ...d, headerName: e.target.value }))} aria-label={tx('请求头名称')} className="font-mono" />
      </Row>}
    </>}
    <Block>{secretRow}</Block>
    <Block>
      <div className="text-sm">{tx('使用策略')}</div>
      <div className="mt-0.5 mb-2 text-xs text-muted">
        {tx('永久允许仅限绑定域名读取或登录填表，外部写操作与付款仍需按审核规则确认。')}
      </div>
      <Choice
        label={tx('使用策略')}
        value={draft.policy}
        options={[{ id: 'ask', label: tx('每次询问') }, { id: 'always', label: tx('永久允许（仅限绑定域名）') }]}
        onChange={policy => setDraft(d => ({ ...d, policy }))}
      />
    </Block>
    <Block className="flex flex-wrap items-center justify-end gap-2">
      {error && <span className="mr-auto text-xs text-danger">{error}</span>}
      <Btn onClick={onDone}>{tx('取消')}</Btn>
      <Btn tone="ink" disabled={save.isPending} onClick={() => { setError(null); save.mutate() }}>{tx('保存')}</Btn>
    </Block>
  </div>
}
