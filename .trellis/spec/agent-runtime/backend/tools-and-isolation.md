# `@nuonuo/agent-runtime` 工具安全与环境隔离规范

## 1. Worker 环境变量净化（`packages/agent-runtime/src/env.ts`）

- 所有 Worker 执行的命令都必须通过 `workerEnv(extra, base)` 构造环境：
  - 基于 `@nuonuo/models` 的 `isSecretEnvName()` 过滤宿主机 `process.env` 中的所有 API Key、Token、Secret、Password、Private Key 等敏感变量。
  - 注入 `NUONUO_WORKER: '1'` 标识。
- **严禁将 `process.env` 原样传给 Worker `shell` 或第三方子进程**（验证见 `runtime.test.ts`）。

## 2. 文件系统边界与符号链接防护（`packages/agent-runtime/src/tools/fs.ts`）

- 路径解析必须走 `resolveInside()` / `resolvePath()`：对尚不存在的目标文件，沿目录树向上找到**最深已存在的祖先目录执行 `realpathSync`**，再拼接剩余相对段并校验位于允许根目录之内，防止通过软链接越界读写工作区外文件（验证见 `runtime.test.ts`）。
- 结合 `FsAccess` 回调尊重主机目录授权策略（只读 / 读写 / 永不访问）。

## 3. Shell 与后台进程安全（`tools/shell.ts`, `jobs.ts`）

- **命令基名拦截**：`firstWords()` 穿透 `env`、`command`、`nohup`、`exec`、`time`、`nice` 以及 `VAR=1` 前缀提取真实可执行命令，配合 `gate`（审批门）与 `wrap`（Docker 沙箱包装）执行。
- **进程组清理与重启 PID 验真**：
  - 子进程以独立进程组启动，停止时调用 `killGroup()` 终止整棵进程树。
  - 崩溃恢复（`Jobs.recover`）时在 Linux 通过启动时间 + `/proc/<pid>/environ` 中的 `NUONUO_JOB=<id>` 标记验真后才允许操作或清理遗留 PID，避免 PID 复用误杀无关进程。

## 4. 浏览器接管互斥与单调代数在途隔离（`packages/agent-runtime/src/browser.ts`, `apps/daemon/src/app.ts`）

- `BrowserManager` 维护单一持久化 Chromium Profile，每张 `ticketId` 独立页面，通过 `SNAPSHOT_SCRIPT` 为可见交互节点标注 `data-sa-ref="e1..e200"`，并保留最近 30 步 JPEG 环形截图缓冲（`stepLog`）。
- **单调代数与前/后置双端拦截**：
  - `BrowserManager.handoffs`（`HandoffSet`）为每个 `ticketId` 维护活跃集合与单调递增代数 `handoffEpoch(ticketId)`（进入接管 `add` 与退出接管 `delete` 均递增代数）。
  - 全部面向模型的 `browser_*` 工具（`browser_open`、`browser_snapshot`、`browser_click`、`browser_type`、`browser_screenshot`）在执行前校验 `!handoffs.has(ticketId)` 并快照起始 `epoch`，在每步异步 `await`（导航、读 DOM、点击/输入、`guardedScreenshot`、`record`）前后调用 `assertNoHandoff(ticketId, epoch)` 二次核验。一旦在途期间发生过接管，**立即抛错丢弃在途返回值，不写入工作目录 `screenshots/`、不写入 `Blobs`、不写入 `stepLog`**；未接管的其他 `ticketId` 标签页不受影响。
- **页面/上下文意外关闭保锁（`N3`）**：
  - 当底层 Playwright `Page`（`page.on('close')`、`listPages` 发现 `page.isClosed()`）或 `BrowserContext`（`onContextClosed`）意外崩溃关闭时，仅调用 `handoffs.advance(id)` 推进代数以作废在途调用，**绝不静默清空 `this.handoffs` 中尚未交还的接管锁**（遵循控制权不明时默认禁止模型重开或访问），仅在主人显式 `POST /v1/browsers/return` 或 `closePage(ticketId)` 时释放。
- **服务端可信身份与旁观读取在途门禁（`apps/daemon/src/app.ts`）**：
  - 调用方身份完全由服务端 RBAC 可信上下文 `c.get('principal')`（`isAdminOf(c)`）与服务端 `handoffKeys` / `handoffEpochs` 判定，严禁信任请求入参；只读预览查询绝不写或清接管锁；`POST /v1/browsers/input` 未处于接管态一律返回 `409 conflict`，成功交还通过 `store.afterCommit()` 唤醒原工单至多一次。
  - **接管期不向普通 `tasks:read` 放开画面读取（`N2`）**：目标处于接管期时，非 `admin` 旁观设备访问 `GET /v1/browser/:ticket/{screenshot,state,steps/:n}` 或 `GET /v1/browsers/screenshot` 一律拒绝（`409`），且异步截图/状态接口在 `await` 前后（含异常分支）双重校验 `requireObserverAllowed` 与 `assertObserverUnchanged`（比对 `handoffEpochs`），杜绝接管在途开启时向旁观者漏出跨界帧。
- **密码框快照脱敏与宿主 `fillCredential` 二次核验（`packages/agent-runtime/src/browser.ts`）**：
  - `SNAPSHOT_SCRIPT` 扫描 DOM 时对 `input[type="password"]`（`getAttribute('type')?.toLowerCase() === 'password'`）**严禁读取或拼接 `el.value`**，非空仅标记 `[已填写]`（空值仅回退 `aria-label` / `placeholder` / `name`），杜绝页面已填密码经 `browser_snapshot` 流入 `Blobs` 或模型上下文。
  - `BrowserManager.fillCredential(ticketId, { allowedHosts, usernameRef?, account?, passwordRef, secret, submitRef?, restricted? })` 在每步异步 `await` 前后双重校验 `assertNoHandoff(ticketId, epoch)`，通过 `assertCredentialPageUrl(page.url(), allowedHosts, restricted)` 强制要求 `https:`（或非 `restricted` 时显式绑定的 `localhost`/`127.0.0.1`）且 `hostname` 精确命中 `allowedHosts`；定位 `passwordRef` 必须为可见 `<input type="password">`，**在填写用户名之后、填写密码之前必须再次重验 `page.url()` 域名与 `passwordRef` 的 `type="password"` 属性未被页面脚本动态篡改**；捕获 Playwright 填表异常时必须先将 `secret` 脱敏擦除再向外抛错，`stepLog` 仅记录脱敏动作名（如 `fill_credential <host>`）。

## Scenario: Local Browser Takeover Epoch Isolation, Crash Lock Retention & Observer Guard

### 1. Scope / Trigger
- Trigger: 修改 `packages/agent-runtime/src/browser.ts` 的 `BrowserManager` / `browser_*` 工具，或修改 `apps/daemon/src/app.ts` 中 `/v1/browser/:ticket/*` 与 `/v1/browsers/*` 预览/接管/输入/交还路由时触发。

### 2. Signatures
- `BrowserManager.handoffs: HandoffSet`（`add(id)`, `delete(id)`, `advance(id)`, `epochOf(id): number`）
- `BrowserManager.handoffEpoch(ticketId: string): number`
- `BrowserManager.record(ticketId: string, action: string, epoch?: number): Promise<void>`
- `BrowserManager.closePage(ticketId: string): Promise<void>`
- Daemon `app.ts`: `requireObserverAllowed(c: Context<AuthEnv>, handedOff: boolean): void` & `assertObserverUnchanged(c: Context<AuthEnv>, beforeEpoch: number, epochKey: string, handedOff: () => boolean): void`

### 3. Contracts
- `GET /v1/browser/:ticket/{screenshot,state,steps/:n}` & `GET /v1/browsers/screenshot`：只读预览零锁副作用；未接管时 `tasks:read` 可读（`/v1/browsers/screenshot` 按 RBAC 要求 `admin` 或受控路由策略），接管期间仅 `isAdminOf(c)` 可读，普通 `tasks:read` 返回 HTTP `409`。
- `POST /v1/browsers/handoff`（`admin`）：幂等置入 `rt.browser.handoffs` 与 `handoffKeys` 并推进 `handoffEpochs`。
- `POST /v1/browsers/input`（`admin`）：强制要求服务端已记录该目标激活接管态。
- `POST /v1/browsers/return`（`admin`）：释放 `rt.browser.handoffs` 与 `handoffKeys` 并推进 `handoffEpochs`，仅在状态由已接管翻转为已交还时经 `afterCommit` 唤醒等待工单一次。

### 4. Validation & Error Matrix
- 接管期内或在途跨越接管代数时 Worker 调用任一 `browser_*` 工具 → 抛出 `Error('主人正在操作这个页面，等交还后再继续')`，零文本/截图落盘或进 `Blobs`/`stepLog`。
- 页面或 `BrowserContext` 意外关闭且主人尚未交还时 Worker 调用 `browser_open` 等试图重开新页 → `handoffs.has(ticketId)` 仍为 `true`，继续拦截。
- 未接管或接管失败时调用 `POST /v1/browsers/input` → HTTP `409 code: 'conflict'`。
- 普通 `tasks:read`（非 `admin`）在目标接管期或 `await screenshot/state` 在途进入接管（或快速接管再交还推进 `handoffEpochs`）时请求画面/状态 → 丢弃结果并返回 HTTP `409 code: 'conflict'`。

### 5. Good/Base/Bad Cases
- Good: Worker 发起 `browser_screenshot` 尚未返回时主人点击「接管」，`guardedScreenshot` 返回后检出 `epoch` 已推进，拒绝写 `screenshots/*.png` 并抛错；另一未接管工单的标签页照常截图。
- Base: 本机 Chromium 进程在主人接管输入中途意外崩溃退出，`onContextClosed` 仅推进 `epoch` 而保留 `handoffs` 锁，模型无法趁崩溃静默重开页面，主人可重新接管或显式交还。
- Bad: 仅在 `browser_open` 入口做一次前置 `if (handoffs.has(id))` 检查而不在 `await` 后复验 `epoch`；或在旁观截图路由 `await rt.browser.screenshot()` 返回后不复验 `handoffEpochs` 直接回传字节流。

### 6. Tests Required
- `packages/agent-runtime/src/browser.test.ts`：断言预览零锁变更、接管期全 `browser_*` 工具拦截、在途 `snapshot`/`screenshot` 返回丢弃（零 `Blobs`、`stepLog`、`screenshots/` 写入）、跨工单标签页互不干扰、意外关闭 `page`/`context` 保锁不放开模型访问。
- `apps/daemon/src/app.test.ts`：断言未接管 `/v1/browsers/input` 返回 `409`、非 `admin` `tasks:read` 在接管期及 `await` 在途切换接管时读取截图/状态返回 `409` 且零画面流出、并发连点 `handoff`/`return` 幂等且仅唤醒工单一次。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：仅做前置检查且在 context 意外关闭时静默清空 handoffs 锁
context.on('close', () => { this.pages.clear(); this.handoffs.clear() })
const png = await (await this.page(ticketId)).screenshot()
writeFileSync(file, png) // 在途发生接管时把主人正在输入的画面写盘回流

// 错误 2：旁观路由仅在 await 前检查接管态，漏掉在途接管切换后的二次代数校验
requireObserverAllowed(c, localHandedOff(ticket.id))
const png = await rt.browser.screenshot(ticket.id)
return c.body(new Uint8Array(png), 200)
```
#### Correct
```ts
// 正确 1：context/page 意外关闭仅 advance 代数保锁；工具在 await 前后双重校验 assertNoHandoff
context.on('close', () => { for (const id of new Set([...this.pages.keys(), ...this.handoffs])) this.handoffs.advance(id); this.pages.clear() })
const epoch = this.handoffEpoch(ticketId)
const buf = await this.guardedScreenshot(ticketId, { fullPage: Boolean(full_page) }, epoch)
this.assertNoHandoff(ticketId, epoch)
writeFileSync(file, buf)

// 正确 2：旁观路由在 await 前后（含异常分支）双重校验 handoffEpochs
const beforeEpoch = handoffEpochOf(epochKey)
requireObserverAllowed(c, localHandedOff(ticket.id))
const png = await rt.browser.screenshot(ticket.id)
assertObserverUnchanged(c, beforeEpoch, epochKey, () => localHandedOff(ticket.id))
return c.body(new Uint8Array(png), 200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
```

## 5. MCP 客户端隔离与加密掩码槽位（`packages/agent-runtime/src/mcp.ts`, `apps/daemon/src/mcp-secrets.ts`）

- `stdio` MCP 子进程仅注入 SDK 最小默认环境 `getDefaultEnvironment()` + 配置中显式声明的 `${VAR}` 解析结果，**绝不继承守护进程的 `OPENAI_API_KEY` 等密钥**（验证见 `mcp.test.ts`）。
- 工具名统一映射为 `mcp_<server>_<tool>`（截断至 64 字符），按 `roles` 过滤，且当 `config.review === true` 时必须经过 `gate` 审核，输出经 `Blobs` 溢出保护。
- **敏感 `env` / `headers` 掩码解析与连接身份摘要**：
  - `isSecretMcpKey(slot, key, value?)` 判定敏感环境变量（复用 `@nuonuo/models` 的 `isSecretEnvName`）与敏感 HTTP 请求头（`Authorization`、`Proxy-Authorization`、`Cookie`、`Set-Cookie`、`X-API-Key`、`API-Key` 及含 `token|secret|key|password|credential|auth` 的键名）。
  - 持久化配置中敏感值仅存 `MCP_SECRET_MASK = '••••••'`（纯 `${ENV_VAR}` 占位符除外）；`McpManager` 连接时通过 `options.resolveSecret('mcp:<server>:<env|header>:<key>')` 从 `SecretStore` 取回真实密钥，**且不对取回的密钥内容执行 `${ENV}` 二次展开**；`keyOf(config)` 将已解析掩码密钥的 `sha256` 摘要拼入连接键，确保密钥轮换后 `mcp.sync()` 自动断开旧连接并重连，同时不在状态或日志中暴露明文。
  - **HTTP 掩码请求头完整 `origin` 锁定**：修改 HTTP MCP 配置并保留 `••••••` 掩码敏感头时，服务端（`saveMcpServers`）强制校验旧/新配置均为 `transport === 'http'` 且 `new URL(url).origin`（协议 + 主机 + 端口）完全一致，阻断 `https -> http` 降级、跨端口、跨域名、`stdio -> http` 或非法/缺失 URL 复用旧认证头。
  - **`McpManager.credentialField(serverName, slot, key)` 白名单**：仅当实时 `config()` 存在同名服务、`transport` 与 `slot` 严格对应（`stdio -> env`、`http -> header`）、对应字典已声明该 `key`（`Object.hasOwn`）且 `isSecretMcpKey(slot, key)` 为真时才允许作为凭据输入卡目标（验证见 `mcp.test.ts`）。
