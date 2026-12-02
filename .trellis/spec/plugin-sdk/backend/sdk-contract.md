# `@nuonuo/plugin-sdk` 公开契约与插件边界

## 1. 单入口薄封装结构（`packages/plugin-sdk/src/index.ts`）

`packages/plugin-sdk` 仅包含 `src/index.ts`（薄 re-export 层，不承载业务逻辑），对外统一暴露三组契约：
- **来自 `@nuonuo/sources`**：
  - 值：`definePlugin`, `defineChannel`, `defineComputer`, `oauth`, `appToken`, `ChannelError`, `channelThread`, `parseChannelThread`, `plainText`, `splitText`, `fetchFile`, `PLUGIN_API_VERSION`, `sdk`
  - 类型：`NuonuoPlugin`, `PluginContext`, `PluginSdk`, `PluginTurnInput`, `PluginMcpServer`, `SourceKind`, `SourceContext`, `FieldSpec`, `Health`, `ChannelSpec`, `ChannelCapabilities`, `ComputerKind`, `OAuth`, `AppToken` 等
- **来自 `@nuonuo/core`**：
  - 值：`createSurface`, `validateSurface`, `NUONUO_CATALOG_ID`, `SURFACE_PROTOCOL_VERSION`
  - 类型：`NuonuoSurface`, `SurfaceComponent`, `SurfaceResolution`, `CalendarBackend`, `CalendarEvent`, `NewCalendarEvent`, `IncomingTrigger`, `LocalApp`, `Ticket`
- **来自 `ai` / `zod`**：`tool`, `jsonSchema`, `z`。

## 2. 第三方插件零运行时依赖约定

- 尽管 `@nuonuo/plugin-sdk` 在仓库内提供类型与开发依赖，**第三方插件在运行时（`~/.nuonuo/plugins/`）通过默认导出工厂接收宿主注入的 `sdk` 对象**：`export default (sdk) => sdk.definePlugin(...)`（由 `packages/sources/src/plugin-runner.mjs` 传入 `sdk` 与宿主 `zod`）。
- 因此任何新增到 `packages/plugin-sdk/src/index.ts` 的运行时辅助函数，若希望第三方零依赖插件也能直接使用，必须同步挂到 `packages/sources/src/plugins.ts` 的 `sdk` 对象以及 `plugin-runner.mjs` 中。

## 3. 插件能力与不可越界红线

- **可贡献能力**：`sources`（或 `defineChannel`）、`routerTools` / `workerTools`、`writes` / `apps` 权限声明、`routerPrompt` / `workerPrompt`、`inlineContext`、`skills`、`mcpServers`、`computers`、`calendar`、`actions`、`http`、以及 `package.json` 中的 `nuonuo.settings` 与 `nuonuo.window` / `windowCalls`。
- **禁止暴露给插件的内部能力**：
  - 绝不通过 SDK 导出 `Store` / `db` / `Engine` 内部写方法 / `SecretStore` 底层实现。
  - 第三方插件无法绕过 `<id>_` 工具名前缀、无法覆盖内置工具、无法跳过 `ToolGate` 的 `thirdParty: true` 写审批、无法突破 Node `--permission` 沙箱与 `plugin-window` CSP（`connect-src 'none'`）。

## 依赖方向守卫

`packages/plugin-sdk` 仅允许依赖 `@nuonuo/core`、`@nuonuo/sources`（由 `apps/daemon/src/harness.test.ts` 守卫）。严禁把 `apps/daemon` 或 `@nuonuo/db` 细节泄漏进 SDK 公开类型。
