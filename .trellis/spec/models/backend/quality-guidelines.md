# `@nuonuo/models` 质量与测试规范

## 依赖边界

- 内部仅允许依赖 `@nuonuo/db`（由 `apps/daemon/src/harness.test.ts` 守卫）。
- 外部依赖限定为 AI SDK（`ai`、`@ai-sdk/*`）、`@napi-rs/keyring`、`drizzle-orm`、`zod`。

## 测试模式（参考 `models.test.ts` / `capabilities.test.ts` / `speech.test.ts`）

- 使用 `openStore(':memory:')` + `MemorySecrets` + 注入自定义 `ModelFactory`（返回 `ai/test` 的 `MockLanguageModelV4` / `MockTranscriptionModelV4` / `MockSpeechModelV4` 与 `convertArrayToReadableStream`）。
- 探测 `/models` 与 `SystemOneClient` 时通过注入 `fetchImpl` 隔离网络。
- 测试 `FileSecrets` / `KeychainMigratingSecrets` 时使用 `mkdtempSync(join(tmpdir(), 'sa-secrets-...'))` 与自定义 stub `KeychainEntryCtor`，**严禁在单测中读写宿主机真实 Keychain**。

## 禁止事项

- 禁止将 API Key 写入 SQLite、日志或暴露在 `ProviderView`（仅允许 `keyHint` 末 4 位）。
- 禁止在 `PROVIDER_PRESETS` 中硬编码对话模型 ID 作为默认值。
- 禁止为 `DECISION_ROLES`（`['reviewer']`）之外的层配置 TypeSafe Jev 决策模型。
- 禁止在 macOS 上默认探测/唤起系统 Keychain。
- 禁止在 Anthropic 推理启用时附带 `temperature`。
- 修改 `PROVIDER_KINDS`/`ROLE_IDS`/`MODEL_TYPES` 后禁止遗漏同步 `apps/web` 镜像类型。
