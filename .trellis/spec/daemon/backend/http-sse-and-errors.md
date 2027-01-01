# `@nuonuo/daemon` HTTP、SSE、错误处理与日志规范

## 1. HTTP 路由与兼容层（`apps/daemon/src/app.ts`）

- 所有业务接口统一挂载在 `/v1` 子应用下，**禁止新增任何 `/api/*` 路由**。
- **PATCH 兼容降级**：`/v1/*` 中间件拦截 `POST` + `X-HTTP-Method-Override: PATCH` 并重派发为 `PATCH`，兼容不支持原生 `PATCH` 方法的客户端（如鸿蒙 API < 26）。
- **请求体校验**：统一使用 `body(c, zodSchema)`（`app.ts`）或 `parseJson(c, zodSchema)`（`auth-routes.ts`），基于 `.safeParse()` 校验，失败抛出 `400 code: 'invalid'` 及扁平化 `path: message` 错误说明。
- **活动时间线协议（`tickets.timeline`）**：当设备具备 `tasks:read` 权限时，`GET /v1/hello` 的 `features` 返回 `'tickets.timeline'`；`GET /v1/tickets` 统一由 `activity-runs.ts` / `views.ts` 返回清洗后的 `cardSummary`；`GET /v1/tickets/:id`（兼容 Worker `tkt_*` 与 Router 虚拟 `act_*`）保留 `transcript` 并返回结构化 `summaryHeadline`、`fullSummary`、`steps[]` 与 `thoughts[]`，禁止由各客户端重复实现步骤配对与日志噪音清洗。
- **静态资源缓存头**（`--web` 开启时）：`/assets/*` 设置长期 `immutable`，HTML 入口强制 `no-store`，配合前端 `checkFreshUi` 实现平滑热更新。

## 2. SSE 事件广播与重连快照（`app.ts` + `events.ts` + `v1-rbac.ts`）

`GET /v1/events` 与 `GET /v1/state` 基于进程级 `EventHub` 实现世代水位对账：
1. 设置 `x-accel-buffering: no` 禁用反向代理缓冲。
2. `EventHub` 在进程启动时生成 8 位随机十六进制 `bootId` 与全局单调递增 `eventSeq`，将 `message`（`ClientEvent`）与 `approval` 帧统一编号为 `id: <bootId>:<seq>` 存入 `MAX_BUFFER = 500` 的环形缓冲区。
3. 建连在同步无 `await` 间隙内解析 `Last-Event-ID`（或 `?lastEventId=`）：无游标直接发 `event: ready`（`replayed: false`）；同 `bootId` 且游标未越界时按当前连接 RBAC Scopes 与 `?conversation=` 过滤补发 `(lastSeq, currentSeq]` 后发 `event: ready`（`replayed: true`）；跨 `bootId` 或游标已被挤出缓冲区时首帧发 `event: reset` 再发 `event: ready`（`replayed: false`）。
4. `GET /v1/state` 与 `router` 角色的 `session.state` 事件均对基础 `chat` scope 开放，内部 `activeTickets` 与 `pendingApprovals` 按调用方实际拥有的 scopes 动态裁剪（拥有 `approvals` scope 即可获取待决审批，不强依赖 `tasks:read`）。
5. 每 20 秒发送 `event: ping` 保活；每次唤醒或心跳均校验 `rt.auth.isSessionActive(principal.sessionId)`，会话被吊销后立即断开流；监听请求 `abort` 与服务端停机 `closing` `AbortSignal`。
6. `POST /v1/conversations/:id/stop` 通过 `engine.stopConversation(id)` 精准清理目标会话的工单与排队触发项，严禁调用全局 `discardPending(ROUTER_SESSION)` 误杀其他会话。

## Scenario: `<bootId>:<seq>` Epoch SSE Cursor & `/v1/state` Snapshot Reconciliation

### 1. Scope / Trigger
- Trigger: 修改 `/v1/events` SSE 帧格式、游标续传逻辑、`/v1/state` 快照结构或 `v1-rbac.ts` 事件可见性规则时触发。

### 2. Signatures
- `EventHub.subscribe(params: { rawLastEventId?: string | null; readyMeta: ...; allow: (frame: BufferedFrame) => boolean; onFrame: (frame: SseOutgoingFrame) => void })`
- `GET /v1/events`（Headers: `Last-Event-ID?: "<bootId>:<seq>"`）
- `GET /v1/state` → `V1StateSnapshot`

### 3. Contracts
- `V1StateSnapshot`: `{ cursor: "<bootId>:<seq>", bootId: string, serverTime: number, router: { state: 'running' | 'idle' }, activeTickets: V1StateTicketSummary[], pendingApprovals: ApprovalDTO[] }`
- SSE `ready`: `{ protocol: '2.0', device: string, sessionId: string, bootId: string, cursor: string, replayed: boolean }`
- SSE `reset`: `{ bootId: string, cursor: string, reason: 'stale_cursor' }`

### 4. Validation & Error Matrix
- `Last-Event-ID` 缺失 → 不发 `reset`，发 `ready { replayed: false }`。
- `Last-Event-ID` 格式非法、`bootId` 不一致（Daemon 重启过）或 `seq < oldestSeq - 1` → 发 `reset` + `ready { replayed: false }`。
- 调用方仅有 `['chat', 'approvals']`（无 `tasks:read`）请求 `GET /v1/state` → 返回 `200`，完整携带 `pendingApprovals` 与会话关联精简工单态，绝不抛 `403`。

### 5. Good/Base/Bad Cases
- Good: 短断网携带 `b7f3a91c:12` 重连，精确补发 `13..15` 中当前设备有权查看的帧并返回 `replayed: true`。
- Base: Daemon 重启后客户端携带旧 `bootId` 重连，立即收到 `event: reset` 并用 `/v1/state` 清除残留僵尸运行态。
- Bad: 使用每连接局部 `let seq = 0` 或无 `bootId` 的纯数字内存序号，导致 Daemon 重启后高水位误匹配漏事件。

### 6. Tests Required
- `apps/daemon/src/app.test.ts` & `clients.test.ts`：断言同世代 RBAC 过滤续传、跨世代/越界 `reset`、轻客户端 `/v1/state` 200 返回审批、以及侧聊 `stop` 不丢主聊排队消息。

### 7. Wrong vs Correct
#### Wrong
```ts
let seq = 0 // 每连接局部归零，且无进程世代标识，无法安全比对 Last-Event-ID
await sse.writeSSE({ event: next.event, id: String(seq++), data: JSON.stringify(next.data) })
```
#### Correct
```ts
// 进程级 EventHub 统一分配 <bootId>:<seq>，同步完成缓冲切片与实时监听挂载
const { initial, unsubscribe } = eventHub.subscribe({ rawLastEventId: rawLastId ?? null, readyMeta, allow, onFrame })
```

## 3. 统一错误信封与映射（`app.ts` `app.onError`）

所有 HTTP 异常响应严格遵循统一信封：

```json
{ "error": { "code": "<machine_code>", "message": "<人类可读中文信息>" } }
```

`app.onError` 错误类型映射顺序：
- `AuthError` → `error.status`（`400 | 401 | 403 | 404 | 409 | 429`）+ `error.code`
- `HttpError` → `error.status`（`400 | 404 | 409`）+ `error.code`
- `DomainError` → `'missing'`→`404`，`'conflict'`→`409`，其余 `400`
- `ModelError` → `'unknown_provider'`→`404`，`'no_model'`→`409`，其余 `400`
- `ComputerError` → `400` + `code: 'computer'`
- 未知异常 → `console.error(error)` + `500 { error: { code: 'internal', message: describeError(error) } }`

## 4. 日志与脱敏约定

- 不引入第三方日志框架，统一使用 `console.log` / `console.warn` / `console.error` + 方括号前缀（`[watchdog]`、`[memory]`、`[memory.distill]`、`[privacy]`、`[retention]`、`[ideas]`、`[transcribe]`、`[channel-approvals]`）。
- **严禁记录密钥与令牌**：绝不打印 `accessToken`、`refreshToken`、`local-admin.key`、API Key 或密码明文；`exportAll()`（`data.ts`）绝不导出密钥库内容。

## Scenario: Credential Approval 403 Gate & Read-Time Surface Projection on HTTP/SSE/Transcript/Export

### 1. Scope / Trigger
- Trigger: 修改 `apps/daemon/src/{app.ts,views.ts,data.ts,channel-approvals.ts}` 中 `/v1/approvals/:id`、消息/工单响应、SSE `enrichMessage`、`transcript`/`reportsOf` 或 `exportAll` 时触发。

### 2. Signatures
- `POST /v1/approvals/:id`（`body: { approve, note?, scope? }`）→ `200 { approval }` / `403 { error: { code: 'forbidden', message } }`
- `enrichMessage(m, ticketCache?, isAdmin?)` / `approvalView(a, isAdmin?)`
- `ticketView(...)` / `reportsOf(store, ticketId)` / `transcript(agents, sessionId, opts?)`
- `exportAll(store, extra): Record<string, unknown>`

### 3. Contracts
- **凭据审批服务端强制 `admin`**：`POST /v1/approvals/:id` 在 `reviewer.decide` 前读取 `existing`，若 `isCredentialApproval(existing)` 且调用方无 `admin` 作用域，直接 `403 forbidden`（即使请求 `scope: 'once'`）；普通非凭据审批保持 `approvals` 作用域单次批准。`approvalView`/`ticketView` 返回 `adminOnly`；`approvalNeedsClient` 对凭据审批恒 `true`。
- **HTTP/SSE 消息投影**：`enrichMessage` 将 `meta.surface`（含 legacy `meta.card`）经 `projectSurfaceForRead(surface, 'ui')` 投影后再输出，并写回 `nextMeta.surface`；覆盖会话消息列表、单条消息、发送/编辑响应与 `EventHub` SSE `message.created`/`message.updated` 帧。
- **工单/transcript/activity 投影**：`ticketView` 投影 `attention.surface` 与 `latestReport.humanAction.surface`；`reportsOf` 投影 `reports.human_action.surface`；`transcript` 对 `kind === 'input'` 与文本事件调用 `sanitizeTriggerForRead`；`GET /v1/activity` 对 `<surface_action>` 文本调用 `sanitizeSurfaceActionText`。
- **导出投影**：`exportAll` 纯内存读时脱敏（不改 SQLite）：`messages.meta.surface`、`tickets.attention.surface`、`tickets.latest_report.humanAction.surface`、`reports.human_action.surface` 使用 `projectSurfaceForRead(..., 'export')`；`credential_requests` 中 `status === 'submitted'` 输出 `resolved_summary: '已安全保存'`、`account_preset: null`。
- **凭据请求视图**：`credentialRequestViewFor` 对 `submitted` 统一 `accountPreset: null`、`resolvedSummary: '已安全保存'`、`canSubmit: false`；`GET /v1/state`、`enrichMessage`、`ticketViewFor` 均使用该视图；`get_my_settings` 凭据项声明 `secretReadable: false`、`secretAccess: 'host_only'`。

### 4. Validation & Error Matrix
- 非 `admin` 批准凭据/例外审批 → `403 forbidden`；管理员批准一次性例外传 `always` → 仅一次、无长期授权。
- 历史敏感 Surface 或 `<surface_action>` 触发器在 HTTP/SSE/transcript/activity/exportAll 中无秘密值，保留用户名/账号元数据；异常结构投影 fail-closed。
- 旧 `submitted` 凭据请求在 HTTP/导出中只出现固定 `已安全保存`，不出现账号/掩码 hint/原始摘要。

### 5. Good/Base/Bad Cases
- Good: 仅持 `approvals` 的设备批准普通 `mcp` 审批成功，批准凭据审批返回 `403`；SSE 推送的历史敏感 `message.updated` 帧与 `exportAll` 均脱敏。
- Base: 历史 `messages.meta.surface` 中 `@username=alice`、`@apiKey=sk-…`，HTTP/SSE 输出 `apiKey: ''`（export 为 `[REDACTED]`）且 `alice` 保留。
- Bad: `EventHub` 直接透传原始 `meta.surface`；`exportAll` 原样导出 `messages.meta` 或旧 `credential_requests.resolved_summary`；非 `admin` 凭 `approvals` 作用域批准凭据审批。

### 6. Tests Required
- `apps/daemon/src/app.test.ts`：断言 `403`/普通审批 `200`、SSE 帧与 `exportAll` 零秘密、transcript/activity 投影、旧 `submitted` 摘要归一化、管理员例外审批无长期授权。
- `apps/daemon/src/settings-tools.test.ts`：断言 `credentials` 域 `secretReadable: false`/`secretAccess: 'host_only'`。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误：仅按通用 approvals 放行，且导出直接透传原始行
api.post('/approvals/:id', c => c.json({ approval: rt.reviewer.decide(id, approve, note, scope) }))
out.messages = rows.map(r => ({ ...r }))
```
#### Correct
```ts
const existing = rt.reviewer.get(c.req.param('id'))
if (existing && isCredentialApproval(existing) && !isAdminOf(c)) throw new HttpError(403, 'forbidden', '凭据使用与例外代用审批仅限管理员设备操作')
// exportAll 读时投影
return projectExportRow(table, row)
```
