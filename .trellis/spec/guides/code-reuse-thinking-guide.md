# Nuonuo 代码复用指南

> 新建辅助函数、协议封装、错误处理或状态管理前，先确认项目内是否已有标准原语，避免同一概念在不同包内出现多套实现。

---

## 已有共享原语索引

| 能力领域 | 标准实现位置 | 说明与用法 |
| --- | --- | --- |
| 统一前缀 ID 生成 | `packages/db/src/ids.ts` (`newId(prefix)`) | 统一 `${prefix}_${12位字母数字}`（如 `prv_`、`tkt_`、`msg_`、`srf_`），禁止手写 `Math.random()` 或各处拼 UUID |
| JSON KV 持久化 | `packages/db/src/kv.ts` (`kvGet`, `kvSet`) | 轻量配置/游标/状态存取，`null`/`undefined` 自动删除 |
| 事务与提交后回调 | `packages/db/src/database.ts` (`store.atomic`, `store.afterCommit`) | 嵌套 savepoint 事务 + 提交成功后才触发副作用 |
| 持久化重试/防抖队列 | `packages/db/src/effects.ts` (`Effects`, `Later`) | 替代手写 `setTimeout` 重试；支持防抖、指数退避、CAS 防覆盖 |
| 密钥环境变量判定 | `packages/models/src/env.ts` (`isSecretEnvName`) | 唯一密钥变量名正则清单，`agent-runtime/src/env.ts` 直接复用 |
| 错误可读格式化 | `packages/models/src/hub.ts` (`describeError`) | 统一提取 `APICallError` 状态码、响应体截断与通用 `Error` 文案 |
| 容错结构化 JSON 输出 | `packages/core/src/structured.ts` (`generateStructured`) | 自动注入格式说明、剥离 `<think>`、提取候选 JSON 并在 `response_format` 被拒时降级重试 |
| 生成式卡片校验与求值 | `packages/core/src/surface.ts` (`validateSurface`, `createSurface`, `evaluateSurfaceExpr`, `evaluateSurfaceText`) | 后端统一真相源，禁止在其它后端模块手写卡片 JSON 拼装或 `eval` |
| 聊天渠道公共壳 | `packages/sources/src/channel.mjs` (`makeDefineChannel`, `splitText`, `plainText`, `runSocket`) | 零导入纯 JS，内置 allowlist、`/new`、分段、审批按钮/文本回复、重连退避；新聊天渠道必须基于 `defineChannel` |
| 渠道 OAuth / 租户 Token | `packages/sources/src/auth.mjs` (`oauth`, `appToken`) | 内置 PKCE/Device Flow、防并发单飞 `appToken` 刷新与密钥库持久化 |
| Agent 测试脚本化模型 | `packages/agent-runtime/src/testing.ts` (`streamOf`, `generateOf`, `lastUserText`, `systemText`) | 跨包单测通过 `@nuonuo/agent-runtime/src/testing` 复用 |
| Web 鉴权请求与 SSE | `apps/web/src/connection.ts` (`authedFetch`, `streamAuthedSSE`, `signedResourceUrl`, `useAuthedBlobUrl`) | 统一处理 Bearer 注入、跨标签单飞刷新、401 重试与资源票据；禁止散落裸 `fetch` |
| Web 轻量客户端 Store | React 19 `useSyncExternalStore`（参考 `connection.ts`、`live.ts`、`prefs.ts`、`shell.tsx`） | 服务端数据用 TanStack Query，纯客户端状态用模块级变量 + `useSyncExternalStore`，不引入 Redux/Zustand |
| Web 设置页表单组件 | `apps/web/src/settings/kit.tsx` + `apps/web/src/settings/hooks.ts` | 新增设置页签直接复用 `Page`/`Section`/`Row`/`Toggle`/`SaveBar` 等套件 |

---

## 复用决策原则

1. **先搜后写**：准备写新 helper 前，用 `rg` 检查对应基础层（`db` / `models` / `agent-runtime` / `core` / `sources` / `apps/web/src/ui.tsx`）是否已有实现。
2. **协议解码归单一拥有者**：
   - SSE 帧解析仅归 `packages/client/src/index.ts` (`parseSSE`) 与 `apps/web/src/connection.ts` (`streamAuthedSSE`)，不在业务组件里手切文本流。
   - HTTP JSON 校验在 `apps/daemon/src/app.ts` 统一走 `body(c, schema)` / `auth-routes.ts` 走 `parseJson(c, schema)`。
3. **内置插件必须自举 SDK**：`packages/plugins` 中的内置插件运行时只能依赖 `@nuonuo/plugin-sdk`（与第三方插件共享完全相同的契约），如果某个能力需要被内置渠道使用，应先下沉到 `packages/sources` 并经 `packages/plugin-sdk` 暴露，而不是让 `packages/plugins` 绕过 SDK 直接依赖底层内部包。
4. **避免过度抽象**：仅出现 1-2 次且语义可能分化的局部逻辑保持内联；仅当相同模式在 3 处以上出现或承载安全/协议契约（如脱敏、鉴权、路径防护）时才抽为共享原语。

---

## 批量修改后检查

- [ ] 用 `rg` 确认旧常量/旧路径/旧字段没有遗漏（特别注意测试文件与 `docs/` 中可能过时的示例）。
- [ ] 确认未把服务端类型复制到多个前端文件——Web 端镜像类型统一收口在 `apps/web/src/api.ts`（及 `settings/hooks.ts` 的 `ModelType`、`route.ts` 的 `SETTINGS_TABS`）。
- [ ] 运行 `pnpm check` 验证类型、测试与构建全部通过。
