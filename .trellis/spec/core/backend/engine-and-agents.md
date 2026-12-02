# `@nuonuo/core` 引擎与 Agent 边界规范

## 1. `Engine` 作为唯一领域写入口（`packages/core/src/engine.ts`）

- 所有对 `threads`、`triggers`、`tickets`、`subscriptions`、`assignments`、`reports`、`conversations`、`messages`、`artifacts` 的写操作均由 `Engine` 统一收口，包在 `store.atomic()` 内并在提交后发 `Bus` 事件与会话唤醒。
- **消息路由规则**：
  - Watchdog 对话 → `ses_watchdog`。
  - 侧聊（非主对话）且恰好有 1 个进行中工单（或显式 `replyTo`）→ 直投该 Worker，同时向 Router 发非唤醒 `followup`。
  - **主对话（`mainConversation()`）严禁直投捷径**，一律先经过 `ROUTER_SESSION`。
  - 未直接点名的外部触发 → `fastPath()` → 可选慢路径 `Screener` → `auto` 模式下推 `<proactive>` 到 `ROUTER_SESSION`（永不绕过 Router）。
- **回复幂等与去重**：`reply()` 按 `callId` 或 60 秒内连续相同助手文案去重；工单交付物（`Delivery`）经 KV `ticket:delivered:${ticketId}` 保证仅附带一次；工作目录选择 `chooseDirectory()` 必须先 `realish` 解符号链接再比对 `workspaceRoots`。
- **工单阶段互斥计算**：`stage(ticket)` 按严格优先级取首个命中：`person/approve` > `person/answer` > `person/blocked`/`person/failed` > `working` > `queued` > `idle` > `ended`。

## 2. Router / Worker / Subagent 结构性工具边界（`packages/core/src/agents.ts`）

1. **Router 结构性无执行工具（不可突破红线）**：
   - `router`（`ses_router`, `pool: 'router'`, `maxSteps: 30`）**永不挂载** `shell`、`job_status`、`job_stop`、`local_shell`、`read_file`、`write_file`、`edit_file`、`list_dir`、`find_files`、`move_path`、`view_image`、`web_fetch`、`web_search`（由 `apps/daemon/src/harness.test.ts` 自动守卫）。
   - 任何需执行工具的工作必须经 `start_task` / `start_silent_task` 派发给隔离 Worker。
2. **扩展工具绝不可覆盖内置工具**：
   - `registerAgents` 中必须**先展开扩展工具、后展开内置工具**：`{ ...(ext.routerTools?.() ?? {}), reply, ... }` 与 `{ ...(ext.workerTools?.(ticket, ctx) ?? {}), ...fsTools(...), ...shellTools(...), ... }`。
3. **即时通讯字数硬卡控**：
   - `reply` 与 `message_owner` 在聊天渠道（`engine.isChatSource`）强制校验 `chatLength(bodyText) <= CHAT_LIMIT`（120 词；显式 `detailed: true` 时放宽到 `DETAILED_LIMIT = 600`）。
4. **Router 兜底与单步早停**：
   - `wrapSpeaking` 跟踪本轮是否成功发言；若本轮应答却只输出纯文本未调发言工具，推一次 `<unsent>` 提醒。
   - `onTurnError` 指数退避重试 3 次（5s / 10s / 20s），耗尽后向未答复的主人对话写入兜底错误消息。
   - `afterStep` 在终结性聊天工具（`reply`、`mood_sync`、`react`、`remember`、`update_instructions`、`update_proactive`）成功且有 `reply` 交付文本时返回 `{ stop: true, assistantText }`，既省一步 LLM 调用，又把声带层真实发出的措辞同步回 Router 历史。
5. **Worker 与 Subagent**：
   - Worker（`maxSteps: 150`）不直接对主人说话，通过 `report` 汇报；静默主动任务使用 `PROACTIVE_WORKER_PROMPT` 且不挂载 `localApps` 工具；最多并发 4 个 Subagent（`maxSteps: 60`）。
   - 链式召回注册 `tkt`、`trg`、`cnv`、`thread`、`ses` 解析器（与内置 `blob` 并列）。

## 3. Watchdog 外部控制环（`packages/core/src/watchdog.ts`）

- 独立会话 `ses_watchdog`（`pool: 'router'`, `maxSteps: 12`）与独立对话（`source: 'watchdog'`）。
- **零 token 确定性探针（`probe()`）**：检测 `stuck`（运行态静默 >10m）、`loop`（连续 >=4 次相同工具调用）、`many_steps`（>60 步）、`expensive`（`usage_ledger` >3M tokens）、`stalled`（`progress` 汇报且空闲 >30m 无运行作业/收件箱）以及系统异常，通过 KV `watchdog:seen:...` 去重（`quietMs = 30m`）。
- **零 token Router 自愈（`healRouter()`）**：`ses_router` 卡死超 10m 自动取消重试，空闲但有输入等待超 2m 自动唤醒。
- Watchdog 仅能 `nudge_task` / `restart_task` / `notify_owner` / `list_tasks` / `recall`（及可选纠正工具），不直接停止主人任务。
