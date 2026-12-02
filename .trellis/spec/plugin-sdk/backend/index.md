# `@nuonuo/plugin-sdk` 开发规范

> 面向内置与第三方插件的公开 SDK 契约（`packages/plugin-sdk`）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `packages/plugin-sdk` 前必读：
1. [SDK 契约与插件边界](./sdk-contract.md) — 单入口 re-export 面、运行时零依赖工厂注入与插件不可越界红线
2. 相关底层实现：[sources 规范](../../sources/backend/index.md)、[plugins 规范](../../plugins/backend/index.md)

---

## 模块定位

- **包名**：`@nuonuo/plugin-sdk`（`packages/plugin-sdk`，仅允许依赖 `@nuonuo/core`、`@nuonuo/sources` 以及 `ai`、`zod`）
- **验证命令**：`pnpm typecheck` 与 `pnpm check`
