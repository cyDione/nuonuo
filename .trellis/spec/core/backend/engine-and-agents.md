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

## 4. 受限邮件跟进状态机（`packages/core/src/followup.ts`, DB Migrations `16`/`17`/`19`）

- **单线程只读与主人直聊登记门禁**：
  - 仅限站内对话主人直聊（`ticket.threadId.startsWith('webchat:')`，触发器满足 `trigger.human && trigger.source === 'webchat' && trigger.actor === 'owner'`，且原信链接/线程 ID 与可选 `anchor_message_id` 必须出现在该工单的主人原始消息中）才能登记跟进；Gmail `allowedSenders` 或 `triggerLabel` 绝不可登记。
  - `start_task({ purpose: 'followup' })` 写入 `mandate.purpose = 'followup'`，Worker 使用 `FOLLOWUP_WORKER_PROMPT`、不挂载常规记忆/扩展上下文并强制 `taint`，代码层硬过滤为**仅挂载 `followup_register`、`report`、`handback` 3 个工具**（零 `shell`、文件、网络、浏览器、Gmail 写/搜、Subagent 与记忆工具）；存在活跃跟进期间，Worker `report('ready' | 'dropped')` 自动转为 `'waiting'` 以保持工单开启而不空转，工单停止/结束时 `cancelFollowupsForTicket` 在同一事务内取消未结跟进并删队。
  - 邮件读取经 Gmail 内部非公开只读桥（`POST followup/read` → `FollowupGmailReader`）仅读取绑定的单条 `threadId`，绝不搜索、列举、读取附件、写远端 Gmail 草稿或发信。
- **起草后二次查信、版本 CAS 单卡交付与 `afterCommit` 去重**：
  - 部分唯一索引 `followups_ticket_active`、`followups_target_active`、`followups_origin_trigger`、`followups_idempotency`（迁移 `17`）仅约束活跃状态 `ACTIVE_FOLLOWUP_STATUSES`（`'waiting' | 'checking' | 'needs_decision' | 'unverifiable' | 'draft_delivered'`），终态记录不阻塞新委托。
  - `claim(id, expectedVersion)` 原子 CAS 抢占 `'waiting' -> 'checking'`；`createFollowupRunner` 在事务外依次执行只读查信 + `classifyFollowupThread` 规则分类 → 受限无工具纯文本起草（`sanitizeFollowupExcerpt` 剥离私钥/凭据并包裹 `<untrusted_email>`） → **起草后二次只读查信**（起草期间若收到目标回复或状态变化立即覆盖草稿）。读取失败一律归为 `unverifiable`（网络瞬断按 `+2m`、`+10m` 最多重试 2 次），绝不当作未回复；重启恢复时逾期 `>= 24h`（`FOLLOWUP_OVERDUE_LIMIT_MS`）直接转 `needs_decision` 不自动补跑。
  - 结果通过 `guardClaimed` 版本复核后递增 `version`，由 `deliverResultMessage` 创建或原地更新单张站内结果消息（复用 `resultMessageId` 的 `messages.meta.followup`，单约定至多一卡，横幅固定 `appOnly: true` 不泄正文/地址）；所有状态变更（`reschedule` / `restartFromAnchor` / `redraft` / `cancel` / `markHandled` / `setSettings`）均强制校验 `expectedVersion` 并调用 `syncResultCard` 同步卡片 `meta.followup`，同时通过 `notifyTickets` 在 `store.afterCommit()` 内按 `ticketId` 去重发 `ticket.updated`。
- **确定性休假返岗推荐（迁移 `19` `recommended_due_at` / `recommended_reason`）**：
  - `parseVacationReturnDate` 仅接受休假自动回复中**唯一一个显式带 4 位年份（2000–2100）的合法日期**，`vacationRecommendation` 按约定自身 `timezone` 解析为返岗次日 `10:00`（须晚于 `checkedAt` 且无夏令时歧义）；年份缺失、相对日期、多日期并存或夏令时歧义一律返回 `undefined`，**严禁编造返岗日期**。

## 5. 事项摘要归并与五范围后台暂停围栏（`digest.ts`, `pause.ts`, `daemon/pauses.ts`, Migration `18`）

- **`Matters` 稳定业务键归并（`packages/core/src/digest.ts`）**：
  - 普通变化按 `(matter_key, source, scope)`（`UNIQUE INDEX matters_identity`）归并，缺失 `matterKey` 时回退 `feed:${feedId}` 或独立 `standalone:mat_*`，绝不跨事项误合并。
  - `record()` 按 `(eventAt, eventSeq)` 严格单调防乱序：旧事件（`'stale'`）与重复重放（`'duplicate'`）零覆盖、零重推；新事实递增 `version` 并记录核实时间 `checkedAt`，条件不再满足（`qualify === false`）置 `'resolved'`。
  - `pending()` / `consume()` 过滤掉 `version <= notifiedVersion`、`readAt !== null`、`validUntil <= now`（顺带置 `'expired'`）及关联 `feed` 已 `dismissed` 或 `reaction === 'down'` 的记录（仅打开动态页清 `seen` 红点不消耗待汇总事项）；无有效事项时零通知。静音 `muted` 仅静默普通提醒弹窗，不停止后台核查、站内手动汇总（`consumeDigestResult('manual')`）或专用审批通知。
- **`PauseRegistry` 五范围围栏与恢复游标推进（`pause.ts`, `daemon/pauses.ts`, `sources/registry.ts`, `sources/routines.ts`）**：
  - 持久化 `background_pauses`（`UNIQUE(scope_key) WHERE active = 1`）与单调代数 KV `'background:pause:epoch'`，覆盖 `PauseKind = 'source' | 'followup' | 'routine' | 'proactive' | 'task'` 五范围（`isFollowupPaused` 级联检查 `followup` + `source` + `task`；`isRoutinePaused` 检查 `routine` + `source:cron`；`isProactivePaused` 检查 `proactive:*` + `proactive:<source>`）。
  - **暂停即停在途**：`PauseService.pause` 原子落库、退回 `'checking'` 跟进并删队列 `followup.due` / `proactive.screen` effects、清空被暂停 `task` 待处理收件箱；随后调用 `followups.abortInFlight`（通过 `AbortSignal` 中止在途 Gmail 读取与模型起草请求）、`agents.cancel` 中止运行回合、`sources.syncPaused` 停用来源轮询（旧 `AbortController` 记入 `pausedStops` 拦截迟到回调）。已交付结果卡原样保留。
  - **恢复只查现状不补积压**：`PauseService.resume` 对授权失效或已停用来源保持停读（未交付 `waiting`/`checking` 跟进标 `unverifiable`，已交付卡片 `preserved` 零覆盖）；正常恢复的来源传 `{ resumed: true }` 先推进游标跳过暂停期积压（如 Gmail `pendingResumeSync -> advanceResumeCursor` 推进 `historyId`、`Routines.skipMissed` 推进 `lastFiredAt = now`、`Followups.resumeAfterPause` 与 `Engine.resumeAfterPause` 仅按当前状态核实/唤醒一次）。
  - **`isForced` 手动回合豁免**：被暂停 `task` 拒绝非 `webchat` 外部事件与后台自唤醒，但主人在 `webchat` 主动发往该工单的消息由 `Engine.deliver` 传 `{ force: true }`，使 `AgentRuntime.isForced(sessionId)`（含派生 Subagent）在 `Engine.report` / `handback` 中放行手动回合（`Routines.runNow` 手动运行同理豁免）。

## 6. 普通决策推荐校验、逐题作答与稍后处理（`model.ts`, `engine.ts`, `daemon/app.ts`）

- **`normalizeHumanAction` 代码层边界净化**：在 `Engine.report()` 入库与 `Engine.ticket()` / `tickets()` 读取双边界执行——`kind === 'handoff'` 永不保留推荐字段；`recommended` 必须精确命中去重后的 `options`（≤6 项）或 `surfaceChoiceValues(surface)`，不匹配或历史脏数据自动剥离 `recommended` / `reason` 退化为普通问题；工单已有未结 `attention.kind === 'handoff'` 时不被后续普通提问覆盖。
- **逐题独立作答与稍后处理**：
  - `Engine.answerAttention(ticketId, { text?, option? })`（`POST /v1/tickets/:id/answer`，`tasks:write`）：拒绝已结束、无 `attention` 或 `kind === 'handoff'` 的工单，校验 `option` 必属当前有效选项后仅以 `replyTo: ticket.id` 投递该工单，绝不吞掉同对话其他工单的问题、接管或审批。
  - `Engine.deferAttention(ticketId)`（`POST /v1/tickets/:id/attention/defer`，`tasks:write`）：拒绝 `kind === 'handoff'` 与存在 `pending` 审批的工单，写入 KV `attention:deferred:${ticketId}` 收起对话内打断，保留工单在待办列表中的状态与版本。

## Scenario: Proactive Follow-ups, Scoped Background Pauses & Per-Ticket Decision Routing

### 1. Scope / Trigger
- Trigger: 修改 `packages/db`（迁移 `16..19`）、`packages/core/src/{followup,digest,pause,model,engine,agents}.ts`、`packages/sources/src/{registry,routines}.ts`、`packages/plugins/src/gmail.ts` 或 `apps/daemon/src/{pauses,notices,app}.ts` 中跟进状态机、事项摘要、后台暂停围栏或工单问答/延期接口时触发。

### 2. Signatures
- DB Migrations `16` / `17` / `18` / `19`: `followups`（含活跃部分唯一索引、补发锚点列、`recommended_due_at` / `recommended_reason`）、`matters`（`UNIQUE(matter_key, source, scope)`）、`background_pauses`（`UNIQUE(scope_key) WHERE active = 1`）、`feed` 扩展列
- `Followups.register(input: RegisterFollowupInput): RegisterFollowupResult`
- `Followups.claim(id: string, expectedVersion: number, at?: number): ClaimResult`
- `Followups.reschedule / restartFromAnchor / redraft / cancel / markHandled`（均要求 `expectedVersion: number`）
- `parseVacationReturnDate(text: string): { year: number; month: number; day: number } | undefined`
- `Matters.record(input: MatterRecordInput): MatterRecordResult` & `Matters.consume(opts?): Matter[]`
- `PauseRegistry.pause(scopes: PauseScope[], by?: string): BackgroundPause[]` & `PauseRegistry.resume(scopes?: { kind: PauseKind; targetId: string }[]): BackgroundPause[]`
- `AgentRuntime.isForced(sessionId: string): boolean`
- `normalizeHumanAction(action: HumanAction): HumanAction`
- `Engine.answerAttention(ticketId: string, input: { text?: string; option?: string })` & `Engine.deferAttention(ticketId: string): void`

### 3. Contracts
- `POST /v1/tickets/:id/followup/{reschedule,cancel,handled,redraft,restart}` → 请求体必带 `version: number`（`tasks:write`；`redraft` 额外要求 `chat`）；响应 `{ followup: TicketFollowupSummary, ticket: TicketView }`（仅具 `chat` 权限设备才返回 `threadUrl` 与跟进工单 `latestReport`/`attention`）。
- `GET /v1/attention` / `POST /v1/attention/preview` / `POST /v1/pauses` / `POST /v1/pauses/resume` → 管理暂停范围与静音影响预览；`POST /v1/pauses/resume` 省略 `scopes` 表示恢复全部活跃范围，显式传空数组 `scopes: []` 视为非法参数。
- `POST /v1/tickets/:id/answer` → Request: `{ text?: string; option?: string }`；Response: `{ ok: true, triggerId, messageId, deliveredTo }`。
- `POST /v1/tickets/:id/attention/defer` → Response: `{ ok: true, ticket: TicketView }`（含 `attentionDeferredAt: number`）。

### 4. Validation & Error Matrix
- 非 `webchat` 主人直聊触发、线程/原信 ID 未出现在主人原始消息、或试用开关未启用（`!enabled || halted`）调用 `Followups.register` → `DomainError('forbidden' | 'invalid')` → HTTP `403` / `400`（工具层返回 `{ ok: false, error }`）。
- `Followups` 任一写操作 `expectedVersion !== f.version` 或状态不满足前置条件 → `DomainError('conflict')` → HTTP `409`。
- `POST /v1/pauses/resume` 传入 `{ scopes: [] }` → `DomainError('invalid')` → HTTP `400`。
- `POST /v1/tickets/:id/answer` 传入不在当前 `attention.options` / `surface` 中的 `option` → `DomainError('invalid')` → HTTP `400`；目标为 `handoff` 或无待答问题 → `DomainError('conflict')` → HTTP `409`。
- `POST /v1/tickets/:id/attention/defer` 目标处于 `attention.kind === 'handoff'` 或存在 `pending` 审批 → `DomainError('conflict')` → HTTP `409`。

### 5. Good/Base/Bad Cases
- Good: 跟进起草期间对方恰好回了「收到」，起草后的二次只读查信检出 `target_reply`，丢弃草稿并静默转为 `replied_silent`，零卡片打扰；暂停 Gmail 来源期间中止在途读取，恢复后先推进 `historyId` 跳过积压再对到期约定查一次现状。
- Base: 休假回执写明「将于 2027-01-05 返岗」，确定性生成次日 `10:00` 推荐时间与一句理由；回执仅写「下周回来」时 `recommendedDueAt` 为空，退化为普通改期/结束选项。
- Bad: 为 `purpose: 'followup'` Worker 挂载通用 `shell`/`gmail_draft` 工具；在 `setSettings` 或 `redraft` 递增 `followups.version` 时忘记 `syncResultCard` 导致原对话卡片点按钮恒报 `409`；或在恢复暂停时回放暂停期间错过的多个定时周期与历史邮件积压。

### 6. Tests Required
- `packages/core/src/{followup,digest,pause,engine}.test.ts`：断言单线程只读门禁、3 工具硬限制、起草后二次查信防误催、版本 CAS 与 `syncResultCard` 同步、休假 4 位年份确定性推荐与无年份防编造、`Matters` 乱序/重放抑制、五范围暂停与 `isForced` 手动豁免、`normalizeHumanAction` 无效建议剥离及逐题作答不吞接管/审批。
- `packages/sources/src/registry-pause.test.ts` & `apps/daemon/src/{app,notices,proactive-followup-integration}.test.ts`：断言 `AbortSignal` 在途请求中止、恢复推进游标跳过积压、未授权来源保持停读且保留已交付结果卡、跨版本数据库（`v15 -> v19`）升级兼容。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：起草完成后直接落库发催信草稿卡，未做二次查信；或更新 followups.version 时未同步已有卡片 meta
const draft = await drafter.draft({ followup, excerpts })
deliverResultMessage(followup, draft)

// 错误 2：被暂停工单在 Engine.report 一刀切丢弃全部汇报，连主人在 webchat 手动发起的强制回合也吞掉
if (this.isTicketPaused(ticketId)) return { rejectedFiles: [] }
```
#### Correct
```ts
// 正确 1：起草后二次只读查信复验，状态递增版本时同步 syncResultCard 并在 afterCommit 去重通知
const second = await read(followup, signal)
const again = classifyFollowupThread(followup, second)
if (again.kind !== 'no_reply') return again
this.syncResultCard(f, { version: nextVersion, status: 'waiting', recommendedDueAt: null, recommendedReason: null })

// 正确 2：仅拦截后台迟到汇报，放行 runtime.isForced(ticket.sessionId) 的主人 webchat 手动回合
if (this.isTicketPaused(ticketId) && !this.runtime.isForced(ticket.sessionId)) return { rejectedFiles: [] }
```
