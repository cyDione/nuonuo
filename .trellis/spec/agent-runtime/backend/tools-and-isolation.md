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

## 4. 浏览器接管互斥（`packages/agent-runtime/src/browser.ts`）

- `BrowserManager` 维护单一持久化 Chromium Profile，每张 `ticketId` 独立页面，通过 `SNAPSHOT_SCRIPT` 为可见交互节点标注 `data-sa-ref="e1..e200"`，并保留最近 30 步 JPEG 环形截图缓冲（`stepLog`）。
- **主人接管互斥**：当主人接管页面（`handoffs.has(ticketId)`）期间，`guard()` 强制阻塞所有 Agent 侧 `browser_*` 操作，直至主人交还。

## 5. MCP 客户端隔离（`packages/agent-runtime/src/mcp.ts`）

- `stdio` MCP 子进程仅注入 SDK 最小默认环境 `getDefaultEnvironment()` + 配置中显式声明的 `${VAR}` 解析结果，**绝不继承守护进程的 `OPENAI_API_KEY` 等密钥**（验证见 `mcp.test.ts`）。
- 工具名统一映射为 `mcp_<server>_<tool>`（截断至 64 字符），按 `roles` 过滤，且当 `config.review === true` 时必须经过 `gate` 审核，输出经 `Blobs` 溢出保护。
