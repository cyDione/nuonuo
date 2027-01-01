# 技术设计（v2）：凭据卡与生成式表单秘密边界修复（12-31-credential-card-secret-boundary）

## 1. 架构诊断与设计原则

结合用户截图与代码审计（见 `research/surface-secret-audit.md`），真实泄漏存在**两条独立路径**与**两处权限/导出边界**：

```mermaid
flowchart TD
  subgraph PathA["主因路径：普通生成式 Surface (AC-06 / AC-07 / AC-08)"]
    A1["surface_brief / 插件 surface 含 TextField(API Key/密码)"] --> A2["validateSurface / synthesizeSurface 硬拦截"]
    A3["旧客户端 POST /v1/surfaces/:id/action"] --> A4["submitSurfaceAction 落库前硬拒绝 (400, 零写入, 零回显)"]
    A5["普通非敏感 TextField 表单"] --> A6["完成态折叠为固定“已提交”，卸载输入框与含值动态标题"]
    A7["历史已落库敏感 Surface & <surface_action> trigger"] --> A8["读时投影过滤 (HTTP / SSE / recent / recall / transcript / exportAll)"]
  end
  subgraph PathB["专用凭据卡与审批边界 (AC-01 ~ AC-04)"]
    B1["CredentialVault.submitRequest"] --> B2["固定写 resolvedSummary='已安全保存', accountPreset=null"]
    B3["旧 submitted crq_* 记录"] --> B4["credentialRequestView + credentialRequestViewFor + exportAll 读时净化"]
    B5["POST /v1/approvals/:id"] --> B6["凭据使用与宿主一次性例外代用强制校验 admin 作用域 (保留非凭据 approvals)"]
  end
```

### 核心设计铁律
1. **阻断在源头，绝不用批量取密或事后正则掩盖输入泄露**：禁止遍历 `SecretStore` 批量读取所有密钥做输出替换；秘密明文只在单次已授权的宿主执行器（`credential_fetch` / `browser_fill_credential`）内按指定 `credentialId` 读取并局部脱敏。
2. **不臆造目标、不静默转存、不伪称入库**：普通 `Surface` 被拦截或历史敏感 `Surface` 被折叠时，绝不猜测域名拼装伪造 `CredentialTarget`，也绝不把历史 `Surface` 里的旧值偷偷导入 `SecretStore`，更不在历史敏感 `Surface` 上显示“已安全保存”。
3. **读时投影，不擅自清库或批量改写用户历史**：SQLite 历史行不在升级或读取时做破坏性批量覆写；所有结构化敏感字段通过共享纯函数在读取/序列化/导出边界过滤，同时保留非秘密用户名（`username` / `account`）元数据。

---

## 2. 核心模块详细设计

### 2.1 普通 `Surface` 敏感输入识别、拦截与完成态折叠（`packages/core/src/surface.ts` + `apps/web/src/surface.tsx`）

#### A. 可信敏感字段分类器 `detectSensitiveSurface`（前后端同源纯逻辑，Web 端零依赖镜像）
对 `NuonuoSurface` 的可信结构定义（及可选提交 `values` 键集合）逐组件判定：
- **单字段秘密信号（`isSensitiveFieldSpec`）**：检查 `TextField`（及绑定控件）的 `bind` 归一化路径段、`id`、`label`、`placeholder`：
  - 精确命中秘密词根（大小写与分隔符无关，支持驼峰/下划线/连字符及中英文变体）：
    - 英文词根：`api_key` / `apikey`、`secret` / `client_secret` / `app_secret`、`password` / `passwd` / `pwd` / `passphrase` / `passcode`、`token` / `access_token` / `refresh_token` / `auth_token` / `id_token` / `bearer`、`private_key` / `ssh_key` / `signing_key`、`mnemonic` / `seed_phrase`、`pin_code` / `otp` / `verification_code`（当与登录/凭据上下文同现时）。
    - 中文词根：`密码`、`口令`、`密钥`、`秘钥`、`私钥`、`访问令牌`、`刷新令牌`、`令牌`、`助记词`、`授权码`。
  - **显式非秘密白名单豁免（保留用户名与普通输入）**：单纯的 `username` / `user_name` / `account` / `login_name` / `email` / `用户名` / `账号` / `邮箱` / `昵称` / `备注` / `说明` / `标题` / `城市` / `关键词` / `token_limit` / `max_tokens`（模型 token 数量配置而非鉴权凭据）**不判定为秘密字段**。
- **卡片上下文联动判定**：
  - 若 `Card.title` / `Card.subtitle` / `Text.text` 明确声明收集密钥或登录密码（如 `填写 API Key`、`输入登录密码`、`Configure Access Token`），而其下的 `TextField` 未写 `label`（例如单输入框仅写 `placeholder: "请输入"` 且 `bind: "@value"`），将该无明确非秘密标签的 `TextField` 一并归入 `sensitiveBinds`；若同一卡片同时含 `用户名`（`@username`）与 `API Key`（`@apiKey`），则 `hasSensitiveInput = true`，其中 `sensitiveBinds = Set(['@apiKey'])`（`@username` 仍识别为非秘密元数据字段，不在 `sensitiveBinds` 中）。
- **`isSensitiveSurfaceBrief(brief: SurfaceBrief)`**：
  - 当 `brief.interactive !== false` 且 `brief.goal`（或 `brief.data` 键名）请求用户输入/填写密码、API Key、Token、Secret、私钥时直接返回 `true`，在调用 LLM 合成前即快速拒绝（0 Token 消耗）。

#### B. 生成、校验与提交三道服务端硬门禁（AC-06）
1. **生成前/合成后（`synthesizeSurface`）**：
   - 入口先判 `isSensitiveSurfaceBrief(brief)`，命中直接拒绝；合成后调用 `validateSurface(..., { rejectSensitive: true })`。
2. **结构校验（`validateSurface(raw, opts?: { fallbackId?: string; allowLegacySensitiveRead?: boolean })`）**：
   - 默认 `allowLegacySensitiveRead = false`（所有新建入口：`engine.reply`、`agents.ts` `turnPluginSurfaces`、`sources/registry.ts`、`createSurface`、`synthesizeSurface` 均走默认严格模式）：若 `detectSensitiveSurface(surface).hasSensitiveInput === true`，立即抛出 `SurfaceValidationError('普通交互卡片禁止收集密码、API Key 或令牌；请使用专用安全凭据卡 request_credential 或引导前往设置页配置')`。
   - 仅读时投影函数内部解析历史已存 JSON 时传 `allowLegacySensitiveRead: true`。
3. **提交入口（`Engine.submitSurfaceAction`，`packages/core/src/engine.ts:779`）**：
   - 在事务与任何写操作之前，对 `baseSurface` 及 `input.values` 执行 `detectSensitiveSurface(baseSurface, input.values)`：
     - 一旦 `hasSensitiveInput === true`（包括历史遗留未提交敏感卡被旧客户端直调 `POST /v1/surfaces/:id/action`，或客户端在 `values` 中提交了敏感绑定键）：
       - 立即抛出固定文案 `DomainError('invalid', '普通表单禁止提交密码、API Key 或令牌，请使用管理员专用凭据卡或在「设置 → 凭据」中配置')`（映射 HTTP `400`）；
       - **零写入** `messages`、`tickets`、`triggers`、`session_inbox`、`audit_log`、控制台日志，**错误字符串中绝不拼接 `input.values` 的任何键或值**。
4. **Agent 侧真实安全入口分流（`packages/core/src/agents.ts`）**：
   - Router `reply` 若传入命中敏感收集的 `surface_brief`（或本轮插件 `surface_id` 被拒）：
     - 若本轮已调用 `request_credential`（已有合法 `credentialRequestId`），丢弃 `surface_brief` 并正常投递绑定了专用 `CredentialRequestCard` 的消息；
     - 否则**绝不臆造 `CredentialTarget`**，直接向 Router 返回 `{ ok: false, code: 'surface_secret_forbidden', error: '普通交互卡片禁止收集密码、API Key 或 Token。若已知确切服务与绑定域名（或已注册来源/插件/MCP 密钥字段）且当前为主人直聊，请改调 request_credential；若无法确定绑定目标，请改用 reply 附带 open: { route: "settings/credentials", label: "打开凭据" }（或 settings/providers、settings/sources、settings/mcp）引导主人手动配置。' }`。
   - Worker `report` 若在 `human_action.surface_brief` 中请求收集秘密：同样返回 `{ ok: false, code: 'surface_secret_forbidden', error: '普通交互卡片禁止收集密码、API Key 或 Token。已知绑定目标请改调 request_credential 并结束本轮；无法安全确定目标时请用纯文本说明并引导主人在设置页或通过浏览器接管手动完成。' }`，不落库、不置 `reportedThisTurn`。

#### C. 普通非敏感表单保留与 `TextField` 完成态折叠（AC-07）
1. **后端摘要不拼入 `TextField` 原值（`packages/core/src/surface.ts` `summarizeSurfaceResolution`）**：
   - 普通非敏感 `TextField` 的值仍正常写入 `sanitizedValues[comp.bind]` 与 `mergedDataModel`（保证普通备注/主题输入表单业务功能完全正常）；
   - 但在构造 `pieces` 与求值 `action.label` 时，将所有 `TextField` 绑定路径从插值上下文中遮蔽为空，**不再把 `TextField` 原始输入文本拼入 `resolution.summary` 或动态按钮标题**（若表单仅含 `TextField`，`resolution.summary` 固定为 `'已提交'`；若同时含 `ChoiceGroup`/`ToggleRow` 等非自由文本控件，仅摘要非文本选项）。
2. **前端 `SurfaceView` 三态渲染（`apps/web/src/surface.tsx`）**：
   - **态 1：识别为敏感表单（`sensitive.hasSensitiveInput === true`）**：
     - 无论 `pending` 或历史 `submitted`，**一律不渲染任何敏感 `<input>` / `<textarea>`、不渲染 `ActionBar` 提交按钮、不渲染 `dataModel` / `resolution.summary` 原值**；
     - 若为未提交卡，展示安全阻断提示与真实可点入口 `<a href="#/settings/credentials">{tx('前往凭据设置')}</a>`；
     - 若为历史已提交敏感卡，展示诚实提示 `tx('此旧表单包含敏感字段，内容已隐藏且未存入凭据库；请在「设置 → 凭据」中重新配置。')` + `<a href="#/settings/credentials">{tx('打开凭据设置')}</a>`（**严禁显示“已安全保存”**）。
   - **态 2：含普通非敏感 `TextField` 且 `submitted === true`（覆盖首次提交成功、页面刷新、跨端 SSE 推送及 `409` 冲突自同步）**：
     - `useEffect` 及 `submit.onSuccess` / `409` 分支清空本地 `TextField` 对应的 `model` 绑定值；
     - 折叠整个表单输入区（不挂载已填 `<input>` / `<textarea>`），对 `root.title` / `subtitle` / `badge` 使用剔除 `TextField` 绑定值后的安全模型求值（防止动态标题暴露输入值），底部固定展示紧凑绿色勾选状态 `tx('已提交')`（不回显输入原文）。
   - **态 3：无 `TextField` 的普通交互/展示卡片（`ChoiceGroup`、`ToggleRow`、`SliderField`、`DateTimeField`、`Timeline`、`PlaceItem` 等）**：
     - 保持现有全部交互与完成态展示行为不变。

---

### 2.2 结构化历史数据与导出的统一读时投影过滤（AC-01, AC-08）

不执行任何批量改写/删除用户历史表的 SQL，在 `@nuonuo/core` 提供纯投影函数并在所有出站/回读边界统一调用：

1. **`projectSurfaceForRead(surface: NuonuoSurface, mode: 'ui' | 'export' | 'model' = 'ui'): NuonuoSurface`**（`packages/core/src/surface.ts`）：
   - 若 `detectSensitiveSurface(surface)` 命中 `sensitiveBinds`：
     - 从 `dataModel` 与 `resolution.values` 中将所有 `sensitiveBinds` 对应路径的值抹除（`ui` 模式置 `''` 或删除键；`export` / `model` 模式置 `'[REDACTED]'`），**保留非秘密字段（如 `@username` / `@account`）**；
     - 将 `resolution.summary` 与 `resolution.label` 强制重写为不含原值的固定说明（`'已隐藏历史敏感输入（未存入凭据库）'`），并标记内部只读元数据或由前端 `detectSensitiveSurface` 同步识别为历史敏感卡。
   - 若非敏感但含 `TextField` 且 `status === 'submitted'`：
     - 在 `'ui'` 模式下将 `resolution.summary` 中的文本输入回显收敛为 `'已提交'` 并在返回给 UI 的快照中清空 `TextField` 的 `dataModel` 回显值（`'model'` 与 `'export'` 模式保留普通非敏感业务文本，确保非敏感表单语义与正常数据导出不丢数据）。
2. **`sanitizeTriggerForRead(trigger: { text: string; meta?: unknown }, lookupSurface?: (surfaceId: string) => NuonuoSurface | undefined)`**（`packages/core/src/surface.ts`）：
   - 仅针对携带 `meta.surfaceId` 或 `text` 含 `<surface_action surface_id="...">` 的结构化表单触发器（**绝不篡改普通自由自然语言聊天触发器**）：
     - 解析关联 `Surface` 的 `sensitiveBinds` **以及** `<surface_action>` JSON 键名 / 摘要前缀中的敏感键（兜底关联消息已被删除的孤立 `trigger`）；
     - 若含敏感字段：将 `<surface_action>` JSON 内敏感键值替换为 `'[REDACTED]'`（保留 `@username` 等非秘密键值），并将首行摘要重写为不含秘密值的脱敏摘要（如 `提交（敏感字段已隐藏）`），同步净化 `meta.values`。
3. **全链路读时接入点清单**：
   - **HTTP / SSE 消息与工单视图**：
     - `apps/daemon/src/app.ts:416` `enrichMessage`（同时覆盖 `GET /v1/conversations/:id/messages`、`GET /v1/messages/:id`、`POST /v1/conversations/:id/messages` 与 `app.ts:492` `EventHub` SSE `message.created` / `message.updated`）→ 对 `surface` / `meta.surface` 调用 `projectSurfaceForRead(s, 'ui')`。
     - `apps/daemon/src/views.ts:62,155,173`：`ticketView` 对 `t.attention?.surface` 与 `t.latestReport?.humanAction?.surface` 投影；`reportsOf` 对 `humanAction.surface` 投影；`transcript` 对 `kind === 'input'` 中含 `<surface_action>` 的历史会话事件文本调用 `sanitizeSurfaceActionText`。
     - `apps/daemon/src/app.ts:972` `GET /v1/activity`：对 `triggerLog` 中偶发 `<surface_action>` 文本调用 `sanitizeSurfaceActionText`。
   - **模型上下文与 `recall` 回读**：
     - `packages/core/src/agents.ts:172` `recent()`：对 `meta.surface` 先执行 `projectSurfaceForRead(meta.surface, 'model')`；若为历史敏感卡，仅输出非秘密字段（如 `@username`）并标注 `secret_redacted=true`，绝不拼接旧明文 `summary` 或秘密键值；对 `meta.credentialRequestId` 仅输出 `[credential card ${id}: status=${status}, secret_readable=false]`。
     - `packages/core/src/agents.ts:191,206,222,233,646,835,846,863`（`triggerCard`、`trg`/`thread`/`ses` 召回、Worker `assignment`/`trigger`、`recallFor`）、`packages/core/src/voice.ts:1230`（`latestUserText`）、`packages/core/src/review.ts:1097`（`reviewPrompt`）：读取 `trigger.text` 或会话事件文本时统一经 `sanitizeSurfaceActionText` 过滤。
   - **专用凭据卡新旧请求净化（AC-01）**：
     - `packages/core/src/credentials.ts`：`submitRequest` 落库 `resolvedSummary: '已安全保存'`、`accountPreset: null`；`credentialRequestView(row)` 对 `row.status === 'submitted'` 强制返回 `accountPreset: null`、`resolvedSummary: '已安全保存'`。
     - `apps/daemon/src/app.ts:319` `credentialRequestViewFor`：`status === 'submitted'` 时无论 `isAdmin` 均强制 `accountPreset: null`、`resolvedSummary: '已安全保存'`、`canSubmit: false`；非 `admin` 对 `cancelled` / `expired` 归一化为 `'已取消'` / `'已过期'` 且置 `decidedBy: null`。
   - **数据与隐私全量导出（`apps/daemon/src/data.ts:86` `exportAll` → AC-08 补充边界）**：
     - 在 `exportAll(store, extra)` 序列化各表行时按表名做纯内存读时脱敏（不改 SQLite）：
       - `messages`：解析 `meta.surface`，若存在则替换为 `projectSurfaceForRead(meta.surface, 'export')`；
       - `tickets`：对 `attention.surface` 与 `latest_report.humanAction.surface` 执行 `projectSurfaceForRead(..., 'export')`；
       - `reports`：对 `human_action.surface` 执行 `projectSurfaceForRead(..., 'export')`；
       - `credential_requests`：对 `status === 'submitted'` 的行强制输出 `resolved_summary: '已安全保存'`、`account_preset: null`。

---

### 2.3 凭据审批、宿主一次性例外代用与 `/v1/approvals/:id` 管理员门禁（AC-02, AC-03）

1. **普通凭据使用 vs 宿主一次性明文代用例外（`packages/core/src/review.ts` + `agents.ts`）**：
   - 普通凭据代用（`credential_fetch` 绑定域名只读请求、`browser_fill_credential` 绑定域名填表）保持默认 `ask`、支持 `once` / `always`（绑定精确 `hosts + account`），外部写请求（`credentialWrite: true`）与花钱操作（`spending`）保持强制单次审批（`canGrant === false`）。
   - **宿主一次性例外代用契约（`credentialException: true`）**：
     - 在 `review.ts` 定义统一判定辅助函数：
       - `export function isCredentialApproval(approval: Pick<Approval, 'tool' | 'input'>): boolean`：当 `tool === 'credential_fetch' || tool === 'browser_fill_credential'`，或 `input.credentialUse === true || input.credentialWrite === true || input.credentialException === true || typeof input.credentialId === 'string' || typeof input.credential_id === 'string'` 时为 `true`。
       - `export function isCredentialExceptionApproval(approval: Pick<Approval, 'tool' | 'input'>): boolean`：当 `input.credentialException === true` 时为 `true`。
     - 凡 `isCredentialExceptionApproval(a)` 为真：
       - `canGrant(a)` 恒返回 `false`，`Reviewer.decide` 强制 `effectiveScope = 'once'`，且执行前绝不匹配或消费任何 `always` `standingGrants`（不可被永久授权覆盖）；
       - `extractApprovalDetails` 强制在 `details.rows` 输出确定性的 **`用途`**（`input.purpose` 或审批 `reason`）、**`目标`**（绑定主机 / 目标对象）与 **`动作`**（宿主代用具体动作），绝不包含且绝不向模型回传秘密原文；
       - 不提供任何向模型披露密钥明文的新工具；无法在宿主绑定边界内安全代用的目标一律拒绝自动代用并引导人工处理。
2. **服务端管理员强制鉴权（`apps/daemon/src/app.ts:1113` → AC-03 补充边界）**：
   - 在 `api.post('/approvals/:id', ...)` 中，调用 `rt.reviewer.decide(...)` 前先读取 `const existing = rt.reviewer.get(c.req.param('id'))`：
     - 若 `existing && isCredentialApproval(existing) && !isAdminOf(c)`：立即抛出 `new HttpError(403, 'forbidden', '凭据使用与例外代用审批仅限管理员设备操作')`！
     - 效果：仅持通用 `['approvals']`（或 `['chat', 'approvals']`）的非管理员配对设备**即使传 `scope: 'once'` 也无法批准任何凭据使用或例外代用操作**；而普通非凭据审批（如 `shell`、`mcp`、`localapp`、`calendar`）完全保留通用 `approvals` 作用域的单次批准能力（`proactive-followup-integration.test.ts` 零回退）。
   - 在 `apps/daemon/src/channel-approvals.ts` `approvalNeedsClient` 中显式加入 `if (isCredentialApproval(approval)) return true`，确保任何形态的凭据/例外代用审批均不可从外部聊天渠道一键放行。
   - 在 `approvalView`（`app.ts:460`）与 `ticketView`（`views.ts:62`）返回体补充 `adminOnly: isCredentialApproval(a)`，前端 `CredentialUseCard` / `NeedsYou`（`apps/web/src/tasks.tsx`）在非 `admin` `scopes` 下渲染只读提示 `tx('请在管理员设备确认此凭据操作')`，隐藏批准按钮。

---

### 2.4 不可读契约与零误伤防误承诺代码守卫（AC-02, AC-04）

1. **工具不可读契约**：
   - `credential_list` 保留 `account` 等非秘密元数据，返回 `secretReadable: false`、`secretAccess: 'host_only'`；当传入 `include_secret: true` 时确定性返回 `{ ok: false, code: 'secret_unreadable', secretReadable: false, secretAccess: 'host_only', usageTools: ['credential_fetch', 'browser_fill_credential'], error: '...', credentials }`。
   - `get_my_settings`（`credentials` 域）每条记录含 `secretReadable: false`（绝不含 `secretRef` / `secretHint` 字样），`request_credential` 返回 `secret_readable: false`，`runtime.ts` `<credential_ready ... secret_readable="false" />`。
2. **纯词法第一人称错误承诺守卫 `detectSecretReadClaim(text: string)`（`packages/core/src/credentials.ts`）**：
   - **零 `SecretStore` 访问**（绝不批量取密）。
   - 先剥离三反引号代码块 ```` ```[\s\S]*?``` ```` 与行内反引号 `` `[^`]*` ``，避免误伤代码、命令或技术文档示例。
   - 仅当同一非代码自然语言分句同时满足以下全部 3 个条件时才判定为违规声称：
     1. **第一人称助手主语或直接面向主人的完成领受态**：显式包含 `我已` / `我已经` / `我刚` / `我这边已` / `我看到你` / `我收到你` / `我拿到你` / `我读到你`（或英文 `\bI(?:'ve|\s+have)?\s+(?:received|read|seen|got|obtained)\s+your\b`）；
     2. **读取/获取动词 + 你的秘密宾语紧邻**：动词为 `收到|拿到|读到|读取了|看到|获取到|记下了` 且直接指向主人的秘密值（`你的\s*(?:API\s*Key|密钥|秘钥|密码|口令|私钥|访问令牌|Access\s*Token|Secret\s*Key)`，排除“密码重置邮件”、“密钥配置请求”、“卡片提交状态”等非秘密名词）；
     3. **同分句无否定或能力限制词**：不含 `无法|不能|不会|不可|没法|没有|未|读不到|看不到|拿不到|收不到|不接触|cannot|can't|never|not|unable`。
   - 挂载在 Router `reply` / `message_owner` 与 Worker `report`：命中返回 `{ ok: false, code: 'secret_unreadable', secret_readable: false, error: '...' }` 让模型当轮修正，对普通对话（“收到，我来查”）、否定解释（“凭据已安全保存，我无法读取你的 API Key”）、技术讨论（“服务端读取环境变量里的 API Key 时报错”）100% 放行。
