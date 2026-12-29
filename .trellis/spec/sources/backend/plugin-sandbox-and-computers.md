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

## 4. 云电脑共用层与远端浏览器/桌面接管隔离（`computer.ts`, `computer-browserd.ts`, `apps/daemon/src/app.ts`）

- `Computers` 统一管理唤醒探测缓存（`READY_FOR_MS = 60s`）、15 分钟 `keepAwake` 租约、容器内隔离 `nuonuo` Linux 账号（无 sudo）、X11 桌面与 100 MB 分片上传/下载；`setupVersionOf` 对 `BROWSERD_SOURCE`、`BROWSER_SH`、`SNAPSHOT_SCRIPT` 与 `capabilities` 计算哈希，源码更新时自动替换远端 `browserd.mjs` 并重启进程。
- `computerExtension()` 在 `mode === 'auto'` 时用云端 `shell`/`job_status`/`job_stop` 接管 Worker 主工具，并将本地工具重命名为 `local_shell`；根据 `capabilities.desktop` 暴露桌面控制或部署内嵌 `browserd.mjs`（仅监听 `127.0.0.1:47831` + Token 文件认证 + 主人接管互斥锁 + 20m 空闲回收）。
- **禁止模型工具入参透传特权位（服务端可信身份硬锁定）**：
  - 所有面向模型的 `computer_browser_*` 与 `computer_desktop_*` 工具在展开模型 `input` 后**必须显式覆盖 `owner: false`**（如 `{ ...input, ...t, op, owner: false }` 及 `{ owner: false }`），严禁模型通过工具参数注入 `owner: true` 或内部 `op: 'release'`；仅 Daemon 在核验 `c.get('principal')` 为可信 `admin` 后方可传 `owner: true`，且接管期绝不向普通 `tasks:read` 旁观请求放开云端页面或桌面画面读取（在 `await` 前后双重核验 `handoffEpochs`）。
- **双模式单调代数与跨网在途返回丢弃**：
  - **无桌面 `browserd` 模式（`computer-browserd.ts`）**：按 `'browser/tab'` 维护 `handoffs` 与单调代数 `epochs`（`addHandoff`/`removeHandoff` 均 `bumpEpoch`），全部 `!r.owner` 的读写/求值/截图/关闭操作经 `guarded(r, ...)` 在异步前后双重执行 `guardHandoff` + `checkHandoff(r, startEpoch)`，且 `ops.list` 对 `!r.owner` 隐藏被接管标签页的 `url`/`title`；跨网在途返回一旦跨越接管代数即被丢弃，不写本机 `screenshots/`、不进 `Blobs`。
  - **图形桌面模式（`computer.ts`）**：`Computers` 按 `computer.id` 维护整桌面锁 `desktopHandoffs` 与单调代数 `desktopEpochs`（`setDesktopHandoff` 进出均递增代数），`openDesktopBrowser`、`desktopBrowserStatus`、`closeDesktopBrowser`、`desktopScreenshot`、`desktopInput` 对 `!opts?.owner` 在远端 `execDesktop` 前后双重调用 `assertDesktopAllowed(c, startEpoch, opts?.owner)`，保护整台云桌面上全部可见目标。
- **远端 `browserd` 意外关闭保锁对称（`OBS-1`）**：
  - 对齐本机浏览器 `N3`：`computer-browserd.ts` 中 `page.on('close')` 与 `ctx.on('close')`（含启动异常回调）仅移除失效 `tabs`/`browsers` 句柄并调用 `bumpEpoch` / `advanceBrowserEpochs(name)` 作废在途请求，**保留 `handoffs` 中未交还的 `'browser/tab'` 锁**（空闲回收定时器对含活跃 `handoffs` 的浏览器亦不回收），仅在主人显式 `ops.release` 或 `ops.close({ owner: true })` 时才清除接管锁，防止远端 Chromium 崩溃后模型趁机重开受保护标签页。
- **云桌面 `goto` / `return` 整机键迁移与清理防双键残留（`B1` / `OBS-2`）**：
  - Daemon `app.ts` 对图形桌面云电脑按整机前缀 `cloud:${comp.id}:` 统一维护接管键：在 `/v1/browsers/input` 执行 `goto` 发生 `cloud:<id>:desktop:root -> cloud:<id>:desktop:browser` 切换（或多端并存注册了 `desktop:root` 与 `desktop:browser`）时，调用 `clearHandoffKeys(\`cloud:${comp.id}:\`)` 清理该机全部旧键并仅保留 `nextKey`（非桌面机 `desktop:root -> main:main` 同步向 `browserd` 下发 `op: 'handoff'` 并迁移键）；在 `/v1/browsers/return` 中，凭任一当前活跃桌面键交还成功后一次性清空 `cloud:${comp.id}:` 全部键并置 `setDesktopHandoff(comp, false)` 彻底解锁模型工具，而已退役旧键调用 `return` 则幂等空操作返回 `{ ok: true }`，绝不误释放活跃接管。

## Scenario: Cloud Browserd & Graphical Desktop Takeover Isolation, Crash Lock Symmetry & Whole-Desktop Key Cleanup

### 1. Scope / Trigger
- Trigger: 修改 `packages/sources/src/computer-browserd.ts`、`packages/sources/src/computer.ts` 的浏览器/图形桌面控制与工具封装，或修改 `apps/daemon/src/app.ts` 中云端 `/v1/computers/:id/*` 与 `/v1/browsers/*` 接管/输入/截图/交还逻辑时触发。

### 2. Signatures
- `setupVersionOf(c: Pick<BoundComputer, 'capabilities'>): string`
- `Computers.setDesktopHandoff(c: BoundComputer, active: boolean): void`、`Computers.hasDesktopHandoff(c: BoundComputer): boolean`、`Computers.desktopEpoch(c: BoundComputer): number`
- `Computers.openDesktopBrowser / desktopBrowserStatus / closeDesktopBrowser / desktopScreenshot / desktopInput(..., opts?: { owner?: boolean })`
- `browserd.mjs` RPC ops: `open | snapshot | click | type | press | scroll | back | evaluate | screenshot | handoff | release | input | list | close`（内部 `addHandoff`, `removeHandoff`, `advanceBrowserEpochs`, `guarded`）

### 3. Contracts
- 模型工具侧：`computer.ts` 中所有 `computers.browser(c(), { ...input, ...t, op, owner: false })` 与 `computers.desktop*(..., { owner: false })` 固定非特权身份，不受模型输入字段污染。
- `POST /v1/computers/:id/desktop`（`admin`）：当 `viewOnly !== true` 时强制校验 `computerDesktopHandedOff(computer)`，未接管禁止获取可交互桌面流 URL。
- `GET /v1/computers/:id/desktop/screenshot` & `GET /v1/browsers/screenshot?key=cloud:...`：非 `admin` 在接管期或 `await` 在途代数 `handoffEpochs` 变化时一律丢弃画面返回 `409`（`v1-rbac.ts` 中 `/v1/computers/*` 同时维持 `admin` 专属 `403` 基线）。
- `POST /v1/browsers/input`（`action.type === 'goto'`）：桌面机返回 `{ ok: true, url, title, key: "cloud:<id>:desktop:browser" }` 并退役同机其余桌面键；非桌面机 `desktop:root` 导航返回 `key: "cloud:<id>:main:main"` 并同步激活 `browserd` `main/main` 接管锁。

### 4. Validation & Error Matrix
- 接管期内或跨网 RPC 在途切换接管后 Worker 调用 `computer_browser_*` 或 `computer_desktop_*` → 抛出 `ComputerError('主人正在接管...')`，零本地截图落盘、零 `Blobs` 溢出写入、零 `image-data` 回传模型。
- 远端 `browserd` 标签页或 `BrowserContext` 意外关闭且未交还时 Worker 调 `snapshot` / `open` → 仍命中 `handoffs.has('browser/tab')` 拒绝访问。
- 未接管时调用 `POST /v1/computers/:id/desktop`（`{ viewOnly: false }`）或 `POST /v1/browsers/input` → HTTP `409 code: 'conflict'`。
- 云桌面 `desktopControl('handback')` 或 `browserd` `release` 失败 → 返回 HTTP `409`，保留 `handoffKeys` 与 `desktopHandoffs` 保护态不降级。

### 5. Good/Base/Bad Cases
- Good: 主人从云桌面 `cloud:box:desktop:root` 接管后在地址栏 `goto` 打开网页（迁移至 `cloud:box:desktop:browser`），前端用新键调 `/v1/browsers/return` 后整机桌面锁彻底清空，Worker `computer_desktop_screenshot` 立即恢复可用。
- Base: 多端曾同时对同一云桌面登记 `desktop:root` 与 `desktop:browser`，交还当前活跃键后 `clearHandoffKeys('cloud:box:')` 一次性清零，无残留死锁；迟到的已退役旧键重放 `return` 空操作返回 `200` 而不破坏新一轮接管。
- Bad: 在 `computer.ts` 写成 `{ owner: false, ...input }` 让模型传入 `{ owner: true }` 覆盖特权标记；或在 `browserd.mjs` `ctx.on('close')` 中调用 `clearBrowserHandoffs(name)` 导致远端浏览器崩溃后锁丢失。

### 6. Tests Required
- `packages/sources/src/computer.test.ts`：断言 `browserd` 与图形桌面双模式下接管期拦截、跨网在途返回丢弃（零写盘、零进 `Blobs`）、模型伪造 `owner: true`/`op` 无效、`browserd` 页面与上下文意外崩溃保锁（`OBS-1`）、服务端 `owner: true` 正常操作。
- `apps/daemon/src/app.test.ts`：断言 `desktop:root -> goto -> return` 键迁移后彻底解锁模型工具（`B1`）、同桌面并存双键统一清理与旧键空操作（`OBS-2`）、未接管 `viewOnly: false` 返回 `409`、云端旁观截图在途代数复验返回 `409`。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：先写 owner: false 后展开模型 input，允许模型伪造 owner: true 越权读屏；或远端崩溃时清掉未交还锁
await computers.browser(c(), { owner: false, op, ...t, ...input })
ctx.on('close', () => { browsers.delete(name); clearBrowserHandoffs(name) })

// 错误 2：云桌面 goto 切到新键后未清理同机残留 desktop:root 键，导致按新键 return 后桌面永久锁死
addHandoffKey(nextKey)
```
#### Correct
```ts
// 正确 1：最后显式锁定 op 与 owner: false；远端 browserd 意外关闭仅推进代数 advanceBrowserEpochs 保留未交还锁
await computers.browser(c(), { ...input, ...t, op, owner: false })
ctx.on('close', () => { if (browsers.get(name) === b) { browsers.delete(name); advanceBrowserEpochs(name) } })

// 正确 2：整桌面锁迁移与释放统一清理 cloud:<id>: 前缀下全部键，杜绝双键残留
clearHandoffKeys(`cloud:${comp.id}:`)
addHandoffKey(nextKey)
```
