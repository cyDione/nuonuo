# 技术设计文档（Design）：Nuonuo 架构止血与日常轻聊秒回

## 1. 模块边界与单向依赖契约

严格遵守仓库单向依赖 DAG（由 `apps/daemon/src/harness.test.ts` 守卫）：
- `packages/db`（无内部依赖）：仅扩展 `schema.ts` 中 `approvals.status` TypeScript 联合类型，底层 SQLite `TEXT` 列完全向后兼容，无需新增破坏性迁移。
- `packages/agent-runtime`（→ `db`, `models`）：负责 `Blobs.spill()` 首行指针、`Jobs` 运行至完成与孤儿恢复唤醒、以及 `AgentRuntime.interruptStep(sessionId)` 步内抢占（不终止会话、不丢弃新收件箱）与按会话取消/丢弃能力。
- `packages/core`（→ `db`, `models`, `agent-runtime`）：负责 `Reviewer` At-Most-Once CAS 状态机与沙箱包装执行、动态 Ticket 上下文执行器解析、Router MCP Gate、`subagent` 未决审批挂起、`Engine.stage()` 状态覆盖、`recall` 拓扑补边、前后台 Router 会话分流、终端工具单步短路、`VoiceRenderer` 流式首气泡先发以及 `attach({ interrupt })` 抢占改道。
- `apps/daemon`（→ 全部 `@nuonuo/*`）：注入 `Effects('approval.execute', concurrency: 4)` 与 `wrapShell`，托管进程级 `EventHub`（`<bootId>:<seq>` + 500 条环形缓冲）、`GET /v1/events` 续传/`reset`、`GET /v1/state` 快照、按会话精准 `stop` 及 `v1-rbac.ts` 轻客户端 `router` 状态放行。
- `apps/web` & `packages/client`（零 `@nuonuo/*` 依赖）：实现 `Last-Event-ID` 追踪与 `/v1/state` 原子状态替换、已登录态保 `<Shell>` 不断页静默重连、轻权限审批回退与 `<ApprovalCardView key>`、`Mascot` 思考态映射及 `i18n.en.ts` 双语同步。

## 2. 核心机制与数据流设计

### 2.1 PR 1：高危审批 At-Most-Once 状态机、沙箱包装与动态 Ticket 执行器

1. **状态机流转**：
   - `pending` →（用户拒绝）`denied` /（工单结束）`expired`
   - `pending` →（用户批准，`decide()` 事务内）`approved` + 入队 `approval.execute`
   - `approved` →（执行器原子 CAS：`UPDATE approvals SET status = 'executing' WHERE id = ? AND status = 'approved'`）`executing`（若 `changes === 0` 立即退出，保证 At-Most-Once）
   - `executing` →（命令/工具执行完毕或捕获业务报错）`executed` + 事务内写入结果消息并 `{ wake: true }` 唤醒 Session（绝不向 `Effects` 抛异常触发退避重试）
   - `executing` →（宿主崩溃重启，`Reviewer.recover()` 扫描）`interrupted` + 注入系统提示让 Worker 先核实现场再向主人汇报 + `{ wake: true }` 唤醒未结束 Ticket 的 Session（记录已由 `Reviewer.recover()` 接管的 Session/Job，避免 `AgentRuntime.recover()` 重复推送第二条中断消息）。
2. **Shell 沙箱与完整生命周期等待**：
   - `approvals.input.command` 保留原始命令供 UI 展示。
   - `Reviewer` 新增 `wrapShell?: (ticket: Ticket, command: string, cwd: string) => { command: string; timeoutMs: number }`。
   - 执行批准的 `shell` 时，经 `wrapShell` 转换命令与 `exec.timeoutMinutes * 60_000`，调用 `jobs.run({ ..., foregroundMs: timeoutMs })` 阻塞等待子进程真正退出拿到完整 `JobResult` 后再置 `'executed'` 并单次推送唤醒（不走 `foregroundMs: 0` 提前返回，确保 `'executing'` 完整覆盖进程存活期）。
   - `Engine.stage(ticket)` 补充：若该 Ticket 存在 `status === 'executing'` 的审批（或 `runtime.jobs.running(ticket.sessionId).length > 0`），返回 `'working'`；若存在 `status === 'approved'` 的审批，返回 `'queued'`。
3. **动态 Ticket 上下文执行器（兼容重启即用与热插拔插件）**：
   - `Reviewer` 支持 `ApprovalExecutor = (input: Record<string, unknown>, ctx: { ticketId: string; sessionId: string; cwd: string }) => Promise<unknown>` 以及前缀解析器 `registerPrefixExecutor('source:' | 'plugin:', (toolName, input, ctx) => ...)`。
   - `gatedToolsExtension(rawExt, gate, reviewer)` 在启动注册期直接向 `reviewer` 绑定前缀解析器：批准执行时用 `engine.ticket(ctx.ticketId)` 构建该 Ticket 专属的原始未包装 `rawExt.workerTools(ticket, { session })[toolName]` 并执行；`ToolGate.wrap()` 不再在运行期写全局闭包 Map。

### 2.2 PR 2：`<bootId>:<seq>` 世代水位、`/v1/state` 快照与前端保草稿自愈

1. **进程级 `EventHub`**：
   - 启动生成 8 位随机十六进制 `bootId` 与 `eventSeq = 0`，持有一个进程级 `EventMapper` 单例与容量 `500` 的环形数组 `BufferedFrame { seq: number; id: string; sseEvent: 'message' | 'approval'; payload: ClientEvent | ApprovalFrame; conversationId?: string }`。
   - `rt.bus` 事件到达时在同步宏任务内统一映射 `message` 与 `approval` 帧并分配 `${bootId}:${++eventSeq}`。
   - `GET /v1/events`：在同步注册实时监听的同时检查 `Last-Event-ID`（或 `?lastEventId=`）：
     - 无游标：发 `event: ready`（`{ ..., bootId, cursor, replayed: false }`）。
     - `bootId` 匹配且 `lastSeq >= oldestSeq - 1`：按当前连接 `principal.scopes` 与 `?conversation=` 过滤补发 `(lastSeq, currentSeq]`，再发 `event: ready`（`replayed: true`）。
     - `bootId` 不匹配或 `lastSeq < oldestSeq - 1`：发 `event: reset`（`{ bootId, cursor, reason: 'stale_cursor' }`），再发 `event: ready`（`replayed: false`）。
2. **`GET /v1/state` 与 RBAC**：
   - `v1-rbac.ts`：`GET /v1/state` 仅需 `chat` scope；`eventAllowedForScopes` 对 `e.type === 'session.state' && e.role === 'router'` 放行 `chat` scope。
   - 返回 `{ cursor, bootId, serverTime, router: { state }, activeTickets, pendingApprovals }`，其中 `pendingApprovals` 在具备 `approvals` scope 时完整返回（不依赖 `tasks:read`）。
3. **前端无损重连与对账**：
   - `connection.ts`：当 `refreshSession` 捕获网络异常（非 `401/403` 明确鉴权拒绝）且当前已有已登录 Profile（`hadSession` / `conn.status === 'ready'`）时，保持 `status: 'ready'`（不卸载 `<Shell>`、不丢输入框草稿），调度带抖动的后台退避刷新（`1s -> 15s`）并绑定 `online` / `visibilitychange` 立即重试；冷启动无会话断网进 `<Offline>` 时同样自动监听恢复。
   - `live.ts`：追踪 `lastCursor` 传 `Last-Event-ID`；收到 `event: reset` 或 `ready(replayed: false)` 时请求 `/v1/state` 原子替换 `routerState` 与 `workerState` 并刷新缓存；`tasks.tsx` 中 `t.stage === 'ended'` 强制 `isRunning = false`，`<ApprovalCardView key={t.approvals[0].id} />` 补 `key`，无 `tasks:read` 时用 `GET /v1/approvals` 兜底渲染审批卡。

### 2.3 PR 3：日常轻聊秒回（前后台车道隔离 + 微信短气泡流式首弹）与 AI 步内改道

1. **前后台 Router 车道隔离与精准会话停止**：
   - 保持前台主人直聊走 `ROUTER_SESSION = 'ses_router'`，新增后台 Router 会话 `ROUTER_BG_SESSION = 'ses_router_bg'`（共享同一 `router` Agent 定义与工具集，独立 `session_events`/`session_inbox`）承载 `proactive` 静默筛选触发器、后台 Worker 异步 `report`/`approval` 通知以及 `routines` 定时触发器。前台主人发消息零排队直入 `ses_router`，且记忆信任度永不被后台批次污染。
   - `POST /v1/conversations/:id/stop`：仅清理/取消关联 `:id` 触发器的待处理项（若当前正在运行的 Router 批次仅服务于 `:id` 才取消该回合），绝不误杀其他会话的排队消息。
2. **终端动作单步短路**：
   - `router.afterStep`：当本步工具调用全数属于可终结动作集（`reply`, `mood_sync`, `react`, `remember`, `update_instructions`, `update_proactive`, `start_task`, `start_silent_task`, `attach`, `stop_task`, `note_task`, `ignore`）且全部 `ok === true`，且所有待答主人消息已回复（或已由 `start_task({ ack })` / `ignore` / `react` 显式处置）时，直接 `{ stop: true }` 结束本轮，消除派单后多余空 LLM 调用。
   - 注意：`start_task({ ack })` 若携带 `ack` 句子且本步未调 `reply`，自动将该句 `ack` 作为回复发出（或若 Prompt 约定 `reply` + `start_task` 同轮并行调用，两者都在终结集内，一步即止！）。
3. **微信短气泡一步直出 & 流式首条先弹**：
   - **一步直出快路径**：当 `shouldBypassVoice` 命中、或未配置独立异构 `voice` 模型且当前语气处于中心 `natural` 档（无特殊 `stance`/高 `grudge`）且 Router 已提供合规短气泡 `bubbles` 时，0ms 直接采用清洗后的气泡落库发送，省去第二次 LLM 往返。
   - **多气泡流式首条先弹**：当需要走 `VoiceRenderer`（如用户调节了 2D 语气圆盘或配了专用声带模型）时，使用 `streamText` 按换行符 `\n` 实时切分已完成的气泡行：第 1 条合规气泡一旦闭合，立即调用 `onFirstBubble` 先创建消息并发出 `message.created`（前端立刻弹出第 1 条气泡并显示下一条“正在输入…”），整段流结束后用完整 `bubbles[]` 更新该消息并发出 `message.updated`（前端无缝接力按节奏弹出第 2、3 条气泡）。若流中途超时/报错，自动优雅保留已发首气泡或回退草稿，绝不产生重复消息。
4. **AI 自动分析与步内即时抢占改道（`attach({ interrupt })`）**：
   - `AgentRuntime` 新增 `interruptStep(sessionId: string): boolean`：中止当前正在运行的 `streamStep` `AbortController` 并把前台阻塞 Job 推入后台/按需停止，**保留会话继续重跑下一轮**（不丢弃 `session_inbox`，且 `trackTools` 已自动记录 `<interrupted_calls>` 告知模型上一步未完成）。
   - Router 的 `attach` 工具新增可选布尔参数 `interrupt?: boolean`（并在 `ROUTER_PROMPT` 指导：当主人自然语言表达“先别删/停一下改用…/方向不对”等需立即阻止或变更运行中任务的操作时传 `interrupt: true`）：`Engine.attach` 对目标 Ticket 及其所有未结束子 `subagent` 会话触发 `interruptStep` 并以 `human: true, wake: true` 注入主人最新要求，实现零 UI 负担的 AI 自动即时改道。

## 3. 风险与回滚点

- 三个模块切片（PR 1 核心安全与召回 / PR 2 协议水位与前端重连 / PR 3 轻聊秒回与 AI 改道）按独立 Git Commit 顺序落地，每个 Commit 均独立通过类型检查与单测，可按 Commit 粒度无损回滚。
