# `@nuonuo/client` 开发规范

> 统一公开协议 `/v1/*`（Protocol 2.0）的零依赖同构 TypeScript SDK（`packages/client`）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `packages/client` 前必读：
1. [SDK 实现与协议规范](./client-guidelines.md) — 零依赖同构约束、`PROTOCOL_VERSION = '2.0'`、单飞刷新、`parseSSE` 前向兼容、幂等与集成测试
2. 服务端协议对照：[daemon 认证与 RBAC](../../daemon/backend/auth-and-rbac.md)、[daemon HTTP/SSE 规范](../../daemon/backend/http-sse-and-errors.md)

---

## 模块定位

- **包名**：`@nuonuo/client`（`packages/client`，**零外部依赖、零 `@nuonuo/*` 内部依赖**）
- **验证命令**：`pnpm test apps/daemon/src/clients.test.ts` 与 `pnpm check`
