# `@nuonuo/daemon` 质量、架构护栏与测试规范

## 1. 仓库级架构护栏（必读）

`apps/daemon/src/harness.test.ts` 与 `apps/daemon/src/web-types.test.ts` 构成全仓不可绕过的 CI 守卫，改动任何工作区都要确保其全绿：

| 守卫套件 | 校验内容 | 文件 |
| --- | --- | --- |
| `web i18n coverage` | 扫描 `apps/web/src` 全部 `tx('...')` 字面量键，校验 `i18n.en.ts` 完整覆盖且 `{0}`/`{1}` 占位符集合一致 | `harness.test.ts` |
| `monorepo dependency direction` | 校验全部 11 个工作区 `package.json` 的 `@nuonuo/*` 依赖严格遵守单向 DAG（`client`/`web`/`desktop` 必须为 `[]`） | `harness.test.ts` |
| `web routes and OpenLink parity` | 校验 `apps/web/src/route.ts` `SETTINGS_TABS` 与 `packages/core/src/agents.ts` `OpenLink` 正则及描述完全一致 | `harness.test.ts` |
| `decoupled client-server architecture guardrails` | 禁止 `apps/web/src` 出现 `'/api/'` 或 `new EventSource(`；禁止 `apps/desktop/package.json` 打包 `daemon` 或 `node` | `harness.test.ts` |
| `agent tool boundaries and prompt consistency` | 真实装配 `registerAgents` 校验 Router 零 12 个执行/文件/网络工具，且核心工具与 `ROUTER_PROMPT`/`WORKER_PROMPT` 双向一致 | `harness.test.ts` |
| `web-types` 镜像校验 | 校验 `ProviderKind`/`RoleId`/`FeedIcon`/`LocalApp`/`ModelType` 与后端源码常量一致，且 `chatparts.tsx` 使用 `LocalApp` | `web-types.test.ts` |

## 2. 服务端测试模式（13 个测试文件）

- **零端口 HTTP 测试**：使用 `openStore(':memory:')` + `MemorySecrets`（或 `NUONUO_SECRETS=file`）+ `mkdtempSync` 构建 `createApp`，通过 Hono `app.request(...)` 直接发请求（`app.test.ts`、`auth-service.test.ts`、`clients.test.ts`），并在测试 IP 限流/回环校验时传入模拟 `{ incoming: { socket: { remoteAddress } } }`。
- **真实监听生命周期测试**：`server.test.ts` 绑定回环随机端口 `0`，验证启动、请求与 `started.stop()` 主动断开活跃 SSE 连接。
- 新增路由、鉴权逻辑或错误分支时，优先在对应测试文件（`app.test.ts` / `auth-service.test.ts` / `clients.test.ts`）覆盖正常路径 + 越权 `403` + 未认证 `401` + 参数非法 `400`。

## 3. 验证命令与禁止事项

- **每次改动完成必跑**：`pnpm check`（11 个工作区 `typecheck` + 全部 Vitest + `web` 与 `daemon` 生产构建）。
- 禁止为非受信任源开启 `Access-Control-Allow-Credentials: true` 或信任公网 `X-Forwarded-For`。
- 禁止在 URL Query 接受长期 `accessToken`/`refreshToken`（仅允许 `GET` + `nnrt_*` 资源票据）。
- 禁止默认开启 `--web`（保持纯 Headless 默认值）。
- 禁止将 `daemon` 运行时状态写入源码目录（开发运行态统一落 `.nuonuo-dev/` 或 `~/.nuonuo`）。
