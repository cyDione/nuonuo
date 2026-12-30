# 糯糯主动跟进三期集成实施与最终验收计划（v1）

- **父任务**：`.trellis/tasks/12-29-proactive-followup`
- **子任务序列**：
  1. **P1**：`.trellis/tasks/12-29-gmail-thread-followup`（指定 Gmail 邮件到期跟进，`AC-01` ~ `AC-08`）
  2. **P2**：`.trellis/tasks/12-29-attention-digest-pause`（同事项提醒合并、静音与检查暂停，`AC-09`、`AC-10`）
  3. **P3**：`.trellis/tasks/12-29-decision-approval-handoff`（带建议的决策、审批实参与接管隔离，`AC-11`、`AC-12`）
- **规格与定稿依据**：《糯糯主动跟进方案》v1（`art_01MAZSPNVHC4D49CV42S9YKC8S`）、[`./research/decisions.md`](./research/decisions.md) 及父子任务已定稿 `prd.md` / `design.md` / `implement.md`
- **上下文清单状态**：父任务及 P1、P2、P3 全部 `implement.jsonl` 与 `check.jsonl` 已落盘并通过 `task.py validate`
- **基线与工作区**：`/Users/wuchunyu/Documents/MyProjects/nuonuo`，`main@4c11e05` + 三期已验收未提交增量（SQLite `user_version = 19`，试用默认 `enabled: false`）
- **当前状态**：**三期统一 L 级技术验收已通过（0 阻断）**；Phase 3.3 `.trellis/spec/` 规范沉淀已完成；Phase 3.4 按依赖可落地的完整提交分组草案见本文第 7 节（父任务 `task.json` 保持未 `start`，未提交、未归档、未运行 `add_session.py`，保留 `.trellis/config.yaml` 与 `12-15` 目录原样不变）

---

## 1. 总体编排原则与工作区边界

1. **三期同工作区定稿交接顺序（严格一致：`P3 AC-12 → P1 → P2 → P3 AC-11 → 集成`）**：
   - 父任务统筹需求与最终集成评审，各期以对应子任务 `design.md` / `implement.md` 为细则，父任务不重复编码实现。
   - **代码静态发现与未复现风险界定**：规划阶段对 `main@4c11e05` 的**代码静态审阅**提示本机与云端浏览器的接管期读屏/截图守卫、在途异步返回丢弃及输入态强验存在待核实的覆盖缺口；**目前尚无真实运行环境复现的信息泄露记录**。按方案 v1 与父任务定稿 `design.md`，将 `P3 AC-12` 定为三期实施获批后的**第一个独立验证与补强项**，在同一原工作区严格按以下五步顺序串行交接：
     1. **第一项（`P3 AC-12` 独立验证与补强，由 P3 TaskLead 负责）**：先行验证并补强本机与云端（`browserd` + 图形桌面）预览只读边界、服务端可信上下文身份判定（禁止客户端参数或工具入参伪造身份，原 RBAC 权限基线不变且用户接管绝不放开普通 `tasks:read` 读取权限）、接管期阻断与**在途返回丢弃**，以及交还前表单残留提醒；验收后交接浏览器边界；
     2. **第二项（`P1` `12-29-gmail-thread-followup`）**：实施 `AC-01` ~ `AC-08`（`P1-S1 → P1-S2 → P1-S3`），完成后将**跟进状态、`isPaused` 暂停拦截位置及交付去重证据**移交 P2；
     3. **第三项（`P2` `12-29-attention-digest-pause`）**：实施 `AC-09`、`AC-10`，完成后将**汇总过滤、独立审批分类和通知出口**移交 P3；
     4. **第四项（`P3 AC-11` 决策建议与审批实参）**：在 `12-29-decision-approval-handoff` 内完成 `AC-11a`（相关问题归组与有效建议/一句理由）和 `AC-11b`（`review.ts` 真实执行参数与附件版本绑定、变更失效、付款逐次审批）；
     5. **第五项（跨期集成与总验收）**：对 `AC-01` ~ `AC-12`（含首项 `AC-12` 跨期回归）执行全链路集成验证，由 P3 TaskLead 统筹汇总跨期证据交父任务终审。
   - 没有通过阶段验收与门禁检查的前置项不得标为已完成，亦不得提前启动下游依赖编码。
2. **既有工作区、并行任务与自动提交保护**：
   - 原工作区存在未提交的 `.trellis/config.yaml` 修改及并行任务 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/`（当前 `in_progress`）。三期全过程**严禁回滚、覆盖、暂存或删除**上述内容及任何未关联脏文件，严禁执行 `git reset --hard`、`git checkout -- .`、`git clean` 或 `git stash`。
   - `.trellis/config.yaml` 当前启用 `session_auto_commit: true`：在未取得用户明确提交授权并完成工作提交前，**严禁执行 `task.py archive` 或 `add_session.py`**，严禁将其他任务、已有 `.trellis/config.yaml` 改动或自动归档提交混入本任务。
   - `12-15` 任务涉及 `apps/web/src/{layout-responsive,shell,App,Sidebar,index.css,Chat,surface,tasks,chatparts}`；三期前端触及 `tasks.tsx`、`surface.tsx`、`RightPane.tsx` 时必须先核对工作树 diff，保留 `.chat-column`、响应式卡片宽度（`max-w-[min(100%,520px~580px)]`）与抽屉折叠规范，严禁并发写同一文件。
3. **架构与产品禁区（`AGENTS.md` + 方案 v1）**：
   - 严格遵守 11 包单向依赖；Router 结构性无执行工具；前端仅经 `connection.ts` 访问 `/v1/*` + Bearer + `fetch` SSE；全部新增中文 UI 文案用 `tx('...')` 包裹并同步 `apps/web/src/i18n.en.ts`。
   - 不自动代发邮件、不在首期跟进中写入远端 Gmail 草稿箱、不扫描全邮箱、不新建独立任务应用、不把邮件正文写入系统横幅/日志/统计或直接写入 `active` 长期记忆（非主人直聊记忆一律进 `pending`）。
   - 全程不操作真实 Gmail、真实云主机或真实支付账户；三期一次性开发完成**不等于**自动开启真实试用、自动提交或自动发布。

---

## 2. 跨期依赖、顺序与共享文件交接矩阵

### 2.1 阶段交接顺序与准出条件

| 顺序 | 阶段任务 | 向上游消费的契约 | 向下游移交的契约 | 阶段准出门禁 |
|---|---|---|---|---|
| **1** | **`P3 AC-12`（首个独立验证与补强项，P3 TaskLead 负责）** (`12-29-decision-approval-handoff` Step 1) | 既有 `agent-runtime/browser.ts`、`sources/computer*.ts`、`daemon/{app,v1-rbac}.ts`、`web/browser*.ts(x)` 及 `12-22` 只读预览约定 | 服务端可信上下文身份判定（禁参数伪造身份，原 RBAC 基线不变且接管不放开普通 `tasks:read` 画面读取）；本机 + 云端（`browserd` 与图形桌面）前/后置代数锁与**在途返回丢弃**（防回流 `blobs`/文件/`stepLog`/SSE/重连）；`/v1/browsers/input` `409` 强验、连点/断连保护与交还前表单残留提醒 | 本机与云端替身 `AC-12`（含在途返回与权限边界）单测通过；`pnpm check` 全绿；记录实际工作区、版本与影响文件后移交进入 `P1` |
| **2** | **`P1` 指定 Gmail 邮件到期跟进** (`12-29-gmail-thread-followup`, `AC-01`~`AC-08`) | `P3 AC-12` 交接后的工作区基线；既有 `tickets`、`effects`、`routines`、Gmail OAuth 只读线程接口、`/v1/tickets` | 持久化跟进记录（迁移 `#16`，含 ID、任务与主聊原指令绑定、账号/线程/原信/目标地址、到期时间与时区、版本号、状态、核实时间、唯一站内结果消息 ID）、`isPaused` 窄拦截钩子位置、受限只读复核与去重证据、试用默认关闭开关 | 固定时钟 + `FakeGmail` 回放通过 `AC-01`~`AC-08`；旧库迁移 `#16` 与 RBAC 校验通过；`pnpm check`（及适用 `pnpm eval`）全绿 |
| **3** | **`P2` 同事项提醒合并、静音与检查暂停** (`12-29-attention-digest-pause`, `AC-09`、`AC-10`) | `P1` 跟进状态、`isPaused` 暂停拦截钩子、版本号及交付去重证据；既有 `notices.ts`、`Feed`、`Routines` | 稳定业务事项标识待汇总最新状态存储（迁移 `#17`）与消费前失效淘汰；通知层「静音」；服务端五道「暂停后台检查」围栏与影响约定预览；独立审批分类与通知出口 | 多次价格/状态跳变与在途并发回调模拟通过 `AC-09`、`AC-10`；`P1` 跟进在静音/暂停/恢复下零复活零双发；`pnpm check`（及适用 `pnpm eval`）全绿 |
| **4** | **`P3 AC-11` 带建议的决策与审批实参** (`12-29-decision-approval-handoff` Step 2~3, `AC-11a`、`AC-11b`) | `P1` `needs_decision` 分支（自动回执/休假通知/第三人回复/补发）；`P2` 汇总过滤、独立审批分类与通知出口；既有 `HumanAction`、`Surface`、`review.ts` | 同会话/任务相关问题归组与有效选项推荐 + 一句理由（无效建议退化、休假日期不明不编造、支持改选与稍后处理、推荐不代批准）；`review.ts` 真实对象/动作/内容/附件/金额展示、关键参数与附件哈希变更失效、付款逐次审批 | `AC-11a`、`AC-11b` 专项与对抗测试全部通过；`pnpm check`（及适用 `pnpm eval`）全绿 |
| **5** | **跨期集成与总验收** (`12-29-proactive-followup`, `AC-01`~`AC-12`) | `P3 AC-12` + `P1` + `P2` + `P3 AC-11` 完整同工作区产物及阶段台账 | `AC-01`~`AC-12` 全链路联调（含 `AC-12` 回归）、P3 TaskLead 汇总的证据总表（各阶段 Worker 会话 ID、基线、工作区、影响文件、已验证/待修正/未实测分类）、旧库连续升级证据、试用门禁核验与分批提交草案（停在提交前待授权） | 跨期端到端场景、全量 `pnpm check`、适用 `pnpm eval` 与只读独立评审全部通过，无遗留阻塞 |

### 2.2 共用文件交接规约

- **`packages/db/src/schema.ts` 与 `packages/db/src/migrations.ts`**：遵循 `.trellis/spec/db/backend/database-guidelines.md`，按 P1（`#16`）→ P2（`#17`）→ P3（按需顺延）严格在 `MIGRATIONS` 末尾单向追加并同步更新 `packages/db/src/effects.test.ts` 中的 `user_version` 断言，严禁修改已写入迁移；多表写入包入 `store.atomic()`，`Bus` 事件与唤醒统一经 `store.afterCommit()` 触发。最终验收必须验证「从 `main@4c11e05` 旧库一次性升级至三期完整 schema」与「重复打开幂等」零报错。
- **`packages/core/src/{model,engine,agents,prompts,review}.ts`**：P1 建立跟进摘要、`isPaused` 钩子与受限核实边界 → P2 接入服务端五道暂停围栏 → P3 扩展 `HumanAction` 推荐校验与 `review.ts` 实参及附件版本重验。任一阶段改动 `prompts.ts`、`voice.ts` 或路由/设置/审核决策规则后即刻补跑 `pnpm eval`。
- **`apps/daemon/src/{app,views,events,search,notices,v1-rbac}.ts`**：统一通过 `/v1/*` 可选扩展字段暴露，按设备 `scopes` 全链路过滤查询、搜索、`/v1/state` 重连快照、SSE 事件与通知（仅 `approvals` 权限设备不可读取邮件线程、跟进草稿、普通通知摘要或浏览器画面）。
- **`packages/client/src/index.ts`、`apps/web/src/{api,tasks,RightPane,surface,browser,i18n.en}.ts(x)`**：每期同步更新 SDK 与 Web 镜像类型及中英文翻译，由 `web-types.test.ts` 与 `harness.test.ts` 持续守卫。

---

## 3. 最终跨期集成验收计划（Final Acceptance Plan）

### 3.1 跨期全链路必验场景

1. **同一跟进约定穿越三期状态机**：
   - 主人在站内对话创建指定邮件跟进 → 开启「静音」（普通横幅静默，但到期仍准时只读核实） → 开启「暂停后台检查」（定时唤醒、来信线索复核、重试与模型调用全部停下，模拟在途迟到回调被拦截不落库） → 模拟服务重启 → 恢复检查（先按当前时间核实现状一次，不重放旧横幅） → 模拟线程内仅收到休假自动回执（产出聚合决策卡，附返岗次日上午跟进推荐与一句理由，用户可改选时间、结束或稍后处理） → 改期后对方人工回复则安静结束（已交付草稿则仅原地更新为「已回复，草稿已过期」，无二次提醒）；确未回复则只交付唯一一张带最后核实时间的站内草稿卡。
2. **建议决策与外部写入审批正交验证**：
   - 在带推荐理由的普通决策中选择推荐项，验证绝不产生任何外部写入授权或 `grants` 记录；当后续步骤真正触及外部写入或付款工具时，`review.ts` 必须独立弹出包含真实对象、内容、附件或金额的审批卡；修改任一关键参数后旧审批立即失效；付款类请求多次执行均逐次要求确认。
3. **多端视图、权限降级与兼容性验证**：
   - 核对主聊、侧聊、右侧活动栏（「等待中」vs「等你批准/回复」）与 `/v1/inbox` 状态一致；
   - 核对旧库升级、旧客户端缺省可选字段降级显示、仅 `approvals` 权限配对设备的越权隔离、安静时间行为、中英文切换以及窄屏/桌面共用视图操作可达性；
   - 核对本机与云端浏览器只读预览不改变控制权、身份由服务端可信上下文判定且用户接管未放开普通 `tasks:read` 读取权限、接管期及在途返回的读文本/截图/操控全部被阻断或丢弃、交还前表单残留提醒生效。

### 3.2 必跑门禁与证据核对清单

- [x] **全量静态与单测构建门禁**：`pnpm check` 全绿（11 个工作区 `typecheck` + **69 passed / 1 skipped** 文件共 **723 passed / 2 skipped** Vitest 单测 + `web` 与 `daemon` 生产构建，`EXIT:0`，见 `/private/tmp/nuonuo-P3-4c11e05/pnpm-check.log`）。
- [x] **离线评测回归门禁**：`pnpm eval`（零 token 离线回归）全绿（**15 passed / 3 skipped**，`EXIT:0`，见 `/private/tmp/nuonuo-P3-4c11e05/pnpm-eval.log`）。
- [x] **逐项证据归档**：已按 `research/decisions.md` 在第 6 节完整汇总各阶段 Kettu 会话 ID、基线、工作区、证据目录与 `AC-01` ~ `AC-12`（含 `AC-11a`、`AC-11b`）实测/模拟 vs. 未实测边界矩阵。
- [x] **工作区洁净度核验**：`git status --porcelain -uall` 与 `git diff --check` 核验通过；`.trellis/config.yaml` 与 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/` 保持原样未动，无临时残留或敏感凭据混入。

---

## 4. 隔离模拟与真实试用边界（Simulation vs. Live Trial）

| 维度 | 三期开发与自动验收（隔离模拟） | 交付后主人授权实测与小范围试用 |
|---|---|---|
| **Gmail 与邮件线程** | 固定时钟 + 模拟 Gmail 线程/History 流（覆盖已回、未回、自动回执、第三人回复、主人补发、未发草稿、断网、401/403 撤权、换号、并发改期/取消、提示词注入） | 单独授权的测试 Gmail 邮箱，在主人手动开启功能开关后验证真实线程只读核实与撤权停读 |
| **提醒合并与暂停** | 可控时钟模拟夜间多次价格涨跌、安静时间、对话活跃/停顿、晨报消费与在途异步回调竞态 | 日常真实动态源与晨报节奏下观察打断次数与合并准确性 |
| **审批与浏览器接管** | 本地 Fake Playwright Page + 模拟 `BoundComputer`（`browserd` 与 X11 桌面替身）+ 离线 Mock ModelHub | 本机真实 Chromium 与真实云电脑（含 60fps 桌面流）分别实测预览、接管、读屏/截图阻断与交还提醒 |
| **小范围试用门槛** | 功能开关默认 **关闭（OFF）**；模拟通过不自动开启试用 | 建议主人开启后人工复核首批 **20 件**（至少各 **5 件**应催与不应催），记录打断次数、误催、漏报、无法核实比例、草稿复制/修改反馈及模型用量（复制不计为已发送；指标严禁含邮件正文或凭据） |

---

## 5. 分阶段回退与应急关停策略（Rollback & Kill-Switch）

1. **分阶段独立回退（遵循 `openStore` 单向迁移约束，互不破坏）**：
   - **数据库单向升级前提**：`packages/db/src/database.ts` 强制校验 `user_version <= MIGRATIONS.length`，一旦磁盘库应用新迁移推进了 `user_version`，旧二进制无法直接打开高版本库。因此**优先通过运行时功能开关停用入口**；若需定向回退业务代码，**必须保留已应用的 `migrations.ts` / `schema.ts` 迁移定义（及 `effects.test.ts` `user_version` 断言）与兼容读取能力**，严禁删除已应用迁移、手工倒退 `user_version` 或删库重建。
   - **P3 回退**：可单独关闭或回退普通决策的推荐项/理由展示，退回常规问题与选项交互；**严禁回退** `review.ts` 实参及附件变更失效、付款逐次审批与 `AC-12` 本机/云端接管期读屏截图及在途返回值丢弃保护。
   - **P2 回退**：停止待汇总队列的延后聚合消费，退回现有通知过滤逻辑；**必须保留**用户已持久化的「暂停后台检查」范围、暂停拦截与审批独立偏好，严禁把暂停回退成自动恢复检查。
   - **P1 回退 / 应急关停**：发现任何越权、重复交付、误催或漏报时，立即关闭跟进新增入口与到期调度，推进在途版本失效，保留已交付历史卡片、待办与人工重设入口；后续恢复前必须先核实当前线程最新现状，**严禁批量补催**。
2. **收尾停靠点**：
   - 三期全部通过验收后，已按 Trellis Phase 3.3 完成 5 份 `.trellis/spec/` 规范文档同步，并按 Phase 3.4 区分「本次三期编辑/新增文件」「父子任务规划与验收资料」与「既有未关联脏文件（`.trellis/config.yaml`、`12-15` 任务目录）」在第 7 节落盘完整提交分组草案，**停在提交前待一次性确认**，未擅自 `git commit`、`git push` 或归档任务。

---

## 6. 三期统一技术验收总台账（2026-12-29 · L 级终验通过）

### 6.1 阶段会话、数据库版本演进与有效证据总览（以 Kettu 会话 ID 为准）

- **统一基线与工作区**：`/Users/wuchunyu/Documents/MyProjects/nuonuo`，基线 `main@4c11e058d8267a0484cf81f6af9bdc3d5dc263a6` + 三期未提交增量；SQLite `user_version` 由 `15` 单向追加升级至 **`19`**（迁移 `16` `followups` → `17` 补发锚点与活跃部分唯一索引 → `18` `matters`/`background_pauses`/`feed` 扩展列 → `19` `followups.recommended_due_at`/`recommended_reason`）。

| 执行顺序 | 阶段与任务目录 | 开发 / 文档 Worker（Kettu ID） | 独立只读评审（Kettu ID） | TaskLead（Kettu ID） | 证据目录与核心实跑指标 | 阶段结论 |
|---|---|---|---|---|---|---|
| **1** | **`P3-AC12` 接管隔离首项验证与补强** (`12-29-decision-approval-handoff`) | `10dcd4fc-681f-4496-9a88-601f2f0b0b1e`（首轮 + `R1-fix` 清零 `B1`/`N1`~`N4`） | `R1`: `09229a70-72f1-4969-a797-cc42b2a4cecc`；`R2`: `45ecc6ce-ccf3-4d93-a946-8406e31e250b` | 规划 `d3f13b3d-6aff-4641-80c4-eb9698824990`；验收 `db31ba84-28c1-49de-b96f-308db4b1cd7b` | `/private/tmp/nuonuo-P3-AC12-4c11e05/`（专项 89 过，`pnpm check` 584 过 / 2 跳，隔离 Web 交互 18+6+16 过） | **通过** |
| **2** | **`P1` 指定 Gmail 邮件到期跟进** (`12-29-gmail-thread-followup`, DB `v16..v17`) | `P1-S1`: `294a830f-d45b-4f08-82a7-1f157cfd79ab`；`P1-S2`: `444e6e2f-c09f-4f6f-8623-bdf2868fee5c`；`P1-S3`+返修: `214516d1-c803-40ec-a0da-cb8231f7610f` | `P1-R1`: `71e5f56a-f00e-410c-a6ed-a907c84c8e7d` | 规划 `b3f8fbe3-e7d8-4666-b925-44748b3a3619`（第五轮终验通过） | `/private/tmp/nuonuo-P1-{S1,S2,S3,S3-fix}-4c11e05/`（专项 140 过，`pnpm check` 645 过 / 2 跳，离线 `eval` 15/3，Web 交互 71 过） | **通过** |
| **3** | **`P2` 同事项合并、静音与检查暂停** (`12-29-attention-digest-pause`, DB `v18`) | `fdfd1aa2-2c79-4c34-abef-d253cd69633c`（`R1`~`R3` 闭环） | `P2-R1`: `83fdf4c1-54ba-47f6-a153-ef945b688440` | 规划 `64af2147-8144-414c-888b-3eac6352e332`；验收 `d1545e7f-a32e-4e38-86bb-1700c3e43c23` | `/private/tmp/nuonuo-P2-4c11e05/`（专项 444 过，`pnpm check` 693 过 / 2 跳，真实 `daemon`+Playwright 37 过，离线 `eval` 15/3） | **通过** |
| **4** | **`P3-AC11` + `AC-12`（`OBS-1`/`OBS-2`）+ 跨期联调 + `OBS-R1-1` 小修** (`12-29-decision-approval-handoff`, DB `v19`) | 首轮中断: `5df5ef6f-cffc-4c1a-8c1d-7948ed6c61ca`；续接闭环 + 二轮 `R1-fix`: `824982f2-95c0-4b8d-a2c0-485fbc946261` | `P3-R1`（首轮 + 二轮增量复核）: `31536998-63e1-4650-b6bd-b76434b2cecf` | `db31ba84-28c1-49de-b96f-308db4b1cd7b` | `/private/tmp/nuonuo-P3-4c11e05/`（最新前端单测 105 过，后端专项 336 过，真实本地 `daemon`+Web E2E **80 项全过**，全量 `pnpm check` **723 过 / 2 跳 + 双端构建**，离线 `eval` **15 过 / 3 跳**） | **通过** |
| **5** | **Trellis Phase 3.3 `.trellis/spec/` 规范沉淀** (`P3-SPEC`) | `8f66adee-d0fe-4366-8b98-4da35c5ae423`（仅 5 份 `.trellis/spec/*.md`，`+370/-12`） | `P3-R1` 二轮同批复核: `31536998-63e1-4650-b6bd-b76434b2cecf` | `db31ba84-28c1-49de-b96f-308db4b1cd7b` | 工作区 5 份 `.trellis/spec/` `git diff --check` 通过（含 `OBS-R1-2` 将来扩展约定与接管关闭残留提醒修正） | **通过** |

### 6.2 `AC-01` ~ `AC-12`（含 `AC-11a`、`AC-11b`）逐项验收与模拟 / 未实测边界矩阵

| 验收编号 | 验收结论 | 已完成的本地验证（隔离模拟 + 真实本地 `daemon`/Web 联调） | 未实测外部边界（不包含在本地实现验证中） |
|---|---|---|---|
| **AC-01** | **已验证（隔离模拟 + 本地联调）** | 重复委托幂等重放、同线程不同已发原信防误并、同名/多候选/时区歧义合并单次询问、IANA 时区与夏令时（DST）触发与卡片展示毫秒一致（`followup.test.ts`、`apps/web/src/followup.test.ts`、`e2e-real-daemon.log`） | 真实 Gmail 邮箱历史线程引用与跨时区收发 |
| **AC-02** | **已验证（隔离模拟 + 本地联调）** | 等待期 `stage='idle'` 零模型调用、Watchdog 等待豁免、服务重启恢复、右侧活动栏「等对方」单列无旋转动画且不占待审批计数、并行审批优先展示（`followup.test.ts`、`watchdog.test.ts`、`app.test.ts`、E2E 80 项） | 宿主机真实通宵常驻运行观察 |
| **AC-03** | **已验证（隔离模拟 + 本地联调）** | 截止前回复与起草后二次只读查信命中回复均零催信交付；交付后收到回复仅原位更新原卡为「已回复，草稿已过期」且无二次提醒（`followup.test.ts`、`plugins.test.ts`、`proactive-followup-integration.test.ts`） | 真实 Gmail History 推送延迟下的线上线程同步 |
| **AC-04** | **已验证（隔离模拟 + 本地联调）** | 确未回仅交付一张站内草稿卡；自动回执/休假/退信/第三人回复不自动催并给决策选项；故意漏事件仍从线程 `SENT` 识别主人补发并持久化补发锚点支持重计时；未发 `DRAFT` 不算补发（`plugins.test.ts`、`followup.test.ts`、`app.test.ts`） | 真实各邮件服务商异构自动回执头/正文格式样本 |
| **AC-05** | **已验证（隔离模拟 + 本地联调）** | 网络/5xx 按 `+2m`/`+10m` 限次重试后报「无法核实」绝不推断未回；撤权/换号立即停读零后续请求；起草失败按时交付未回事实与「重拟」（`plugins.test.ts`、`followup.test.ts`） | 真实 Google OAuth 令牌吊销/刷新与公网波动 |
| **AC-06** | **已验证（隔离模拟 + 本地联调）** | `(id, version)` CAS 拦截并发改期/取消/`stopTask` 与重复投递，过期版本零交付、有效版本至多一卡、终态取消不复活；重启逾期 `<24h` 先查现状、`>=24h` 仅提示重设（`effects.test.ts`、`followup.test.ts`、`proactive-followup-integration.test.ts`） | —（本地 SQLite 事务与并发模拟已完整覆盖） |
| **AC-07** | **已验证（隔离模拟 + 本地联调）** | `purpose='followup'` 硬限 3 工具（零 `gmail_draft`/`shell`/`browser`/外发/直写长期记忆），邮件正文注入指令无效，邮件/静默记忆候选落 `pending`，系统横幅 `appOnly` 脱敏零正文零聊天渠道转发（`followup.test.ts`、`notices.test.ts`、`harness.test.ts`） | 真实线上模型对抗开放式长邮件注入（`NUONUO_EVAL_LIVE=1` 未跑） |
| **AC-08** | **已验证（隔离模拟 + 本地联调）** | SQLite `v15 -> v16 -> v17 -> v18 -> v19` 旧库连续升级、旧客户端与 `@nuonuo/client` 可选字段降级、仅 `approvals` 设备 `403`/脱敏隔离、中英文 `tx` 全覆盖、375px 窄屏零横向溢出、安静时间抑横幅不抑站内卡、默认关闭 `enabled: false` 与急停开关（`effects.test.ts`、`clients.test.ts`、`app.test.ts`、E2E 80 项） | 独立拉起 Electron 宿主壳图形窗口；开启开关后的首批 20 件真实委托人工复核 |
| **AC-09** | **已验证（隔离模拟 + 本地联调）** | 稳定 `(matter_key, source, scope)` 单调归并（防乱序/重放）、消费前淘汰涨回预算外/已解决/过期/已读项、仅报最新有效事实与查询时间、打开动态页清红点不误消待汇总、点击「现在汇总」真实消费（`digest.test.ts`、`notices.test.ts`、P2/P3 E2E） | 日常真实航班/商品等外部动态源长周期观察 |
| **AC-10** | **已验证（隔离模拟 + 本地联调）** | 「静音」仅抑普通横幅保留到期核查；「暂停后台检查」覆盖 `source | followup | routine | proactive | task` 五范围围栏 + `AbortSignal` 硬中止在途请求 + 拦迟到写库 + 操作前列出受影响约定；恢复跳过暂停期积压（Gmail `/profile` 游标推进失败不回退旧游标）且保留已交付卡片，审批与主人 `webchat` 手动 `isForced` 回合不受阻（`pause.test.ts`、`registry-pause.test.ts`、`plugins.test.ts`、`engine.test.ts`、`app.test.ts`） | 真实外部 API 在途 TCP 连接断流行为 |
| **AC-11a** | **已验证（隔离模拟 + 本地联调）** | `normalizeHumanAction`/`validateSurface` 强制推荐命中有效选项（无效退化）；休假回执仅唯一显式 4 位年份合法日期才按约定 `timezone` 生成返岗次日 `10:00` 推荐与一句理由（无日期/缺年份/多日期绝不编造）；同对话普通问题 `GroupedQuestions` 集中展示不吞审批/接管，逐题独立作答；`canWriteTaskScopes` 门控「稍后处理」（`chat+tasks:read` 隐藏按钮并走普通 `replyTo` 回复，已延期项零重复按钮，`OBS-R1-1` 已闭环）；采纳建议不产生任何外部授权（`surface.test.ts`、`followup.test.ts`、`live.test.ts`、E2E 80 项） | 真实邮箱收到的自然语言休假回执日期分布与真实线上模型推荐语感 |
| **AC-11b** | **已验证（隔离模拟 + 本地联调）** | `review.ts` 确定性提取对象/动作/内容/附件（`sha256`）/金额（`<ApprovalFacts />` 展示，模型摘要不替代实参）；`decide` 与 `executeApproved` 双重 `verifyApproval` 重验任务/权限/账号/实参/磁盘附件哈希，任一漂移立即 `expired`（`409`）停执；`grantKey` 绑定外部目标与账号指纹；`spending`/`structuredSpend` 代码层强制 `scope='once'` 逐次审批；聊天「同意」不代审批；复杂/带附件审批在 IM 渠道硬拦截并引导回客户端；旧端无建议仍可作答；`OBS-R1-2` 沉淀为未来扩展规范（`review.test.ts`、`channel-approvals.test.ts`、`app.test.ts`、E2E 80 项） | 真实支付网关扣款链路与真实 Telegram/飞书/企微/Slack 等外部 IM 客户端交互 |
| **AC-12** | **已验证（本机真实无头 Chromium + 本地 `browserd.mjs`/云桌面替身 + 本地联调）** | 打开/关闭预览（含 `Execution.tsx` `viewOnly: true`）零锁副作用；服务端 `isAdminOf(c)` 可信身份判定且模型工具硬锁 `owner: false`；接管期不向普通 `tasks:read` 放开画面读取（`await` 前后双重核验 `handoffEpochs` 返 `409`）；本机与云端（`browserd` + 图形桌面）前/后置单调代数丢弃在途读屏/截图（零 `blobs`/文件/`stepLog` 落盘）；本机 `N3` 与远端 `browserd` `OBS-1` 意外关页/上下文崩溃保锁；云桌面 `goto`/`return` 整机键迁移与清理防双键死锁（`B1`/`OBS-2`）；`active` 接管态点交还或 `X`/`Esc`/遮罩统一强制触发交还前表单残留提醒（`browser.test.ts`、`computer.test.ts`、`browser-session.test.ts`、`app.test.ts`、E2E 80 项） | 真实云电脑公网主机与 60fps noVNC 桌面流跨网断连；独立启动 Electron 宿主壳窗口交互 |

### 6.3 明确排除在本地实现验证之外的 5 类未实测边界汇总

1. **真实外部账号与第三方渠道**：未连接或操作任何真实 Gmail / Google OAuth 账号、GitHub 账号或 Telegram / Discord / 飞书 / 企业微信 / 钉钉 / Slack 等真实 IM 账号（全部通过离线 `FakeGmail` 与本地模拟渠道验证，零外网请求、零远端草稿写入、零发信）。
2. **真实云电脑主机与公网桌面流**：未连接真实远端云主机及公网 noVNC 60fps 图形桌面流（已通过本机真实无头 Chromium、本地 `browserd.mjs` 子进程与云图形桌面离线替身验证隔离状态机）。
3. **付费在线模型评测**：未运行 `NUONUO_EVAL_LIVE=1 pnpm eval` 线上付费模型调用（已完成零 Token 离线 `pnpm eval` 15 passed / 3 skipped 与 `MockLanguageModelV4` 回归）。
4. **Electron 桌面客户端独立宿主壳**：未单独拉起 `apps/desktop` Electron 窗口进程做人工点击实测（已通过共用 `@nuonuo/web` 生产构建、`/v1/*` 协议兼容测试与 `harness.test.ts` 零后端依赖守卫验证）。
5. **开启开关后的首批 20 件真实样本试用**：跟进开关保持默认关闭（`enabled: false`）；方案 v1 第 4 节规定的首批 20 件（至少各 5 件应催与不应催）人工对照复核须待代码提交交付后由主人本人授权开启。

---

## 7. Phase 3.4 按依赖可落地的完整提交分组草案（待一次性确认，未提交）

> **盘点与验证边界校核（对照 `git status --porcelain -uall` 共 109 条路径，零遗漏、零跨组重叠）**：
> - **三期工作提交（Work Commits 1 ~ 6）**：共 **77 个文件**（67 个已跟踪修改文件 + 10 个未跟踪新增源码/测试文件，含 Phase 3.3 的 5 份 `.trellis/spec/` 规范文档），按 Monorepo 单向依赖顺序（`db` → `agent-runtime + core` → `sources + plugins + client` → `daemon` → `web` → `.trellis/spec`）规划分组，每组文件互斥不重叠。**验证边界说明：全量验证（`pnpm check`、`pnpm eval`、真实本地 `daemon`+Web E2E）仅在最终三期合并后的完整工作区上实测通过；1~6 按依赖拆分系提交组织计划，各中间提交节点逐组独立编译/测试均未实测。**
> - **父子任务规划与验收资料（4 个 `.trellis/tasks/12-29-*` 目录，共 25 个未跟踪文件）**：遵循 `.trellis/workflow.md` Phase 3.4「先落本地工作提交、不与归档账务穿插」原则，**不混入下方 1~6 号工作提交（本次工作提交期间保持未暂存）**；归档前置分支元数据限制、官方选项适用条件与完整逐文件路径见 §7.2。
> - **明确排除项 / 未关联脏文件（Excluded / Unrecognized，共 7 个路径）**：`.trellis/config.yaml`（1 个）与 `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/**`（6 个），**绝不纳入任何提交**，见 §7.3。

### 7.1 建议工作提交序列（Proposed Work Commits，按依赖顺序 1 → 6，共 77 个文件）

1. **`feat(db): add follow-up, matter digest and background pause migrations (v16-v19)`**（`packages/db` · 3 个文件）
   - `packages/db/src/schema.ts`
   - `packages/db/src/migrations.ts`
   - `packages/db/src/effects.test.ts`

2. **`feat(agent-runtime,core): add follow-up state machine, matter digest, scoped pauses, approval dual binding and browser epoch guards`**（`packages/agent-runtime` + `packages/core` · 24 个文件，含 6 个未跟踪新增文件）
   - `packages/agent-runtime/src/browser.ts`
   - `packages/agent-runtime/src/browser.test.ts`
   - `packages/agent-runtime/src/runtime.ts`
   - `packages/agent-runtime/src/runtime.test.ts`
   - `packages/core/src/agents.ts`
   - `packages/core/src/digest.ts` *(untracked)*
   - `packages/core/src/digest.test.ts` *(untracked)*
   - `packages/core/src/engine.ts`
   - `packages/core/src/engine.test.ts`
   - `packages/core/src/feed.ts`
   - `packages/core/src/followup.ts` *(untracked)*
   - `packages/core/src/followup.test.ts` *(untracked)*
   - `packages/core/src/index.ts`
   - `packages/core/src/model.ts`
   - `packages/core/src/pause.ts` *(untracked)*
   - `packages/core/src/pause.test.ts` *(untracked)*
   - `packages/core/src/proactive.ts`
   - `packages/core/src/prompts.ts`
   - `packages/core/src/review.ts`
   - `packages/core/src/review.test.ts`
   - `packages/core/src/surface.ts`
   - `packages/core/src/surface.test.ts`
   - `packages/core/src/watchdog.ts`
   - `packages/core/src/watchdog.test.ts`

3. **`feat(sources,plugins,client): add remote takeover lock symmetry, pause cursor sync, Gmail single-thread reader and /v1 SDK types`**（`packages/sources` + `packages/plugins` + `packages/client` · 12 个文件，含 1 个未跟踪新增文件；置于 `daemon` 前以满足 `clients.test.ts` 对 `@nuonuo/client` 新方法的依赖）
   - `packages/sources/src/computer-browserd.ts`
   - `packages/sources/src/computer.ts`
   - `packages/sources/src/computer.test.ts`
   - `packages/sources/src/kind.ts`
   - `packages/sources/src/registry.ts`
   - `packages/sources/src/registry-pause.test.ts` *(untracked)*
   - `packages/sources/src/routines.ts`
   - `packages/sources/src/routines.test.ts`
   - `packages/plugins/src/fakes.ts`
   - `packages/plugins/src/gmail.ts`
   - `packages/plugins/src/plugins.test.ts`
   - `packages/client/src/index.ts`

4. **`feat(daemon): wire follow-up APIs, digest/pause endpoints, approval re-verification and takeover observer guards`**（`apps/daemon` · 16 个文件，含 2 个未跟踪新增文件）
   - `apps/daemon/src/app.ts`
   - `apps/daemon/src/app.test.ts`
   - `apps/daemon/src/channel-approvals.ts`
   - `apps/daemon/src/channel-approvals.test.ts`
   - `apps/daemon/src/clients.test.ts`
   - `apps/daemon/src/events.ts`
   - `apps/daemon/src/notices.ts`
   - `apps/daemon/src/notices.test.ts`
   - `apps/daemon/src/pauses.ts` *(untracked)*
   - `apps/daemon/src/proactive-followup-integration.test.ts` *(untracked)*
   - `apps/daemon/src/runtime.ts`
   - `apps/daemon/src/search.ts`
   - `apps/daemon/src/settings-tools.ts`
   - `apps/daemon/src/settings-tools.test.ts`
   - `apps/daemon/src/v1-rbac.ts`
   - `apps/daemon/src/views.ts`

5. **`feat(web): add follow-up cards, digest/pause panels, grouped recommendations, approval facts and takeover residue prompt`**（`apps/web` · 17 个文件，含 1 个未跟踪新增文件；`tx(...)` 文案与 `i18n.en.ts` 同组归拢以对齐 `harness.test.ts` 字典守卫）
   - `apps/web/src/Activity.tsx`
   - `apps/web/src/Chat.tsx`
   - `apps/web/src/RightPane.tsx`
   - `apps/web/src/api.ts`
   - `apps/web/src/browser-session.ts`
   - `apps/web/src/browser-session.test.ts`
   - `apps/web/src/browser.tsx`
   - `apps/web/src/chatparts.tsx`
   - `apps/web/src/followup.test.ts` *(untracked)*
   - `apps/web/src/i18n.en.ts`
   - `apps/web/src/live.ts`
   - `apps/web/src/live.test.ts`
   - `apps/web/src/settings/Assistant.tsx`
   - `apps/web/src/settings/Execution.tsx`
   - `apps/web/src/settings/Notifications.tsx`
   - `apps/web/src/surface.tsx`
   - `apps/web/src/tasks.tsx`

6. **`docs(spec): capture follow-up state machine, scoped pauses, approval dual binding and takeover epoch contracts`**（`.trellis/spec` Phase 3.3 规范沉淀 · 5 个文件）
   - `.trellis/spec/agent-runtime/backend/tools-and-isolation.md`
   - `.trellis/spec/core/backend/engine-and-agents.md`
   - `.trellis/spec/core/backend/security-and-memory.md`
   - `.trellis/spec/sources/backend/plugin-sandbox-and-computers.md`
   - `.trellis/spec/web/frontend/component-and-surface.md`

### 7.2 父子任务资料处理方式与归档前置限制（4 个任务目录，共 25 个未跟踪文件）

- **Phase 3.4 工作提交阶段处理原则**：
  - 下方 25 个未跟踪任务资料文件**不放入 1~6 号本地工作提交**，在执行 1~6 号工作提交期间原样保留在 `.trellis/tasks/12-29-*`（未暂存），不穿插进代码与规范提交。
- **当前 `task.py archive` 分支元数据限制与后续前置核验要求（依据 `.trellis/scripts/common/task_store.py:1215-1255` 及 `.trellis/scripts/task.py:559`）**：
  - **直接运行普通 `archive` 会被脚本拒绝**：当前仓库存在远端（`has_git_remote == True`），其中三个子任务（`12-29-gmail-thread-followup`、`12-29-attention-digest-pause`、`12-29-decision-approval-handoff`）的 `task.json` 均为 `branch == base_branch == "main"`（触发自指分支拒绝），父任务（`12-29-proactive-followup`）为 `branch = null` 且 `base_branch = "main"`（触发带远端仓库缺失记录分支拒绝）；**因此当前状态下直接执行普通 `python3 ./.trellis/scripts/task.py archive <task>` 不会成功**。
  - **后续归档前须另行核对条件与用户授权（严禁擅自修改分支元数据、擅自运行归档或假设用户已授权归档/日志）**：
    1. 待 1~6 号本地工作提交获批完成后，需先向用户确认后续交付流向与归档/日志授权：若走特性分支 / PR 流程，应按真实分支以 `task.py set-branch` / `set-base-branch` 修正元数据后再归档；
    2. **仅当核实确认本三期任务确属直接在本地落地、从未关联 PR（never PR-backed / landed without a branch of its own）且获准归档时**，才适用 `task.py:559` 官方选项 `python3 ./.trellis/scripts/task.py archive <task-dir> --skip-branch-validation`（如需跳过自动提交可配合 `--no-commit`），按先子任务后父任务顺序归档，并另按授权决定是否运行 `add_session.py`（注意 `.trellis/config.yaml` 含 `session_auto_commit: true`）；
    3. 若用户选择暂不归档而直接保留在活动目录（或要求原位提交任务资料），则按用户明确指令保留未归档活动态或单独提交下方 25 个文件。
- **涉及的 25 个父子任务未跟踪文件完整清单**：
  - `.trellis/tasks/12-29-gmail-thread-followup/check.jsonl`
  - `.trellis/tasks/12-29-gmail-thread-followup/design.md`
  - `.trellis/tasks/12-29-gmail-thread-followup/implement.jsonl`
  - `.trellis/tasks/12-29-gmail-thread-followup/implement.md`
  - `.trellis/tasks/12-29-gmail-thread-followup/prd.md`
  - `.trellis/tasks/12-29-gmail-thread-followup/task.json`
  - `.trellis/tasks/12-29-attention-digest-pause/check.jsonl`
  - `.trellis/tasks/12-29-attention-digest-pause/design.md`
  - `.trellis/tasks/12-29-attention-digest-pause/implement.jsonl`
  - `.trellis/tasks/12-29-attention-digest-pause/implement.md`
  - `.trellis/tasks/12-29-attention-digest-pause/prd.md`
  - `.trellis/tasks/12-29-attention-digest-pause/task.json`
  - `.trellis/tasks/12-29-decision-approval-handoff/check.jsonl`
  - `.trellis/tasks/12-29-decision-approval-handoff/design.md`
  - `.trellis/tasks/12-29-decision-approval-handoff/implement.jsonl`
  - `.trellis/tasks/12-29-decision-approval-handoff/implement.md`
  - `.trellis/tasks/12-29-decision-approval-handoff/prd.md`
  - `.trellis/tasks/12-29-decision-approval-handoff/task.json`
  - `.trellis/tasks/12-29-proactive-followup/check.jsonl`
  - `.trellis/tasks/12-29-proactive-followup/design.md`
  - `.trellis/tasks/12-29-proactive-followup/implement.jsonl`
  - `.trellis/tasks/12-29-proactive-followup/implement.md`
  - `.trellis/tasks/12-29-proactive-followup/prd.md`
  - `.trellis/tasks/12-29-proactive-followup/research/decisions.md`
  - `.trellis/tasks/12-29-proactive-followup/task.json`

### 7.3 排除项 / 未关联脏文件（Unrecognized / Excluded Dirty Files — 不纳入任何提交，共 7 个路径）

- `.trellis/config.yaml` *(既有本地 `session_auto_commit: true` 未提交配置，严禁暂存、覆盖或回滚)*
- `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/check.jsonl` *(并行活动任务，严禁暂存或改动)*
- `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/design.md`
- `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/implement.jsonl`
- `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/implement.md`
- `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/prd.md`
- `.trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/task.json`

### 7.4 供 Main 向用户发起一次性确认的标准模板（仅限 1~6 本地工作提交授权，遵循 `.trellis/workflow.md` §3.4）

```text
Proposed local work commits (in order, 1-6 only; full validation ran on final combined tree, per-commit intermediate states untested):
  1. feat(db): add follow-up, matter digest and background pause migrations (v16-v19)  [3 files in packages/db]
  2. feat(agent-runtime,core): add follow-up state machine, matter digest, scoped pauses, approval dual binding and browser epoch guards  [24 files in packages/agent-runtime & packages/core]
  3. feat(sources,plugins,client): add remote takeover lock symmetry, pause cursor sync, Gmail single-thread reader and /v1 SDK types  [12 files in packages/sources, packages/plugins & packages/client]
  4. feat(daemon): wire follow-up APIs, digest/pause endpoints, approval re-verification and takeover observer guards  [16 files in apps/daemon]
  5. feat(web): add follow-up cards, digest/pause panels, grouped recommendations, approval facts and takeover residue prompt  [17 files in apps/web]
  6. docs(spec): capture follow-up state machine, scoped pauses, approval dual binding and takeover epoch contracts  [5 files in .trellis/spec]

Scope note (NOT included in this commit authorization):
  - Does NOT execute task.py archive, add_session.py journal commit, branch metadata edits, or git push.
  - Active task artifacts under .trellis/tasks/12-29-{gmail-thread-followup,attention-digest-pause,decision-approval-handoff,proactive-followup}/* (25 untracked files) stay unstaged during commits 1-6; archive conditions/flags and journal wrap-up will be checked separately afterwards.

Unrecognized / excluded dirty files (NOT in any commit — preserved untouched):
  - .trellis/config.yaml
  - .trellis/tasks/12-15-adaptive-chat-width-and-pane-collapse/* (6 files)

Reply 'ok' / '行' to execute local commits 1-6 only. Reply with edits, or '我自己来' / 'manual' to abort.
```
