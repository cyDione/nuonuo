# 实施计划

1. 读取并遵循 daemon backend 规范，确认测试入口和任务基线。
2. 运行 `apps/daemon/src/app.test.ts` 中 P1-S3 的精确测试，必要时重复/序列化运行以复现。
3. 检查相关 Gmail follow-up 生产代码、夹具和异步清理，形成根因证据。
4. 增加或调整最小回归测试，实施必要修复，避免触碰无关 Web 改动。
5. 运行精确测试、相关 daemon 测试和 `pnpm check`，记录结果。
6. 独立审查 diff、测试强度、架构依赖方向和清理边界。

7. 修复两个测试中的过去日期依赖，复用已有时区格式化/解析工具或生成相对当前时间的未来本地时间。
8. 单跑两个修改后的测试与 daemon 测试，再运行 `pnpm check`，确认原目标超时和日期失败均消失。

## CI #227 返工阶段（基线 `c77f70b`，AC-8 / AC-9）

9. 在 Node 22、`CI=true TZ=UTC` 下对 `app.test.ts:2216`、`:2387`、`:2742` 逐段量化耗时并复现/证明 `:2387` `connectFakeGmail:2212 pollNow → labelId` 的 `AbortError` 跨用例串扰与并发轮询时序。
10. 在允许范围内实施根因修复（消除真实耗时瓶颈与固定死等待、隔离用例局部 `rt` 引用与 `FakeGmail` 启停/轮询清理），严禁放宽超时、跳过用例或弱化协议断言。
11. 在 Node 22、`CI=true TZ=UTC` 下重复运行三项 Gmail follow-up 用例与两项日期改期用例（单跑多轮 + 全文件/全套件并发），核验耗时余量与稳定性。
12. 基于 `c77f70b` 建立仅含本次拟推改动的临时隔离 worktree，在 `CI=true TZ=UTC` 下实跑完整 `pnpm check`（验证后清理临时 worktree），并在主工作区核对 `git diff` 范围纯净、零提交、零推送。
13. 交回 TaskLead 复核三项成因证据、时序/清理正确性、断言强度、隔离工作区 `pnpm check` 证据与拟提交分组。

## CI #227 二次返工收口（针对 `3fa4d82` AC-8 阻塞项）

14. 对 `:2742`（及 `:2216`）在 `receiveMessage → await localRt.agents.idle()` 内部按回合、模型步骤、工具调用、Schema 构造与 SQLite I/O 逐层打点，查明真实 `~2.0s–2.5s` 耗时来源；同时消除 `waitForGmailReady` 的 `setImmediate` + `sources.list()` 紧自旋。
15. 优先仅在 `apps/daemon/src/app.test.ts` 内完成无损优化，使双核 Node 22 `CI=true TZ=UTC` 容器内 full-concurrency 下 `:2216` 与 `:2742` 各 `<= 1400ms`（或给出同等可核验的更强 CI 余量证据），严禁调高 timeout、`.skip` 或弱化断言；若证据证明必须修改 `packages/*`，立即停在改码前带精确分段证据与最小方案回报。
16. 重新完成双核 Node 22 `CI=true TZ=UTC` 五轮精确回归、`pnpm test apps/daemon/src/` 与隔离干净 worktree 完整 `pnpm check`，回传最终验收。
