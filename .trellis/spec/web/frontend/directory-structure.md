# `@nuonuo/web` 目录结构

## 技术栈与构建配置

- **栈**：React 19 + TypeScript 6（继承 `tsconfig.base.json`）+ Vite 8 + Tailwind CSS 4 + TanStack Query v5 + `@animate-ui/react` / `motion` / `radix-ui` + `lucide-react`。
- **零 `@nuonuo/*` 依赖红线**：`apps/web/package.json` 严禁引入任何 `@nuonuo/*` 包（由 `apps/daemon/src/harness.test.ts` 强制校验）。
- **`apps/web/vite.config.ts`**：`base: './'`（**必须保持相对路径**，确保静态产物可同时运行在 Electron `app://nuonuo/` 与 daemon `--web` 下）；开发端口 `5173`，代理 `/v1`、`/plugin`、`/plugin-window` 到本地 daemon。
- **`apps/web/index.html`**：水合前内联脚本读取 `localStorage['sa-prefs']` 预先设置 `data-theme`、`.dark` 与 `data-accent`，避免主题闪烁（FOUC）。

## 源码布局（`apps/web/src/`）

| 分组 | 文件 | 核心职责 |
| --- | --- | --- |
| **入口与样式** | `main.tsx`, `index.css` | 挂载 `QueryClientProvider`（401 不重试）+ `AnimateUIProvider` / `MotionConfig`；Tailwind 4 `@theme`、`@custom-variant dark`、6 套强调色、`.settings-static`、`::highlight(find)` |
| **连接与实时流** | `connection.ts`, `api.ts`, `live.ts`, `AuthedMedia.tsx` | 认证状态机、单飞刷新、Web Locks/BroadcastChannel 跨标签协调、`/v1/*` 封装、fetch SSE、资源票据与 Blob 媒体 |
| **路由、偏好与多语言** | `route.ts`, `prefs.ts`, `i18n.ts`, `i18n.en.ts`, `shell.tsx` | Hash 路由与 `SETTINGS_TABS`、外观/快捷键/语音偏好、中英 `tx(...)` 翻译表、Electron `desktop` preload 桥与侧栏拖拽 |
| **基础组件与视觉** | `ui.tsx`, `icons.tsx`, `persona.tsx`, `sounds.ts`, `voice.ts` | 通用原子组件、来源图标、卧糯眸影 Mascot SVG 与视线追踪、Web Audio 提示音、Speech 朗读 |
| **顶层外壳与接入** | `App.tsx`, `Connect.tsx`, `QrScanner.tsx`, `Sidebar.tsx`, `More.tsx`, `RightPane.tsx`, `QuickAsk.tsx`, `search.tsx` | 根外壳、多服务器连接/配对/密码/Passkey/桌面一键部署、扫码器、左侧悬浮导航、右侧 4 页签伴随面板、`⌘⇧Space` 速问、`⌘K` 搜索 |
| **对话、Surface 与任务** | `Chat.tsx`, `chatparts.tsx`, `surface.tsx`, `tasks.tsx`, `onboarding.tsx` | 主聊/侧聊、附件/引用/`ChatCard`/`FindBar`、生成式 `SurfaceView`、工单抽屉与高危 `ApprovalCardView`、首次引导 |
| **业务页面** | `Activity.tsx`, `goals.tsx`, `ideas.tsx`, `library.tsx`, `preview.tsx`, `browser.tsx`, `handoff.tsx`, `watch.tsx`, `mood.tsx`, `soul.tsx`, `skills.tsx` | 动态、目标、点子、产物库与预览、浏览器接管、心境/语调垫、灵魂/记忆编辑、技能开关 |
| **设置中心 (`settings/`)** | `Settings.tsx`, `hooks.ts`, `kit.tsx`, `ModelPicker.tsx`, `PluginWindow.tsx`, `RawRecords.tsx` 及 15 个设置页组件 | 搜索式 5 分组 15 页签全量设置、`ModelType` 镜像、设置 UI 套件、沙箱插件窗口 |
| **单元测试** | `connection.test.ts`, `prefs.test.ts`, `route.test.ts` | Node 环境纯逻辑与跨标签防重放测试 |
