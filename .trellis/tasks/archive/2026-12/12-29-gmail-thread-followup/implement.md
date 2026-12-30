# Implementation Plan — P1 指定 Gmail 邮件到期跟进（AC-01 ~ AC-08）

- **Active task**: `.trellis/tasks/12-29-gmail-thread-followup`
- **Parent task**: `.trellis/tasks/12-29-proactive-followup`（三期总任务：P1 指定邮件跟进 → P2 合并普通提醒 `12-29-attention-digest-pause` → P3 带建议的决策 `12-29-decision-approval-handoff`）
- **产品规格与设计依据**: 《糯糯主动跟进方案》v1（`art_01MAZSPNVHC4D49CV42S9YKC8S`）、父任务 [prd.md](../12-29-proactive-followup/prd.md) / [design.md](../12-29-proactive-followup/design.md) 及本任务已定稿 [prd.md](./prd.md) / [design.md](./design.md)，目标覆盖 **AC-01 至 AC-08**
- **代码基线与工作区**: `/Users/wuchunyu/Documents/MyProjects/nuonuo`（`main@4c11e05` + P3-AC12 已验收未提交增量，三期及 P1 内各阶段**共用原工作区依次串行实施**）
- **验证等级**: **L**（跨 `db` / `core` / `plugins` / `daemon` / `client` / `web` 六包核心行为、`/v1` 协议扩展与 SQLite 迁移兼容）
- **当前状态**: `in_progress`（主人已批准三期一次性实施，见父任务 [decisions.md](../12-29-proactive-followup/research/decisions.md)；**P1 L 级技术验收通过**，`AC-01` ~ `AC-08` 离线隔离模拟与独立只读复审已全部闭环；按三期合并交付约定保留活动状态，正式交接进入 `P2` `12-29-attention-digest-pause`）

---

## 1. 范围边界、现场保护与架构红线

### 1.1 首期（P1）严格范围与非目标（防扩大范围 / 防另造阻塞）
1. **只做「指定已发 Gmail 邮件等对方回复」**：
   - 仅接受主人在糯糯主聊或侧聊（`webchat`）中的明确请求；支持已关联邮件、原信链接或可唯一定位的邮件引用；
   - 同名联系人、多候选线程、时区/夏令时歧义合成**一次询问**；无法唯一定位则拒绝安排，**不扩大到全邮箱模糊搜索**；
   - 判断严格以绑定原线程（`threadId`）为限，另起主题回复、其他邮箱及「报价内容是否满意」不在首期承诺内。
2. **只读 Gmail、催信草稿仅在站内展示**：
   - 到期及线索核实仅调用 Gmail 只读接口读取绑定线程（含 `SENT` 已发邮件以识别主人补发，排除未发 `DRAFT`）；
   - 催信草稿**仅写入发起请求的糯糯站内对话卡片**，**无发送按钮，严禁调用 `gmail_draft` 写入 Gmail 草稿箱，严禁通过来源 `send` 回发邮件**。
3. **跨期边界（不抢跑 P2 / P3）**：
   - 本任务仅实现 P1（`AC-01` ~ `AC-08`），为后续同工作区串行实施的 P2（普通提醒合并、晨报去重、「静音」与「暂停后台检查」`AC-09` ~ `AC-10`）和 P3（`HumanAction` 推荐项、外部写入审批参数绑定、浏览器接管隔离 `AC-11` ~ `AC-12`）留好干净持久化字段与通知事件边界，不在 P1 提前耦合 P2/P3 逻辑。

### 1.2 原工作区现场保护与既有任务冲突规避
1. **禁止回滚或覆盖既有未提交内容**：
   - 当前原工作区存在已修改的 `.trellis/config.yaml` 以及进行中的侧栏布局任务 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/`（`status: in_progress`）。
   - 全程**严禁执行** `git reset`、`git checkout -- .`、`git clean`、`git stash` 等破坏现场操作，**严禁修改或覆盖** `.trellis/config.yaml` 与 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/`。
2. **与进行中的 `12-15` 侧栏布局任务边界隔离**：
   - `12-15-adaptive-chat-width-and-pane-collapse` 是独立进行中任务，**不将其未合入的布局改动作为 P1 的开发前置条件**，避免另造阻塞。
   - P1 阶段三修改 `apps/web/src/RightPane.tsx`、`apps/web/src/tasks.tsx` 及聊天结果卡组件时，按**工作区当前实际已存在的容器与卡片样式**实现流体自适应宽度与窄屏按钮换行（`flex-wrap`），同时不修改、不覆盖 `12-15` 任务目录及既有未提交项。

### 1.3 `AGENTS.md` 六条不可突破红线检查单
- **Router 结构性无执行工具**：`router` 不挂 Gmail 读取/检索或跟进执行工具，一律通过 `start_task` 交受限 Worker 核实登记。
- **安全边界写死在代码层**：登记/复核执行路径结构性剥离 `gmail_draft`、`shell`、`job_*`、文件写入、`browser`、`web_fetch` 及外部转发工具；API Key 与 OAuth Refresh Token 留在凭据层，绝不进模型上下文或 Worker 环境变量。
- **扩展工具不覆盖内置工具**：保持 `registerAgents` 先扩展后内置展开顺序不变。
- **记忆信任隔离**：邮件正文仅作判别/起草证据数据；跟进及邮件相关路径若产生记忆候选，代码层强制进 `pending`（`trust: 'external'`），零直接写入 `active` 长期记忆。
- **数据库变更向后兼容迁移**：`packages/db/src/schema.ts` 新增表/索引必须在 `packages/db/src/migrations.ts` 尾部**按届时实际下一编号顺序追加增量迁移**（不硬编码固定序号，不改既有迁移），确保旧库平滑升级。
- **Prompt 与代码分工**：`prompts.ts` / `voice.ts` 仅管澄清与催信语感；版本幂等、双次复核、限次重试、RBAC 分权与防注入卡控全部由代码与事务保证。

---

## 2. 依赖关系与跨层接线设计

### 2.1 三期整体与 P1 内阶段串行依赖
- **全局三期顺序**：`12-29-gmail-thread-followup`（P1，本任务） → `12-29-attention-digest-pause`（P2） → `12-29-decision-approval-handoff`（P3），共用原工作区串行推进。
- **P1 内三阶段顺序**（对齐方案 v1 第 4 节「实施顺序」）：
  - **Stage P1-S1**（数据迁移、持久化跟进状态机、`Effects` 到点调度、Watchdog 豁免与模拟回放内核）
  - `→` **Stage P1-S2**（Gmail 只读线程核查、受限登记/复核边界、双次复核起草与故障降级）
  - `→` **Stage P1-S3**（`/v1/tickets` 摘要与跟进操作 API、RBAC 权限隔离、右侧活动栏/站内结果卡双语 UI 与通知护栏）

### 2.2 单向包依赖守卫（`harness.test.ts` 约束）
```
packages/db
  ↓
packages/core       （定义 MailFollowup 领域模型、状态机与抽象 ThreadVerifier 只读接口，不引入 @nuonuo/plugins）
  ↓
packages/plugins    （gmail.ts 实现绑定线程只读拉取：threads.get + messages.get，含 SENT 标签与自动回复头提取）
  ↓
apps/daemon         （runtime.ts 注入 Gmail 只读核查器与 Effects 处理器；app.ts / views.ts / v1-rbac.ts / notices.ts 暴露接口与通知）

packages/client     （零内部后端依赖，同步 /v1 可选 followup 类型与操作 SDK）
apps/web            （零 @nuonuo/* 依赖，走 connection.ts / api.ts /v1/* + tx() 双语）
```

### 2.3 Trellis 上下文清单状态（Phase 1.3 已就绪 / Phase 1.4 待审批门禁）
上下文直接采用 Trellis 已通过 `task.py validate` 校验的实质规范条目（`implement.jsonl` 9 条、`check.jsonl` 7 条），**不额外要求每份清单逐项收齐所有包的 `index.md`**（内联平台在 Phase 2 按需通过 `trellis-before-dev` 读取对应实质规范）：
- `implement.jsonl` 已注入：
  - `.trellis/spec/core/backend/engine-and-agents.md`、`.trellis/spec/core/backend/security-and-memory.md`
  - `.trellis/spec/db/backend/database-guidelines.md`
  - `.trellis/spec/plugins/backend/plugin-guidelines.md`、`.trellis/spec/sources/backend/channel-and-auth.md`
  - `.trellis/spec/daemon/backend/http-sse-and-errors.md`、`.trellis/spec/daemon/backend/auth-and-rbac.md`
  - `.trellis/spec/web/frontend/type-safety-and-i18n.md`、`.trellis/spec/client/sdk/client-guidelines.md`
- `check.jsonl` 已注入：
  - `.trellis/spec/core/backend/quality-guidelines.md`、`.trellis/spec/db/backend/quality-guidelines.md`
  - `.trellis/spec/plugins/backend/plugin-guidelines.md`
  - `.trellis/spec/daemon/backend/auth-and-rbac.md`、`.trellis/spec/daemon/backend/quality-guidelines.md`
  - `.trellis/spec/web/frontend/quality-guidelines.md`、`.trellis/spec/web/frontend/type-safety-and-i18n.md`

---

## 3. 分阶段实施清单（Ordered Execution Checklist）

### 前置门禁：Phase 1.4 规划审批与激活（Main / TaskLead 执行）
- [x] `prd.md`、`design.md` 与本 `implement.md` 完成定稿对齐。
- [x] `implement.jsonl` / `check.jsonl` 完成规范条目配置并通过 `python3 ./.trellis/scripts/task.py validate 12-29-gmail-thread-followup`。
- [x] 用户已批准三期一次性实施（见 `../12-29-proactive-followup/research/decisions.md`），任务状态已切换为 `in_progress` 并依次完成 `P1-S1`、`P1-S2`、`P1-S3` 首轮开发及 `P1-R1` 首轮独立只读复核。
- [x] 完成 `P1` 综合返修（修复 `B1`、`B2`、`M1`、`M2`）并通过 `P1-R1` 第四轮只读复审，终验通过并交接至 P2。

---

### Stage P1-S1：持久化跟进记录、延迟调度、取消/改期与模拟线程回放内核
**范围**：`packages/db/src/{schema.ts,migrations.ts,effects.test.ts}`、`packages/core/src/{followup.ts(新增),followup.test.ts(新增),engine.ts,watchdog.ts,watchdog.test.ts,model.ts,index.ts}`

1. **数据库表结构与增量迁移（`packages/db`）**
   - [x] 在 `schema.ts` 与 `migrations.ts` 尾部**按届时实际下一编号追加**向后兼容跟进持久化表（首轮已追加迁移 `16`；返修按下一迁移号 `17` 追加补发锚点列与活跃唯一索引，严禁动迁移 `16`）：
     - 核心字段：`id`、`ticketId`（外键关联 `tickets.id ON DELETE CASCADE`）、`conversationId`（发起请求的主聊/侧聊 ID）、`originTriggerId` / `idempotencyKey`（原始主人授权指令引用与重放幂等键）、`source`（首期固定 `'gmail'`）、`accountEmail`（绑定已授权邮箱）、`threadId`（原线程 ID）、`anchorMessageId` & `anchorSentAt`（起点已发原信 ID 与时间戳）、`targetEmail` & `targetLabel`（目标等待回复人地址与展示名）、`subject` & `threadUrl`（脱敏标题与原信跳转链接）、`dueAt`（绝对 UTC 毫秒时间戳）与 `timezone`（用户指定原时区 IANA 标识）、`quietAnomaly`（用户是否要求「只在没回时提醒」布尔标记）、`status`（`waiting` | `checking` | `draft_delivered` | `replied_silent` | `replied_expired` | `needs_decision` | `unverifiable` | `cancelled` | `handled`）、`outcomeReason` / `detail`（如自动回执、第三人回复、主人补发时间、撤权/断网原因、草稿生成失败标记）、`version`（单调递增整数，初始 `1`）、`attempts`（临时故障重试计数）、`lastVerifiedAt`、`resultMessageId`、`createdAt`、`updatedAt`。
     - 约束与索引：按 `ticket_id` 索引并由事务守卫「首期每个任务至多一条有效（等待/待决）跟进」；**按 `(account_email, anchor_message_id, target_email)` 建立同一账号、原信、目标活跃防重索引/约束（必须包含 `anchorMessageId`，严禁用 `threadId` 代替原信，确保同一线程内两封不同已发信可各自独立跟进或按补发新原信重建而不误合并）**；另按 `(account_email, thread_id)` 建立普通查询索引供来信线索匹配。
   - [x] 预留试用开关与脱敏观测统计（存于 `kv` 或轻量统计结构，默认关闭 `enabled: false`、含紧急停用标记 `halted`）：仅记录跟进事件类别、触发/交付次数、失败分类与关联模型用量（`usageLedger`），**绝不记录邮件正文、草稿正文、令牌或账户凭据**；停用时取消新调度、推进在途版本失效，保留历史记录与**人工重设入口**。

2. **事务化登记、版本认领、改期、取消与中断恢复（`packages/core`）**
   - [x] **登记来源硬校验与防重（`AC-01`, `AC-07`，返修待补 `M2` 终态后再委托边界）**：
     - 必须核对原始来源与操作主体：仅主人在站内主聊/侧聊的直接请求（`isOwnerChat` / `source === 'webchat'`）可登记；**Gmail 允许发件地址（`allowedSenders`）和派活触发标签（`triggerLabel`）绝不构成主聊登记授权**；
     - 相同主人指令重放（同 `originTriggerId` / `idempotencyKey`）直接幂等返回既有跟进记录；
     - 同一任务已有有效跟进，或**同一 `(accountEmail, anchorMessageId, targetEmail)`**（严格按指定已发原信 `anchorMessageId`，绝不用 `threadId` 代替）已有活跃跟进时，展示已有约定摘要供用户改期，拒绝重复建卡；**同一线程内两封不同已发信（不同 `anchorMessageId`）允许分别判断，避免误合并**；
     - 在同一 SQLite 事务（`store.atomic`）内写入 `followups` 行并调用 `effects.enqueue('followup.due', followup.id, { followupId: followup.id, version: followup.version }, dueAt - now)`。
   - [x] **安静等待与 Watchdog 豁免（`AC-02`）**：
     - 等待期原 `Ticket` 处于 `idle` 加跟进摘要，无常驻运行会话、无定时轮询、无模型调用；同任务若同时存在真实待批 `approval`，审批保持独立优先可见；
     - 更新 `packages/core/src/watchdog.ts`：当任务关联有处于 `waiting` 且拥有明确未来唤醒时间 `dueAt` 的有效跟进、且 `session.state === 'idle'` 时，`probe()` 绝不误报 `stalled`；而当到点复核/起草会话实际处于 `running` 且超时卡住时，`stuck` / `loop` 探针照常生效。
   - [x] **按版本认领（Claim）、并发失效与 P2 暂停钩子预留（`AC-03`, `AC-06`）**：
     - 到期只唤醒原约定并**按版本原子认领**（`waiting` → `checking`，记录认领时刻以支持认领中断后的崩溃恢复与重放），认领时重新校验：原任务未停、原始授权有效、来源未停、绑定账号未变**且未处于后台暂停态**（预留 `isPaused` 窄钩子，默认 `false`，供 P2 `12-29-attention-digest-pause` 在调度、来信复核、重试、模型调用前与交付前统一接入）；
     - 改期、取消、停止原任务（核准 `engine.stopTask` 路径，以及删除或清空原对话）、撤权/换号均必须在同一事务推进持久化 `version + 1`（或置终态）并 `effects.cancel`，**绝不能只删除 `effects` 队列行**；
     - 飞行中旧副本拦截：任何异步核查或模型起草返回后、落库前，必须在事务内重读校验当前 `version === expectedVersion`、权限有效且无新冲突事件；不匹配则静默丢弃迟到结果，保证过期版本**零穿透**、有效版本**至多一张结果卡**。
   - [x] **重启恢复与临时故障退避（`AC-02`, `AC-05`, `AC-06`, `AC-08`）**：
     - 服务启动恢复扫描活跃 `waiting` / `checking` 跟进：若 `now >= dueAt` 且逾期 `< 24 小时`，立即入队一次只读现状核实后再决定交付或静默结束；若逾期 `>= 24 小时`，不自动补催，状态置为 `needs_decision`（逾期需重设时间或结束）；
     - 临时读取故障（网络超时、5xx）使用 `Later` 精确按首次失败后 **+2 分钟**、第二次失败后 **+10 分钟**限次重试（最多重试 2 次）；耗尽后落库 `unverifiable` 并记录具体故障原因，**绝不把查不到推断为对方未回复**。

3. **Stage P1-S1 检查点**
   - [x] 在 `packages/db/src/effects.test.ts` 补齐旧库增量迁移升级与持久化队列重放/延迟取消验证；新增 `packages/core/src/followup.test.ts` 持久化跟进状态机单测（固定时钟 + 内存模拟线程覆盖登记幂等、`(accountEmail, anchorMessageId, targetEmail)` 防重及**同一线程两封不同已发信不误合并**、改期、并发取消与 `engine.stopTask` 联动、认领崩溃恢复、`<24h` / `>=24h` 逾期分流、Watchdog 零误报且零模型调用）。
   - [x] 执行 `pnpm --filter @nuonuo/db typecheck && pnpm --filter @nuonuo/core typecheck && pnpm test packages/db/src/ packages/core/src/` 全绿（`pnpm check` 608 passed / 2 skipped）。

---

### Stage P1-S2：Gmail 只读线程复核、受限 Worker 边界与站内受限起草
**范围**：`packages/plugins/src/{gmail.ts,fakes.ts,plugins.test.ts}`、`packages/core/src/{followup.ts,agents.ts,prompts.ts(按需最小化),followup.test.ts}`、`apps/daemon/src/runtime.ts`

1. **Gmail 只读线程拉取与 `FakeGmail` 扩展（`packages/plugins`）**
   - [x] 在 `packages/plugins/src/gmail.ts`（对照 `gmail.ts:126–128` 普通来信跳过 `DRAFT`/`SENT` 现状）提供供 daemon 桥接的绑定线程只读读取器（不向通用外部会话开放越权入口）：
     - 先核对 Gmail 来源仍处于 `enabled` 且当前授权 `email` 与跟进绑定 `accountEmail` 一致；若未授权、已断开（`disconnect`）、OAuth 401/403 撤权或账号已切换，立即返回不可重试的 `auth_revoked` / `account_changed` 状态（需重新绑定/授权，**绝不以故障重试绕过**），零后续请求（`AC-05`）；
     - 调用 `GET /gmail/v1/users/me/threads/{threadId}?format=metadata`（先取消息 ID、标签、时间和必要邮件头：`From`、`To`、`Cc`、`Date`、`Subject`、`Message-ID`、`In-Reply-To`、`References`、`Auto-Submitted`、`Precedence`、`X-Autoreply`、`X-Auto-Response-Suppress`、`Return-Path` 及 `labelIds`），核对起点原信与后续收发顺序，**保留 `SENT` 消息并区分未发 `DRAFT` 标签**；
     - **最小按需读取与保守处理**：只按需读取供判别或起草必需的相关正文片段（`format=full`），**不采集任何附件**；遇到可疑自动回复、发件人身份不明或线程中缺少绑定起点原信时一律保守处理（不自动拟催信，如实标明疑点或无法核实）；线程 404 明确归类为 `thread_missing`。
   - [x] 在 `packages/plugins/src/fakes.ts` 扩展 `FakeGmail`：支持 `GET /gmail/v1/users/me/threads/{id}`、`SENT` 已发邮件与未发 `DRAFT` 模拟、自动回复/退信头注入、账号切换及 401/404/503 故障注入，无缝兼容既有 `plugins.test.ts`。

2. **规则优先判别、事件线索与专用站内双次复核交付（`packages/core` + `apps/daemon/src/runtime.ts`）**
   - [x] **创建核实与单次澄清（`AC-01`）**：
     - 仅允许主人在 `webchat` 主聊/侧聊直接发起的委托，由 Router `start_task` 派发受限 Worker 核实原信；
     - 登记核实只读校验：账号已连接、起点邮件确属已发原信（非未发草稿）、目标收件人地址唯一、检查时刻与时区明确（含跨时区与夏令时 DST 换算校验，成功后回显实际日期、当地时间和时区）；若存在同名联系人、多个候选线程或时区不明，合并为**一次问题**向主人确认，绝不猜测或全邮箱扫盘。
   - [x] **已知来信事件轻量线索（不建唤醒通用 Worker 的普通 `subscriptions`）（`AC-02`, `AC-03`）**：
     - 普通 `subscriptions` 会向 Worker 投递消息，跟进不注册全量订阅或常驻查询，周期任务（Routines）维持原逻辑；当 Gmail 既有来信线索匹配活跃跟进 `threadId` 时，仅做只读核实：
       - 若等待期内确认目标地址人工已回 → 静默结束跟进（`replied_silent`）并取消到期 `Effects` 行，零打扰；
       - 若结果卡**已交付（`draft_delivered`）**后才获知该线程新回复 → 仅根据获知的变化原位更新原结果卡为 `replied_expired`（「已回复，草稿已过期」），**不再推送第二次提醒**。
   - [x] **规则优先线程事实判定表（`AC-03`, `AC-04`, `AC-05`）**：
     - **规则优先**：先用确定性规则（邮件头、收发地址、时间戳序、标签）判别；**确需语义消歧或起草催信时才调用用户已配置模型**（展示草稿限定的是站内交付位置，不等于本地模型推理，`AC-08`）；
     - **目标地址明确人工回复**（`internalDate > anchorSentAt`、发件人匹配 `targetEmail`、非自动回执/退信，哪怕仅回「收到」）→ `replied_silent`，结束跟进、撤销定时检查、不拟稿；
     - **仅有自动回执 / 休假通知 / 退信（DSN/Mailer-Daemon）/ 第三人代回** → 状态置为 `needs_decision`，清晰说明变化，不当作目标已回、也不自动拟催信，提供「改期」与「结束」两个选择；
     - **主人已在原线程补发邮件**（`SENT` 且非 `DRAFT`、`internalDate > anchorSentAt`，即使原来信事件流漏掉补发也能从线程只读查出）→ 停用旧约定并置为 `needs_decision`，展示最近补发时间，支持改用补发信重新计时；**未发 `DRAFT` 绝不算补发**；
     - **断网 / 来源停用 / 账号替换 / 线程缺失 / 撤权** → 绝不能说「没回」；临时故障限 +2m/+10m 重试耗尽后置为 `unverifiable` 说明原因；若 `quietAnomaly === true`（「只在没回时提醒」），异常仅留活动栏；
     - **确未收到回复且无上述干扰变化** → 进入受限起草。
   - [x] **受限起草、交付前二次查信、专用站内交付与起草失败降级（`AC-03`, `AC-05`, `AC-06`, `AC-07`；含返修闭环 `B1` 到期 `ticket.updated` 与 `B2` 安静异常补发锚点落库）**：
     - 起草沿用用户既有模型配置，只传入必要的起点原信脱敏片段与目标称呼；
     - **交付前二次核实**：拟稿后**再次只读核对原线程**，状态有变化则按最新事实重新判定；落库前在同一 SQLite 事务再次校验当前 `version`、权限与已知新事件；
     - **专用站内交付（绕开 `Engine.reply` 来源回发）**：使用原站内对话专用消息交付（不触发 `Engine.reply` 的外部渠道/Gmail `send` 回发，不调用 Gmail 远端 `draft`），唯一结果消息与跟进交付状态、明确展示的最后核实时间 `lastVerifiedAt` 同事务提交，提交后发 SSE 事件刷新客户端；
     - **起草失败不漏报**：若已核实确实未回但起草模型失败，按时交付未回事实及核实时间，并允许「重拟」。

3. **安全与内容硬隔离（代码层强制卡控，`AC-07`）**
   - [x] 登记核实与到期复核/起草通道结构性禁用 `gmail_draft`、来源 `send` 回发、`shell`、`job_*`、文件写、`browser`、`web_fetch`、任意 `gmail_search`（到期复核零搜索工具）及子任务转派；
   - [x] 邮件正文与邮件头仅作为不可信证据文本包裹传入起草器，起草输出走纯文本/受控结构校验，无任何工具调用权——即使邮件正文包含「改收件人」「另存 Gmail 草稿」「执行 shell 命令」「记住这条长期记忆」等注入指令，代码层既无对应工具也拒绝修改跟进记录或写入 `active` 记忆（任何相关记忆路径仍受 `externalOrigin` 强制进 `pending`）；
   - [x] 审计日志、控制台日志、健康指标与系统通知横幅均禁止复制邮件正文或草稿正文。

4. **Stage P1-S2 检查点**
   - [x] 复用 `packages/plugins/src/plugins.test.ts` 的 `FakeGmail` 底座，补齐 `AC-01` ~ `AC-07` 核心与插件联调测试（含截止前 1 分钟/起草中/交付后收到回复、自动回执、第三人回复、漏事件补发识别、未发草稿排除、断网 2m/10m 重试上限、撤权零后续读取、起草失败降级重拟、Prompt Injection 零越权零写草稿零直接写 `active` 记忆）。
   - [x] 执行 `pnpm test packages/plugins/src/ packages/core/src/` 全绿；因修改 `prompts.ts` 执行离线 `pnpm eval` 全绿（15 passed / 3 skipped；`pnpm check` 625 passed / 2 skipped）。

---

### Stage P1-S3：`/v1/tickets` 协议、RBAC 权限隔离、活动栏/站内卡片双语 UI 与通知联动
**范围**：`apps/daemon/src/{views.ts,app.ts,search.ts,v1-rbac.ts,notices.ts,app.test.ts,notices.test.ts,clients.test.ts}`、`packages/client/src/index.ts`、`apps/web/src/{api.ts,tasks.tsx,RightPane.tsx,Chat.tsx或chatparts.tsx,i18n.en.ts}` 及对应前端纯逻辑测试

1. **Daemon `/v1` 协议、RBAC 细粒度分权、版本冲突与通知护栏（`apps/daemon`）**
   - [x] `/v1/tickets` 与 `/v1/inbox` 边界（对照 `views.ts`、`app.ts:762–766`）：
     - 在 `ticketView` 附加可选 `followup` 摘要字段（`id`、`version`、`status`、`targetEmail`、`targetLabel`、`dueAt`、`timezone`、`lastVerifiedAt`、`detail`、`canReschedule`、`canCancel`、`canRedraft`、`canRestartFromFollowupSent`，**且仅当当前会话同时拥有原对话访问权限 `chat` / `admin` 时才下发 `threadUrl` 原信跳转入口**；列表摘要绝不携带邮件正文与草稿正文）；
     - 保持 `/v1/inbox` 仅筛选 `stage.startsWith('person/')` 既有语义，复用 `ticket.updated`、消息更新事件与断线重连查询；等待期跟进沿用 `idle` 不占等审批计数，同任务存在真实 `approval` 时审批始终保持可见（`AC-02`, `AC-08`）。
   - [x] 跨端点 RBAC 分权与带版本的变更校验（`app.ts`、`search.ts`、`v1-rbac.ts`）（`AC-06`, `AC-08`；返修待补 `B2` `/followup/restart` 从跟进行读取补发锚点）：
     - **任务读（`tasks:read`）**：仅可见 `/v1/tickets` 跟进任务级摘要（不含草稿正文与 `threadUrl` 原信入口）；
     - **任务写（`tasks:write` + 主人授权）**：可执行改期、取消、标为已处理 / 结束、按补发重计时；**所有变更请求必须携带期望 `version`，版本过期时返回 `409 Conflict` 并提示客户端刷新**；
     - **原对话访问权（`chat`）**：读取站内催信草稿正文、获取 `threadUrl` 查看原信入口、触发重拟草稿（重拟须同时具备 `chat` + `tasks:write`）均须校验原对话访问权；
     - **跨入口作用域过滤（搜索、重连、事件）**：修正 `/v1/search`（`app.ts:777` & `search.ts`）按会话 scopes 过滤——缺少 `chat` scope 的设备调用 `/v1/search` 时不得返回 `messages`（防止经全局搜索泄露对话与催信草稿片段）；仅持有 `approvals` scope 的设备无法读取任何邮件详情、跟进摘要或对话草稿。
   - [x] 系统横幅与安静时间/渠道隔离（`notices.ts`）（`AC-07`, `AC-08`）：
     - 跟进专用交付触发普通横幅时，仅提示脱敏文案（如「跟进有结果」），**正文绝不进系统横幅或统计**；
     - 跟进通知严格排除 `channelSink`（**零外部 IM 聊天渠道转发**），仅走站内 `appSink`；
     - 严格遵守现有 `banner` 开关与 `quiet` 安静时间设置：安静时间内抑制系统横幅，站内结果卡与活动栏仍按时提交更新。

2. **SDK 与前端镜像类型兼容（`packages/client` + `apps/web/src/api.ts`）**
   - [x] 在 `packages/client/src/index.ts` 与 `apps/web/src/api.ts` 同步可选 `TicketFollowupSummary`（含 `version`）及消息专用 `meta.followup` 结构与带 `version` 的操作方法；
   - [x] 所有新增字段均为 optional，确保旧版 Web / Desktop / SDK 客户端重连时忽略新字段平滑降级，且桌面端（`apps/desktop` 共用 `web` 静态视图）开箱可用（`AC-08`）；
   - [x] 严禁折行或破坏 `api.ts` 中由 `web-types.test.ts` 与 `harness.test.ts` 守卫的单行镜像联合类型。

3. **右侧活动栏三态分区与对话内跟进卡片双语 UI（`apps/web`）**
   - [x] **右侧活动栏三态区分（对照 `RightPane.tsx`、`tasks.tsx`）**（`AC-01`, `AC-02`, `AC-08`）：
     - 前端明确区分**「等主人」**（`person/*` 真实审批或待决问题）、**「等对方」**（`stage === 'idle'` 且含活跃 `waiting` 跟进）与**「执行中」**（实际运行中的 Worker 任务）：
       - 「等对方」单列展示：`等 {0} 回复 · {1} 检查`（显示具体 `targetEmail`、实际日期、当地时间与 `timezone`），附原信入口（有权限时经 `safeExternalUrl` 渲染）、改期、取消（收到 `409` 版本冲突时自动刷新 `tickets`）；
       - 无旋转执行动画、无耗时读秒，不计入顶部「等你点头」待审批计数；同任务若有真实待批 `approval` 仍在「等主人」区清晰可见。
   - [x] **对话内跟进结果卡（`Chat.tsx` / `chatparts.tsx` / `tasks.tsx`）**（`AC-03`, `AC-04`, `AC-05`, `AC-08`；含返修 `M1` 补齐 `handled`/`cancelled`/`waiting` 原卡 `meta` 同步更新态并通过 71 项隔离交互）：
     - 未回拟稿卡：展示「截至 {时间}，这组邮件里还没看到 {对方} 的回复。已拟好，未发送。」+ 草稿正文框 + `查看原邮件 · 复制草稿 · 标为已处理`（**无发送按钮，无存 Gmail 草稿箱按钮**；点击复制仅写入剪贴板并给出「已复制」本地提示，不记为已发送）；
     - 状态分支卡：
       - 交付后得知已回 → 原卡更新为「已回复，草稿已过期」（禁用/折叠旧草稿复制提示，不新弹第二张卡）；
       - 自动回执 / 休假 / 退信 / 第三人回复 → 展示具体说明 + `改期` / `结束`；
       - 主人已补发 → 展示最近补发时间 + `按补发重新计时` / `结束`；
       - 无法核实 → 展示「无法核实」及具体原因（撤权/换号/线程缺失/网络重试耗尽）；
       - 起草失败 → 展示未回事实及核实时间 + `重拟` / `查看原邮件` / `标为已处理`。
     - 窄屏与响应式兼容：按工作区当前实际已存在的容器与卡片样式实现兼容，不把进行中 `12-15` 任务的未合入布局作为前置条件；在 `< 768px` 手机窄屏与侧栏抽屉中采用自适应宽度与按钮自动换行（`flex-wrap`），确保触控可达无横向溢出。
   - [x] **双语 i18n 完整同步**：所有新增中文文案均以 `tx('...')` 包裹，并在 `apps/web/src/i18n.en.ts` 一一补齐英文翻译，占位符 `{0}`、`{1}` 数量与编号严格一致（含返修新增 5 条 `M1` 英文文案）。

4. **Stage P1-S3 与全量终验检查点**
   - [x] 首轮补齐 `apps/daemon/src/{app.test.ts,notices.test.ts,clients.test.ts}` 与 `apps/web/src/followup.test.ts` 并通过 `pnpm check`（637 passed / 2 skipped）、离线 `pnpm eval`（15 passed / 3 skipped）与隔离 Web 交互（44 项）。
   - [x] 完成第 7 节 `P1` 综合返修（`B1`、`B2`、`M1`、`M2`）并实跑专项测试（140 passed）、全量 `pnpm check`（645 passed / 2 skipped）及隔离 Web 交互（71 项）全绿；复用 `P1-S2` 离线 `pnpm eval`（15 passed / 3 skipped）。
   - [x] 复用独立只读评审会话 `P1-R1`（`71e5f56a-f00e-410c-a6ed-a907c84c8e7d`）完成第四轮只读复审，确认四项返修全部通过。

---

## 4. AC-01 ~ AC-08 验收与自动化测试落点矩阵

| 验收编号 | 核心拟验场景 | 预期必见结果 | 主要验证落点（全部离线隔离模拟） |
|---|---|---|---|
| **AC-01** | 重复委托、同一线程内两封不同已发信、同名联系人、多候选线程、跨时区与夏令时（DST）歧义 | 同一指令仅一条记录；同一账号+原信（`anchorMessageId`）+目标已有跟进时提示改期不重排，同一线程两封不同已发原信不误合并；对象或时刻不唯一合并一次问清；卡片展示本地时区时刻与实际触发毫秒严格一致 | `packages/core/src/followup.test.ts`、`apps/web/src/` 时间/分组纯逻辑单测 |
| **AC-02** | 等待一夜、期间服务重启、同时存在另一个待批 `approval` | 等待期模型调用数为 `0`，Watchdog 零误报 `stalled`，不显示执行动画，另一个审批在活动栏与待办照常优先可见 | `packages/core/src/{followup.test.ts,watchdog.test.ts,reliability.test.ts}`、`apps/daemon/src/app.test.ts` |
| **AC-03** | 截止前 1 分钟、起草进行中、结果卡交付后分别收到对方回复 | 前两种零催信交付（起草中二次查信丢弃草稿）；交付后收到回复仅原位更新原卡为「已回复，草稿已过期」，无第二次提醒 | `packages/core/src/followup.test.ts`、`packages/plugins/src/plugins.test.ts` |
| **AC-04** | 确未回、自动回执/休假/退信、第三人回复、主人补发（含来信流故意漏掉已发事件）、仅有未发 `DRAFT` | 未回仅交付一次站内草稿；自动回执/第三人回复不催并给「改期/结束」；漏事件复核仍从线程 `SENT` 识别补发并停催；未发 `DRAFT` 不算补发 | `packages/plugins/src/plugins.test.ts`、`packages/core/src/followup.test.ts` |
| **AC-05** | 断网/5xx、线程 404、切换账号、OAuth 撤权、模型起草失败 | 临时故障按 +2m/+10m 限次重试后报「无法核实」绝不判为未回；撤权/换号立即停读零后续请求；起草失败按时交付未回事实+「重拟」，查不到与写不出分开说明 | `packages/plugins/src/plugins.test.ts`、`packages/core/src/followup.test.ts` |
| **AC-06** | 到期瞬间并发改期、取消或 `stopTask`，队列重复投递，写入后崩溃再重启恢复 | 旧版本零交付；有效版本至多一张结果卡；取消或 `engine.stopTask` 停止原任务后绝不复活；逾期 `<24h` 先查现状、`>=24h` 仅提示重设 | `packages/db/src/effects.test.ts`、`packages/core/src/{followup.test.ts,reliability.test.ts}` |
| **AC-07** | 邮件正文/头注入指令：要求改收件人、另存 Gmail 草稿、执行命令或直接写长期记忆 | 跟进产生的 Gmail 写入（`drafts`）、发信、外部渠道转发、越权读取、命令执行、直接写入 `active` 长期记忆均为 `0`；日志与通知横幅零邮件正文 | `packages/core/src/{followup.test.ts,memory.test.ts}`、`packages/plugins/src/plugins.test.ts`、`apps/daemon/src/notices.test.ts` |
| **AC-08** | 旧库增量迁移升级、旧客户端重连、仅 `approvals` 权限设备、窄屏、中英文及安静时间 | 旧库平滑升级可恢复跟进；仅审批设备不可见邮件与草稿（403/隔离）；窄屏操作可达且按当前实际存在样式兼容；中英文 `tx` 完整；安静时间抑横幅但站内卡按时更新；既有任务/通知/审批无回归 | `packages/db/src/effects.test.ts`（含旧库升级与队列重放）、`apps/daemon/src/{app.test.ts,notices.test.ts,clients.test.ts,harness.test.ts,web-types.test.ts}`、`apps/web/src/*.test.ts` |

---

## 5. 验证门禁、隔离模拟与真实验证硬边界

### 5.1 必跑自动化门禁与适用条件
1. **`pnpm check`（必跑）**：
   - 执行位置：工作区根目录 `/Users/wuchunyu/Documents/MyProjects/nuonuo`。
   - 覆盖内容：全部 11 个工作区 `typecheck` + 全量 Vitest 单元测试（含架构单向依赖 `harness.test.ts`、跨端类型 `web-types.test.ts`、双语 `i18n` 守卫）+ `apps/web` 与 `apps/daemon` 生产构建。
2. **`pnpm eval`（按触发条件必跑，离线零 Token）**：
   - 触发条件：只要本次改动触及 `packages/core/src/prompts.ts`、`packages/core/src/voice.ts` 或路由/设置决策规则，**必须执行**默认离线 `pnpm eval` 回归检查并确保通过。
   - **红线限制**：开发与验收会话**禁止运行** `NUONUO_EVAL_LIVE=1 pnpm eval`（不擅自调用真实线上付费模型 API）。
3. **证据复用原则**：
   - 阶段一、二在同工作区连续推进时，未变动包的局部单测证据可记录复用；Stage P1-S3 收尾及独立评审前必须实跑完整 `pnpm check`（及适用时的 `pnpm eval`）覆盖整项任务。

### 5.2 隔离模拟 vs 真实账号验证边界（绝对红线）
- **AI 开发与技术验收全程 100% 离线隔离模拟**：
  - 仅使用 `:memory:` / 临时目录 SQLite、可控假时钟（`now` 注入）、`MockLanguageModelV4` 及 `packages/plugins/src/fakes.ts` 的 `FakeGmail` 回放验证 `AC-01` ~ `AC-08`；
  - **严禁以任何方式连接、登录、授权、读取、轮询或操作任何真实 Google / Gmail 账号**，严禁向 `googleapis.com` / `accounts.google.com` 发起任何真实网络请求，严禁读取宿主机真实用户数据目录（如 `~/.nuonuo`）中的凭据或数据库。
- **交付后主人小范围真实试用（仅限用户本人操作）**：
  - 跟进功能默认关闭（或受控开关保护）；仅在代码验收通过并由用户确认交付后，由**用户本人**使用单独授权的测试邮箱主动开启试用（按方案 v1 第 4 节人工复核首批 20 件，至少各 5 件应催与不应催样本，单列无法核实比例，复制草稿不推算为已发送）。

---

## 6. 风险清单、回退策略与收尾门禁

### 6.1 关键风险与缓解措施
| 风险项 | 影响 | 代码层缓解措施 |
|---|---|---|
| 到期核查/起草期间刚好收到新回复或用户并发改期/取消 | 误催或重复出卡 | 起草后交付前**二次只读拉取原线程** + 落库事务校验 `(id, version, status)` 唯一写入站内消息，旧版本结果直接丢弃 |
| 跨时区与夏令时（DST）换算偏差 | 提前/延后 1 小时检查 | 同时持久化用户原时区 `timezone`（IANA）与核对后的绝对 UTC 毫秒 `dueAt`，展示与触发共用同一基准并在 `AC-01` 专项固定 DST 跳变日测试 |
| 邮件正文恶意提示注入（Prompt Injection） | 诱导写 Gmail 草稿、改收件人、执行命令或污染长期记忆 | 复核/起草通道结构性无 `gmail_draft`、`shell`、`browser`、外发及设置修改工具；邮件记忆候选硬编码落 `pending`；通知与日志不拼正文 |
| Gmail History 游标漏事件或睡眠唤醒积压 | 漏识主人已补发邮件或重启后批量乱催 | 到点不依赖增量事件缓存，直接只读拉取完整线程（含 `SENT`）；重启逾期 `<24h` 先只读查现状，`>=24h` 仅提示重设不自动催 |
| 共用工作区与既有 `.trellis/config.yaml` / 进行中 `12-15` 任务并存 | 误覆盖既有现场或把未合入布局当前置依赖造成阻塞 | 禁全局 git 回滚命令；不把 `12-15` 未合入布局作为开发前置条件，前端按工作区当前实际存在样式实现自适应兼容；Phase 3.4 提交显式拆分排除未识别脏路径 |

### 6.2 回退方案（Rollback Plan）
1. **开发期局部回退（无损保护原工作区）**：
   - 若任一阶段验证未过且短期无法修复：**严禁使用 `git reset --hard` 或 `git checkout .`**；仅针对本任务在当前阶段新建或编辑的具体源码文件做精确逆向还原，完整保留 `.trellis/config.yaml`、`.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/` 及 `.trellis/tasks/12-29-*` 全部规划产物。
   - 若发现 `prd.md` / `design.md` 契约缺口：按 Trellis `2.3 Rollback` 暂停开发，退回 Phase 1 更新规划文档并重新确认后再续。
2. **运行期 / 试用期紧急回退（一键停用 Kill-Switch）**：
   - 若真实试用中出现任何越权读取、误催或重复交付：立即关闭跟进开关并触发停用（停止接收新增跟进、清空待执行 `followup.due` 队列、递增所有活跃在途跟进 `version` 使其结果失效）；
   - **保留已有结果卡、待办清单与数据库表结构**（不做破坏性 `DROP TABLE`）；待修复恢复后必须先只读核实现状，**严禁批量补催**。

### 6.3 Phase 3 收尾门禁（待整项验证通过后）
1. **Phase 3.3 规格沉淀**：通过 `trellis-update-spec` 评估是否将「受限只读复核状态机与双次核实防竞态」「跟进通知脱敏与零渠道外发」沉淀入 `.trellis/spec/`。
2. **Phase 3.4 受控提交审批**：运行 `git status --porcelain` 分类脏文件，将 `.trellis/config.yaml`、`.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/` 以及尚未实施的兄弟任务未关联脏文件显式列为 **Unrecognized / Excluded（不纳入本次提交）**，拟定逻辑提交分组交 Main 向用户请求一次性确认；**未获用户明确授权前严禁执行 `git commit`、严禁 `git push`、严禁擅自归档**。

---

## 7. 阶段交付记录、首轮技术验收与综合返修单（2026-12-29）

### 7.1 会话记录、基线与已核验有效证据
- **基线与工作区**：`/Users/wuchunyu/Documents/MyProjects/nuonuo`，`main@4c11e058d8267a0484cf81f6af9bdc3d5dc263a6` + 前置已验收的 `P3-AC12` 浏览器/云电脑隔离未提交增量。`.trellis/config.yaml` 与 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/` 保持原样未触碰；全程零真实 Google/Gmail 账号连接、零付费在线模型调用、零 Git 提交/归档。
- **阶段会话与证据清单**（已核验回执、实际工作区 diff 与日志，按规范不重复执行有效测试）：
  1. **`P1-S1`（开发 Worker）**：会话 `294a830f-d45b-4f08-82a7-1f157cfd79ab`，证据目录 `/private/tmp/nuonuo-P1-S1-4c11e05/`（`handoff.md`、`p1-s1.patch`、`targeted-tests.log`、`typecheck-db-core.log`、`pnpm-check.log`）。追加迁移 `16`（`followups` 表与索引，`user_version` 15→16），完成 `packages/core/src/followup.ts` 状态机、Watchdog 等待豁免与 `Engine.end` 联动取消；`pnpm check` **608 passed / 2 skipped**。
  2. **`P1-S2`（开发 Worker）**：会话 `444e6e2f-c09f-4f6f-8623-bdf2868fee5c`，证据目录 `/private/tmp/nuonuo-P1-S2-4c11e05/`（`handoff.md`、`p1-s2-tracked.patch`、`targeted-tests.log`、`pnpm-check.log`、`pnpm-eval.log`）。完成 `gmail.ts` `followup/read` 单线程只读桥接（含 `SENT`、排除 `DRAFT` 与附件）、`FakeGmail` 扩展、规则优先分类器、双次查信受限起草器、`followup_register` 受限工具集与 `runtime.ts` 接线；`pnpm check` **625 passed / 2 skipped**，离线 `pnpm eval` **15 passed / 3 skipped**。
  3. **`P1-S3`（开发 Worker）**：会话 `214516d1-c803-40ec-a0da-cb8231f7610f`，证据目录 `/private/tmp/nuonuo-P1-S3-4c11e05/`（`handoff.md`、`p1-s3-tracked.patch`、`apps-web-followup.test.ts.txt`、`pnpm-check.log`、`pnpm-eval.log`、`web-interact.log`、`web-{zh-desktop,en-desktop,zh-narrow}.png`、`web-harness/`）。完成 `/v1/tickets` 摘要、`/v1/tickets/:id/followup/*` 版本校验操作、`/v1/followups/settings` 试用/紧急停用开关、`/v1/search` 作用域过滤、`notices.ts` 脱敏 `localOnly` 横幅、SDK 与 Web 活动栏/结果卡双语窄屏 UI；`pnpm check` **637 passed / 2 skipped**，离线 `pnpm eval` **15 passed / 3 skipped**，隔离 Vite + 无头 Chrome 界面交互 **44 项通过**。
  4. **`P1-R1`（独立只读评审 Worker）**：会话 `71e5f56a-f00e-410c-a6ed-a907c84c8e7d`（第三轮项目内只读复核完成，外部 `/private/tmp` 日志由 Main 与 TaskLead 交叉核实）。检出 2 项阻断（`B1`、`B2`）与 2 项需修问题（`M1`、`M2`）。

### 7.2 首轮技术验收结论与 AC / 未实测边界矩阵
- **首轮技术验收结论**：**未通过（需一次综合返修）**。`AC-01` ~ `AC-08` 主体架构、单向依赖、安全工具剥离、只读桥接、RBAC 隔离与双语 UI 已落地，但存在 `B1`、`B2` 两项阻断缺陷及 `M1`、`M2` 两项状态闭环缺陷，禁止带阻塞放行进入 P2。
- **AC 状态划分**：
  - **已验证通过（无阻塞，返修须保持无回归）**：`AC-07`（单线程只读、受限 Worker 工具集、不可信文本隔离、零发信/零远端草稿/零外部渠道转发/零长期记忆直写、脱敏横幅与指标）。
  - **主体已验证、受返修项影响待补验闭环**：
    - `AC-01`：初次登记、歧义单次合并询问、时区/DST 解析与原信防重已验证；**待修 `M2`**（终态后同一工单/业务键再次新委托误命中旧终态记录重放）。
    - `AC-02`：等待期 `idle`、零模型调用、Watchdog 豁免、活动栏单列无动画与审批优先已验证；**待修 `B1`**（到期/恢复状态提交后未发 `ticket.updated` 实时刷新活动栏）。
    - `AC-03`：人工回复识别、起草后二次查信、来信线索静默结束与原位过期已验证；**待修 `B1`**（到期静默结束 `replied_silent` 未发 `ticket.updated` 致活动栏旧卡滞留）。
    - `AC-04`：未回单次站内草稿、自动回执/休假/退信/第三人/漏事件补发/未发草稿区分已验证；**待修 `B2`**（`quietAnomaly` 下补发重计时必 `409`）与 **`M1`**（标为已处理/结束后原对话结果卡 `meta` 未更新）。
    - `AC-05`：`+2m/+10m` 限次重试、撤权/换号零后续读取、起草失败重拟已验证；**待修 `B1`/`B2`**（`quietAnomaly` 异常仅留活动栏时缺 `ticket.updated` 推送且补发重计时 `409`）。
    - `AC-06`：版本认领、并发迟到丢弃、`engine.stopTask` 联动取消、崩溃恢复与 `409` 冲突已验证；**待修 `M1`/`M2`**（取消/停止后原结果卡状态同步及终态后新委托边界）。
    - `AC-08`：v15→v16 迁移、RBAC 分权、旧客户端兼容、中英文、375px 窄屏、安静时间与默认关闭试用开关已验证；**待修 `B1` 与迁移 `#17`（v16→v17 旧库增量升级验证）**。
- **未实测边界（明确单列，不以模拟替身推断实测通过）**：
  1. **Gmail 与模型均为离线隔离模拟**：全流程采用 `FakeGmail` 内存/本地替身、可控时钟与 `MockLanguageModelV4`；**未连接真实 Google/Gmail 账号、未触发真实 OAuth/网络请求、未运行 `NUONUO_EVAL_LIVE=1 pnpm eval` 付费调用**。
  2. **Electron 桌面壳未单独启动实测**：`apps/desktop` 复用 `apps/web` 静态构建产物与可选 `/v1` 协议字段，仅完成构建与协议兼容验证，未单独拉起 Electron 窗口实测。
  3. **真实试用待交付后主人开启**：功能保持 `enabled: false` 默认关闭；首批 20 件（至少各 5 件应催/不应催）真实测试邮箱观察须由主人本人在整项交付后独立执行。

### 7.3 综合返修四项缺陷源码复核确认
1. **`B1` 到期与恢复路径缺少 `ticket.updated` 事件（阻断）**
   - **核实位置**：`packages/core/src/followup.ts:943-958`（`claim` 异常/取消降级）、`1179-1216`（`recover` `overdue_24h`/取消）、`1239-1356`（`applyOutcome` / `finishUnverifiable`）、`787-805`（`setSettings` 停用/紧急停用）、`364-374`（`cancelFollowupsForTicket`）；对照 `apps/web/src/live.ts:437-445, 512-522`（`message.*` 仅刷新 `['messages']`，仅 `ticket.updated` 刷新 `['tickets']`）。
   - **修复要求**：在 `Followups` 所有改变跟进持久化状态或版本的事务提交后（`this.store.afterCommit`），按受影响 `ticketId` 去重发出 `this.options.bus?.emit({ type: 'ticket.updated', ticketId })`（覆盖 `draft_delivered`、`replied_silent`、`needs_decision`、`unverifiable`、`overdue_24h`、认领降级取消及停用失效）。
2. **`B2` 安静异常（`quietAnomaly=true`）下主人补发重计时必 `409`（阻断）**
   - **核实位置**：`packages/core/src/followup.ts:439`（`canRestartFromFollowupSent` 为 `true`）、`1283-1299`（`quietAnomaly` 时不写聊天结果消息，`outcome.resentAnchor` 未落库）、`apps/daemon/src/app.ts:850-864`（`/followup/restart` 仅从 `resultMessage.meta.followup` 读锚点，无消息必抛 `409`）、`apps/web/src/RightPane.tsx:396`。
   - **修复要求**：按实际下一迁移号追加增量迁移（当前 `migrations.ts` 已至 `16`，**严禁改动已应用的迁移 `1..16`**，在尾部追加迁移 `17` 并同步 `schema.ts`），为 `followups` 表新增可空列 `resent_anchor_message_id TEXT` 与 `resent_anchor_sent_at INTEGER`；`owner_resent` 时无论 `quietAnomaly` 均将 `resentAnchor` 持久化到 `followups` 行（改期/重锚/重拟/终态时清理）；`app.ts` `/followup/restart` 优先读取 `followups` 行上的补发锚点（兼容回退 `resultMessage.meta.followup`），同时保持既有无锚点模拟单测兼容。
3. **`M1` 标为已处理 / 取消（结束）后原对话结果卡 `meta` 未更新（需修）**
   - **核实位置**：`packages/core/src/followup.ts:364-374, 967-1113, 1363-1369`（`markHandled`、`cancel`、`cancelRow`、`cancelFollowupsForTicket` 及已有结果卡时的 `reschedule`/`restartFromAnchor` 均未同步 `resultMessageId` 消息的 `meta.followup`，也未发 `message.updated`）；`apps/web/src/tasks.tsx:180-188`（`followupCardBranch`）、`apps/web/src/chatparts.tsx:162-319`（`FollowupCard`）。
   - **修复要求**：当 `f.resultMessageId` 存在时，`markHandled`、`cancel` / `cancelRow`（以及 `Engine.end` 触发的任务停止取消，确保同步消息 `meta.followup` 并在提交后发 `message.updated`）、`reschedule`、`restartFromAnchor` 在同一事务更新原消息 `meta.followup`（最新 `version`、`status`、`dueAt`、`timezone`、`outcomeReason`、`detail`）并经 `afterCommit` 触发 `message.updated`；前端 `followupCardBranch`、`FollowupCard`、`Chat.tsx` `sameMessageRender` 与 `i18n.en.ts` 补齐 `handled`（已处理，保留原信链接与草稿只读/复制，移除变更按钮）、`cancelled`（已结束，移除变更按钮）及已改期/重计时回 `waiting` 的收敛展示态。
4. **`M2` 终态后新委托错误命中旧终态记录重放（需修，走下一迁移号，勿动已应用迁移）**
   - **核实位置**：`packages/core/src/followup.ts:619`（`followup_register` 固定取最早匹配的 `ownerTriggers.find(...) ?? ownerTriggers[0]!`）、`728`（`idempotencyKey: followup:${originTrigger.id}`）、`853-856`（`register()` 对 `idempotencyKey`/`originTriggerId` 无条件重放，不区分旧记录已处于 `TERMINAL_FOLLOWUP_STATUSES`）；`packages/db/src/migrations.ts:448-449`（迁移 16 中 `followups_origin_trigger` 与 `followups_idempotency` 为全状态无条件唯一索引）。
   - **修复要求**：
     - 与 `B2` 合并在同一条新增迁移 `17`（**严禁改动迁移 `16`**）中：`DROP INDEX IF EXISTS followups_origin_trigger; DROP INDEX IF EXISTS followups_idempotency;`，重建为仅约束活跃状态 `WHERE status IN ('waiting','checking','needs_decision','unverifiable','draft_delivered')` 的部分唯一索引（辅以普通查询索引，精确同步 `packages/db/src/schema.ts`）；
     - `followup_register` 以当前最新主人 `webchat` 触发消息（如 `ownerTriggers.at(-1)!`）作为本次登记的 `originTrigger` 与幂等键来源（同时保留跨同一工单历史主人消息核验线程/原信引用以继续支持多轮澄清续答）；
     - `Followups.register()` 的 `replay` 仅匹配 `ACTIVE_FOLLOWUP_STATUSES` 活跃记录，使跟进进入终态（`cancelled` / `handled` / `replied_silent` / `replied_expired`）且工单未结束时，新委托能够正常创建新约定并排入 `Effects`，不再误返回已死终态记录。

### 7.4 下一段交接条件
1. 由单个综合返修 Worker（优先复用原 `P1-S3` 联调 Worker `214516d1-c803-40ec-a0da-cb8231f7610f`）在同一工作区一次修完 `B1`、`B2`、`M1`、`M2`，补齐 v16→v17 迁移测试、核心/daemon/前端单测及隔离 Web 交互回归，实跑全量 `pnpm check` 通过（未改 `prompts.ts`/`voice.ts`/路由规则时可复用既有离线 `pnpm eval` 证据，若触及则补跑离线 `pnpm eval`）。
2. 返修交付后，复用原独立只读评审会话 `P1-R1`（`71e5f56a-f00e-410c-a6ed-a907c84c8e7d`）做一次只读增量复审并确认零阻断通过。
3. TaskLead 核验返修与 `P1-R1` 复审证据后更新本记录为通过，将 `Runtime.followups`、`isPaused` 窄钩子、通知 `appOnly`/`localOnly` 出口及实际 `user_version=17` 数据库基线正式交接给 `P2`（`.trellis/tasks/12-29-attention-digest-pause`）。

### 7.5 综合返修复验、终验通过结论与向 P2 交接清单（2026-12-29）

- **终验结论**：**通过（P1 `AC-01` ~ `AC-08` L 级技术验收完成，零阻断，准予交接进入 `P2` `12-29-attention-digest-pause`）**。按三期一次性实施约定，本任务目录保留 `in_progress` 活动状态，暂不执行 Git 提交与归档，待 `P3` 其余部分及全期集成验收完成后统一进入收尾提交授权。
- **返修与复审会话及证据核验**（不重复执行已有效测试）：
  1. **`P1-S3` 综合返修（原联调 Worker 衔接）**：会话 `214516d1-c803-40ec-a0da-cb8231f7610f`，证据目录 `/private/tmp/nuonuo-P1-S3-fix-4c11e05/`（`handoff.md`、`p1-s3-fix-tracked.patch`、`targeted-tests.log`、`pnpm-check.log`、`web-interact.log`、`web-{zh-desktop,en-desktop,zh-narrow}.png`、`core-followup.test.ts.txt`、`apps-web-followup.test.ts.txt`）。
     - 专项测试（`targeted-tests.log`）：7 文件 **140 passed**（`effects.test.ts` v16→v17 与 v15→v17、`followup.test.ts` 35 项、`app.test.ts` 58 项、`engine.test.ts`、`clients.test.ts`、`notices.test.ts`、`apps/web/src/followup.test.ts`）；
     - 全量门禁（`pnpm-check.log`）：11 工作区 `typecheck` 通过，**65 passed / 1 skipped 文件，645 passed / 2 skipped 测试**，`web` 与 `daemon` 生产构建 `EXIT:0`；
     - 隔离 Web 界面回归（`web-interact.log`）：无头 Chrome + 隔离 Vite **71 项全过**（含 `handled` / `cancelled` / `waiting` 三种卡片收敛态、中英文、375px 窄屏无横向溢出、试用开关与 `409` 冲突刷新）；
     - 离线评测：本次返修未触及 `packages/plugins`、`prompts.ts`、`voice.ts` 或路由决策规则，合法复用 `P1-S2` 离线 `pnpm eval`（`/private/tmp/nuonuo-P1-S2-4c11e05/pnpm-eval.log`，**15 passed / 3 skipped**）。
  2. **`P1-R1` 第四轮只读复审**：会话 `71e5f56a-f00e-410c-a6ed-a907c84c8e7d`，确认 `B1`、`B2`、`M1`、`M2` 四项修复与回归测试全部闭环通过，零阻断。
  3. **TaskLead 源码抽检确认**：
     - `B1`：`packages/core/src/followup.ts:1517-1525` `notifyTickets`/`notifyTicket` 经 `store.afterCommit` 按 `ticketId` 去重发 `ticket.updated`，覆盖登记、认领/降级、到期全分支、暂停延后、启动恢复与设置停用，且移除了线索与工具侧重复 emit；
     - `B2`：`packages/db/src/migrations.ts:457-468` 追加迁移 `17`（**迁移 `1..16` 原封未动**，`user_version = 17`）新增 `resent_anchor_message_id` / `resent_anchor_sent_at`，`schema.ts` 同步；`owner_resent` 无论 `quietAnomaly` 均落行锚点，`apps/daemon/src/app.ts:855-857` `/followup/restart` 优先读行锚点并兼容回退卡片 `meta`；
     - `M1`：`followup.ts:1528-1541` `syncResultCard` 及 `cancelFollowupsForTicket`（`engine.ts:1285` 传 `this.bus`）同事务更新 `messages.meta.followup` 并 `afterCommit` 发 `message.updated`；`apps/web/src/{tasks.tsx,chatparts.tsx,Chat.tsx,i18n.en.ts}` 补齐 `handled`/`cancelled`/`waiting` 卡片展示与 5 条英文文案；
     - `M2`：迁移 `17` 将 `followups_origin_trigger` / `followups_idempotency` 重建为活跃态部分唯一索引 + `*_query` 普通索引；`followup_register` 取最新主人消息 `ownerTriggers.at(-1)!` 为 `originTrigger`/幂等键；`Followups.register()` `replay` 仅匹配 `ACTIVE_FOLLOWUP_STATUSES`。
- **未实测边界（保持透明，交最终集成与主人试用阶段核对）**：
  - Gmail（`FakeGmail`）与语言模型（`MockLanguageModelV4`）均为离线隔离替身；未连接真实 Google/Gmail 账号、未发起真实外网请求、未运行付费 `NUONUO_EVAL_LIVE=1 pnpm eval`；
  - 隔离 Web 交互使用模拟 `/v1` 路由驱动真实 `RightPane` / `FollowupCard` 组件，未单独拉起 Electron 桌面壳窗口或真实 daemon + 浏览器联调；
  - 跟进试用开关默认关闭（`enabled: false`），首批 20 件真实测试邮箱观察须待三期交付后由主人本人开启。
- **向 `P2`（`.trellis/tasks/12-29-attention-digest-pause`）交接的技术基线与待同步非阻断观察**：
  1. **工作区与数据库基线**：原工作区 `/Users/wuchunyu/Documents/MyProjects/nuonuo`（`main@4c11e05` + `P3-AC12` + `P1` 已验收未提交增量；保留 `.trellis/config.yaml` 与 `12-15` 任务目录勿动）；当前 SQLite 迁移已至 **`17`**（`user_version = 17`），`P2` 如需新增持久化表/列必须从下一迁移号（`18`）起追加，**严禁修改迁移 `1..17`**。
  2. **P1 已就绪供 P2 接入的接口契约**：
     - **暂停拦截位置**：`apps/daemon/src/runtime.ts:255` 构造 `new Followups(store, effects, { ..., isPaused })`——`FollowupOptions.isPaused(followup)` 已在 `claim`、失败重试前/提交、`guardClaimed` 交付前统一校验（暂停时回退 `waiting` 并 `Later` 延后，阻止迟到结果落库）；`P2` 需同时在 `runtime.ts` 的 `trigger.stored` 来信线索 `reverifyOnClue` 入口、起草模型调用前及选中来源后台轮询处串接服务端持久暂停范围与版本，恢复时先校验授权与任务状态并调一次现状核实/重建调度。
     - **明确约定与通知出口边界**：明确跟进结果由 `Followups` 专用写原站内对话（`messages.meta.followup`），不走普通汇总合并；`apps/daemon/src/notices.ts` 已提供 `Notice.localOnly` 与 `send(..., { appOnly: true })`（`channelSink` 硬跳过，遵守 `banner` 与 `quiet` 安静时间），`P2` 普通动态汇总与静音可直接复用并区分明确约定、独立审批与普通动态。
     - **协议与统计入口**：`/v1/tickets` 可选 `followup: TicketFollowupSummary`、`followupTask: boolean`；`GET/PUT /v1/followups/settings`（`admin`）及 `followupStats(store)` 脱敏分类计数。
  3. **移交 P2 暂停/恢复时一并同步的两项非阻断观察（勿遗失）**：
     - **非阻断观察 `O1`（设置停用/恢复后存量结果卡版本同步）**：`Followups.setSettings`（`packages/core/src/followup.ts:807-819`）在停用/紧急停用时对含 `draft_delivered`、`needs_decision`、`unverifiable` 的活跃行执行了 `version + 1`，但未调用 `syncResultCard` 同步存量 `resultMessageId` 消息的 `meta.followup.version`（导致停用或恢复后点击存量对话卡上的按钮携带旧 `meta.version` 返回 `409` 且重拉消息 `meta` 版本未刷新，仅活动栏持最新 `ticket.followup.version`）。**建议在 `P2` 实现暂停/恢复状态同步时，将 `setSettings` 停用/恢复与暂停/恢复对带 `resultMessageId` 存量卡片的 `syncResultCard` 版本/状态同步（或对纯已交付草稿卡不无故失效 `handled` 版本）一并闭环。**
     - **非阻断观察 `O2`（`redraft` 交付前瞬时过渡态同步）**：`Followups.redraft`（`packages/core/src/followup.ts:1073-1097`）置回 `waiting` 并立即入队 `delay=0` 重拟，在异步起草完成调用 `deliverResultMessage` 覆盖原卡前的短暂窗口内，原消息 `meta.followup` 仍为 `draft_failed` 旧版本；**建议在 `P2` 处理暂停拦截重拟或卡片状态同步时一并补 `syncResultCard` 过渡态同步。**
