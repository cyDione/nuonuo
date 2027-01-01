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
- `approvals`：`/approvals*`（非 `admin` 传入 `scope: 'always'` 会被降级为 `'once'`；**凭据使用、凭据外部写与宿主一次性例外代用审批仅 `admin` 可批准**，非 `admin` 即使传 `once` 也返回 `403 forbidden`，普通非凭据审批仍保留 `approvals` 单次批准能力）
- `tasks:read` / `tasks:write`：`/tickets*`、`/inbox`、`/router`、`/search`、`/artifacts*`、`/activity`、`/triggers/*`、`/goals*`、`/feed*`、`/ideas*`、`/memories*`、`/skills*`、`/instructions*`、`/persona`、`/mood*`、只读浏览器截图
- **`admin`（默认兜底拒绝）**：所有未显式声明路径（`/providers*`、`/roles*`、`/settings/*`、`/credentials*`、`/credential-requests*`、`/plugins*`、`/sources*`、`/computers*`、`/devices*`、`/sessions*`、`/system/*`、`/mcp*`、`/routines*`、`/watchdog*`、`/update*`、`/doctor`、`/export`、`/audit`、`/grants*` 等）。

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

## Scenario: Admin-Only Credential Endpoints, Non-Admin Read-Only Degradation, MCP Secret Migration & Channel Guidance

### 1. Scope / Trigger
- Trigger: 修改 `apps/daemon/src/{app.ts,runtime.ts,v1-rbac.ts,views.ts,mcp-secrets.ts,data.ts}` 中凭据库管理路由、凭据请求卡片提交/取消、MCP 敏感配置迁移与保存、数据导出或外部聊天渠道通知时触发。

### 2. Signatures
- `GET /v1/credentials`、`POST /v1/credentials`、`PATCH /v1/credentials/:id`、`DELETE /v1/credentials/:id`（均严格要求 `admin`）
- `POST /v1/credential-requests/:id/submit`、`POST /v1/credential-requests/:id/cancel`（均严格要求 `admin`）
- `credentialRequestViewFor(view: CredentialRequestView, isAdmin: boolean): CredentialRequestView & { canSubmit: boolean }`
- `migrateMcpSecrets(store: Store, secrets: SecretStore): number`
- `saveMcpServers(store: Store, secrets: SecretStore, servers: readonly McpServerConfig[]): McpServerConfig[]`
- `activateMcpSecret(store: Store, serverName: string, slot: 'env' | 'header', key: string): void`

### 3. Contracts
- **严格 `admin` RBAC 与非 `admin` 只读降级**：
  - `/v1/credentials*` 与 `/v1/credential-requests/:id/{submit,cancel}` 全部走 `v1-rbac.ts` 默认 `admin` 保护（非 `admin` 返回 HTTP `403 code: 'insufficient_scope'`）；`/v1/approvals/:id` 在 `reviewer.decide` 前读取 `existing`，若 `isCredentialApproval(existing)`（`credential_fetch`/`browser_fill_credential` 工具，或 `input.credentialUse/credentialWrite/credentialException/credentialId/credential_id`）且调用方非 `admin`，立即返回 `403 forbidden`；非 `admin` 传入 `scope: 'always'` 仍降级为 `'once'`，普通非凭据审批保持 `approvals` 单次批准。`approvalView`/`ticketView` 输出 `adminOnly: isCredentialApproval(a)`；`approvalNeedsClient` 对凭据审批恒为 `true`，外部聊天渠道不可一键放行。
  - `credentialRequestViewFor` 对所有新旧 `status === 'submitted'` 统一输出 `accountPreset: null`、`resolvedSummary: '已安全保存'`、`canSubmit: false`（`admin` 与非 `admin` 一致）；非 `admin` 的 `cancelled`/`expired` 归一化 `'已取消'`/`'已过期'` 并清 `decidedBy`。`enrichMessage`、`ticketViewFor` 与 `GET /v1/state` 对非 `admin` 配对设备返回脱敏 `CredentialRequestView`（不含秘密值与 `secretRef`），`canSubmit` 仅 `admin` 且 `pending` 为真；`exportAll()` 仅导出无密凭据元数据，剥离 `secretRef`/MCP 敏感值，并对旧 `submitted` 请求归一化摘要与 `account_preset: null`。
- **卡片提交热生效、零明文唤醒与外部 IM 渠道隔离**：
  - `POST /v1/credential-requests/:id/submit` 落密成功后：对已启用的 `source` 以 `'••••••'` 掩码重存重启热生效（未启用不误启动），对 `plugin` 以掩码重存触发沙箱 `updateSettings` 与 `onChange`，对 `mcp` 调用 `activateMcpSecret` 写掩码并 `mcp.sync()`（热重载异常日志必须经 `scrubSecrets` 脱敏）。
  - `vault.onRequestResolved` 仅向未结束工单的 Worker 会话注入零明文 `<credential_ready request_id="..." credential_id="..." grant="..." secret_readable="false" />`（或 `<credential_cancelled />`）。
  - 外部 IM 聊天渠道（Telegram/飞书/Slack/Discord/企微/钉钉）产生 `crq_*` 时，`vault.onRequestCreated` 仅通过 `sources.send` 发送回客户端安全卡片填写的引导文案，严禁接收聊天文本回填密钥。
- **MCP 明文平滑迁移与完整 `origin` 防跨源带头**：
  - 启动期在 `McpManager` 读取配置前执行 `migrateMcpSecrets(store, secrets)`，幂等将 `kv['settings:mcp']` 中非纯 `${VAR}` 占位符的敏感 `env`/`headers` 迁入 `SecretStore`（`mcp:<server>:<env|header>:<key>`）并改写 KV 为 `'••••••'`。
  - `PUT /v1/settings/mcp`（`saveMcpServers`）收到 `'••••••'` 时保留原密钥；若为 HTTP MCP 的敏感 `header`，强制核验旧/新配置均为 `http` 且完整 `origin`（协议 + 主机 + 端口）相等，删除/改名服务或删除键时同步清理不再引用的 `SecretStore` 槽位。

### 4. Validation & Error Matrix
- 非 `admin` 设备请求 `/v1/credentials*` 或 `/v1/credential-requests/:id/{submit,cancel}` → HTTP `403 { error: { code: 'insufficient_scope' } }`。
- 重复提交或对已取消/已过期 `crq_*` 调用 `/submit` 或 `/cancel` → `DomainError('conflict')` → HTTP `409`。
- 提交时 `source` / `plugin` / `mcp` 目标服务或密钥字段已不存在 → `DomainError('missing')` → HTTP `404`（零 `SecretStore` 写入）。
- HTTP MCP 修改协议（`https -> http`）、端口、主机名或由 `stdio -> http` 时仍复用 `'••••••'` 掩码敏感头 → `DomainError('invalid')` → HTTP `400`。

### 5. Good/Base/Bad Cases
- Good: 管理员设备提交 `source` 凭据卡后来源热重启生效，等待中的 Worker 收到零明文 `<credential_ready />` 续跑；手机只读设备同步看到卡片状态更新且全程 `canSubmit: false`。
- Base: 旧库 `kv['settings:mcp']` 含明文 `Authorization: Bearer xxx` 与 `${HOME}`，启动后明文迁入 `SecretStore` 且 KV 变为 `'••••••'`，`${HOME}` 原样保留；同源改路径（`/mcp -> /v2`）允许保留掩码头。
- Bad: 向非 `admin` 放开 `/v1/credential-requests/:id/submit`；仅比较 `hostname` 而放过 `https -> http` 或跨端口复用掩码 `Authorization` 头；或在外部 IM 渠道引导用户在聊天框直接回复密码。

### 6. Tests Required
- `apps/daemon/src/{app.test.ts,auth-service.test.ts}`：断言 `/v1/credentials*` 与 `/v1/credential-requests*` 非 `admin` 403、非 `admin` 消息/工单视图 `canSubmit: false`、`source`/`plugin`/`mcp` 热生效与目标删除 `404` 零落密、MCP 启动迁移与完整 `origin` 变更 `400` 拦截、`exportAll()` 零秘密/零 `secretRef`。
- `apps/daemon/src/clients.test.ts`：断言 `@nuonuo/client` 凭据 DTO 与方法前向兼容且零后端包依赖。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：仅校验 HTTP MCP 的 hostname 相等，放过 https -> http 降级或端口变更复用掩码认证头
if (new URL(prev.url).hostname !== new URL(server.url).hostname) throw new DomainError('invalid', '域名变更')
// 错误 2：在唤醒 Worker 的事件或热重载失败日志中拼入用户刚提交的 input.secret
agents.push(row.sessionId, { type: 'note', text: `secret=${input.secret}` })
```
#### Correct
```ts
// 正确 1：完整校验旧/新配置均为 HTTP 且 origin（协议+主机+端口）严格一致
const nextOrigin = originOf(server.url)
const prevOrigin = prev && prev.transport === 'http' ? originOf(prev.url) : ''
if (!nextOrigin || !prevOrigin || prevOrigin !== nextOrigin) throw new DomainError('invalid', '修改地址来源后必须重新填写请求头')
// 正确 2：仅向 Worker 推送零明文 ID 与授权范围，且错误日志强制经 scrubSecrets 擦除
const text = `<credential_ready request_id="${row.id}"${row.credentialId ? ` credential_id="${row.credentialId}"` : ''}${row.grantScope ? ` grant="${row.grantScope}"` : ''} />`
```


## Scenario: Credential Approval Admin Gate & Read-Time Surface/Export Projection (R1)

### 1. Scope / Trigger
- Trigger: 修改 `apps/daemon/src/{app.ts,views.ts,data.ts,channel-approvals.ts,runtime.ts,settings-tools.ts}` 中 `/v1/approvals/:id` 权限、消息/工单/SSE/transcript/exportAll 投影或凭据请求视图时触发。

### 2. Signatures
- `isCredentialApproval(approval): boolean` / `isCredentialExceptionApproval(approval): boolean`（`@nuonuo/core`）
- `POST /v1/approvals/:id` → `{ approval }` / `403 forbidden`
- `approvalView(a, isAdmin)` / `ticketView(...)` / `transcript(agents, sessionId, opts?)` / `reportsOf(store, ticketId)`
- `exportAll(store, extra): Record<string, unknown>`

### 3. Contracts
- **凭据审批管理员门禁**：`POST /v1/approvals/:id` 在 `decide` 前校验 `existing && isCredentialApproval(existing) && !hasScope(principal.scopes, 'admin')` → `HttpError(403, 'forbidden', '凭据使用与例外代用审批仅限管理员设备操作')`；非 `admin` 即使传 `scope: 'once'` 也被拒。普通 `shell`/`mcp`/`localapp`/`calendar` 审批保持 `['approvals']` 单次批准。`approvalView` 与 `ticketView` 返回 `adminOnly`；`channel-approvals.ts` 的 `approvalNeedsClient` 对 `isCredentialApproval` 恒返回 `true`。
- **HTTP/SSE 消息投影**：`enrichMessage` 对 `meta.surface` 与 legacy `meta.card` 调用 `projectSurfaceForRead(surface, 'ui')`，覆盖 `GET /v1/conversations/:id/messages`、`GET /v1/messages/:id`、`POST /v1/conversations/:id/messages`、`POST /v1/messages/:id/edit` 与 `EventHub` SSE `message.created`/`message.updated` 帧；`nextMeta` 同步替换投影后的 surface。
- **工单/报告/transcript 投影**：`ticketView` 对 `attention.surface`、`latestReport.humanAction.surface` 投影，`reportsOf` 对 `reports.human_action.surface` 投影；`transcript` 对 `kind === 'input'` 与文本事件调用 `sanitizeTriggerForRead`；`GET /v1/activity` 对 `<surface_action>` 文本净化。
- **`exportAll` 读时脱敏**：不修改 SQLite；导出时对 `messages.meta.surface`、`tickets.attention.surface`、`tickets.latest_report.humanAction.surface`、`reports.human_action.surface` 调用 `projectSurfaceForRead(..., 'export')`；`credential_requests` 中 `status === 'submitted'` 的行输出 `resolved_summary: '已安全保存'`、`account_preset: null`。
- **设置工具不可读声明**：`get_my_settings` 的 `credentials` 项含 `secretReadable: false`、`secretAccess: 'host_only'`，不含 `secret`/`secretRef`/`secretHint`。

### 4. Validation & Error Matrix
- 非 `admin`（仅 `['approvals']` 或 `['chat','approvals']`）批准凭据使用/外部写/一次性例外 → `403 forbidden`；批准普通非凭据审批 → `200`。
- 管理员批准一次性例外传 `scope: 'always'` → 仅生效一次，`standing_grants`/`grants` 零新增。
- 旧 `submitted` 凭据请求在消息/工单/`/v1/state`/`exportAll` 中均输出固定 `已安全保存` 与 `accountPreset: null`。
- 历史敏感 Surface/触发器在 HTTP/SSE/transcript/activity/exportAll 中不出现秘密值，保留 `@username` 等非秘密元数据；异常结构经 `projectSurfaceForRead` fail-closed。

### 5. Good/Base/Bad Cases
- Good: 仅持 `approvals` 的手机无法批准凭据使用/例外审批（403），仍可批准普通 `mcp` 审批；管理员批准例外后无长期授权；历史敏感卡在消息、工单、SSE、导出中均脱敏。
- Base: 旧 `submitted` `crq_*` 摘要含 `••••9999`，消息/工单/导出均只显示 `已安全保存`；`exportAll` 中 `messages.meta` 保留 `alice` 但 `@apiKey` 为 `[REDACTED]`。
- Bad: 仅靠 `v1-rbac.ts` 的通用 `approvals` 作用域允许非管理员批准凭据审批；`EventHub` 直接透传原始 `meta.surface`；`exportAll` 原样导出历史敏感字段或旧凭据摘要。

### 6. Tests Required
- `apps/daemon/src/app.test.ts`：断言 `['approvals']` 设备对凭据/例外审批 `403`、普通审批 `200`、管理员例外审批无长期授权；HTTP 消息/工单/SSE/transcript/`exportAll` 零秘密且保留用户名；旧 `submitted` 请求摘要归一化；`channel-approvals` 凭据审批 `approvalNeedsClient === true`。
- `apps/daemon/src/settings-tools.test.ts`：断言 `get_my_settings` 凭据项 `secretReadable: false`/`secretAccess: 'host_only'` 且无秘密字段。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：只按通用 approvals 作用域放行凭据审批
api.post('/approvals/:id', async c => c.json({ approval: rt.reviewer.decide(id, approve, note, scope) }))
// 错误 2：SSE/导出直接透传原始 meta.surface
return { ...e, message: enrichMessage(m) }
```
#### Correct
```ts
// 正确 1：凭据/例外审批在 decide 前强制 admin
const existing = rt.reviewer.get(id)
if (existing && isCredentialApproval(existing) && !isAdminOf(c)) throw new HttpError(403, 'forbidden', '凭据使用与例外代用审批仅限管理员设备操作')
// 正确 2：HTTP/SSE/导出统一读时投影
const surface = rawSurface ? projectSurfaceForRead(rawSurface, 'ui') : undefined
```
