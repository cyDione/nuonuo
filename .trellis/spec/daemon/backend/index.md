# `@nuonuo/daemon` 开发规范

> 独立服务端：统一 `/v1/*` Protocol 2.0 HTTP API、RBAC 认证内核、SSE 事件广播、CLI 与按需 `--web` 静态托管（`apps/daemon`）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `apps/daemon` 前必读：
1. [目录结构与构建](./directory-structure.md) — 25 个模块布局、Composition Root `runtime.ts`、`tsdown.config.ts` 与 Headless 默认模式
2. [认证内核与默认拒绝 RBAC](./auth-and-rbac.md) — CORS/Cookie 隔离、配对/密码/Passkey、轮换刷新与重放检测、资源票据、IP 防伪造、`v1-rbac.ts` 矩阵
3. [HTTP、SSE、错误处理与日志](./http-sse-and-errors.md) — `app.ts` 路由、PATCH 降级、`EventMapper` + `/v1/events`、统一错误信封、Zod 校验与日志脱敏
4. [质量、架构护栏与测试规范](./quality-guidelines.md) — `harness.test.ts` 5 大守卫、`web-types.test.ts`、零端口测试与验证命令
5. 共享指南：[跨层思维指南](../../guides/cross-layer-thinking-guide.md)

---

## 模块定位

- **包名**：`@nuonuo/daemon`（`apps/daemon`，CLI 入口 `nuonuo` → `./dist/cli.mjs`）
- **验证命令**：`pnpm test apps/daemon/src/`、`pnpm check`
