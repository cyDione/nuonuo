# `@nuonuo/client` 实现与协议规范

## 1. 零依赖与同构运行时红线（`packages/client/src/index.ts`）

- `packages/client/package.json` 不包含任何 `dependencies` / `devDependencies` / `peerDependencies`（由 `apps/daemon/src/harness.test.ts` 守卫零 `@nuonuo/*` 依赖）。
- **严格同构（Node 18+ / Deno / Bun / 浏览器 / Electron / React Native）**：只使用 Web 标准 API（`fetch`, `ReadableStream`, `TextDecoder`, `FormData`, `AbortSignal`, `URL`, `URLSearchParams`, 可选 `globalThis.crypto?.randomUUID` 回退）。**严禁导入任何 `node:*` 模块**。
- 单文件结构：`packages/client/src/index.ts` 导出 `PROTOCOL_VERSION = '2.0'`、`API_BASE = '/v1'`、`NuonuoError`、`parsePairUri`、`parseSSE`、`NuonuoClient` 与完整线协议类型（含 14 种 `SurfaceComponent` / `NuonuoSurface`）。
  > 注：`packages/client/README.md` 仍残留旧版 v1 示例（`token`/`forget`/`attachmentUrl`），**一切契约以 `src/index.ts` 与 `docs/11-client-protocol.md` 为准**。

## 2. 认证与严格单飞刷新（Single-Flight Refresh）

- 静态接入入口：`NuonuoClient.discover(baseUrl)`、`NuonuoClient.pair(baseUrl, code, device)`、`NuonuoClient.loginWithPassword(baseUrl, password, device)`，以及 `parsePairUri(input)` 解析 `nuonuo://pair?server=...&code=...`。
- **单飞刷新（`refresh()`）**：并发调用共享同一个 `this.refreshing` Promise，避免重复发送同一旧 `nnr_*` Refresh Token 触发服务端重放检测并吊销整条会话家族。
- 拿到新令牌对后更新内存中的 `accessToken`/`refreshToken` 并 `await onTokensUpdated?.(bundle)` 持久化新 Refresh Token；若刷新返回 `401`，清空令牌并回调 `onAuthLost?.(error)`。
- `request()`、`upload()`、`events()` 在遇到 `401` 时均自动执行一次单飞 `refresh()` 并重试原请求。

## 3. 幂等、资源票据、Surface 与 SSE 规范

- **发送消息幂等**：`send()` 自动生成并携带 `clientId`（调用方可传入稳定 `clientId` 用于弱网重试去重）。
- **临时资源票据**：通过 `resourceTicket(path, maxUses = 4)` 调用 `POST /v1/auth/resource-ticket` 获取 30 秒单路径票据，**禁止提供把长期 Token 拼进 URL 的 helper**。
- **生成式卡片动作**：`surfaceCatalog()` 与 `submitSurfaceAction(surfaceId, actionId, values?)` 对接 `/v1/surfaces/*`。
- **SSE 实时流（`parseSSE` + `events()`）**：
  - 使用 `fetch` + `Authorization: Bearer` + `Accept: text/event-stream`（绝不用浏览器原生 `EventSource`）。
  - `TextDecoder(..., { stream: true })` 正确拼接跨 TCP chunk 截断的多字节 UTF-8 字符；归一化 `\r\n?` → `\n` 并按 `\n\n` 分帧；忽略 `:` 心跳注释；支持多行 `data:`。
  - 瞬断按 1s → 30s 指数退避重连；遇 `401`/`403`（会话吊销）立即抛错退出不死循环。
  - **前向兼容**：未知 `message` 子类型包装为 `{ type: 'raw', event, data }` 透传，绝不因服务端新增事件类型抛错断流。
- **统一错误类**：`NuonuoError(status, code, message)` 解析服务端 `{ error: { code, message } }` 信封。

## 4. 测试方式

SDK 的真实端到端测试位于 `apps/daemon/src/clients.test.ts`：通过自定义 `fetch: viaApp` 直连内存版 Hono `createApp`，零端口覆盖配对、单飞刷新、消息幂等、SSE 事件流、审批、Surface 与设备管理。新增客户端方法时必须同步在 `clients.test.ts` 补测试。
