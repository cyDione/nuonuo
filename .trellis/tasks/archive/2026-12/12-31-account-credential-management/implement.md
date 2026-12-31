# Implementation Plan — 账户与凭据管理及安全输入卡片（AC-01 ~ AC-08 · 已批准版）

- **Active task**: `.trellis/tasks/12-31-account-credential-management`
- **规格与调研依据**: [prd.md](./prd.md)、[design.md](./design.md)、[research/credential-survey.md](./research/credential-survey.md)、根目录 [AGENTS.md](../../../AGENTS.md)
- **已锁定用户决策（2026-12-31）**:
  1. **凭据入口**：新增 `设置 → 连接 → 凭据`（`#/settings/credentials`），并在右侧栏 `权限` 提供快捷跳转入口。
  2. **卡片与管理权限**：仅 `admin` 设备可查看、增删改凭据及提交/取消卡片；非 `admin` 设备仅显示只读提示「请在管理员设备填写此凭据」。
  3. **统一先询问策略与明确双选**：所有凭据（`api_key` 与 `login`）一律默认 `policy = 'ask'`（先询问，绝不保留“API Key 默认自动使用”）；凭据输入卡与凭据使用确认卡均明确提供 **「仅本次」**（`once`）和 **「永久允许」**（`always`）两个选项；「永久允许」严格限定在凭据绑定的精确 `hosts`/目标与当前策略指纹内，**绝不绕过外部写操作（`POST/PUT/PATCH/DELETE`）、花钱操作（`spending`）或既有 `Reviewer`**。
  4. **同批安全加固**：同批修复 `/v1/settings/mcp` 明文敏感配置迁移入 `SecretStore` 与浏览器 `SNAPSHOT_SCRIPT` `<input type="password">` `.value` 快照泄漏。
- **代码基线与工作区**: `/Users/wuchunyu/Documents/MyProjects/nuonuo`（`main@e8fb88d`；注意保护未关联脏文件 `.trellis/config.yaml`，严禁回滚或纳入业务提交）
- **验证等级**: **L**（涉及核心凭据安全隔离、跨 `db` / `models` / `agent-runtime` / `core` / `daemon` / `client` / `web` 多包契约、`/v1/*` 协议扩展与 SQLite 迁移兼容）

---

## 1. 阶段拆解与串行 Worker 派工顺序

由于 Monorepo 存在严格单向类型与构建依赖（`db` → `models` → `agent-runtime` → `core` → `daemon`；`client` / `web` 对接 `/v1/*`），执行 `task.py start` 激活任务后，按 **3 个串行开发阶段 + 1 个独立只读安全评审阶段** 依次派发 `role: "Worker"` 会话：

1. **`ACM-S1`（数据迁移、浏览器快照密码掩码、凭据内核与统一先询问/双选宿主代理工具）**
   - 包范围：`packages/db`、`packages/agent-runtime`、`packages/core`
2. **`ACM-S2`（Daemon `/v1` 凭据与卡片接口、MCP 密钥平滑入库、`admin` RBAC 与 `@nuonuo/client` 同步）**
   - 包范围：`apps/daemon`、`packages/client`
3. **`ACM-S3`（Web 凭据设置页、硬编码 `<CredentialRequestCard />`、凭据确认双选卡、双语 i18n 与浏览器实测）**
   - 包范围：`apps/web`
4. **`ACM-R1`（L 级独立只读代码与安全边界终审）**
   - 只读核查全量 diff、`AC-01` ~ `AC-08` 证据、零明文红线与「永久允许不绕过写操作/花钱/`Reviewer`」不变量。

---

## 2. 分阶段执行清单（Ordered Checklist）

### 激活步骤：进入 `in_progress`（Main / 承接会话）
- [x] 用户已批准 4 项重大设计选择，已写入 `prd.md`、`design.md`、`implement.md` 并通过 `task.py validate` 校验。
- [ ] 执行 `python3 ./.trellis/scripts/task.py start 12-31-account-credential-management` 将任务状态由 `planning` 切换为 `in_progress`，按序派发 `ACM-S1` Worker。

---

### Stage `ACM-S1`：底层迁移、快照脱敏、凭据库内核与宿主代理工具
**允许修改范围**：
- `packages/db/src/{schema.ts,migrations.ts,effects.test.ts}`
- `packages/agent-runtime/src/{browser.ts,browser.test.ts,mcp.ts,mcp.test.ts}`
- `packages/core/src/{credentials.ts(新增),credentials.test.ts(新增),agents.ts,engine.ts,model.ts,prompts.ts,review.ts,review.test.ts,memory.ts,memory.test.ts,index.ts}`

**实施要点**：
1. **SQLite Migration `20`（`packages/db`）**：
   - [ ] 在 `migrations.ts` 尾部追加第 `20` 步迁移创建 `credentials`（`policy` 默认 `'ask'`，取值 `'ask' | 'always'`）与 `credential_requests`（含 `grant_scope: 'once' | 'always' | null`）表及索引，同步更新 `schema.ts` 与 `effects.test.ts`（验证 v19 → v20 平滑升级与重复打开幂等）。
2. **浏览器密码框快照与宿主代填原语（`packages/agent-runtime`）**：
   - [ ] 修改 `browser.ts` 的 `SNAPSHOT_SCRIPT`：对 `input[type="password"]`（大小写无关）屏蔽 `el.value`，非空仅标注 `[已填写]` 或回退 `aria-label`/`placeholder`/`name`，补齐 `browser.test.ts` 断言填密后 `snapshot()` 与 `Blobs` 零明文泄漏。
   - [ ] 在 `BrowserManager` 增加宿主级 `fillCredential(ticketId, { allowedHosts, usernameRef?, account?, passwordRef, secret, submitRef? })`：在异步前后双重校验 `assertNoHandoff(ticketId, epoch)`，核验 `page.url()` 为合法 `https:`（或显式 `localhost`/`127.0.0.1`）且 `hostname` 精确命中 `allowedHosts`，核验 `passwordRef` 对应可见 `<input type="password">`，填密后 `stepLog` 仅记脱敏动作名。
   - [ ] 在 `McpManager` 支持连接前动态解析敏感 `env` / `headers`（使 `conn.key` 能感知密钥轮换自动重连且日志零明文）。
3. **凭据库、统一先询问/双选授权与宿主代理工具（`packages/core`）**：
   - [ ] 新建 `packages/core/src/credentials.ts`（`CredentialVault`）：
     - 封装 `credentials` CRUD：新建默认 `policy = 'ask'`（`api_key` 与 `login` 一致）；主机名规范化校验（拒绝通配符 `*`、空数组、URL 路径混淆）；`assertHostsOrigin`（修改 `hosts` 未重传 `secret` 抛 `DomainError('invalid')`；修改 `hosts` 或 `account` 时自动撤销关联 `standing_grants` 并重置 `policy = 'ask'`，除非重填 `secret` 时显式指定 `policy: 'always'`）；脱敏掩码规则（`login` 或 `< 12` 字符恒为 `'••••••'`，`>= 12` 位 `api_key` 为 `'••••' + last4`）；`SecretStore` 同步读写删；
     - 封装 `credential_requests` 状态机：`createRequest`（同 `ticketId + target` 旧 `pending` 自动 `expired`）、`submitRequest(id, { account?, secret, grant: 'once' | 'always' })`（CAS `pending -> submitted`，非 `pending` 抛 `DomainError('conflict')`；`grant === 'once'` 存 `policy: 'ask'` 并为挂起 `ticketId` 签发一次性消费令牌；`grant === 'always'` 存 `policy: 'always'` 并同步建立限域 `standing_grants`）、`cancelRequest`、`expireForTicket`（挂入 `Engine.end` 事务并清理未消费单次令牌）；
     - 封装 `scrubSecrets(text, secrets)`：擦除原值、`encodeURIComponent` 及 Basic Auth Base64 编码串为 `[REDACTED_CREDENTIAL]`。
   - [ ] 实现并挂载 Agent 工具（`credentialsExtension` + `agents.ts`）：
     - **Router 工具**：`request_credential`（加入 `OWNER_ONLY_ROUTER_TOOLS`，仅 `isOwnerDirectTurn(engine)` 可调，纯写 `crq_*` 元数据无执行副作用；`reply` 支持绑定当轮生成的 `crq_*` 至 `messages.meta.credentialRequestId`）；在 `OpenLink` 描述与正则中预支持 `settings/credentials`。
     - **Worker 工具**：`credential_list`（无密元数据）、`request_credential`（硬拦截 `proactive` 与 `externalOrigin(ticket)`）、`credential_fetch` 与 `browser_fill_credential`：
       - 执行顺序严格保证：① 拦截 `proactive` / `externalOrigin`；② 强制核验精确 `hosts`（`credential_fetch` 禁跨域名重定向带头，`browser_fill_credential` 批准后执行前再次复核 `page.url()` 域名与 `handoffEpoch`）；③ 检查 `Reviewer` `settings.deny`；④ 命中 `spending(...)` 无条件强制单次 `Approval`（`canGrant = false`）；⑤ 凭据处于 `'ask'` 且无单次消费令牌时发起凭据使用确认 `Approval`（`input.credentialUse = true`，支持 `scope: 'once' | 'always'`）；⑥ 即使凭据已处于 `'always'`，`credential_fetch` 的 `POST/PUT/PATCH/DELETE` 外部写请求**仍必须经过 `Reviewer.gateTool` 审核/确认**，且写操作审批上的 `scope: 'always'` 仅升级该凭据在绑定 `hosts` 下的凭据授权而绝不放行任意外部写操作。
     - **受限跟进 Worker 隔离**：确认 `engine.isFollowupTask(ticket)` 仍严格保持 3 工具白名单，零凭据工具混入。
   - [ ] 更新 `Reviewer`（`review.ts`）：支持 `credential:<crd_id>:hosts=<sorted_hosts>` 的 `standing_grants` 与 `credentials.policy` 双向同步（`revokeGrant` 同步将对应凭据 `policy` 回退至 `'ask'`），扩展 `extractApprovalDetails` 提取凭据使用目标域名、HTTP 方法与账号摘要（零秘密字段）；更新 `Engine.stage(ticket)`、`memory.ts` `SECRET` 正则与 `prompts.ts`。

**Stage `ACM-S1` 必验项**：
- `pnpm --filter @nuonuo/db typecheck && pnpm --filter @nuonuo/agent-runtime typecheck && pnpm --filter @nuonuo/core typecheck`
- `pnpm test packages/db/src/effects.test.ts packages/agent-runtime/src/browser.test.ts packages/core/src/credentials.test.ts packages/core/src/review.test.ts packages/core/src/memory.test.ts`（含专项断言：`api_key` 与 `login` 默认皆先询问、`once` 消费一次后再次询问、`always` 在绑定 `hosts` 读/填表免问但遇 `POST/PUT/PATCH/DELETE` 仍过 `Reviewer.gateTool`、遇 `spending` 强制单次、跨域名与跨源重定向硬拦截）
- 因触及 `prompts.ts`，实跑离线零 Token `pnpm eval`（严禁加 `NUONUO_EVAL_LIVE=1`）。

---

### Stage `ACM-S2`：Daemon `/v1` 接口、MCP 密钥入库迁移、`admin` RBAC 与客户端 SDK
**允许修改范围**：
- `apps/daemon/src/{app.ts,runtime.ts,v1-rbac.ts,views.ts,settings-tools.ts,channel-approvals.ts,data.ts,mcp-secrets.ts(可选新增)}`
- `apps/daemon/src/{app.test.ts,auth-service.test.ts,channel-approvals.test.ts,clients.test.ts,settings-tools.test.ts}`
- `packages/client/src/index.ts`

**实施要点**：
1. **Runtime 接线与 MCP 密钥加固（`apps/daemon/src/runtime.ts`, `mcp-secrets.ts`）**：
   - [ ] 实例化 `CredentialVault(store, secrets, bus)`，注册 `credentialsExtension`、`Reviewer` 执行器与 `revokeGrant` 回调同步，将 `credentials` 状态摘要并入 `reviewer.accountFingerprint`。
   - [ ] 实现 MCP 敏感 `env` / `headers` 自动入 `SecretStore`（`mcp:<server>:env:<k>` / `mcp:<server>:header:<k>`）：启动时自动迁移历史非 `${VAR}` 明文并改写 KV 为 `'••••••'`；`PUT /v1/settings/mcp` 保留 `'••••••'` 不覆盖、校验 HTTP MCP 修改 `url` 域名时不得沿用旧 `'••••••'` 掩码敏感头、删项同步删 `SecretStore`、`GET /v1/settings/mcp` 仅返掩码。
2. **HTTP `/v1/*` 路由、`admin` RBAC 与事件推送（`app.ts`, `v1-rbac.ts`, `views.ts`）**：
   - [ ] 实现 `GET/POST /v1/credentials`、`PATCH/DELETE /v1/credentials/:id`、`POST /v1/credential-requests/:id/submit`（接收 `{ account?, secret, grant?: 'once' | 'always' }`，支持 `vault`、`source`、`plugin`、`mcp` 四类目标写入、审计日志与 Worker `<credential_ready>` 唤醒）、`POST /v1/credential-requests/:id/cancel`。
   - [ ] 在 `v1-rbac.ts` 锁定 `/credentials*` 与 `/credential-requests*` 写/管理接口严格要求 `admin`；在 `enrichMessage`、`ticketViewFor` 与 `/v1/state` 中向非 `admin` 设备附带只读脱敏 `credentialRequest(s)` 视图（`canSubmit: isAdminOf(c)`）；在 `ticketViewFor` / `/v1/approvals` 向前端透传 `credentialUse?: boolean`；在 `/v1/hello` 对已认证客户端声明 `'credentials.v1'`。
   - [ ] 外部 IM 渠道隔离：外部渠道工单产生 `crq_*` 时，仅通过来源通道发送客户端安全填写引导文本，不开放渠道文本回填。
   - [ ] 在 `settings-tools.ts` 补充凭据无密摘要与 `open: { route: 'settings/credentials', label: '打开凭据' }`；确认 `data.ts` `exportAll()` 零秘密与零 `secret_ref` 导出。
3. **`@nuonuo/client` SDK 同步（`packages/client/src/index.ts`）**：
   - [ ] 保持零依赖同构约束，补充可选 `CredentialView`、`CredentialRequestView`、`Message.credentialRequest` 类型及 `listCredentials` / `submitCredentialRequest` / `cancelCredentialRequest` 方法，并在 `apps/daemon/src/clients.test.ts` 补齐测试。

**Stage `ACM-S2` 必验项**：
- `pnpm --filter @nuonuo/client typecheck && pnpm --filter @nuonuo/daemon typecheck`
- `pnpm test apps/daemon/src/app.test.ts apps/daemon/src/auth-service.test.ts apps/daemon/src/clients.test.ts apps/daemon/src/settings-tools.test.ts`

---

### Stage `ACM-S3`：Web 凭据设置页、聊天 `<CredentialRequestCard />`、凭据确认双选卡、双语 i18n 与浏览器验收
**允许修改范围**：
- `apps/web/src/{api.ts,route.ts,route.test.ts,Chat.tsx,tasks.tsx,RightPane.tsx,i18n.en.ts}`
- `apps/web/src/settings/{Settings.tsx,Credentials.tsx(新增),Mcp.tsx}`
- `apps/web/src/credentials.test.ts(新增)`

**实施要点**：
1. **跨端类型与路由同步（`api.ts`, `route.ts`, `Settings.tsx`, `RightPane.tsx`）**：
   - [ ] `api.ts` 补充 `CredentialView`（`policy: 'ask' | 'always'`）、`CredentialRequestView`（`grantScope?: 'once' | 'always' | null`）、`Message.credentialRequest`、`Ticket.credentialRequests`、`Approval.credentialUse`（**严禁把单行镜像 `export type` 折行**）。
   - [ ] `route.ts` 的 `SETTINGS_TABS` 在 `'connect'` 组加入 `'credentials'`；`Settings.tsx`「连接」分组挂载懒加载 `Credentials.tsx`；`RightPane.tsx` `权限` 页底部增加「已保存凭据 ›」快捷入口，且撤销凭据类已记住允许后同步失效 `['credentials']` 缓存。
2. **设置页 `Credentials.tsx` 与 `Mcp.tsx` 掩码体验**：
   - [ ] `Credentials.tsx` 置于 `.settings-static` 规范下，复用 `settings/kit.tsx` 实现凭据列表、新增/编辑（`API Key` / `账号与密码` 切换、绑定域名列表、认证头配置、使用策略 **`每次询问`［所有类型新建默认］ / `永久允许（仅限绑定域名）`** 切换及边界提示、轮换密钥与删除确认）与「其他连接凭据」状态跳转。
   - [ ] `Mcp.tsx` 支持显示 `••••••` 掩码值并在未改动掩码行时原样保留密钥。
3. **硬编码 `<CredentialRequestCard />` 与凭据使用确认卡双选按钮（`Chat.tsx`, `tasks.tsx`）**：
   - [ ] 实现独立 `<CredentialRequestCard />`（物理隔离 `SurfaceView`，挂载于 `Chat.tsx` 消息流与 `tasks.tsx` `NeedsYou`，按 `crq_*` 去重）：顶部确定性展示服务端 `用途` 与 `绑定域名`；提供 `type="password"` + 显隐切换；`vault` 目标明确呈现 **「仅本次」** 与 **「永久允许」** 两个选择及「取消」（附边界说明「永久允许仅限绑定域名，外部写操作与付款仍需确认」）；提交后原地冻结为只读摘要态；处理 `409 Conflict` 静默刷新对齐；`canSubmit === false` 时仅展示只读提示「请在管理员设备填写此凭据」。
   - [ ] 更新 `tasks.tsx` 的 `ApprovalCardView` 与 `NeedsYou`：当 `a.credentialUse` 为真时，明确展示 **「仅本次」**（`scope: 'once'`）、**「永久允许」**（`scope: 'always'`，仅 `a.standing !== false` 非花钱操作显示）与 **「取消」** 按钮，提交「永久允许」后同时失效 `['grants']` 与 `['credentials']`。
4. **常规软件文案与双语 `i18n.en.ts`**：
   - [ ] 严格遵守项目记忆 `[m-56ef22d6]`（简洁常规软件用语，无拟人自述或口语赘述）；所有新增中文文案使用静态字面量 `tx('...')` 并在 `apps/web/src/i18n.en.ts` 完整对齐英文翻译与占位符。

**Stage `ACM-S3` 必验项**：
- 全量门禁：**`pnpm check`**（11 包 `typecheck` + 全部 Vitest 单测含 `harness.test.ts` / `web-types.test.ts` + `web` & `daemon` 生产构建）。
- 浏览器可视化与交互验收（隔离临时 `NUONUO_HOME`，使用 Kettu `browser_navigate` 验证）：
  1. `#/settings/credentials` 新增 `api_key` 与 `login` 默认均选中「每次询问」、刷新后掩码显示（`login` 恒 `••••••`）、修改域名未重填密钥拦截、右侧栏 `权限` 快捷入口跳转；
  2. `#/settings/mcp` 保存含 Token 的请求头后刷新显示 `••••••` 且底层 SQLite `kv` 无明文；
  3. 对话内 `<CredentialRequestCard />` 与凭据使用确认卡均清晰呈现「仅本次」与「永久允许」两个选项，提交后原地冻结且聊天历史无明文；
  4. 切换英文界面（`en`）与 `375x812` 窄屏视口检查无漏译、无横向溢出。

---

## 3. 验证命令、回滚点与需要暂停的风险

### 3.1 统一验证门禁
- **必跑全量门禁**：`pnpm check`（仓库根目录执行，必须 0 错误全绿）。
- **条件必跑门禁**：`pnpm eval`（离线零 Token 模式；严禁运行 `NUONUO_EVAL_LIVE=1`，严禁触碰宿主机 `~/.nuonuo` 真实数据目录）。

### 3.2 需要立即暂停并上报 TaskLead / Main 的风险清单
1. **明文越界风险**：实施或测试中一旦发现任何边缘路径可能将凭据明文写入 SQLite、`Blobs`、`messages`、`triggers`、`session_events`、`audit_log` 或控制台日志，立即暂停并修复设计后再继续。
2. **「永久允许」权限逃逸风险**：若发现 `policy === 'always'` 或 `standing_grants` 在任何组合下会绕过 `credential_fetch` 的外部写方法（`POST/PUT/PATCH/DELETE`）`Reviewer.gateTool` 审核、绕过 `spending(...)` 花钱单次确认、允许跨域名重定向带认证头，或在修改 `hosts`/`account` 后仍沿用旧授权，必须立即阻断。
3. **跨阶段契约回改或架构守卫冲突**：`ACM-S2` / `ACM-S3` Worker 若发现必须修改上游已验收包（如 `packages/core` 或 `packages/db`）的导出契约，或触碰 `TicketStage` 8 态枚举、`1..19` 历史迁移、`web`/`client` 零后端依赖守卫，须暂停并交 TaskLead 统一调度，禁止跨范围私改。
4. **工作区未关联脏文件误伤风险**：根目录 `.trellis/config.yaml` 存在未提交改动，任何阶段禁止运行 `git reset` / `git checkout .` / `git stash` / `git clean`；若发现该文件被意外改动须立即暂停。
5. **Phase 3 提交门禁**：`ACM-R1` 独立只读评审通过并完成 `.trellis/spec/` 评估更新后，必须停在 `git commit` 前，拟定排除 `.trellis/config.yaml` 的提交清单交 Main 向用户请求最终提交授权。
