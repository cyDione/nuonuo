# `@nuonuo/agent-runtime` 质量与测试规范

## 依赖与日志约定

- 内部仅依赖 `@nuonuo/db`、`@nuonuo/models`（由 `apps/daemon/src/harness.test.ts` 守卫）。
- **零 `console.*`**：运行时错误通过 `session_events` `'marker'`、`Bus` `session.part` 与 `def.onTurnError` 上报；工具安全/校验失败抛出本地化中文 `Error`（由 AI SDK 捕获为 `tool-error`）。

## 测试模式（参考 `runtime.test.ts`, `reliability.test.ts`, `mcp.test.ts`, `browser.test.ts`）

- 使用 `openStore(':memory:')` + `MockLanguageModelV4`，通过 `packages/agent-runtime/src/testing.ts` 的 `streamOf`、`generateOf`、`userTexts`、`lastUserText`、`systemText` 编写脚本化多步对话与工具调用。
- `afterEach` 必须依次 `await runtime?.shutdown()` 与 `store?.close()`，防止残留定时器或句柄。
- `browser.test.ts` 起本地 `node:http` 服务，并在无可用 Chromium 时通过 `describe.skipIf(!available)` 跳过。
- `mcp.test.ts` 用 `process.execPath` 启动 `testing-mcp-server.mjs` 验证真实 stdio 协议与环境变量隔离。

## 禁止事项

- 禁止向 System Prompt 拼接每秒变化的当前时间（破坏 Prompt Cache）。
- 禁止在 `formatInbox` 成功之前标记 `session_inbox.takenAt`。
- 禁止对 `toolsRan === true` 的 `StepTimeoutError` 做自动重试。
- 禁止在工具调用与工具结果中间截断上下文压缩。
- 禁止把守护进程 `process.env` 透传给 Worker Shell 或 stdio MCP 子进程。
- 禁止跳过符号链接祖先解析直接拼接工作区路径。
