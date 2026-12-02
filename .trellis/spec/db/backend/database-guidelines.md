# `@nuonuo/db` 数据库与副作用队列规范

## 1. SQLite 初始化与连接规范（`packages/db/src/database.ts`）

`openStore(file)` 必须固定启用以下 PRAGMA，确保并发安全与外键完整性：
- `journal_mode = WAL`
- `foreign_keys = ON`
- `busy_timeout = 5000`

随后立即执行 `migrate(sqlite)`，按 `PRAGMA user_version` 逐版本推进。若磁盘 `user_version > MIGRATIONS.length`，直接抛错阻止降级破坏数据。

## 2. Schema 与迁移双源同步（强制红线）

参考：`packages/db/src/migrations.ts`、`packages/db/src/schema.ts`、`packages/db/src/effects.test.ts`。

1. **`migrations.ts` 是磁盘表结构的唯一真相源**：
   - 任何表结构变更（新增表、加列、加索引）必须在 `MIGRATIONS` 数组**末尾追加新步骤**，每步在独立 SQLite 事务内执行并递增 `user_version`。
   - **严禁修改已经发布的迁移步骤**，禁止假设从空库重建。
   - 新增迁移后，同步更新 `packages/db/src/effects.test.ts` 中的 `user_version` 断言。
2. **`schema.ts` 必须与最新迁移保持精确一致**：
   - JSON 列统一使用 `text(name, { mode: 'json' }).$type<T>()`。
   - 毫秒时间戳默认列统一使用 `sql\`(unixepoch('subsec') * 1000)\``。
3. **统一 ID 与 KV 约定**：
   - 业务主键全部使用 `newId(prefix)`（`packages/db/src/ids.ts`），保持固定 3 字母前缀习惯（如 `prv_`、`cnv_`、`msg_`、`tkt_`、`ses_`、`blob_`、`apv_`、`mem_`、`srf_`）。
   - 轻量全局状态、游标、配置使用 `kvGet<T>` / `kvSet`（`packages/db/src/kv.ts`）；传 `null` 或 `undefined` 即删除键。

## 3. 事务与后置副作用（`Store.atomic` & `Store.afterCommit`）

`Store` 通过嵌套计数 `depth` + `pending` 队列，将 SQLite `transaction`（嵌套为 savepoint）与内存副作用解耦：

- 所有多表/状态机写入必须包在 `store.atomic(() => { ... })` 内。
- 任何**不可回滚的外部动作**（发 `Bus` 事件、唤醒 Agent 会话、触发 `Effects.kick()`、写文件通知）**必须**通过 `store.afterCommit(() => ...)` 注册：
  - 若当前在事务内，回调入队，仅在最外层事务成功提交后按 FIFO 顺序执行。
  - 若事务抛错回滚，`pending` 队列被丢弃，彻底杜绝“幽灵事件/幽灵任务”。
  - 若不在事务内，`afterCommit` 立即执行。

参考实现：`packages/db/src/database.ts`，回滚隔离验证见 `packages/db/src/effects.test.ts`。

## 4. 持久化 Outbox 队列（`packages/db/src/effects.ts`）

用于需要跨重启存活、可防抖或失败指数退避的异步副作用（如渠道消息投递 `reply`、记忆旁路提炼 `memory.distill`）：

- **去重与防抖**：`effects` 表具有唯一索引 `effects_kind_key(kind, key)`。对同一 `(kind, key)` 再次 `enqueue(kind, key, payload, delayMs)` 会 upsert 覆盖载荷与 `dueAt`，天然实现去重与防抖。
- **乐观 CAS 完成**：Handler 完成后按 `WHERE id = ? AND due_at = ?` 删除行，若执行期间同一 `(kind, key)` 被重新入队更新了 `due_at`，不会误删新任务。
- **非错误延后 vs 失败退避**：
  - 临时条件未就绪（如目标暂不可达但不算故障）抛出 `new Later(delayMs)` → 仅重排 `dueAt`，**不增加 `attempts`**。
  - 抛出普通异常 → `attempts + 1`，记录 `lastError`，按 `min(baseDelayMs * 2^(attempts - 1), maxDelayMs)` 指数退避（默认 `2s..60s`）。
- **生命周期**：每个 `kind` 只允许注册一个 handler（重复注册抛错）；关闭进程时调用 `await effects.drain()` 等待在途任务完成；健康度监控调用 `effects.health()`（`attempts >= 3` 计入 `failing`）。
