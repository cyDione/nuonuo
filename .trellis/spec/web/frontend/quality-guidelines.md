# `@nuonuo/web` 质量与测试规范

## 测试模式（Vitest `node` 环境，无 jsdom）

`vitest.config.ts` 在纯 `node` 环境下运行 `apps/web/src/**/*.test.ts`，侧重高价值的纯逻辑与协议状态机验证：
- **`apps/web/src/connection.test.ts`**：通过 stub `location`、`localStorage`、`sessionStorage`、`FakeBroadcastChannel`、`createFakeLocks` 与带真实重放吊销的 `createStrictRotatingServer` + `vi.resetModules()`，模拟两个独立浏览器标签并发启动、401 刷新、跨标签登出，并断言零重放吊销、零令牌写入 `localStorage`；同时覆盖 `live.ts` 的 `upsertConversationMessage` 与 `pendingReplyPollInterval`。
- **`apps/web/src/prefs.test.ts`**：纯逻辑测试 `matchesKey`、`keyLabel`、`comboOf`。
- **`apps/web/src/route.test.ts`**：纯逻辑测试 `parseRoute` 全部路由、历史重定向与 `SETTINGS_TABS`。

编写新逻辑时，尽量把可测的状态/路由/协议计算抽为不依赖 DOM 的纯函数或支持依赖注入的模块，以便直接纳入 Node 环境 Vitest 回归。

## 禁止事项

- 禁止引入任何 `@nuonuo/*` 依赖或导入后端 Node 模块。
- 禁止使用 `/api/*` 路径或原生 `new EventSource(...)`。
- 禁止把 `accessToken` 写入 `localStorage`/`sessionStorage`，或把长期令牌拼进图片/PDF/下载 URL。
- 禁止绕过 `refreshSession()`（单飞 + Web Locks + BroadcastChannel）直接调用 `/v1/auth/refresh`。
- 禁止把高危审批或 `mac_permission` 交给生成式 `SurfaceView`。
- 禁止给 HTML 产物预览或第三方插件窗口 iframe 加 `allow-same-origin`。
- 禁止遗漏 `tx(...)` 英文翻译或把 5 个镜像联合类型折成多行。
- 禁止修改 `vite.config.ts` 的 `base: './'` 为绝对根路径 `'/'`（会破坏 Electron `app://nuonuo/`）。

## 验证命令

- `pnpm --filter @nuonuo/web typecheck`
- `pnpm test apps/web/src/ apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts`
- `pnpm check`
