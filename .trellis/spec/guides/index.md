# Nuonuo 共享思维指南

> 在写代码之前先过一遍跨层边界与复用清单，避免在 Monorepo 11 个工作区之间引入隐性漂移。

---

## 可用指南

| 指南 | 用途 | 何时阅读 |
| --- | --- | --- |
| [跨层思维指南](./cross-layer-thinking-guide.md) | 梳理跨包依赖方向、Protocol 2.0、镜像类型、Surface 协议与事务边界 | 改动涉及 2 个及以上包、新增 `/v1/*` 接口/SSE 事件、或改数据库表结构 |
| [代码复用指南](./code-reuse-thinking-guide.md) | 查阅项目已有共享原语，避免重复造轮子与口径分叉 | 准备新建工具函数、错误类、状态 store、渠道/鉴权逻辑之前 |

---

## 快速触发检查

### 跨层改动前必查
- [ ] **依赖方向**：是否违反单向 DAG（`db → models → agent-runtime → core → sources → plugin-sdk → plugins → daemon`；`client`/`web`/`desktop` 零 `@nuonuo/*`）？由 `apps/daemon/src/harness.test.ts` 守卫。
- [ ] **跨端镜像类型**：是否修改了 `ProviderKind`、`RoleId`、`FeedIcon`、`LocalApp`、`ModelType` 或 `SETTINGS_TABS` / `OpenLink`？由 `apps/daemon/src/web-types.test.ts` 与 `harness.test.ts` 守卫。
- [ ] **权限与安全边界**：新增 `/v1/*` 路由或 SSE 事件是否在 `apps/daemon/src/v1-rbac.ts` 显式配置了最小 Scope？高危操作是否仍在代码层卡控而非仅靠 Prompt？
- [ ] **数据库可迁移**：修改 `packages/db/src/schema.ts` 时，是否在 `packages/db/src/migrations.ts` 末尾追加了向后兼容迁移？
- [ ] **前端双语**：`apps/web/src` 新增中文 UI 文案是否用 `tx('...')` 包裹并同步补齐 `apps/web/src/i18n.en.ts`（含一致的 `{0}`/`{1}` 占位符）？

### 改值前先全局搜索（强制）
修改任何常量、路由名、事件名、KV key 或错误码前，先全局检索确认所有消费方：

```bash
rg "<symbol_or_key>" apps packages
```

---

## 验证命令

| 命令 | 适用范围 |
| --- | --- |
| `pnpm check` | **每次改动必跑**：全工作区 `typecheck` + 全部 Vitest 单元/架构护栏测试 + `web`/`daemon` 构建 |
| `pnpm eval` | 修改 `packages/core/src/prompts.ts`、`voice.ts` 或路由/设置规则后必跑（默认离线零 token） |
| `pnpm test -- <path>` | 开发中快速跑单个测试文件 |
