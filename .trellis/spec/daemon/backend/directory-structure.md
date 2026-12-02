# `@nuonuo/daemon` 目录结构与构建

## 源码布局（`apps/daemon/src/`，共 25 个生产模块 + 13 个测试文件）

| 分组 | 文件 | 核心职责 |
| --- | --- | --- |
| **入口与装配** | `cli.ts` | `commander` CLI（`start/stop/restart/config/status/doctor/pair/auth/devices/sessions/channel/update/service`），经回环 + `local-admin.key` 管理运行中守护进程 |
| | `server.ts` | `startDaemon`：启动 Hono `@hono/node-server`、定时检查、优雅停机（abort `closing` 信号断开 SSE + 1.5s 连接兜底关闭） |
| | `runtime.ts` | Composition Root：创建 `<home>/{work,blobs,memory,plugins,logs}`、`daemon.json` 单实例锁、装配全部 `@nuonuo/*` 服务与 `BUILT_IN_PLUGINS`、定时任务（watchdog 60s / upkeep 1h / ideas 15m） |
| | `config.ts` / `legacy.ts` | 配置优先级 `flag > env > file > default`（`DEFAULT_PORT = 7420`, `DEFAULT_HOST = '127.0.0.1'`, **`web: false` 默认 Headless**）；`0600` `.env` 加载；旧 `SUPER_ASSISTANT_*` / `~/.super-assistant` 迁移兼容 |
| **认证与授权** | `auth-service.ts` | Protocol 2.0 认证内核：`AuthService`、`AuthError`、配对码、scrypt 密码、`nna_`/`nnr_` 令牌、重放检测、15s 宽限期、30s `nnrt_` 资源票据 |
| | `auth.ts` | Hono 安全中间件：`v1Cors`、`webUiGate`、`authenticateRequest`、`requireAuth`、`assertScope`、`clientIp`、`isLoopbackSocket`、`loadLocalAdminKey` |
| | `auth-routes.ts` | 挂载 `/v1/auth/*`、`/v1/devices/*`、`/v1/sessions/*` |
| | `passkey.ts` | WebAuthn Passkey 注册/登录（`@simplewebauthn/server` v14 + `auth_passkeys`） |
| | `v1-rbac.ts` | 默认拒绝 RBAC 矩阵：`requiredScopeFor`、`allowsResourceTicket`、`eventAllowedForScopes` |
| **HTTP、SSE 与视图** | `app.ts` | Hono 主应用：`onError`、`/v1/*` 全部业务路由、`/v1/events` SSE、`/plugin-window/:id/:nonce/*`、`/plugin/:id/*`、可选 `--web` 静态托管、`X-HTTP-Method-Override: PATCH` |
| | `events.ts` | `EventMapper`：将 `BusEvent` 映射为 SSE `ClientEvent`（过滤子代理与未完成流式气泡，补齐 `act_<callId>` 路由动作运行态） |
| | `conversations.ts` / `uploads.ts` / `views.ts` / `activity-runs.ts` | 对话 CRUD 与自动命名、50 MB 附件落盘、工单视图格式化、Router 动作虚拟运行记录 |
| **协作、通知与运维** | `channel-approvals.ts` / `notices.ts` | 渠道来源审批双向转发、多槽位通知与免打扰（审批穿透免打扰） |
| | `data.ts` / `search.ts` / `settings-tools.ts` | 隐私保留与导出（绝不导出密钥库）、⌘K 全文搜索、Router 设置工具与 `client-prefs` 同步 |
| | `doctor.ts` / `service.ts` / `shell-env.ts` / `update.ts` | 环境体检、launchd/systemd 安装、macOS GUI PATH 补全、GitHub Release 检查与自更新 |

## 打包约定（`apps/daemon/tsdown.config.ts`）

- 将 `src/cli.ts` 打包为 `dist/cli.mjs`（ESM, Node 22），内联全部 `@nuonuo/*` 工作区包（`noExternal: [/^@nuonuo\//]`），保留第三方 npm 包为外部依赖。
- `build:done` 钩子拷贝 `apps/web/dist` → `dist/web`，并拷贝 `packages/sources/src/{plugin-runner.mjs,channel.mjs,auth.mjs}` → `dist/`，确保打包版与开发版插件沙箱行为一致。
