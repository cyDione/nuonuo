# `@nuonuo/db` 开发规范

> SQLite + Drizzle ORM 持久化底座与副作用队列（`packages/db`）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `packages/db` 前必读：
1. [目录结构](./directory-structure.md) — 模块职责与零内部依赖红线
2. [数据库与副作用队列规范](./database-guidelines.md) — SQLite PRAGMA、Schema/迁移同步、`Store.atomic` + `afterCommit`、`Effects` Outbox
3. [质量与测试规范](./quality-guidelines.md) — 内存库测试、注入时钟与禁用清单
4. 共享指南：[跨层思维指南](../../guides/cross-layer-thinking-guide.md)

---

## 模块定位

- **包名**：`@nuonuo/db`（`packages/db`，无任何 `@nuonuo/*` 内部依赖）
- **职责**：数据库连接与迁移（`better-sqlite3` + `drizzle-orm`）、33 张表的 Drizzle Schema、统一前缀 ID、KV 存储与持久化副作用队列 `Effects`。
- **验证命令**：`pnpm test packages/db/src/effects.test.ts` 与 `pnpm check`。
