# `@nuonuo/db` 质量与测试规范

## 错误处理与日志

- **零 `console.*`**：`packages/db` 是纯基础设施层，不打印日志；错误统一抛出 `Error` 或 `Later`（`packages/db/src/effects.ts`），由上层服务决定日志级别与重试策略。
- 严格遵循 `tsconfig.base.json`（`strict: true`、`noUncheckedIndexedAccess: true`、`verbatimModuleSyntax: true`）。

## 测试模式（参考 `packages/db/src/effects.test.ts`）

- 使用内存 SQLite `openStore(':memory:')`，在 `afterEach` 中确保 `store?.close()` 释放句柄。
- 测试延迟、重试、退避时，**禁止 `setTimeout` 真实等待**；向 `new Effects(store, () => clock)` 注入可控时钟，配合 `advance(ms)` + `await effects.tick()` 确定性推进。
- 每次新增 `MIGRATIONS` 步骤时，必须验证：
  1. 空库完整迁移到最新 `user_version`；
  2. 新表/新列在 `schema.ts` 可正常读写；
  3. 回滚与 `afterCommit` 隔离不被破坏。

## 禁止事项

- 禁止编辑 `packages/db/src/migrations.ts` 中已发布的 SQL 迁移步骤。
- 禁止在 `store.atomic()` 内部直接触发 `Bus.emit`、网络请求或异步调度（必须经 `store.afterCommit`）。
- 禁止在 `packages/db` 引入任何 `@nuonuo/*` 依赖或业务逻辑。
- 禁止在 SQLite 明文表（含 `kv`）存储模型 API Key 或用户明文 Refresh Token（密钥归 `@nuonuo/models` 的 `SecretStore`，Refresh Token 仅存 SHA-256 哈希）。
