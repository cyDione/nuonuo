# `@nuonuo/sources` 质量与测试规范

## 依赖、错误与日志约定

- 内部仅允许依赖 `@nuonuo/db`、`@nuonuo/models`（devDep）、`@nuonuo/agent-runtime`、`@nuonuo/core`（由 `apps/daemon/src/harness.test.ts` 守卫）。
- 渠道错误抛 `ChannelError(message, { status?, gone?, fatal? })`；云电脑错误抛 `ComputerError`（由 `apps/daemon/src/app.ts` 映射为 `400 code: 'computer'`）。
- 日志统一带方括号子系统前缀：`[${kind.id}]`（来源）、`[plugin ${manifest.id}]`（插件与沙箱输出，4,000 字符截断），严禁输出密钥或完整 Token。

## 测试模式

- 10 个测试文件全用内存 SQLite + 假 HTTP/WebSocket（如 `FakeGithub`）实现确定性测试。
- 真实云电脑联调用例（`computer-instabox.live.test.ts`）必须用 `describe.skipIf(!process.env.NUONUO_LIVE_INSTABOX || !key)` 门控，默认离线 `pnpm check` 绝不触发外网请求。
- 新增或修改插件沙箱能力时，必须在 `plugins.test.ts` / `plugin-inline.test.ts` / `plugin-window.test.ts` 覆盖真实子进程隔离与超限拦截。

## 禁止事项

- 禁止在 `channel.mjs`、`auth.mjs`、`plugin-runner.mjs` 中引入需要编译的 TS 语法或未在沙箱白名单内的依赖。
- 禁止允许第三方插件注册无 `<id>_` 前缀的工具或覆盖内置工具。
- 禁止在插件依赖安装阶段执行 npm 生命周期脚本（`postinstall` 等）。
- 禁止放宽 `WINDOW_HEADERS` CSP 中的 `connect-src 'none'` 或添加 `allow-same-origin`。
- 禁止在 `docs/04-plugin-sdk.md` / `docs/13-computers.md` 仍残留的旧 `/api/` 示例误导下写出 `/api/` 路径（一切协议均以 `/v1/*` 与源码为准）。
