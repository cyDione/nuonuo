# `@nuonuo/web` 质量与测试规范

## 测试模式（Vitest `node` 环境，无 jsdom）

`vitest.config.ts` 在纯 `node` 环境下运行 `apps/web/src/**/*.test.ts`，侧重高价值的纯逻辑与协议状态机验证：
- **`apps/web/src/connection.test.ts`**：通过 stub `location`、`localStorage`、`sessionStorage`、`FakeBroadcastChannel`、`createFakeLocks` 与带真实重放吊销的 `createStrictRotatingServer` + `vi.resetModules()`，模拟两个独立浏览器标签并发启动、401 刷新、跨标签登出，并断言零重放吊销、零令牌写入 `localStorage`；同时覆盖 `live.ts` 的 `upsertConversationMessage` 与 `pendingReplyPollInterval`。
- **`apps/web/src/live.test.ts`**：覆盖 SSE `<bootId>:<seq>` 游标续传、`reset` + `/v1/state` 僵尸运行态清理、`worker.part` 48ms 批处理冲刷与 `step-start`/`session.state(idle)`/`applyStateSnapshot` 防延迟脏写、`onVisible` 静默分级刷新与 `./assets/index-*.js` 归一化。
- **`apps/web/src/chat-perf.test.ts`**：纯逻辑测试 `filterVisibleMessages`（编辑/覆盖/压缩系统消息/`callId` 与相邻 60s 重复回复去重）与 `sliceMessageWindow`（长对话尾部 80 条窗口切片与 `⌘F` 全量展开）。
- **`apps/web/src/layout-responsive.test.ts`**：纯逻辑测试 `layout-responsive.ts` 视口缩放与侧栏宽度预算状态机（`>= 1400px` 双栏共存、`1280..1399px` 单栏保护区自动折叠左栏与左右互斥、跨 `< 1280px` 防 `FloatingThreadDrawer` 黑幕突袭及拉宽自动恢复右栏）。
- **`apps/web/src/prefs.test.ts`**：纯逻辑测试 `matchesKey`、`keyLabel`、`comboOf`。
- **`apps/web/src/route.test.ts`**：纯逻辑测试 `parseRoute` 全部路由、历史重定向与 `SETTINGS_TABS`。

编写新逻辑时，尽量把可测的状态/路由/协议计算抽为不依赖 DOM 的纯函数或支持依赖注入的模块，以便直接纳入 Node 环境 Vitest 回归。

## 渲染性能与分包约定（防卡顿护栏）

- **输入框草稿隔离与 Memo Markdown**：`Chat.tsx` 的输入草稿必须内聚在 `Composer` 内部（通过 `ComposerHandle` 命令式预填），禁止上提至 `Chat` 顶层导致每次按键重渲染消息列表；Markdown 渲染统一复用 `chat-perf.ts` 的 `MemoMarkdown`（共享稳定 `REMARK_PLUGINS`），长对话保持 `sliceMessageWindow` 窗口化与 `scrollHeight` 锚点补偿（开启 `⌘F` 时自动持久化展开全部历史）。
- **高频计时器与流式状态叶子化**：`1s` 耗时读秒与高频 `workerText` 订阅必须下沉到最小叶子组件（如 `RunningElapsedText`、`RunningBadgeAndElapsed`、`LiveWorkerNote`），禁止放在 `RightPane` 或 `TaskDrawer` 顶层；`live.ts` 对 `worker.part` 增量保持 ~48ms 合并冲刷并在步骤切换/结束时立即清空待冲刷缓冲。
- **折叠卸载与 CSS/GPU 禁令**：`Pane` 收起动画结束后卸载内部子树；`index.css` 严禁使用 `*:hover` / `:hover::-webkit-scrollbar-thumb` 全局通配悬停选择器或实时 `<feTurbulence>` SVG 滤镜；常驻无限 CSS 动画必须在 `html.blurred` 下 `animation-play-state: paused`；`pointermove` `rAF` 内禁止每帧调用 `getBoundingClientRect()`。
- **自适应聊天列与侧栏缩放约定**：聊天页顶栏、提示横幅、消息列表与 `Composer` 统一使用 `.chat-stage`（`container-type: inline-size`）下的 `.chat-column` 流体容器（禁止写死 `max-w-[700px]`）；侧栏显隐与拖拽改宽统一经 `layout-responsive.ts` 状态机驱动，确保缩窗跨 `1280px` 时不误弹浮层黑幕遮罩、单栏预算区不把聊天列挤到 `MIN_CHAT_STAGE`（`640px`）以下。
- **按需拆包边界**：侧栏/顶栏共享轻量 hook 放 `queries.ts` / `soul-button.tsx` / `search.tsx`，避免静态导入把 `Activity`、`Settings`（及 15 个子页）、`TaskDrawer`、`SearchBox`、`BrowserPaneTab`、`QrScanner`、`soul.tsx` 重新拉回首屏 `index-*.js` 主包。

## 禁止事项

- 禁止引入任何 `@nuonuo/*` 依赖或导入后端 Node 模块。
- 禁止使用 `/api/*` 路径或原生 `new EventSource(...)`。
- 禁止把 `accessToken` 写入 `localStorage`/`sessionStorage`，或把长期令牌拼进图片/PDF/下载 URL。
- 禁止绕过 `refreshSession()`（单飞 + Web Locks + BroadcastChannel）直接调用 `/v1/auth/refresh`。
- 禁止把高危审批或 `mac_permission` 交给生成式 `SurfaceView`。
- 禁止给 HTML 产物预览或第三方插件窗口 iframe 加 `allow-same-origin`。
- 禁止遗漏 `tx(...)` 英文翻译或把 5 个镜像联合类型折成多行。
- 禁止修改 `vite.config.ts` 的 `base: './'` 为绝对根路径 `'/'`（会破坏 Electron `app://nuonuo/`）。

## 验证命令

- `pnpm --filter @nuonuo/web typecheck`
- `pnpm test apps/web/src/ apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts`
- `pnpm check`
