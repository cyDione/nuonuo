# `@nuonuo/desktop` 架构、安全与部署规范

## 1. 目录结构与薄客户端红线

- **严禁依赖任何 `@nuonuo/*` 包，严禁在 `extraResources` 中打包 `daemon` 或 Node.js 运行时**（均由 `apps/daemon/src/harness.test.ts` 强制校验）。
- 完整源码布局：
  - `apps/desktop/main.cjs` — 主进程：特权协议 `app://nuonuo`、主窗口 + 悬浮速问窗（`#/quick`）、单实例锁、`nuonuo://` 深链、托盘与全局快捷键、后台 `/v1/events` SSE 通知/角标与 `ipcMain`。
  - `apps/desktop/preload.cjs` — `contextBridge.exposeInMainWorld('nuonuoDesktop', ...)` 最小 IPC 桥。
  - `apps/desktop/lib/vault.cjs` — 多服务配置与加密 Refresh Token 存储（`createVault`）。
  - `apps/desktop/lib/deployer.cjs` — 按需一键本机/Docker 服务端部署（`detect`, `startLocal`, `startDocker`, `stopLocal`）。
  - `apps/desktop/signing/entitlements.mac.plist` — macOS 硬化运行时签名权限表。
  - `apps/desktop/lib/vault.test.ts` — 加密库与 macOS Keychain 守卫测试。

## 2. 静态包加载与 BrowserWindow 安全加固（`main.cjs`）

- `app://nuonuo` 注册为特权协议（`standard`, `secure`, `supportFetchAPI`, `corsEnabled`, `stream`）；按 `NUONUO_WEB_DIR` → `process.resourcesPath/web` → `../web/dist` 定位 `apps/web` 静态产物（开发期可用 `NUONUO_DEV_URL` 直连 Vite）。
- `protocol.handle('app', ...)` 必须先将路径解析至 `resolvedWebRoot` 并强校验 `candidate.startsWith(resolvedWebRoot + path.sep)` 防止目录穿越，缺失路径回退 `index.html`。
- 主窗与速问窗统一配置：`contextIsolation: true`、`sandbox: true`（`nodeIntegration` 保持默认 `false`）；`setWindowOpenHandler` 拒绝新开 Electron 窗并转发 `shell.openExternal`；`will-navigate` 阻断跨源跳转并转发外部浏览器；`reveal` IPC 先校验 `path.isAbsolute(target) && existsSync(target)`。

## 3. 加密多服务凭据库与 macOS Keychain 护栏（`lib/vault.cjs`, `main.cjs`）

- **明文 Refresh Token 绝不落盘**，采用双加密后端：
  - **macOS 默认（未设 `NUONUO_MAC_KEYCHAIN=1`）**：`main.cjs` 启用 `app.commandLine.appendSwitch('use-mock-keychain')` 并向 `createVault(vaultFile(), null)` 传 `null`，避免自签名重编译反复弹系统钥匙串密码框；改用 **AES-256-GCM**（每次随机 12B IV + 16B authTag）配合 `0o600` 权限的 32B `vault.key` 与原子 `.tmp` 替换写盘。
  - **Windows / Linux（或显式 `NUONUO_MAC_KEYCHAIN=1`）**：使用 Electron `safeStorage.encryptString/decryptString`（`enc: "safeStorage"`）。
- `apps/desktop/lib/vault.test.ts` 包含静态源码断言，**禁止在 `main.cjs` 中无条件把 `safeStorage` 传给 `createVault`**。
- 篡改密文/tag 必须静默返回 `undefined`；当 `safeStorage` 停用时跳过旧 `safeStorage` 记录，不唤醒 Keychain。

## 4. IPC 白名单、深链与一键部署（`preload.cjs`, `lib/deployer.cjs`）

- `preload.cjs` 严格收敛到最小接口面：`setBadge`、`quick`、事件白名单 `on('focus' | 'fullscreen' | 'pair-uri' | 'need-refresh')`、`prefs.{get,set}`、`reveal`、`pickFolder`、`vault.{list,save,getRefreshToken,setActive,remove,setActiveSession}`、`deploy.{detect,startLocal,startDocker,stopLocal,onLog}`。注意渲染层 `apps/web/src/shell.tsx` 需与 `preload.cjs` 保持接口同步。
- 主进程通过 `vault:active-session` 仅在内存中持有活跃 `accessToken` 订阅 `/v1/events` 驱动原生通知与角标，遇 401 发 `sa:need-refresh` 交由渲染层单飞刷新，不在主进程竞争刷新 `refreshToken`。
- `nuonuo://` 深链覆盖首次启动 `argv`、macOS `open-url` 与 Win/Linux `second-instance`，窗体未就绪时缓冲在 `pendingDeepLink` 直至 `did-finish-load`。
- `lib/deployer.cjs` 启动本机或 Docker 服务端后，利用共享 `<homeDir>/local-admin.key` 调 `POST /v1/auth/pair/codes` 签发一次性配对码并交由前端自动完成配对。
