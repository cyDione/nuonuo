# 主动跟进的依据和交接

版本 v1，2026-12-29。代码阅读以 main@4c11e05 为准。产品依据为[调查](kettu://artifact/art_01MAZS443JAGQ0ZSX9PT9Z3BCF)和[方案](kettu://artifact/art_01MAZSPNVHC4D49CV42S9YKC8S)。用户已将「只交付方案」更新为「一次性完成，使用terllis开始吧」。交付范围为三个子任务。建项确认已经收到，实施前按规划评审记录办理，提交授权另记。

## 实施授权

2026-12-29，主人在父子任务规划与实施清单评审后明确回复「批准三期一次性实施，全部完成后再汇报」。授权范围为 AC-01 至 AC-12 开发、返修、独立审查与集成验证。按 AC-12 → P1 → P2 → P3 其余部分及联调顺序交接，不逐期重复请示。保留真实外部账户、付费调用、发布、Git 提交、推送和自动归档授权。工作区 main@4c11e05 原有 .trellis/config.yaml 与 12-15 任务目录不纳入本次交付。

## 可复核的事实

| 位置 | 对设计的影响 |
|---|---|
| packages/plugins/src/gmail.ts 的 receiveMessage、send 与 workerTools | 来信过滤已发和草稿。按原来源回复会创建 Gmail 草稿。跟进必须能读到补发且只能站内交付。 |
| packages/core/src/engine.ts 的 receive、startTask、replySource、report | 一般订阅会投递给原 Worker，完成报告可结束任务并唤醒 Router。等待应有独立记录，计时器不赋予新权限。 |
| packages/db/src/effects.ts 的 enqueue、cancel、execute | 队列能延迟、重排和重试。删除队列行不能撤销在途工作，最终交付仍需核对业务版本。 |
| packages/sources/src/routines.ts 的 fireRoutine | 周期任务作为主人请求进入引擎，不能用它冒充单次到期事件。 |
| apps/daemon/src/app.ts、v1-rbac.ts，apps/web/src/tasks.tsx 与 RightPane.tsx | 活动栏取任务列表，收件箱只列需要主人的事项。等待不得提升设备权限，单独校验消息、任务与审批。 |
| apps/daemon/src/notices.ts 的 allowed、message、feed、noticeTargets 发送路径 | 当下过滤丢弃普通横幅，部分渠道允许转发通知。聚合应记录事实引用，邮件内容不走通知转发。 |
| packages/core/src/model.ts 的 HumanAction 和 review.ts 的 decide、executeApproved | 推荐和真实批准分别建模。需要同时覆盖预览、选择、延时执行与恢复。 |
| apps/web/src/browser-session.ts 与 .trellis/tasks/archive/2026-12/12-22-browser-preview-takeover/prd.md | 预览与接管的交互已经确认，服务端的本机及云端读屏隔离仍需独立验证。 |

## 交接规则

优先核实 AC-12 并补齐隔离。该项由 P3 负责人统筹，完成后交接浏览器边界再进入 P1，后续集成时回归。P1 将跟进状态、暂停拦截位置及交付去重证据交 P2。P2 将汇总过滤、审批分类和通知出口交 P3。P3 负责汇总跨期证据。实施前记录各阶段的实际工作区与版本。不得将其他任务、已有 .trellis/config.yaml 改动或自动归档产生的提交混到本任务。

规划负责人绑定的 Kettu 会话分别为 P1 `b3f8fbe3-e7d8-4666-b925-44748b3a3619`、P2 `64af2147-8144-414c-888b-3eac6352e332`、P3 及集成 `d3f13b3d-6aff-4641-80c4-eb9698824990`。仅代表规划交接，不构成开发或验收证据。

阶段负责人按原编号接收交付，记录 Worker 会话、基线、工作区、影响文件、验证证据及例外。按 AC 编号区分已验证、待修正及未实测。外部账号试用结果和上线判定不得靠模拟数据代替。
