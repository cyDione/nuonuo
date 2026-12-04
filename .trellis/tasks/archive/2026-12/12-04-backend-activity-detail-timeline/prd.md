# PRD：活动详情步骤时间线与摘要清洗下沉至后端协议

## 1. 背景与目标

当前活动列表（`GET /v1/tickets`）已在 `apps/daemon/src/activity-runs.ts` 后端计算 `title`、`stepCount`、`currentStep`、`iconKind`，但活动详情（`GET /v1/tickets/:id`）仅下发原始 `transcript`，导致：
- `nuonuo-harmony`（`core/api/ActivityTimeline.ets`）与 `apps/web`（`src/tasks.tsx`）各自重复实现 `tool-call` / `tool-result` 配对、错误态识别、shell 横幅提取、人类可读步骤标题/摘要、思考记录提取及卡片摘要噪音清洗；
- 端侧规则漂移，且新客户端需要反复搬运复杂业务启发式逻辑。

本任务将上述解析与清洗能力统一下沉到 `@nuonuo/daemon` 协议层，保持原有 `transcript` 字段 100% 向后兼容。

## 2. 协议与功能范围

1. **能力协商（`GET /v1/hello`）**
   - 在 `features` 数组中新增能力标志（例如 `ticket_timeline_v1`），供各端优雅降级。
2. **活动列表摘要增强（`GET /v1/tickets`）**
   - 在每条 `TicketItem`（含虚拟 `act_*` Router 动作活动）新增清洗后的 `cardSummary?: string`（去除原始 JSON / 代码块 / 冗余日志噪音的单行人类可读摘要）。
3. **活动详情结构化时间线（`GET /v1/tickets/:id`）**
   - 保留原有 `ticket`、`transcript`、`reports`、`running`、`jobs`、`approvals`、`usage`、`files` 字段不变；
   - 新增结构化字段：
     - `summaryHeadline?: string` / `cardSummary?: string`：清洗后的结果主摘要；
     - `steps: TicketTimelineStep[]`：服务端配对好的步骤数组（`id`、`callId`、`tool`、`iconKind`、`title`、`brief`、`status`、`commandOrInput`、`outputText`、`durationMs`、`startedAt`、`finishedAt`、`isError`），复用并统一 `activity-runs.ts` 现有工具名/中文标签/错误检测与 shell 横幅提取规则；
     - `thoughts: TicketTimelineThought[]`：按时间顺序提取的思考/内心独白片段（`id`、`text`、`ts`）。
4. **跨端契约同步**
   - 同步更新 `packages/client/src/index.ts` SDK 类型定义；
   - 同步更新 `docs/11-client-protocol.md` Protocol 2.0 文档；
   - 更新 `apps/web/src/api.ts` 与 `apps/web/src/tasks.tsx` 优先消费服务端 `steps`（保留 `transcript` 兼容回退，新增中文文案同步 `apps/web/src/i18n.en.ts`）。

## 3. 涉及文件（核心入口）

- `apps/daemon/src/activity-runs.ts`
- `apps/daemon/src/app.ts`
- `apps/daemon/src/app.test.ts`（及/或新建 `apps/daemon/src/activity-runs.test.ts`）
- `packages/client/src/index.ts`
- `apps/web/src/api.ts`、`apps/web/src/tasks.tsx`、`apps/web/src/i18n.en.ts`
- `docs/11-client-protocol.md`

## 4. 约束与红线

- 严格保护当前工作区已有的未提交变更（`auth-routes.ts`、`surface.ts` 等），绝不回滚或触碰无关文件。
- 严格遵守单向依赖：`packages/client`、`apps/web`、`apps/desktop` 零 `@nuonuo/*` 依赖。
- 必须保持对旧客户端完全向后兼容（仅增量追加字段，不删除或破坏 `transcript`）。

## 5. 验收标准

- [ ] `GET /v1/hello` `features` 声明新能力标志；
- [ ] `GET /v1/tickets` 返回清洗后的 `cardSummary`；
- [ ] `GET /v1/tickets/:id` 返回完整 `steps[]`、`thoughts[]`、`summaryHeadline`（含普通 Worker Ticket 与虚拟 `act_*` 活动）；
- [ ] 单元测试覆盖 `tool-call`/`tool-result` 配对、错误输出检测、shell 横幅提取、摘要噪音清洗、缺失 `tool-result` 运行中步骤；
- [ ] `pnpm check`（11 工作区 typecheck + 全部 Vitest 单元测试 + `web`/`daemon` 构建）100% 通过。
