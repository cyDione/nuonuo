# PRD：Nuonuo 架构止血与日常轻聊秒回（PR 1 + PR 2 + PR 3）

## 1. 目标与用户价值

消除 `nuonuo v0.4.0` 在「Muse 克制单流伴侣交互 × Super-agent 异步并发底座」融合中的安全隐患、休眠断联状态撕裂与日常聊天等待延迟，达成以下三项核心体验：
1. **高危审批安全隔离与崩溃防重跑**：用户批准的高危操作 100% 受沙箱与超时约束、最多执行一次（At-Most-Once 绝不自动重试）；遇宿主崩溃重启后自动唤醒后台助手核实现场再自然汇报；跨会话链式召回与并发交付不丢线索与文件。
2. **合盖休眠与断网无感自愈**：通过 `<bootId>:<seq>` 进程世代水位与 `/v1/state` 快照对账，断网或合盖唤醒时留在当前聊天页不丢输入框草稿、自动静默恢复连接并清除僵尸“正在输入”与成果遮蔽，轻权限设备与连续多张审批卡正常交互。
3. **日常聊天秒回与 AI 自动任务改道**：保留像微信好友连发短气泡的伴侣感，前后台通道拆开不排队、派单/改单不再空跑多余轮次、多气泡润色第 1 条写好即先弹出；用户在主聊自然表达改需求/停止危险动作时，由 AI（Router）自动识别并在后台即时拍停调整对应 Worker 当前步骤，主聊界面保持纯净不堆砌任务进度胶囊或手动打断控件。

## 2. 背景与已核实源码基线

- **审批恢复与门禁现状**：
  - `packages/core/src/review.ts:L326-L345`：`Reviewer.decide()` 在事务外裸跑 `jobs.run`（跳过 `wrapShell` Docker 沙箱）与无持久化内存 IIFE；存量 `approvals.status` 为 `'pending' | 'approved' | 'denied' | 'expired'`（`packages/db/src/schema.ts:L226`，SQLite 底层为无 CHECK 约束的 `TEXT`，见 `packages/db/src/migrations.ts:L217`）。
  - `packages/core/src/engine.ts:L263-L279`：`Engine.stage()` 在审批处于 `'approved' / 'executing'` 而会话 `idle` 的窗口期会闪退为 `'idle'`。
  - `packages/core/src/gate.ts:L86-L87`：`ToolGate.wrap()` 运行期懒覆盖不含 `ticketId` 的全局键 `source:<name>` / `plugin:<name>`；`packages/core/src/agents.ts:L906` Router MCP 漏传 `gate`；`packages/core/src/agents.ts:L738-L739` `subagent.onTurnEnd` 未查待决审批导致早退；`packages/agent-runtime/src/runtime.ts:L225` 重启清理后台 Job 时写死 `wake: false`。
- **链式召回与产物交付现状**：
  - `packages/agent-runtime/src/blobs.ts:L37-L39` 的 `blob_*` 位于 7,200 字之后，被 `packages/core/src/agents.ts:L181` 的 `ses_*` 300 字截断腰斩；`packages/core/src/engine.ts:L282-L293` `describeTicket()` 缺 `sessionId`、子会话与 `art_*` 出边；`engine.ts:L754` 在 `fresh.length >= 2` 且漏传 `ticket_id` 时静默丢弃附件。
- **SSE 游标与端侧重连现状**：
  - `apps/daemon/src/app.ts:L1467,L1499-L1505` 使用连接局部归零的 `let seq = 0` 且忽略 `Last-Event-ID`，外层 `event: approval` 独立于 `EventMapper`；`apps/daemon/src/v1-rbac.ts:L112` 将 `router` 的 `session.state` 绑在 `tasks:read`。
  - `apps/web/src/live.ts:L208,L218,L337-L350` 重连不重置 `routerState`/`workerState`；`apps/web/src/tasks.tsx:L487,L900` 让残留 `liveRunning` 遮蔽 `ended` 成果；`apps/web/src/connection.ts:L842` 唤醒遇网络错误即置 `status = 'offline'` 卸载 `<Shell>` 清空草稿且无 `online` 自愈；`tasks.tsx:L22,L68` 轻客户端读不到审批卡且 `<ApprovalCardView>` 缺 `key`；`Sidebar.tsx` / `RightPane.tsx` 头像未接入 `routerState === 'running'` 思考态。
- **日常轻聊延迟与后台改道现状**：
  - `packages/sources/src/routines.ts:L64` 与外部事件共用单一 `ROUTER_SESSION = 'ses_router'`，且 `POST /v1/conversations/:id/stop`（`apps/daemon/src/app.ts:L379-L382`）误杀全局队列；`packages/core/src/agents.ts:L206` 终端工具集缺 `start_task`/`attach`/`stop_task`/`ignore`；`packages/core/src/voice.ts:L1393` 用非流式 `generateText` 阻塞等待整段完成；`attach`（`agents.ts:L405`）仅做步间收件箱注入，无法抢占 Worker 在途危险步骤。

## 3. 功能与架构需求

### R1：高危审批沙箱闭环、静态动态上下文执行器与链式召回修复（PR 1）
- **R1.1 沙箱不逃逸**：`approvals.input` 保留人类可读原始命令；批准执行 Shell 时强制通过与 Worker 一致的 `wrapShell`（Docker 沙箱 + `exec.timeoutMinutes` 超时）。
- **R1.2 At-Most-Once 持久化状态机与崩溃自愈**：扩展 `approvals.status` 为 `'pending' | 'approved' | 'executing' | 'executed' | 'interrupted' | 'denied' | 'expired'`；`decide()` 事务内入队 `Effects('approval.execute')`，执行器通过 `status: 'approved' -> 'executing'` 原子 CAS 抢锁确保最多执行一次且异常不触发指数退避重跑，等待命令/工具真正完成后置 `'executed'` 并 `{ wake: true }` 唤醒；`Engine.stage()` 在 `'approved'` 返回 `'queued'`、`'executing'` 返回 `'working'`；宿主重启恢复时将遗留 `'executing'` 置为 `'interrupted'` 并 `{ wake: true }` 唤醒后台助手自行检查现场后汇报（同步修复 `runtime.ts:L225` 遗留后台 Job 唤醒）。
- **R1.3 零串扰执行器、Router MCP 门禁与 Subagent 审批挂起**：改为启动期静态注册按 `ctx: { ticketId, sessionId, cwd }` 动态解析目标工单工具的执行器（兼容重启即用与热插拔插件，消除跨 Ticket 闭包串扰）；为 Router MCP 补齐门禁拦截写操作；`subagent.onTurnEnd` 存在未决审批时保持挂起不提前报 `done`。
- **R1.4 链式召回与并发交付保护**：`Blobs.spill()` 首行前置 `blob_*` 指针且 `ses_*` 300 字摘要尾部正则保留存量 `blob_*`；`describeTicket()` 补齐 `sessionId`、子会话与 `art_*` 列表；同一会话存在 `>= 2` 个未投递已完成工单且 Router `reply` 漏传 `ticket_id` 时同步返回明确错误提示，促使分条精确挂载附件。

### R2：`<bootId>:<seq>` 世代水位、`/v1/state` 原子快照与合盖不断页自愈（PR 2）
- **R2.1 世代游标与 RBAC 环形缓冲**：服务端生成进程级 `bootId` 与单调 `eventSeq`，将 `message` 与 `approval` SSE 帧统一编号为 `id: <bootId>:<seq>` 存入 500 条环形缓冲；`GET /v1/events` 支持 `Last-Event-ID` 同世代按 RBAC 补发（`ready.replayed = true`），跨世代或超界发 `event: reset`。
- **R2.2 `GET /v1/state` 与轻客户端权限修正**：新增仅需 `chat` scope 的 `GET /v1/state`（按调用方 scopes 动态返回 `cursor`、`router.state`、`activeTickets`、`pendingApprovals`），并向 `chat` scope 开放 `router` 的 `session.state`。
- **R2.3 前端原子对账、保草稿无感重连与审批卡修复**：前端 `streamAuthedSSE` 解析 `id:` 并回传 `Last-Event-ID`；初连或 `reset` 时拉 `/v1/state` 原子替换 `routerState`/`workerState`；`tasks.tsx` 中 `stage === 'ended'` 严格优先于 `liveRunning`；已登录态遇网络错误/合盖唤醒保持 `status = 'ready'` 不卸载 `<Shell>` 保住输入框草稿，在头像旁柔和提示重连并通过 `online` / `visibilitychange` / 抖动退避自动恢复；`<ApprovalCardView>` 补 `key={approval.id}`，无 `tasks:read` 时回退拉取 `/v1/approvals`；侧栏/右栏 `Mascot` 接入 `routerState === 'running' -> thinking`；`packages/client` 同步支持 `state()`、`Last-Event-ID` 与 `reset`。

### R3：日常轻聊秒回（微信短气泡首条先弹）与 AI 无感任务改道（PR 3）
- **R3.1 前后台 Router 车道隔离与单会话精准停止**：将前台主人直聊与后台定时任务/外部事件隔离（消除后台占用阻塞前台及外部批次污染主人记忆信任度），修复 `POST /v1/conversations/:id/stop` 仅停止目标会话而不误杀其他对话的 Router 队列。
- **R3.2 消除派单/改单多余空步**：扩展 `router.afterStep` 终端短路判定，使 `start_task`、`start_silent_task`、`attach`、`stop_task`、`note_task`、`ignore` 成功后当即结束本轮，不再多跑一步空 LLM 调用。
- **R3.3 微信短气泡首条先弹与一步直出快路径**：当无需二次声带改写（如默认自然语气且主模型已给出合规短气泡、或无独立声带差异）时 0ms 一步直出；需要 `VoiceRenderer` 多气泡润色时改为 `streamText` 按行流式切分——第 1 条气泡一生成完毕立即落库推送 `message.created` 先行弹出，后续气泡生成完通过 `message.updated` 平滑追加。
- **R3.4 AI 自动分析与步内即时改道**：为 Router 的 `attach`（或 `steer_task`）增加 `interrupt?: boolean` 能力，当 AI 识别用户话语意在紧急阻止或更改运行中任务方向（如“先别删旧文件”）时，在后台直接中止该 Ticket Worker（及活跃 `subagent`）的当前在途 step（不标记任务 `ended`，保留 `<interrupted_calls>` 标记）并携新指令立即进入下一步。

## 4. 验收标准（Acceptance Criteria）

1. **沙箱与 At-Most-Once**：`sandbox.mode = 'all'` 下批准的 Shell 必带 Docker 容器包装；`plugin:*` / `source:*` 审批在模拟重启后不跑新 Worker turn 即可成功批准执行 1 次；遗留 `'executing'` 记录在 `recover()` 后变为 `'interrupted'`、不重跑命令且 `{ wake: true }` 唤醒会话；`subagent` 遇待决审批不早退。
2. **链式召回与产物不丢**：20,000 字工具输出 Spill 后，`recall('ses_...')` 的 300 字摘要包含完整 `blob_*` ID，`recall('tkt_...')` 包含 `ses_*` 与 `art_*`；并发 ≥2 未投递工单且 `reply` 漏传 `ticket_id` 时返回明确工具错误提示而非静默丢附件。
3. **世代游标与合盖自愈**：携带同 `bootId` 游标重连 `/v1/events` 精确补发增量且按 RBAC 过滤，旧 `bootId` 或越界游标首帧收到 `event: reset`；收到 `reset` 后僵尸 `routerState`/`workerState` 立即归零，`ended` 工单正常展示成果节点；已登录态刷新遇 `Failed to fetch` 不卸载 `<Shell>` 不丢草稿，`online`/`visibilitychange` 恢复后自动刷回连接；仅 `['chat', 'approvals']` Token 可正常获取并点击连续多张审批卡。
4. **轻聊秒回与 AI 改道**：后台定时任务/报告执行期间不阻塞前台会话且侧聊 `stop` 不误杀主聊；`start_task`/`attach` 单步即止；多气泡声带流式生成时第 1 条气泡早于全段完成前落库推送；AI 调用 `attach({ interrupt: true })` 可在步内即时中止在途 Worker step 并无缝衔接收件箱新指令且不关闭 Ticket。
5. **全量质量门禁与收尾**：`pnpm check`（11 个工作区 `typecheck` + 全量 Vitest 单测 + `harness.test.ts` 双语/依赖护栏 + 生产构建）与 `pnpm eval` 100% 通过；保留 `docs/14-muse-superagent-audit.md`，按 PR 1 / PR 2 / PR 3 完成干净本地 Git Commit（不 push）并归档 Trellis 任务。

## 5. 明确排除范围（Out of Scope）

- 不在主聊天流 UI 内嵌运行中任务进度胶囊（`WorkingLine` 保持不挂载，主任务进度维持在右侧「活动」面板）。
- 不在前端输入框增加需要用户手动点选目标任务或手动点击打断调整的繁琐选择器。
- 不将聊天回复改为 ChatGPT 式单气泡逐字蹦字的机器流式风格。
- 不自动 `git push` 到远端仓库。
