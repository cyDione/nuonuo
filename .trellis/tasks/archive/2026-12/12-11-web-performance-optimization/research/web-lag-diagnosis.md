# `apps/web` 页面卡顿全量根因排查报告

## 1. 基线数据
- **当前构建产物（优化前基线）**：
  - 单体入口 JS：`apps/web/dist/assets/index-DMdRQp4Z.js` = **`1,413,524 bytes`（约 `1.35 MiB`）**，共 **1** 个 JS chunk（零按需拆包）。
  - 样式产物：`apps/web/dist/assets/index-DaM9CQNw.css` = `109,568 bytes`。

## 2. 四大核心卡顿根因

### 根因 A：聊天输入框与整棵消息树耦合 + 长对话全量 Markdown 重绘（最致命交互卡顿）
1. **`apps/web/src/Chat.tsx`（L66, L82-123, L292-322）**：
   - 输入框草稿状态 `[text, setText] = useState('')` 定义在顶层 `Chat` 组件内。
   - 用户在 `textarea` 每敲击 **1 个字符**（或语音输入每次回调），都会触发整个 `Chat` 组件重渲染：
     - 同步重跑全量消息去重过滤（`rawMessages`、`seenCallIds`、`prev.content.trim() === m.content.trim()`）、`renderedSurfaceIds`、`tickets` 筛选与排序；
     - 遍历全部历史消息重渲染 `<Item>`（未 `React.memo` 化，且每次渲染传入全新内联 `actions={{ ... }}` 与 `onBubbleStep` 闭包）；
     - 每条消息内的 `<ReactMarkdown remarkPlugins={[remarkGfm]}>`（注意 `[remarkGfm]` 也是每次渲染新建数组引用）全量重跑 Markdown AST 解析与 React VDOM 对比；
     - 紧接着 `<Composer>` 的 `useLayoutEffect` 执行 `el.style.height = 'auto'; el.style.height = ...` 读取 `scrollHeight`，在重渲染后立刻触发浏览器强制同步回流（Forced Synchronous Layout）。
2. **主聊（`MainChat`）长对话无窗口化**：
   - 主聊作为“一直在这儿的那段对话”，消息累积到数百条后每次打开/切回都一次性挂载全部 DOM 节点与 Markdown 组件，无增量窗口化与 `content-visibility` 隔离。

### 根因 B：高频 1s 读秒定时器、SSE `worker.part` 流式风暴与折叠面板后台轮询
1. **`apps/web/src/RightPane.tsx`（L65-74, L186）**：
   - `ActivityTab` 顶层调用 `const now = useNow(going.length > 0)`，只要有任务在跑，**每秒**触发整个 `ActivityTab` 重渲染（重排全部历史工单、重算 `activitySummary` 正则、重渲染 `<BrowserWatch>` 与 25+ 条历史卡片）。
   - `PermissionsTab`（L458, L472-475）一挂载即拉取 `/audit?limit=1000` 并在每次渲染对 1000 条记录做多次 `.filter(...)`。
2. **`apps/web/src/tasks.tsx`（L968-1037）**：
   - `TaskDrawer` 顶层同时订阅了 `1s` `now` 计时器与高频流式 `liveWorkerText = useLive(s => id ? s.workerText[id] ?? '' : '')`。
   - Worker 推理流式输出时每秒产生数十次 `worker.part`，每次都驱动整个 `TaskDrawer` 重新执行 `buildInspectorNodes(d, isRunning)`（遍历全量 `transcript`/`steps`、正则判断错误、`JSON.stringify`），并在 `StepDetailPane`（`node.kind === 'end'`，L770）里重复调用第二次 `buildInspectorNodes(d, false)`，同时高频重跑 `<ReactMarkdown>`。
3. **`apps/web/src/live.ts`（L24-32, L330, L430-435, L556-564）**：
   - `worker.part` 对每个 `text`/`reasoning` token 同步调用 `set(...)` 广播给全局所有 `useLive` 订阅者（无批处理节流）。
   - `reconcileState()` 结束时调用无参 `qc.invalidateQueries()`，把未挂载/非活跃缓存也一并打爆；`onVisible` 每次切回窗口即使刚收到过 SSE 事件也无条件失效 `['messages']` 与 `['conversations']`。
4. **折叠态组件常驻挂载与后台轮询（`App.tsx` L74/L88, `shell.tsx` L108, `watch.tsx` L18, `browser.tsx` L78, `search.tsx` L132）**：
   - `Pane` 在 `open === false` 时仅将外层宽度设为 `0` + `inert`，但内部 `<ThreadPanel>` 和 `<RightPane>` **始终挂载在 React 树中**，导致折叠状态下依然发起请求、挂载 `<Mascot track>` 全局 `pointermove` 监听、运行 `<BrowserWatch>` 4s 轮询。
   - `BrowserWatch` 与 `useBrowsers` 未设置 `refetchIntervalInBackground: false`。
   - `search.tsx` 搜索项 `onMouseMove={() => setActive(i)}` 在同一行内移动鼠标每像素都触发 `setActive` 与 `motion` `layoutId` 重算。

### 根因 C：CSS 全局通配符悬停、滚动高频定时器、实时 SVG 噪点滤镜与强制同步回流
1. **`apps/web/src/index.css`（L292-299）与 `apps/web/src/shell.tsx`（L183-196）**：
   - `*:hover` 与 `:hover::-webkit-scrollbar-thumb` 通配选择器导致鼠标在页面任意节点移动时触发大范围样式重算（Recalculate Style）。
   - `useScrollingClass` 在捕获阶段监听全局 `scroll`，每帧滚动（60–120Hz）都重复执行 `classList.add('is-scrolling')`、`clearTimeout` 和新建 `setTimeout(..., 1000)`。
2. **`apps/web/src/persona.tsx`（L69-86）与 `RightPane.tsx`（L107）**：
   - `<Mascot track>` 注册全局 `window` `pointermove` 监听，每帧 `requestAnimationFrame` 都调用 `root.current?.getBoundingClientRect()`，在存在任何样式/DOM 变更时引发高频强制同步回流；且 `RightPane` 顶栏 28px 小头像也常驻开启了 `track`。
3. **`apps/web/src/index.css`（L173-174, L228-250, L353-384）**：
   - `.flow::after` 与 `.liquid` 在持续做 `transform` 无限动画的渐变层之上叠加内联 SVG `<feTurbulence type='fractalNoise'>` 实时滤镜 + `mix-blend-mode: overlay`，迫使软件光栅化与每帧重合成。
   - 窗口失焦（`html.blurred`）时仅暂停了 `.flow::before` 与 `.liquid::before/::after`，未暂停 `.mascot *`、`.ping-soft`、`.glow`、`.wave-bar`、`.progress::after` 等无限动画。

### 根因 D：首屏 `1.35 MiB` 单体同步包阻塞解析与切页
- `App.tsx` 静态同步导入了 `Connect`（含 `qrcode` + `QrScanner`/`jsqr`）、`Settings`（含全部 15 个设置页）、`Activity`、`Library`、`GoalsPage`、`IdeasPage`、`QuickAsk`、`TaskDrawer`、`SearchDialog`，以及 `RightPane` 静态导入了 1083 行的 `browser.tsx` 与 `soul.tsx`，导致首屏 JS 解析编译耗时长、低配设备冷启动与首次交互明显卡顿。
