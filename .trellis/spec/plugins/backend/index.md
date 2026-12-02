# `@nuonuo/plugins` 开发规范

> 内置聊天渠道与心境插件集合（`packages/plugins`）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `packages/plugins` 前必读：
1. [内置插件实现与测试规范](./plugin-guidelines.md) — SDK 自举原则、`BUILT_IN_PLUGINS` 顺序、`defineChannel` vs 原生 `SourceKind`、`mood.ts` 模式、`fakes.ts` 共享契约测试
2. 相关契约：[plugin-sdk 规范](../../plugin-sdk/backend/index.md)、[sources 规范](../../sources/backend/index.md)

---

## 模块定位

- **包名**：`@nuonuo/plugins`（`packages/plugins`，**运行时 `dependencies` 严格仅含 `@nuonuo/plugin-sdk`**）
- **验证命令**：`pnpm test packages/plugins/src/` 与 `pnpm check`
