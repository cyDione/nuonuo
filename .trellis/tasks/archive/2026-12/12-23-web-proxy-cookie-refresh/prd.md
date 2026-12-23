# 修复局域网反代与同源模式下 Web 会话续期失败 v1

2026-12-23 用户反馈部署后 Web 界面约 15 分钟再次退回密码页；经生产库审计日志定位为局域网反代下 Cookie 同源校验 `403` 与前后端令牌策略不对称所致，用户已同意建项并在主会话明确回复「确认按 v1 方案实施」（覆盖 AC-01~AC-05 及 v1 工程设计）。

## 目标与背景

让通过局域网/容器反向代理（HTTPS 或域名转发）、本机直连及受限 WebView 访问 Nuonuo WebUI 的已登录会话，在超过 15 分钟 `accessToken` 有效期及刷新页面后持续稳定在线，无需反复输入密码，同时完整保留既有跨源/跨端口防盗刷与本地 CLI 隔离红线。根因与日志证据详见[调研记录](research/proxy-cookie-refresh.md)。

## 效果说明与验收标准（无视觉布局变更）

本次改动不改变页面视觉样式，效果体现在连接与续期行为上：

- **复现输入**：浏览器经局域网反向代理（如 `10.0.0.11` 上的 HTTPS/域名网关转发至 `10.0.0.49:7420`）密码登录 WebUI，保持页面打开超过 15 分钟或按 F5 刷新页面。
- **修复前结果**：登录成功，但约第 13 分钟自动续期（或 F5 刷新）时 `POST /v1/auth/refresh` 返回 `403 origin_mismatch`，前端因未保留备用 `refreshToken` 立即退回输入密码页。
- **修复后预期**：第 13 分钟自动续期与 F5 页面刷新均返回 `200 OK`（`auth_sessions.access_version` 递增并记录 `token_refreshed`）；即便代理剥离转发头或拦截 Cookie，也会自动降级使用 `sessionStorage` 刷新令牌续期，不断线、不丢草稿。

- [x] **AC-01 局域网/容器反代同源 Cookie 正常续期与刷新**：通过私网/局域网/Docker 网桥反向代理（如 `10.0.0.x`、`192.168.x.x`、`172.16-31.x.x`、`100.64.x.x`）同源访问 WebUI 时，登录、第 13 分钟主动续期、401 被动续期及 F5 页面刷新均能正常使用 `HttpOnly` `nuonuo_refresh` Cookie 轮换，HTTPS 反代下自动附带 `Secure` 属性。
- [x] **AC-02 登录与续期对称握手及无损降级回退**：登录与刷新响应显式返回 `cookieSet: boolean`（服务端仅在同源可信时种 Cookie）。若代理/WebView 未能建立或送达 Cookie（`cookieSet === false`，或首次 Cookie 续期返回 `403 origin_mismatch` / `401 missing_refresh` 且服务端会话未轮换），前端自动回退至 `sessionStorage`（或当页内存）携带 `refreshToken` 请求体完成续期，不退回密码页。
- [x] **AC-03 多标签单飞与防重放兼容**：同源 Cookie 正常生效时，多标签页依旧共享 Cookie 并通过 `navigator.locks` + `BroadcastChannel` 单飞同步，不会因备用令牌触发旧令牌重放吊销（`replay_detected`）；真正失效或被吊销的令牌（`invalid_refresh` / `token_reused` / `refresh_expired` / `device_revoked`）仍正常退回登录页，不做重放重试。
- [x] **AC-04 安全红线零退化**：跨端口页面（如 `:3000` 访问 `:7420`）及跨站网页（无浏览器 `Sec-Fetch-Site: same-origin` 或伪造跨站 `Origin`）依然被 `v1Cors` 与 `/v1/auth/refresh` 拒绝（`403` 且无 `Allow-Credentials`）；`x-nuonuo-local-admin` 严格限本机无代理直连；`clientIp` 防伪造限流不变；`localStorage` 零明文令牌不变。
- [x] **AC-05 可配置扩展与文档规范同步**：支持可选环境变量 `NUONUO_TRUSTED_ORIGINS`（逗号分隔）显式放行公网多层反代源；同步更新 `.trellis/spec/` 对应认证与前端网络规范，全仓 `pnpm check` 通过。

## 范围外（非目标）

- 不修改 `accessToken`（15 分钟）与 `refreshToken`（30 天）的有效期设计或数据库表结构。
- 不放宽 `local-admin.key` 的本机直连限制，不改动移动端/桌面端既有非 Cookie 认证协议。
