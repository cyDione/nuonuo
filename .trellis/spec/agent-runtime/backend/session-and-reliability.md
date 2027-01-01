# `@nuonuo/agent-runtime` 会话事件流与可靠性规范

所有机制均落地在 `packages/agent-runtime/src/runtime.ts`、`blobs.ts`、`jobs.ts`，对应回归测试在 `runtime.test.ts` 与 `reliability.test.ts`。

## 1. 无状态计算与 Prompt Cache 卫生

- **事件溯源**：每步通过 `streamText({ stopWhen: stepCountIs(1), messages: this.history(session.id), system: def.system(session), providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } })` 从 SQLite `session_events` 重建上下文。
- **可选读时历史投影钩子（`setHistoryProjector`）**：`AgentRuntime.setHistoryProjector(project: (message: ModelMessage) => ModelMessage)` 允许上层（`@nuonuo/core` 在 `registerAgents` 注入）在不修改 `session_events` 存储内容的前提下，对 `history()` 返回的每条消息（含 `compaction` 摘要）执行读时投影；未注入时保持原样。该钩子保持单向依赖：`agent-runtime` 不感知业务字段，只接收通用消息变换函数；回归测试见 `runtime.test.ts`（投影后模型历史无秘密、存储事件仍保留原文）。
- **严禁在 System Prompt 放入精确时钟**：System Prompt 只使用 `today()`（`YYYY-MM-DD (timezone)`）；实时时间戳 `<now>...</now>` 附加在每次 drain 出来的 user 消息尾部，保持 Prompt 前缀可命中缓存（`runtime.ts`）。

## 2. 步间收件箱原子注入与全双工中断

1. **先渲染后标记（防丢消息）**：`runTurn` 必须先执行 `formatInbox(items, session)`，成功后再在**单个 `store.atomic()` 事务**内同时标记 `takenAt` 与追加 `{ role: 'user', content }` 到 `session_events`（测试见 `reliability.test.ts`）。
2. **并发槽位与人类插队**：
   - `pool: 'router'` 永不被 Worker 队列阻塞。
   - `pool: 'worker'` 共享 `maxWorkers`（默认 3）槽位，并为主人消息保留 **1 个专用槽位**（`human === true` 时上限 `maxWorkers + 1` 且 `queue.unshift` 插队）。
3. **全双工中断（`promote`）**：`push(..., { human: true })` 在 `afterCommit` 若发现目标会话正在运行，立即调用 `this.jobs.promote(sessionId)` 将正在前台等待的 `shell` 转为后台作业，让 Worker 下一步立刻读到主人新消息。
4. **单步早停（`afterStep`）**：允许 `def.afterStep(session, step)` 返回 `{ stop: true, assistantText? }`，在终结性工具调用后结束本轮，同时写入 `assistantText` 维持严格的 `tool → assistant → user` 角色交替。

## 3. 崩溃标记、空闲超时与幂等重试

- **工具崩溃标记**：`trackTools` 在每次工具 `execute` 前后写入 `session_events` 的 `'tool-start'` / `'tool-end'` marker。重启恢复时 `interruptedCalls(sessionId)` 检测未闭环的 `'tool-start'`，向下一轮注入一次 `<interrupted_calls>` 提示模型核实外部状态而非盲目重放副作用。
- **`shutdown()` 保留运行态**：进程停机时故意不把 `state = 'running'` 改回 `'idle'`，以便下次启动 `recover()` 能识别异常中断的会话。
- **步内空闲看门狗（`stepIdleMs = 180_000`）**：工具执行期间（`toolsRunning > 0`）暂停计时；模型流卡死时中止并抛出 `StepTimeoutError(ms, toolsStarted > 0)`。
- **不重试已执行工具的超时步**：`stepWithRetry` 仅对 `transient(error)` 重试最多 2 次（1.5s、3s 退避），**当 `StepTimeoutError.toolsRan === true` 时严禁重试**。
- **轮次失败退避**：失败会话的再次唤醒按 `min(5_000 * 2^(failures - 1), 300_000)` 退避，并写入 `'marker'`（`{ type: 'error', message }`）、发 `Bus` `session.part` 错误事件、调用 `def.onTurnError`。

## 4. 上下文压缩与 Blob 溢出召回

- **安全压缩切点（`compact`）**：当 `step.inputTokens > compactAt(session)`（优先 `compactAtTokens`，其次 `floor(contextWindow * 0.7)`，兜底 `120_000`）时，调用 `summarizer` 层（`intent: 'compact'`）写入 `'compaction'` 事件。切点**必须落在 `role === 'user'` 边界**（保留最近 `keepRecent = 12` 条），绝不拆散 `tool-call` 与 `tool-result` 配对。
- **Inline & Spill（`blobs.ts` & `tools/recall.ts`）**：超 `SPILL_CHARS`（12,000 字符）的工具输出落入 `blobs` 表，向模型返回 60% 头部 + 25% 尾部 + `blob_…` 引用；模型可通过 `recall({ ref, page })` 按 `PAGE_CHARS`（10,000 字符）分页读取。上层通过 `runtime.registerResolver(prefix, fn)` 扩展 `tkt`/`trg`/`cnv`/`ses`/`thread` 召回。
- **视觉降级**：当模型不支持图片（`hub.acceptsImages(role) === false`）且已配置 `vision` 层时，`fsTools.view_image` 自动交由 `vision` 层转述文字，而非传递 `image-data`。
