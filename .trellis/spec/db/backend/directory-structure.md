# `@nuonuo/db` 目录结构

## 源码布局（`packages/db/src/`）

| 文件 | 职责 | 核心导出 |
| --- | --- | --- |
| `index.ts` | 包统一入口（`package.json` `exports['.'] = './src/index.ts'`） | 重新导出全部模块，`export * as schema from './schema'`，`export { MIGRATIONS } from './migrations'` |
| `database.ts` | SQLite 连接、PRAGMA 初始化、版本迁移与嵌套事务封装 | `Db`, `Store`, `openStore(file)`, `migrate(sqlite)` |
| `schema.ts` | 33 张 Drizzle `sqliteTable` 声明，镜像磁盘表结构 | `kv`, `providers`, `modelRoles`, `usageLedger`, `effects`, `conversations`, `messages`, `tickets`, `sessions`, `sessionEvents`, `sessionInbox`, `jobs`, `blobs`, `approvals`, `memories`, `authDevices`, `authSessions`, `authPasskeys`, `authAudit` 等 |
| `migrations.ts` | 磁盘表结构唯一真相源（`PRAGMA user_version` 顺序 SQL 迁移数组） | `MIGRATIONS: readonly string[]`（当前 13 步） |
| `ids.ts` | 统一短 ID 生成器 | `newId(prefix)` → `${prefix}_${12位小写字母数字}` |
| `kv.ts` | 强类型 JSON KV 读写助手 | `kvGet<T>(store, key)`, `kvSet(store, key, value)` |
| `effects.ts` | 基于 `effects` 表的持久化 Outbox / 防抖 / 指数退避队列 | `Effects`, `Later`, `HandlerOptions`, `EffectHealth` |
| `effects.test.ts` | 单元测试（事务回滚隔离、`Effects`、`Later`、KV、迁移版本） | — |

## 依赖边界

- **严禁引入任何 `@nuonuo/*` 包**（由 `apps/daemon/src/harness.test.ts` 守卫）。
- **允许的外部依赖**：`better-sqlite3`、`drizzle-orm`、`nanoid`（以及 TypeScript 类型 `@types/better-sqlite3`）。
- 导出模式：直接暴露 TypeScript 源码入口，不单独构建 `dist/`，由上层 `apps/daemon` 的 `tsdown` 打包或 Vitest/tsx 直接执行。
