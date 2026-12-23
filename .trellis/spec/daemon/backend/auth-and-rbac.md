# `@nuonuo/daemon` 认证内核与默认拒绝 RBAC 规范

参考实现：`auth-service.ts`、`auth.ts`、`auth-routes.ts`、`passkey.ts`、`v1-rbac.ts`；对应测试：`auth-service.test.ts`。

## 1. 协议头、Headless 门禁与 CORS 隔离

- 所有 `/v1/*` 响应强制附带 `x-nuonuo-protocol: 2.0`。
- **默认纯 Headless 模式**：`config.web` 默认 `false`。`webUiGate` 拦截 `/v1`、`/plugin/`、`/plugin-window/` 之外的全部请求并返回 `404 { error: { code: 'web_ui_disabled' } }`，仅在显式 `--web` / `NUONUO_WEB=1` / `config.json` `web: true` 时托管前端。
- **CORS 与 Cookie 同源隔离（`v1Cors`、`isTrustedCookieOrigin`、`isSecureRequest`）**：
  - 同源（直连 `Host`、本机回环反代、携带浏览器禁止篡改头 `Sec-Fetch-Site: same-origin` 的私网/Docker/Tailscale 反代）以及显式白名单（`devOrigins` 与环境变量 `NUONUO_TRUSTED_ORIGINS`）允许携带凭据（`Access-Control-Allow-Credentials: true` + 精确 `Origin` + `Vary: Origin`），使用 `HttpOnly; SameSite=Strict; Path=/v1/auth` 的 `nuonuo_refresh` Cookie（`isSecureRequest` 按可信反代 `X-Forwarded-Proto` / `Forwarded` 或已验真 `Origin` 协议精确设置 `Secure`）。
  - 登录（`/auth/pair/exchange`、`/auth/password/login`、`/auth/passkey/login/verify`）与续期（`/auth/refresh`）对称校验 `isTrustedCookieOrigin`：仅在 `trustedOrigin && wantCookie` 时写 `Set-Cookie` 并在 JSON 响应返回 `cookieSet: boolean`；`/auth/refresh` 无可用令牌（既无请求体 `refreshToken` 也无可用 Cookie）时返回 `401 missing_refresh`（令牌未消费），与令牌本身无效的 `401 invalid_refresh` 严格区分。
  - 外部来源（Electron `app://nuonuo`、鸿蒙/移动端、第三方客户端）仅返回 `Access-Control-Allow-Origin: *` **且绝不开启 `Allow-Credentials`**；跨端口同站页面（`Sec-Fetch-Site: same-site`，如 `:3000 -> :7420`）、跨站页面（`Sec-Fetch-Site: cross-site`）及无 `Sec-Fetch-Site: same-origin` 的伪造源携带 Cookie 续期直接返 `403 origin_mismatch`。
- **三类信任边界物理隔离（严禁混用）**：
  - `isLoopbackSocket(c)`（`x-nuonuo-local-admin` 本地 CLI 密钥）：严格限本机回环 Socket 且**零反向代理转发头**。
  - `clientIp(c)`（防暴破 IP 限流桶）：仅当底层 TCP Socket 对端是本机回环（或无 Socket 单测）时才采信 `X-Forwarded-For`，私网/公网对端一律取真实 Socket IP。
  - `isTrustedCookieOrigin(c, config)`（WebUI 同源 Cookie 隔离）：私网反代分支仅在 `isPrivateNetworkSocket(c)` 且 `Sec-Fetch-Site: same-origin` 同时成立时生效，绝不放宽 `isLoopbackSocket` 或 `clientIp`。

## 2. 认证方式与生命周期

| 机制 | 关键参数与安全约束 |
| --- | --- |
| **配对码** | 8 位 `XXXX-XXXX`，10 分钟过期，单次使用，常量时间 `safeEqual`；10 分钟内失败 10 次立即作废所有待用配对码并返回 `429 too_many_attempts` |
| **主人密码** | `crypto.scryptSync(N=16384, r=8, p=1)` + 16B 随机盐存 KV `auth:password`（8–256 字符）；单 IP 15 分钟失败 8 次限流 `429`；登录授予 `FULL_ADMIN_SCOPES`；非本地管理员改密须验证 `currentPassword` |
| **WebAuthn Passkey** | `@simplewebauthn/server` v14；强制 `https:` 或 `localhost`/`127.0.0.1`/`[::1]`（`127.0.0.1` 映射 `rpID: 'localhost'`，明文局域网 HTTP 返 `400 insecure_origin`）；单次 5 分钟挑战 `pkc_*`；注册须 `admin`，登录授予 `FULL_ADMIN_SCOPES` |
| **短效 Access Token** | `nna_<payload>.<hmac-sha256>`（15 分钟）；每次请求实时核验 DB `auth_sessions`（未吊销、未过期、`accessVersion === payload.ver`）与 `auth_devices`（未吊销） |
| **单次轮换 Refresh Token** | `nnr_<32B base64url>`（30 天）；DB 仅存 `sha256(token)` 与最近 64 个 `retiredHashes`。刷新时递增 `accessVersion` 立即作废旧 Access Token 并退役旧哈希。**重放检测**：收到已退役哈希立即吊销整条 `familyId`（`replay_detected`）并抛 `401 token_reused`；唯一例外是 `REFRESH_GRACE_WINDOW_MS`（15s）内同 IP + 同 User-Agent 且新 Access Token 尚未被使用过时幂等返回同一令牌对 |
| **临时资源票据** | `POST /v1/auth/resource-ticket` 签发 `nnrt_*`（30s、1–10 次默认 4 次），严格绑定单路径（剥离 Query）且仅放行 `GET` 匹配 `RESOURCE_TICKET_PATTERNS`（`/v1/uploads/`、`/v1/artifacts/`、`/v1/browser/`、`/v1/browsers/screenshot`、`/v1/computers/`） |
| **本地 CLI 管理员密钥** | `<home>/local-admin.key`（`0600`）经 `x-nuonuo-local-admin` 发送，**仅在 `isLoopbackSocket(c)` 为真时生效** |

## 3. 默认拒绝 RBAC 矩阵（`apps/daemon/src/v1-rbac.ts`）

除 `/v1/auth/*` 外，所有 `/v1/*` 路由统一经过 `requiredScopeFor(subPath, method)`：
- `null`（任意有效会话）：`/hello`、`/health`、`/events`
- `chat`：`/conversations*`、`/messages*`、`/uploads*`、`/speech`、`/transcribe`、`/surfaces*`、`/settings/client-prefs`、`GET /persona`、`GET /mood`
- `approvals`：`/approvals*`（非 `admin` 传入 `scope: 'always'` 会被降级为 `'once'`）
- `tasks:read` / `tasks:write`：`/tickets*`、`/inbox`、`/router`、`/search`、`/artifacts*`、`/activity`、`/triggers/*`、`/goals*`、`/feed*`、`/ideas*`、`/memories*`、`/skills*`、`/instructions*`、`/persona`、`/mood*`、只读浏览器截图
- **`admin`（默认兜底拒绝）**：所有未显式声明路径（`/providers*`、`/roles*`、`/settings/*`、`/plugins*`、`/sources*`、`/computers*`、`/devices*`、`/sessions*`、`/system/*`、`/mcp*`、`/routines*`、`/watchdog*`、`/update*`、`/doctor`、`/export`、`/audit`、`/grants*` 等）。

**新增 `/v1/*` 路由必须检查**：若需非管理员设备访问，必须在 `v1-rbac.ts` 显式声明最小 Scope 并在 `auth-service.test.ts` 加越权/放行测试。

## Scenario: Reverse-Proxy Same-Origin Cookie Trust & Symmetric Handshake

### 1. Scope / Trigger
- Trigger: 修改 `apps/daemon/src/config.ts`、`auth.ts` 或 `auth-routes.ts` 中反向代理同源识别、`nuonuo_refresh` Cookie 属性、CORS 凭据头或登录/刷新握手响应时触发。

### 2. Signatures
- `parseTrustedOrigins(raw: string | undefined): string[]`
- `isPrivateNetworkAddress(raw: string): boolean` / `isPrivateNetworkSocket(c: Context): boolean`
- `isTrustedCookieOrigin(c: Context, config?: Pick<DaemonConfig, 'devOrigins' | 'trustedOrigins'>): boolean`
- `isSecureRequest(c: Context, config?: Pick<DaemonConfig, 'devOrigins' | 'trustedOrigins'>): boolean`
- `POST /v1/auth/{pair/exchange,password/login,passkey/login/verify,refresh}` → `AuthTokenBundle & { cookieSet: boolean; protocol: '2.0' }`

### 3. Contracts
- Request fields: `{ cookie?: boolean, refreshToken?: string, ... }` + HTTP headers `Origin`, `Host`, `Sec-Fetch-Site`, `X-Forwarded-Proto`, `X-Forwarded-Host`, `X-Forwarded-Port`, `Forwarded`.
- Response fields: 新增布尔字段 `cookieSet: boolean`（实际写入 `Set-Cookie: nuonuo_refresh=...` 时为 `true`，未写入时为 `false`）。
- Environment keys: `NUONUO_TRUSTED_ORIGINS`（可选，逗号分隔 `http(s)://host[:port]`，自动去重、去尾部斜杠并忽略 `*` / `null` / 非 HTTP(S) 项）。

### 4. Validation & Error Matrix
- `isTrustedCookieOrigin === true` 且请求希望使用 Cookie → 写 `HttpOnly; SameSite=Strict; Path=/v1/auth` Cookie（HTTPS 反代自动带 `Secure`，明文 HTTP 反代不带 `Secure`），返回 `cookieSet: true`。
- `isTrustedCookieOrigin === false` 的登录请求（`cookie: true`） → 认证仍返回 `200/201` 与响应体令牌，但**不写 `Set-Cookie`** 且返回 `cookieSet: false`，提示前端切换 `sessionStorage` 令牌续期。
- `POST /v1/auth/refresh` 无请求体 `refreshToken`、携带了 `nuonuo_refresh` Cookie 但 `!isTrustedCookieOrigin` → `403 { error: { code: 'origin_mismatch' } }`（服务端未消费令牌）。
- `POST /v1/auth/refresh` 既无请求体 `refreshToken` 也无可用 Cookie → `401 { error: { code: 'missing_refresh' } }`（服务端未消费令牌）。
- `POST /v1/auth/refresh` 传入无效/已退役/已过期/已吊销令牌 → `AuthService.refresh()` 返回 `401`（`invalid_refresh` / `token_reused` / `refresh_expired` / `device_revoked`）。

### 5. Good/Base/Bad Cases
- Good: NAS/Docker 反代（`10.0.0.11` / `172.18.0.2`）以 HTTPS 转发至 `10.0.0.49:7420`，浏览器携带 `Sec-Fetch-Site: same-origin`，登录与 13 分钟自动续期均返回 `200` + `cookieSet: true` + `Secure; HttpOnly` Cookie。
- Base: 公网多层 CDN 反代配置 `NUONUO_TRUSTED_ORIGINS=https://nuonuo.example.com` 后正常启用 `Secure` Cookie；未配置时登录返回 `cookieSet: false` 由前端无感切换 `sessionStorage`。
- Bad: 将 `isPrivateNetworkSocket` 混入 `isLoopbackSocket` 或 `clientIp`，导致局域网主机可伪造 `X-Forwarded-For` 绕过密码限流或冒用 `x-nuonuo-local-admin`。

### 6. Tests Required
- `apps/daemon/src/config.test.ts`：断言 `parseTrustedOrigins` 归一化大小写/默认端口/尾斜杠并剔除 `*`、`null` 与非法 URL。
- `apps/daemon/src/auth-service.test.ts`：断言私网 CIDR 分类（含 IPv6 `fc00::/7`、`fe80::/10` 及拒绝 `fc::1`/公网 IP）、局域网 HTTPS 反代与极简 HTTP 反代 Cookie 续期、跨端口 `:3000` `same-site` / 跨站 `cross-site` / 无 `Sec-Fetch-Site` 拦截、`x-nuonuo-local-admin` 与 `clientIp` 零退化、以及 `missing_refresh` vs `invalid_refresh` 区分。

### 7. Wrong vs Correct
#### Wrong
```ts
// 仅认 127.0.0.1 反代，且登录无条件种 Cookie、续期却抛 403，导致局域网反代 13 分钟后掉线
const trustProxy = isSocketLoopback(c)
maybeSetRefreshCookie(c, bundle, input.cookie)
```
#### Correct
```ts
const trustedOrigin = isTrustedCookieOrigin(c, rt.config)
const cookieSet = Boolean(trustedOrigin && input.cookie)
maybeSetRefreshCookie(c, bundle, cookieSet, rt.config)
return c.json({ ...bundle, cookieSet, protocol: PROTOCOL_VERSION })
```
