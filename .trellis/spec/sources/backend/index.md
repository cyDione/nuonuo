# `@nuonuo/sources` 开发规范

> 来源/渠道协议、GitHub、定时例行任务、插件沙箱运行与云电脑共用层（`packages/sources`）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `packages/sources` 前必读：
1. [目录结构](./directory-structure.md) — 18 个源码模块（含零导入 `.mjs` 沙箱共享层）与 10 个测试文件
2. [渠道协议与鉴权层规范](./channel-and-auth.md) — `SourceKind`、`SourceRegistry` 密钥隔离与 `outsiderContext`、`channel.mjs`、`auth.mjs`、`routines.ts` / `github.ts`
3. [插件沙箱、安装与云电脑规范](./plugin-sandbox-and-computers.md) — `PluginManager`、`PluginSandbox` Node `--permission` 沙箱、`plugin-install`/`plugin-deps`、`plugin-window` CSP、`computer.ts`
4. [质量与测试规范](./quality-guidelines.md) — 依赖方向、错误类、日志前缀与 live 测试门控
5. 共享指南：[代码复用指南](../../guides/code-reuse-thinking-guide.md)

---

## 模块定位

- **包名**：`@nuonuo/sources`（`packages/sources`，依赖 `@nuonuo/db`、`@nuonuo/agent-runtime`、`@nuonuo/core`；devDep 可用 `@nuonuo/models`）
- **验证命令**：`pnpm test packages/sources/src/` 与 `pnpm check`
