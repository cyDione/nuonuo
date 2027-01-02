# 实现 Huawei Push 服务端能力

## Goal

按 `nuonuo-harmony` AC9/R8 服务端契约落地 Huawei Push 能力协商、设备 Token 安全注册与撤销、会话/设备级联停用、华为 V3 下发、回执脱敏和有限幂等重试，供自部署 Nuonuo 服务端与鸿蒙客户端联调。

## Requirements

### 能力协商

- `GET /v1/hello` 仅在华为服务账号（`project_id`、`key_id`、`sub_account`、`private_key`）、Push Token HMAC pepper、AES-256-GCM 密钥和服务端下发链路全部就绪时声明 `push.huawei.v1`。
- 任一配置或链路未就绪时不得声明该 feature，旧客户端保持零 Push 请求。
- 真实密钥、`projectId`、JWT、Push Token 不得写入仓库、日志、客户端包体或数据库明文字段。

### 设备注册与撤销

- `PUT /v1/devices/:deviceId/push` 必须 Bearer 认证且仅允许 `deviceId === session.deviceId` 的有效、未吊销设备写入。
- 校验 `provider=huawei`、`platform=harmonyos`、Token 长度 32..512、白名单 `bundleName`（至少 `com.nuonuo.DioneStudio`）、`environment=production|debug`。
- Token 以 HMAC-SHA256(pepper) 建唯一索引，原文用随机 nonce 的 AES-256-GCM 加密存储，响应和错误 message 不回显 Token 或摘要。
- 同一 Token 迁移到新设备时，在同一事务内原子撤销旧绑定。同一设备重复 PUT 保持幂等并刷新时间，Token 变化覆盖旧密文并清除失效状态。
- `DELETE /v1/devices/:deviceId/push` 允许设备本人或 admin，幂等标记 `revoked_at`，不再参与投递。

### 级联停用

- 设备无活跃会话后的 logout、设备删除、Refresh Token 重放导致的会话族吊销、华为 Token 失效回执，都必须立即停用对应 Push 注册。

### 华为 V3 下发

- 服务账号 JWT 使用 PS256，`aud=https://oauth-login.cloud.huawei.com/oauth2/v3/token`，`exp-iat<=3600s`，内存缓存并提前 300 秒刷新。
- 必须先使用上述 PS256 JWT 断言请求 `POST https://oauth-login.cloud.huawei.com/oauth2/v3/token`（`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`）换取 `access_token`（仅内存缓存，按 `expires_in` 提前 300 秒刷新，`401` 时单次重换重试），再携带 `Authorization: Bearer {access_token}` 调用 `POST https://push-api.cloud.huawei.com/v3/{projectId}/messages:send`，带 `push-type: 0`。
- 生产消息与服务端测试消息均固定使用 `clickAction.actionType=0`，严禁使用 `PUSH_TEST_PERMISSIONS` 或透传任意 URI/路由/审批决定。title/body 不得包含凭据、Token、审批私密明文等敏感数据。

### 回执、可查询送达状态、测试触发与重试

- 记录并持久化可查询的 `code`、脱敏后的原因键（`reasonKey`）、`requestId`、业务幂等键（`idempotencyKey`）、设备、时间、重试次数与 `pending/accepted/failed/invalidated` 送达状态。
- 提供受认证保护的回执/送达状态查询接口（`GET /v1/devices/:deviceId/push/deliveries`，支持 `?requestId=`、`?idempotencyKey=`、`?limit=`，仅设备本人或 `admin` 可读；同时可提供 `admin` 全局查询 `GET /v1/push/deliveries?requestId=...`，严禁返回或落盘明文 Token/摘要/`illegalTokens` 原文）以及可重复、幂等的测试消息触发能力（`POST /v1/devices/:deviceId/push/test`，仅本人或 `admin`，支持传入 `idempotencyKey` 幂等去重并返回对应 `requestId` 供 T2/T3 核对、传新键或缺省键可重复触发，T2/T3 与生产 `clickAction` 均固定 `actionType=0` 且禁 `PUSH_TEST_PERMISSIONS`）。
- 华为 80100000/80300007 等可能回显 Token 的响应必须先解析、剥离原文后再日志和落库，命中失效类错误立即撤销注册。
- 仅网络超时、502/503、81000001/80300029 等瞬态失败按 1s/5s/30s 最多三次退避，所有任务必须有业务幂等键，禁止无限重发。

## Constraints

- 遵守 `apps/daemon`、`packages/db` 的分层依赖与现有认证/错误信封。
- 数据库改动必须追加向后兼容 migration，不修改已发布 migration。
- 服务端配置只走环境变量或现有安全存储，占位符样例不得包含真实值。
- 生产代码由 Worker 实施，TaskLead 负责派工、验收和收尾，Main 不直接修改生产代码。

## Acceptance Criteria

- AC1：未配置任一 Huawei 依赖时 `/v1/hello.features` 不含 `push.huawei.v1`，完整配置且链路就绪时才出现。
- AC2：注册接口覆盖认证、设备归属、字段白名单、长度和 bundle/environment 校验，错误 message 不含 Token。
- AC3：数据库仅存 HMAC 索引和 AES-256-GCM 密文，重复注册幂等，跨设备同 Token 在单事务内撤销旧绑定。
- AC4：撤销接口支持本人/admin、幂等并记录停用时间，logout、设备删除、refresh replay 能级联停用。
- AC5：Huawei 鉴权与下发单测证明：先用 `alg=PS256` JWT（校核 `aud`、有效期上限与提前 300 秒刷新）调 `oauth-login.cloud.huawei.com/oauth2/v3/token` 换取并内存缓存 `access_token`，再调用 V3 `push-api.cloud.huawei.com/v3/{projectId}/messages:send` 且携带 `Authorization: Bearer {access_token}` 与 `push-type: 0`。
- AC6：生产与服务端测试触发 payload 均固定 `clickAction.actionType=0`，严禁 `PUSH_TEST_PERMISSIONS`、调试 action 和敏感明文；提供可重复、幂等的测试消息触发入口（相同 `idempotencyKey` 去重不重发，新键可重复触发）。
- AC7：回执先脱敏再记录，保留可查询的 `requestId` 与送达状态（本人/admin 可查），失效码立即停用 Token，瞬态错误最多按 1s/5s/30s 三次重试且幂等键去重。
- AC8：补齐 daemon/db 单元与 HTTP 集成测试，`pnpm check`、定向测试和 `git diff --check` 通过。
- AC9：鸿蒙端已确认无需契约变更。服务端接受 Debug 包的 `environment=debug` 与 `bundleName=com.nuonuo.DioneStudio`，并按客户端白名单返回注册响应。
- AC10：联调阻塞项明确记录为真实 Huawei 服务账号、Push 加密配置和真机投递验证，禁止用仓库占位符冒充完成。

## Cross-platform coordination

- 鸿蒙端在 `applyHello`、前台恢复和 SSE 重连时按 feature 注册，登出前尽力 DELETE。客户端要求 `PUT` 响应含 `ok=true` 且 `registered=true`，服务端完全兼容既定请求字段与响应白名单，无需修改跨端协议字段/认证/推送 action（零反向破坏）。
- 跨端交接监控会话：`ae5d67ac-6f84-4fd3-a6e3-2f0b82bc694a`（服务端实施与独立复核完成后由 Main 汇总回报）。
- 联调验收顺序：未配置 feature 门控 → 配置后一次 PUT 且响应无 Token → V3 测试投递 → Token 轮换幂等 → logout DELETE 后停止投递 → 模拟失效回执并确认脱敏与撤销。
