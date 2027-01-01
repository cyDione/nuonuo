# 凭据与普通生成式表单（Surface）秘密泄露全链路核查笔记（v2）

- **基线**：`main@81d0f96`（只读代码审计，未读取任何真实用户会话或本机运行库）
- **任务目录**：`.trellis/tasks/12-31-credential-card-secret-boundary`

## 1. 用户截图主因链路（普通生成式 `SurfaceView` 收集并回显秘密）

1. **生成与校验未拦截敏感输入组件**：
   - `packages/core/src/surface.ts:178-185` `TextFieldComponentSchema` 允许任意 `bind` / `label` / `placeholder`；`validateSurface`（`surface.ts:468-561`）与 `synthesizeSurface`（`surface.ts:843-878`）未拦截密码、API Key、Token 等秘密收集字段。
2. **提交拼装明文摘要与值映射**：
   - `packages/core/src/surface.ts:744-759` `summarizeSurfaceResolution` 将 `TextField` 提交值原样写入 `mergedDataModel`、`sanitizedValues[comp.bind]`，并拼进 `pieces` 生成 `summary = "提交（用户名: ... · API Key: ...）"`，同时对 `action.label` 执行 `evaluateSurfaceText(action.label, merged)`。
3. **落库、SSE 广播、触发器持久化与会话直投**：
   - `packages/core/src/engine.ts:779-876` `submitSurfaceAction`：
     - 将含明文的 `resolvedSurface`（`dataModel`、`resolution.values`、`resolution.summary`）写回 `messages.meta.surface` 并广播 `message.updated`；
     - 向 `triggers` 表写入含明文 `summary` + `<surface_action ...>JSON.stringify(sanitizedValues)</surface_action>` 的 `text` 以及 `meta.values`；
     - 直接 `deliver` 给关联 Worker 或 `push` 给 Router（进入 `session_inbox` / `session_events`）。
4. **前端 DOM 原值滞留与绿色勾选摘要直出**：
   - `apps/web/src/surface.tsx:676-702` `TextField` 在 `submitted` 态仍渲染 `disabled` 的 `<input type="text" value={val} />` / `<textarea value={val} />`；
   - `apps/web/src/surface.tsx:739-742` 对 `root.title` / `subtitle` / `badge` 执行 `evaluateSurfaceText(..., effectiveModel)`，若标题含 `@{apiKey}` 等插值会直出输入值；
   - `apps/web/src/surface.tsx:758-765` 完成态绿勾横幅直接渲染 `effectiveResolution?.summary`（即截图中的 `✓ 提交（用户名… · API Key…）`）。
5. **模型上下文与各类回读/导出重放触点**：
   - `packages/core/src/agents.ts:172` `recent()` 将 `[owner submitted card: ${summary} ${JSON.stringify(values)}]` 拼入每轮 `recent context`；
   - `packages/core/src/agents.ts:191,206,222,233,646,835,846,863`（`triggerCard`、`recall` 的 `trg`/`cnv`/`thread`/`ses`、Worker `assignment`/`trigger`）、`packages/core/src/voice.ts:1230`（`latestUserText`）、`packages/core/src/review.ts:1097`（`reviewPrompt`）、`packages/core/src/engine.ts:1349`（`triggerLog`）直接读取原始 `triggers.text` 或 `session_events`；
   - `apps/daemon/src/app.ts:416,492`（`enrichMessage` 及 `EventHub` SSE 帧）、`apps/daemon/src/views.ts:62,155,173`（`ticketView`、`transcript`、`reportsOf`）直接透传 `meta.surface` / `attention.surface` / `humanAction.surface`；
   - `apps/daemon/src/data.ts:79-98` `exportAll` 对 `messages`、`tickets`、`reports`、`credential_requests` 直接 `SELECT *` 导出原始行，会把历史敏感 `Surface` 字段与旧 `submitted` 凭据请求摘要原样导出。

## 2. 专用凭据卡与审批权限边界触点

1. **专用凭据卡完成态摘要暴露**：
   - `packages/core/src/credentials.ts:785` `submitRequest` 将 `[credentialRow.name, credentialRow.account, credentialRow.secretHint, ...]` 写入 `credential_requests.resolved_summary`，且未清空已提交行上的 `account_preset`；
   - `apps/daemon/src/app.ts:319-322` `credentialRequestViewFor` 仅对非 `admin` 清空 `accountPreset`，对 `submitted` 的 `resolvedSummary`（及 `admin` 下的 `accountPreset`）原样透传；
   - `apps/web/src/tasks.tsx:393-404` `CredentialRequestCard` 完成态直接渲染 `view.resolvedSummary`，且状态切换时未清空本地 `account` state。
2. **凭据与例外代用审批的 RBAC 越权缺口**：
   - `apps/daemon/src/v1-rbac.ts:69` 将 `/v1/approvals/:id` 映射为通用 `approvals` 作用域；
   - `apps/daemon/src/app.ts:1113-1121` `POST /v1/approvals/:id` 仅将非 `admin` 的 `scope: 'always'` 降级为 `'once'`，未拦截仅持通用 `approvals` 作用域的非管理员设备批准凭据使用或宿主一次性明文例外代用操作（而正常非凭据审批如普通 `shell`/`mcp` 需继续允许 `approvals` 作用域单次批准，见 `apps/daemon/src/proactive-followup-integration.test.ts:224-230`）。
