# `@nuonuo/models` 目录结构

## 源码布局（`packages/models/src/`）

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `index.ts` | 包统一入口 | 重新导出全部 8 个业务模块 |
| `roles.ts` | 12 层模型路由拓扑、默认推理强度与解析算法 | `ROLE_IDS`, `RoleId`, `ROLES`, `DECISION_ROLES`, `REASONING_LEVELS`, `RoleConfigSchema`, `resolveRole`, `defaultReasoningOf` |
| `catalog.ts` | 供应商类型与预设（不含硬编码对话模型 ID） | `PROVIDER_KINDS`, `ProviderKind`, `DECISION_KINDS`, `isDecisionModel`, `KINDS`, `PROVIDER_PRESETS`, `presetOf` |
| `secrets.ts` | 加密凭据存储实现（AES-256-GCM 文件库 / Keychain / 内存） | `SecretStore`, `FileSecrets`, `KeychainSecrets`, `KeychainMigratingSecrets`, `MemorySecrets`, `openSecretStore` |
| `env.ts` | 环境变量只读凭据桥接与 Worker 密钥剥离清单 | `ENV_PROVIDERS`, `ENV_REF` (`'env:'`), `EnvAwareSecrets`, `isSecretEnvName` |
| `factory.ts` | AI SDK 供应商实例化与实时模型列表探测 | `ModelFactory`, `defaultFactory`, `listProviderModels`, `probeDecisionModels`, `parseModelList` |
| `discovery.ts` | 模型目录能力解析、推理能力规则与默认模型择优 | `MODEL_TYPES`, `ModelType`, `ModelInfo`, `ModelCaps`, `capsOf`, `pickDefaultModel`, `reasoningInfoOf`, `parseModelCatalog` |
| `systemone.ts` | TypeSafe Jev System One 决策 API HTTP 客户端 | `SystemOneClient`, `decisionEndpoints`, `systemOneClient` |
| `hub.ts` | 中心门面 `ModelHub`：路由代理、预算门控、链式回退、参数自愈、记账 | `ModelHub`, `ModelError`, `ProviderView`, `CallIntent`, `CallContext`, `isRetryable`, `isReasoningParamError`, `resolveAutoReasoning`, `describeError` |

## 测试文件

- `models.test.ts` — 路由、凭据安全、预算、回退、推理自愈、Jev 隔离核心测试
- `capabilities.test.ts` — 模型目录能力解析、推理档位与默认模型择优
- `presets.test.ts` — 供应商预设一致性
- `speech.test.ts` — 语音识别（transcription）与合成（speech）层测试

## 跨端镜像真相源

修改以下数组时，必须同步更新 `apps/web` 并跑 `apps/daemon/src/web-types.test.ts`：
- `PROVIDER_KINDS`（`catalog.ts`）↔ `apps/web/src/api.ts` `ProviderKind`
- `ROLE_IDS`（`roles.ts`）↔ `apps/web/src/api.ts` `RoleId`
- `MODEL_TYPES`（`discovery.ts`）↔ `apps/web/src/settings/hooks.ts` `ModelType`
