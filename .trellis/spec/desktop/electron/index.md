# `@nuonuo/desktop` 开发规范

> 轻量 Electron 纯客户端（`apps/desktop`，零 `@nuonuo/*` 依赖，不打包 daemon 与 Node.js）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `apps/desktop` 前必读：
1. [架构、安全与部署规范](./architecture-and-security.md) — 薄客户端红线、`app://nuonuo` 协议、BrowserWindow 隔离、`lib/vault.cjs` AES-256-GCM 与 macOS Keychain 护栏、`preload.cjs` IPC、`nuonuo://` 深链与 `lib/deployer.cjs`
2. [质量、打包与测试规范](./quality-guidelines.md) — `stage-desktop.mjs`、`vault.test.ts` + `harness.test.ts` 守卫与禁用清单
3. 共享指南：[跨层思维指南](../../guides/cross-layer-thinking-guide.md)

---

## 模块定位

- **包名**：`@nuonuo/desktop`（`apps/desktop`，运行时 CommonJS `.cjs`，无 `tsconfig.json`）
- **验证命令**：`pnpm test apps/desktop/lib/vault.test.ts apps/daemon/src/harness.test.ts` 与 `pnpm check`
