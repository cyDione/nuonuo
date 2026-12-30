# Gmail follow-up protocol timeout

## 背景

GitHub Actions CI #226 在提交 `34265ae` 的 `pnpm test` 步骤中失败。失败用例位于 `apps/daemon/src/app.test.ts:2738`，名称为 `P1-S3 Gmail follow-up protocol`，执行超过 5 秒超时。此前同一分支的 CI #225 通过。

## 目标

复现该超时，定位可证据化的根因，修复实现或测试隔离问题，并留下稳定的回归覆盖。

## 范围

- 仅处理 Gmail follow-up protocol 用例涉及的 daemon 代码与必要测试。
- 保留工作区中已有的 Web 改动，不纳入本任务。
- 不提交、不推送、不修改 CI 超时阈值来掩盖根因。

## 验收标准

1. 能在本地稳定复现原始超时或证明其触发条件，并记录命令与观察结果。
2. 根因由代码/测试证据支持，修复不破坏 Gmail follow-up 协议语义。
3. 相关回归测试在修复前能捕获问题，在修复后稳定通过。
4. `apps/daemon` 相关测试通过，且按项目要求运行 `pnpm check`，如环境阻塞需明确记录。
5. 变更只包含本任务必要文件，不触碰已有无关 Web 改动。

## Follow-up scope extension

修复同一 daemon 测试套件中两个硬编码过去时间导致的失败。测试应根据当前时钟生成足够靠后的合法时间，同时保留目标时区与协议断言，避免依赖固定日历日期。

新增验收标准：

6. `apps/daemon/src/app.test.ts` 与 `apps/daemon/src/clients.test.ts` 不再依赖已经过去的固定 `2026-12-30 15:00`，测试在当前日期和未来日期均能验证成功改期路径。
7. DST 歧义用例继续命中 `400`，版本冲突与取消断言保持不变。

## CI #227 返工扩展（基线 `c77f70bbb33d55c1873e58ef50c7fb976a2fa21f`）

提交 `c77f70b` 在 GitHub Actions CI #227（run `52708468183`）中两项日期改期测试已通过，但暴露出同一 Gmail follow-up 测试链路的三项失败：
- `apps/daemon/src/app.test.ts:2216`（首个跟进全链路用例）执行 `5398ms` 超出 `5000ms` 超时；
- `apps/daemon/src/app.test.ts:2742`（原澄清续登用例）在 CI 并发负载下仍达 `7324ms` 超出 `5000ms` 超时；
- `apps/daemon/src/app.test.ts:2387`（提前回复静默结束用例）在 `connectFakeGmail:2212` 的 `pollNow → labelId` 中抛出 `AbortError`。

在保留 `AC-1 ~ AC-7` 全部约束的基础上，新增验收标准：

8. 给出上述三项失败（`:2216` 超时、`:2742` 超时、`:2387` `connectFakeGmail:2212 pollNow → labelId` `AbortError`）的可核验成因、阶段时序量化与异步清理边界证明，完成根因修复且留足 CI 并发耗时余量；严禁放宽超时阈值、跳过测试或弱化任何协议/安全断言。
9. 在本地 Node 22、`CI=true`、`TZ=UTC` 环境下重复运行覆盖上述三项 Gmail follow-up 用例与两项日期改期用例并全部稳定通过；优先在仅含基线 `c77f70b` + 本次拟推改动的隔离干净工作区运行完整 `pnpm check` 全绿（不触碰原工作区既有 Web 改动、`.trellis/config.yaml`、其他无关任务或 CI 配置，本轮不提交、不推送）。
