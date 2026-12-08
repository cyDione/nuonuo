# 实施与验证计划（Implement）：Nuonuo 架构止血与日常轻聊秒回

## 1. 有序实施清单（Ordered Checklist）

### 阶段 A（Commit 1 / PR 1）：审批沙箱闭环、静态动态执行器与链式召回修复
1. **扩展审批状态与派生阶段**（`packages/db/src/schema.ts`, `packages/core/src/model.ts`, `packages/core/src/engine.ts`）：
   - 扩展 `approvals.status` 类型支持 `'executing' | 'executed' | 'interrupted'`（保留 `'denied'`）。
   - 更新 `Engine.stage()` 使 `'executing'`（及活跃运行 Job）映射为 `'working'`、`'approved'` 映射为 `'queued'`。
2. **At-Most-Once 持久化执行、沙箱包装与崩溃自愈**（`packages/core/src/review.ts`, `packages/agent-runtime/src/runtime.ts`, `apps/daemon/src/runtime.ts`）：
   - 为 `Reviewer` 注入 `wrapShell` 与 `enqueueApproval`（Daemon 接入 `Effects('approval.execute', concurrency: 4)`），实现 `'approved' -> 'executing'` 原子 CAS 锁、完整等待 Shell Job 结束、捕获异常转结果消息不重试、以及启动期 `Reviewer.recover()` 将遗留 `'executing'` 转为 `'interrupted'` 并 `{ wake: true }` 唤醒（与 `Jobs.recover()` 去重，同时将 `runtime.ts:L225` 活跃工单孤儿 Job 通知改为 `{ wake: true }`）。
3. **动态 Ticket 上下文执行器、Router MCP Gate 与 Subagent 审批挂起**（`packages/core/src/gate.ts`, `packages/core/src/agents.ts`）：
   - 启动期注册按 `ctx.ticketId` 实时解析工单原始工具的 `source:*` / `plugin:*` 执行器，移除 `ToolGate.wrap()` 全局闭包覆盖。
   - 为 `agents.ts:L906` Router MCP 挂载补齐 `gate` 写拦截；在 `subagent.onTurnEnd` 检查未决审批避免提前报 `done`。
4. **链式召回补边与多任务并发交付保护**（`packages/agent-runtime/src/blobs.ts`, `packages/core/src/agents.ts`, `packages/core/src/engine.ts`）：
   - `Blobs.spill()` 首行前置 `blob_*` 指针；`ses_*` 300 字截断尾部保留正则提取的 `blob_*`；`describeTicket()` 补齐 `sessionId`、子会话与 `art_*`。
   - `reply.execute()` 在未传 `ticket_id` 且当前会话存在 `>= 2` 个未投递已完成工单时返回明确提示，防止静默丢弃附件。
5. **编写并运行 PR 1 专项回归单测**（`packages/core/src/review.test.ts`, `packages/core/src/engine.test.ts`, `packages/agent-runtime/src/runtime.test.ts`）。

### 阶段 B（Commit 2 / PR 2）：`<bootId>:<seq>` 世代水位、`/v1/state` 快照对账与合盖重连自愈
1. **服务端进程级 `EventHub` 与 `GET /v1/state`**（`apps/daemon/src/events.ts`, `apps/daemon/src/app.ts`, `apps/daemon/src/v1-rbac.ts`）：
   - 建立 `<bootId>:<seq>` 全局游标与 500 条环形缓冲（统一涵盖 `message` 与 `approval` 帧）；`GET /v1/events` 支持 `Last-Event-ID` 精确按 Scope 补发（`ready.replayed`）与越界/跨世代 `event: reset`。
   - 实现 `GET /v1/state`（`chat` scope 可访问，按调用方 scopes 返回 `router`、`activeTickets`、`pendingApprovals`），并放开 `router` 的 `session.state` 给 `chat` scope。
2. **前端无损重连、原子对账与审批卡修复**（`apps/web/src/connection.ts`, `apps/web/src/live.ts`, `apps/web/src/tasks.tsx`, `apps/web/src/Sidebar.tsx`, `apps/web/src/RightPane.tsx`, `apps/web/src/persona.tsx`, `apps/web/src/api.ts`, `apps/web/src/i18n.en.ts`）：
   - `streamAuthedSSE` 解析 `id:` 并发送 `Last-Event-ID`；`live.ts` 在初连或 `reset` 时拉 `/v1/state` 原子覆写 `routerState`/`workerState`。
   - `connection.ts` 在已登录态遇网络错误时保持 `status = 'ready'` 保住 `<Shell>` 与输入框草稿，通过 `online` / `visibilitychange` / 15s 抖动退避自动恢复；冷启动 `<Offline>` 同样自动自愈。
   - `tasks.tsx` 中 `stage === 'ended'` 优先于 `liveRunning`；`<ApprovalCardView key={approval.id} />` 补 `key`；无 `tasks:read` 时回退 `GET /v1/approvals`；侧栏/右栏 `Mascot` 接入 `routerState === 'running' -> thinking`；同步 `i18n.en.ts`。
3. **客户端 SDK 对齐**（`packages/client/src/index.ts`）：新增 `state()`，自动追踪 SSE `id:` 并在重连时附带 `Last-Event-ID`，支持 `reset` 事件。
4. **编写并运行 PR 2 专项回归单测**（`apps/daemon/src/app.test.ts`, `apps/daemon/src/clients.test.ts`, `apps/web/src/connection.test.ts`, `apps/web/src/live.test.ts`）。

### 阶段 C（Commit 3 / PR 3）：日常聊天秒回（微信短气泡首条先弹）与 AI 自动步内改道
1. **前后台 Router 车道隔离与精准会话停止**（`packages/core/src/engine.ts`, `packages/core/src/agents.ts`, `apps/daemon/src/app.ts`）：
   - 拆分前台主人直聊 `ses_router` 与后台事件/报告/定时任务 `ses_router_bg`，隔离排队与记忆信任度；修复 `POST /v1/conversations/:id/stop` 仅作用于目标会话。
2. **终端工具单步短路与多气泡流式首条先弹**（`packages/core/src/agents.ts`, `packages/core/src/voice.ts`, `packages/core/src/engine.ts`）：
   - 扩展 `router.afterStep` 使 `start_task`/`attach`/`stop_task`/`ignore` 等动作一步即止。
   - 自然语气同模型且已有合规短气泡时一步直出；需 `VoiceRenderer` 多气泡润色时采用 `streamText` 首行闭合即发 `message.created`、全段完成发 `message.updated` 补齐后续气泡。
3. **AI 自动分析与步内即时改道**（`packages/agent-runtime/src/runtime.ts`, `packages/core/src/engine.ts`, `packages/core/src/agents.ts`, `packages/core/src/prompts.ts`）：
   - 实现 `AgentRuntime.interruptStep(sessionId)` 并在 `attach({ interrupt: true })` 中联动中止目标 Ticket Worker（及子 `subagent`）的在途 step，立即消费新指令重跑下一步且不关闭 Ticket。
4. **编写并运行 PR 3 专项回归单测与离线评测**（`packages/core/src/voice.test.ts`, `packages/core/src/engine.test.ts`, `pnpm eval`）。

## 2. 验证门禁命令（Validation Gates）

1. `pnpm check` — 11 个工作区全量 `typecheck` + 全部 Vitest 单元/集成/架构/i18n 护栏测试 + `web` & `daemon` 生产构建 100% 绿灯。
2. `pnpm eval` — 提示词、路由与声带层回归评测 100% 通过。
3. `trellis-check` + `.trellis/spec/` 经验沉淀更新 + 按逻辑单元分批本地 `git commit`（不 push）+ Trellis 任务归档。
