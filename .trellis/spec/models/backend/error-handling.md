# `@nuonuo/models` 错误处理、自愈与记账规范

## 1. 错误模型与格式化（`packages/models/src/hub.ts`）

- 领域错误统一抛出 `ModelError(code, message)`：
  - `'no_model'` — 该层未配置可用模型（HTTP 侧映射为 `409`）
  - `'unknown_provider'` — 供应商 ID 不存在（HTTP 侧映射为 `404`）
  - `'budget'` — 超过日 token 或日费用预算（**不可重试、不可静默降级**）
  - `'invalid'` — 配置校验失败（HTTP 侧映射为 `400`）
- 跨包错误格式化统一复用 `describeError(error: unknown): string`：识别 AI SDK `APICallError`（提取 `statusCode`、消息与截断 300 字符的 `responseBody`）和通用异常。
- **零 `console.*`**：本包不直接打印控制台日志，失败记录统一写入 `usage_ledger`（`ok: false, error: describeError(error).slice(0, 500)`）或向上抛出。

## 2. `ModelHub.model(role, context)` 执行管线

`hub.model()` 返回实现 `LanguageModelV4` 的代理对象，每次调用严格按以下顺序执行：

1. **预算前置检查（`checkBudget`）**：汇总当日（本地零点 `startOfDay` 起）`usage_ledger` 的 token 与费用，超限立即抛 `ModelError('budget')`。
2. **`<1ms` 本地自动推理定档（`resolveAutoReasoning`）**：根据 `CallContext.intent`（`chat`/`voice`/`task`/`triage`/`distill`/`ideas`/`goals`/`title`/`compact`/`filter`/`review`/`watchdog`/`vision`）或末轮用户消息正则启发式决定档位，再经 `reasoningInfoOf` 结合模型 ID 规则、`/models` 元数据与 SQLite KV 习得能力（`reasoning_caps:${providerId}:${modelId}`）钳位。
3. **Anthropic 温度互斥规则**：向 Anthropic 启用思考/推理时，**必须省略 `temperature` 参数**（`omitTemp`，验证见 `models.test.ts`）。
4. **400 推理参数自愈（`callWithHealing`）**：
   - 捕获 `isReasoningParamError(error)` 后自动降级并在 KV 持久化习得上限，**不计入失败账本**：
     - `'none'` 被拒 → 升为 `'low'` 并记录 `minLevel: 'low'`
     - `'xhigh'`/`'max'` 被拒 → 降为 `'high'` 并记录 `maxLevel: 'high'`
     - 不支持推理参数 → 移除推理字段并记录 `unsupported: true`
5. **链式回退（`isRetryable`）**：仅对可重试错误（HTTP `408/409/425/429/500/502/503/504/529` 与 `ECONNREFUSED`/`ECONNRESET`/`ETIMEDOUT`/`ENOTFOUND`/`TimeoutError`）顺次尝试 `chain` 下一个模型；对 `401/403/400` 或 `budget` 立即失败。
6. **流式与非流式统一记账**：流式调用通过 `TransformStream` 拦截 `'finish'`/`'error'`/`'flush'`，写入完整 token、缓存 token、推理 token 与按单价折算的 `costUsd` 到 `usage_ledger`。
