# 技术设计 — 账户与凭据管理及安全输入卡片（v1.1 · 已合入用户确认决策）

## 1. 架构分层与单向依赖边界

严格遵循 `AGENTS.md` 与 `apps/daemon/src/harness.test.ts` 单向依赖守卫：

```mermaid
flowchart TD
  DB["packages/db<br/>Migration 20: credentials + credential_requests"]
  MOD["packages/models<br/>SecretStore / EnvAwareSecrets / isSecretEnvName"]
  RT["packages/agent-runtime<br/>SNAPSHOT_SCRIPT 密码掩码 + browser_fill_credential 钩子 + McpManager 密钥注入"]
  CORE["packages/core<br/>CredentialVault + request_credential + credential_fetch + Reviewer 统一先询问/双选门控"]
  SRC["packages/sources<br/>复用既有 SourceRegistry / PluginManager secret 槽位与 sdk.oauth"]
  DMN["apps/daemon<br/>/v1/credentials* + /v1/credential-requests* + MCP 密钥迁移 + admin RBAC + IM 引导"]
  CLI["packages/client (零后端依赖)<br/>可选 Credential / CredentialRequest DTO 与提交 SDK"]
  WEB["apps/web (零后端依赖)<br/>硬编码 CredentialRequestCard + 凭据确认双选卡 + 设置 → 连接 → 凭据 + 双语 tx()"]

  MOD --> DB
  RT --> DB & MOD
  CORE --> DB & MOD & RT
  SRC --> DB & MOD & RT & CORE
  DMN --> DB & MOD & RT & CORE & SRC
  WEB -.->|"/v1/* Bearer + fetch SSE"| DMN
  CLI -.->|"/v1/* Bearer + fetch SSE"| DMN
```

### 核心安全不变量（代码层硬卡控）
1. **双层存储分离**：SQLite 只存非敏感元数据与 `secretRef`；秘密明文只进 `SecretStore`（`credential:crd_<id>:secret`、`source:<id>:<key>`、`plugin:<id>:setting:<key>`、`mcp:<server>:<env|header>:<key>`）。
2. **输入卡片与 `NuonuoSurface` 物理隔离**：凭据输入卡片绝不经过 `NuonuoSurface`、普通聊天消息（`POST /v1/conversations/:id/messages`）或问题回答（`POST /v1/tickets/:id/answer`），杜绝密码/API Key 落入 `messages`、`triggers` 或模型 Prompt。
3. **零模型可见性（Zero-Knowledge Execution）**：Router、Worker、Subagent、Watchdog 均无读取秘密明文的工具；Worker 仅通过宿主代理工具（`credential_fetch` / `browser_fill_credential`）按 `credential_id` 引用，在宿主进程网络/DOM 边界代填并对输出执行确定性秘密擦除（`scrubSecrets`）。
4. **域名防钓鱼死锁（Host Pinning）**：每条 `vault` 凭据绑定规范化小写域名列表 `hosts`（如 `["api.linear.app"]`）；修改已有凭据的 `hosts` 而不重填 `secret` 直接返 `400 invalid`（对齐 `ModelHub.assertKeyOrigin`）；`credential_fetch` 拒绝跨源重定向透传认证头，`browser_fill_credential` 强制校验 `new URL(page.url()).hostname` 命中 `hosts`。
5. **所有凭据一律先询问 + 精确限域「仅本次 / 永久允许」**：不论 `api_key` 还是 `login`，默认策略均为 `'ask'`；卡片明确提供「仅本次」（`once`）与「永久允许」（`always`）；「永久允许」严格受限于绑定 `hosts`、目标账号及当前策略指纹，**绝不绕过外部写操作（`POST/PUT/PATCH/DELETE`）、花钱操作（`spending`）或既有 `Reviewer` 禁止/审核规则**。

---

## 2. 数据模型与 SQLite 增量迁移（Migration `20`）

在 `packages/db/src/migrations.ts` 末尾追加第 `20` 步增量迁移，并同步 `packages/db/src/schema.ts`（严禁改动 `1..19` 已发布迁移）：

### 2.1 `credentials` 表（主键前缀 `crd_`）
| 列名 | 类型 | 约束与语义 |
|---|---|---|
| `id` | `TEXT PRIMARY KEY` | `newId('crd')` |
| `name` | `TEXT NOT NULL` | 展示名称（如 `"Linear API"`、`"测试后台"`，1–80 字符） |
| `service` | `TEXT NOT NULL` | 归一化服务标识或主域名（如 `"linear"`、`"staging.acme.internal"`） |
| `kind` | `TEXT NOT NULL` | `'api_key' \| 'login'` |
| `account` | `TEXT` | 非机密账号标识（`login` 为登录用户名/邮箱；`api_key` 为可选账号备注或 Basic Auth 用户名） |
| `hosts` | `TEXT NOT NULL DEFAULT '[]'` | JSON `string[]`：允许使用该凭据的精确小写主机名列表（非空，禁止 `*` 通配符或含协议/路径脏串） |
| `auth_config` | `TEXT NOT NULL DEFAULT '{}'` | JSON：`api_key` 下 `{ scheme: 'bearer' \| 'header' \| 'basic', headerName?: string }`（默认 `{ scheme: 'bearer', headerName: 'Authorization' }`） |
| `policy` | `TEXT NOT NULL DEFAULT 'ask'` | `'ask' \| 'always'`：**所有类型新建默认恒为 `'ask'`（先询问）**；`'always'`（永久允许）仅代表允许在精确 `hosts` 内附带该凭据读取/填表，绝不免除外部写请求或花钱操作的 `Reviewer` 审核 |
| `secret_ref` | `TEXT NOT NULL` | 固定格式 `credential:<id>:secret` |
| `secret_hint` | `TEXT NOT NULL DEFAULT '••••••'` | 脱敏提示：`kind === 'login'` 或 `secret.length < 12` 恒为 `'••••••'`；`kind === 'api_key'` 且 `>= 12` 位为 `'••••' + secret.slice(-4)` |
| `last_used_at` | `INTEGER` | 最近一次宿主代理调用毫秒时间戳 |
| `created_at` / `updated_at` | `INTEGER NOT NULL` | 毫秒时间戳，索引 `credentials_service(service)`、`credentials_updated(updated_at)` |

### 2.2 `credential_requests` 表（主键前缀 `crq_`）
| 列名 | 类型 | 约束与语义 |
|---|---|---|
| `id` | `TEXT PRIMARY KEY` | `newId('crq')` |
| `conversation_id` | `TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE` | 卡片归属站内对话 |
| `ticket_id` | `TEXT REFERENCES tickets(id) ON DELETE CASCADE` | 关联工单（Router 直聊发起时为 `NULL`） |
| `session_id` | `TEXT` | 等待唤醒的 Worker 会话 ID（Router 直聊发起时为 `NULL`） |
| `title` | `TEXT NOT NULL` | 卡片标题（1–80 字符） |
| `reason` | `TEXT NOT NULL` | 申请原因说明（1–300 字符） |
| `target` | `TEXT NOT NULL` | JSON 判别联合（由服务端代码确定性校验，前端直接展示不可伪造的目标与域名事实）：<br/>• `{ type: 'vault', kind: 'api_key' \| 'login', name: string, service: string, hosts: string[], authConfig?: AuthConfig, credentialId?: string }`<br/>• `{ type: 'source', sourceId: string, sourceTitle: string, fieldKey: string, fieldLabel: string }`<br/>• `{ type: 'plugin', pluginId: string, pluginName: string, fieldKey: string, fieldLabel: string }`<br/>• `{ type: 'mcp', serverName: string, slot: 'env' \| 'header', key: string }` |
| `account_preset` | `TEXT` | 可选预填账号/用户名（绝不含密码） |
| `status` | `TEXT NOT NULL DEFAULT 'pending'` | `'pending' \| 'submitted' \| 'cancelled' \| 'expired'` |
| `grant_scope` | `TEXT` | `'once' \| 'always' \| NULL`（提交 `vault` 卡片时记录主人的明确选择：仅本次 / 永久允许） |
| `credential_id` | `TEXT` | 提交后关联的 `crd_*`（仅 `target.type === 'vault'`） |
| `resolved_summary` | `TEXT` | 提交/取消后的只读脱敏摘要（如 `"Linear API · ••••9f2a · 仅本次"` 或 `"测试后台 · admin@acme.internal · •••• · 永久允许"`） |
| `decided_by` | `TEXT` | 提交设备名称或 `'owner'` / `'system'` |
| `created_at` / `resolved_at` | `INTEGER` | 索引 `credential_requests_ticket(ticket_id, status)`、`credential_requests_conv(conversation_id, created_at)` |

---

## 3. 检测、出卡、回传与续跑状态机

```mermaid
sequenceDiagram
  participant Owner as 主人 (Web/Desktop Admin)
  participant Web as apps/web (CredentialRequestCard)
  participant Daemon as apps/daemon (/v1/*)
  participant Core as packages/core (CredentialVault + Engine + Reviewer)
  participant Worker as Worker Session (ses_*)
  participant Secrets as SecretStore (AES-256-GCM / Keychain)

  Worker->>Core: request_credential({ target, title, reason })
  Note over Core: 代码门禁：拦截 proactive 与 externalOrigin<br/>同 ticket+target 旧 pending 自动置 expired
  Core->>Core: store.atomic() 写入 crq_* (pending)<br/>唤醒 Router 简述原因并绑定 meta.credentialRequestId
  Core-->>Web: SSE message.created + ticket.updated
  Web->>Owner: 渲染硬编码 <CredentialRequestCard /> (绑定域名 + 掩码输入框 + 仅本次/永久允许)
  Owner->>Daemon: POST /v1/credential-requests/:id/submit { account?, secret, grant: 'once' | 'always' } (需 admin)
  Daemon->>Secrets: secrets.set(secretRef, secret) (明文不落 SQLite)
  Daemon->>Core: CAS pending -> submitted + 写 credentials (policy='ask'|'always') + 单次令牌/standingGrant + audit_log
  Core->>Worker: push('<credential_ready request_id=... credential_id=crd_... />', wake: true)
  Daemon-->>Web: 200 { request: redactedView } + SSE message.updated / ticket.updated
  Worker->>Core: credential_fetch / browser_fill_credential (仅传 crd_*)
  Core->>Core: 校验 hosts + spending + 凭据授权(once/always/ask) + 外部写操作 Reviewer.gateTool
  Core->>Secrets: secrets.get(secretRef) 宿主代填 + scrubSecrets 清洗输出
```

### 3.1 谁检测、谁发起
1. **Worker 执行期检测**：
   - Worker 通过 `credential_list({ service?, host? })` 查询可用凭据元数据（仅含 `id`, `name`, `service`, `kind`, `account`, `hosts`, `authConfig`, `policy`, `hasSecret`）。
   - 当缺少凭据、既有凭据返回 `401/403` 需轮换，或任务依赖未填密钥的 `source`/`plugin`/`mcp` 时，Worker 调用 `request_credential` 工具并结束当轮（等待主人提交）。
   - **代码硬门禁**：`mandate.strength === 'proactive'` 或 `engine.externalOrigin(ticket)` 调用 `request_credential`、`credential_fetch`、`browser_fill_credential` 时直接拒绝（不弹卡、不越权使用主人凭据）；工单 `stopTask` / `end` 时同一事务将关联 `pending` 的 `crq_*` 置为 `'expired'` 并清理该工单未消费的单次令牌。
2. **Router 主人直聊检测**：
   - 仅限 `isOwnerDirectTurn(engine)`（列入 `OWNER_ONLY_ROUTER_TOOLS`）：当主人主动提出「存一下我的 Notion API Key」「配置某网站账号密码」「把 Telegram Bot Token 填上」时，Router 直接调用无副作用的 `request_credential` 并在 `reply` 消息上挂载 `meta.credentialRequestId`，严禁引导主人在聊天输入框明文发送密码或密钥。

### 3.2 幂等、防重与工单阶段映射
- 同一 `(ticketId, canonicalTarget)` 若已有 `pending` 的 `crq_*`，再次申请时在同一事务将旧单置为 `'expired'` 并替换为最新请求单。
- **工单阶段兼容（不破坏 `TicketStage` 8 态枚举）**：存在 `pending` 的 `credential_requests` 时，`Engine.stage(ticket)` 归为 `'person/approve'`，确保 `/v1/inbox`、右侧栏 `活动 → 待确认` 计数与前端 `groupOwnerAsks().priority` 原生置顶展示，旧版 `@nuonuo/client` 零协议破坏。

---

## 4. 统一先询问授权模型（「仅本次 / 永久允许」）、宿主代理与隔离边界

### 4.1 统一先询问与「仅本次 / 永久允许」双层门控语义（核心规则）

所有 `vault` 凭据（不论 `api_key` 或 `login`）新建默认 `policy = 'ask'`，不存在默认自动放行：

1. **凭据录入卡 `<CredentialRequestCard />` 提交时的两个明确选项（`grant: 'once' | 'always'`，默认 `'once'`）**：
   - **`grant: 'once'`（仅本次）**：
     - 凭据写入 `credentials` 表，`policy` 设为 `'ask'`；
     - 若该卡片关联挂起工单 `ticketId`（即 Worker 正在等这把凭据完成当前步骤），`CredentialVault` 签发一张**进程内绑定 `(ticketId, credentialId, hostsHash)` 的一次性消费令牌**（仅抵扣本工单紧接着的**第 1 次**凭据层询问，消费一次、工单结束或凭据变更即刻销毁；且若该次调用本身是外部写请求或花钱操作，仍须照常通过 `Reviewer` 写/花钱审核）；
     - 若卡片由直聊录入（`ticketId === null`），无挂起工单，后续任何任务首次调用即弹出凭据使用确认卡。
   - **`grant: 'always'`（永久允许）**：
     - 凭据写入 `credentials` 表，`policy` 设为 `'always'`，并同步写入一条绑定 `credential:<crd_id>:hosts=<sorted_hosts>` 的 `standing_grants` 记录（使右侧栏 `权限 → 已记住的允许` 与 `设置 → 连接 → 凭据` 双向一致、任意一处均可一键撤销回 `'ask'`）。

2. **凭据使用确认卡（`Reviewer` Approval Card）上的两个明确选项（`scope: 'once' | 'always'`）**：
   - 当 `credential.policy === 'ask'` 且无有效单次消费令牌时，`credential_fetch` 或 `browser_fill_credential` 触发 `Reviewer` 审批升级（`tool: 'credential_fetch' | 'browser_fill_credential'`，`approvals.input` 携带 `credentialUse: true`、`credentialId`、目标域名、方法/动作与绑定指纹，**零秘密明文**）。
   - 前端确认卡（含结构化 `ApprovalCardView` 与回退 `NeedsYou` 卡片）识别 `credentialUse` 后，明确渲染两个正向选择按钮与拒绝按钮：
     - **「仅本次」**（`POST /v1/approvals/:id { approve: true, scope: 'once' }`）：仅执行当次已绑定实参的调用，凭据保持 `policy = 'ask'`，下次调用继续询问。
     - **「永久允许」**（`POST /v1/approvals/:id { approve: true, scope: 'always' }`，仅当 `canGrant(approval) === true` 即非花钱、非破坏性操作时可用）：执行当次调用，并在同一事务内写入精确限域 `standing_grants` 及将该凭据 `credentials.policy` 更新为 `'always'`（若当次调用恰好是 `credential_fetch` 外部写方法，`scope: 'always'` **仅将凭据本身在绑定 `hosts` 下的凭据使用策略升级为 `'always'`**，绝不为任意外部写请求写入通配 `standing_grants`！）。
     - **「取消 / 不同意」**（`{ approve: false }`）：拒绝当次调用并唤醒 Worker。

3. **「永久允许」的四道不可逾越红线**：
   - **红线 A（精确 `hosts` / 目标锁定）**：永久允许仅在 `credential.hosts` 精确匹配的 HTTPS 主机名（或显式 `localhost`/`127.0.0.1`）及原 `account` 下有效。
   - **红线 B（绝不绕过外部写操作审核）**：对 `credential_fetch` 的 `POST` / `PUT` / `PATCH` / `DELETE` 请求，即使 `credential.policy === 'always'`，宿主在放行“使用凭据”后**仍必须调用 `Reviewer.gateTool`**（严格执行 `review.external`、`review.mode`、`review.rules`、`review.deny` 与审核模型/人工确认）。
   - **红线 C（绝不绕过花钱操作单次确认）**：凡 `spending(display, 'tool', input)` 命中付款/下单/充值/金额字段，无论 `credential.policy` 是否为 `'always'`，**一律强制弹出单次确认卡**（`canGrant === false`，隐藏并拒绝 `scope: 'always'`）。
   - **红线 D（策略或目标变更自动失效）**：在 `PATCH /v1/credentials/:id` 修改 `hosts` 或 `account` 时，事务内自动撤销该 `credentialId` 关联的 `standing_grants` 并将 `policy` 重置为 `'ask'`（除非在重填 `secret` 的同时显式传入 `policy: 'always'`）；任何凭据增删改或 `ReviewSettings`/`LocalAccess` 变动均改变 `accountFingerprint` / `permissionsHash`，使旧待批 `Approval` 在 `verifyApproval()` 时立即失效（HTTP `409`）。

### 4.2 `credential_fetch`（API Key / Basic Auth 宿主代签请求）
- **输入**：`{ credential_id, url, method?: 'GET'|'HEAD'|'POST'|'PUT'|'PATCH'|'DELETE', headers?: Record<string, string>, body?: string, content_type?: string }`。
- **校验与执行顺序**：
  1. 校验 `!isProactive(ticket) && !engine.externalOrigin(ticket)`；校验 `crd_*` 存在且 `secrets.get(secretRef)` 非空。
  2. **URL 与域名强锁定**：复用 `assertFetchUrl` + `assertResolvedAllowed`（阻断云元数据 `169.254.169.254`；`tainted` 会话阻断回环与内网私网 IP）；`parsedUrl.hostname.toLowerCase()` 必须精确命中 `credential.hosts`（默认强制 `https:`，仅显式登记 `localhost` / `127.0.0.1` 时允许 `http:`）；手动跟踪重定向（`redirect: 'manual'`），**一旦重定向目标 `hostname` 偏离 `credential.hosts` 立即中止并报错**，绝不跨源泄漏认证头。
  3. **门控决策**：
     - 先检查 `Reviewer` `settings.deny`（命中即拦截）；
     - 若命中 `spending(...)` → 强制单次 `Approval`（`canGrant = false`）；
     - 检查凭据授权：若 `credential.policy !== 'always'` 且无单次消费令牌 → 发起凭据使用确认 `Approval`（提供「仅本次」/「永久允许」；若同时为写方法，批准「仅本次」即执行本次已绑定写请求，批准「永久允许」则执行本次写请求并仅将凭据读取/填表策略设为 `'always'`）；
     - 若凭据层已获授权（`policy === 'always'` 或消费单次令牌），且 `method` 为 `POST/PUT/PATCH/DELETE` → 继续走 `Reviewer.gateTool` 外部写操作审核门控。
  4. **输出擦除（`scrubSecrets`）**：将响应文本/异常信息中出现的 `secret`、`encodeURIComponent(secret)` 及 `Buffer.from(`${account}:${secret}`).toString('base64')` 全部替换为 `[REDACTED_CREDENTIAL]` 后再交由 `blobs.spill('web', ...)` 返回。

### 4.3 `browser_fill_credential` & `SNAPSHOT_SCRIPT` 脱敏（本机浏览器登录代填）
- **`SNAPSHOT_SCRIPT` 修复（`packages/agent-runtime/src/browser.ts`）**：
  - 当 `tag === 'input' && (type || '').toLowerCase() === 'password'` 时，严禁读取 `el.value` 拼入 `label`（仅取 `aria-label` / `placeholder` / `title` / `name`，若 `el.value` 非空附加状态标记 `[已填写]`），彻底消除手输与代填密码的快照泄漏（云电脑 `computer.ts` 的 `setupVersionOf` 自动随脚本哈希升级）。
- **`browser_fill_credential`**：
  - 输入：`{ credential_id, username_ref?: string, password_ref: string, submit_ref?: string }`。
  - 在异步前后双重执行 `assertNoHandoff(ticketId, epoch)`；校验当前 `page.url()` 为合法 `https:`（或显式本地主机）且 `hostname` 精确命中 `credential.hosts`；校验 `password_ref` 对应可见 `<input type="password">`；按 §4.1 校验 `settings.deny`、`spending` 与凭据先询问/永久允许策略（批准后执行前再次复验 `page.url()` 域名未发生跳转！）；通过 Playwright `locator.fill(secret)` 直接注入 DOM，`stepLog` 与返回文本仅记录 `已向 <hostname> 填入凭据「<name>」`。

### 4.4 MCP `settings:mcp` 密钥加固与平滑迁移
- **敏感键判定**：
  - `env` 键名命中 `isSecretEnvName(key, value)`，或 `headers` 键名命中 `/^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key)$/i` / `/(token|secret|key|password|credential|auth)/i`。
  - 纯环境变量占位符 `^\$\{[A-Za-z_][A-Za-z0-9_]*\}$` 原样保留在 KV `settings:mcp`；实际密钥字符串（非 `'••••••'`）存入 `SecretStore`（`mcp:<server>:env:<key>` / `mcp:<server>:header:<key>`），KV 中仅写 `'••••••'`。
- **跨源防外泄与平滑升级**：
  - Daemon 启动时扫描一次 `kv['settings:mcp']`，将历史遗留明文敏感值自动迁入 `SecretStore` 并改写 KV 为 `'••••••'`；
  - `PUT /v1/settings/mcp` 收到 `'••••••'` 时保留原密钥，但若 HTTP MCP 服务修改了 `url` 的 `hostname` 且仍保留 `'••••••'` 掩码敏感 `headers`，直接返回 `400 invalid` 要求重新输入请求头密钥（防跨源套取密钥）；删除服务或键时同步清理 `SecretStore`。

### 4.5 `Reviewer.accountFingerprint`、RBAC 与低能力渠道边界
- **`accountFingerprint` 与双向授权同步（`apps/daemon/src/runtime.ts`, `packages/core/src/review.ts`）**：
  - `accountFingerprint` 在原有 `source:%` KV 快照基础上，并入 `credentials` 表的 `(id, service, account, hosts, policy, updated_at)` 排序摘要。
  - 在 `DELETE /v1/grants/:id`（或 `Reviewer.revokeGrant`）撤销 `credential:<crd_id>:*` 对应的 `standing_grants` 时，同步将对应 `credentials.policy` 回退为 `'ask'`；反之在 `PATCH /v1/credentials/:id` 将 `policy` 改为 `'ask'` 或删除凭据时，同步撤销该凭据关联的 `standing_grants`。
- **RBAC 矩阵（`apps/daemon/src/v1-rbac.ts`）**：
  - `GET/POST /v1/credentials`、`PATCH/DELETE /v1/credentials/:id`、`POST /v1/credential-requests/:id/{submit,cancel}` → **严格 `admin`**。
  - 对话消息 `enrichMessage`、`GET /v1/tickets` 与 `GET /v1/state` 向非 `admin`（如仅 `chat` / `tasks:read` / `approvals`）设备下发的 `CredentialRequestView` 仅含脱敏目标、标题、状态与 `canSubmit: false`，前端据此渲染只读提示「请在管理员设备填写此凭据」。
- **外部 IM 渠道隔离**：外部渠道工单产生 `credential_requests` 时，仅向该外部线程发送一条无按钮客户端引导消息（「需要填写凭据，请在糯糯客户端安全卡片中输入，切勿在聊天软件内直接发送密码或密钥」），不开放渠道文本回填。

---

## 5. API 契约与前端交互规范

### 5.1 新增 `/v1/*` 接口（全部要求 `admin`）
1. `GET /v1/credentials` → `{ credentials: CredentialView[], connections: { providersCount: number, authorizedSources: { id, title, account? }[], mcpCount: number } }`
2. `POST /v1/credentials` → Body: `{ name, service, kind: 'api_key' | 'login', account?, hosts: string[], authConfig?, policy?: 'ask' | 'always', secret }`（`policy` 省略时默认 `'ask'`） → `201 { credential: CredentialView }`
3. `PATCH /v1/credentials/:id` → Body: `{ name?, service?, account?, hosts?, authConfig?, policy?: 'ask' | 'always', secret? }`（改 `hosts` 未传非空 `secret` 返 `400 invalid`；改 `hosts`/`account` 未显式重设 `policy: 'always'` 时自动重置为 `'ask'` 并清旧 `standing_grants`） → `200 { credential: CredentialView }`
4. `DELETE /v1/credentials/:id` → 事务删除 `credentials` 行、删除 `SecretStore` 对应键、撤销关联 `standing_grants`、将关联 `pending` 审批/请求单置 `expired`，发 `settings.updated`（`['credentials']`） → `204`
5. `POST /v1/credential-requests/:id/submit` → Body: `{ account?: string, secret: string, grant?: 'once' | 'always' }`（`grant` 默认 `'once'`） → `200 { request: CredentialRequestView, credential?: CredentialView }`（非 `pending` 返 `409 conflict`）
6. `POST /v1/credential-requests/:id/cancel` → Body: `{ reason?: string }` → `200 { request: CredentialRequestView }`（若关联等待工单，向 Worker 推送 `<credential_cancelled>`）

### 5.2 前端视图与常规软件文案约定（`[m-56ef22d6]`）
- **设置页 `设置 → 连接 → 凭据`（`#/settings/credentials`，`apps/web/src/settings/Credentials.tsx`）+ 右侧栏 `权限` 快捷入口**：
  - 处于 `.settings-static` 无动效容器，全部复用 `settings/kit.tsx`。
  - 分两组：①「已保存凭据」（新增/编辑/轮换密钥/删除，支持 `API Key` 与 `账号与密码` 切换、绑定域名输入、使用策略 `每次询问`［默认］ / `永久允许（仅限绑定域名）` 切换，底部注明「永久允许仅限绑定域名读取或登录填表，外部写操作与付款仍需按审核规则确认」）；②「其他连接凭据」（一行式状态与跳转至 `模型供应商`、`来源`、`插件`、`MCP 工具`）。
  - 在 `apps/web/src/RightPane.tsx` `权限` 面板提供「已保存凭据 ›」快捷跳转至 `#/settings/credentials`。
- **聊天与待办内联 `<CredentialRequestCard />`**：
  - 在 `Chat.tsx` 消息气泡下方及 `NeedsYou` 高优区（按 `crq_*` ID 去重）统一展示。
  - 固定展示服务端确定性字段：`用途` 与 `绑定域名`（`hosts`）；密码/密钥框采用 `type="password"` + 显隐切换、`autoComplete="off"`；对 `vault` 目标明确呈现 **「仅本次」** 与 **「永久允许」** 两个选择（配简明范围说明「永久允许仅限绑定域名，外部写操作与付款仍需确认」）及 **「取消」**；提交后原地冻结为紧凑只读态（`已保存 · <名称> · <secretHint> · 仅本次/永久允许`）；收到 `409` 自动刷新对齐；`canSubmit === false` 时隐藏表单仅展示只读提示「请在管理员设备填写此凭据」。
- **凭据使用确认卡（`tasks.tsx` `ApprovalCardView` & `NeedsYou`）**：
  - 当待批项为凭据使用（`credentialUse === true`）时，卡片明确展示目标域名、账号、具体操作事实（`ApprovalFacts`），并直接提供 **「仅本次」**（`scope: 'once'`）、**「永久允许」**（`scope: 'always'`，`a.standing !== false` 时显示）与 **「取消」** 按钮，文案统一采用常规软件用语，全部经 `tx('...')` 包裹并同步 `apps/web/src/i18n.en.ts`。

---

## 6. 兼容性、回滚与演进策略

- **向后兼容**：`TicketView.credentialRequests`、`Message.credentialRequest`、`ApprovalView.credentialUse` 与 `/v1/hello` 特性标识 `'credentials.v1'` 均为增量可选字段；旧版 `@nuonuo/client` 不断流；`TicketStage` 保持原 8 值不变。
- **安全回滚**：若需紧急回退，仅移除工具挂载与前端入口即可保留 `user_version = 20` 表结构；`SecretStore` 中 `credential:*` 与 `mcp:*` 命名空间与既有 `provider:*`、`source:*`、`plugin:*` 完全隔离。
