# `@nuonuo/agent-runtime` 目录结构

## 源码布局（`packages/agent-runtime/src/`）

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `index.ts` | 包主入口 | 重新导出全部运行时与工具模块（不含 `testing.ts`） |
| `runtime.ts` | 无状态会话调度器：事件流、收件箱、并发槽位、重试、超时、压缩、恢复 | `AgentRuntime`, `AgentDefinition`, `SessionRecord`, `InboxItem`, `StepEndInfo`, `TurnEndInfo`, `StepTimeoutError`, `DEFAULT_COMPACT_AT`, `today` |
| `bus.ts` | 进程内事件总线（`EventEmitter`, `maxListeners = 100`） | `Bus`, `BusEvent`, `SessionState`, `StreamPart` |
| `blobs.ts` | 大输出 Inline & Spill 存储（`SPILL_CHARS = 12_000`, `PAGE_CHARS = 10_000`） | `Blobs`, `SPILL_CHARS`, `PAGE_CHARS` |
| `jobs.ts` | 前台转后台 Shell 进程管理器与重启恢复 | `Jobs`, `JobResult`, `shellFor`, `killGroup`, `stillOurs` |
| `env.ts` | Worker 子进程环境变量脱敏构造 | `workerEnv(extra, base)` |
| `browser.ts` | Playwright 持久化 Chromium 上下文、DOM 标注快照、主人接管互斥 | `BrowserManager`, `findBrowser`, `SNAPSHOT_SCRIPT`, `BrowserInputAction` |
| `mcp.ts` | MCP 客户端管理器（`stdio` 与 `StreamableHTTP`） | `McpManager`, `McpServerConfig`, `McpStatus`, `mcpToolName` |
| `tools/fs.ts` | 严格工作区隔离的文件工具（含符号链接防护与视觉降级） | `fsTools`, `resolveInside`, `resolvePath`, `FsAccess` |
| `tools/shell.ts` | 基于 `Jobs` 的 Shell 工具组（命令基名拦截、审批门、沙箱包装） | `shellTools`, `ShellOptions` |
| `tools/web.ts` | HTTP/HTTPS 网页抓取（30s 超时、HTML 转纯文本、Blob 溢出） | `webTools`, `htmlToText` |
| `tools/recall.ts` | 链式召回工具（`blob_*` 及上层注册前缀） | `recallTool` |
| `testing.ts` | 跨包共享测试工具（`exports['./src/testing']`） | `Scripted`, `streamOf`, `generateOf`, `userTexts`, `lastUserText`, `systemText` |
| `testing-mcp-server.mjs` | `mcp.test.ts` 使用的极简 stdio MCP 夹具 | — |

## 测试文件

- `runtime.test.ts`、`reliability.test.ts`、`browser.test.ts`、`mcp.test.ts`
