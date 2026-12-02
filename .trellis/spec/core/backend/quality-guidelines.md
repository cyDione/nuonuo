# `@nuonuo/core` 质量与验证规范

## 依赖与错误约定

- 内部仅依赖 `@nuonuo/db`、`@nuonuo/models`、`@nuonuo/agent-runtime`（由 `apps/daemon/src/harness.test.ts` 守卫）。
- 领域状态冲突/缺失/非法统一抛 `DomainError(code, message)`（`engine.ts`），由 `apps/daemon/src/app.ts` 映射为 `404`/`409`/`400`。
- 生成式卡片校验失败抛 `SurfaceValidationError`；结构化输出失败抛 `StructuredCallError`；macOS 权限缺失抛 `MacPermissionError`。
- 日志仅在极少数非致命降级路径使用带模块前缀的 `console.warn` / `console.error`（如 `[watchdog]`、`[memory]`、`[memory.distill]`、`[ideas]`），绝不输出密钥。

## 必须同步的跨端契约

- 修改 `packages/core/src/agents.ts` 的 `OpenLink` 路由或描述时，必须与 `apps/web/src/route.ts` 的 `SETTINGS_TABS` 一致（`harness.test.ts` 守卫）。
- 修改 `packages/core/src/feed.ts` 的 `FEED_ICONS` 或 `packages/core/src/access.ts` 的 `LOCAL_APPS` 时，必须同步 `apps/web/src/api.ts`（`web-types.test.ts` 守卫）。
- 修改 `ROUTER_PROMPT` / `WORKER_PROMPT` 或核心工具名时，确保 `harness.test.ts` 的“Prompt 与注册工具双向一致”断言通过。

## 测试与评测命令

- 单元测试：`pnpm test packages/core/src/`（19 个测试文件覆盖所有子域，复用 `openStore(':memory:')` 与 `@nuonuo/agent-runtime/src/testing`）。
- 离线评测：**修改 `prompts.ts`、`voice.ts` 或路由/设置决策规则后必跑 `pnpm eval`**（默认零 token 离线回归；可选 `NUONUO_EVAL_LIVE=1 pnpm eval`）。
- 提交前全量验证：`pnpm check`。
