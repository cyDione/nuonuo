# 技术设计

## 调查路径

1. 读取 daemon 测试夹具、Gmail follow-up 路由/服务和最近相关提交。
2. 使用精确 Vitest 过滤运行 P1-S3 用例，多次运行并记录耗时、是否单独通过、是否在完整套件中超时。
3. 对比完整套件与单测环境，检查共享状态、定时器、未关闭 Promise/流、重复注册、文件/网络等待和测试超时边界。
4. 用最小回归测试锁住正确的终止条件或清理行为，再修实现。

## 设计约束

- 遵守 daemon 的零端口测试和错误处理约定。
- 不以提升测试 timeout 作为首选修复，除非证据证明测试本身合理但 CI 基准不足，并同时保留真实回归断言。
- 任何生产代码改动都要保持协议响应、鉴权和资源清理行为不变。
- 只修改任务范围内文件。现有未提交 Web 文件不属于本任务。

## 验证策略

先运行精确用例和相关 daemon 测试，再运行 `pnpm check`。若全量检查受已有工作区状态或环境限制影响，报告精确失败阶段与日志。

## CI #227 返工技术补充（AC-8 / AC-9）

1. **全阶段耗时剖析（`:2216` `5398ms` 与 `:2742` `7324ms`）**：
   - 首轮仅移除 `:2742` 的两处 `settle(14)`，本机全量并发耗时仍为 `3720ms`（CI 双核 Runner 约 2x 放大至 `7324ms`），且 `:2216` 仍保留固定 `settle(10)`（`400ms+`）与多段固定 `setTimeout` 轮询。
   - 必须对 `beforeEach`（`createRuntime` / `findBrowser` / SQLite 初始化）、`connectFakeGmail`（OAuth + `sources.save` + `setTimeout(30)` + `pollNow`）、Router/Worker 多回合流式调用、队列触发与 `finally` / `afterEach` `rt.close()` 逐段打点量化，定位真实高耗时源并收紧至充足余量（保证 CI 2x 慢速并发下仍远低于 `5000ms`），禁止调大 `testTimeout` / `hookTimeout`。
2. **跨用例 `AbortError` 串扰与启动竞态治理（`:2387` `connectFakeGmail:2212`）**：
   - `app.test.ts` 使用模块级可变 `let rt: Runtime`；当前序用例（如 `:2216`）在 `5000ms` 超时后，Vitest 进入 `afterEach` / 下一用例 `beforeEach` 重写模块级 `rt`，而前序未退出的异步体在 `finally` 中调用 `rt.sources.save('gmail', { enabled: false })` 会误中止后续用例（`:2387`）正在执行 `pollNow('gmail') → labelId` 的 `ctx.signal`，触发 `AbortError`。
   - 同时需核查 `connectFakeGmail`（及 `:2749-2751`、`:2356-2358`）中 `rt.sources.save('gmail', { enabled: true })` 触发后台 `resumePump → pollOnce` 与 `setTimeout(30)` + `pollNow('gmail')` 并发重入的时序竞态，确保每个用例绑定各自局部 `Runtime` 实例并在停机前排空/收敛后台轮询。
3. **隔离干净工作区验证**：
   - 基于 `c77f70bbb33d55c1873e58ef50c7fb976a2fa21f` 创建临时独立 `git worktree`（仅应用本次允许范围内的拟推补丁，不含主工作区 41 个 dirty Web 文件与 `.trellis/config.yaml`），在 Node 22、`CI=true TZ=UTC` 下完成多轮压力复验与完整 `pnpm check`，验证完毕后清理临时 worktree，主工作区保持仅含拟推改动且不提交、不推送。
