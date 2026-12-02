# `@nuonuo/daemon` 认证内核与默认拒绝 RBAC 规范

参考实现：`auth-service.ts`、`auth.ts`、`auth-routes.ts`、`passkey.ts`、`v1-rbac.ts`；对应测试：`auth-service.test.ts`。

## 1. 协议头、Headless 门禁与 CORS 隔离

- 所有 `/v1/*` 响应强制附带 `x-nuonuo-protocol: 2.0`。
- **默认纯 Headless 模式**：`config.web` 默认 `false`。`webUiGate` 拦截 `/v1`、`/plugin/`、`/plugin-window/` 之外的全部请求并返回 `404 { error: { code: 'web_ui_disabled' } }`，仅在显式 `--web` / `NUONUO_WEB=1` / `config.json` `web: true` 时托管前端。
- **CORS 与 Cookie 同源隔离（`v1Cors`）**：
  - 同源（`--web`）与 `devOrigins` 允许携带凭据（`Access-Control-Allow-Credentials: true` + 精确 `Origin` + `Vary: Origin`），使用 `HttpOnly; SameSite=Strict; Path=/v1/auth` 的 `nuonuo_refresh` Cookie。
  - 外部来源（Electron `app://nuonuo`、鸿蒙/移动端、第三方客户端）仅返回 `Access-Control-Allow-Origin: *` **且绝不开启 `Allow-Credentials`**；跨端口 localhost 伪造源直接返 `403 origin_mismatch`。
- **IP 防伪造（`clientIp`）**：仅当底层 TCP Socket 对端是回环地址（本地反向代理）或无 Socket 单测时才采信 `X-Forwarded-For`，直连局域网/公网客户端无法伪造 IP 绕过限流。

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
