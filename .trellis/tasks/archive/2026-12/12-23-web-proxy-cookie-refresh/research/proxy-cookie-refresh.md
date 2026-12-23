# 局域网反代下 Web 会话 13–15 分钟退回密码页根因调研

2026-12-23，基线 `main` `360c2e3`。

## 1. 生产库审计日志实证（`~/.nuonuo/state.db`）

- `2026-12-23 14:21:53` Web 浏览器（`Win32`，TCP 来源 `10.0.0.11`）密码登录产生会话 `asess_rgct0s7bjih4`；`14:36:17`（间隔 **14 分 24 秒**，对应 15 分钟 `accessToken` 寿命与第 13 分钟主动续期节点）被迫重新密码登录产生 `asess_xvarz72a2nxs`。
- 自 `12-22` 部署含 `6cbc7e7` 的版本以来，来自 `10.0.0.11` 的全部 5 次 Web 会话 `access_version` 均停留在 `1`、`rotated_at` 与 `revoked_at` 均为 `NULL`，`auth_audit` 中无任何 `token_refreshed` 记录——证明续期请求在进入 `AuthService.refresh()` 前即被路由层拦截。
- 同一局域网反代 `10.0.0.11` 转发的鸿蒙手机客户端（`HUAWEI Pura X Max 典藏版`，请求体显式携带 `refreshToken`，不依赖 Cookie）同期 `access_version = 3` 正常续期；且 `6cbc7e7` 合入前（`2026-11-26`）来自 `10.0.0.11` 的 Web 会话 `access_version = 57` 连续自动续期 56 次无异常。

## 2. 代码链路与架构耦合缺陷

1. **反代信任写死仅限本机回环**：
   - `apps/daemon/src/auth.ts:53-59, 93-104`（提交 `6cbc7e7` 引入）：`isTrustedCookieOrigin` 仅在 `isSocketLoopback(c)` 为真时采信 `X-Forwarded-Proto` 与 `X-Forwarded-Host`。当 HTTPS/域名反向代理运行在局域网其他主机（如 NAS/网关 `10.0.0.11`）或 Docker 网桥（`172.16.0.0/12`）转发至 `10.0.0.49:7420` 时，`trustProxy` 为 `false`，服务端把自身 Origin 误算为 `http://<host>`，与浏览器 `Origin: https://<domain>` 失配。
   - `apps/daemon/src/auth-routes.ts:97-103`：`isSecureRequest` 同样只看 `isSocketLoopback(c)`，导致局域网 HTTPS 反代下 Cookie 的 `Secure` 属性失准。
2. **登录与续期不对称 + 前端丢弃备用令牌**：
   - `apps/daemon/src/auth-routes.ts:149-193`：登录接口（`/auth/password/login`、`/auth/pair/exchange`、`/auth/passkey/login/verify`）未检查 `isTrustedCookieOrigin` 即返回 `200` 与 15 分钟 `accessToken`；而续期接口 `/auth/refresh` 在 `!trustedOrigin` 时直接抛 `403 origin_mismatch`（无 Cookie 时抛 `401 invalid_refresh` 与令牌失效混用同一错误码）。
   - `apps/web/src/connection.ts:164-171, 473-475, 932-960`：前端仅凭浏览器 `isSameOriginUrl(baseUrl)` 为真便丢弃响应体中的 `bundle.refreshToken`（不存 `sessionStorage`），且在 `/auth/refresh` 返回 `403` 时立即清空状态置为 `unauthenticated`。早先 `1d62161` 仅保护 `502/503/504` 与断网，无法拦截服务端主动返回的 `403`。

## 3. 不可破坏的既有安全护栏

- `apps/daemon/src/auth.ts:82-85`：`isLoopbackSocket`（决定 `x-nuonuo-local-admin` 本地 CLI 免密权限）必须严格维持仅限无转发头的本机回环连接。
- `apps/daemon/src/auth.ts:66-74`：`clientIp`（决定密码防暴破 IP 限流桶）在非显式可信反代下不可被直连局域网客户端用伪造 `X-Forwarded-For` 绕过（见 `auth-service.test.ts:297-311`）。
- `apps/daemon/src/auth-service.test.ts:254-266, 355-364`：跨端口同主机页面（如 `http://127.0.0.1:3000`）及无浏览器同源证明（无 `Sec-Fetch-Site: same-origin`）的跨源伪造请求仍须返回 `403` 且不返回 `Access-Control-Allow-Credentials: true`。
- `apps/web/src/connection.test.ts:206-213`：`accessToken` 与 `refreshToken` 严禁写入 `localStorage`。
