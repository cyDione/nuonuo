# `@nuonuo/core` 开发规范

> 领域引擎、Router/Worker/Subagent 定义、脑声分相声带层、安全审核门禁、记忆平面、生成式卡片与 Watchdog（`packages/core`）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `packages/core` 前必读：
1. [目录结构](./directory-structure.md) — 24 个领域模块与 19 个单测文件映射
2. [引擎与 Agent 边界规范](./engine-and-agents.md) — `Engine` 唯一写入口、Router 无执行工具红线、扩展工具先展开、Proactive 两阶段筛选与 Watchdog
3. [安全审核与记忆隔离规范](./security-and-memory.md) — `Reviewer` 硬编码拦截、`ToolGate`/`LocalAccess`、`Memory` `pending` vs `active` 信任与情绪门禁、`Distiller`
4. [声带层、结构化输出与生成式卡片](./voice-structured-surface.md) — `voice.ts` 脑声分相、`structured.ts` 容错 JSON、`surface.ts` Surface v1 协议与物理隔离、`prompts.ts` 分工
5. [质量与验证规范](./quality-guidelines.md) — `OpenLink` / 镜像常量同步、`pnpm eval` 与 `pnpm check`
6. 共享指南：[跨层思维指南](../../guides/cross-layer-thinking-guide.md)

---

## 模块定位

- **包名**：`@nuonuo/core`（`packages/core`，仅依赖 `@nuonuo/db`、`@nuonuo/models`、`@nuonuo/agent-runtime`）
- **验证命令**：`pnpm test packages/core/src/`、`pnpm eval`（改 `prompts.ts`/`voice.ts`/路由规则时必跑）、`pnpm check`
