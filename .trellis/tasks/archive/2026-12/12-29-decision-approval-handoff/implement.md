# P3 实施计划 — 带建议的决策、审批实参与接管隔离（v1）

- **所属任务**：`.trellis/tasks/12-29-decision-approval-handoff`（父任务：`.trellis/tasks/12-29-proactive-followup`）
- **规格与定稿依据**：《糯糯主动跟进方案》v1（`art_01MAZSPNVHC4D49CV42S9YKC8S`）、父任务定稿 [`../12-29-proactive-followup/prd.md`](../12-29-proactive-followup/prd.md) / [`../12-29-proactive-followup/design.md`](../12-29-proactive-followup/design.md) / [`../12-29-proactive-followup/research/decisions.md`](../12-29-proactive-followup/research/decisions.md) 及本任务定稿 [`./prd.md`](./prd.md) / [`./design.md`](./design.md)
- **上下文清单状态**：[`implement.jsonl`](./implement.jsonl)（7 条）与 [`check.jsonl`](./check.jsonl)（8 条）已落盘并通过 `task.py validate`
- **基线与工作区**：`/Users/wuchunyu/Documents/MyProjects/nuonuo`，`main@4c11e05`（三期共用原工作区，获批后严格按 **`P3 AC-12`（首个独立验证与补强项） → `P1` → `P2` → `P3 AC-11` → `跨期集成`** 顺序串行交接）
- **验证等级**：**L**（触及 `review.ts` 核心审批安全门禁、本机/云端浏览器接管隔离边界及跨端 `/v1/*` 镜像协议）
- **验收目标**：`AC-12`（首项独立验证与补强 + 观察补强复测）、`AC-11`（`AC-11a`、`AC-11b`），并负责父任务 `AC-01` ~ `AC-12` 跨期联调与证据汇总
- **当前状态**：`in_progress`（**三期统一 L 级技术验收已通过，零阻断**；SQLite `user_version = 19`；Phase 3.3 `.trellis/spec/` 规范沉淀已同步，Phase 3.4 提交分组草案已写入父任务 `implement.md` 第 7 节，停在提交与归档前待确认）

---

## 1. 范围、红线与工作区保护

1. **只做已知方案范围（对齐 `prd.md` 与 `design.md`）**：
   - `AC-11a`：普通决策可推荐一项并附一句理由（建议必须命中当前有效选项，旧记录或无效建议自动退化为普通问题；休假回执日期不明时严禁编造返岗日期）；相关问题按会话和任务集中归组展示，保留各自目标、版本与提交状态（一次提交仅作用于对应问题，绝不吞掉接管或审批请求）；支持改选、延期、结束或稍后处理；建议不自动授权或代用户作答。
   - `AC-11b`：外部写操作以 `packages/core/src/review.ts` 为唯一权威，按执行器将使用的真实对象、动作、内容、附件与金额展示（模型摘要不替代实参）；绑定任务、权限、目标账号、输入与附件内容版本/哈希，执行前重新校验，任一关键实参或附件变化、失效、无法核验即令旧批准失效并停止执行；付款逐次审批，普通卡片与聊天回复「同意」不能替代专用审批；低能力渠道无法完整核对时引导回有权限客户端，不自动同意；旧客户端无建议字段时仍可正常回答。
   - `AC-12`：本机与云端分别验证预览与接管边界；打开、关闭或退出只读预览不改变控制权；主动点击「接管」成功后方可操作，失败保持只读；**调用方身份严格由服务端可信上下文判定（绝不信任客户端入参或模型工具透传标记），原 RBAC 权限基线不变，用户接管绝不放开普通读取权限（接管期间仅服务端验证通过的接管用户主体可查看和操作被接管目标，模型工具及仅具普通 `tasks:read` 的旁观读取均不得获取接管期画面或文本）**；同时**覆盖并丢弃接管成立前已在途执行、在接管期或状态切换后才返回的读屏/快照/截图/求值结果**（防止经工具返回值、`blobs`、工作目录文件、`stepLog` 步骤截图、SSE 事件或重连快照回流），未接管的其他目标不无故失效；交还前提醒检查表单残留，交还失败维持保护，成功才解除并仅唤醒原任务一次，控制权状态不明时默认禁止模型访问并允许用户恢复；连点、断连、重新进入不能绕过保护。
2. **架构红线（`AGENTS.md`）**：
   - 维持单向依赖：`db` → `models` → `agent-runtime` → `core` → `sources` → `plugin-sdk` → `plugins` → `daemon`，`client` / `web` / `desktop` 零后端依赖。
   - Router 永不挂载执行工具；服务端可信身份判定、原 RBAC 权限基线、审批拦截、实参及附件重验、付款逐次确认与浏览器接管在途返回丢弃全部在代码层强制执行，不依赖 Prompt 自觉。
   - 本期**不增加** Gmail 远端草稿写入或发信能力，不扩大设备权限，不放宽任何既有只读或管理接口权限，不改变打开只读预览的既有语义。
3. **共用工作区与自动提交禁区**：
   - 严禁回滚、覆盖或暂存既有的 `.trellis/config.yaml` 未提交修改、根目录既有未关联改动与 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/`（当前 `in_progress`）任务目录。
   - `.trellis/config.yaml` 当前配置 `session_auto_commit: true`：在未取得用户明确提交与归档授权前，**严禁调用 `task.py archive` 或 `add_session.py`**，防止触发脚本自动 git 提交并将无关脏文件混入本任务。
   - 严禁在开发、测试或验证中使用、连接或操作任何真实邮箱、真实云电脑账号或真实支付凭据。

---

## 2. 依赖与实施顺序（严格对齐父任务 `design.md`：`P3 AC-12 → P1 → P2 → P3 AC-11 → 集成`）

1. **三期统一交接顺序与静态发现定性**：
   - **第一项 · 获批后首个独立验证与补强项（`P3 AC-12`，先于 P1 执行）**：
     - **风险定性**：规划阶段对 `main@4c11e05` 的**代码静态审阅**显示，`browser.ts`（`browser_snapshot`、`browser_screenshot`）、`computer-browserd.ts`（`ops.snapshot`、`ops.screenshot`）、`computer.ts`（`desktopScreenshot`、`closeDesktopBrowser` 及工具入参展开）与 `app.ts`（`/v1/browsers/input` 接管态校验、接管期截图读取边界）存在**待核实的保护缺口与在途返回竞态风险**；**目前尚无真实运行环境下的信息泄露复现记录**。
     - 按方案 v1 与父任务定稿 `design.md`，三期实施获批后，由 P3 TaskLead 首先统筹执行本计划 **Step 1（`AC-12` 独立验证与补强）**；该项与 P1/P2 业务逻辑零耦合，通过专项验证与 `pnpm check` 后交接浏览器隔离边界，再进入 `P1`。
   - **中间项 · `P1` → `P2` 依次交付**：
     - `P1`（`12-29-gmail-thread-followup`）完成 `AC-01` ~ `AC-08`，向 `P2` 交接持久化跟进状态、`isPaused` 暂停拦截位置与交付去重证据；
     - `P2`（`12-29-attention-digest-pause`）完成 `AC-09`、`AC-10`，向 `P3` 交接汇总过滤、独立审批分类与通知出口。
   - **后续项 · `P3 AC-11` → `跨期集成`（在 P1、P2 验收交接后执行）**：
     - 接收 P1 `needs_decision` 分支（自动回执/休假通知/第三人回复/补发）及 P2 独立审批/通知出口，依次执行本计划 **Step 2（`AC-11b`）** 与 **Step 3（`AC-11a`）**；
     - 进入 **Step 4（跨期集成）**：联动回归 `AC-12`，统筹完成 `AC-01` ~ `AC-12` 跨期联调与证据汇总。
2. **共享文件、数据库规范与 `12-15` 侧栏任务冲突防控**：
   - **跨期共享文件**：`packages/db/src/{schema,migrations}.ts`、`packages/core/src/{model,agents,prompts,review}.ts`、`apps/daemon/src/{app,views,events}.ts`、`packages/client/src/index.ts`、`apps/web/src/{api,tasks,surface,RightPane,i18n.en}.ts(x)`。每次派工前记录实际工作区与版本，先用 `git status` / `git diff` 核对 P1、P2 已落地的结构与迁移序号，只做向后兼容增量扩展。
   - **SQLite 单向迁移与事务后置副作用红线（`database-guidelines.md`）**：多表与状态变更统一包入 `store.atomic()`，`Bus` 事件、客户端刷新与会话唤醒统一放入 `store.afterCommit()`；P3 优先复用 `approvals.input` 与 `tickets.attention` / `reports.human_action` JSON 字段承载指纹与推荐元数据（零额外表迁移摩擦）；若确需新增列/索引，必须在 P1（`#16`）、P2（`#17`）之后的 `MIGRATIONS` 末尾单向追加并同步更新 `packages/db/src/effects.test.ts` 的 `user_version` 断言，严禁修改既有迁移。
   - **与 `12-15` 的潜在文件交集**：`12-15-adaptive-chat-width-and-pane-collapse` 涉及 `apps/web/src/tasks.tsx`（`ApprovalCardView`、`LearnedNote` 容器宽度）、`apps/web/src/surface.tsx`（`SurfaceView` 宽度）与 `apps/web/src/Chat.tsx`（`NeedsYou` 容器）。严禁与 `12-15` 并发编辑上述文件；实施时保留既有 `.chat-column` 与自适应宽度类名（如 `max-w-[min(100%,540px)]` / `580px`），不做整文件覆盖。

---

## 3. 分步实施顺序（Ordered Execution Plan）

### Step 1：`AC-12` 本机与云端接管隔离独立验证与补强（获批后首项执行）

1. **服务端可信身份判定与权限不放宽原则（跨层总约束）**：
   - **仅信服务端可信上下文**：区分「已获接管授权的主人控制会话」与「模型工具执行上下文（Worker / Subagent）」必须完全由服务端内部可信上下文（Daemon 经 `auth-service` / `v1-rbac.ts` 验真的 `principal` 与服务端接管锁持有人记录 vs Agent 工具受控调用入口）决定。**严禁信任任何 HTTP 请求体/查询参数中的身份字段，严禁将模型工具入参（如 `computer.ts` 中 `{ ...input }`）原样透传覆盖内部调用身份标记**。
   - **用户接管绝不放开普通读取权限**：严格维持 `apps/daemon/src/v1-rbac.ts` 与 `auth-routes.ts` 原权限基线不变（`POST /v1/browsers/{handoff,input,return}`、`GET /v1/browsers`、`/v1/computers/*` 仍要求 `admin`）。进一步在接管生效期间收紧读取边界：**当目标页面或云桌面处于用户接管期时，只有具备接管权限（`admin` / 当前接管主体可信上下文，含其签发的受控单路径资源票据）的主体可拉取该目标实时画面与操作；仅具备普通 `tasks:read` 权限的旁观请求（如非 `admin` 设备访问 `/v1/browser/:ticket/screenshot`、`/v1/browser/:ticket/state`、`/v1/browser/:ticket/steps/:n` 或 `/v1/browsers/screenshot`）在接管期间一律拒绝返回实时接管画面与敏感状态**，确保接管不会把被接管页面暴露给普通只读权限设备。
2. **本机浏览器工具前/后置拦截与在途返回丢弃**（`packages/agent-runtime/src/browser.ts`）：
   - 针对静态审阅识别的 `browser_snapshot`、`browser_screenshot` 缺少前置 `guard()` 及异步在途返回未重验问题，为每页维护单调递增接管代数（`handoffEpoch`）与活跃集合 `handoffs`（接管进入与退出均递增代数）。
   - 在全部面向模型的 `browser_*` 工具（`browser_open`、`browser_snapshot`、`browser_click`、`browser_type`、`browser_screenshot`）执行**前**核验 `!handoffs.has(ticketId)` 并快照起始 `epoch`，在 `await` 异步完成**后**二次核验 `!handoffs.has(ticketId) && currentEpoch === startEpoch`：一旦在途期间发生过接管，**立即丢弃在途返回值，不写入工作目录 `screenshots/`、不写入 `blobs`、不写入 `stepLog` 环形截图缓存**，仅返回接管占用提示；未接管的其他任务标签页保持正常可用。
3. **云电脑 `browserd` 与图形桌面隔离及在途返回丢弃**（`packages/sources/src/computer-browserd.ts`、`packages/sources/src/computer.ts`）：
   - 在 `computer.ts` 工具封装层显式剥离/锁定模型工具调用为非接管者上下文（禁止 `...input` 注入内部特权字段）；为云端标签页与桌面维护宿主侧接管锁与单调代数 `epoch`，对跨网络在途 RPC 返回执行同样的前/后置双端代数核验——接管开启前已发出的 `computer_browser_*` 或 `computer_desktop_*` 在途请求若在接管期返回，宿主层直接丢弃文本与图像载荷，不落盘、不进 `blobs`、不回传模型。
   - 在 `computer-browserd.ts` 为 `browser/tab` 同步维护 `handoffs` 与代数核验：非宿主接管主体的 `snapshot`、`screenshot`、`open`、`click`、`type`、`press`、`scroll`、`back`、`evaluate`、`close` 在接管期或在途切换接管后一律拒绝并丢弃输出；`setupVersionOf` 哈希随源码变更自动升级远端脚本。
   - 在 `computer.ts` 图形桌面模式中，对模型侧 `openDesktopBrowser`、`desktopScreenshot`、`desktopInput`、`closeDesktopBrowser` 统一施加桌面级接管互斥与在途返回丢弃（桌面接管保护该桌面上全部可见目标；断连或云端控制权状态无法确认时，默认禁止模型访问直至可信用户上下文恢复或显式交还）。
4. **Daemon 预览只读边界、在途旁观权限复验、连点幂等与服务端接管门禁**（`apps/daemon/src/app.ts`）：
   - 只读预览查询与画面拉取**绝不写入、绝不清除** `handoffs` / `desktopHandoffs`；在目标处于接管期时，服务端按 `c.get('principal')` 可信权限上下文校验——仅可信接管权限主体（`admin`）可读取被接管目标实时截图，普通 `tasks:read` 旁观请求（含异步 `await` 截图/状态读取**期间**目标刚进入接管或接管代数发生变化的在途竞态 `N2`）必须在 `await` 前后双重核验代数与接管态，命中即丢弃画面/状态并返回 `409 conflict`，且 `/v1/browser/:ticket/steps/:n` 不记录任何接管期帧。
   - `POST /v1/browsers/handoff`、`POST /v1/browsers/input`（含 `goto` 发生 `desktop:root → desktop:browser` 或 `desktop:root → main:main` 键迁移时同步退役旧键并迁移底层接管锁，修复 `B1`）与 `POST /v1/browsers/return` 实现并发连点幂等与完整锁释放：重复 `handoff` 保持既有锁；`return` 失败时维持保护不降级，成功时确保桌面级/标签级接管锁彻底解除（模型工具立即可恢复），且状态由「接管中」翻转为「已交还」时通过 `afterCommit` 唤醒原任务**至多一次**。
   - 本机浏览器页面或 `BrowserContext` 意外关闭/崩溃（非主人显式 `close` / `return`）时，仅递增代数丢弃在途调用，**不静默清空仍在接管中的锁（`N3`）**，遵循「控制权不明时默认禁止模型访问，允许用户恢复」。
   - `POST /v1/browsers/input`（及 `POST /v1/computers/:id/desktop` 当 `viewOnly === false` 时）由服务端强制校验当前可信主体对应的目标已处于激活 `handoff` 状态，未接管或接管失败一律返回 `409 conflict`。
5. **Web 预览/接管状态机、设置入口只读预览与交还前表单残留提醒**（`apps/web/src/browser-session.ts`、`apps/web/src/browser.tsx`、`apps/web/src/handoff.tsx`、`apps/web/src/settings/Execution.tsx`、`apps/web/src/i18n.en.ts`）：
   - 保持 `preview`、`requesting`、`active`、`returning` 四态清晰：打开、关闭或退出预览不改变服务端控制权，接管失败保持 `preview` 只读，断连或重新进入不自动解除服务端已有任务接管保护。
   - **设置页入口保留 `12-22` 只读预览边界（`N1`）**：`apps/web/src/settings/Execution.tsx` 中云电脑「打开桌面」入口仅改为只读预览（复用只读预览弹窗或仅传 `viewOnly: true`），绝不在未接管时传 `viewOnly: false` 或隐式发起接管。
   - **所有 UI 交还路径强制经过表单残留提醒（`N4`）**：在点击「交还给糯糯」以及临时（ad-hoc）接管处于 `active` 态下用户点击关闭 `X` / `Escape` / 遮罩时，不得后台静默直发 `/v1/browsers/return` 绕过提醒，统一先触发页面表单残留检查提醒（未提交的密码、验证码、卡号或草稿内容）；交还失败保持接管保护并提示，确认交还成功后才释放并关闭接管视图；新增中文文案经 `tx('...')` 包裹并同步 `apps/web/src/i18n.en.ts`。

### Step 2：外部写入真实执行参数与附件版本绑定、变更失效与付款逐次审批（AC-11b）

1. **真实参数确定性提取与审批卡展示**（`packages/core/src/review.ts`、`packages/core/src/gate.ts`）：
   - 针对外部写操作（`shell` 外发/高风险命令、`mcp`、`source:*`、`plugin:*`、`localapp`、日历等），在 `escalateAction` 入库时从执行器将实际使用的 `input` 确定性提取可核对实参（适用项：**对象**、**动作**、**内容**、**附件**、**金额**），保留完整可展开预览与必要末 4 位脱敏；模型 `describe()` 摘要绝不替代或覆盖真实参数。
   - 聊天渠道无法完整展示实参核对信息时，仅推送引导提示（「请在糯糯客户端核对具体参数后确认」），绝不在不完整渠道上自动同意，普通卡片点击与聊天发送「同意/好」也不得触发 `Reviewer.decide()`。
2. **任务/权限/账号/输入/附件版本指纹与执行前重验**（`packages/core/src/review.ts`、`packages/db/src/{schema,migrations}.ts` 如需新增兼容列）：
   - 生成审批单时计算并持久化绑定快照指纹（覆盖：`ticketId`、当前权限/来源只读设置、目标账号标识、规范化 `tool + input` 关键实参、以及所涉本地附件文件的路径 + 大小/内容哈希）。
   - 在 `decide()` 与 `executeApproved()` 原子认领后、真正调起执行器前，**重新校验**：任务未结束、权限与来源设置未收紧、目标账号未切换、实参未改动、**磁盘上的待发送/上传附件内容哈希在审批后未被Worker或外部篡改**。一旦发现任何差异、失效、重复消费或无法核验，立即终止执行、将审批置为 `expired`（或拒绝信息）并记入 `auditLog`，要求针对新实参重新发起审批。
   - 用户点击「改一下」或任务重提修改收件人、正文、附件、金额等关键参数时，同一事务作废该任务下旧待办审批并广播 `approval.updated`。
3. **授权范围收紧与付款逐次审批硬约束**（`packages/core/src/review.ts`、`apps/daemon/src/app.ts`）：
   - 收紧 `grantKey()` 目标粒度，改变关键外部对象/目标账号时不得命中旧 `grant` 静默放行。
   - 强化 `spending()` 与 `canGrant()`：覆盖命令行、工具标识及结构化金额/付款参数；凡涉及花钱或 `destructive` 操作，`canGrant()` 恒为 `false`，`decide()` 代码层强制按 `once` 执行、绝不写入 `grants` / `standingGrants`。

### Step 3：聚合普通决策、有效选项推荐与一句理由（AC-11a）

1. **`HumanAction` 推荐校验与同会话多问题归组**（`packages/core/src/model.ts`、`packages/core/src/surface.ts`、`packages/core/src/agents.ts`、`packages/core/src/prompts.ts`）：
   - 在 `HumanAction` 增加可选推荐项与一句理由字段，并在结构化入库校验时强制核对：**推荐项必须严格对应当前有效 `options`（或有效交互控件选项），若不匹配、缺失或系历史旧记录则自动剥离推荐字段、退化为普通问题**；休假回执未给出明确返岗日期时，代码与提示词双重约束严禁编造具体返岗日期（仅提供通用改期选项与结束选项）。
   - 相关普通问题按所属会话和任务归组展示，每道问题保留独立目标 `ticketId` / `surfaceId`、版本号与提交状态：用户提交其中一项仅作用于对应问题，**绝不吞掉或覆盖同会话中并存的浏览器接管请求（`kind: 'handoff'`）或 `review.ts` 专用审批卡**。
   - **建议不代授权硬边界**：推荐仅作默认高亮提示，不自动代用户提交，提交后亦绝不生成 `Approval` 批准或 `grants`。
2. **协议镜像、前端交互与稍后处理**（`apps/daemon/src/app.ts`、`packages/client/src/index.ts`、`apps/web/src/api.ts`、`apps/web/src/tasks.tsx`、`apps/web/src/surface.tsx`、`apps/web/src/i18n.en.ts`）：
   - 同步服务端、SDK 与 Web 可选镜像类型；旧客户端忽略新可选字段时仍能完整回答普通问题。
   - 在对话与活动栏按会话/任务渲染归组问题、推荐标记与一句理由，保留改选、延期、结束与「稍后处理」（收起当前对话打断但保留任务在待办列表中的版本与状态，不误取消任务）。

### Step 4：模块回归、跨期证据汇总与门禁验证

1. 按下节检查清单补齐本机/云端接管隔离、实参及附件变更失效、付款逐次确认与推荐决策测试。
2. 在第二段收尾时对前置落地的 `AC-12` 做完整跨期回归，校验跨端类型守卫、依赖方向守卫与中英文翻译占位符一致性。
3. 按 `research/decisions.md` 要求汇总三期 `AC-01` ~ `AC-12` 证据表（记录各阶段 Worker 会话 ID、基线、工作区、影响文件、验证证据及例外，按 AC 编号明确区分**已验证、待修正、未实测**），供父任务最终验收。

---

## 4. 验证与检查门禁（Checks & Verification）

1. **专项与对抗测试（必补/必跑）**：
   - `packages/agent-runtime/src/browser.test.ts`：
     - 打开/关闭预览期间 `handoffs.has(ticketId) === false`；
     - 接管激活期间 Worker 调用 `browser_open`、`browser_snapshot`、`browser_click`、`browser_type`、`browser_screenshot` 全部抛出接管隔离错误且零页面文本/图片流出；
     - **在途读屏丢弃**：模拟 `snapshot` / `screenshot` 调用发出后、尚未返回前触发接管，断言返回值被丢弃且未写入 `blobs`、截图目录与 `stepLog`，同时未接管的另一任务标签页仍可正常操作；
     - 交还失败维持保护，成功交还仅恢复一次。
   - `packages/sources/src/computer.test.ts`：
     - 云端 `browserd` 模式与图形桌面 `desktop` 模式分别验证：接管激活及**跨网络在途请求期间切换接管**后，Worker 调用 `snapshot`、`screenshot`、`evaluate`、`click`/`type`、`desktopScreenshot`、`desktopInput`、`closeDesktopBrowser` 全部被拒或丢弃在途返回值（零写盘、零进 `blobs`）；验证模型工具入参伪造内部身份字段无效；断连/状态不明时保持禁止模型访问；服务端可信接管主体上下文预览/操作正常。
   - `apps/web/src/browser-session.test.ts`：
     - 预览态点击/输入无效且不触发 `/browsers/handoff`；接管失败保持只读；并发连点保护；预览关闭、断连或重新进入不误发 `/browsers/return` 解除服务端接管锁；交还前触发检查表单残留提示，交还失败保留接管态。
   - `packages/core/src/`（`review` / `agents` / `surface` 专项测试）与 `apps/daemon/src/app.test.ts`：
     - **服务端可信身份、在途旁观权限（`N2` 必验）与权限基线不放宽测试**：`POST /v1/browsers/input` 未接管时返回 `409`；低权限设备（如仅 `approvals`、`chat` 或仅 `tasks:read` 非 `admin` 凭证）不能接管，且**用户接管期间及 `await` 截图/状态在途切换到接管（或快速接管再交还推进代数）时，普通 `tasks:read` 设备通过 `/v1/browsers/screenshot`、`/v1/browser/:ticket/{screenshot,state}`、`/v1/computers/:id/desktop/screenshot` 均被拦截返回 `409` 且零画面字节流出**；`desktop:root → goto → return` 新键交还后桌面与标签接管锁彻底解除、模型工具恢复可用（`B1` 必验）；本机 Chromium 意外关闭时不静默放开仍在接管中的模型访问（`N3`）；请求参数/工具入参伪造身份标记无法绕过服务端上下文判定；并发连点 `handoff`/`return` 幂等且成功交还只唤醒任务一次；
     - 主聊多问题按会话/任务归组展示，单题提交不影响其他问题且不吞掉接管请求或审批卡；无效推荐自动退化为普通问题，日期不明的休假回执不编造返岗日期；旧客户端无建议字段可正常回答；
     - 采纳推荐项或聊天回复「好/同意」绝不绕过 `review.ts` 审批；
     - 审批卡确定性展示真实对象、动作、内容、附件或金额；修改任一关键实参、切换账号/权限、或**已批准后执行前篡改本地附件文件内容**，均使旧审批失效并停止执行；
     - 付款类操作在 `decide()` 中强制逐次审批（`scope: 'task' | 'always'` 不生效、不落 `grants` 表）。
2. **项目强制门禁（必跑）**：
   - `pnpm check` — 完整运行 11 个工作区 `typecheck` + 全量 Vitest（含 `apps/daemon/src/harness.test.ts` 单向依赖守卫、`apps/daemon/src/web-types.test.ts` 跨端镜像与 i18n 校验）+ `web` 与 `daemon` 生产构建。
   - `pnpm eval` — 只要本次改动触及 `packages/core/src/prompts.ts`、`packages/core/src/voice.ts` 或路由/审核决策规则，必须运行默认零 token 离线回归 `pnpm eval`（禁止在未获主人额外授权时开启 `NUONUO_EVAL_LIVE=1` 调用真实付费模型）。

---

## 5. 风险分析与回退策略（Risks & Rollback）

| 风险点（区分静态发现与运行未复现） | 预防与缓解措施 | 回退边界 |
|---|---|---|
| 代码静态审阅发现接管期快照/截图守卫与在途返回未完全闭合，或伪造参数/普通只读权限误读接管画面（注：尚无真实运行泄露复现） | Step 1 首项独立验证并补齐本机 `browser.ts`、云端 `computer-browserd.ts` 与 `computer.ts` 的前/后置代数校验及在途返回丢弃；身份完全由服务端可信上下文判定，禁止工具入参透传特权位，且接管期不向普通 `tasks:read` 放开画面读取 | **安全底线不回退**：即便回退第三期其余推荐特性，`AC-12` 接管隔离与权限收口永久保留 |
| 模型生成 `ApprovalCard`（`describe()`）遗漏或曲解关键参数 | 代码层从真实 `input` 确定性提取对象、内容、附件、金额与参数指纹；模型仅做可读标题润色，不得覆盖真实参数行 | 若新卡片布局异常，可退回折叠命令样式 + 确定性实参列表，**不回退**参数指纹校验与付款逐次限制 |
| 推荐项或交互卡片被误认为「已授权执行外部写入」 | `HumanAction` / `Surface` 提交只走消息输入通道，与 `Reviewer` / `ToolGate` 物理隔离；增加端到端负向断言测试 | 可随时通过移除可选 `recommended`/`reason` 字段退化为现有普通选项按钮，不影响 `review.ts` |
| 与 P1/P2 或 `12-15` 侧栏任务在 `tasks.tsx` / `surface.tsx` / `migrations.ts` 发生覆盖冲突 | 严格串行施工；动手前比对工作区 `git diff`；迁移只追加不改写；保留响应式容器宽度类名 | 仅按 P3 触及的业务代码精确还原，**保留任何已应用的 `migrations.ts`/`schema.ts` 步骤与 `user_version` 兼容读取**（遵循 `openStore` `user_version <= MIGRATIONS.length` 单向升级约束，严禁删除已应用迁移、倒退 `user_version` 或全仓 `git reset` / `git checkout`） |

---

## 6. 隔离模拟与真实验证边界

1. **隔离模拟范围（开发与验收必达）**：
   - 使用可控时钟、内存/临时 SQLite、Fake Playwright Page、模拟 `BoundComputer`（分别覆盖 `browserd` 无桌面模式与 X11 图形桌面模式）及离线结构化模型替身，完成 `AC-11`、`AC-12` 全部正向与越权对抗测试。
   - 全程**零外部网络请求、零真实 Gmail 账号、零真实云主机连接、零真实扣款调用**。
2. **真实验证边界（由主人在交付后独立授权执行，严禁由模拟推断通过）**：
   - 本机真实 Chromium：验证打开/关闭预览不夺权、点击接管后输入表单、接管期模型读屏/截图被拒、交还前表单残留提醒可见。
   - 真实云电脑（含 60fps 图形桌面流与多标签页模式）：验证跨网预览、接管操作、接管期模型隔离及交还恢复。
   - 真实授权测试邮箱联动：验证收到真实休假回执后的推荐改期决策卡及外部写入审批实参展示。
   - 验收汇报中必须明确区分「已完成隔离模拟验证」与「待主人授权真机/真号实测」条目。

---

## 7. 阶段进度与技术验收台账（TaskLead 维护）

### 7.1 `P3-AC12` 首轮实施与技术验收记录（2026-12-29）

- **结论**：**未通过（退回一次返修；未复验通过前不启动 `P1`）**
- **关联会话**：
  - 开发实施 Worker（`P3-AC12`）：`10dcd4fc-681f-4496-9a88-601f2f0b0b1e`
  - 独立只读评审（`P3-AC12-R1`）：`09229a70-72f1-4969-a797-cc42b2a4cecc`
  - 阶段验收负责人（`TaskLead`）：`db31ba84-28c1-49de-b96f-308db4b1cd7b`
- **基线与工作区**：`/Users/wuchunyu/Documents/MyProjects/nuonuo`，`main@4c11e058d8267a0484cf81f6af9bdc3d5dc263a6` + 工作区未提交 `AC-12` 增量（11 个文件：`packages/agent-runtime/src/browser.{ts,test.ts}`、`packages/sources/src/{computer-browserd.ts,computer.ts,computer.test.ts}`、`apps/daemon/src/app.{ts,test.ts}`、`apps/web/src/{browser-session.ts,browser-session.test.ts,browser.tsx,i18n.en.ts}`；既有 `.trellis/config.yaml` 与 `12-15-adaptive-chat-width-and-pane-collapse/` 核验完好未动）
- **首轮证据位置**：`/private/tmp/nuonuo-P3-AC12-4c11e05/`
  - `handoff.md`、`ac12.patch`、`base-commit.txt`、`git-status-start.txt`
  - `targeted-tests.log`：4 个专项测试文件 **83 passed**（含本机真实无头 Chromium、假页、云端 `browserd` 与图形桌面离线替身、daemon 门禁、Web 状态机）
  - `pnpm-check.log`：`pnpm check` 全绿（11 工作区 `typecheck`、63 passed / 1 skipped 文件共 **578 passed / 2 skipped** 测试、`web` 与 `daemon` 生产构建通过）
  - `web-interact.log`：`/private/tmp` 隔离 Vite + 无头 Chrome 16 项模拟交互全过
- **已验证通过项（后续复验在未改动处可作为基线参照）**：
  - 服务端可信上下文 `isAdminOf(principal)` 判定身份、原 `v1-rbac.ts` 权限基线未放宽、请求参数与模型工具 `owner/op` 伪造无效；
  - 工具侧本机 `BrowserManager`、云端 `browserd` 与 `Computers` 桌面单调代数前后双端校验与在途返回值丢弃（不写 `blobs`、`stepLog`、`screenshots/`），跨标签页隔离；
  - 预览打开/关闭不改锁，接管失败保持只读，「交还给糯糯」按钮触发残留提醒、失败保持保护、成功经 `afterCommit` 仅唤醒一次，双语文案已同步。
- **确认待返修项（须在原任务 `AC-12` 内最小改动一次性修复并补齐回归）**：
  1. **`B1`（阻断）**：`apps/daemon/src/app.ts` 中 `cloud:<id>:desktop:root` 接管后执行 `goto` 切换为 `desktop:browser`（及非桌面机 `desktop:root → main:main`）时未退役旧 `desktop:root` 键（非桌面机亦未向 `main/main` 同步 `browserd` 接管态），导致前端以新键调用 `/v1/browsers/return` 后 `handoffKeys` 仍残留 `desktop:root`，`setDesktopHandoff(comp, false)` 永不触发，模型桌面/浏览器工具被永久锁死。
  2. **`N1`（设置入口回归）**：`apps/web/src/settings/Execution.tsx:77`「打开桌面」仍传 `{ viewOnly: false }`，无接管时恒触发 `409`；须仅改为只读预览，严格保留 `12-22` 只读预览与主动接管分离边界。
  3. **`N2`（在途权限竞态 · 必验）**：`apps/daemon/src/app.ts` 本机旁观截图/状态（`/v1/browser/:ticket/{screenshot,state}`、`/v1/browsers/screenshot` 本机分支，并核对云端分支非 `admin` 在途异常统一映射 `409`）仅在 `await` 前做 `requireObserverAllowed`，缺少 `await` 返回后的代数与接管态二次核验，接管在途开始时 `tasks:read` 旁观者仍可能拿到跨界一帧；须补齐后置代数校验并新增在途权限竞态必验单测。
  4. **`N3`（异常关闭状态分叉）**：`packages/agent-runtime/src/browser.ts` 在底层 Chromium `context.on('close')` / `page.isClosed()` 意外关闭时直接清空了 `this.handoffs`，与 daemon `handoffKeys` 分叉，使模型可在未交还时重开新页；须保持意外关闭时未交还锁不静默对模型放开，仅在主人显式 `return` / `close` 或重接管时同步清理/恢复。
  5. **`N4`（临时接管点关闭绕过残留提醒）**：`apps/web/src/browser-session.ts` / `browser.tsx` 对右侧栏临时（`!taskTarget`）接管在 `mode === 'active'` 时点 `X` / `Escape` / 遮罩直接调用 `/browsers/return`，绕过了表单残留检查确认；须确保预览态关闭仍零请求直关（保留 `12-22` 边界），而接管激活态的用户界面关闭不静默绕过表单残留提醒直接交还。
- **未实测边界与例外登记**：
  - 全程未触碰真实云电脑账号、真实 Gmail/外部账户、付费模型调用或真实运行库；云端浏览器与图形桌面均基于离线替身验证。
  - 真实云电脑 60fps 桌面流、真实跨网断连及远端真实浏览器保留为交付后待主人授权真机实测项。
  - 本段未触及 `prompts.ts`、`voice.ts` 或路由/审核决策规则，免跑 `pnpm eval`。
- **下一段（`P1`）交接启动条件**：
  - 上述 `B1` + `N1`~`N4` 在原工作区完成最小改动修复；
  - 新增 `B1`、`N1`、`N2`（在途权限必验）、`N3`、`N4` 专项测试与全量 `pnpm check` 实跑全绿；
  - 经独立只读复审（`P3-AC12-R2`）与 P3 TaskLead 技术验收确认**通过**后，方可冻结交接 `AC-12` 浏览器隔离边界并启动 `P1`（`12-29-gmail-thread-followup`）。

### 7.2 `P3-AC12` 返修（`R1-fix`）复验与向 `P1` 移交记录（2026-12-29）

- **阶段验收结论**：**通过（准予移交当前工作区基线启动 `P1`；本任务暂不执行 `AC-11` 与跨期集成）**
- **关联会话**：
  - 返修实施 Worker（`P3-AC12` / `R1-fix`）：`10dcd4fc-681f-4496-9a88-601f2f0b0b1e`
  - 独立只读复审（`P3-AC12-R2`）：`45ecc6ce-ccf3-4d93-a946-8406e31e250b`
  - 阶段验收负责人（`TaskLead`）：`db31ba84-28c1-49de-b96f-308db4b1cd7b`
- **移交基线与工作区**：`/Users/wuchunyu/Documents/MyProjects/nuonuo`，`main@4c11e058d8267a0484cf81f6af9bdc3d5dc263a6` + 已验收 `P3-AC12` 未提交增量（共 **12 个授权文件**：`packages/agent-runtime/src/browser.{ts,test.ts}`、`packages/sources/src/{computer-browserd.ts,computer.ts,computer.test.ts}`、`apps/daemon/src/app.{ts,test.ts}`、`apps/web/src/{browser-session.ts,browser-session.test.ts,browser.tsx,i18n.en.ts}`、`apps/web/src/settings/Execution.tsx`，与 `ac12-r1.patch` 逐字节一致；`v1-rbac.ts`、`.trellis/config.yaml`、`12-15-adaptive-chat-width-and-pane-collapse/` 及其他任务目录均完好未动）
- **复验通过项核对**：
  1. **`B1` 已清零**：`apps/daemon/src/app.ts` 在桌面 `desktop:root → desktop:browser` 与非桌面 `desktop:root → main:main` 的 `goto` 导航中退役旧键并迁移新键（非桌面同步置 `browserd` `op: 'handoff'`），新键 `return` 彻底释放 `handoffKeys`、`setDesktopHandoff(false)` 与 `browserd` 锁，模型工具恢复可用。
  2. **`N1` 已清零**：`apps/web/src/settings/Execution.tsx:77` 改为 `{ viewOnly: true }` 只读流预览，无接管不报 `409`、不发起 `handoff`/`return`，严格保留 `12-22` 边界。
  3. **`N2`（在途权限必验）已清零**：`app.ts` 按目标键与桌面维度维护 `handoffEpochs`，`/v1/browser/:ticket/{screenshot,state}` 与 `/v1/browsers/screenshot`（本机、云桌面、云 `browserd`）在 `await` 前后及异常分支双重核验 `assertObserverUnchanged`，非 `admin` 在途跨界一律丢弃数据返回 `409`，`admin` 预览仍为 `200`；`/v1/computers/:id/desktop/screenshot` 保持原 `v1-rbac.ts` `admin` 专属（`tasks:read` 为 `403`）且路由内同步含代数复验。
  4. **`N3` 已清零**：`packages/agent-runtime/src/browser.ts` 在页面或 `BrowserContext` 意外关闭及 `listPages` 清理时仅 `advance` 代数丢弃在途结果，不静默清空 `handoffs` 锁，仅显式 `closePage`/`return` 释放。
  5. **`N4` 已清零**：`BrowserSession.requestDismiss()` + `BrowserDialog` 将 `active` 接管态（含右侧栏临时接管与任务接管）的 `X` / `Escape` / 遮罩关闭统一路由至表单残留提醒，`preview` 态保持零请求直关。
- **有效证据位置（`/private/tmp/nuonuo-P3-AC12-4c11e05/`）**：
  - `handoff-r1.md`、`ac12-r1.patch`（2731 行，与当前工作区 12 个代码文件 diff 一致）
  - `targeted-tests-r1.log`：4 个专项测试文件 **89 passed**
  - `pnpm-check-r1.log`：11 工作区 `typecheck` 全过，**63 passed / 1 skipped** 文件（**584 passed / 2 skipped** 测试），`web` 与 `daemon` 生产构建通过
  - `web-interact-r1.log`（18 项关闭/残留提醒交互全过）、`web-interact-execution.log`（6 项设置页 `viewOnly: true` 只读桌面入口全过）、`web-interact.log`（首轮 16 项回归重跑全过）
- **非阻断观察（留存供最终跨期集成阶段兼顾评估）**：
  - **`OBS-1`**：`packages/sources/src/computer-browserd.ts` 在远端标签页或上下文意外崩溃关闭时仍沿用基线行为清理远端进程内 `handoffs`（虽无旧页敏感内容泄露且 daemon `handoffKeys` 仍持锁，但与本机 `N3` 的异常崩溃保锁语义未完全对称），在最终跨期集成回归 `AC-12` 时兼顾核对。
  - **`OBS-2`**：`app.ts` 键迁移在 `input.key !== nextKey` 时执行（覆盖正常单会话 UI 路径）；若多端 API 同时手工对同一云桌面并存注册 `desktop:root` 与 `desktop:browser` 双键，单键 `return` 按引用集合保留另一键，最终集成阶段核对多端重连/交还一致性即可。
- **未实测边界与例外**：
  - 云端浏览器与图形桌面均基于离线替身验证；未连接真实云电脑、真实 Gmail/外部账户、付费模型或真实运行库。
  - 真实云电脑 60fps 桌面流、跨网真实断连与远端真实浏览器单列为交付后待主人授权真机实测项。
  - 本段未触及 `prompts.ts`、`voice.ts` 或路由/审核决策规则，免跑 `pnpm eval`。
- **向下一段（`P1` `12-29-gmail-thread-followup`）移交条件（已满足）**：
  - `P1` 须直接在原工作区 `/Users/wuchunyu/Documents/MyProjects/nuonuo` 当前基线（`main@4c11e05` + 上述 12 个已验收 `P3-AC12` 未提交改动）上增量实施，**严禁回滚或覆盖上述 12 个文件的 `AC-12` 改动、`.trellis/config.yaml` 及 `12-15-*` 任务目录**；
  - 本任务（`12-29-decision-approval-handoff`）保持 `in_progress` 挂起，待 `P1 → P2` 依次验收交接后再续办 `Step 2~3`（`AC-11a`、`AC-11b`）与 `Step 4`（跨期集成及 `AC-12` 终段回归）。

### 7.3 `P1` / `P2` 交接接收与 `P3-AC11` + `AC-12` 复测 + 跨期联调派工校准（2026-12-29）

- **当前验收与交接核定**：
  - **前置基线接收：通过**（已核验 `P3-AC12`、`P1` `AC-01`~`08`、`P2` `AC-09`~`10` 交接台账与工作区一致性，准予启动 `P3-AC11` 及跨期联调派工）。
  - **本阶段终验状态：待实施（未先验收）**（`AC-11a`、`AC-11b`、`AC-12` `OBS-1`/`OBS-2` 补强复测及三期总联调尚未实施，待独立 Worker 交付与只读复审后再做终验）。
- **已接收的前置阶段会话与有效证据链（不重复有效单测，仅在跨期改动触及处回归）**：
  1. **`P3-AC12`**：实施 `10dcd4fc-681f-4496-9a88-601f2f0b0b1e`、复审 `45ecc6ce-ccf3-4d93-a946-8406e31e250b`，证据 `/private/tmp/nuonuo-P3-AC12-4c11e05/`。
  2. **`P1`（`AC-01`~`08` 第五轮终验通过）**：`P1-S1` `294a830f-d45b-4f08-82a7-1f157cfd79ab`（`/private/tmp/nuonuo-P1-S1-4c11e05/`）、`P1-S2` `444e6e2f-c09f-4f6f-8623-bdf2868fee5c`（`/private/tmp/nuonuo-P1-S2-4c11e05/`）、`P1-S3` 及返修 `214516d1-c803-40ec-a0da-cb8231f7610f`（`/private/tmp/nuonuo-P1-S3-4c11e05/`、`/private/tmp/nuonuo-P1-S3-fix-4c11e05/`）、只读复审 `71e5f56a-f00e-410c-a6ed-a907c84c8e7d`。
  3. **`P2`（`AC-09`~`10` 第六轮终验通过）**：实施与返修 `fdfd1aa2-2c79-4c34-abef-d253cd69633c`、只读复审 `83fdf4c1-54ba-47f6-a153-ef945b688440`，证据 `/private/tmp/nuonuo-P2-4c11e05/`（含 693 passed 单测、真实 `startDaemon --web` + `FakeGmail` + Playwright 37 项联调与离线 `pnpm eval` 15/3）。
- **当前工作区与数据库基线**：
  - `/Users/wuchunyu/Documents/MyProjects/nuonuo`，`main@4c11e05` + `P3-AC12` + `P1` + `P2` 已验收未提交增量；SQLite `user_version = 18`（迁移 `16` `followups`、`17` 补发锚点与活跃唯一索引、`18` `matters`/`background_pauses`/`feed` 扩展；**迁移 `1..18` 严禁修改**，确需新持久化列仅从 `19` 单向追加并同步 `effects.test.ts`）。
  - `.trellis/config.yaml`、根 `install.sh` / `package.json` 及 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/` 保持原样禁碰。
- **校准后的 `P3-AC11 + AC-12 复测 + 跨期联调` 授权范围与实施要点（不仅类型，必须打通真实链路）**：
  1. **P1 `followup` 休假处理与原卡真实推荐接线（`AC-11a`）**：打通 `packages/core/src/{followup.ts,followup.test.ts,index.ts}` → `apps/daemon/src/{app.ts,views.ts,runtime.ts}` → `packages/client/src/index.ts` → `apps/web/src/{api.ts,chatparts.tsx,RightPane.tsx,tasks.tsx,followup.test.ts,i18n.en.ts}`。当 `reason === 'vacation'` 明确包含可确定返岗日期时，在跟进记录/`FollowupResultMeta`/`TicketFollowupSummary` 及原对话 `FollowupCard` 与活动栏上给出真实可一键采纳的返岗后跟进推荐时间与一句理由，同时保留自选改期、结束与稍后处理；日期不明/歧义时**严禁编造日期**，自动退化为普通改期/结束。
  2. **同会话问题归组与专门审批全链路（`AC-11a` + `AC-11b`）**：打通 `packages/core/src/{model.ts,surface.ts,engine.ts,agents.ts,prompts.ts,review.ts,gate.ts,calendar.ts,localapps.ts}`（及对应 `*.test.ts`）→ `apps/daemon/src/{app.ts,runtime.ts,views.ts,events.ts,notices.ts,channel-approvals.ts}`（及 `app.test.ts`、`channel-approvals.test.ts`、`notices.test.ts`、`clients.test.ts`）→ `apps/web/src/{Chat.tsx,tasks.tsx,surface.tsx,live.ts,i18n.en.ts}`。实现同会话/任务普通问题集中归组（保留各自目标、版本、提交状态，单题提交不吞接管或审批，无效建议退化，稍后处理保留待办）；`review.ts` 确定性提取并展示执行器真实对象/动作/内容/附件/金额（模型摘要不替代实参），绑定任务/权限/目标账号/输入与本地附件内容哈希并在 `decide` 与 `executeApproved` 前二次重验（任何关键参数或已批附件篡改即 `expired` 停执），付款强制 `scope='once'` 逐次审批，聊天回复「好/同意」与推荐提交不代审批，`channel-approvals.ts` 在渠道无法完整展示实参/附件核对时引导回有权限客户端而非残缺一键同意。
  3. **`AC-12` 两项观察联调验证与如实补强**：在 `packages/sources/src/{computer-browserd.ts,computer.ts,computer.test.ts}` 与 `apps/daemon/src/{app.ts,app.test.ts}`（必要时配合 `packages/agent-runtime/src/browser*.ts`、`apps/web/src/browser*.ts(x)`）内验证并补强 `OBS-1`（云端 `computer-browserd.ts` 标签页/上下文意外关闭时仅推进代数丢弃在途调用、保留未交还 `handoffs` 锁不静默放开模型重开，对齐本机 `N3`）与 `OBS-2`（同一云桌面并存 `desktop:root` 与 `desktop:browser` 时按整桌面锁统一迁移/释放，消除双键残留）。
  4. **跨期统一联调与门禁**：新增跨期模拟集成测试文件（如 `apps/daemon/src/proactive-followup-integration.test.ts`）并在 `/private/tmp/nuonuo-P3-4c11e05/` 执行**真实本地 `startDaemon --web` + 临时库 + 模拟账号（`FakeGmail`/模拟动态源/模拟云与本机浏览器）+ Playwright 加载真实前端页面**端到端联调（串联同一约定经历创建→静音→暂停→重启→恢复→休假回执推荐→改选/回复/未回交付，并穿插多问题归组、外部实参与附件变更重批、付款逐次审批及 `AC-12` 接管隔离回归）；验证旧库（`v15` 及各阶段旧库）连续升级至最新 `user_version`；实跑全量 `pnpm check` 与离线零 Token `pnpm eval` 全绿。
- **继承并维持的未实测边界**：
  - 零真实 Google/Gmail/GitHub/IM 账号、零真实云电脑主机、零外网与付费 `NUONUO_EVAL_LIVE=1` 调用；Electron 宿主壳仅经共用 `@nuonuo/web` 静态构建与 `/v1` 协议覆盖；跟进试用默认 `enabled: false`，20 件真实样本观察留待三期终验交付后由用户本人开启。
- **下一段（父任务三期总终验与 Phase 3 收尾准备）交接条件**：
  - 独立开发 Worker 完成上述 `AC-11a`、`AC-11b`、`AC-12` 观察补强复测及真实本地 `daemon` + 前端跨期联调，全部专项测试、旧库升级、全量 `pnpm check` 与离线 `pnpm eval` 实跑全绿，证据落盘 `/private/tmp/nuonuo-P3-4c11e05/`；
  - 经独立只读评审会话复核零阻断、P3 TaskLead 终验通过并汇总 `AC-01`~`AC-12` 全期证据台账后，停在 `git commit`、`task.py archive` 与 `add_session.py` 之前交 Main 请求用户提交授权。

### 7.4 `P3-AC11` 与三期跨期联调首轮技术复核、同阶段小修与 Phase 3.3 规范评估（2026-12-29）

- **阶段技术验收结论**：**暂未通过（继续留待验）** —— `AC-01` ~ `AC-12`（含 `AC-11a`、`AC-11b`、`AC-12` `OBS-1`/`OBS-2`）主体实现、数据库迁移 `v19` 与真实本地 `daemon` 跨期联调均已核实到位，`P3-R1` 只读审查无安全/功能阻断；但 `OBS-R1-1`（低权限只读任务设备与已延期组展示无效/重复「稍后处理」按钮）属实际操作瑕疵，按要求纳入同一阶段小修闭环，全部符合后再执行子/父任务 `prd.md` 勾选与 Phase 3.4 提交分组落盘。
- **关联 Kettu 绑定会话记录（以 Kettu 会话 ID 为准）**：
  - 首轮开发 Worker（`P3-AC11`，因配额 429 中断未完整交付）：`5df5ef6f-cffc-4c1a-8c1d-7948ed6c61ca`
  - 续接闭环 Worker（`P3-AC11-cont`，接收并补强落盘成果、还原误入 `activity-runs.ts` 的 1 行修改）：**`824982f2-95c0-4b8d-a2c0-485fbc946261`**（注：`handoff.md` 内自报的 `537ad21c-17da-439a-88fc-55d7118d516d` 非 Kettu 绑定会话 ID，台账以 `824982f2-95c0-4b8d-a2c0-485fbc946261` 为准）
  - 独立只读审查 Worker（`P3-R1`）：**`31536998-63e1-4650-b6bd-b76434b2cecf`**（注：回执正文内自印 UUID `ba4aee48-...` 非 Kettu 会话 ID，以 `31536998-63e1-4650-b6bd-b76434b2cecf` 为准）
  - 阶段验收负责人（`TaskLead`）：`db31ba84-28c1-49de-b96f-308db4b1cd7b`
- **当前基线与首轮有效证据位置（`/private/tmp/nuonuo-P3-4c11e05/`）**：
  - 工作区：`/Users/wuchunyu/Documents/MyProjects/nuonuo`，`main@4c11e05` + `P3-AC12` + `P1` + `P2` + `P3-AC11-cont` 未提交增量；SQLite `user_version = 19`（迁移 `19` 单向追加 `followups.recommended_due_at` 与 `followups.recommended_reason`，`1..18` 未动；`activity-runs.ts` 已还原无改动；`.trellis/config.yaml` 与 `12-15-*` 保持原样）。
  - 已核验有效证据（未改动后端/评测处可在小修后合法复用）：
    - `targeted-tests.log`：21 文件 **336 passed**；
    - `e2e-real-daemon.log`（及 `e2e-{zh-main,zh-activity,zh-narrow,en-narrow}.png`）：真实本地 `startDaemon --web` + 临时 SQLite + `FakeGmail` + 模拟动态源 + 模拟本机/云浏览器 + Playwright **74 项断言通过**（Main 与 TaskLead 均已核实条数为 74）；
    - `pnpm-check.log`：11 工作区 `typecheck` + 69 passed / 1 skipped 文件共 **721 passed / 2 skipped** + `web`/`daemon` 生产构建通过；
    - `pnpm-eval.log`：离线零 Token `pnpm eval` **15 passed / 3 skipped**；
    - `handoff.md`、`p3.patch`、`p3-ac11.patch`。
- **确认纳入同阶段小修项（`OBS-R1-1`，最小改动，复用 Worker `824982f2-95c0-4b8d-a2c0-485fbc946261`）**：
  1. `apps/web/src/Chat.tsx`：按当前连接作用域判定 `canWriteTasks`（`scopes.length === 0 || scopes.includes('admin') || scopes.includes('tasks:write')`）；对未延期组 `askGroups.questions` 仅在 `canWriteTasks` 为真时传入 `onDefer={deferAsk}`（仅 `chat + tasks:read` 设备传 `undefined`，不再渲染点击即报 `403` 的按钮）；对已延期展开组 `askGroups.deferred` 不传 `onDefer`（去掉重复的「稍后处理」）；保留 `!canWriteTasks` 时 `answerAsk` 走普通带 `replyTo` 聊天消息 `send(text, ticketId)` 的回复路径，保留服务端 `v1-rbac.ts` 权限限制不变。
  2. `apps/web/src/tasks.tsx`：`GroupedQuestions`（及 `NeedsYou` 的 `onDefer` 按钮渲染条件）增加 `onDefer && !t.attentionDeferredAt` 防御守卫，杜绝已延期项重复展示「稍后处理」。
  3. 按影响补齐前端单测（`apps/web/src/{followup.test.ts,live.test.ts}`）与真实页面/全量 `pnpm check` 验证。
- **Phase 3.3（`trellis-update-spec`）规范沉淀评估结论（需派独立只改文档的 Worker 同步 `.trellis/spec/`）**：
  - 经载入 `trellis-update-spec` 并核对现有 `.trellis/spec/`，三期引入了跨层持久化状态机（DB `v16..v19`）、执行前二次哈希重验及接管在途隔离，且现有 `.trellis/spec/web/frontend/component-and-surface.md:26` 存在「已接管的临时窗口关闭时自动交还一次」的过时描述，**确需执行纯文档规范同步**（严禁碰业务源码）：
    1. `.trellis/spec/core/backend/security-and-memory.md`：按 7 段式 `Scenario` 补充 `AC-11b` `extractApprovalDetails` + `computeBinding`/`verifyApproval`（`decide` 与 `executeApproved` 双重校验任务/权限/账号/实参/本地附件 `sha256`）、`grantKey` 目标与账号绑定、`spending`/`structuredSpend` 强制 `scope='once'`、`ChannelApprovals` 残缺渠道拦截；**并写入 `OBS-R1-2` 扩展契约：未来任何以工单工作目录解析相对路径附件的 `plugin:*` / `source:*` / `mcp` 写工具，必须在构造 `ToolCall.input` 时显式提供 `cwd: ticket.directory`**。
    2. `.trellis/spec/core/backend/engine-and-agents.md`：补充 P1 `Followups`（仅主人 `webchat` 登记、`purpose: 'followup'` 受限 3 工具、起草后二次查信与版本 CAS 单卡交付、`afterCommit` 去重 `ticket.updated` 与 `syncResultCard`、休假仅唯一 4 位年份明确日期才生成推荐）、P2 `MatterDigest` 稳定业务键归并与 `PauseRegistry` 五范围围栏 + `AbortSignal` 网络中止 + 来源恢复游标推进跳过积压 + `isForced` 手动回合豁免、P3 `normalizeHumanAction` / `/tickets/:id/answer` / `deferAttention` 契约。
    3. `.trellis/spec/agent-runtime/backend/tools-and-isolation.md` 与 `.trellis/spec/sources/backend/plugin-sandbox-and-computers.md`：补充 `AC-12`（含 `OBS-1`/`OBS-2`）服务端可信上下文身份判定、接管期不向普通 `tasks:read` 放开画面读取（`await` 前后双重核验 `handoffEpochs`）、单调代数在途返回丢弃、本机与云 `browserd` 页面/上下文意外关闭保锁（`N3`/`OBS-1`）及云桌面整机键清理防双键残留（`B1`/`OBS-2`）。
    4. `.trellis/spec/web/frontend/component-and-surface.md`：修正第 4 节过时的「临时窗口关闭自动交还」表述为 `active` 接管态 `X`/`Esc`/遮罩统一经 `BrowserSession.requestDismiss()` 触发交还前表单残留提醒确认（及 `Execution.tsx` `viewOnly: true` 只读预览）；补充 `<ApprovalFacts />` 确定性实参展示与 `GroupedQuestions` 按 `canWriteTasks` 门控 `onDefer` 及已延期项去重约定（`OBS-R1-1`）。
- **未实测边界（保持不变）**：真实外部账号（Gmail/Google/GitHub/各 IM）、真实云电脑主机与公网 60fps 桌面流、付费 `NUONUO_EVAL_LIVE=1` 在线模型、独立拉起 Electron 宿主壳图形窗口、以及开启开关后的首批 20 件真实委托观察均不包含在本地实现验证中。
- **下一段（最终勾选与 Phase 3.4 提交分组草案）触发条件**：
  - 待 `OBS-R1-1` 小修返修与 Phase 3.3 `.trellis/spec/` 文档同步完成并经复核确认无误后，由 P3 TaskLead 更新本子任务与父任务 `prd.md`/`implement.md` 的最终验收勾选、证据总表及按依赖可落地的 Phase 3.4 完整提交分组草案（保留 `.trellis/config.yaml` 与 `12-15` 目录不变，不自动提交/归档）。

### 7.5 `P3-AC11 R1-fix`、Phase 3.3 规范同步复核与三期统一终验通过记录（2026-12-29）

- **终验结论**：**通过（本子任务 `AC-11a`、`AC-11b`、`AC-12` 及父任务 `AC-01` ~ `AC-12` 三期统一 L 级技术验收全部通过，0 阻断）**。按要求保持本子任务 `in_progress` 与父任务原状态（不 `start` 父任务、不提交、不归档、不运行 `add_session.py`），停在 Phase 3.4 提交确认前。
- **本轮增量交付与独立复核会话记录（以 Kettu 绑定会话 ID 为准）**：
  1. **清单 A · `P3-AC11-cont` 二轮 `R1-fix`（`OBS-R1-1` 同阶段小修，等级 `XS`）**：复用 Worker **`824982f2-95c0-4b8d-a2c0-485fbc946261`**，严格仅触碰授权 4 个前端文件 `apps/web/src/{Chat.tsx,tasks.tsx,followup.test.ts,live.test.ts}`（零后端/RBAC/规范改动）。
     - 通过 `canWriteTaskScopes(scopes)`（仅 `[]`、`admin`、`tasks:write` 为真）响应式门控 `Chat.tsx` 未延期组 `askGroups.questions` 的 `onDefer`（仅 `chat + tasks:read` 设备不展示点击报 `403` 的「稍后处理」按钮，继续经带 `replyTo` 的普通聊天消息作答并即时刷新工单）；已延期展开组 `askGroups.deferred` 不传 `onDefer`，且 `tasks.tsx` 的 `GroupedQuestions` 与 `NeedsYou` 双重加固 `onDefer && !t.attentionDeferredAt` 防御守卫，保留服务端 `v1-rbac.ts` `tasks:write` 强校验不变。
  2. **清单 B · `P3-SPEC`（Trellis Phase 3.3 规范同步，等级 `XS`）**：独立 Worker **`8f66adee-d0fe-4366-8b98-4da35c5ae423`**（内部运行时自报 `b2db122d-6c62-4292-bcdf-7e8d6b9796a1`，台账以 Kettu 会话 ID `8f66adee-d0fe-4366-8b98-4da35c5ae423` 为准），严格仅修改 5 份授权 `.trellis/spec/` 文档（`+370 / -12`，`git diff --check` 零空白错误）：
     - `.trellis/spec/core/backend/security-and-memory.md`（补充 `AC-11b` 确定性实参、双重重验、`grantKey` 目标/账号粒度、花钱强制 `once`、渠道拦截，并将 `OBS-R1-2` 明确标注为将来扩展约定：未来按 `ticket.directory` 解析相对路径本地附件的 `plugin:*`/`source:*`/`mcp` 写工具须显式提供 `cwd: ticket.directory`）；
     - `.trellis/spec/core/backend/engine-and-agents.md`（补充 `Followups` `v16/17/19`、`Matters` 单调归并、`PauseRegistry` 五范围围栏 + `AbortSignal` 中止 + 恢复游标推进跳过积压 + `isForced` 手动豁免、`normalizeHumanAction` 与逐题作答/延期）；
     - `.trellis/spec/agent-runtime/backend/tools-and-isolation.md` 与 `.trellis/spec/sources/backend/plugin-sandbox-and-computers.md`（补充 `AC-12` 服务端可信身份、接管期旁观 `tasks:read` 双重代数核验 `409`、单调代数在途丢弃、本机 `N3` 与远端 `browserd` `OBS-1` 意外关闭保锁、云桌面 `B1`/`OBS-2` 整机键迁移与清理）；
     - `.trellis/spec/web/frontend/component-and-surface.md`（修正第 4 节过时描述为 `BrowserSession.requestDismiss()` 接管关闭强制触发残留提醒 + `Execution.tsx` `{ viewOnly: true }` 只读预览，补充 `<ApprovalFacts />` 与 `canWriteTaskScopes` 延期门控/去重）。
  3. **`P3-R1` 二轮独立增量只读复核**：复用只读审查 Worker **`31536998-63e1-4650-b6bd-b76434b2cecf`**，逐项抽核清单 A + 清单 B 与 `v19` 源码一致，确认 **0 阻断**，`OBS-R1-1` 已收敛闭环，`OBS-R1-2` 已准确作为未来扩展约定落盘；未改动部分复用首轮 `P3-R1` 通过结论。
  4. **验收负责人（`TaskLead`）**：`db31ba84-28c1-49de-b96f-308db4b1cd7b`（交叉复核 `p3-r1-fix.patch`、5 份规范 `git diff`、运行日志条数与 `git status --porcelain`，不重复执行已通过测试）。
- **最新最终有效证据（位于 `/private/tmp/nuonuo-P3-4c11e05/`，最新 E2E 80 项与 `pnpm check` 723 过取代首轮 74 项与 721 过）**：
  - `handoff-r1-fix.md`、`p3-r1-fix.patch`（261 行，仅 4 个授权前端文件）、`p3.patch`（同步最新工作区）；
  - `web-tests-r1-fix.log`：10 文件 **105 passed**；
  - `e2e-real-daemon.log`（及新增 `e2e-zh-readonly-deferred.png` 与更新的 `e2e-{zh-main,zh-activity,zh-narrow,en-narrow}.png`）：真实本地 `startDaemon --web` + 临时 SQLite（含 `v15 -> v19` 升级）+ `FakeGmail` + 模拟动态源 + 本地无头 Chromium / `browserd.mjs` / 云桌面替身 + Playwright **80 项全 `ok: true`**（含 `chat + tasks:read` 真页面无「稍后处理」按钮且普通 `replyTo` 回复成功、管理员展开已延期组零重复按钮、服务端 `/answer` 与 `/attention/defer` 仍 `403`、375px 中英文窄屏零溢出及 `OBS-1`/`OBS-2` 云接管回归）；
  - `pnpm-check.log`：11 工作区 `typecheck` + **69 passed / 1 skipped** 文件共 **723 passed / 2 skipped** + `web` 与 `daemon` 生产构建全绿；
  - 合法复用的未受影响有效证据：`targeted-tests.log`（21 文件 336 passed，且已被最新全量 `pnpm check` 完整覆盖）、`pnpm-eval.log`（离线零 Token `pnpm eval` **15 passed / 3 skipped**）及 `/private/tmp/nuonuo-P3-AC12-4c11e05/`、`P1`、`P2` 阶段证据。
- **P3 验收状态与实测边界核定**：
  - **`AC-11a`**：**已验证（本地隔离模拟 + 真实本地 daemon/Web 联调）**；真实外部邮箱休假回执属交付后试用范畴（**未实测**）。
  - **`AC-11b`**：**已验证（本地隔离模拟 + 真实本地 daemon/Web 联调）**；真实外部支付网关与真实第三方 IM 账号回调属外部真实环境（**未实测**）。
  - **`AC-12`（含 `B1`、`N1`~`N4`、`OBS-1`、`OBS-2`）**：**已验证（本机真实无头 Chromium + 本地 `browserd.mjs` 子进程与云图形桌面替身 + 真实本地 daemon/Web 联调）**；真实云电脑公网主机 60fps noVNC 桌面流/跨网断连及独立拉起 Electron 宿主壳图形窗口属外部/宿主环境（**未实测**）。
- **收尾交接状态**：本子任务 [`prd.md`](./prd.md) 及父任务 [`prd.md`](../12-29-proactive-followup/prd.md) / [`implement.md`](../12-29-proactive-followup/implement.md) 已同步完成最终验收勾选、全期证据汇总与 Phase 3.4 按依赖可落地的完整提交分组草案（保留 `.trellis/config.yaml` 与 `12-15-adaptive-chat-width-and-pane-collapse/` 原样未动）。
