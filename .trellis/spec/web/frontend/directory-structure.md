# `@nuonuo/web` 目录结构

## 技术栈与构建配置

- **栈**：React 19 + TypeScript 6（继承 `tsconfig.base.json`）+ Vite 8 + Tailwind CSS 4 + TanStack Query v5 + `@animate-ui/react` / `motion` / `radix-ui` + `lucide-react`。
- **零 `@nuonuo/*` 依赖红线**：`apps/web/package.json` 严禁引入任何 `@nuonuo/*` 包（由 `apps/daemon/src/harness.test.ts` 强制校验）。
- **`apps/web/vite.config.ts`**：`base: './'`（**必须保持相对路径**，确保静态产物可同时运行在 Electron `app://nuonuo/` 与 daemon `--web` 下）；`build.rollupOptions.output` 固定 `entryFileNames: 'assets/index-[hash].js'`（供 `live.ts` `checkFreshUi()` 识别版本变化）并通过 `manualChunks` 拆分 `vendor-react`、`vendor-markdown`、`vendor-motion`、`vendor-icons`；开发端口 `5173`，代理 `/v1`、`/plugin`、`/plugin-window` 到本地 daemon。
- **`apps/web/index.html`**：水合前内联脚本读取 `localStorage['sa-prefs']` 预先设置 `data-theme`、`.dark` 与 `data-accent`，避免主题闪烁（FOUC）。

## 源码布局（`apps/web/src/`）

| 分组 | 文件 | 核心职责 |
| --- | --- | --- |
| **入口与样式** | `main.tsx`, `index.css` | 挂载 `QueryClientProvider`（401 不重试）+ `AnimateUIProvider` / `MotionConfig`；Tailwind 4 `@theme`、`@custom-variant dark`、6 套强调色、`.settings-static`、`::highlight(find)` |
| **连接与实时流** | `connection.ts`, `api.ts`, `live.ts`, `AuthedMedia.tsx` | 认证状态机、单飞刷新、Web Locks/BroadcastChannel 跨标签协调、`/v1/*` 封装、fetch SSE、资源票据与 Blob 媒体 |
| **路由、偏好与多语言** | `route.ts`, `prefs.ts`, `i18n.ts`, `i18n.en.ts`, `shell.tsx`, `layout-responsive.ts` | Hash 路由与 `SETTINGS_TABS`、外观/快捷键/语音偏好、中英 `tx(...)` 翻译表、Electron `desktop` preload 桥、侧栏拖拽与响应式视口预算自动折叠状态机 |
| **基础组件与视觉** | `ui.tsx`, `icons.tsx`, `persona.tsx`, `sounds.ts`, `voice.ts` | 通用原子组件、来源图标、卧糯眸影 Mascot SVG 与视线追踪、Web Audio 提示音、Speech 朗读 |
| **顶层外壳与接入** | `App.tsx`, `Connect.tsx`, `QrScanner.tsx`, `Sidebar.tsx`, `More.tsx`, `queries.ts`, `RightPane.tsx`, `QuickAsk.tsx`, `search.tsx`, `SearchBox.tsx` | 根外壳（非首屏视图 `React.lazy` 按需加载）、连接认证中心与按需扫码器、左侧悬浮导航、轻量共享查询（切断侧栏与重页面的静态耦合）、右侧 4 页签伴随面板、`⌘⇧Space` 速问、`⌘K` 搜索轻量壳与懒加载弹窗 |
| **对话、Surface 与任务** | `Chat.tsx`, `chat-perf.ts`, `chatparts.tsx`, `surface.tsx`, `tasks.tsx`, `TaskDrawer.tsx`, `onboarding.tsx` | 主聊/侧聊（`Composer` 草稿隔离 + 80 条窗口化增量展开）、共享 `MemoMarkdown` 与消息去重/切片纯函数、附件/引用/`ChatCard`/`FindBar`、生成式 `SurfaceView`、工单审批卡与按需懒加载的步骤检查器抽屉、首次引导 |
| **业务页面** | `Activity.tsx`, `goals.tsx`, `ideas.tsx`, `library.tsx`, `preview.tsx`, `browser.tsx`, `handoff.tsx`, `watch.tsx`, `mood.tsx`, `soul-button.tsx`, `soul.tsx`, `skills.tsx` | 动态、目标、点子、产物库与预览、浏览器接管、心境/语调垫、轻量流体入口按钮与懒加载灵魂/记忆 Markdown 编辑抽屉、技能开关 |
| **设置中心 (`settings/`)** | `Settings.tsx`, `hooks.ts`, `kit.tsx`, `ModelPicker.tsx`, `PluginWindow.tsx`, `RawRecords.tsx` 及 15 个按需懒加载设置页组件 | 搜索式 5 分组 15 页签全量设置、`ModelType` 镜像、设置 UI 套件、沙箱插件窗口 |
| **单元测试** | `connection.test.ts`, `live.test.ts`, `chat-perf.test.ts`, `layout-responsive.test.ts`, `prefs.test.ts`, `route.test.ts` | Node 环境纯逻辑、SSE 游标/流式批处理防脏写、消息去重与窗口切片、视口缩放侧栏自动折叠预算、跨标签防重放测试 |
