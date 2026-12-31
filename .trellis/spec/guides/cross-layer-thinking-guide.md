# Nuonuo 跨层思维指南

> Nuonuo 是一个包含服务端、SDK、Web 与 Electron 客户端的 11 包 Monorepo。绝大多数架构回归都发生在包边界、协议边界与安全边界上。

---

## 1. Monorepo 单向依赖图（代码级守卫）

`apps/daemon/src/harness.test.ts` 的 `monorepo dependency direction` 套件直接解析各工作区 `package.json`（`dependencies` + `devDependencies` + `peerDependencies`），强制守卫以下单向分层：

```text
packages/db             → (无内部依赖)
packages/models         → db
packages/agent-runtime  → db, models
packages/core           → db, models, agent-runtime
packages/sources        → db, models, agent-runtime, core
packages/plugin-sdk     → core, sources
packages/plugins        → (运行时仅依赖 plugin-sdk；测试 devDeps 可用底层包)
apps/daemon             → 全部服务端 @nuonuo/*（devDep 可用 @nuonuo/client）

packages/client         → (严格零 @nuonuo/* 依赖，同构零依赖 SDK)
apps/web                → (严格零 @nuonuo/* 依赖，纯 /v1/* HTTP + fetch SSE 客户端)
apps/desktop            → (严格零 @nuonuo/* 依赖，纯 Electron 薄壳)
```

**常见错误**：在 `apps/web` 或 `packages/client` 直接 `import type` 引入 `@nuonuo/core` 的类型。即使只是类型导入，在 `package.json` 加依赖也会触发 `harness.test.ts` 失败；跨端共享类型必须走镜像类型 + 静态同步测试。

---

## 2. 跨端镜像类型与路由同步清单

以下 6 组字面量联合/表项在后端与 Web 端分别声明，改动任一端都必须同步另一端：

| 符号 | 后端单一真相源 | Web 端镜像位置 | 守卫测试 |
| --- | --- | --- | --- |
| `ProviderKind` | `packages/models/src/catalog.ts` (`PROVIDER_KINDS`) | `apps/web/src/api.ts` | `apps/daemon/src/web-types.test.ts` |
| `RoleId` | `packages/models/src/roles.ts` (`ROLE_IDS`) | `apps/web/src/api.ts` | `apps/daemon/src/web-types.test.ts` |
| `FeedIcon` | `packages/core/src/feed.ts` (`FEED_ICONS`) | `apps/web/src/api.ts` | `apps/daemon/src/web-types.test.ts` |
| `LocalApp` | `packages/core/src/access.ts` (`LOCAL_APPS`) | `apps/web/src/api.ts` + `apps/web/src/chatparts.tsx` | `apps/daemon/src/web-types.test.ts` |
| `ModelType` | `packages/models/src/discovery.ts` (`MODEL_TYPES`) | `apps/web/src/settings/hooks.ts` | `apps/daemon/src/web-types.test.ts` |
| `SETTINGS_TABS` | `packages/core/src/agents.ts` (`OpenLink` Zod 正则与 `.describe`) | `apps/web/src/route.ts` | `apps/daemon/src/harness.test.ts` |

> **注意**：`web-types.test.ts` 使用单行正则 `export type ${name} = ([^\n]+)` 解析 Web 侧联合类型，上述镜像 `export type` 声明必须保持**单行**。

---

## 3. Protocol 2.0（`/v1/*`）与 SSE 实时事件流边界

数据流链路：

```text
Engine / AgentRuntime → Bus (packages/agent-runtime/src/bus.ts)
  → EventMapper (apps/daemon/src/events.ts)
  → RBAC 过滤 eventAllowedForScopes (apps/daemon/src/v1-rbac.ts)
  → GET /v1/events streamSSE (apps/daemon/src/app.ts)
  → streamAuthedSSE (apps/web/src/connection.ts) / parseSSE (packages/client/src/index.ts)
  → useLiveEvents (apps/web/src/live.ts) → TanStack Query 缓存更新/失效
```

新增 `/v1/*` 路由或 SSE 事件时检查：
- [ ] **默认拒绝 RBAC**：`apps/daemon/src/v1-rbac.ts` 对未显式登记的路径默认要求 `admin`。若普通设备（`chat` / `approvals` / `tasks:read`）需访问，必须更新 `requiredScopeFor()` 与 `eventAllowedForScopes()` 并在 `apps/daemon/src/auth-service.test.ts` 补测试。
- [ ] **统一协议头与错误信封**：`/v1/*` 响应自动携带 `x-nuonuo-protocol: 2.0`，错误格式固定为 `{ error: { code, message } }`。
- [ ] **Token 与受保护资源边界**：长期令牌（`accessToken`/`refreshToken`）绝不拼进 URL Query；图片通过 Bearer `fetch` 转 `blob:`，PDF/下载/产物预览通过 `POST /v1/auth/resource-ticket`（30s 单路径 `nnrt_*`，需在 `v1-rbac.ts` 的 `allowsResourceTicket` 允许列表内）。
- [ ] **前向兼容**：客户端解析 SSE 时必须忽略未知事件类型，不抛错断流；服务端对 `POST` + `X-HTTP-Method-Override: PATCH` 做兼容映射（面向无原生 `PATCH` 的旧版客户端）。

---

## 4. 生成式卡片（Nuonuo Surface v1）与高危审批物理隔离

- 生成式卡片（`NuonuoSurface`，A2UI v1.0 线协议，14 种语义组件）流经：
  `packages/core/src/surface.ts`（校验/合成）→ `Engine.submitSurfaceAction()`（一次性原子冻结，重复提交返 `409`）→ `apps/daemon/src/app.ts`（`/v1/surfaces/*`）→ `packages/client/src/index.ts` & `apps/web/src/surface.tsx`。
- **不可突破的物理隔离**：
  - 高危审批（`/v1/approvals`，如花钱/破坏性操作/外部写入/凭据使用确认）**永远不走 `NuonuoSurface`**，固定由 `apps/web/src/tasks.tsx` 的 `ApprovalCardView` / `CredentialUseCard` 与 `packages/core/src/review.ts` 硬编码处理。
  - 账户与凭据输入卡片（`/v1/credential-requests/:id/{submit,cancel}`，`crq_*`）**永远不走 `NuonuoSurface`、普通聊天消息或 `/v1/tickets/:id/answer`**，固定由 `apps/web/src/tasks.tsx` 的 `CredentialRequestCard` 与 `packages/core/src/credentials.ts` 硬编码处理。
  - macOS 系统权限卡片（`meta.card.type === 'mac_permission'`）**永远不走 `NuonuoSurface`**（`legacyCardToSurface` 显式返回 `undefined`），固定由 `apps/web/src/chatparts.tsx` 的 `ChatCard` 渲染。

---

## 5. 数据库 Schema、迁移与事务后置副作用

- `packages/db/src/migrations.ts` 是磁盘表结构的唯一真相源，只允许在数组末尾追加新版本，**禁止修改已发布的迁移 SQL**；`packages/db/src/schema.ts` 必须与最新迁移保持一致。
- 跨状态写入与事件/队列触发必须包在 `store.atomic()` 内，并通过 `store.afterCommit(() => ...)` 延迟发出 `Bus` 事件、会话唤醒或 `Effects.kick()`，确保事务回滚时不触发任何副作用。

---

## 6. 前端双语 i18n 边界

- `apps/web/src` 所有面向用户的中文文案必须使用 `tx('中文...', arg0, ...)` 包裹，并在 `apps/web/src/i18n.en.ts` 添加对应英文翻译。
- 中英文字符串中的 `{0}`、`{1}` 占位符集合必须完全一致，提交前由 `apps/daemon/src/harness.test.ts` 的 `web i18n coverage` 自动校验。
