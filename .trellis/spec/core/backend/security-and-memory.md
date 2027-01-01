# `@nuonuo/core` 安全审核与记忆隔离规范

## 1. 代码层硬编码安全红线（`review.ts`, `gate.ts`, `access.ts`）

安全边界**全部写死在代码层，不靠 Prompt 自觉**。`Reviewer.gateShell` / `gateTool` 在所有白名单、授权或审核模型之前强制执行以下判定：

1. **自定义拒绝正则（`settings.deny`）** → `block`。
2. **凭据读取/导出拦截（`credentialAccess(command)`）** → 无条件 `block`（覆盖 SSH 私钥、`.git-credentials`、`.netrc`、`gh auth token`、`hosts.yml`、AWS/GCP/Azure/kube/docker/npmrc/pypirc、macOS `security` / Linux `secret-tool` / `gpg --export`、`/etc/shadow`、`.nuonuo/secrets|token`）。
3. **只读来源保护（`sources.github === 'read'`）** → `block`。
4. **永不访问目录（`access.shellTouchesNever` + `LOCKED_NEVER`）** → `block`（`~/.ssh`、`~/.gnupg`、`~/Library/Keychains`、`~/.aws`、`~/.config/gcloud`、`~/.kube`、`~/.docker` 及用户自定义 `never`）。
5. **花钱与支付行为（`spending(action, 'shell' | 'tool', input?)`）** → 无条件 `escalate` 给主人审批（同时覆盖 `SPEND_SHELL` 付款接口域名、`SPEND_TOOL` 工具名及 `structuredSpend(input)` 递归结构化金额/支付意图字段），且 **`canGrant` 永不允许授权豁免，`Reviewer.decide()` 代码层强制降为 `scope = 'once'` 逐次确认**（破坏性操作同理）。
6. **越界写盘升级**：非沙箱且非远端执行时，`access.shellWritesOutside` 命中工作区外写入自动升为 `risk: 'external'`。
7. **静默主动任务永不打扰主人**：`mandate.strength === 'proactive'` 的任务命中升级时，由 `escalateAction` 直接转为 `block`，绝不弹窗审批。

**审核执行与 `ToolGate`**：
- `Reviewer` 支持 TypeSafe Jev 决策模型（置信度阈值 `DECISION_CONFIDENCE = 0.75`，不可达时回退 `router` LLM，但绝不绕过 `budget` 错误）与 LLM `generateStructured`。
- 审批是持久化且严格最多执行一次（At-Most-Once）的：`escalateAction` 入库时同步写入确定性实参摘要 `_details`（`extractApprovalDetails`）与绑定指纹 `_binding`（`computeBinding`）；`Reviewer.decide(id, true)` 先核验 `verifyApproval`、在同一 `store.atomic()` 事务内将状态置为 `'approved'` 并入队 `Effects('approval.execute')`；`executeApproved(id)` 先用 `'approved' -> 'executing'` 原子 CAS 抢锁，再次调用 `verifyApproval` 复验任务/权限/目标账号/实参与本地附件 `sha256` 无篡改后，通过 `wrapShell` 强制走同一 Docker 沙箱与超时配置（`jobs.run(..., { promotable: false })` 等待完整退出），并将所有业务错误捕获为工具消息写入 `'executed'`（严禁抛错触发 `Effects` 退避二次重跑）；`describe()` 异步补齐结构化 `ApprovalCard`（仅作标题润色，永不替代 `_details` 真实参数）。
- `ToolGate`（`gate.ts`）对 `off` 应用隐藏全部工具、对 `read` 应用/来源隐藏写工具；**第三方插件写工具（`thirdParty: true`）强制每次询问主人**（未启用 Reviewer 时直接拒绝）。`source:*` 与 `plugin:*` 执行器在启动期通过 `gatedToolsExtension(..., gate, engine, runtime)` 注册 `DynamicApprovalExecutor`，按批准记录自身的 `{ ticketId, sessionId, cwd }` 动态解析原始工具，严禁在 `ToolGate.wrap()` 内写全局无 `ticketId` 闭包。

## Scenario: At-Most-Once Sandboxed Approval Execution & Crash Recovery

### 1. Scope / Trigger
- Trigger: 涉及高危 Shell / 插件写操作挂起审批、跨进程重启持久化执行、Docker 沙箱包装与 Router `selectBatch` 前后台信任隔离。

### 2. Signatures
- `ApprovalStatus = 'pending' | 'approved' | 'executing' | 'executed' | 'interrupted' | 'denied' | 'expired'`
- `Reviewer.executeApproved(id: string): Promise<void>`
- `Reviewer.recover(): Set<string>`
- `DynamicApprovalExecutor = (toolId: string, input: Record<string, unknown>, ctx: { ticketId: string; sessionId: string; cwd: string }) => Promise<string> | undefined`
- `Engine.attach(input: { ticketId: string; triggerId: string; note?: string; interrupt?: boolean }): void`

### 3. Contracts
- Request / Hook fields:
  - `reviewer.wrapShell?: (ticket: Ticket, command: string, cwd: string) => { command: string; timeoutMs: number }`（`approvals.input.command` 保留人类可读原始命令，实际运行前做沙箱转换）。
  - `reviewer.enqueueApproval?: (approvalId: string) => void`（`decide()` 事务内写入 SQLite `effects` 表）。
- Response / Side-effect fields:
  - `Engine.stage(ticket)`：存在 `'pending'` → `'person/approve'`；存在 `'executing'` 或活跃 Job → `'working'`；存在 `'approved'` → `'queued'`。
  - `subagent.onTurnEnd`：若会话存在 `status IN ('pending', 'approved', 'executing')` 的审批，保持挂起，禁止提前向父 Worker 汇报 `'done'`。

### 4. Validation & Error Matrix
- 并发重复触发 `executeApproved(id)`（`status !== 'approved'`） → SQLite CAS `changes === 0` 立即无副作用返回。
- 批准执行期间工具或 Shell 报错 → 捕获为 `approval-result` / `job` 结果写回会话并置 `'executed'`，绝不向外抛出异常触发 `Effects` 指数退避重试。
- 执行中途宿主进程崩溃重启 → 启动期 `Reviewer.recover()` 将 `'executing'` 原子置为 `'interrupted'` 并 `{ wake: true }` 唤醒会话核实现场，绝不自动重跑。
- 同一会话 ≥2 个未投递工单且 Router `reply()` 未显式传 `ticket_id` → 返回 `{ ok: false, error: 'There are multiple finished tasks...' }` 强制分条精确投递。

### 5. Good/Base/Bad Cases
- Good: `sandbox.mode = 'all'` 下批准 `rm -rf old_build`，经 `wrapShell` 在 Docker 容器内执行一次并唤醒 Worker。
- Base: Daemon 重启后用户直接点击重启前挂起的 `plugin:write_note` 审批卡，`DynamicApprovalExecutor` 按 `ctx.ticketId` 即时解析并执行。
- Bad: 在 `ToolGate.wrap()` 里用全局键覆盖闭包导致 Ticket B 串扰 Ticket A，或在事务外裸跑异步 IIFE 导致崩溃失忆。

### 6. Tests Required
- `packages/core/src/review.test.ts`：断言 `sandbox.mode = 'all'` 容器命令前缀、CAS At-Most-Once 防重入、`executing -> interrupted` 零重跑唤醒及 `promotable: false` 防早退。
- `packages/core/src/gate.test.ts` & `engine.test.ts`：断言跨重启与并发双工单零串扰、`subagent` 审批挂起、`ses_* -> blob_*` 召回保留及 `attach({ interrupt: true })` 步内抢占。

### 7. Wrong vs Correct
#### Wrong
```ts
// 事务外裸跑原始 command，既逃逸 Docker 沙箱，又在崩溃或重试时失控
void this.runtime.jobs.run({ sessionId, command, cwd, env, foregroundMs: 0, timeoutMs: 30 * 60_000 })
```
#### Correct
```ts
// 事务内入队 Effects；执行器用 CAS 抢 'executing' 锁，过 wrapShell 沙箱并 promotable: false 等待完整结束
const claimed = this.store.sqlite.prepare("UPDATE approvals SET status = 'executing' WHERE id = ? AND status = 'approved'").run(id).changes
if (claimed === 0) return
const wrapped = this.wrapShell ? this.wrapShell(ticket, command, ctx.cwd) : { command, timeoutMs }
const jobRes = await this.runtime.jobs.run({ sessionId, command: wrapped.command, cwd: ctx.cwd, env, foregroundMs, timeoutMs: wrapped.timeoutMs, promotable: false })
```

## Scenario: Deterministic Approval Facts, Dual Binding Re-Verification & Single-Use Payment Guard

### 1. Scope / Trigger
- Trigger: 修改 `packages/core/src/review.ts`、`packages/core/src/gate.ts`、`apps/daemon/src/channel-approvals.ts`、`apps/daemon/src/app.ts`（`/v1/approvals*`），或新增携带外部目标、金额或本地文件附件的 `shell` / `computer` / `mcp` / `source:*` / `plugin:*` / `localapp` / `calendar` 写工具审批链路时触发。

### 2. Signatures
- `extractApprovalDetails(tool: string, input: Record<string, unknown>, display: string): ApprovalDetails`
- `collectApprovalAttachments(input: Record<string, unknown>): ApprovalAttachmentFact[]`（元素为 `{ path: string; name: string; exists: boolean; size: number | null; sha256: string | null }`）
- `canonicalArgs(value: unknown): string`
- `Reviewer.accountFingerprint?: () => string`
- `Reviewer.computeBinding(ticketId: string, tool: string, input: Record<string, unknown>): ApprovalBinding`（含 `{ hash, ticketId, tool, permissionsHash, accountHash, argsHash, attachments }`）
- `Reviewer.verifyApproval(approval: Pick<Approval, 'ticketId' | 'tool' | 'input'>): { ok: true } | { ok: false; reason: string }`
- `grantKey(tool: string, display: string, input?: Record<string, unknown>): string`（由 `Reviewer` 内部 `grantKeyFor` 进一步拼入 `:acct=<sha256(accountState).slice(0, 12)>`）
- `spending(action: string, kind: 'shell' | 'tool', input?: Record<string, unknown>): string | undefined` & `canGrant(approval: { risk: string; tool: string; input: Record<string, unknown> }): boolean`
- `approvalNeedsClient(approval: { tool: string; input: Record<string, unknown> }): boolean`（`apps/daemon/src/channel-approvals.ts`）

### 3. Contracts
- **确定性实参提取与同工单旧单作废（已实现）**：
  - `escalateAction` 通过 `stampInput` 从执行器将实际消费的 `input` 确定性生成 `_details`（`object`、`action`、`content`、`attachments`、`amount`、`rows`、`truncated`，经 `maskSensitiveText` 对 12–19 位卡号保留末 4 位、常见 API Token 掩码为 `••••`，正文超 2,000 字符置 `truncated: true`）与 `_binding`；模型 `describe()` 产出的 `card` 仅用于可读标题展示，绝不覆盖 `_details`。
  - 同一 `ticketId + tool` 重提新参数时，在同一 `store.atomic()` 事务内将该工单旧 `pending` 审批置为 `'expired'` 并广播 `approval.updated`。
  - Daemon `approvalView` 对外剥离 `input._binding` 与 `input._details`，在顶层返回 `details` 与 `standing: canGrant(a)`。
- **双重绑定二次核验（已实现）**：
  - `computeBinding` 对 `ticketId`、`tool`、`permissionsHash`（`review` + `access` 当前设置）、`accountHash`（`accountFingerprint()` 返回的 `source:*` 绑定账号与配置快照）、`argsHash`（`canonicalArgs(input)` 排序键并忽略 `card`/`_details`/`_binding`）及 `attachments`（磁盘文件实测 `exists`/`size`/`sha256`）计算总 `sha256`。
  - 在 **`Reviewer.decide(id, true)` 落库入队前** 与 **`Reviewer.executeApproved(id)` 抢占 `'executing'` CAS 锁后、调起执行器前** 双重执行 `verifyApproval()`。
- **外部目标/账号粒度授权与花钱强制单次（已实现）**：
  - `grantKey` 提取 `shell`/`computer` 的可执行程序、外部主机、`git push` remote、`gh --repo`，以及结构化工具的目标键（收件人、账号、渠道、仓库、日历、数据库、URL origin）与附件 `path:sha256`，并经 `grantKeyFor` 绑定当前账号指纹摘要，修改外部目标或切换账号绝不命中旧 `grant`。
  - `spending()` 同时覆盖命令支付域名、工具名及 `structuredSpend(input)`（深度 ≤5 扫描正数金额字段 `amount`/`price`/`total`/`fee` 等与支付意图词）；一旦命中，`canGrant()` 恒为 `false` 且 `decide()` 强制 `effectiveScope = 'once'`，绝不写入 `grants` 或 `standingGrants`（非 `admin` 设备传入 `scope: 'always'` 亦在 `/v1/approvals/:id` 强制降为 `'once'`）。
- **低能力聊天渠道拦截与授权通道物理隔离（已实现）**：
  - `ChannelApprovals` 通过 `approvalNeedsClient()` 判定：凡缺失 `_details`、含任何 `attachments`、`truncated === true`、`content` 或 `command` 超过 500 字符、或 `tool` 非 `shell`/`computer` 的结构化写操作，一律仅向聊天渠道发送回客户端核对引导（`guided: true`，无一键同意状态），并在 `ChannelApprovals.answer()` 中硬拒绝渠道回调；普通对话回复「好/同意」及决策推荐项提交均不调用 `Reviewer.decide()`。
- **将来扩展约定（`OBS-R1-2` · 相对路径附件 `cwd` 显式透传）**：
  - `collectApprovalAttachments(input)` 仅在 `typeof input.cwd === 'string' && input.cwd` 时以 `input.cwd` 为基准目录解析相对路径本地附件（当前 `shell` 与 `computer` 已显式携带 `cwd`）。
  - **将来扩展约定**：未来任何以工单工作目录解析相对路径本地附件的 `plugin:*` / `source:*` / `mcp` 写工具（及其审批包装入口如 `ToolGate.wrap`、`mcpExtension`），**必须在构造 `ToolCall.input` 时显式提供 `cwd: ticket.directory`**，确保审批入库采样、`verifyApproval` 二次重验与最终执行器读取的是同一基准目录下的同一文件。

### 4. Validation & Error Matrix
- `decide(id, true)` 时 `_binding` 缺失，或权限/来源设置、绑定账号、规范化实参、本地附件 `exists/size/sha256` 任一发生变化 → 原子置为 `'expired'`、写 `auditLog(decision: 'expired')`、发 `approval.updated`，抛出 `DomainError('conflict')` → HTTP `409`。
- `executeApproved(id)` 抢占 `'executing'` 后发现 `ticket.ended` 或 `verifyApproval` 失败（含批准后执行前本地附件被篡改或删除） → 立即停止执行，原子置为 `'expired'` 并写 `auditLog`，零外部写入副作用。
- 花钱或 `destructive` 审批传入 `scope: 'task' | 'always'` → `effectiveScope` 强制归为 `'once'` 且 `canGrant === false`，零长期/任务级授权落库。
- `approvalNeedsClient(approval) === true` 时经聊天渠道回调 `ChannelApprovals.answer()` → 抛出错误拦截，不触发 `Reviewer.decide()`。

### 5. Good/Base/Bad Cases
- Good: 外发命令携带本地附件，批准后 Worker 在后台改写了该附件字节，`executeApproved` 在调用执行器前检出 `sha256` 不一致，立即将审批置为 `'expired'` 并阻止发送。
- Base: 结构化 MCP 工具参数含 `{ order_amount: "88.00", currency: "CNY" }`，`extractApprovalDetails` 提取 `金额: ¥88`，且即便请求传 `scope: 'always'` 也仅执行当次，不生成 `standingGrants`。
- Bad: 仅把模型生成的 `ApprovalCard` 展示给主人而隐藏 `_details` 真实参数；或在新增按 `ticket.directory` 解析相对附件路径的 `plugin:*` / `source:*` / `mcp` 写工具时漏传 `input.cwd: ticket.directory`，导致 `collectApprovalAttachments` 按守护进程工作目录解析失准。

### 6. Tests Required
- `packages/core/src/review.test.ts`：断言 `extractApprovalDetails` 实参与脱敏提取、`decide` 与 `executeApproved` 前修改权限/账号/实参/磁盘附件内容触发 `'expired'` 停执、`grantKey` 目标与账号隔离、`structuredSpend` 强制 `'once'` 不写 `grants`。
- `apps/daemon/src/channel-approvals.test.ts` & `apps/daemon/src/app.test.ts`：断言含附件/超长/结构化工具的渠道审批仅下发客户端引导且拒绝渠道确认、绑定漂移返回 HTTP `409`、聊天文本「同意」不触发审批放行。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：批准后直接按入库参数执行而不重验磁盘附件哈希与当前账号/权限，且信任调用方传入的 scope
if (approve && scope === 'always') saveStandingGrant(approval.tool)
await executor(approval.input, ctx)

// 错误 2（OBS-R1-2）：新增按 ticket.directory 解析相对附件路径的 source/plugin/mcp 写工具时漏传 cwd
const call: ToolCall = { toolId: `source:${name}`, display, input: { args } } // 相对路径 './report.pdf' 无法按 ticket.directory 哈希绑定
```
#### Correct
```ts
// 正确 1：decide 与 executeApproved 双重 verifyApproval 重验，花钱操作在代码层强制降为 once
const check = this.verifyApproval(approval)
if (!check.ok) { this.expireApproval(approval, check.reason); throw new DomainError('conflict', check.reason) }
const isSpending = Boolean(spending(command, approval.tool === 'shell' ? 'shell' : 'tool', approval.input))
const effectiveScope = isSpending ? 'once' : scope

// 正确 2（OBS-R1-2 扩展约定）：凡以工单目录解析相对路径本地附件的 plugin:*/source:*/mcp 写工具，显式提供 cwd: ticket.directory
const call: ToolCall = { toolId: `source:${name}`, display, input: { args, cwd: ticket.directory } }
```

## Scenario: Credential Vault Ask-First Policy, Rotation Revocation, Dual-Phase Target Resolver & Host-Signed Proxy

### 1. Scope / Trigger
- Trigger: 修改 `packages/core/src/{credentials.ts,agents.ts,review.ts,memory.ts}`、Migration 20（`credentials` / `credential_requests`），或新增/调整凭据输入卡片与宿主代填工具（`credential_list`、`request_credential`、`credential_fetch`、`browser_fill_credential`）时触发。

### 2. Signatures
- `CredentialVault.create(input: CredentialCreateInput): CredentialView` / `update(id: string, patch: CredentialUpdateInput): CredentialView` / `delete(id: string): void`
- `CredentialVault.setTargetResolver(resolver: (target: CredentialTarget) => CredentialTarget): void`
- `CredentialVault.createRequest(input: CreateCredentialRequestInput): CredentialRequestRow` / `submitRequest(id: string, input: SubmitCredentialRequestInput): SubmitCredentialRequestResult`
- `CredentialVault.isAlwaysAllowed(id: string, hostname?: string): boolean` / `consumeOnce(ticketId: string, credentialId: string, hosts: readonly string[], account: string | null | undefined): boolean`
- `credentialGrantTool(id: string): string` / `credentialGrantKey(id: string, hosts: readonly string[], account: string | null | undefined): string` / `credentialsFingerprint(store: Store): string`
- `executeCredentialFetch(credential: CredentialRow, secret: string, input: CredentialFetchInput, opts?: CredentialFetchOptions): Promise<string>`
- `scrubSecrets(text: string, secrets: readonly string[]): string`

### 3. Contracts
- **统一默认 `ask` 与秘密零入库**：
  - `api_key` 与 `login` 新建默认均为 `policy = 'ask'`（严禁为 `api_key` 设隐式自动放行）；秘密值仅写入 `SecretStore`（`credential:<crd_id>:secret`），SQLite 仅存元数据与 `secretHint`（`login` 或长度 `< 12` 恒为 `'••••••'`，长度 `>= 12` 的 `api_key` 为 `'••••' + last4`）。
  - `scrubSecrets` 将秘密原值、`encodeURIComponent`、JSON 转义、表单 `+` 编码与 Basic Auth Base64 变体统一擦除为 `[REDACTED_CREDENTIAL]`，在写入 `Blobs`、抛错或回传模型前强制执行。
- **修改绑定目标与密钥轮换撤权（`P1-1`）**：
  - 修改 `hosts` 必须同时传入非空 `secret`；修改 `hosts`、`account` 或**轮换 `secret`（传入非空 `patch.secret` 且未显式指定 `patch.policy === 'always'`）**一律将 `policy` 回退为 `'ask'`，调用 `revokeStandingGrants` 撤销该凭据全部 `standing_grants` 并调用 `revokeTokensForCredential` 清空未消费 `once` 令牌；仅显式同时传 `secret + policy: 'always'` 才按当前精确 `hosts + account` 重建 `standing_grants`。
  - 轮换密钥时强制 `updatedAt = secret && at <= existing.updatedAt ? existing.updatedAt + 1 : at` 严格单调递增，确保同毫秒内轮换也必然改变 `credentialsFingerprint(store)`（并入 `reviewer.accountFingerprint`），使旧待批 `Approval` 立即失配失效。
- **`source` / `plugin` / `mcp` 目标双阶段服务端确定性校验（`P1-2`）**：
  - 宿主通过 `vault.setTargetResolver` 接入实时注册表，在 **`createRequest`（去重与建单前）** 和 **`submitRequest`（CAS `pending -> submitted` 及 `stageSecret` 写 `SecretStore` 前）** 双重校验：
    - `source` / `plugin` 仅放行已注册来源或已安装插件 `manifest.settings` 中 `type === 'secret'` 的字段，并以服务端配置回填 `sourceTitle` / `pluginName` / `fieldLabel` 覆盖模型自由文本；
    - `mcp` 仅放行实时 `McpManager.config()` 中存在、`stdio -> env` / `http -> header` 匹配、字典内已存在该 `key`（`Object.hasOwn`）且 `isSecretMcpKey(slot, key)` 为真的敏感槽位。
- **`always` 绝不绕过外部写操作、`spending` 与 `Reviewer`**：
  - `proactive` 与 `externalOrigin(ticket)` 在代码层硬拦截全部凭据工具；`engine.isFollowupTask(ticket)` 保持 3 工具白名单（零凭据工具）；Router `request_credential` 仅限 `isOwnerDirectTurn(engine)`。
  - `credential_fetch` 的 `POST/PUT/PATCH/DELETE` 外部写请求**必须先经过 `Reviewer.gateTool`**（`external = 'deny'` 或审核 `block` 在弹凭据卡与消费 `once` 令牌前直接拒绝），且外部写审批与命中 `spending(...)` 的凭据审批一律标记 `credentialWrite: true` 或纳入 `spending` 守卫，`canGrant()` 恒为 `false`（`standing = false`），永不创建写操作或花钱长期授权。
  - `executeCredentialFetch` 采用 `redirect: 'manual'`，每跳 3xx 重定向强制要求 `next.origin === current.origin`（完整协议+主机+端口同源）且命中绑定 `hosts`，拒绝跨源重定向或 `https -> http` 降级携带认证头。

### 4. Validation & Error Matrix
- 修改 `hosts` 未重传非空 `secret`，或 `hosts` 含通配符 `*`/路径/非回环 `http:` → `DomainError('invalid')` → HTTP `400`。
- `createRequest` 或 `submitRequest` 的 `source`/`plugin`/`mcp` 目标未注册、非 `secret` 字段、transport/slot 失配或建卡后服务已被删除 → `DomainError('missing')` → HTTP `404`（请求单保持 `pending`，零 `SecretStore` 写入）。
- `submitRequest` / `cancelRequest` 目标非 `'pending'` → `DomainError('conflict')` → HTTP `409`。
- 轮换/修改/删除凭据后对旧待批凭据审批调用 `Reviewer.decide(id, true)` → `verifyApproval` 检出 `accountHash`（含 `credentialsFingerprint`）漂移，置 `'expired'` 并抛 `DomainError('conflict')` → HTTP `409`。
- 3xx 重定向跨主机、跨端口或 `https -> http` → 取消响应体并抛错中止，零认证头外泄。

### 5. Good/Base/Bad Cases
- Good: `policy = 'always'` 的凭据在绑定域名执行 `GET` 免问代签并自动擦除回显密钥；当 Worker 对同一域名发起 `POST` 时仍经 `Reviewer.gateTool` 弹出 `standing = false` 单次写审批；主人轮换密钥后 `policy` 自动回退 `'ask'` 且旧 `standing_grants` 与挂起审批全部失效。
- Base: Worker 申请填写已注册来源的 `secret` 字段并伪造 `fieldLabel`，`createRequest` 用服务端真实标签覆盖；若提交前该来源已被卸载，`submitRequest` 在 CAS 前抛 `missing` 且不写 `SecretStore`。
- Bad: 轮换 `secret` 时沿用旧 `existing.policy === 'always'` 不撤权；仅做 Zod 形状校验允许向任意 `SecretStore` 键写入；或在 `ask` 凭据发起 `POST` 时先弹凭据卡/先扣 `once` 令牌而绕过 `Reviewer.gateTool`。

### 6. Tests Required
- `packages/core/src/credentials.test.ts`：断言 `api_key`/`login` 默认 `'ask'`、修改 `hosts`/`account` 与轮换 `secret` 撤销 `standing_grants` + 清 `once` 令牌 + 使挂起 `credentialWrite` 审批过期、`setTargetResolver` 创建与提交双阶段白名单校验及标签覆盖、`always` 下 `POST/PUT` 必过 `Reviewer.gateTool` 且 `canGrant === false`、`spending` 单次确认、跨主机/跨端口重定向拦截与多编码 `scrubSecrets`。
- `packages/db/src/effects.test.ts`：断言 Migration 20 在 v19 旧库平滑升级与重复打开幂等。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：轮换密钥时保留旧 always 长期授权，且未单调推进同毫秒 updatedAt
let policy = patch.policy ?? existing.policy
// 错误 2：仅校验 target JSON 字段非空，允许模型伪造标签或写入未注册的 SecretStore 槽位
const target = validateCredentialTarget(row.target)
this.stageSecret(writes, targetSecretRef(target), secret)
```
#### Correct
```ts
// 正确 1：轮换密钥默认回退 ask、撤销 standing_grants 与 once 令牌，并单调推进 updatedAt 刷新指纹
if (secretProvided && patch.policy !== 'always') policy = 'ask'
const updatedAt = secret && at <= existing.updatedAt ? existing.updatedAt + 1 : at
if (targetChanged || policy === 'ask') this.revokeStandingGrants(existing.id, at)
// 正确 2：createRequest 与 submitRequest（CAS 与写密前）双重执行服务端 targetResolver 校验并回填权威标签
const target = this.resolveTarget(validateCredentialTarget(row.target))
```

## 2. 记忆信任隔离与分级召回（`memory.ts`, `distiller.ts`, `agents.ts`）

1. **信任等级由代码而非模型决定**：
   - 使用按实例隔离的 `WeakMap<Engine, RouterContext>`（`routerContextOf(engine)`），严禁模块级全局共享状态。
   - Router 每次 `formatInbox` 重算 `trust`：仅当本批次含请求触发且**每一条**都满足 `engine.isOwnerChat(id)`（主人 WebChat/Cron 或白名单聊天渠道，绝不含 GitHub/邮件，也不含纯汇报/审批批次）时才为 `'user'`。
   - Worker 仅当 `mandate.strength === 'explicit'`、全部源触发为主人且会话未被污染（`!engine.tainted(sessionId)`）时才为 `'system'`；一旦收到任何非主人触发，该 Worker 会话永久标记 `tainted`；静默主动任务固定 `'external'`。
2. **`active` vs `pending`（`observing` / `review_only`）写入门禁（`memory.ts`）**：
   - 仅当 `trust !== 'external' && !hearsay && !heated && confidence >= WRITE_AT (0.8)` 才直接写 `'active'`（`pendingReason: null`）；`< REVIEW_AT (0.5)` 直接 `'dropped'`；一次性临时例外（`isTemporaryExceptionText`）在即时 `remember` 工具与后台 `Distiller` 双入口直接丢弃，不写长期记忆。
   - `status === 'pending'` 按持久化 `pendingReason`（迁移 v15，`pending_reason` + `evidence`）严格隔离为两类：
     - **`observing`（静默观察池）**：仅限平稳主人直聊（`trust === 'user' && !heated && !hearsay`）且 `0.5 <= confidence < 0.8` 的 `profile` / `project` 条目。静默观察项绝不进入 `prompt()`（含待确认计数提示）、`recall()`、`inline()`、`search_memory`、`/v1/search`、`markdown()` 或 `MEMORY.md`。
     - **`review_only`（仅主人本人可确认）**：覆盖 `external`（外部来源/混合批次/转述 `isHearsayText`）、`heated`（`isHeatedText` + mood 插件 `heated` 回调）、`unverified`（低置信 `episodic` / `lesson` 或非主人直聊 `system`）及旧库升级回填的 `unknown`（或缺失 `pendingReason`）。隔离项永不进入 `observingCandidates()`、永不继承信任或自动晋升，同时不吞没主人在正常直聊中独立形成的新证据（同文不同信任分桶去重）。
   - `SECRET` 正则直接拒收任何 API Key / Token / 私钥（覆盖 `add`、`confirm`、`edit`、`applyMarkdown` 全写入边界）。
3. **分级召回、二次独立印证与自动纠错（`memory.ts`, `distiller.ts`）**：
   - 对话热路径 `memory.inline()` 仅做 0ms 本地关键词 + CJK bigram 匹配（`vector: false`，严格 0 次 embedding 调用，验证见 `memory.test.ts`）。
   - `search_memory` 工具与 `Distiller` 使用关键词（0.45）+ 向量余弦（0.55）混合检索（4s 超时回退纯关键词）；`prompt()` 输出按确定性排序的索引 + 2,500 字符上限的画像摘要以保 Prompt Cache。
   - `Distiller` 在回复路径外按会话游标（`memory:cursor:${cnv}`）防抖触发，模型调用保持在 SQLite 事务外，最终状态复核、证据追加、晋升、替代与游标推进在同一同步 `store.atomic()` 事务内原子提交：
     - **二次独立印证（`corroborate`）**：服务端核验本批真实主人 `msg_*` 引用、原文 `quote` 匹配、否定极性一致（`hasNegationPolarityFlip`）与反助手复述，且通过 `isIndependentEvidence` 强制要求不重叠的 `batchId`、`messageIds` 与 `triggerIds`（拦截同批重复、重放、即时 `remember` 同轮 `trg_*` 重叠与跨项目 `scope`）；满 `>= 2` 个独立批次且贝叶斯对数赔率 `combineEvidenceConfidence >= 0.8` 才晋升 `active`（低置信信号如 `0.53 + 0.54` 不会简单相加过线）。
     - **明确长期纠错（`correctActive`）**：仅在平稳主人直聊、`confidence >= 0.8`、目标当前仍 `active`、严格同 `kind` 同 `scope` 且 `updatedAt` 与快照一致（未被用户中途或防抖窗口内手动修改/删除）时，将旧条目标记为 `superseded`（`supersededBy = newId`）；歧义冲突（`relation: 'uncertain'`）与低置信观察绝不推翻已生效事实。
     - **防旧证据复活**：`reject` / `remove` / `edit` / `confirm` 清空 `evidence`；`clear()` 原子记录 `memory:cleared_at`（`{ at, maxMsgAt }`）；`distill()` 提交前核验清空水位与墓碑（含在途删除及 2 分钟防抖窗口内的消息后删除），严禁复活用户刚删/拒/改的内容。
   - `consolidate()` 清理过期 `active`/`pending` 条目，并通过 `canMergeNearDuplicate`（校验 `kind`、`scope`、否定词签名与数值/星期字面量一致且 Jaccard `>= 0.85`）安全合并近似重复项。

## Scenario: Memory Silent Observation, Two-Batch Independent Corroboration & Optimistic Conflict Guard

### 1. Scope / Trigger
- Trigger: 修改 `packages/db` `memories` 表结构、`packages/core/src/memory.ts` 写入/晋升/纠错/Markdown 边界、`packages/core/src/distiller.ts` 旁路提炼，或 `apps/daemon` `/v1/memories*` 与 `apps/web` `MemorySheet` 状态同步时触发。

### 2. Signatures
- DB Migration 15 (`memories`): `pending_reason TEXT`, `evidence TEXT NOT NULL DEFAULT '[]'`（升级回填 `status = 'pending' AND pending_reason IS NULL -> 'unknown'`）
- `pendingGroupOf(entry: Pick<MemoryEntry, 'status' | 'kind' | 'pendingReason'>): 'observing' | 'review_only' | null`
- `combineEvidenceConfidence(evidences: readonly Pick<MemoryEvidence, 'confidence'>[]): number`
- `isIndependentEvidence(existing, incoming, batchAllOwnerMsgIds?, batchAllTriggerIds?): boolean`
- `Memory.corroborate(candidateId, { evidence, batchOwnerMsgIds?, batchTriggerIds?, expectedUpdatedAt?, refinedText? }): { status: 'active' | 'pending' | 'skipped'; id: string }`
- `Memory.correctActive({ kind, scope?, text, targetIds, expectedUpdatedAt?, confidence, sources?, createdBy }): { status: 'active' | 'exists' | 'skipped'; id?: string; supersededIds: string[] }`
- `Memory.markdownVersion(): string`
- `Memory.applyMarkdown(md: string, by: string, opts?: { expectedVersion?: string }): { added: number; removed: number; kept: number }`

### 3. Contracts
- `GET /v1/memories` → `{ memories: (MemoryEntry & { pendingGroup: 'observing' | 'review_only' | null })[], scopes: Record<string, string>, kinds: { id, label }[], version: string }`
- `PATCH /v1/memories/:id` → Request: `{ action: 'confirm' | 'reject' | 'edit', text?: string, expectedUpdatedAt?: number }`; Response: `{ memory }`
- `GET /v1/memories/markdown` → `{ markdown: string, version: string }`
- `PUT /v1/memories/markdown` → Request: `{ markdown: string, version?: string }`（`version` 可选以兼容旧客户端）; Response: `{ added: number, removed: number, kept: number, version: string }`
- Web `groupMemories(rows)`: 仅 `pendingGroup === 'observing'` 归入 `observing`，缺失或其余值一律保守归入 `reviewOnly`。

### 4. Validation & Error Matrix
- `PATCH /v1/memories/:id` 目标不存在 → `DomainError('missing')` → HTTP `404`。
- `confirm` / `reject` 目标非 `'pending'`（或已过期）、`edit` 目标非 `'active' | 'pending'`、或 `expectedUpdatedAt` 不匹配 → `DomainError('conflict')` → HTTP `409`。
- `PUT /v1/memories/markdown` 携带的 `version` 与当前已生效快照 `markdownVersion()` 不一致 → `DomainError('conflict')` → HTTP `409`（服务端零写入，前端 `MemorySheet` 保留 `draft` 并展示最新服务端正文供核对）。
- 含 `SECRET` 凭据或超长/非法分段 → HTTP `400 code: 'invalid'`。
- 同一批次重复、游标重放、即时 `remember` 同轮 `trg_*` 重叠、助手复述、否定反转、跨 `scope`、一次性例外或 `combineEvidenceConfidence < 0.8` → 不晋升 `active`。

### 5. Good/Base/Bad Cases
- Good: 主人在两次独立 Web 对话批次分别表达“周报先看结论比较省时间”与“周报我更习惯先读结论”，后台核验双批次不重叠且贝叶斯合并置信度 `>= 0.8`，自动从 `observing` 晋升为 `active` 并刷新 `MEMORY.md`。
- Base: 用户打开 `MemorySheet` 编辑草稿期间后台自动晋升了一条新偏好，首次点保存返回 `409` 且草稿完好保留，核对最新内容后重基线保存成功。
- Bad: 把旧库 `unknown` 或外部邮件 `pending` 当作第 1 次证据与主人单次对话合并晋升；或在 `MemorySheet` 编辑态收到后台 SSE 刷新时直接用 `data.markdown` 覆盖用户正在输入的 `draft` / `baseVersion`。

### 6. Tests Required
- `packages/db/src/effects.test.ts`：断言隔离临时库 v14 → v15 迁移、旧 `pending` 回填 `'unknown'`、重复打开幂等及旧 SQL 插入兼容。
- `packages/core/src/memory.test.ts`：断言 `observing` 全检索面零泄漏、双批次同义印证、同批/重放/工具同轮/助手复述/跨项目/低置信相加/否定反转全部拒晋升、明确纠错 vs 临时例外 vs 歧义冲突、2 分钟防抖窗口删除与在途清空零复活、`consolidate` 防否定与异值误合并。
- `apps/daemon/src/app.test.ts` & `apps/web/src/memory-state.test.ts`：断言 RBAC、`pendingGroup` 分组与旧服务端回退、过时操作与 Markdown 版本漂移 `409`、草稿保留与失败重试状态机。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：对所有 pending 不区分信任来源直接按同文 exists 吞掉，或简单把两次低置信度相加
if (samePending) return { status: 'exists', id: samePending.id }
if (c1 + c2 >= 0.8) promoteToActive()
// 错误 2：前端编辑态在后台查询刷新时直接覆盖草稿与 baseVersion，导致静默吞掉后台新晋升记忆
useEffect(() => { if (data) { setDraft(data.markdown); setVersion(data.version) } }, [data])
```
#### Correct
```ts
// 正确 1：仅同 scope 的 observing 参与不重叠批次印证，使用贝叶斯对数赔率合并并在同步事务中复核快照与墓碑
if (isIndependentEvidence(m, evidence, batchOwnerMsgIds, batchTriggerIds) && combineEvidenceConfidence(next) >= WRITE_AT) { ... }
// 正确 2：前端编辑态锁定 draft 与进入编辑时的 baseVersion，遇后台变更触发 409 保留草稿由用户核对
useEffect(() => { if (data) setEditState(prev => syncServerMarkdown(prev, data.markdown, data.version)) }, [data?.markdown, data?.version])
```

## Scenario: Credential Completion Redaction, Unreadable Contract, Secret-Read Claim Guard & One-Time Exception

### 1. Scope / Trigger
- Trigger: 修改 `packages/core/src/{credentials.ts,agents.ts,review.ts}` 中凭据请求完成态、凭据工具返回契约、模型输出守卫或凭据审批/例外代用时触发。

### 2. Signatures
- `CREDENTIAL_SAVED_SUMMARY = '已安全保存'`
- `credentialRequestView(row): CredentialRequestView`
- `detectSecretReadClaim(text: string): boolean`
- `isCredentialApproval(approval): boolean` / `isCredentialExceptionApproval(approval): boolean`
- `canGrant(approval): boolean` / `Reviewer.decide(id, approve, note?, scope?)`
- `credential_list` / `request_credential` / `get_my_settings(credentials)` 返回字段

### 3. Contracts
- **完成态固定脱敏**：`CredentialVault.submitRequest` 落库 `resolvedSummary: '已安全保存'` 且 `accountPreset: null`（`vault` 目标先写 `credentials.account` 元数据）；`credentialRequestView` 对所有新旧 `status === 'submitted'` 记录统一输出 `accountPreset: null`、`resolvedSummary: '已安全保存'`，绝不回显账号、`secretHint` 或原始摘要；`credentialRequestViewFor` 对 `submitted` 置 `canSubmit: false`，非 admin 的 `cancelled`/`expired` 归一化 `'已取消'`/`'已过期'` 并清 `decidedBy`。
- **秘密不可读系统契约**：`credential_list` 与 `get_my_settings` 的 `credentials` 域继续返回 `account`/`hosts`/`policy`/`hasSecret` 等非秘密元数据（不含 `secret`/`secretRef`/`secretHint`），显式声明 `secretReadable: false`、`secretAccess: 'host_only'`；`credential_list({ include_secret: true })` 确定性返回 `ok: false`、`code: 'secret_unreadable'`、`secretReadable: false`、`secretAccess: 'host_only'`、`usageTools: ['credential_fetch','browser_fill_credential']` 与元数据列表；`request_credential` 返回 `secret_readable: false`，`<credential_ready ... secret_readable="false" />`，`recent()` 凭据卡标记 `status=…, secret_readable=false`；不新增任何向模型返回明文或通用读密接口。
- **纯词法错误承诺守卫**：`detectSecretReadClaim(text)` 零 `SecretStore` 访问，先剥离三反引号代码块与行内代码；仅当同一非代码分句同时满足“第一人称主语 + 读取/收到动词（收到/拿到/读到/读取/看到/查看/获取/记下/得到）+ 直接指向你的秘密对象”且无否定/能力限制词时命中；英文同理 `I've/have/just + received/read/seen/got/obtained/retrieved + your + secret`。正常引导填卡、已发起保存、宿主代用、`max_tokens`、代码、否定与技术讨论不拦截。接入 Router `reply`/`message_owner` 与 Worker `report`；命中返回 `{ ok: false, code: 'secret_unreadable', secret_readable: false, error }`；`reply` 在含秘密信号草稿时禁用早发气泡，首泡写入前校验，避免写后拒绝。
- **凭据审批与宿主一次性例外**：普通凭据使用沿用默认 `ask`、仅本次/永久允许（仅绑定域名）与外部写/花钱强制单次；`credentialException: true` 例外代用恒 `canGrant === false`、`Reviewer.decide` 强制 `effectiveScope = 'once'`、不匹配/不消费任何 `standingGrants`、不生成任务级或长期授权；`extractApprovalDetails` 确定性输出 `用途`/`目标`/`动作`，绝不包含或向模型回传秘密明文。无法在宿主绑定边界内安全代用的目标拒绝自动代用并引导人工处理。

### 4. Validation & Error Matrix
- 重复提交/取消已处理 `crq_*` → `DomainError('conflict')` → HTTP `409`；提交时目标失效 → `404` 且零 `SecretStore` 写入。
- `credential_list({ include_secret: true })` → 确定性 `ok: false, code: 'secret_unreadable'`，不抛出、不返回秘密。
- `detectSecretReadClaim` 命中 → 工具返回 `ok: false, code: 'secret_unreadable'`，不写入消息；正常否定/代码/技术讨论/普通消息放行。
- 例外代用审批传入 `scope: 'always'` → 仍只执行一次，`grantId` 为空、`standing_grants`/`grants` 零新增。

### 5. Good/Base/Bad Cases
- Good: 管理员提交凭据卡后界面只显示一次 `已安全保存`；Worker 调 `credential_list` 仅见元数据与 `secretReadable: false`；模型误称“我已经收到你的 API Key”被拒并重写，而“我无法读取你的 API Key”正常发送。
- Base: 模型执行 `credential_fetch` 时 `policy='ask'`，管理员仅批准「仅本次」，执行器消费一次令牌并 `scrubSecrets` 擦除回显；一次性例外审批即使请求永久允许也只生效一次。
- Bad: `submitRequest` 把 `secretHint`/账号写入 `resolvedSummary`；`credential_list` 返回 `secretRef` 或允许 `include_secret`；仅靠 Prompt 约束模型不声称读到密钥；把 `credentialException` 当作可永久授权。

### 6. Tests Required
- `packages/core/src/credentials.test.ts`：断言新旧 `submitted` 摘要归一化、`credential_list`/`request_credential` 不可读契约、`detectSecretReadClaim` 正反例、router `reply` 错误承诺拦截且正常回复可重试。
- `packages/core/src/review.test.ts` 与 `apps/daemon/src/app.test.ts`：断言 `isCredentialApproval`/`isCredentialExceptionApproval`、`canGrant === false`、`decide` 强制 `once` 零长期授权、`extractApprovalDetails` 三要素与管理员审批门禁。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：提交后把账号/掩码 hint 拼进完成摘要
resolvedSummary = [credentialRow.name, credentialRow.account, credentialRow.secretHint].filter(Boolean).join(' · ')
// 错误 2：允许 include_secret 或批量读取 SecretStore 扫描输出
if (include_secret) return { credentials: views.map(v => ({ ...v, secret: this.secretOf(v.id) })) }
```
#### Correct
```ts
// 正确 1：固定摘要且清空账号预填
const resolvedSummary = CREDENTIAL_SAVED_SUMMARY
this.store.db.update(schema.credentialRequests).set({ resolvedSummary, accountPreset: null }).where(eq(schema.credentialRequests.id, id)).run()
// 正确 2：确定性拒绝并声明宿主持有
if (include_secret === true) return { ok: false, code: 'secret_unreadable', secretReadable: false, secretAccess: 'host_only', credentials }
```
