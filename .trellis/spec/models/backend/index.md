# `@nuonuo/models` 开发规范

> 模型供应商、加密凭据存储、12 层模型路由与用量账本（`packages/models`）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `packages/models` 前必读：
1. [目录结构](./directory-structure.md) — 9 个源码模块职责与跨端镜像常量点
2. [路由与加密凭据规范](./routing-and-secrets.md) — 12 层继承 DAG、reasoning 不继承、FileSecrets/Keychain 策略、`isSecretEnvName`、TypeSafe Jev 限制
3. [错误处理、自愈与记账](./error-handling.md) — `ModelError`、`describeError`、链式回退、`callWithHealing` 400 推理参数自愈、`usage_ledger`
4. [质量与测试规范](./quality-guidelines.md) — `MockLanguageModelV4` 测试模式与禁用清单
5. 共享指南：[跨层思维指南](../../guides/cross-layer-thinking-guide.md)（修改 `PROVIDER_KINDS`/`ROLE_IDS`/`MODEL_TYPES` 时必同步 `apps/web`）

---

## 模块定位

- **包名**：`@nuonuo/models`（`packages/models`，仅依赖 `@nuonuo/db`）
- **验证命令**：`pnpm test packages/models/src/` 与 `pnpm check`
