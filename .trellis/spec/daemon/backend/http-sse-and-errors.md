# `@nuonuo/daemon` HTTP、SSE、错误处理与日志规范

## 1. HTTP 路由与兼容层（`apps/daemon/src/app.ts`）

- 所有业务接口统一挂载在 `/v1` 子应用下，**禁止新增任何 `/api/*` 路由**。
- **PATCH 兼容降级**：`/v1/*` 中间件拦截 `POST` + `X-HTTP-Method-Override: PATCH` 并重派发为 `PATCH`，兼容不支持原生 `PATCH` 方法的客户端（如鸿蒙 API < 26）。
- **请求体校验**：统一使用 `body(c, zodSchema)`（`app.ts`）或 `parseJson(c, zodSchema)`（`auth-routes.ts`），基于 `.safeParse()` 校验，失败抛出 `400 code: 'invalid'` 及扁平化 `path: message` 错误说明。
- **活动时间线协议（`tickets.timeline`）**：当设备具备 `tasks:read` 权限时，`GET /v1/hello` 的 `features` 返回 `'tickets.timeline'`；`GET /v1/tickets` 统一由 `activity-runs.ts` / `views.ts` 返回清洗后的 `cardSummary`；`GET /v1/tickets/:id`（兼容 Worker `tkt_*` 与 Router 虚拟 `act_*`）保留 `transcript` 并返回结构化 `summaryHeadline`、`fullSummary`、`steps[]` 与 `thoughts[]`，禁止由各客户端重复实现步骤配对与日志噪音清洗。
- **静态资源缓存头**（`--web` 开启时）：`/assets/*` 设置长期 `immutable`，HTML 入口强制 `no-store`，配合前端 `checkFreshUi` 实现平滑热更新。

## 2. SSE 事件广播（`app.ts` + `events.ts`）

`GET /v1/events` 通过 Hono `streamSSE` 实现：
1. 设置 `x-accel-buffering: no` 禁用反向代理缓冲。
2. 建连立即推送 `event: ready`（`{ protocol, device, sessionId }`）。
3. 订阅 `rt.bus`，经 `EventMapper` 映射后按 `eventAllowedForScopes(event, scopes)` 与 `?conversation=` 过滤（非 `admin` 隐藏 `watchdog` 会话），对 `message.created`/`message.updated` 补齐完整消息体，对拥有 `approvals` 权限的客户端额外推送 `event: approval`。
4. 每 20 秒发送 `event: ping` 保活；每次唤醒或心跳均校验 `rt.auth.isSessionActive(principal.sessionId)`，会话被吊销后立即断开流。
5. 监听请求 `abort` 与服务端停机 `closing` `AbortSignal`，确保 `server.stop()` 零挂起关闭。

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
