# `@nuonuo/core` 安全审核与记忆隔离规范

## 1. 代码层硬编码安全红线（`review.ts`, `gate.ts`, `access.ts`）

安全边界**全部写死在代码层，不靠 Prompt 自觉**。`Reviewer.gateShell` / `gateTool` 在所有白名单、授权或审核模型之前强制执行以下判定：

1. **自定义拒绝正则（`settings.deny`）** → `block`。
2. **凭据读取/导出拦截（`credentialAccess(command)`）** → 无条件 `block`（覆盖 SSH 私钥、`.git-credentials`、`.netrc`、`gh auth token`、`hosts.yml`、AWS/GCP/Azure/kube/docker/npmrc/pypirc、macOS `security` / Linux `secret-tool` / `gpg --export`、`/etc/shadow`、`.nuonuo/secrets|token`）。
3. **只读来源保护（`sources.github === 'read'`）** → `block`。
4. **永不访问目录（`access.shellTouchesNever` + `LOCKED_NEVER`）** → `block`（`~/.ssh`、`~/.gnupg`、`~/Library/Keychains`、`~/.aws`、`~/.config/gcloud`、`~/.kube`、`~/.docker` 及用户自定义 `never`）。
5. **花钱与支付行为（`spending(action, 'shell' | 'tool')`）** → 无条件 `escalate` 给主人审批（覆盖 Stripe/PayPal/Alipay/WeChat Pay API 及支付/下单类工具），且 **`canGrant` 永不允许授权豁免**（破坏性操作同理）。
6. **越界写盘升级**：非沙箱且非远端执行时，`access.shellWritesOutside` 命中工作区外写入自动升为 `risk: 'external'`。
7. **静默主动任务永不打扰主人**：`mandate.strength === 'proactive'` 的任务命中升级时，由 `escalateAction` 直接转为 `block`，绝不弹窗审批。

**审核执行与 `ToolGate`**：
- `Reviewer` 支持 TypeSafe Jev 决策模型（置信度阈值 `DECISION_CONFIDENCE = 0.75`，不可达时回退 `router` LLM，但绝不绕过 `budget` 错误）与 LLM `generateStructured`。
- 审批是异步非阻塞的：`Reviewer.decide(id, true)` 通过 `runtime.jobs.run` 或 `registerExecutor(toolId, fn)` 执行已批操作并将结果推回 Worker 收件箱；`describe()` 异步补齐结构化 `ApprovalCard`。
- `ToolGate`（`gate.ts`）对 `off` 应用隐藏全部工具、对 `read` 应用/来源隐藏写工具；**第三方插件写工具（`thirdParty: true`）强制每次询问主人**（未启用 Reviewer 时直接拒绝）。

## 2. 记忆信任隔离与分级召回（`memory.ts`, `distiller.ts`, `agents.ts`）

1. **信任等级由代码而非模型决定**：
   - 使用按实例隔离的 `WeakMap<Engine, RouterContext>`（`routerContextOf(engine)`），严禁模块级全局共享状态。
   - Router 每次 `formatInbox` 重算 `trust`：仅当本批次含请求触发且**每一条**都满足 `engine.isOwnerChat(id)`（主人 WebChat/Cron 或白名单聊天渠道，绝不含 GitHub/邮件，也不含纯汇报/审批批次）时才为 `'user'`。
   - Worker 仅当 `mandate.strength === 'explicit'`、全部源触发为主人且会话未被污染（`!engine.tainted(sessionId)`）时才为 `'system'`；一旦收到任何非主人触发，该 Worker 会话永久标记 `tainted`；静默主动任务固定 `'external'`。
2. **`active` vs `pending` 写入门禁（`memory.ts`）**：
   - 仅当 `trust !== 'external' && !heated && confidence >= WRITE_AT (0.8)` 才直接写 `'active'`；否则进入 `'pending'` 待审；`< REVIEW_AT (0.5)` 直接 `'dropped'`。
   - `SECRET` 正则直接拒收任何 API Key / Token / 私钥。
   - **高情绪吐槽门禁（`isHeatedText` + mood 插件 `heated` 回调）**：主人气话/吐槽强制进 `'pending'`，防止情绪宣泄污染长期记忆（验证见 `memory.test.ts`）。
3. **分级召回与零热路径向量调用**：
   - 对话热路径 `memory.inline()` 仅做 0ms 本地关键词 + CJK bigram 匹配（`vector: false`，严格 0 次 embedding 调用，验证见 `memory.test.ts`）。
   - `search_memory` 工具与 `Distiller` 使用关键词（0.45）+ 向量余弦（0.55）混合检索（4s 超时回退纯关键词）；`prompt()` 输出按确定性排序的索引 + 2,500 字符上限的画像摘要以保 Prompt Cache。
   - `Distiller` 在回复路径外按会话游标（`memory:cursor:${cnv}`）防抖触发，`filter` 分流 + `summarizer` 提炼 0-3 条（`'review'` 分流将置信度封顶 `0.79` 强制进 `pending`）；`consolidate()` 清理过期情景记忆并合并 Jaccard `>= 0.85` 近似重复项。
