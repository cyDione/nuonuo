# Journal - CyDione (Part 1)

> AI development session journal
> Started: 2026-12-02

---



## Session 1: 活动详情结构化时间线下沉至 /v1/tickets* 协议
<!-- trellis-session: v=2 fp=39c21aa17131c3be -->

**Date**: 2026-12-04
**Task**: 活动详情结构化时间线下沉至 /v1/tickets* 协议
**Package**: daemon
**Branch**: `main`

### Summary

将活动卡片摘要清洗与活动详情步骤时间线解析下沉至 daemon 协议层，声明 tickets.timeline 能力标志，同步 @nuonuo/client、Web Step Inspector 与 Protocol 2.0 文档。

### Main Changes

- activity-runs.ts / views.ts / app.ts 新增 GET /v1/hello features['tickets.timeline']、TicketView.cardSummary 与 GET /v1/tickets/:id 的 summaryHeadline/fullSummary/steps/thoughts
- packages/client 导出 Ticket/TicketDetail/TicketTimelineStep 及 tickets()/ticket() 方法；apps/web/src/tasks.tsx 优先消费服务端 steps 并保留旧服回退
- 同步更新 docs/11-client-protocol.md 与 .trellis/spec/daemon/backend/http-sse-and-errors.md

### Git Commits

| Hash | Message |
|------|---------|
| `efe1d2b` | feat(daemon,client,web,core): add server ticket timeline API, Surface v1, and refresh grace window |

### Testing

- [OK] pnpm check 100% 通过（11 工作区 typecheck、57 文件 411 用例 Vitest、web 与 daemon 生产构建）

### Status

[OK] **Completed**


## Session 2: Conversation-Scoped Stop Endpoint (chat.stop)
<!-- trellis-session: v=2 fp=cefbf722658662e8 -->

**Date**: 2026-12-04
**Task**: Conversation-Scoped Stop Endpoint (chat.stop)
**Package**: daemon
**Branch**: `main`

### Summary

Added POST /v1/conversations/:id/stop, exposed chat.stop capability in /v1/hello, updated @nuonuo/client stopConversation SDK and Protocol 2.0 docs, and added integration tests.

### Git Commits

| Hash | Message |
|------|---------|
| `a5e69de` | feat(daemon,client): add conversation-scoped stop endpoint and chat.stop feature |

### Status

[OK] **Completed**


## Session 3: 架构止血与日常轻聊秒回（PR 1–3）
<!-- trellis-session: v=2 fp=ac5a0638a90f0e1f -->

**Date**: 2026-12-08
**Task**: 架构止血与日常轻聊秒回（PR 1–3）
**Package**: daemon
**Branch**: `main`

### Summary

完成审批沙箱 At-Most-Once 恢复与链式召回修复（PR 1）、bootId:seq 世代游标与合盖保草稿断线自愈（PR 2）、前后台优先分流 + 微信短气泡流式首弹 + AI 步内任务改道（PR 3），并通过全量 pnpm check（448 tests）与 pnpm eval。

### Git Commits

| Hash | Message |
|------|---------|
| `d145709` | fix(core,agent-runtime,daemon,db): enforce sandboxed at-most-once approvals and preserve recall links |
| `84786e2` | feat(daemon,web,client): add bootId:seq SSE replay, /v1/state reconciliation, and draft-safe wake self-healing |
| `3217caf` | feat(core,agent-runtime,daemon): prioritize foreground chat, stream first bubble, and support mid-step AI task steering |
| `4f41170` | docs(audit,trellis): add Muse × Super-agent audit report and update cross-layer code specs |

### Status

[OK] **Completed**


## Session 4: Web端全链路流畅度与渲染性能优化
<!-- trellis-session: v=2 fp=786a0ecaf13952ab -->

**Date**: 2026-12-14
**Task**: Web端全链路流畅度与渲染性能优化
**Package**: daemon
**Branch**: `main`

### Summary

统筹排查并由 Antigravity Gemini 4 Neon (xhigh) 实施 apps/web 全链路性能优化（Composer 输入状态隔离、长对话 80 条窗口化与锚点保持、worker.part 48ms 批处理冲刷与 1s 读秒叶子下沉、Pane 收起延迟卸载、CSS 移除全局 *:hover 与实时 feTurbulence 及补齐失焦动画暂停、路由与弹层按需拆包使主入口从 1.41MB 降至 219.6KB）；经真实 Chromium E2E 实测修复 System.tsx 与 RightPane 权限页 queryKey 撞键白屏崩溃。

### Git Commits

| Hash | Message |
|------|---------|
| `e74855a` | perf(web): isolate chat composer state, window long threads, throttle live stream, and split lazy chunks |
| `871f362` | fix(web): isolate system-access query key from permissions access cache |

### Status

[OK] **Completed**


## Session 5: 浏览器只读预览与主动接管分离
<!-- trellis-session: v=2 fp=c9c533fcfbeac22f -->

**Date**: 2026-12-23
**Task**: 浏览器只读预览与主动接管分离
**Package**: web
**Branch**: `main`

### Summary

打开浏览器默认只读预览，明确点击接管并成功后才能操作，关闭预览不会唤醒任务。

### Main Changes

- 右栏、网址、云桌面与任务卡共用预览流程，隔离焦点与控制请求，优先匹配本次刷新的任务页。

### Git Commits

| Hash | Message |
|------|---------|
| `18f2b4c` | fix(web): require explicit browser takeover after preview |

### Testing

- [OK] pnpm check 通过，544 项通过，Docker 沙箱和 Instabox 真机测试 2 项跳过。提交前重跑浏览器会话测试 11 项通过。
- [OK] 真实 React 组件使用模拟接口验证 AC-01 至 AC-05，覆盖快速双击、旧缓存和失败重试。

### Status

[OK] **Completed**


## Session 6: Web 会话续期时保留聊天页面和草稿
<!-- trellis-session: v=2 fp=d67a22cdaa0bb50c -->

**Date**: 2026-12-23
**Task**: Web 会话续期时保留聊天页面和草稿
**Package**: web
**Branch**: `fix/web-session-refresh`

### Summary

健康检查按会话隔离，短暂续期失败时保留已加载的页面，明确失效时仍要求登录。

### Main Changes

- 增加 App 健康检查回归测试，记录续期重试及新会话隔离规则。

### Git Commits

| Hash | Message |
|------|---------|
| `1d62161` | fix(web): preserve active sessions during transient refresh failures |

### Testing

- [OK] pnpm check 通过，545 项测试通过、2 项跳过，Web 和 daemon 构建成功。
- [OK] Kettu 浏览器配合模拟服务验证主动续期、瞬时故障后保留草稿、明确失效和首次加载失败。未连接实际部署环境。

### Status

[OK] **Completed**


## Session 7: 记忆自动验证与纠错 v1
<!-- trellis-session: v=2 fp=e306dc7d9e335b0c -->

**Date**: 2026-12-23
**Task**: 记忆自动验证与纠错 v1
**Package**: core
**Branch**: `feat/memory-auto-verification`

### Summary

完成记忆自动验证与纠错 v1（AC-01~AC-06）：新增向后兼容的 pending_reason 与 evidence 迁移，在主聊后台实现观察中条目的两批次独立印证晋升与过时已生效事实安全替代，隔离外部/气话/历史未知来源，并在 Daemon 与 Web MemorySheet 落地折叠分组、草稿保留及 409 版本冲突保护。

### Main Changes

- packages/db: 新增 migration 15（pending_reason 与 evidence 列），将旧库已有 pending 保守归为 unknown，补齐隔离临时库升级与回退兼容单测
- packages/core: 扩展 Memory 与 Distiller 支持观察中静默隔离、贝叶斯对数几率合并与跨批次独立证据校验、已生效同类同范围安全纠错、单次例外跳过与墓碑防复活
- apps/daemon & apps/web: /v1/memories 返回 pendingGroup 与版本冲突 409 保护，移除右侧栏常驻待确认区块，升级 MemorySheet 默认折叠观察中/仅你可确认分组与 Markdown 草稿冲突合并，同步更新 docs 与 .trellis/spec

### Git Commits

| Hash | Message |
|------|---------|
| `68d068b` | feat(db): add backward-compatible pending reason and batch evidence columns to memories |
| `cc013ad` | feat(core): add silent memory observation, two-batch corroboration and safe auto-correction |
| `5c00ddf` | feat(daemon,web): add memory pending groups, 409 conflict guards and folded memory sheet UI |

### Testing

- [OK] pnpm check（11 个工作区 typecheck + 64 套 Vitest 单元测试 + web/daemon 生产构建全部通过）
- [OK] pnpm eval（15 passed | 3 skipped 零 token 离线回归检查通过）
- [OK] Kettu 浏览器隔离临时库实测侧栏纯净态、空态、折叠分组展开/记住/忽略、503 失败保留重试、Markdown 409 冲突保留草稿及中英双语切换

### Status

[OK] **Completed**


## Session 8: 修复局域网反代与同源模式下 Web 会话续期失败
<!-- trellis-session: v=2 fp=8377779ada573946 -->

**Date**: 2026-12-23
**Task**: 修复局域网反代与同源模式下 Web 会话续期失败
**Package**: daemon
**Branch**: `fix/web-proxy-cookie-refresh`

### Summary

修复局域网/容器反向代理下 Cookie 同源校验 403 与前后端令牌握手不对称导致的 13-15 分钟退回密码页问题，补充无重放 sessionStorage 自愈回退、单测、隔离浏览器实测与双端规范同步。

### Main Changes

- 服务端新增 isPrivateNetworkSocket + Sec-Fetch-Site: same-origin 同源反代识别、NUONUO_TRUSTED_ORIGINS、isSecureRequest 协议对齐、cookieSet 对称返回与 401 missing_refresh 错误码细分，严守 local-admin 与 clientIp 边界
- 前端支持 cookieSet: false 自动降级 sessionStorage（同源 BroadcastChannel 跨标签同步）、Cookie 受阻（403 origin_mismatch / 401 missing_refresh）单飞锁内单次内存回退保草稿，并在同行 auth-sync 时清空过期备用令牌杜绝 replay_detected
- 同步更新 .trellis/spec/daemon/backend/auth-and-rbac.md 与 .trellis/spec/web/frontend/network-and-auth.md

### Git Commits

| Hash | Message |
|------|---------|
| `1ccd694` | fix(daemon): support LAN/container reverse-proxy cookie origin trust and symmetric cookieSet handshake |
| `c7c9054` | fix(web): fall back to replay-safe sessionStorage refresh when same-origin cookies are blocked |

### Testing

- [OK] pnpm test apps/daemon/src/ apps/web/src/ (22 files / 209 tests) 与全仓 pnpm check (11 包 typecheck + 63 files / 565 tests + 生产构建) 全绿，隔离临时端口浏览器实测通过

### Status

[OK] **Completed**


## Session 9: 糯糯主动跟进与提醒决策三期交付
<!-- trellis-session: v=2 fp=54c82cf99c438110 -->

**Date**: 2026-12-30
**Task**: 糯糯主动跟进与提醒决策三期交付
**Package**: core
**Branch**: `main`

### Summary

一次性完成糯糯主动跟进与提醒决策三期（P1 指定 Gmail 单线程只读跟进、P2 同事项合并与五范围后台暂停、P3 推荐决策归组、审批实参双重重验与本机/云端接管隔离，AC-01~AC-12）：SQLite 追加迁移至 v19，默认关闭跟进试用开关，零自动发信与远端草稿写入，同步沉淀 5 份 .trellis/spec 跨层契约。

### Main Changes

- packages/db & packages/core & packages/agent-runtime: 新增迁移 v16~v19（followups、补发锚点与活跃唯一索引、matters/background_pauses/feed 扩展列、休假推荐列）；落地单线程只读 Followups 状态机（起草后二次查信、版本 CAS 单卡交付、唯一 4 位年份休假返岗推荐）、Matters 单调归并、PauseRegistry 五范围围栏与 isForced 手动豁免、Reviewer 确定性实参/附件 sha256 双重重验与花钱强制 once、BrowserManager 单调代数在途丢弃与崩溃保锁
- packages/sources & packages/plugins & packages/client & apps/daemon: 补齐云端 browserd 意外关页保锁对称与云桌面整机键清理、来源恢复游标推进跳过积压及 AbortSignal 在途网络中止、Gmail followup/read 单线程只读桥接、/v1 跟进/摘要/暂停/问答延期接口、接管期旁观 tasks:read 双重代数核验 409 与 IM 渠道复杂审批客户端引导
- apps/web & .trellis/spec: 新增活动栏等对方分区与对话跟进卡、动态待汇总与暂停影响预览、同对话问题归组推荐与 canWriteTaskScopes 延期门控去重、ApprovalFacts 实参展示、设置页 viewOnly 只读桌面预览及 active 接管关闭表单残留提醒，补齐中英双语 i18n 并更新 5 份 .trellis/spec 规范

### Git Commits

| Hash | Message |
|------|---------|
| `5a23766` | feat(db): add follow-up, matter digest and background pause migrations (v16-v19) |
| `a89fc2b` | feat(agent-runtime,core): add follow-up state machine, matter digest, scoped pauses, approval dual binding and browser epoch guards |
| `2bb2b70` | feat(sources,plugins,client): add remote takeover lock symmetry, pause cursor sync, Gmail single-thread reader and /v1 SDK types |
| `3ad9326` | feat(daemon): wire follow-up APIs, digest/pause endpoints, approval re-verification and takeover observer guards |
| `60aa6a5` | feat(web): add follow-up cards, digest/pause panels, grouped recommendations, approval facts and takeover residue prompt |
| `f8efbab` | docs(spec): capture follow-up state machine, scoped pauses, approval dual binding and takeover epoch contracts |

### Testing

- [OK] pnpm check 全绿（11 个工作区 typecheck + 69 套 / 723 passed、2 skipped Vitest 单测 + web/daemon 生产构建通过）
- [OK] pnpm eval 零 token 离线回归全绿（15 passed | 3 skipped）
- [OK] 真实本地 startDaemon --web + 临时 SQLite(v15->v19) + FakeGmail/模拟动态源/本机无头 Chromium/browserd.mjs/云桌面替身 + Playwright 80 项端到端断言全过（真实外部账号、真实云主机桌面流、付费在线模型、独立 Electron 宿主壳与首批 20 件试用未纳入本地验证）

### Status

[OK] **Completed**


## Session 10: 修复 daemon Gmail follow-up 测试超时、跨用例串扰与固定日期回归
<!-- trellis-session: v=2 fp=1ae1b0676e1c84b7 -->

**Date**: 2026-12-30
**Task**: 修复 daemon Gmail follow-up 测试超时、跨用例串扰与固定日期回归
**Package**: daemon
**Branch**: `main`

### Summary

完成任务 12-30-gmail-followup-timeout（AC-1~AC-9）：根治 apps/daemon/src/app.test.ts 中受限 Worker Mock 误把 report 返回的 ok:true 当作注册成功而空转 150 步导致的超时、固定 settle 轮询及 FakeGmail 跨用例可变 rt / 双轮询 AbortError 竞态，并将 app.test.ts 与 clients.test.ts 中已过期的固定改期时间改为相对当前 +24h 的 Asia/Shanghai 动态时间（提交 c77f70bbb33d55c1873e58ef50c7fb976a2fa21f、866c458cabcafe9f4f2377e8ec34212f7dd1bf16）；GitHub Actions CI #228（https://github.com/cyDione/nuonuo/actions/runs/52727828758）全绿恢复。既有 apps/web/**、.trellis/config.yaml 及其他进行中任务未纳入本轮范围并原样保留。

### Main Changes

- apps/daemon/src/app.test.ts (c77f70b, 866c458): 在两处跟进受限 Worker Mock 中优先识别 report 返回的 Recorded. End your turn / Work ended 正常收束回合（消除 ~150 步 / 2433 events 空转），将固定 settle 轮询改为 await localRt.agents.idle()，为四个 FakeGmail 用例绑定局部 localRt 并用 10ms 退避的 waitForGmailReady 替代 setTimeout(30)+pollNow 双轮询竞态，不放宽 5s 超时且完整保留协议/RBAC/只读桥/DST 400/版本 409 断言
- apps/daemon/src/app.test.ts & apps/daemon/src/clients.test.ts (c77f70b): 将过期的硬编码 2026-12-30 15:00 改期时间替换为 formatZonedTime(Date.now() + 24h, 'Asia/Shanghai')，并在 app.test.ts 中反解分钟级字段精确断言 resolveZonedTime
- 未纳入范围（原样保留）：工作区既有 apps/web/**（41 个已改/未跟踪文件）、.trellis/config.yaml 及其他未结任务（12-15-adaptive-chat-width-and-pane-collapse、12-29-web-visual-simplification），零生产代码与 CI 配置改动

### Git Commits

| Hash | Message |
|------|---------|
| `c77f70b` | test(daemon): stabilize Gmail follow-up timing and rescheduling |
| `866c458` | test(daemon): stop mock report loop and isolate FakeGmail lifecycle |

### Testing

- [OK] [OK] 隔离双核 Node 22 / CI=true / TZ=UTC 五轮目标精确回归 25/25 通过（:2216 均值 489.2ms、:2387 均值 76.4ms、:2742 均值 133.8ms）及 pnpm test apps/daemon/src/ 14 文件 172/172 通过
- [OK] [OK] 隔离干净 worktree Node 22 / CI=true / TZ=UTC 完整 pnpm check 全绿（11 工作区 typecheck + 69 文件 / 721 测试 0 失败，full-concurrency 下 :2216 230.63ms、:2387 89.66ms、:2742 116.44ms + web/daemon 构建通过；日志 /tmp/nn-gmail227-2.SY4qcY/log/）
- [OK] [OK] GitHub Actions CI #228（https://github.com/cyDione/nuonuo/actions/runs/52727828758，提交 866c458cabcafe9f4f2377e8ec34212f7dd1bf16）typecheck、test、build 全绿通过

### Status

[OK] **Completed**
