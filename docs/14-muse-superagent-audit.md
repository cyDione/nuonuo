# `nuonuo` 架构深度审查报告：Muse 交互 × Super-agent 底座适配性评估

> **审查基线**：基于 `nuonuo` 仓库 `v0.4.0` 全量 11 个工作区源码与 `docs/00`～`docs/13` 设计文档逐行交叉核对完成。所有结论均附带精确源码路径、模块/函数名与行号引用，严格区分 `已实现`、`部分实现`、`[仅文档设计]` 与 `缺失`。

---

## 1. 架构全景摘要

`nuonuo`（当前全工作区版本 `0.4.0`）是一个**已完成核心闭环、处于中高完成度（M1–M6 主干落地）**的 TypeScript Monorepo（`pnpm@10.28.0` + Node `>=22.12` + `TypeScript ~6.0.3`）：

- **服务端守护进程**（`apps/daemon/package.json:L23-L43`）：基于 **Hono `^4.13` + `@hono/node-server`** 暴露统一 **`/v1/*` Protocol 2.0**（REST + `fetch` SSE 流、Default-Deny 6 级 RBAC、一次性配对码/QR、`scrypt` 密码、WebAuthn Passkey 与单次轮换 Refresh Token）。
- **持久化存储层**（`packages/db/src/schema.ts:L50-L307`、`packages/db/src/database.ts:L18-L68`）：采用 **`better-sqlite3`（WAL + Savepoint 嵌套事务 `atomic()` + `afterCommit()`）+ Drizzle ORM**，含 13 个版本化迁移与 27 张核心表。
- **Agent 运行时与内核**（`packages/models/package.json:L12-L20`、`packages/agent-runtime/src/runtime.ts:L43-L130`、`packages/core/src/engine.ts:L16-L1208`）：基于 **Vercel AI SDK `ai ^7.0`** 实现 12 层角色模型路由、`Router` / `Worker` / `Subagent` / `Watchdog` 四角色解耦、Playwright 浏览器接管与 MCP 接入。
- **解耦 Web 前端与桌面薄壳**（`apps/web/package.json:L12-L34`、`apps/desktop/main.cjs:L14-L352`）：前端采用 **React `19.3` + Vite `8.3` + Tailwind CSS `4.3` + TanStack Query `5.105`**（零 `@nuonuo/*` 后端依赖，内置 A2UI `Nuonuo Surface v1` 生成式卡片渲染器）；桌面壳采用**不打包 Node/Daemon 的轻量 Electron `45.2` 纯客户端**（`app://nuonuo` 协议、AES-256-GCM / `safeStorage` 凭据库、按需本机/Docker 部署器与 `⌘⇧Space` QuickAsk 浮窗），另附零依赖 SDK `packages/client/src/index.ts:L346-L614`（当前相对 `/v1/*` 存在部分协议漂移）。

```mermaid
flowchart LR
  subgraph Client["前端与桌面薄壳 (apps/web + apps/desktop)"]
    UI["Muse 主聊 / 侧聊 / 右侧伴随栏"]
    Live["streamAuthedSSE (/v1/events) + React Query"]
  end

  subgraph Ingress["双车道信源入口 (apps/daemon + packages/sources)"]
    FG["POST /v1/conversations/:id/messages (零过滤快车道)"]
    BG["GitHub / Gmail / IM / Routines (两级过滤 + Effects 队列)"]
  end

  subgraph Core["Super-agent 双层内核 (packages/core + agent-runtime)"]
    R["全局单例 ses_router (无执行工具)"]
    V["VoiceRenderer 二次非流式润色 (排异点 #1)"]
    W["隔离 Worker 池 (maxWorkers=3 + 1 human 槽)"]
    G["Reviewer / ToolGate / Approvals (排异点 #2)"]
  end

  subgraph DB["SQLite WAL (packages/db)"]
    T["threads / triggers / tickets / effects / blobs"]
  end

  UI --> FG
  FG --> R
  BG --> R
  R -->|"reply 工具 JSON"| V
  V -->|"整包 message.created (无流式 delta)"| Live
  R -->|"start_task / attach (仅步间注入)"| W
  W --> G
  W -->|"report() + takeDelivery() 直挂 art_* / srf_*"| R
  W -->|"worker.part / session.state (伪 seq=0)"| Live
  R <--> T
  W <--> T
```

---

## 2. 模块映射与对齐表

| 架构组件 / 机制 | 仓库当前状态 | 对应代码路径或文档位置 | 潜在隐患与排异评估 |
| :--- | :--- | :--- | :--- |
| **常驻 Router 与快慢双路径** | **`部分实现`** | `packages/core/src/agents.ts:L206-L429`<br>`packages/core/src/voice.ts:L298-L354`<br>`apps/daemon/src/events.ts:L97-L108` | Router 结构性剥离了 `shell`/`fs`/`web_fetch`，保留记忆/目标/设置等快工具及 `auto->none` 思考降级；但**硬关闭了 Router 流式输出**，强制走 `reply` 工具 JSON → 非流式 `VoiceRenderer`（二次 LLM 调用，超时 6s）→ 整包落库推送，且全局共用单实例 `ses_router`，Cron/外部渠道回合会阻塞前台秒回。 |
| **隔离并发 Worker 池** | **`已实现`** | `packages/core/src/agents.ts:L517-L745`<br>`packages/core/src/engine.ts:L852-L887`<br>`packages/agent-runtime/src/runtime.ts:L192-L198` | 每 Ticket 独立 `ses_<id>` 与工作目录，无 `reply` 工具无法向主聊乱序刷屏；`maxWorkers = 3` + `1` 个 `human` 插队预留槽。隐患：① `subagent`（单父上限 4）与 `worker` 共用 3 槽易饿死后台池；② `subagent` 遇审批早退误报 `done`（`packages/core/src/agents.ts:L738-L739`）。 |
| **两级过滤与入口信源分流** | **`已实现`** | `packages/core/src/engine.ts:L444-L499`<br>`packages/core/src/proactive.ts:L66-L119`<br>`apps/daemon/src/runtime.ts:L106-L116` | 前台 `receiveMessage()` 零防抖直通；外部信源经确定性 `fastPath` + SQLite `Effects` 队列 `proactive.screen`（`filter` 小模型）两级过滤。隐患：① GitHub/Gmail 突发轮询缺源层批合并；② `packages/sources/src/routines.ts:L64` 定时任务直灌主聊 `threadId`，且同批混入外部事件会把主人直聊记忆信任度降为 `external`（`packages/core/src/agents.ts:L248-L249`）。 |
| **单流 UI 的 Thread 直通锚点** | **`部分实现`** | `packages/core/src/engine.ts:L477-L495`<br>`apps/web/src/Chat.tsx:L146-L147`<br>`apps/web/src/tasks.tsx:L180-L190` | 采用“主聊 + 可折叠侧聊 + 右侧伴随栏”混合布局。侧聊单任务自动直通；但**主聊内嵌任务胶囊 `WorkingLine` 是未挂载死代码**，主输入框打字从不带 `replyTo`，`TaskDrawer` 只读无追问框；自然语言改需求需经 Router 调 `attach` 做**步间协作注入**，无法抢占 Worker 正在执行的当前 step。 |
| **Inline & Spill 与链式召回** | **`部分实现`** | `packages/agent-runtime/src/blobs.ts:L8-L40`<br>`packages/core/src/agents.ts:L138-L190`<br>`packages/core/src/memory.ts:L155-L254` | 12KB（浏览器 DOM 6KB）自动 Spill 为 `blob_*`，`recall` 支持 `blob_`/`tkt_`/`trg_`/`cnv_`/`thread`/`ses_` 6 类 ID 多跳回溯。隐患：**`ses_*` 解析器将 `tool-result` 截断为 300 字（`packages/core/src/agents.ts:L181`），直接砍断位于 7,200 字之后的 `blob_*` 指针**；`blobs` 无 GC；记忆检索无 FTS5，全表内存打分。 |
| **旁路 UI 状态流（形象/进度驱动）** | **`部分实现`** | `apps/daemon/src/events.ts:L62-L120`<br>`apps/web/src/live.ts:L247-L360`<br>`apps/web/src/persona.tsx:L107-L156` | `/v1/events` 独立推送 `session.state`、`worker.part`、`ticket.updated`、`approval`，驱动右栏步骤检视器与 `Mascot` 状态。盲区：① 侧栏/顶栏 Avatar 未读 `routerState`，Router 慢思考时形象仍显示 `idle`；② 窄屏折叠右栏后主聊把 15 分钟长任务退化为普通 3 点打字气泡；③ `subagent` 与 Shell 实时 stdout 无流式透传，进度条硬编码 `w-2/3`（66.7%）。 |
| **结构化 Artifact 免转述直传** | **`部分实现`** | `packages/core/src/engine.ts:L576-L611`<br>`apps/daemon/src/app.ts:L259-L296`<br>`apps/web/src/surface.tsx:L1-L778` | `art_*` 交付文件、`message.meta.result` 原始报告与 `waiting` 态 `NuonuoSurface`（`srf_*`）均由 `Engine.takeDelivery()` 免转述直挂消息。缺口：① 无结构化代码 Diff 载荷与高亮渲染器，代码/文本结论仍受 Router 120 词压缩转述；② Worker `ready` 完成态不能直发展示型 Surface；③ 主聊点击 `art_*` 跳外部浏览器而非内联打开 `ArtifactModal`。 |
| **Scoped Mandate 与挂起审批** | **`部分实现`** | `packages/core/src/model.ts:L24`<br>`packages/core/src/review.ts:L186-L388`<br>`packages/core/src/gate.ts:L79-L100` | `Mandate` 固化 `origin.triggerIds` 防外部消息扩权，`proactive` 静默任务硬禁弹窗审批；审批以 SQLite `approvals` 行落盘而非内存 Promise 阻塞。严重缺陷：① `Mandate` 缺按任务细粒度白名单，默认无沙箱时可写脚本绕过正则门禁；② **批准后恢复执行存在逃逸 Docker 沙箱、重启丢 `source:*`/`plugin:*` 执行器、跨 Ticket 闭包串扰等致命 Bug**。 |
| **Watchdog 与端侧重连快照对账** | **`部分实现`** | `packages/core/src/watchdog.ts:L41-L144`<br>`apps/daemon/src/app.ts:L1467-L1505`<br>`apps/web/src/live.ts:L205-L246` | Watchdog 含 6 类零 Token 探针与 Router 自愈。但端侧对账残缺：**SSE `id:` 是每连接从 `0` 重置的伪序号且忽略 `Last-Event-ID`**；无统一 `/v1/snapshot` 水位；前端断线重连不重置 `routerState`/`workerState`，休眠唤醒易卡死打字气泡、隐藏任务完成节点或永久锁死 `<Offline>` 页。 |

---

## 3. 四大支柱与五大排异冲突逐项代码核查细则

### 3.1 核心基线核查：Super-agent 四大支柱

#### 支柱 1.1：Router–Worker 跨任务双层解耦（`已实现`）
- **角色与会话隔离**：
  - `router`（`packages/core/src/agents.ts:L207-L451`）：`pool: 'router'`，`maxSteps: 30`，全局单例会话 `ROUTER_SESSION = 'ses_router'`（`packages/core/src/engine.ts:L16`）。
  - `worker`（`packages/core/src/agents.ts:L517-L629`）：`pool: 'worker'`，`maxSteps: 150`，每工单独立持久化会话 `ses_${ticketId.slice(4)}`（`packages/core/src/engine.ts:L870,L953`），工作目录隔离在 `<home>/work/<name>` 或经 `realpath` 校验的 `workspaceRoots`（`packages/core/src/engine.ts:L1161-L1170`），环境变量经 `workerEnv()`（`packages/agent-runtime/src/env.ts:L4-L10`）剥离 API Key 等敏感凭据。
  - `subagent`（`packages/core/src/agents.ts:L697-L745`）：单父上限 `MAX_SUBAGENTS = 4`（`packages/core/src/agents.ts:L29,L588`），共享父 Ticket 目录但拥有独立上下文。
- **结构性工具隔离与防刷屏**：
  - `registerAgents` 先展开扩展工具再覆盖内置工具（`packages/core/src/agents.ts:L276,L541`）。Router **物理不挂载** `fsTools`、`shellTools`、`webTools`、`browser`、`localApps`；Worker **物理不挂载** `reply`、`message_owner`，仅能调 `report()`（`packages/core/src/engine.ts:L1030-L1057`），其中 `status: 'progress'` 绝不唤醒 Router。
  - 并发池（`packages/agent-runtime/src/runtime.ts:L101-L109,L192-L198`）：默认 `maxWorkers = 3` 外加 `1` 个 `human: true` 专用插队槽。
- **代码级边界漏洞**：
  1. `packages/core/src/agents.ts:L906` 为 Router 挂载 `roles.includes('router')` 的 MCP 工具时漏传 `gate`，绕过了 `Reviewer.gateTool`。
  2. `subagent` 触发 Shell 审批时无后台运行中 Job（`runningJobs === 0`），`subagent.onTurnEnd`（`packages/core/src/agents.ts:L738-L739`）将等待提示文本误当作 `status: 'done'` 回传父 Worker；父 Worker 若随之结束工单，待决审批会被 `engine.end()`（`packages/core/src/engine.ts:L1143`）直接强制过期。

#### 支柱 1.2：事件模型与统一状态机（`已实现`）
- `packages/db/src/schema.ts:L50-L254` 与 `packages/db/src/migrations.ts` 完整建模了一等关系表：
  - **`threads`**（`L90-L96`）：统一抽象 `webchat:<cnv>`、`github:<owner>/<repo>#<n>`、`gmail:<threadId>` 及各 IM 渠道话题。
  - **`triggers`**（`L98-L108`）：记录所有输入事件及其 `disposition` 分流轨迹（`ignored` / `fastPath` / `screening` / `proactive` / `deliveredTo` / `startedTicket` / `attachedTo` / `answered`）。
  - **`tickets`**（`L110-L125`）与派生 8 态状态机 `TicketStage`（`packages/core/src/model.ts:L44-L55`、`packages/core/src/engine.ts:L263-L279`）：按严格优先级计算 `'ended' > 'person/approve' > 'person/answer' > 'person/blocked'|'person/failed' > 'working' > 'queued' > 'idle'`。
  - **`effects`（持久化 Outbox）**（`packages/db/src/schema.ts:L50-L59`、`packages/db/src/effects.ts:L24-L135`）：支持 `(kind, key)` 唯一键防抖 upsert、事务 `afterCommit` 即时唤醒、指数退避 `2s -> 60s` 及 `DELETE ... WHERE id = ? AND due_at = ?` 乐观锁防误删。

#### 支柱 1.3：缓存式上下文管理（Inline & Spill + 链式召回）（`部分实现`）
- **Inline & Spill 阈值**：`Blobs`（`packages/agent-runtime/src/blobs.ts:L8-L40`）默认超 **`12,000` 字符**（Playwright DOM 快照超 **`6,000` 字符**，`packages/core/src/browser.ts:L40,L133`）自动溢出落入 SQLite `blobs` 表，上下文内保留首 60%（`7,200` 字）+ 尾 25%（`3,000` 字）并嵌入 `blob_*` 引用；单步 `inputTokens > 0.7 * contextWindow`（未知窗口回退 `120,000` tokens，`packages/agent-runtime/src/runtime.ts:L81-L83,L471-L490`）触发保留近 12 条消息的 `compaction`。
- **Chain of Recall 多跳拓扑回溯**：`recall` 工具（`packages/core/src/agents.ts:L138-L190`）注册了 `blob_*`、`tkt_*`、`trg_*`、`cnv_*`、`thread`、`ses_*` 6 类解析器，支持跨实体逐跳回查；但存在 **3 处断链与扩展性隐患**：
  1. **`ses_* -> blob_*` 指针被腰斩**：`blobs.spill()` 把 `blob_*` ID 放在 7,200 字头部之后（`packages/agent-runtime/src/blobs.ts:L37-L39`），而 `ses_*` 解析器将 `tool-result` 硬截断为 **300 字**（`packages/core/src/agents.ts:L181`），导致跨会话回溯工具输出时丢失 `blob_*` ID。
  2. **`tkt_*` 缺直跳出边**：`describeTicket()`（`packages/core/src/engine.ts:L282-L293`）未输出 `sessionId`、子会话 ID 与 `art_*` 产物 ID。
  3. **无 Blob GC 与无 FTS5 索引**：`Blobs` 类无过期清理函数；长期记忆 `Memory.recall()`（`packages/core/src/memory.ts:L155-L178`）每次把全表未过期 `active` 记忆读入内存做 `0.45 * bigram + 0.55 * cosine` 评分。

#### 支柱 1.4：作用域授权（Scoped Mandate）与持久化自愈（Watchdog）（`部分实现`）
- **Mandate 与防外部提权**：创建工单时持久化 `Mandate`（`packages/core/src/model.ts:L24`），`proactive` 静默任务在代码层硬拦截弹窗审批（`packages/core/src/review.ts:L372-L376`）并禁止对外渠道发言（`packages/core/src/engine.ts:L835`）；后续外部消息注入不会篡改 `ticket.origin.triggerIds`（`packages/core/src/engine.ts:L1126-L1135`），且自动调用 `engine.taint(sessionId)` 将记忆写入降级入 `pending` 队列（`packages/core/src/agents.ts:L671`）。
- **门禁缺口**：① `Mandate` 尚未包含按工单缩权的目录/域名/工具白名单（`proactive` 任务仍拿到全局 `fsAccess`，`packages/core/src/agents.ts:L542,L818`）；② 默认 `sandbox.mode = 'off'`（`packages/core/src/sandbox.ts:L17`）时，`write_file('x.py')` + `shell('python3 x.py')` 会被 `classifyShell` 判为 `normal` 直接放行（`packages/core/src/review.ts:L223`）；③ `browser_*` 工具（`packages/core/src/browser.ts:L207-L275`）未过 `ToolGate`。
- **Watchdog 与崩溃恢复**：`Watchdog`（`packages/core/src/watchdog.ts:L41-L144`）实现 `stuck`（10m）、`loop`（连续 4 次同参）、`many_steps`（>60 步）、`expensive`（>3M tokens）、`stalled`（30m）、`system` 六大零 Token 探针与 `healRouter()` 自愈；`AgentRuntime.recover()`（`packages/agent-runtime/src/runtime.ts:L216-L231`）清理孤儿进程组并注入 `<interrupted_calls>`，但对等待后台 Job 的 `idle` Worker 推送 `job: killed` 时写死 `{ wake: false }`（`L225`），存在孤儿工单沉睡盲区。

---

### 3.2 关键排异点排查：Muse 单流交互 vs. Super-agent 异步底座

| 排异冲突 | 代码核查结论 | 关键源码证据 |
| :--- | :--- | :--- |
| **冲突 1：日常轻聊的“双跳延迟”与过度过滤** | **信源双车道已分流，但轻聊被“双跳非流式 + 全局单 `ses_router`”拖慢**。前台 `receiveMessage()` 完全绕过两级噪音过滤与防抖；但 Router 禁止流式吐字（`EventMapper` 丢弃 Router `session.part`），每句轻聊须串行等待 Hop 1（Router 生成 `reply` 工具 JSON）+ Hop 2（`VoiceRenderer` 非流式 `generateText` 二次润色，超时 6s），且与 Cron / 外部渠道争抢唯一 `ses_router`。 | `packages/core/src/engine.ts:L444-L499`<br>`packages/core/src/agents.ts:L292-L350`<br>`packages/core/src/voice.ts:L1393`<br>`apps/daemon/src/events.ts:L97-L108` |
| **冲突 2：极简单流 UI 下的 `Thread` 直通悬空** | **主聊无锚点胶囊 + 步间协作注入无法抢占在途危险 Step**。侧聊单活跃任务可自动直通，但主聊硬禁无 `replyTo` 直通（`engine.ts:L482`）；前端主聊 `WorkingLine` 是死代码，输入框普通发消息与审批卡“改一下”均不带 `replyTo`；主聊自然语言追问经 Router `attach` 仅写入 `session_inbox`，要等 Worker 当前 step 跑完才在下一轮顶部读取。 | `packages/core/src/engine.ts:L477-L495`<br>`packages/agent-runtime/src/runtime.ts:L153-L160,L297`<br>`apps/web/src/Chat.tsx:L146-L147`<br>`apps/web/src/tasks.tsx:L148,L180-L190` |
| **冲突 3：Worker 黑盒静默与伴侣动态形象脱节** | **SSE 旁路总线已驱动右栏与工作态形象，但存在 4 处视觉脱节**。`/v1/events` 实时推送 `session.state`、`worker.part`、`ticket.updated`；但① 侧栏/顶栏 `Mascot` 未读 `routerState`，Router 慢思考时仍显示 `idle`；② `<1280px` 窄屏折叠右栏后主聊把 15 分钟 Worker 渲染成无标题 3 点打字气泡；③ `subagent` 与 Shell 实时 stdout 无流式增量；④ `mood_sync` 自动改心境不发 SSE。 | `apps/daemon/src/events.ts:L83,L110-L115`<br>`apps/web/src/Sidebar.tsx:L84-L98`<br>`apps/web/src/Chat.tsx:L120-L122,L307`<br>`packages/plugins/src/mood.ts:L483-L493` |
| **冲突 4：结构化制品经 Router 二次转述失真** | **文件与 `waiting` 态卡片已免转述直传，但缺 Diff 载荷与主聊内联预览**。`Engine.takeDelivery()` 自动把 `art_*` 文件、`meta.result` 原始报告与待交互 `NuonuoSurface`（`srf_*`）直挂消息；但① 代码 Diff 无结构化载荷与语法高亮，仍受 Router 120 词上限压缩转述；② Router 漏传 `ticket_id` 且 10 分钟内完成 ≥2 任务时静默丢附件（`engine.ts:L754`）；③ 主聊点 `art_*` 跳外部浏览器而非内联弹出 `ArtifactModal`。 | `packages/core/src/engine.ts:L576-L611,L748-L760`<br>`apps/daemon/src/app.ts:L274-L283`<br>`apps/web/src/chatparts.tsx:L52-L61`<br>`apps/web/src/preview.tsx:L98-L119` |
| **冲突 5：挂起提权与休眠断线重连对账** | **挂起授权不阻塞内存栈，但批准恢复与断线重连存在严重失步/逃逸缺陷**。工具遇高危动作写 SQLite `approvals` 后立即结束当轮（派生 `person/approve`）；但批准恢复脱离事务与沙箱（逃逸 Docker / 重启丢执行器），且 SSE 采用每连接重置的 `let seq = 0`、无 `Last-Event-ID` 重放、前端重连不清 `routerState`/`workerState`，唤醒后极易状态撕裂。 | `packages/core/src/review.ts:L326-L345`<br>`packages/core/src/gate.ts:L86-L87`<br>`apps/daemon/src/app.ts:L1467,L1499-L1505`<br>`apps/web/src/live.ts:L208,L218,L337-L350` |

> **`[仅文档设计]` 与前后端协议漂移汇总**：多命名 Bot（`bot_id`）、多 Agent 群聊、Router 分片、长期记忆衰减淘汰、Spill 读取率遥测、暂停处理与工单结束未读释放（见 `docs/00-research.md:L195-L207`、`docs/07-architecture.md:L46-L64`、`docs/08-industry-review.md:L53-L57`）目前均为 **`[仅文档设计]`**。此外，`GET /v1/hello` 能力协商、`POST /v1/conversations/:id/stop`、消息 `clientId` 幂等键、服务端 `/v1/transcribe` & `/v1/speech` 在 `apps/daemon` 已实现，但在 `apps/web` 中尚未接入。

---

## 4. Top 3 架构不合理点 / 阻塞性隐患

### Top 1：全局单实例 `ses_router` 串行锁 + 双跳非流式回复管线（破坏亚秒级在场感，且侧聊停止误杀全局）
- **代码依据**：
  - `packages/core/src/engine.ts:L16`、`packages/core/src/agents.ts:L206,L292-L350`、`packages/core/src/voice.ts:L1308-L1398`
  - `apps/daemon/src/events.ts:L97-L108`、`apps/daemon/src/app.ts:L368-L384`、`packages/sources/src/routines.ts:L64-L69`
- **触发场景与排异机理**：
  1. **日常轻聊经历 2～3 次串行非流式 LLM 调用**：`EventMapper`（`apps/daemon/src/events.ts:L97`）硬关闭了 Router 流式增量，且 Prompt 严禁纯文本回复。每句普通对话必须等 Router 完整输出 `reply` 工具参数 JSON（Hop 1），再在 `reply.execute()` 内同步等待非流式 `voiceRenderer.render()`（Hop 2，超时 6s；若含 `surface_brief` 再串行等待 Hop 3 `synthesizeSurface()`），直至落库才发出 `message.created`。同时 `start_task` / `attach` 未加入 `TERMINAL_CHAT_TOOLS`（`packages/core/src/agents.ts:L206`），每次派单后还会多跑一步空结束 LLM 请求。
  2. **全局单车道队头阻塞与跨会话误杀**：主聊、侧聊、外部 IM 与 Cron 定时任务共用唯一 `ses_router`。后台报告或 Cron 占用 `ses_router` 时前台输入被迫排队（且混入外部触发器会把同批主人直聊记忆信任度降为 `external`，`packages/core/src/agents.ts:L248`）；更严重的是，对**任意单个侧聊**调用 `POST /v1/conversations/:id/stop`（`apps/daemon/src/app.ts:L379-L382`）会无条件执行 `discardPending(ROUTER_SESSION)` 与 `cancel(ROUTER_SESSION)`，**直接丢弃并误杀主聊与其他渠道正在排队或执行的回合**。

### Top 2：挂起审批（`Reviewer.decide`）的恢复执行脱离事务与沙箱（存在 Docker 沙箱逃逸、重启丢执行器与跨工单闭包串扰）
- **代码依据**：
  - `packages/core/src/review.ts:L326-L345,L364-L366`、`packages/core/src/tools/shell.ts:L41-L48`、`packages/core/src/gate.ts:L80-L98`
  - `packages/agent-runtime/src/runtime.ts:L218-L226`
- **触发场景与排异机理**：
  1. **批准后的高危 Shell 直接逃逸 Docker 沙箱**：`packages/core/src/tools/shell.ts:L43` 将未经 `wrapShell` 包装的裸命令传给 `gateShell` 存入 `approvals.input.command`；用户点击批准后，`packages/core/src/review.ts:L333` 直接调 `this.runtime.jobs.run({ command, ... })`，**完全跳过了 `wrapShell` Docker 沙箱**——即便开启 `sandbox.mode = 'all'`，经人工审批的高危命令也在宿主机裸跑。
  2. **懒注册全局键导致重启必败与跨 Ticket 闭包覆盖**：`ToolGate.wrap()`（`packages/core/src/gate.ts:L86-L87`）仅在 Worker 构建当轮工具集时用不含 `ticketId` 的全局键 `source:<name>` / `plugin:<name>` 调 `registerExecutor`。若审批挂起期间 Daemon 重启，用户在 Worker 尚未跑新轮前点批准，`executors.get()` 为 `undefined` 直接失败；若 Ticket A 与 Ticket B 并发构建同名工具，Ticket B 会覆盖全局闭包，导致批准 Ticket A 时在 Ticket B 的上下文中执行。
  3. **事务外裸异步 IIFE 崩溃永久僵死**：`decide()` 先提交 `status = 'approved'` 且 `wake: false`（`L330`），再在事务外跑无 Outbox 持久化的异步调用；若执行中途崩溃重启，该工单永久滞留在 `idle` 无人唤醒。

### Top 3：伪 SSE 序列号 + 无水位重连 + 主聊缺显式锚点（导致休眠唤醒状态撕裂与自然语言紧急刹停失灵）
- **代码依据**：
  - `apps/daemon/src/app.ts:L1467,L1499-L1505`
  - `apps/web/src/live.ts:L208,L218,L336-L351`、`apps/web/src/connection.ts:L841-L843,L1080-L1090`、`apps/web/src/tasks.tsx:L22,L68,L148,L487,L900`
- **触发场景与排异机理**：
  1. **休眠/断网重连四大状态撕裂**：
     - 服务端 `/v1/events` 用每连接从 `0` 开始的局部变量 `let seq = 0` 作为 SSE `id:`，完全忽略 `Last-Event-ID`，且无全局快照水位。
     - 前端 `live.ts` 断线重连不重置 `routerState` 与 `workerState[ticketId]`：一旦休眠漏掉 `state: 'idle'`，主聊**永久卡死 `<Typing />` 气泡并每 3.5s 轮询**，且 `TaskDrawer`（`apps/web/src/tasks.tsx:L487,L900`）因残留 `liveRunning === true` **覆盖服务端 `stage === 'ended'`，持续转圈并隐藏最终总结与交付产物节点**。
     - 笔记本休眠 >15 分钟唤醒时，`refreshTimer` 早于 Wi-Fi 恢复触发刷新抛错，`apps/web/src/connection.ts:L842` 置 `status = 'offline'` 卸载 `<Shell>`，因缺少 `online` 自动重试监听而**永久锁死在离线页**。
     - 轻权限客户端（`scopes: ['chat', 'notices', 'approvals']`）因前端仅通过需 `tasks:read` 的 `GET /v1/tickets` 读审批（`apps/web/src/tasks.tsx:L22`）导致审批卡 `403` 全灭；`<ApprovalCardView>` 缺 `key={t.approvals[0].id}`（`apps/web/src/tasks.tsx:L68`）导致同一工单连续第 2 张审批卡按钮永久灰死为“好了”。
  2. **主聊紧急修正无法抢占在途危险 Step**：用户在主聊输入“刚才那个任务先别删旧文件”，因无 `replyTo` 必须排队过 `ses_router` 调 `attach` 入队 `session_inbox`，无法中断 Worker（及其 `subagent`）正在执行的当前 LLM/工具 step，存在显著破坏性竞态窗。

---

## 5. 最小改动重构建议（Actionable Next Steps）

### P0：安全与状态一致性止血（1～2 天可闭环）
1. **将审批恢复迁入 SQLite `Effects` Outbox 并补齐沙箱与静态执行器**：
   - 在 `packages/core/src/review.ts:L326-L345` 的 `decide()` 事务内改为入队 `Effects('approval.execute', approvalId)`，完成后事务性写入 `approval-result` 并 `wake: true` 唤醒 Worker；将 `packages/agent-runtime/src/runtime.ts:L225` `recover()` 的被杀 Job 通知改为 `{ wake: true }`。
   - 为 `Reviewer` 注入 `wrapShell(ticket, command, cwd)`，确保批准后的 `shell` 强制通过同一 Docker 沙箱与超时配置；将 `ToolGate` 执行器改为启动期按工具声明静态注册 `(ticket, args) => execute`（消除 `wrap()` 懒覆盖与跨 Ticket 串扰），并为 Router MCP（`packages/core/src/agents.ts:L906`）补传 `gate`。
2. **补齐全局 SSE `eventSeq` 水位、`/v1/state` 重连快照与前端离线自愈**：
   - **服务端**：在 `Runtime` 维护单调递增 `eventSeq` + 最近 500 条事件环形缓冲，支持 `GET /v1/events` 读取 `Last-Event-ID` 增量补发（超界发 `event: reset`）；新增轻量 `GET /v1/state`（对 `chat` scope 开放 `routerBusy`、活跃 `tickets` 状态摘要、`pendingApprovals` 与当前 `seq`）。
   - **前端**：在 `apps/web/src/live.ts:L215-L241` 的 SSE `ready` 时拉取 `/v1/state` 重置 `routerState`/`workerState`（并在 `apps/web/src/tasks.tsx:L900` 让 `t.stage === 'ended'` 优先于 `liveRunning`）；在 `apps/web/src/connection.ts:L841` `offline` 状态下监听 `online` / `visibilitychange` 自动重刷令牌；为 `<ApprovalCardView key={t.approvals[0].id} />` 补 `key`，并在无 `tasks:read` 时回退调用 `GET /v1/approvals`。

### P1：消除 Muse 交互排异（亚秒级流式快路径 + 单流锚点与抢占改道）
3. **打通轻聊单跳流式快路径 & 拆分 `ses_router` 会话锁**：
   - 将 `start_task`、`attach`、`stop_task`、`ignore` 加入 `packages/core/src/agents.ts:L206` 的 `TERMINAL_CHAT_TOOLS`，消除派单后的多余空 step。
   - 将 `VoiceRenderer` 语感约束内联至前台 `router` Prompt（默认直出单跳回复），在 `apps/daemon/src/events.ts:L97-L108` 将 `reply` 工具的 `tool-input-delta` 映射为 `reply.delta` 推给前端 `live.ts` 实时渲染流式气泡，并把 `Sidebar` / `RightPane` 的 `Mascot` 接入 `live.routerState === 'running' -> mood="thinking"`。
   - 将单一 `ses_router` 拆分为 `ses_router:<conversationId>`（或前后台双会话 `ses_router:fg` / `ses_router:bg`），使 `POST /v1/conversations/:id/stop`（`apps/daemon/src/app.ts:L379-L382`）仅取消目标会话，彻底隔离 Cron/外部事件对前台主聊延迟与记忆信任度的干扰。
4. **激活主聊内嵌任务胶囊 + 新增 `steer_task(preempt)` 步内抢占原语**：
   - 在 `apps/web/src/Chat.tsx:L307-L315` 挂载现成的 `WorkingLine`（`apps/web/src/tasks.tsx:L180-L190`），点击胶囊或审批卡“改一下”（`apps/web/src/tasks.tsx:L148`）时在输入框绑定 `replyTo: ticketId` 芯片（并在 `TaskDrawer` 底部增加直连 `replyTo: t.id` 的追问框）。
   - 为 Router 增加 `steer_task(ticket_id, trigger_id, preempt: true)`：遇到否定/紧急改道意图时，立即 `abort()` 目标 Worker（及其活跃 `subagent`）的在途 step 而不结束 Ticket，携 `<interrupted_calls>` 与 `<owner_amendment>` 原地进入下一步。

### P2：召回链闭环、制品内联体验与细粒度 Mandate
5. **修复 `ses_* -> blob_*` 召回断链与主聊产物内联预览**：
   - 在 `packages/agent-runtime/src/blobs.ts:L37-L39` 将 `blob_*` 指针前置到溢出文本头部（或在 `packages/core/src/agents.ts:L181` 截断时保留 `blob_*` token），并在 `describeTicket()` 补齐 `sessionId` 与 `art_*` 出边。
   - 在 `apps/daemon/src/app.ts:L274-L283` 的 `attachments[]` 中增加 `kind: 'upload' | 'artifact'`；将主聊 `SentFiles`（`apps/web/src/chatparts.tsx:L52-L61`）点击 `art_*` 改为内联打开 `ArtifactModal`，允许 Worker `ready` 态直传展示型 `Surface` 卡片，并在 `Chat.tsx` 发消息时补传 `clientId: crypto.randomUUID()`。
6. **扩展按工单缩权的 `Mandate` Capability 与 Browser Gate**：
   - 在 `Ticket.mandate`（`packages/core/src/model.ts:L24`）中增加 `allowedRoots` / `readOnlyFs`（对 `proactive` 任务在 `fsAccess` 代码层强制只读），并将 `browser_click` / `browser_type` / 跨站导航纳入 `ToolGate` 审核。
