# `@nuonuo/models` 路由与加密凭据规范

## 1. 12 层模型路由与继承规则（`packages/models/src/roles.ts`）

Nuonuo 按调用意图划分为 12 层（`ROLE_IDS`）：
- **根层**：`router`（默认 reasoning `'auto'`）
- **继承自 `router`**：`voice`（`optional: true`，可显式 `enabled: false` 关闭；默认 `'none'`）、`worker`（默认 `'high'`）、`reviewer`（默认 `'low'`）、`watchdog`（默认 `'low'`）、`summarizer`（默认 `'auto'`）
- **继承自 `worker`**：`subagent`（默认 `'high'`）、`vision`（默认 `'low'`）
- **独立可选层（未配置则关闭）**：`filter`（默认 `'none'`）、`embedding`、`transcribe`、`speech`

**核心约束**：
1. `resolveRole(role, configs)` 沿 `inherits` 向上找首个启用且 `chain.length > 0` 的层，但**限制项**（`temperature`、`maxOutputTokens`、`dailyTokenLimit`、`dailyCostLimitUsd`）取自被请求层自身。
2. **推理强度 `reasoning` 永不继承**：始终解析为 `own?.reasoning ?? defaultReasoningOf(role)`，避免高推理 `worker` 意外污染 `voice` 或 `reviewer`。
3. `RoleConfigSchema` 使用 `.strict()`，且单层 `chain` 最多 5 个 `ModelRef`（主模型 + 回退链）。
4. **TypeSafe Jev 决策模型仅限 `DECISION_ROLES`（`['reviewer']`）**：`hub.ts` 禁止将 `isDecisionModel` 分配到 `router`/`worker` 等对话执行层（测试见 `models.test.ts`）。
5. **禁止在预设里硬编码默认对话模型 ID**：`PROVIDER_PRESETS` 保持 `suggestedModels: []`（除 `typesafe: ['jev-latest']`），首次接入通过 `applyLiveDefault()` → `pickDefaultModel()` 从实时 `/models` 目录选出默认模型。

## 2. 加密凭据存储与脱敏红线（`secrets.ts`, `env.ts`）

1. **数据库绝不存明文 API Key**：SQLite `providers` 表只存 `secretRef`（如 `provider:prv_...` 或 `env:OPENAI_API_KEY`）；返回给上层/API 的 `ProviderView` 仅包含 `hasKey`、`keyHint`（末 4 位）与 `keyEnv`。
2. **`FileSecrets` 加密规范**：
   - 使用 AES-256-GCM，磁盘格式 `12B IV || 16B authTag || ciphertext` 存于 `secrets.enc`，随机 32B `master.key` 权限强制 `0o600`，所有写入先写 `.tmp` 再 `renameSync` 原子替换。
3. **macOS Keychain 策略（`openSecretStore`）**：
   - 在 macOS（`darwin`）默认直接使用 `FileSecrets`，**严禁默认探测或导入系统 Keychain**（避免未签名/自签名 Node 二进制反复弹出 Keychain 密码框）。
   - 仅当环境变量显式指定 `NUONUO_SECRETS=migrate-keychain` 或 `keychain` 时才触碰 `@napi-rs/keyring`；迁移器 `KeychainMigratingSecrets` 在用户拒绝后立即置 `aborted = true` 熔断。
   - 非 macOS 平台探测 Keychain，不可用时自动降级到 `FileSecrets`。
4. **环境变量只读凭据（`EnvAwareSecrets`）**：
   - `env:<VAR>` 动态读取 `process.env`，不落盘复制；`updateProvider` 禁止修改 env 型密钥。
5. **Worker 环境变量净化真相源**：
   - `isSecretEnvName(name)`（`packages/models/src/env.ts`）维护所有密钥模式正则及 `ENV_PROVIDERS` 变量名，`packages/agent-runtime/src/env.ts` 直接复用它过滤 Worker 子进程环境。
