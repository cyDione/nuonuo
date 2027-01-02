# Huawei Push 服务端实施计划

## 状态与验证分级

- **当前状态**：`in_progress`（代码实施与 R0/R1 两轮源码级独立复核全部通过，**终审结论：`ACCEPT`**；按指令停在提交前，未 `commit` / `push` / `archive`）。
- **Worker 会话**：`db8727a7-7910-4ce3-9343-d4b114c92aa5`（`claude-code`，`role: "Worker"`，`worktree: false`）。
- **基线与工作区**：分支 `task/01-02-huawei-push-server`，基线提交 `39b20b1539179dc5447a613fcd654471e678bcad`（`/Users/wuchunyu/Documents/MyProjects/nuonuo`）。
- **工作树脏改动排除**：既有未暂存改动 `.trellis/config.yaml`（`session_auto_commit: false -> true`）全程未触碰、未暂存，后续提交严格排除。
- **验证分级**：**`L` 级**（数据库迁移 `v20 -> v21`、密码学与秘密隔离边界、`/v1/hello` 与 `/v1/devices/:deviceId/push*` 公开协议、认证生命周期级联停用、外部华为 OAuth PS256 + V3 推送链路及跨端鸿蒙契约兼容）。

## 阶段 1：基线与上下文

- [x] 读取 daemon/db 规范、现有 auth/device 生命周期、effects 与 SecretStore。
- [x] 确认工作树只保留既有 `.trellis/config.yaml` 脏改动，实施不得纳入提交。
- [x] 用 `task.py validate` 校验任务，配置 implement/check 上下文后执行 `task.py start`。

## 阶段 2：数据与配置

- [x] 追加第 `21` 步向后兼容 migration（`packages/db/src/migrations.ts`，`user_version = 21`），同步 `packages/db/src/schema.ts`（`push_registrations`、`push_deliveries` 及部分唯一索引 `WHERE revoked_at IS NULL`）与 `packages/db/src/effects.test.ts`（17/17 通过）。
- [x] 实现配置解析（`apps/daemon/src/push-config.ts`，强制纯 `https:` 无凭据/query/fragment 端点、校验 RSA 私钥可解析与 32B AES key）、AES-256-GCM/HMAC-SHA256 与多形态秘密剥离（`apps/daemon/src/push-crypto.ts`）；扩展 `packages/models/src/env.ts` `isSecretEnvName` 剥离全部 `^NUONUO_HUAWEI_PUSH_` 环境变量（`models.test.ts` 41/41 通过）；确认 `exportAll()` 不导出 Push 表。
- [x] 复核秘密只存于运行环境/`<home>/env`，SQLite 只存 HMAC 摘要、AES-GCM 密文和脱敏回执元数据，仓库零真实密钥/真实 `projectId`。

## 阶段 3：设备接口与生命周期

- [x] 在 `apps/daemon/src/v1-rbac.ts` 仅对 `/^\/devices\/[^/]+\/push(?:\/.*)?$/` 返回 `null`（其余 `/devices*` 与 `/push/deliveries` 保持 `admin`），并在 `apps/daemon/src/app.ts` 严格执行路由鉴权：
  - `PUT /v1/devices/:deviceId/push`（仅本人有效未吊销设备，兼容 `environment=production|debug` 与 `com.nuonuo.DioneStudio`，`pushRegisterError` 零未知键/零 Token 回显，响应严格 7 字段含 `ok: true, registered: true`）；
  - `DELETE /v1/devices/:deviceId/push`（本人或 `admin` 幂等撤销）；
  - `GET /v1/devices/:deviceId/push/deliveries`（本人或 `admin`）及 `GET /v1/push/deliveries`（`admin`）：支持 `requestId` / `idempotencyKey` / `deviceId` / `limit` 过滤，仅返 12 个脱敏白名单字段；
  - `POST /v1/devices/:deviceId/push/test`（本人或 `admin`）：支持 `idempotencyKey` 幂等去重与缺省/新键可重复触发，服务端固定安全测试文案，拒绝客户端传入 `title`/`body`/`action`/`uri`/`clickAction`。
- [x] 在 `apps/daemon/src/auth-service.ts` 与 `runtime.ts` 接入 logout/会话撤销（无剩余未过期活跃会话）、设备删除、refresh replay 会话族吊销的 `onDeviceInactive -> push.revokeForDevice` 级联停用。
- [x] 在 `/v1/hello` 接入 `rt.push.isReady()` 严格 feature gate（`push.huawei.v1`）。

## 阶段 4：Huawei V3 与发送队列

- [x] 实现 `apps/daemon/src/push-huawei.ts`：PS256（`SHA256withRSA/PSS`）JWT 断言（固定官方 `aud=https://oauth-login.cloud.huawei.com/oauth2/v3/token`，`exp - iat = 3600`，提前 300s 刷新）→ OAuth `jwt-bearer` 换 `access_token`（内存缓存、提前 300s 刷新、`401` 单次清缓存重换重试）→ V3 `POST /v3/{projectId}/messages:send`（`Bearer {access_token}` + `push-type: 0`）。
- [x] 固定生产与测试 payload `clickAction: { actionType: 0 }`、`category: 'MARKETING'`，禁止 `PUSH_TEST_PERMISSIONS`；`pushNoticeSink` 仅转发无敏通用提醒文案。
- [x] 实现回执脱敏（剥离 `illegalTokens`/原始 `msg`，`code`/`requestId`/`reasonKey` 全经秘密剥离与字符集白名单校验）、失效 Token 原子撤销注册、业务幂等键去重，以及 OAuth 与 V3 瞬态错误（网络/超时、`502/503`、`81000001`、`80300029`）经 `Effects` 按 `1s / 5s / 30s` 最多 3 次退避重试。

## 阶段 5：复核与联调准备

- [x] 首轮（R0）源码级独立复核检出 `BLOCK-1`（HTTPS/固定 `aud`）、`BLOCK-2`（`/push/test` 禁客户端自由文本 + 增强脱敏 + PUT 未知键错误零回显）、`BLOCK-3`（OAuth 瞬态重试分类 + `code`/`requestId` 白名单）。
- [x] 第二轮（R1）源码级独立复核确认 `BLOCK-1`～`BLOCK-3` 全部关闭，TaskLead 独立实跑验证全绿：
  - `pnpm test apps/daemon/src/push-core.test.ts apps/daemon/src/push-http.test.ts`：`2 files / 38 tests` 全部通过；
  - `pnpm check`：`exit 0`（11 包 `typecheck` + `75 passed | 1 skipped` 测试文件 / `877 passed | 2 skipped` 用例 + `web` 与 `daemon` 生产构建成功）；
  - `git diff --check`：`0` 告警；`task.py validate`：通过；暂存区为空，`.trellis/config.yaml` 未触碰。
- [x] 输出占位配置说明、鸿蒙端 T2/T3 联调验收清单和真实环境未完成项（AC10），确认与 `nuonuo-harmony` 零契约漂移（无需反向通知改契约）。
- [ ] 待 Main 取得用户授权后执行 Trellis 3.3 规范同步（按需）及 3.4 提交、推送与归档（严格排除 `.trellis/config.yaml`）。
