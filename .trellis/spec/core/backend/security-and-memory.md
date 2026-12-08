# `@nuonuo/core` 安全审核与记忆隔离规范

## 1. 代码层硬编码安全红线（`review.ts`, `gate.ts`, `access.ts`）

安全边界**全部写死在代码层，不靠 Prompt 自觉**。`Reviewer.gateShell` / `gateTool` 在所有白名单、授权或审核模型之前强制执行以下判定：

1. **自定义拒绝正则（`settings.deny`）** → `block`。
2. **凭据读取/导出拦截（`credentialAccess(command)`）** → 无条件 `block`（覆盖 SSH 私钥、`.git-credentials`、`.netrc`、`gh auth token`、`hosts.yml`、AWS/GCP/Azure/kube/docker/npmrc/pypirc、macOS `security` / Linux `secret-tool` / `gpg --export`、`/etc/shadow`、`.nuonuo/secrets|token`）。
3. **只读来源保护（`sources.github === 'read'`）** → `block`。
4. **永不访问目录（`access.shellTouchesNever` + `LOCKED_NEVER`）** → `block`（`~/.ssh`、`~/.gnupg`、`~/Library/Keychains`、`~/.aws`、`~/.config/gcloud`、`~/.kube`、`~/.docker` 及用户自定义 `never`）。
5. **花钱与支付行为（`spending(action, 'shell' | 'tool')`）** → 无条件 `escalate` 给主人审批（覆盖 Stripe/PayPal/Alipay/WeChat Pay API 及支付/下单类工具），且 **`canGrant` 永不允许授权豁免**（破坏性操作同理）。
6. **越界写盘升级**：非沙箱且非远端执行时，`access.shellWritesOutside` 命中工作区外写入自动升为 `risk: 'external'`。
7. **静默主动任务永不打扰主人**：`mandate.strength === 'proactive'` 的任务命中升级时，由 `escalateAction` 直接转为 `block`，绝不弹窗审批。

**审核执行与 `ToolGate`**：
- `Reviewer` 支持 TypeSafe Jev 决策模型（置信度阈值 `DECISION_CONFIDENCE = 0.75`，不可达时回退 `router` LLM，但绝不绕过 `budget` 错误）与 LLM `generateStructured`。
- 审批是持久化且严格最多执行一次（At-Most-Once）的：`Reviewer.decide(id, true)` 在同一 `store.atomic()` 事务内将状态置为 `'approved'` 并入队 `Effects('approval.execute')`；`executeApproved(id)` 先用 `'approved' -> 'executing'` 原子 CAS 抢锁，通过 `wrapShell` 强制走同一 Docker 沙箱与超时配置（`jobs.run(..., { promotable: false })` 等待完整退出），并将所有业务错误捕获为工具消息写入 `'executed'`（严禁抛错触发 `Effects` 退避二次重跑）；`describe()` 异步补齐结构化 `ApprovalCard`。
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

## 2. 记忆信任隔离与分级召回（`memory.ts`, `distiller.ts`, `agents.ts`）

1. **信任等级由代码而非模型决定**：
   - 使用按实例隔离的 `WeakMap<Engine, RouterContext>`（`routerContextOf(engine)`），严禁模块级全局共享状态。
   - Router 每次 `formatInbox` 重算 `trust`：仅当本批次含请求触发且**每一条**都满足 `engine.isOwnerChat(id)`（主人 WebChat/Cron 或白名单聊天渠道，绝不含 GitHub/邮件，也不含纯汇报/审批批次）时才为 `'user'`。
   - Worker 仅当 `mandate.strength === 'explicit'`、全部源触发为主人且会话未被污染（`!engine.tainted(sessionId)`）时才为 `'system'`；一旦收到任何非主人触发，该 Worker 会话永久标记 `tainted`；静默主动任务固定 `'external'`。
2. **`active` vs `pending` 写入门禁（`memory.ts`）**：
   - 仅当 `trust !== 'external' && !heated && confidence >= WRITE_AT (0.8)` 才直接写 `'active'`；否则进入 `'pending'` 待审；`< REVIEW_AT (0.5)` 直接 `'dropped'`。
   - `SECRET` 正则直接拒收任何 API Key / Token / 私钥。
   - **高情绪吐槽门禁（`isHeatedText` + mood 插件 `heated` 回调）**：主人气话/吐槽强制进 `'pending'`，防止情绪宣泄污染长期记忆（验证见 `memory.test.ts`）。
3. **分级召回与零热路径向量调用**：
   - 对话热路径 `memory.inline()` 仅做 0ms 本地关键词 + CJK bigram 匹配（`vector: false`，严格 0 次 embedding 调用，验证见 `memory.test.ts`）。
   - `search_memory` 工具与 `Distiller` 使用关键词（0.45）+ 向量余弦（0.55）混合检索（4s 超时回退纯关键词）；`prompt()` 输出按确定性排序的索引 + 2,500 字符上限的画像摘要以保 Prompt Cache。
   - `Distiller` 在回复路径外按会话游标（`memory:cursor:${cnv}`）防抖触发，`filter` 分流 + `summarizer` 提炼 0-3 条（`'review'` 分流将置信度封顶 `0.79` 强制进 `pending`）；`consolidate()` 清理过期情景记忆并合并 Jaccard `>= 0.85` 近似重复项。
