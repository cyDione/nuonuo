# v1 工程设计

## 1. 服务端反代同源与安全边界（`apps/daemon`）

1. **区分三类信任边界（`apps/daemon/src/auth.ts`, `config.ts`）**：
   - **本地 CLI 管理密钥边界（`isLoopbackSocket`）**：保持 `isSocketLoopback(c) && !hasProxyHeaders(c)` 绝对不变。
   - **限流客户端 IP 边界（`clientIp`）**：保持仅在 `isSocketLoopback(c)` 时读取 `X-Forwarded-For` 不变，防止直连客户端伪造 IP 绕过密码限流。
   - **同源 Cookie 代理边界（`isTrustedCookieOrigin` & `isSecureRequest`）**：
     - 新增 `isPrivateNetworkSocket(c)`，识别本机回环、RFC1918 私网（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）、CGNAT/Tailscale（`100.64.0.0/10`）、IPv6 回环与私网/链路本地（`::1`、`fc00::/7`、`fe80::/10`）。
     - 支持 `DaemonConfig.trustedOrigins`（从环境变量 `NUONUO_TRUSTED_ORIGINS` 解析逗号分隔的归一化 Origin 列表），与 `devOrigins` 一并作为显式白名单。
     - 当底层对端为 `isSocketLoopback(c)` 时，维持采信 `X-Forwarded-Proto` / `X-Forwarded-Host`。
     - 当底层对端为私网反向代理（`isPrivateNetworkSocket(c)`）且请求携带浏览器强制附加的禁止篡改头 `Sec-Fetch-Site: same-origin` 时：
       - 若存在 `X-Forwarded-Proto` / `X-Forwarded-Host`（或标准 `Forwarded`），按转发协议与转发 Host 还原外部 Origin 比对；
       - 若极简反代未设置 `X-Forwarded-Proto` 但保留了匹配的 `Host`（或携带 `hasProxyHeaders(c)` 转发特征且 `Origin` 为合法 `http(s)://`），承认浏览器 `Sec-Fetch-Site: same-origin` 证明的同源代理关系。
       - 跨站页面（`Sec-Fetch-Site: cross-site`）、同站异端口页面（`Sec-Fetch-Site: same-site`，如 `:3000 -> :7420`）以及无 `Sec-Fetch-Site: same-origin` 的伪造请求（如 `auth-service.test.ts` 中的 LAN 伪造用例）一律返回 `false`。
     - `isSecureRequest(c, config)`：当 `c.req.url` 为 `https://` 时为真；否则在 `isSocketLoopback(c)` 或（`isPrivateNetworkSocket(c)` 且 `isTrustedCookieOrigin(c, config)`）下优先取 `X-Forwarded-Proto === 'https'`，未传 `X-Forwarded-Proto` 时回退对齐已通过校验的 `Origin` 协议（`https:` 为真、`http:` 为假，避免明文 HTTP 反代误标 `Secure` 导致浏览器拒收 Cookie）。

2. **登录与续期对称契约（`apps/daemon/src/auth-routes.ts`）**：
   - 在 `/auth/pair/exchange`、`/auth/password/login`、`/auth/passkey/login/verify` 与 `/auth/refresh` 统一计算：
     `const trustedOrigin = isTrustedCookieOrigin(c, rt.config)`
     `const shouldSetCookie = trustedOrigin && Boolean(wantCookie)`
     仅当 `shouldSetCookie` 为真时调用 `maybeSetRefreshCookie(c, bundle, true, rt.config)`，并在响应 JSON 中附带向后兼容布尔字段 `cookieSet: shouldSetCookie`。
   - `/auth/refresh` 细分未触达内核的错误码：
     - `!input.refreshToken && cookieToken && !trustedOrigin` → `403 origin_mismatch`（保持不变）；
     - `!token`（既无请求体 `refreshToken`，也未收到可用 Cookie） → `401 missing_refresh`（`缺少刷新令牌`），与 `AuthService.refresh()` 校验失败抛出的 `401 invalid_refresh` / `token_reused` / `refresh_expired` / `device_revoked` 明确区分（前两者代表服务端**尚未消费或轮换**原 `refreshToken`）。

## 2. 前端双保险令牌续期与多标签安全（`apps/web/src/connection.ts`）

1. **按服务端 `cookieSet` 动态决定存储方式**：
   - `ServerProfile` 增加可选 `cookieAuth?: boolean`（默认同源为 `true`、跨源为 `false`）；`AuthBundle` 增加可选 `cookieSet?: boolean`。
   - `applyAuthBundle` 中：若 `isSameOriginUrl(normalized)` 为真但服务端明确返回 `bundle.cookieSet === false`，将 `profile.cookieAuth` 置为 `false`，并把 `bundle.refreshToken` 写入 `sessionStorage['nuonuo:refresh:<profileId>']`（绝不写 `localStorage`）。
2. **Cookie 被拦截/剥离时的安全单次自愈回退**：
   - 模块内存中维护 `inMemoryRefreshFallback: { sessionId: string; token: string } | null`：在 `applyAuthBundle` 收到本标签页签发的新 `bundle.refreshToken` 时更新；一旦通过 `BroadcastChannel` 收到其他标签页的 `auth-sync`（代表同行标签已用共享 Cookie 完成了轮换，本标签内存中的旧 `refreshToken` 已退役）或收到 `auth-logout` / `disconnectCurrent`，**立即清空 `inMemoryRefreshFallback = null`**，从根源上杜绝用过期内存令牌触发 `replay_detected`。
   - 在 `refreshSession` 跨标签锁内：
     - 当 `useCookieMode`（`isSameOriginUrl(baseUrl) && profile?.cookieAuth !== false`）为真时，优先按原逻辑发送 `{ cookie: true }`（`credentials: 'include'`）。
     - 若返回 `403`（`code === 'origin_mismatch'`）或 `401`（`code === 'missing_refresh'`），说明服务端根本未消费令牌：若当前持有同会话有效的 `inMemoryRefreshFallback.token`，立即在同一锁内用 `{ refreshToken: inMemoryRefreshFallback.token, cookie: false }` 重试一次 `/v1/auth/refresh`；成功后自动将 `profile.cookieAuth = false` 并把新 `refreshToken` 存入 `sessionStorage`，无感完成续期且保留当前页面与输入草稿。
     - 若返回 `invalid_refresh` / `token_reused` / `refresh_expired` / `device_revoked` 等真实鉴权失效，绝不回退重试，按既有逻辑清理会话回到登录页。

## 3. 兼容与回滚

- `cookieSet` 与 `missing_refresh` 均为增量兼容字段/错误码：新前端连旧服务端（`cookieSet === undefined`）保持原有同源 Cookie 行为；旧前端连新服务端忽略多余字段，且因服务端反代同源判定已修复，旧前端在局域网反代下也能直接恢复 Cookie 续期。
- 回滚只需切回上一构建包并重启本机服务，无任何数据库 Schema 变更。
