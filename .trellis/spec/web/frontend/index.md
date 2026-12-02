# `@nuonuo/web` 开发规范

> React 19 + Vite 8 + Tailwind CSS 4 解耦前端（`apps/web`，零 `@nuonuo/*` 依赖）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `apps/web` 前必读：
1. [目录结构](./directory-structure.md) — `src/` 与 `src/settings/` 模块布局、零 `@nuonuo/*` 红线与 Vite 相对路径构建
2. [网络、认证与 SSE 规范](./network-and-auth.md) — `connection.ts` 跨标签单飞刷新、`api.ts` `/v1/*`、`streamAuthedSSE` 与 `AuthedMedia`
3. [状态管理与路由规范](./state-and-routing.md) — TanStack Query v5 + 轻量 `useSyncExternalStore`、`route.ts` Hash 路由与 `prefs.ts`
4. [组件、生成式卡片与安全隔离](./component-and-surface.md) — `surface.tsx` 14 组件、高危审批/`mac_permission` 物理隔离、iframe 沙箱与 `.settings-static`
5. [类型同步与双语 i18n 规范](./type-safety-and-i18n.md) — 6 个跨端单行镜像联合类型、`tx(...)` 与 `i18n.en.ts` 守卫
6. [质量与测试规范](./quality-guidelines.md) — Node 环境 Vitest 纯逻辑/多标签并发模拟测试与禁用清单
7. 共享指南：[跨层思维指南](../../guides/cross-layer-thinking-guide.md)

---

## 模块定位

- **包名**：`@nuonuo/web`（`apps/web`，供 `--web` 模式与 Electron `apps/desktop` 复用同一份静态产物）
- **验证命令**：`pnpm test apps/web/src/ apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts` 与 `pnpm check`
