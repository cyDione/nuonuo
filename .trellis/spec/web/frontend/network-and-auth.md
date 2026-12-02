# `@nuonuo/web` 网络、认证与 SSE 规范

核心实现：`apps/web/src/connection.ts`、`api.ts`、`live.ts`、`AuthedMedia.tsx`。

## 1. 统一 `/v1/*` 协议（零 `/api/`、零原生 `EventSource`）

- 所有 HTTP 请求必须通过 `api.{get,post,patch,put,del}` / `upload()`（`api.ts`）或 `authedFetch()`（`connection.ts`）发出；`apiUrl()` 统一归一化到 `/v1/*`。
- **严禁在 `apps/web/src` 出现任何 `'/api/'` 字符串或 `new EventSource(`**（由 `apps/daemon/src/harness.test.ts` 强制守卫）。

## 2. Token 存储隔离与跨标签单飞刷新（`connection.ts`）

1. **`accessToken`（`nna_*`）仅驻留模块内存**：绝不写入 `localStorage` 或 `sessionStorage`（由 `connection.test.ts` 守卫）。
2. **`refreshToken`（`nnr_*`）按运行形态隔离**：
   - **Electron 桌面端**：存入主进程加密库（`desktop.vault.save` / `getRefreshToken`）。
   - **同源 Web（`--web` / Vite 代理）**：使用服务端下发的 `HttpOnly; SameSite=Strict` Cookie（`credentials: 'include'`, `cookie: true`），不写 `sessionStorage`。
   - **跨源 Web**：暂存 `sessionStorage['nuonuo:refresh:<profileId>']`（`credentials: 'omit'`）。
3. **跨标签/多窗口严格单飞刷新（防止重放吊销）**：
   - 同标签页复用共享 `refreshing` Promise。
   - 跨标签页/多窗口（主窗 + QuickAsk）通过 **Web Locks API**（`navigator.locks.request('nuonuo:auth-refresh:<serverKey>')`）+ **`BroadcastChannel('nuonuo:auth-sync:v1')`**（`auth-request` / `auth-sync` / `auth-logout`）串行化刷新，仅把非敏感轮换元数据写入 `localStorage['nuonuo:auth-meta:v1:<serverKey>']`。
   - 主动刷新定时器：可见标签在过期前约 120s（+0–5s 抖动）刷新；后台标签等待约 100s（+0–15s 抖动）优先吸收广播，避免竞争。
   - `authedFetch()` 遇 `401` 自动尝试吸收同行广播或单飞 `refreshSession` 重试最多两次；桌面端同步当前会话给主进程（`desktop.vault.setActiveSession`）并监听 `sa:need-refresh`。

## 3. Fetch SSE 与受保护媒体（`connection.ts`, `live.ts`, `AuthedMedia.tsx`）

- **Fetch SSE（`streamAuthedSSE` + `useLiveEvents`）**：
  - 通过 `authedFetch('/events', { headers: { accept: 'text/event-stream' }, cache: 'no-store', signal })` 消费流，用 `TextDecoder(..., { stream: true })` 处理跨 chunk UTF-8，支持 `\r\n?` → `\n` 与多行 `data:`。
  - 断线指数退避 `1s → 2s → 4s → 8s → 10s`，45s 心跳超时 / 15s 建连超时，监听 `online` 与 `visibilitychange` 自动恢复。
  - `message.created` / `message.updated` 直接通过 `upsertConversationMessage` 写入 TanStack Query 缓存；`reply.delta` 刻意留空 no-op（Web 端以完整消息气泡原子落盘）。
  - 收到版本变更时经 `checkFreshUi` 平滑刷新前端静态包。
- **受保护媒体（严禁 URL 携带长期令牌）**：
  - 图片：使用 `<AuthedImage>` / `useAuthedBlobUrl(v1Path)`（Bearer `fetch` 转 `blob:` 并在卸载时 revoke）。
  - PDF 预览与新标签下载：使用 `<AuthedPdfFrame>` / `openAuthedLink` → `signedResourceUrl(v1Path)` 调用 `POST /v1/auth/resource-ticket` 换取 30 秒单路径 `?ticket=nnrt_...`。
- **零依赖 WebAuthn Passkey**：`loginWithPasskey` / `registerPasskey` 直接调用浏览器原生 `navigator.credentials.get/create`。
