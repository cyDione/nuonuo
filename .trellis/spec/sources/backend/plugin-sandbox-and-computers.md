# `@nuonuo/sources` 插件沙箱、安全安装与云电脑规范

## 1. `PluginManager` 边界与裁剪（`packages/sources/src/plugins.ts`）

- 清单探测直接读取 `package.json` 的 `nuonuo`（兼容旧 `super-assistant`）字段，**扫描阶段不执行任何插件代码**。
- **工具命名与审批强制隔离**：
  - 第三方插件/来源注册的所有工具名**必须以 `<id>_` 开头**，否则 `ownTools` 丢弃并告警。
  - 第三方声明的 `writes` 自动附加 `{ effect: 'write', thirdParty: true }`，始终经主人审批；插件技能安装后默认禁用。
- **Prompt 与上下文防滥用**：`inlineContext` 强制 `INLINE_CONTEXT_TIMEOUT = 1_500ms` 超时与 2,000 字符截断；`routerPrompt`/`workerPrompt` 强制 4,000 字符截断。

## 2. Node 权限沙箱（`plugin-sandbox.ts`, `plugin-runner.mjs`）

- 默认开启（除非显式 `NUONUO_PLUGIN_SANDBOX=off`）。按 Node 版本自动选用 `--permission`（>= 22.13）或 `--experimental-permission`（22.12）。
- 权限收口：`--allow-fs-read` 仅放行 runner/`channel.mjs`/`auth.mjs`/`zod`/插件目录，`--allow-fs-write` 仅放行插件目录；不授予子进程、Worker 线程或原生插件权限；环境变量经 `pluginEnv()` 白名单剥离所有服务端密钥。
- **IPC 与快照模型**：通过 JSON IPC（`ask`/`tell`/`call`/`answer`，默认 120s、启动 30s、唤醒/桌面 300s）通信；子进程在每次 RPC 应答前先刷新 `snapshot()`，使宿主的同步查询（`routerPrompt`/`workerTools`/`authorized` 等）始终最新；`console.*` 全部重定向为 IPC `tell('log')`（4,000 字符上限）。
- 插件自带 stdio MCP 服务器同样受限：只允许 `node <插件目录内脚本>` 且套用相同 `--permission` 标志。

## 3. 安全安装与沙箱窗口（`plugin-install.ts`, `plugin-deps.ts`, `plugin-window.ts`）

- `extractTarball()` 零外部依赖实现，硬卡控 50 MB 下载 / 200 MB 解压 / 5,000 文件上限，跳过符号链接与设备文件并阻断路径穿越。
- `installDependencies()` 纯 JS 解析安装 npm 依赖（最多 400 包），**绝不执行 `preinstall`/`install`/`postinstall` 生命周期脚本**，拒绝 `file:`/`git`/`github:`/`https:` 依赖声明。
- `plugin-window.ts` 通过 `WINDOW_HEADERS` 下发严格 CSP（`connect-src 'none'; sandbox allow-scripts allow-forms`，禁止 `allow-same-origin`），仅通过 `__nuonuo.js` `postMessage` 桥调用声明过的 `windowCalls`。

## 4. 云电脑共用层（`computer.ts`, `computer-browserd.ts`）

- `Computers` 统一管理唤醒探测缓存（`READY_FOR_MS = 60s`）、15 分钟 `keepAwake` 租约、容器内隔离 `nuonuo` Linux 账号（无 sudo）、X11 桌面与 100 MB 分片上传/下载。
- `computerExtension()` 在 `mode === 'auto'` 时用云端 `shell`/`job_status`/`job_stop` 接管 Worker 主工具，并将本地工具重命名为 `local_shell`；根据 `capabilities.desktop` 暴露桌面控制或部署内嵌 `browserd.mjs`（仅监听 `127.0.0.1:47831` + Token 文件认证 + 主人接管互斥锁 + 20m 空闲回收）。
