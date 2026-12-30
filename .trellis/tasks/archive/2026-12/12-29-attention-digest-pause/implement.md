# Implementation Plan — P2 同事项提醒合并、静音与检查暂停（AC-09、AC-10）

- **所属任务**：`.trellis/tasks/12-29-attention-digest-pause`（父任务：`12-29-proactive-followup`）
- **产品规格与设计依据**：《糯糯主动跟进方案》v1（`art_01MAZSPNVHC4D49CV42S9YKC8S`）第 1、5 节，父任务 [`../12-29-proactive-followup/prd.md`](../12-29-proactive-followup/prd.md)、[`../12-29-proactive-followup/design.md`](../12-29-proactive-followup/design.md) 定稿，以及本任务定稿 [`prd.md`](./prd.md)、[`design.md`](./design.md)
- **上下文清单状态**：[`implement.jsonl`](./implement.jsonl) 与 [`check.jsonl`](./check.jsonl) 已完成配置并通过 `task.py validate`
- **基线与工作区**：`/Users/wuchunyu/Documents/MyProjects/nuonuo`，基线 `main@4c11e05`（三期按 `P1 → P2 → P3` 依次共用原工作区交接）
- **当前状态**：`in_progress`（**终验通过**：`AC-09`、`AC-10` L 级技术验收全部闭环，零阻断，准予交接进入 `P3` `12-29-decision-approval-handoff`；按三期一次性实施约定保留 `in_progress` 活动状态，待 `P3` 与全期集成验收完成后统一提交归档）
- **明确排除范围**：不新增机票数据源（机票仅作模拟夹具验证事实更新规则）、不扩大后台扫描、不改变现有审批决策逻辑、不统一关闭所有来源、不新增独立任务应用、**不得删除已有能力（如 `task` 级暂停）冒充修复**。

---

## 1. 跨阶段顺序、依赖与工作区保护边界

### 1.1 三期串行依赖关系
1. **前置依赖（P1 `12-29-gmail-thread-followup`，AC-01..AC-08）**：
   - P2 必须在 P1 完成实施与验收后启动，直接基于 P1 落地后的原工作区增量演进。
   - P2 复用 P1 已建立的**持久化跟进约定记录（含任务/来源绑定、到期时间、状态、版本号）**、**`Effects` 到期调度键**与**固定时钟模拟测试夹具**：明确约定默认按 P1 到点执行、不被普通摘要扣留，也不再通过晨报或多个入口重复催促；当用户明确暂停覆盖该约定时，尊重暂停并在恢复时先核对授权与任务状态再查一次现状。
2. **本阶段交付（P2 `12-29-attention-digest-pause`，AC-09、AC-10）**：
   - 沿用动态（`Feed`）、主聊、既有 `Routines`/站内汇总入口与 `apps/daemon/src/notices.ts`，落地**基于稳定业务标识的同事项提醒合并与消费前有效性过滤（AC-09）**及**「静音」与「暂停后台检查」严格分层控制（AC-10）**。
3. **下游衔接（P3 `12-29-decision-approval-handoff`，AC-11、AC-12）**：
   - P2 完成后保持提醒分类（独立审批 / 明确约定 / 普通可合并变化）、通知通道与活动栏状态契约正交稳定，供 P3 叠加 `HumanAction` 推荐理由、`review.ts` 真实执行参数约束及本机/云端浏览器接管隔离；严格遵守父设计“计时、邮件、摘要、建议和审批各有语义，不能相互提升权限”。
4. **跨期共用文件顺序交接**：
   - `packages/db/src/{schema.ts,migrations.ts}`、任务与活动视图、`/v1/*` 协议与 SDK、右侧活动栏、中英文文案及提示词均在 P1 落盘基础上做单向增量扩展，不推翻 P1 既有迁移与字段，同时记录旧库单向升级、重复执行与旧客户端协议降级兼容证据（注：SQLite 严格单向升级，旧二进制不可打开高 `user_version` 库）。

### 1.2 共用工作区保护红线（防覆盖 / 防冲突）
- **严禁回滚或覆盖既有未提交内容**：工作区当前存在已修改的 `.trellis/config.yaml`、并行任务 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/`（状态 `in_progress`）以及三期任务目录；实施与回退过程中**严禁执行 `git reset --hard`、`git checkout -- .`、`git clean`，严禁触碰 `.trellis/config.yaml`、根目录 `install.sh` / `package.json` 或其他任务目录**。
- **与 `12-15` 侧栏/聊天宽度任务的冲突避让**：
  - `12-15` 聚焦 Web 端响应式舞台宽度与左右侧栏折叠（`layout-responsive.ts`、`shell.tsx`、`App.tsx`、`Sidebar.tsx`、`index.css`、`Chat.tsx`、`surface.tsx`、`tasks.tsx`、`chatparts.tsx`）。
  - P2 前端聚焦 `apps/web/src/settings/Notifications.tsx`、`apps/web/src/settings/Assistant.tsx`、`apps/web/src/Activity.tsx`、`apps/web/src/RightPane.tsx`、`apps/web/src/live.ts`（含 `live.test.ts`）、`apps/web/src/api.ts`、`apps/web/src/i18n.en.ts`；服务端纳入本期新增编排模块 `apps/daemon/src/pauses.ts`，并允许最小必要跨层接线（`packages/plugins/src/{gmail.ts,fakes.ts,plugins.test.ts}` 来源恢复游标推进与网络 `AbortSignal` 中止、`packages/agent-runtime/src/{runtime.ts,runtime.test.ts}` 与 `packages/core/src/{engine.ts,engine.test.ts}` 任务级暂停真围栏）。在修改 `RightPane.tsx`（或确需触碰 `tasks.tsx`）前，必须先检查当前工作区 diff，仅做局部增量编辑，绝不覆盖 `12-15` 的响应式容器类名与侧栏状态机，并确保窄屏与中英文下状态清晰可读。
- **架构红线（`AGENTS.md`）**：
  - 严格遵守单向依赖：`db → models → agent-runtime → core → sources → plugin-sdk → plugins → daemon`；`packages/client`、`apps/web`、`apps/desktop` 零 `@nuonuo/*` 依赖。
  - Router 结构性无执行工具；汇总/晨报等无主人原话批次不得直接写 `active` 长期记忆（须走 `pending`）；严禁操作任何真实账号。

---

## 2. 阶段内实施顺序（Execution Checklist）

> **启动门禁（Phase 1.4）**：父子任务 `prd.md`、`design.md` 均已定稿，`implement.jsonl` 与 `check.jsonl` 已通过 `task.py validate`。待规划审批通过且前置 P1 完成验收后，由授权会话执行 `task.py start 12-29-attention-digest-pause` 切换为 `in_progress`，再派发独立开发 Worker（开发前加载 `trellis-before-dev`）。

### Step 1：持久化状态模型与单向增量迁移（`packages/db`）
- [x] 修改 `packages/db/src/schema.ts` 并在 `packages/db/src/migrations.ts` `MIGRATIONS` 数组末尾追加新迁移步骤（遵循 `db/backend/database-guidelines.md`：严禁改动既有迁移步骤、禁止假设空库重建，**同步更新 `packages/db/src/effects.test.ts` 中的 `user_version` 断言**；旧库升级默认不暂停，兼容空库、旧库及 P1 升级库）：
  - **待汇总事项持久化记录**：按稳定业务事项标识（`matterKey` + `source` + 可见范围，**严禁靠近似标题模糊合并**；无可靠业务标识的内容保持独立不合并）保存待汇总引用、最近事件时间/序号（防乱序回退）、当前事实快照、核实时间 `checkedAt`、时效/有效标记（有效 / 已解决 / 已过期 / 未知）、版本号与站内投递/已读水位。
  - **静音与暂停持久化记录**：在服务端持久化「静音」开关（通知层）与「暂停后台检查」范围及单调递增版本号（覆盖选中来源、单项任务/约定或主动筛查；重启后严格保持暂停态）。
  - **事务与后置副作用规范**：多表/状态与队列同写统一包入 `store.atomic(() => { ... })`，`Bus` 事件与唤醒动作统一经 `store.afterCommit(() => ...)` 触发，杜绝回滚幽灵事件。
- [x] 补充数据库迁移与状态单元测试：覆盖旧库默认不暂停、`user_version` 递增校验、同业务标识乱序事件拒覆写新事实、无可靠标识项互不合并、重启状态保持。

### Step 2：同事项提醒合并、消费前过滤与单次交付（`packages/core`、`apps/daemon/src/notices.ts`）— AC-09
- [x] **前置持久化归并（替代历史横幅反推）**：
  - 改造 `apps/daemon/src/notices.ts`（及关联核心汇流层）：普通变化在安静时间或对话活跃期延后时，按稳定事项标识持久化最新待汇总引用与版本，同一事项多次波动只更新最新事实与核实时间，绝不合并不同事项。
- [x] **对话停顿 / 晨报消费与失效淘汰**：
  - 以对话停顿或既有晨报（沿用现有 `Routines` 或站内汇总入口，**不替主人自动开新付费任务**）为消费点；
  - 消费时按调用方权限与事项最新有效记录过滤：已涨回预算外、已解决、已过期或状态未知的事项直接淘汰，**绝不报旧价格或把未知/过期当作当前事实**；
  - 若过滤后无任何新有效事实，**静默跳过，不发空摘要**；若汇总过程遇临时故障，保留待核实引用，绝不重放旧横幅。
- [x] **已读、并发与跨入口防重**：
  - 原子核验已读水位（动态已读 / 对话已读）、已解决状态、已通知版本与并发版本，确保同一结果版本在已读、乱序、重启或队列重放后**至多一次站内交付**；
  - P1 明确约定结果不进入普通摘要扣留，交付后也不再通过晨报或其他入口二次催促；审批（`approval`）始终走原有独立即时通道。

### Step 3：「静音」与「暂停后台检查」全链路围栏及恢复核实（`packages/sources`、`packages/core`、`apps/daemon`）— AC-10
- [x] **通知层「静音」**：
  - 仅在通知出口停止普通提醒（横幅与聊天渠道外发），后台定时读取、事件复核、模型调用与站内结果落库照常按时运行；审批与手动测试通知不受影响。
- [x] **服务端「暂停后台检查」（五道围栏 + 粒度隔离）**：
  - 在**调度触发、来信事件复核、失败重试、模型调用前、结果交付前**五处统一校验服务端暂停范围与版本：
    1. 暂停生效时，立即**撤销对应待执行队列项（`Effects` / 定时器）并尽力中止在途请求（AbortSignal）**；
    2. 选中某来源暂停时，该来源的后台轮询/扫描与主动筛查一并停下；**单项约定/任务暂停绝不牵连共享同一来源的其余工作**；
    3. 迟到返回的旧回调核对暂停状态与版本号后**严禁写入结果，也严禁重新入队重试**；
    4. 未选中来源、主人主动发起的手动工作与所有审批照常运行；服务重启后保持暂停不丢失；
    5. `Watchdog` 跳过已暂停范围内的等待项，零误报、零唤醒模型调用。
- [x] **影响范围预览与安全恢复**：
  - 操作暂停前及暂停生效期，均可查询并展示影响范围及涉及的具体约定清单（关联的 P1 待查约定、启用中 `Routines`、受控来源）；
  - 点击「恢复」时：**先检查来源授权与任务当前状态**，若仍有效则按当前时间**只核实现状一次**（不批量补报暂停期错过的历史变化或周期），随后重建将来的正常调度。

### Step 4：`/v1/*` 协议、RBAC、客户端 SDK 与中英窄屏界面（`apps/daemon`、`packages/client`、`apps/web`）
- [x] **HTTP / SSE、全链路作用域过滤与脱敏统计（`apps/daemon/src/app.ts`、`v1-rbac.ts`、`events.ts`、`search.ts`、`views.ts`）**：
  - 状态写入沿用现有设置（`admin`）或任务变更（`tasks:write`）最小权限并校验版本（过期并发修改返回 `409` 冲突并刷新）；按设备 `scopes` 统一过滤**查询、搜索、重连快照（`/v1/state`）、SSE 事件与通知**（仅 `approvals` 权限设备不可读取邮件/约定详情；旧客户端保留普通通知设置兼容）。
  - 运行与试用统计仅记录事件类别、次数与模型用量，**严禁在日志、指标或系统横幅中记录正文、令牌或账户凭据**。
  - 若扩展 `settings-tools.ts` 供主人直聊切换静音/暂停，强制校验 `isOwnerDirectTurn` 并返回涉及的约定清单。
- [x] **SDK 与 Web / 桌面共用视图（`packages/client`、`apps/web`）**：
  - 在 `packages/client/src/index.ts` 与 `apps/web/src/api.ts` 同步新增可选字段（确保通过 `web-types.test.ts` 与 `harness.test.ts`）。
  - 沿用现有设置页（`Notifications.tsx` / `Assistant.tsx`）与右侧活动栏（`RightPane.tsx`）展示静音 vs 暂停状态、操作前影响范围与受影响约定预览、以及恢复入口；验证**中英文切换、窄屏抽屉与桌面端共用 Web 视图下均能清晰看清状态且操作可达**。
  - 所有新增前端中文文案一律用 `tx('...')` 包裹并同步补齐 `apps/web/src/i18n.en.ts`（占位符一致、无孤儿键）。

---

## 3. 检查门禁与验证边界（Verification & Gates）

### 3.1 隔离模拟回放（必验，零真实网络 / 零真实账号）
全部验收用例在可控假时钟、内存 SQLite、模拟机票事实流、P1 模拟 Gmail 线程与 Mock `ModelHub` 计数下执行：
- [x] **AC-09 模拟验证**：
  1. 同一航班夜间两次降价 → 晨报前涨回预算外：不报旧价、不发空摘要；
  2. 同一航班夜间两次降价 → 晨报时仍在预算内：仅合并交付最新一次价格与核实时间；
  3. 已读、已解决、过期、乱序事件到达、服务重启、队列重放：均不再重复推送同一结果；
  4. 不同事项（或无稳定业务标识的通知）：各自独立，绝不误合并；
  5. P1 明确约定到点执行不被摘要扣留，且交付后晨报不再重复催促；审批全程独立即时送达。
- [x] **AC-10 模拟验证**：
  1. 操作前预览准确返回影响范围与涉及的约定；
  2. 「静音」下定时检查、模型复核与站内更新照常，普通提醒推送为 `0`，审批正常送达；
  3. 「暂停后台检查」下选中范围的定时读取、来源后台扫描、事件复核、重试与模型调用全部为 `0`；待执行项已撤销，在途/迟到回调不写库、不重入队、不推送；单项暂停不影响同来源其他工作；重启后仍保持暂停；未选来源、主人手动工作与审批不受影响；
  4. 「恢复」时先验来源授权与任务状态（如暂停期间已撤权则报无法核实且停读），有效项仅按当前时间查一次现状并重建未来调度，零批量补报。
- [x] **界面与兼容验证**：旧库升级默认不暂停、旧客户端协议降级正常、RBAC 权限隔离正确、中英文与窄屏状态文案清晰无截断失真。

### 3.2 自动化命令门禁（必验 & 条件必验）
- [x] **模块专项回归**：
  - `pnpm test packages/db/src/ packages/core/src/ packages/sources/src/ apps/daemon/src/notices.test.ts apps/daemon/src/app.test.ts apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts apps/web/src/`
- [x] **全量必跑门禁**：
  - `pnpm check`（11 个工作区 `typecheck` + 全量 Vitest 单测与架构/i18n 护栏 + `web` 与 `daemon` 生产构建）。
- [x] **条件必跑门禁（`pnpm eval`）**：
  - 若修改了 `packages/core/src/prompts.ts`、`packages/core/src/voice.ts`、Router 提示词或 `apps/daemon/src/settings-tools.ts` 中的路由/设置决策规则，**必须执行**离线回归 `pnpm eval`；未触碰相关文件与规则时免跑并在交付证据中注明。默认不执行消耗真实 Token 的 `NUONUO_EVAL_LIVE=1 pnpm eval`。
- [x] **Trellis 质量审查（Phase 2.2）**：
  - 执行 `trellis-check` 覆盖全受影响包的质量清单与跨层契约。

### 3.3 真实验证边界（硬性禁令）
- **严禁操作真实账号**：规划、开发、单测与验收全流程严禁连接真实邮箱/IM/GitHub 账号，严禁触发真实外部请求、远端草稿写入或外发消息。
- **人工试用边界**：仅在三期隔离模拟与自动化门禁全部通过后，由用户本人在独立授权测试环境自行决定是否开启小范围对照观察。

---

## 4. 风险清单与回退方案（Risks & Rollback）

### 4.1 关键风险与防控
| 风险点 | 触发场景 | 防控措施 |
|---|---|---|
| 误合并不同事项或乱序倒退 | 靠标题文本相似合并，或旧事件晚到覆盖新价格 | 强制只按稳定业务标识合并（无标识则独立）；写入核对事件时间戳/版本水位，拒绝旧事实覆写新事实 |
| 误吞审批或扣留明确约定 | 合并拦截面过宽，影响 `approval` 或 P1 到点约定 | 审批走独立通道直通；P1 明确约定不入普通摘要，交付后记录已通知水位防止晨报二次催促 |
| 暂停漏拦重试或在途写库 | 仅拦入口未拦重试队列或迟到回调，导致暂停后仍有读取/写库 | 五处统一校验暂停版本，暂停时撤销待执行项并触发 `AbortSignal`，旧回调禁写结果且禁重排队 |
| 单项暂停误伤共享来源 | 暂停某一条跟进却关停整个 Gmail/GitHub 来源 | 区分“来源级暂停”与“单项约定/任务级暂停”，单项暂停仅拦自身调度与复核键 |
| 回退误解除用户暂停（高危） | 汇总异常回退时把暂停状态一并清空，导致后台偷跑 | 优先停用汇总消费并退回普通通知设置，**严格保留用户已有暂停与审批偏好，严禁把暂停变自动恢复** |
| 数据库高版本拒开导致降级失败 | `migrate()` 校验 `user_version > MIGRATIONS.length` 直接抛错，旧二进制或删迁移代码无法打开已升级库 | **禁止承诺直接降级旧二进制、禁止删库或倒退 `user_version`**；定向代码回退必须保留已应用迁移版本、Schema 定义与兼容读取 |
| 破坏并行未提交工作 | 误覆盖 `.trellis/config.yaml` 或 `12-15` 侧栏响应式改动 | 锁定允许修改范围；编辑 `RightPane.tsx` / `tasks.tsx` 前先核对 diff；禁止全仓 git 还原命令 |

### 4.2 分级回退边界（Rollback Boundaries — 遵循 `db/backend/database-guidelines.md`）
> **核心约束**：`packages/db/src/database.ts` 在 `openStore()` 时强制检查 `user_version <= MIGRATIONS.length`，磁盘库一旦应用新迁移推进了 `user_version`，**旧二进制打不开高版本库**，绝不能仅凭新增表/列结构可空就承诺直接降级旧二进制或撤回已应用的迁移步骤。

1. **第一优先级：运行时停用汇总功能、保留暂停保护（首选，零迁移变动）**：
   - 优先停用待汇总消费入口（普通通知退回按现有 `Notices` 即时规则与安静时间处理），保留库内待核实引用但不重放旧横幅；
   - **严格保留用户已生效的「暂停后台检查」范围、暂停拦截与审批偏好，禁止把暂停变为自动恢复**。
2. **第二优先级：保留迁移版本的定向业务代码回退（严禁删库、严禁倒退 `user_version`）**：
   - 若确需在代码层定向撤回有缺陷的汇总消费或前端入口（限于 `Step 4 → Step 2` 对应业务模块），**必须完整保留已应用的 `packages/db/src/{migrations.ts,schema.ts}` 迁移步骤（及 `effects.test.ts` 的 `user_version` 断言）、数据表兼容读取能力以及服务端已持久化的暂停围栏与审批偏好**；
   - **严禁删除或修改已应用的迁移版本、严禁删库重建、严禁手工倒退 `PRAGMA user_version`、严禁直接切换回不含该迁移版本的旧二进制**；
   - **严禁回滚或覆盖** P1 已落地改动、`.trellis/config.yaml`、根目录 `install.sh` / `package.json` 及 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/`。

---

## 5. 首轮技术验收记录与一次性完整返修包（2026-12-29）

### 5.1 会话记录、基线与已核验有效证据
- **授权与基线**：依据父任务 [`../12-29-proactive-followup/research/decisions.md`](../12-29-proactive-followup/research/decisions.md)（用户已批准三期一次性实施）；工作区 `/Users/wuchunyu/Documents/MyProjects/nuonuo`，基线 `main@4c11e05` + 前置已验收 `AC-12` 与 `P1` 未提交增量；SQLite `user_version = 18`（新增迁移 18：`matters`、`background_pauses` 及 `feed` 扩展列，1..17 未改动）。
- **关联会话**：
  1. **规划/验收 TaskLead**：规划会话 `64af2147-8144-414c-888b-3eac6352e332`，当前验收会话 `d1545e7f-a32e-4e38-86bb-1700c3e43c23`（只读核验源码差异与外部证据，未复跑已过测试，未改业务代码）。
  2. **P2 首轮实施 Worker**：`fdfd1aa2-2c79-4c34-abef-d253cd69633c`，证据目录 `/private/tmp/nuonuo-P2-4c11e05/`（`handoff.md`、`targeted-tests.log` 493 passed / 2 skipped、`pnpm-check.log` 670 passed / 2 skipped、`pnpm-eval.log` 15 passed / 3 skipped、`web-interact.log` 模拟 `/v1` UI 33 项、`p1-regression-interact.log` P1 回归 71 项、`web-{zh-desktop,en-desktop,zh-narrow}.png`）。新增 `apps/daemon/src/pauses.ts` 分层合理（位于 `daemon` 组合根层，无逆向依赖），已正式纳入本期授权范围。
  3. **P2 首轮独立只读复核（P2-R1）**：`83fdf4c1-54ba-47f6-a153-ef945b688440`，检出 6 项阻断（`B1`–`B6`）与 5 项次要/清理问题（`N1`–`N5`），经 TaskLead 逐项对照当前工作区源码全部复核属实。

### 5.2 首轮技术验收结论、AC 状态与未实测边界
- **首轮技术验收结论**：**未通过（Blocked）**。禁止进入下一段 `P3`（`AC-11` 及跨期总联调）交接，须派发独立开发 Worker 完成 `P2-R2` 一次性完整返修并经只读复审通过。
- **AC 分项核定（保留可复用成果，锁定待修缺口）**：
  - **已验证可复用基础（返修不得破坏或回退）**：
    - 迁移 `18` 单向升级、`effects.test.ts` `user_version = 18` 断言与旧库默认无暂停/无静音兼容；
    - `Matters` 按 `(matterKey, source, scope)` 稳定业务标识合并、乱序 `eventAt/eventSeq` 拒绝、无标识项独立不合并、审批与明确约定（`NoticeCategory`：`approval` / `agreement` / `ordinary`）独立分流；
    - `PauseRegistry` 持久化 epoch/版本、`Routines.skipMissed` 恢复不补跑周期、`Followups` O1/O2 卡片版本同步、RBAC 端点权限与 `threadUrl` 作用域脱敏。
  - **待返修闭环项**：
    - **AC-09 未闭环**：受 `B1`（`Activity.tsx` 挂载即 `POST /feed/seen` 导致 `Matters.pending()` 将待汇总项当作已读清空，`DigestPanel` 与「现在汇总」在真实流程中失效）、`N1`（「现在汇总」在安静时间/对话活跃期返回空数组误报“无新有效变化”）、`N5`（`feed.updated` 未失效 `['digest']`）阻断。
    - **AC-10 未闭环**：受 `B2`（来源级恢复在撤权/停用时把已交付 `draft_delivered` / `needs_decision` 卡片覆盖为 `unverifiable` 丢失草稿正文）、`B3`（来源恢复从旧 `historyId` 重放暂停期 Gmail 历史积压 + 在途/后续插件网络请求未接入 `AbortSignal` 硬中止）、`B4`（`task` 级暂停未真正中止/拦截该任务的 Worker 模型调用、结果交付与 `post_update` 普通动态通知，且 `RightPane.tsx` 缺少 `task` 选项）、`B5`（`POST /v1/pauses/resume` 传 `{ scopes: [] }` 误恢复全部暂停）、`B6`（`apps/web/src/live.ts` 未处理 `pause.updated` 致非 `admin` 设备不刷新）、`N2`–`N4` 阻断；且首轮 Web 验证仅用模拟 `/v1` harness，缺少**真实 `daemon` + 模拟来源 + 浏览器页面交互端到端联调**证据。
- **未实测边界（严格单列，不以模拟替身冒充实测）**：
  1. **外部真实账号与付费模型未实测**：全程禁止并保持零真实 Gmail/Google/GitHub/Telegram 账号连接、零外网请求、未运行 `NUONUO_EVAL_LIVE=1 pnpm eval`。
  2. **Electron 桌面宿主壳未单独拉起实测**：仅通过共用 `@nuonuo/web` 构建产物与 `/v1` 协议契约覆盖桌面共用视图。
  3. **真实邮箱样本观察待整项交付后由用户本人开启**：跟进试用开关保持默认关闭（`enabled: false`）。

### 5.3 P2-R2 一次性完整返修包（One-Shot Rework Specification）
> **硬性原则**：允许最小必要跨层接线；**保留已交付结果、来源恢复只核实现状、实际停止与中止后续网络请求、验证真实 `daemon` 配合模拟来源与页面交互（严禁只用 UI 模拟替代联调）、严禁删除已有能力（如 `task` 范围暂停）冒充修复**。

- [x] **1. 解决 `B1` + `N1` + `N5(digest)`：解耦动态页自动消红点与待汇总消费，打通真实站内汇总入口**
  - **位置**：`packages/core/src/digest.ts`、`apps/daemon/src/{notices.ts,app.ts}`、`apps/web/src/{Activity.tsx,live.ts,api.ts,i18n.en.ts}`、`packages/client/src/index.ts`。
  - **要求**：
    1. 将打开动态页自动触发的 `POST /v1/feed/seen`（消除导航红点）与 `Matters` 的“已消费/显式已读”解耦：`feed.seen` 不得直接清空尚未汇总消费的 `Matters.pending()`；仅当事项已被即时横幅送达、已被汇总（`pause` / `morning` / `manual`）消费、或对应动态被用户显式收起/点踩（`dismissed` / `reaction === 'down'`）或显式标为已读时，才标记该版本已消费/已读，确保打开动态页能稳定看到 `DigestPanel` 并点击「现在汇总」消费，同时消费后（含重启/重放/晨报轮询）同一版本绝不二次推送；
    2. 修正 `consumeDigest('manual')` 与 `POST /v1/digest/consume`（`N1`）：用户主动点击「现在汇总」不受自动延后条件（`isQuiet` / `conversationActive`）空拦——若有有效待汇总事项，执行站内汇总消费并返回 `delivered`（若当前处于 `muted` / `banner=false` / `isQuiet`，抑制系统弹窗横幅但完成站内汇总并返回明确提示状态如 `bannerSuppressed` / `reason`），仅在无任何有效待汇总变化时显示「没有新的有效变化，未发空摘要」；
    3. `apps/web/src/live.ts` 中 `feed.updated` 同时失效 `['feed']` 与 `['digest']`；`Activity.tsx` 操作后同步刷新 `['digest']` 与 `['feed']`。

- [x] **2. 解决 `B2`：来源停用/撤权恢复时严格保留已交付结果卡片**
  - **位置**：`apps/daemon/src/pauses.ts`（`PauseService.resume`）、`packages/core/src/followup.ts`（`markUnverifiable` / `resumeAfterPause`）。
  - **要求**：当恢复发现来源已停用、未授权或账号不一致时，**仅对尚未交付结果卡的 `waiting` / `checking` 跟进置为 `unverifiable`**；对已处于 `draft_delivered`、`needs_decision`、`unverifiable` 的跟进，**严格保留原有站内结果卡片正文（如催信草稿）、`meta`、状态与版本号**，仅确保无残留待执行队列项，绝不覆写已交付内容。

- [x] **3. 解决 `B3` + `N3` + 网络请求硬中止：来源恢复只核实现状（跳过暂停期积压）并实际中止在途与后续网络请求**
  - **位置**：`packages/plugins/src/{gmail.ts,fakes.ts,plugins.test.ts}`、`packages/sources/src/{kind.ts,registry.ts,registry-pause.test.ts}`、`packages/core/src/followup.ts`、`apps/daemon/src/{pauses.ts,runtime.ts}`。
  - **要求**：
    1. **跳过暂停期历史积压（`B3`）**：来源从暂停态恢复时（区分于非暂停的普通重启/休眠唤醒），先将来源增量游标推进到当前最新状态而不回放暂停期积压历史（Gmail 在恢复启动轮询前拉取当前 `/profile` 的最新 `historyId` 更新 `ctx.state.set('historyId', profile.historyId)`，不逐封回放暂停期间的 `messageAdded` / `labelAdded` 触发批量补报；关联的 `waiting` 跟进约定仍由 `resumeAfterPause` 按当前时间核实现状一次）；
    2. **禁止短暂拉起未授权/已阻断来源（`N3`）**：`PauseService.resume` 将 `blockedSources` 传入 `sources.syncPaused({ skip: blockedSources })`（或在 `syncPaused` 内前置过滤），未授权/已停用来源全程保持停读，绝不先 `start()` 触发一次 `pollOnce()` 再 `stopSource()`；
    3. **实际停止与中止在途及后续网络请求**：打通 `Followups` `AbortController.signal` → `runtime.ts` `gmailBridge(body, signal)` → `Request(..., { signal })` → `gmail.ts` `followupBridge` → `api()`；在 `packages/plugins/src/gmail.ts` 的 `api()` / `calendar()` 中通过 `AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])])` 传入 `fetch`，并在 `pollOnce` 与 `followupBridge` 每次循环请求前检查 `aborted`，确保暂停触发瞬间立即中止在途 HTTP 请求且后续网络请求数为 `0`。

- [x] **4. 解决 `B4` + `N5(task UI)`：补齐 `task` 范围暂停全链路真围栏（严禁删除 `task` 范围）**
  - **位置**：`packages/agent-runtime/src/{runtime.ts,runtime.test.ts}`、`packages/core/src/{engine.ts,engine.test.ts,digest.ts,feed.ts}`、`apps/daemon/src/{pauses.ts,notices.ts,runtime.ts}`、`apps/web/src/{RightPane.tsx,i18n.en.ts}`。
  - **要求**：
    1. **暂停即时停机**：`PauseService.pause` 命中 `kind: 'task'`（`ticketId`）时，除撤销关联跟进队列外，立即中止该工单 `sessionId` 及其子 `subagent` 会话的在途模型回合与后台命令（调用 `agents.cancel` 中止运行态/排队态，保持工单未结束 `ended === null`，不伪造成用户永久停止工单）；
    2. **执行、模型与交付围栏**：在 `AgentRuntime` / `Engine` 注入 `isTicketPaused(ticketId)` 校验——任务暂停期间，禁止外部订阅事件唤醒该任务 Worker、禁止后台步进发起模型调用、跳过重启 `recover` 唤醒，并拦截迟到 `report` / 结果交付（不写报告交付、不唤醒 Router）；主人显式直聊手动工作与独立 `approval` 审批不受影响；
    3. **动态与汇总通知围栏**：`Notices.feed` / `consumeDigest` 通过关联 `feed.ticketId`（及工单真实来源）检查 `isTicketPaused(ticketId)` 与 `isSourcePaused(realSource)`，不再仅靠默认 `'feed'` 字符串判断，确保被暂停任务或被暂停来源产生的 `post_update` 普通动态零推送；
    4. **恢复与前后端统一**：`PauseService.resume` 恢复 `task` 时校验工单未 `ended`，对有效暂停任务按当前状态单次恢复/核查（不回放积压）；`apps/web/src/RightPane.tsx` 暂停范围选择器与影响预览补齐 `task`（进行中任务）选项及双语文案。

- [x] **5. 解决 `B5`、`B6`、`N2`、`N4`、`N5(cleanup)`：参数安全、非 admin SSE 同步与直聊一致性**
  - **`B5`（空数组安全）**：`POST /v1/pauses/resume` 与 `PauseService.resume` 严格区分 `scopes === undefined`（恢复全部活跃暂停）与 `scopes: []`（显式空数组返回 `400 invalid`，绝不恢复全部暂停）；
  - **`B6`（非 admin SSE 实时刷新）**：在 `apps/web/src/live.ts`（及 `api.ts` / `packages/client` 事件类型）新增 `case 'pause.updated':`，失效 `['attention']`、`['tickets']`、`['digest']`、`['notify']`，补充 `apps/web/src/live.test.ts` 单测；
  - **`N2`（直聊静音路径统一）**：`apps/daemon/src/settings-tools.ts` 修改 `notifications.muted` 时对齐 HTTP 路径——`muted: true` 时调用 `notices.suppressPending('muted')`，广播 `settings.updated`（含 `'notify'`, `'attention'`）与 `pause.updated`，并在返回对象中附带 `muteImpact` 涉及约定清单；
  - **`N4`（迟到筛查异常不写库）**：`apps/daemon/src/runtime.ts` 的 `proactive.screen` `catch` 分支写 `engine.proactiveDecision` 前复查 `pauseRegistry` 暂停态，已暂停则直接返回零写入；
  - **`N5`（清理）**：移除 `apps/daemon/src/pauses.ts` `PauseServiceDeps` 中未使用的 `effects` 字段。

- [x] **6. 返修必验门禁（含真实 `daemon` + 模拟来源 + 浏览器端到端联调）**
  - 专项单测覆盖 `B1`–`B6` 与 `N1`–`N5` 全部回归场景（含 `plugins.test.ts` Gmail 暂停恢复跳过积压与 `AbortSignal` 网络请求中止、`live.test.ts` `pause.updated`/`feed.updated`、`/pauses/resume` `{ scopes: [] } -> 400`、`draft_delivered` 在 blocked source 恢复下保留草稿、`task` 暂停零模型调用零动态推送）；
  - **真实 `daemon` + 模拟来源 + 页面交互联调（强制）**：在隔离临时目录与随机本地端口拉起**真实 `daemon`（HTTP + `/v1/events` fetch SSE）+ `FakeGmail`/模拟动态源 + Playwright 浏览器加载真实 Web 前端**（禁止仅用前端 mock `/v1` 替代），实测验证：① 打开动态页触发 `/v1/feed/seen` 后 `DigestPanel` 仍可见且点击「现在汇总」真实消费并清空、② `source`/`followup`/`routine`/`proactive`/`task` 预览→暂停→恢复全链路、③ 非 `admin`（`tasks:read`）会话经真实 `pause.updated` SSE 自动刷新状态、④ 中英文与 375px 窄屏无溢出；
  - 全量 `pnpm check` 全绿，且因触碰 `settings-tools.ts` 实跑离线 `pnpm eval` 全绿（不跑 `NUONUO_EVAL_LIVE=1`）。

---

## 6. P2-R2 返修技术验收记录与 P2-R3 限项修正单（2026-12-29）

### 6.1 P2-R2 交付与核验证据记录
- **会话与基线**：
  - **实施 Worker（P2-R2）**：复用会话 `fdfd1aa2-2c79-4c34-abef-d253cd69633c`；工作区 `/Users/wuchunyu/Documents/MyProjects/nuonuo`，基线 `main@4c11e05` + 已验收 `AC-12`/`P1` 未提交增量；SQLite `user_version = 18` 不变（未改 1..18 既有迁移）。
  - **独立只读复审（P2-R1 第二轮）**：复用会话 `83fdf4c1-54ba-47f6-a153-ef945b688440`（只读静态核验当前工作区代码与单测）。
  - **TaskLead 验收**：当前会话 `d1545e7f-a32e-4e38-86bb-1700c3e43c23`（核对双方回执、外部日志与源码行号，未重复运行已通过测试）。
- **已核验通过并归档复用的有效证据**（位于 `/private/tmp/nuonuo-P2-4c11e05/`）：
  - `handoff-r2.md`：R2 逐项修复记录；
  - `e2e-real-daemon.log`（脚本 `e2e/e2e-real.ts` + 截图 `e2e-zh-activity.png`、`e2e-zh-main.png`、`e2e-en-main.png`、`e2e-zh-narrow-notifications.png`）：真实本地 `startDaemon --web` + 临时 SQLite + 真实 `/v1` HTTP & `/v1/events` fetch SSE + `FakeGmail` + Playwright **37 项全过**；
  - `targeted-tests.log`：55 passed / 1 skipped 文件，**583 passed / 2 skipped**；
  - `pnpm-check.log`：11 工作区 typecheck + **687 passed / 2 skipped** + `web`/`daemon` 生产构建全过；
  - `pnpm-eval.log`：离线 `pnpm eval` **15 passed / 3 skipped**；
  - `web-interact.log`（33 项）与 `p1-regression-interact.log`（71 项）全过。

### 6.2 P2-R2 技术验收结论、AC 状态与未实测边界
- **P2-R2 技术验收结论**：**未通过（仍有 3 项 `AC-10` 边界阻断残留 `R2-1`、`R2-2`、`R2-3`）**。
- **已闭环并冻结复用的范围（P2-R3 严禁回退或扩大触碰）**：
  - **`AC-09` 已全量验证通过**：`B1`（动态页 `/feed/seen` 与待汇总解耦）、`N1`（手动汇总 `consumeDigestResult` 与 `bannerSuppressed` 提示）、`N5`（`feed.updated` 失效 `['digest']`）及真实 daemon + Playwright 动态页汇总消费均已闭环；
  - **首轮 `B2`、`B5`、`B6`、`N2`、`N3`、`N4`、`N5` 及 `AbortSignal` 网络请求硬中止已验证通过**：来源停用/撤权恢复保留已交付卡片、`/v1/pauses/resume` `{ scopes: [] } -> 400`、`live.ts` `pause.updated` 非 `admin` 实时刷新、`settings-tools.ts` 直聊静音对齐、`syncPaused({ skip })` 零误启动、`proactive.screen` 异常防迟到写库均已闭环。
- **待修正残留项（均属 `AC-10` 边界闭环）**：
  1. **`R2-1`（`B3` 残留 — 阻断）**：`packages/sources/src/registry.ts` 中 `pausedSources` 仅存内存，`startAll()` 对 `enabled && isPaused(id)` 的来源未登记 `pausedSources`，`save()` 无条件 `pausedSources.delete(id)`，且 `apps/daemon/src/pauses.ts:369` 恢复时未向 `syncPaused` 显式传入本次恢复的来源集合——导致**暂停后重启 daemon 再恢复**或**暂停期间保存来源设置后再恢复**时丢失 `{ resumed: true }`，Gmail 回退普通 `pollOnce` 重放暂停期积压邮件。
  2. **`R2-2`（`B3` 残留 — 阻断）**：`packages/plugins/src/gmail.ts:358-373` 在 `opts?.resumed` 分支拉取 `/profile` 推进 `historyId` 失败时，仅设 `health('error')` 仍立即 `setTimeout(loop, 0)` 进入 `pollOnce`，退回暂停前旧 `historyId` 拉取 `/history` 重放积压。
  3. **`R2-3`（`B4` 残留 — 阻断）**：`packages/core/src/engine.ts:1287-1299` 对暂停任务的 `webchat` 主人消息以 `force: true` 唤醒 Worker 执行模型与工具，但 `engine.ts:1168` `report`（及 `:1204` `handback`）对 `isTicketPaused(ticketId)` 无条件丢弃，导致主人显式手动工作运行后结果被静默吞掉、无法更新报告或唤醒 Router 回复。
  4. **同范围顺带清理观察（非阻断，限同文件一并闭合）**：
     - `packages/core/src/engine.ts:1014-1034`（`attach`）：暂停任务收到非 `webchat` 触发被 `deliver` 跳过时，不写 `attachedTo` disposition、不中断会话；
     - `apps/daemon/src/notices.ts:169-171`（`pendingDigest`）：过滤掉当前处于暂停范围（`matterPaused`）的待汇总项，避免 `/v1/digest` 展示暂停项而点击汇总静默抑制；
     - `apps/daemon/src/app.test.ts`：补充 `needs_decision` 与 `draft_delivered` 双状态在 blocked source 恢复下均保留原卡的断言。
- **未实测边界（保持不变）**：零真实外部账号/外网请求、未运行 `NUONUO_EVAL_LIVE=1` 在线付费评测、未单独拉起 Electron 桌面壳、跟进试用开关默认关闭待整项交付后由用户本人开启。

### 6.3 P2-R3 原编号限项修正清单（最小授权范围）
> **最小范围约束**：仅限触碰 `packages/sources/src/{registry.ts,registry-pause.test.ts}`、`packages/plugins/src/{gmail.ts,plugins.test.ts}`、`packages/agent-runtime/src/{runtime.ts,runtime.test.ts}`、`packages/core/src/{engine.ts,engine.test.ts}`、`apps/daemon/src/{pauses.ts,notices.ts,notices.test.ts,app.test.ts}`。**不触碰 `packages/db`、`packages/client`、`apps/web`、`settings-tools.ts`、`prompts.ts`、`voice.ts`**。

- [x] **Fix R2-1（跨重启与保存保留来源恢复语义）**：
  - `SourceRegistry.startAll()` 对 `enabled && isPaused(id)` 的来源登记 `pausedSources.add(id)`；
  - `SourceRegistry.save()` 仅在 `!this.isPaused(id)` 时删除 `pausedSources`（若仍在暂停态且 `enabled` 则保留/登记 `pausedSources.add(id)`）；
  - `SourceRegistry.syncPaused(opts?: { skip?: Iterable<string>; resumed?: Iterable<string> })` 支持显式 `resumed` 集合，`PauseService.resume()` 将本次恢复的 `kind === 'source'` 目标显式传入 `syncPaused({ skip: blockedSources.keys(), resumed: resumedSources })`；
  - 在 `registry-pause.test.ts` / `app.test.ts` 补齐「持久化暂停 → 新建 Registry/Runtime 重启 → 恢复不回放积压」与「暂停期间 `save()` 来源配置 → 恢复不回放积压」两项回归测试。
- [x] **Fix R2-2（Gmail 恢复游标推进失败严禁回退旧游标）**：
  - `packages/plugins/src/gmail.ts` 在 `opts?.resumed` 启动时持久化待推进标记（如 `ctx.state.set('pendingResumeSync', true)`，重新授权/断开 `forget` 时清理）；
  - 只要待推进标记仍为 `true`，启动与后续重试周期仅请求 `/profile` 将 `historyId` 推进至当前值并清除标记，**在 `/profile` 成功前严禁进入旧 `historyId` 的 `/history` 轮询**（失败仅记健康错误并按轮询/退避间隔重试 `/profile` 游标推进）；
  - 在 `plugins.test.ts` 补齐「恢复时 `/profile` 首次失败不触发 `/history` 请求与触发器，后续重试成功后才从新游标正常轮询」回归测试。
- [x] **Fix R2-3 + 同文件次要清理（暂停任务的主人手动 forced 回合正常交付报告）**：
  - 在 `packages/agent-runtime/src/runtime.ts` 暴露 `isForced(sessionId)`（含子会话归属或显式标志；`cancel(sessionId)` 时同步清除 `forced`，确保暂停中止时失效）；
  - `packages/core/src/engine.ts` 的 `report` 与 `handback` 仅在 `this.isTicketPaused(ticketId) && !this.runtime.isForced(ticket.sessionId)` 时丢弃后台迟到调用，允许主人 `webchat` 手动 forced 回合正常写报告、更新 `latestReport` 并唤醒 Router 回复；同步修正 `attach` 在非 `webchat` 暂停跳过时不写 `attachedTo`；
  - `apps/daemon/src/notices.ts` 的 `pendingDigest()` 过滤 `matterPaused` 事项；
  - 在 `engine.test.ts` / `app.test.ts` 补齐「暂停任务收到主人 webchat 消息 → forced 回合可正常 `report` 并交付回复，而后台非 forced 迟到 `report` 仍被丢弃」及 `needs_decision` 卡片保留回归测试。
- [x] **P2-R3 复验要求（复用有效证据，仅跑必要门禁）**：
  - 实跑受影响模块专项测试（`packages/sources`、`packages/plugins`、`packages/agent-runtime`、`packages/core`、`apps/daemon/src/{notices,app}.test.ts`）与全量必跑门禁 `pnpm check`；
  - 因本轮不触碰 `prompts.ts`、`voice.ts`、`settings-tools.ts` 及 `apps/web`，复用 `P2-R2` 已通过的离线 `pnpm eval`（15/3）与真实 daemon + Playwright 页面交互证据（37 项）；若实施中意外触碰前端或设置工具文件，则必须补跑对应门禁；
  - 提交 `P2-R1`（`83fdf4c1-54ba-47f6-a153-ef945b688440`）仅针对 `R2-1..R2-3` 增量差异做第三轮只读复审。

---

## 7. P2-R3 终验通过结论与向 P3 交接清单（2026-12-29）

- **终验结论**：**通过（P2 `AC-09`、`AC-10` L 级技术验收完成，零阻断，准予交接进入 `P3` `.trellis/tasks/12-29-decision-approval-handoff`）**。按三期一次性实施约定（父任务 `research/decisions.md`），本任务目录保留 `in_progress` 活动状态，暂不执行 Git 提交与归档，待 `P3` 其余部分及全期集成验收完成后统一进入收尾提交授权。
- **全轮次会话与证据链核验**（不重复执行已通过有效测试）：
  1. **规划与验收 TaskLead**：规划交接会话 `64af2147-8144-414c-888b-3eac6352e332`，技术验收会话 `d1545e7f-a32e-4e38-86bb-1700c3e43c23`。
  2. **实施与返修 Worker（R1 / R2 / R3 #3）**：会话 `fdfd1aa2-2c79-4c34-abef-d253cd69633c`，证据目录 `/private/tmp/nuonuo-P2-4c11e05/`：
     - **P2-R3 专项测试**（`r3-targeted-tests.log`）：41 passed / 1 skipped 文件，**444 passed / 2 skipped 测试**，`EXIT:0`（仅触碰 5 个授权后端/插件包：`sources`、`plugins`、`agent-runtime`、`core`、`daemon`）；
     - **P2-R3 全量门禁**（`r3-pnpm-check.log`）：11 工作区 `typecheck` 通过，**68 passed / 1 skipped 文件，693 passed / 2 skipped 测试**，`web` 与 `daemon` 生产构建通过，`EXIT:0`；
     - **合法复用的 P2-R2 有效证据**（P2-R3 未触碰 `db`、`client`、`web`、`settings-tools.ts`、`prompts.ts`、`voice.ts`）：
       - 真实本地 `startDaemon --web` + 临时 SQLite + 真实 `/v1` HTTP & `/v1/events` fetch SSE + `FakeGmail` + Playwright 联调（`e2e-real-daemon.log` **37 项全过**，脚本 `e2e/e2e-real.ts`，截图 `e2e-{zh-activity,zh-main,en-main,zh-narrow-notifications}.png`）；
       - 离线回归评测（`pnpm-eval.log` **15 passed / 3 skipped**，`EXIT:0`）；
       - 隔离 UI 回归（`web-interact.log` **33 项全过**、`p1-regression-interact.log` **71 项全过**，截图 `web-{zh-desktop,en-desktop,zh-narrow}.png`）。
  3. **独立只读评审 Worker（P2-R1 三轮复审）**：会话 `83fdf4c1-54ba-47f6-a153-ef945b688440`，第三轮确认 §6.3 三项阻断残留（`R2-1`、`R2-2`、`R2-3`）及同文件清理与回归单测全部闭环通过，零阻断。
  4. **TaskLead 源码终验抽检**：
     - `R2-1`：`packages/sources/src/registry.ts:125,150-179`（`startAll` 对持久暂停来源登记 `pausedSources`、`save` 仅在非暂停时删标记、`syncPaused({ skip, resumed })` 接收 `apps/daemon/src/pauses.ts:369-371` 显式传入的恢复来源集合）及 `registry-pause.test.ts:79-130` 两项重启/保存回归；
     - `R2-2`：`packages/plugins/src/gmail.ts:186,268-283,360-395`（`resumed` 持久化 `pendingResumeSync = true`，`advanceResumeCursor`/`resumePump` 在 `GET /profile` 成功推进 `historyId` 前仅退避重试游标推进、绝不进入旧游标 `/history`）及 `plugins.test.ts:375-423` 回归；
     - `R2-3` 及清理：`packages/agent-runtime/src/runtime.ts:146-148,171-184,233-239,263,432-436`（`isForced` 含子会话继承与 `cancel` 清理）、`packages/core/src/engine.ts:1019-1020,1167-1171,1207-1209`（`report`/`handback` 豁免主人 `webchat` forced 回合而丢弃后台迟到报告，`attach` 对非 `webchat` 暂停跳过不写 `attachedTo`）、`apps/daemon/src/notices.ts:170-172`（`pendingDigest` 过滤 `matterPaused`）、`app.test.ts:3176-3208`（`draft_delivered` + `needs_decision` 双卡保留）。
- **未实测边界（明确单列，移交三期总集成与主人试用核对）**：
  1. **云端环境未测**：P2 全部联调在本地隔离进程完成，未接入真实云电脑/远端容器环境；
  2. **真实 Gmail 与外部账号未测**：全程使用本地 `FakeGmail` 与内存/临时库替身，零真实 Google/Gmail/GitHub/Telegram 账号连接、零外网请求；
  3. **付费在线模型未测**：全程使用 `MockLanguageModelV4` 与离线零 Token `pnpm eval`，未运行 `NUONUO_EVAL_LIVE=1 pnpm eval`；
  4. **独立 Electron 宿主壳未单独拉起**：通过 `--web` 共用 `@nuonuo/web` 生产静态包与 `/v1` 协议契约验证，未单独启动桌面客户端壳；
  5. **真实样本观察待交付后开启**：Gmail 跟进试用默认关闭（`enabled: false`），首批 20 件人工对照观察须待三期整项交付后由主人本人开启。
- **向 `P3`（`.trellis/tasks/12-29-decision-approval-handoff`）交接的技术基线与契约**：
  1. **工作区与数据库基线**：共用原工作区 `/Users/wuchunyu/Documents/MyProjects/nuonuo`（`main@4c11e05` + `AC-12` + `P1` + `P2` 已验收未提交增量；保留 `.trellis/config.yaml`、`install.sh`、根 `package.json` 与 `12-15` 侧栏任务不动）；当前 SQLite `user_version = 18`（迁移 `18` 新增 `matters`、`background_pauses` 及 `feed` 扩展列），`P3` 若需新增迁移须从 `19` 起单向追加，**严禁改动迁移 `1..18`**。
  2. **通知与提醒三分流契约（`apps/daemon/src/notices.ts`）**：
     - `NoticeCategory = 'approval' | 'agreement' | 'ordinary'`（由 `noticeCategory(kind, agreement?)` 判定并随 `/v1/events` `notice` 下发）；
     - **`approval`**：`Reviewer.pending()` + `approval.updated` 独立即时直通，不受静音、安静时间、普通摘要或任务暂停吞没；`packages/core/src/review.ts` 的 `decide` / `executeApproved` 决策与执行链保持原样供 `P3` 叠加 `AC-11b` 实参绑定校验；
     - **`agreement`**：P1 明确跟进结果卡专用落原站内对话，`localOnly` 不转发聊天渠道、不入普通摘要、不经晨报二次催促；
     - **`ordinary`**：经 `Matters` 按稳定业务标识归并最新有效事实与核实时间，支持对话停顿、晨报与动态页「现在汇总」（`GET /v1/digest`、`POST /v1/digest/consume`）。
  3. **五类后台暂停与手动回合契约（`packages/core/src/pause.ts`、`apps/daemon/src/pauses.ts`）**：
     - `PauseRegistry` + `PauseService` 提供 `source | followup | routine | proactive | task` 五类持久化暂停围栏、操作前影响预览（`POST /v1/attention/preview`）与 `pause.updated` SSE 多端同步；
     - `AgentRuntime.isForced(sessionId)` 已保证暂停任务上的主人 `webchat` 手动工作可正常执行并 `report` 交付，`P3` 扩展 `HumanAction` 推荐项（`AC-11a`）与多问题归组时可直接复用现有 `Engine.report` / `submitSurfaceAction` 与审批独立通道，严禁将推荐选择当作外部写操作批准。



