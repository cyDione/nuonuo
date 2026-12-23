# `@nuonuo/web` 网络、认证与 SSE 规范

核心实现：`apps/web/src/connection.ts`、`api.ts`、`live.ts`、`AuthedMedia.tsx`。

## 1. 统一 `/v1/*` 协议（零 `/api/`、零原生 `EventSource`）

- 所有 HTTP 请求必须通过 `api.{get,post,patch,put,del}` / `upload()`（`api.ts`）或 `authedFetch()`（`connection.ts`）发出；`apiUrl()` 统一归一化到 `/v1/*`。
- **严禁在 `apps/web/src` 出现任何 `'/api/'` 字符串或 `new EventSource(`**（由 `apps/daemon/src/harness.test.ts` 强制守卫）。

## 2. Token 存储隔离与跨标签单飞刷新（`connection.ts`）

1. **`accessToken`（`nna_*`）仅驻留模块内存**：绝不写入 `localStorage` 或 `sessionStorage`（由 `connection.test.ts` 守卫）。
2. **`refreshToken`（`nnr_*`）按运行形态隔离与无损降级**：
   - **Electron 桌面端**：存入主进程加密库（`desktop.vault.save` / `getRefreshToken`）。
   - **同源 Web（`--web` / Vite 代理 / 可信反代）**：默认使用服务端下发的 `HttpOnly; SameSite=Strict` Cookie（`credentials: 'include'`, `cookie: true`），不写 `sessionStorage`。
   - **同源 Cookie 受阻自动降级（未配白名单的多层公网反代 / 剥离 Cookie 的网关或受限 WebView）**：
     - 登录/续期响应显式返回 `cookieSet === false` 时，前端将 `profile.cookieAuth` 置为 `false`，自动改存 `sessionStorage['nuonuo:refresh:<profileId>']`（附带 `:at` 轮换时间戳与 `:sid` 会话标识，且仅在同源 `cookieAuth === false` 模式下通过浏览器纯内存 `BroadcastChannel` `auth-sync` 向同行标签同步新 `refreshToken`，确保新开前台标签 13 分钟主动续期不断线、不重放），绝不写 `localStorage`。
     - 模块内存保留单标签 `inMemoryRefreshFallback`（收到同行标签 `BroadcastChannel` `auth-sync`、`auth-logout`、`disconnectCurrent` 或 `switchProfile` 时**立即清空为 `null`**）。当 Cookie 模式调用 `/v1/auth/refresh` 返回服务端尚未消费令牌的 `403 origin_mismatch` 或 `401 missing_refresh` 时，在同一跨标签锁内单次重试 `{ refreshToken, cookie: false }` 并自动切换 `profile.cookieAuth = false`，保持 `status: 'ready'` 与输入框草稿不丢失；对于 `invalid_refresh` / `token_reused` / `refresh_expired` / `device_revoked` 等真实鉴权失效绝不重放重试。
   - **跨源 Web**：暂存 `sessionStorage['nuonuo:refresh:<profileId>']`（`credentials: 'omit'`）。
3. **跨标签/多窗口严格单飞刷新（防止重放吊销）**：
   - 同标签页复用共享 `refreshing` Promise。
   - 跨标签页/多窗口（主窗 + QuickAsk）通过 **Web Locks API**（`navigator.locks.request('nuonuo:auth-refresh:<serverKey>')`）+ **`BroadcastChannel('nuonuo:auth-sync:v1')`**（`auth-request` / `auth-sync` / `auth-logout`）串行化刷新，仅把非敏感轮换元数据写入 `localStorage['nuonuo:auth-meta:v1:<serverKey>']`。
   - 主动刷新定时器：可见标签在过期前约 120s（+0–5s 抖动）刷新；后台标签等待约 100s（+0–15s 抖动）优先吸收广播，避免竞争。
   - `authedFetch()` 遇 `401` 自动尝试吸收同行广播或单飞 `refreshSession` 重试最多两次；桌面端同步当前会话给主进程（`desktop.vault.setActiveSession`）并监听 `sa:need-refresh`。

## 3. Fetch SSE 与受保护媒体（`connection.ts`, `live.ts`, `AuthedMedia.tsx`）

- **Fetch SSE（`streamAuthedSSE` + `useLiveEvents`）**：
  - 通过 `authedFetch('/events', { headers: { accept: 'text/event-stream', ...(lastEventId ? { 'last-event-id': lastEventId } : {}) }, cache: 'no-store', signal })` 消费流，解析每帧 `id:`（`<bootId>:<seq>`）并在重连时自动回传 `Last-Event-ID`。
  - 初连（`ready.replayed === false`）或收到 `event: reset` 时，请求 `GET /v1/state` 通过 `applyStateSnapshot` **原子替换**内存中的 `routerState`、`workerState` 与 `workerText`（彻底清除睡眠/断网期间错过的 `idle` 僵尸运行态）；增量续传命中（`ready.replayed === true`）时跳过全量 `invalidateQueries()` 风暴。
  - **保草稿休眠唤醒自愈（`connection.ts`）**：`refreshSession()` 严格区分硬鉴权失效（`401/403` → `status: 'unauthenticated'`）与瞬态网络/唤醒未就绪错误（`TypeError` / `502/503/504`）：已持有会话（`hadSession || status === 'ready'`）时**保持 `status: 'ready'`**，严禁切 `status: 'offline'` 卸载 `<Shell>` 导致输入框草稿丢失，并通过 `1s..15s` 抖动退避 + `online` / `visibilitychange` 自动静默恢复（冷启动 `offline` 同样监听自动恢复）。
  - `tasks.tsx` 中服务端确认的 `stage === 'ended'` 始终优先于客户端 `liveRunning`；`<ApprovalCardView>` 必须绑定 `key={approval.id}`；缺少 `tasks:read` 但具备 `approvals` scope 的轻客户端自动回退 `GET /v1/approvals` 合成审批视图。
  - `message.created` / `message.updated` 直接通过 `upsertConversationMessage` 写入 TanStack Query 缓存（配合声带层首气泡 `message.created` 先行弹出 + 后续气泡 `message.updated` 增量补齐）；`reply.delta` 刻意留空 no-op。

## Scenario: Draft-Preserving Sleep/Wake Refresh & State Snapshot Reconciliation

### 1. Scope / Trigger
- Trigger: 修改 `apps/web/src/connection.ts` 刷新错误分支、`App.tsx` 健康检查、`live.ts` SSE 重连逻辑或 `tasks.tsx` 运行态/审批卡片渲染时触发。

### 2. Signatures
- `streamAuthedSSE(path: string, onEvent: (event: string, data: string, id?: string) => void, signal: AbortSignal, opts?: { lastEventId?: string }): Promise<void>`
- `applyStateSnapshot(snap: V1StateSnapshot): void`
- `computeTicketRunning(detail: Pick<TicketDetail, 'ticket' | 'running'> | undefined, liveRunning: boolean): boolean`

### 3. Contracts
- `ConnectionState`: 含 `networkError: string | null`；已登录会话刷新遇网络异常保持 `status: 'ready'`，不触发 `App.tsx` 卸载 `<Shell>`。
- `App.tsx` 以连接状态决定是否显示登录页。健康检查按 `['health', activeProfileId, baseUrl, sessionId]` 隔离，仅在 `ready` 且没有 `networkError` 时启用。续期重试期间暂停轮询，恢复后重新获取。
- `applyStateSnapshot`: 仅保留 `snap.activeTickets` 中 `sessionState === 'running'` 的工单，其余残留 `workerState`/`workerText` 一律清空。

### 4. Validation & Error Matrix
- `/v1/auth/refresh`（Cookie 模式）返回服务端未消费令牌的 `403 origin_mismatch` 或 `401 missing_refresh`，且本标签持有未被同行标签轮换覆盖的 `inMemoryRefreshFallback` → 同一锁内单次重试 `{ refreshToken, cookie: false }`，成功后置 `profile.cookieAuth = false` 并写入 `sessionStorage`，维持 `status: 'ready'` 与草稿。
- `/v1/auth/refresh` 返回真实鉴权拒绝（`invalid_refresh` / `token_reused` / `refresh_expired` / `device_revoked`，或无可用备用令牌且同行标签无新令牌） → 不做回退重试，清空会话转 `status: 'unauthenticated'`。
- `/v1/auth/refresh` 抛 `Failed to fetch` 或 `502/503/504` → 已登录态维持 `status: 'ready'` + 记录 `networkError` + 退避及 `online`/`visibilitychange` 自愈；冷启动无会话置 `status: 'offline'` 并自动监听恢复。
- `GET /v1/health` 返回 401 后，若续期暂时失败，`authedFetch` 可能返回原请求的 401。当前会话已有成功数据时保留 `Shell` 和草稿。仅首次加载失败（`health.isLoadingError`）显示离线页。避免用 `health.error` 判定退出或用 `health.isSuccess` 控制聊天内容挂载。
- `GET /v1/tickets` 对轻客户端返回 `403` → 若含 `approvals` scope 自动回退 `GET /v1/approvals`。

### 5. Good/Base/Bad Cases
- Good: 笔记本合盖 30 分钟唤醒时 Wi-Fi 尚未就绪，聊天页与输入框草稿完好保留，1 秒后 Wi-Fi 恢复触发 `online` 自动续期令牌并通过 `reset -> /v1/state` 清掉已结束任务的转圈态。
- Base: 同一工单连续弹出 `apv_1`、`apv_2` 两张审批卡，`key={a.id}` 使第二张卡按钮正常处于可点击初始态。
- Bad: 任何 `refreshSession` `catch` 都无脑 `update({ status: 'offline' })` 卸载 `<Shell>`，或让残留 `liveRunning` 覆盖 `t.stage === 'ended'` 隐藏最终交付产物。

### 6. Tests Required
- `apps/web/src/app-health.test.ts` 覆盖首次失败、已加载后轮询 401 且续期 503、恢复后仍有旧错误、明确拒绝续期、同一服务新会话隔离。
- `apps/web/src/connection.test.ts`：断言已登录刷新网络报错保持 `status === 'ready'` 且 `online` 自动恢复，冷启动 `offline` 在 `online` 后自动恢复；断言 `cookieSet: false` 自动存 `sessionStorage` 并经受 F5 重载、Cookie 受阻（`403 origin_mismatch` / `401 missing_refresh`）单次自愈回退、真实失效错误码绝不重试、跨标签 `auth-sync` 清空过期 `inMemoryRefreshFallback` 零 `replay_detected`、以及 `localStorage` 零明文令牌。
- `apps/web/src/live.test.ts`：断言 `Last-Event-ID` 传递、`reset` 与 `/v1/state` 清除僵尸 `routerState`/`workerState`、`ended` 优先级、`ApprovalCardView` key 更新及轻客户端审批回退。

### 7. Wrong vs Correct
#### Wrong
```ts
catch (error) {
  update({ status: 'offline', error: (error as Error).message }) // 直接卸载 <Shell> 丢失输入框草稿且无自动恢复
}
```
#### Correct
```ts
catch (error) {
  if (hadSession || conn.status === 'ready') {
    pendingRefreshRetry = true
    update({ networkError: message })
    scheduleRefreshRetry() // 保住 <Shell> 与草稿，配合 online/visibilitychange 自愈
  } else {
    update({ status: 'offline', error: message, networkError: message })
    scheduleRefreshRetry()
  }
}
```
  - 收到版本变更时经 `checkFreshUi` 平滑刷新前端静态包。
- **受保护媒体（严禁 URL 携带长期令牌）**：
  - 图片：使用 `<AuthedImage>` / `useAuthedBlobUrl(v1Path)`（Bearer `fetch` 转 `blob:` 并在卸载时 revoke）。
  - PDF 预览与新标签下载：使用 `<AuthedPdfFrame>` / `openAuthedLink` → `signedResourceUrl(v1Path)` 调用 `POST /v1/auth/resource-ticket` 换取 30 秒单路径 `?ticket=nnrt_...`。
- **零依赖 WebAuthn Passkey**：`loginWithPasskey` / `registerPasskey` 直接调用浏览器原生 `navigator.credentials.get/create`。
