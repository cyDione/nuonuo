# `@nuonuo/desktop` 质量、打包与测试规范

## 打包与分阶段构建

1. 须先执行根 `pnpm build` 生成 `apps/web/dist/index.html`。
2. `pnpm --filter @nuonuo/desktop stage` 运行 `scripts/stage-desktop.mjs`，将 `apps/web/dist` 复制至 `apps/desktop/.stage/web`、`assets/icon.png` 复制至 `apps/desktop/build/icon.png`。
3. `dist:mac` / `dist:win` / `dist:linux` 由 `electron-builder` 将 `.stage/web` 打包为 `extraResources` 的 `web` 目录，并通过 `!lib/**/*.test.ts` 排除测试文件。

## 测试与架构守卫

- **`apps/desktop/lib/vault.test.ts`**：覆盖 `safeStorage` 后端、AES-256-GCM + `0o600` `vault.key` + IV 唯一性 + 重启重载、密文篡改拒绝与旧记录安全跳过，以及 `main.cjs` macOS Keychain 静态防回归断言。
- **`apps/daemon/src/harness.test.ts`**：守卫零 `@nuonuo/*` 依赖与 `extraResources` 不含 `daemon`/`node`。

## 禁止事项

- 禁止在 `apps/desktop` 引入任何 `@nuonuo/*` 依赖或将服务端/Node 打包进安装包。
- 禁止在 `BrowserWindow` 中关闭 `contextIsolation` / `sandbox` 或开启 `nodeIntegration`。
- 禁止向渲染进程暴露裸 `ipcRenderer`、未过滤的事件通道或任意本地文件执行能力。
- 禁止在 `main.cjs` 中绕过 `use-mock-keychain` 默认策略直接写死 `createVault(vaultFile(), safeStorage)`。
- 禁止在主进程直接携带 `refreshToken` 调用 `/v1/auth/refresh`（刷新统一归渲染层 `connection.ts` 单飞协调）。
- 禁止提交签名证书、私钥或临时构建目录（`.stage/`、`build/` 已在根 `.gitignore` 忽略）。
