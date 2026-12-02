# `@nuonuo/sources` 渠道协议与鉴权层规范

## 1. `SourceRegistry` 配置与密钥隔离（`packages/sources/src/registry.ts`）

- 普通配置项存 SQLite KV `source:<id>`；`FieldSpec.type === 'secret'` 的字段**强制存入 `SecretStore`**（key：`source:<id>:<key>`，运行时 OAuth refresh token 存 `source:<id>:runtime:<name>`），对外返回时统一掩码为 `SECRET_SET`（`'••••••'`）。
- 出站回复经 `Effects` 的 `'reply'` 队列投递（并发 2、指数退避 5s..300s），避免渠道瞬断丢消息。
- **第三方来源访问收口（`outsiderContext`）**：
  - 第三方插件来源严禁触碰 `ctx.store`；`ctx.engine` 经 `Proxy` 仅开放 `receive`、`followed`、`follow`、`threadClosed`、`mainConversation`、`conversationOfThread`。
  - 强校验 `trigger.source === id` 且 `threadId` 必须以 `<id>:` 开头，否则直接抛错。

## 2. 聊天渠道公共壳（`packages/sources/src/channel.mjs`）

- **保持零外部 import 纯 JS**：该文件既在宿主运行，也直接被沙箱子进程加载，**禁止引入 TypeScript 语法或第三方 npm 包**（Zod 通过 `makeDefineChannel(z)` 注入）。
- 所有聊天渠道自动获得统一行为：
  - 注入 `allowed`、`approvals` 以及（`proactive: true` 时）`notices` 配置项。
  - 自动处理 `/start`、`/new`（递增 `<source>:<chat>[:<topic>]:<epoch>` 中的 `epoch` 开启新线程）、ID/`@username` 白名单匹配、群聊 @/回复触发、长文本自动分段、Markdown 降级纯文本（`plainText`）、审批按钮或文本回复（`同意`/`拒绝`/`1`/`2`）、`runSocket` 指数重连（2s..60s）与 `homeThread()`。
- **渠道错误语义（`ChannelError`）**：
  - `gone: true` → 永久会话消失，不重试；
  - `fatal: true` → 配置/凭据致命错误，直接更新来源健康状态；
  - 普通 `status` 错误 → 交由队列或重连退避。

## 3. 共享鉴权层（`packages/sources/src/auth.mjs`）

- **仅允许依赖 `node:crypto`**，保持纯 JS 沙箱可用。
- `oauth(spec)`：支持 `flow: 'code'`（S256 PKCE + `/plugin/<id>/oauth/callback`）与 `flow: 'device'` 轮询；仅把 `refresh_token`/`token` 写入 `ctx.secret`，短效 `access_token` 仅驻留内存。
- `appToken(fetchToken, { marginSeconds = 300 })`：单飞租户 Token 缓存（如飞书、钉钉），并发刷新复用同一 Promise，提供 `.reset()` 应对 401 强制刷新。

## 4. 内置来源（`github.ts`, `routines.ts`）

- `githubKind`：通过 `oauth({ flow: 'device' })` 或本地 `GITHUB_TOKEN`/`GH_TOKEN`/`gh auth token` 鉴权，轮询 Issue/PR 评论与跟踪 PR 评审/Checks，向 Worker 注入 `github_follow` 工具与 `GH_TOKEN`/`GIT_CONFIG_*`。
- `routinesKind`（`id: 'cron'`, `defaultEnabled: true`）：每 20s 轮询（含 12h 休眠补触发 `CATCH_UP_MS`），把定时触发推入 WebChat 主线程，并向 Router 暴露 `schedule_routine`/`list_routines`/`update_routine`。
