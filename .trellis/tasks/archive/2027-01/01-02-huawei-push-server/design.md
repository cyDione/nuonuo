# Huawei Push 服务端技术设计

## 1. 边界与装配

新增独立 Push domain/service，放在 daemon 组合根装配。HTTP 路由只负责鉴权、Zod 解析、调用服务和统一错误映射。服务不得让 Router 或 Worker 获得华为私钥、projectId、JWT 或明文 Token。

推荐职责：

- `packages/db`：Push 注册表、发送回执/幂等记录和必要索引，schema 与末尾 migration 同步。
- `packages/models` 或 daemon service：配置读取、HMAC/AES 密码学、PS256 JWT、内存 Token 缓存和 Huawei HTTP client。优先复用现有 `SecretStore`，避免把秘密放在 SQLite/KV。
- `apps/daemon`：hello feature gate、设备注册/撤销路由、auth/device 生命周期钩子、发送入口和错误脱敏。

## 2. 数据模型

Push 注册记录至少包含：稳定 ID、deviceId、provider、platform、bundleName、environment、tokenDigest、tokenCiphertext、tokenNonce、tokenTag、createdAt、updatedAt、revokedAt。`tokenDigest` 以 pepper HMAC 计算并建唯一索引。明文 Token 只在注册校验、加密、发送解密的短生命周期内存在。

发送记录至少包含：业务幂等键、deviceId、provider、code、requestId、脱敏原因键、状态、attempt、testMessage、createdAt、updatedAt。以业务幂等键建立唯一约束，并为 `requestId` 与 `(deviceId, createdAt)` 建立查询索引，支持按 `requestId` / `idempotencyKey` 查询送达状态；重复投递复用已有状态或安全返回。

所有跨表注册/迁移/撤销动作使用 `store.atomic`。外部 HTTP 发送、Bus 事件和 Effects 调度使用 `afterCommit` 或 Effects outbox。

## 3. 配置和能力门控

定义占位环境变量或现有配置入口，至少覆盖：Huawei service account JSON/字段、projectId、push token pepper、push token AES key、bundle allowlist、Huawei endpoint。配置加载时校验 AES key 为 32 字节，缺项或私钥不可解析即 `ready=false`。`hello.features` 只由 `ready` 结果决定，不按版本号猜测。

## 4. 路由与安全

- PUT `/v1/devices/:deviceId/push` 使用现有认证，比较 `principal.deviceId` 与 path `deviceId`，非本人返回 403。
- DELETE `/v1/devices/:deviceId/push` 允许本人或 `admin`，目标不存在也返回幂等成功。
- GET `/v1/devices/:deviceId/push/deliveries`（支持 `?requestId=` / `?idempotencyKey=` / `?limit=`）允许本人或 `admin` 查询脱敏后的送达状态与 `requestId`；另提供 `admin` 级 `GET /v1/push/deliveries`（支持 `?requestId=` / `?idempotencyKey=` / `?deviceId=` / `?limit=`）便于 T2/T3 直接按 `requestId` 核对送达状态（仅返回 `id/idempotencyKey/deviceId/provider/status/code/requestId/reasonKey/attempt/testMessage/createdAt/updatedAt`，绝不含 Token 或 `illegalTokens` 原文）。
- POST `/v1/devices/:deviceId/push/test` 允许本人或 `admin` 触发可重复、幂等的测试推送：传入相同 `idempotencyKey` 时幂等返回既有投递记录且不重复请求华为；省略或传入新 `idempotencyKey` 时生成新投递记录并触发下发（`clickAction` 仍强制 `{ actionType: 0 }`，严禁 `PUSH_TEST_PERMISSIONS`）。未就绪返 `409 push_not_configured`，未注册活跃 Token 返 `404 push_not_registered`。
- `v1-rbac.ts` 对 `/devices/:deviceId/push` 及其子路径返回 `null`（已认证会话放行至路由层做本人/`admin` 精细鉴权），其余 `/devices*` 保持 `admin`。
- Token 校验和错误构造不得把原始输入拼入 message。日志统一走已存在的脱敏边界。
- logout、设备删除、refresh replay 家族吊销完成状态变更时，在同一服务调用链中撤销对应设备 Push，不在事务内发网络请求。

## 5. Huawei V3 client

两段式华为官方鉴权与下发：
1. 用 Node `crypto` 生成 PS256（`SHA256withRSA/PSS`）JWT 断言，显式设置 `alg=PS256`、`kid`、`typ`，payload 的 `iss/aud/iat/exp` 固定（`aud=https://oauth-login.cloud.huawei.com/oauth2/v3/token`，`exp - iat <= 3600`），内存缓存并在剩余不足 300 秒时刷新。
2. 用 JWT 断言向 `POST https://oauth-login.cloud.huawei.com/oauth2/v3/token`（`application/x-www-form-urlencoded`，`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion={jwt}`）换取 OAuth `access_token`，仅内存缓存并按 `expires_in` 提前 300 秒刷新；`messages:send` 遇到 `401` 时清空缓存并单次重换重试。
3. 向 `POST https://push-api.cloud.huawei.com/v3/{projectId}/messages:send` 发送通知，携带 `Authorization: Bearer {access_token}` 与 `push-type: 0`。HTTP client 对响应先解析为安全结构，只提取 `code`、`requestId` 和脱敏 `reasonKey`。任何 `msg`/`illegalTokens` 内容都先做 Token 值剥离或映射原因键，禁止原文流入日志、错误和数据库。

生产与测试发送器只接受安全通知 DTO，禁止把任意路由、审批决定、URI 或 `PUSH_TEST_PERMISSIONS` 调试 action 从调用方透传。构建 payload 时固定 `actionType=0`（生产默认 `testMessage=false`，测试触发接口可选 `testMessage=true|false`），并对 title/body 做敏感信息过滤。

## 6. 重试与幂等

用 Effects 或现有异步队列承载发送，key 为业务事件幂等键。瞬态失败只允许三次，延迟序列 `[1000, 5000, 30000]`，永久失败和 Token 失效不重试。每次执行先检查幂等记录与注册 revoked 状态。失效回执在原子事务内标记 revoked，之后的重试直接跳过。

## 7. 兼容和回滚

旧服务端配置未就绪时不改变现有 hello/auth 行为。新 migration 向后兼容已有数据库。若 Huawei 外部链路异常，feature gate 可关闭并保留注册数据，不向客户端伪造可用能力。回滚代码时保留已追加 migration 的可读性，禁止删除或改写已发布 SQL。

## 8. 测试设计

- crypto/config 单测：HMAC 不可逆索引、AES-GCM round trip、随机 nonce、配置缺项 gate。
- HTTP 集成：PUT/DELETE 的 401/403/400/200、响应无 Token、跨设备拒绝、admin 撤销、重复 DELETE。
- lifecycle：logout、设备撤销、refresh replay 级联停用。
- Huawei client：PS256 header/payload、缓存提前刷新、V3 headers/url/payload、敏感字段阻断。
- receipt/retry：Token 回显剥离、失效回执撤销、有限退避和幂等去重。
- migration：旧库升级、空库到最新版本、schema 读写。
