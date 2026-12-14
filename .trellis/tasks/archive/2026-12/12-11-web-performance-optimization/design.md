# Technical Design — Web 端全链路流畅度与渲染性能优化

## 1. 模块边界与总体架构

本次优化全部收敛在 `apps/web` 内（零后端协议改动、零新增 npm 依赖），按职责划分为 4 个正交设计单元：

```
apps/web/
├── vite.config.ts                 # [D4] manualChunks 稳定拆包（保持 base: './'）
└── src/
    ├── chat-perf.ts               # [D1] 新增：消息可见去重、长对话窗口切片纯函数 + 共享 Memo Markdown 组件
    ├── chat-perf.test.ts          # [D1] 新增：Node 环境 Vitest 纯逻辑测试
    ├── Chat.tsx / chatparts.tsx   # [D1] Composer 草稿状态内聚 + Imperative Handle + Memo MessageItem + 滚动锚点保持展开
    ├── live.ts / live.test.ts     # [D2] workerText 50ms 批处理冲刷 + useLive 引用缓存 + active 精细化 invalidate
    ├── RightPane.tsx / tasks.tsx  # [D2] 1s 读秒与 liveWorkerText 下沉叶子组件 + buildInspectorNodes/audit useMemo
    ├── watch.tsx / browser.tsx / search.tsx # [D2] 后台标签停轮询 + 搜索悬停防抖
    ├── shell.tsx / persona.tsx    # [D2/D3] Pane 收起延迟卸载 (usePresence) + useScrollingClass 节流 + Mascot 包围盒缓存
    ├── index.css                  # [D3] 移除 *:hover、替换实时 feTurbulence 为静态噪点、补齐 html.blurred 动画暂停
    ├── App.tsx / Connect.tsx / settings/Settings.tsx # [D4] React.lazy + Suspense 路由与重型弹窗按需加载
    └── i18n.en.ts                 # [D1] 新增「查看更早消息」等文案的双语对齐
```

---

## 2. 详细技术方案

### D1. 对话渲染链路隔离与长对话窗口化（`chat-perf.ts`, `Chat.tsx`, `i18n.en.ts`）

1. **纯函数抽取（`apps/web/src/chat-perf.ts`）**：
   - `export const INITIAL_VISIBLE_MESSAGES = 80`
   - `export const LOAD_MORE_STEP = 80`
   - `export function filterVisibleMessages(raw: readonly Message[]): Message[]`：封装原有的 `edited`/`superseded`/`compacted` 过滤、`callId` 去重与 60s 内相邻重复助手文本去重逻辑。
   - `export function sliceMessageWindow<T>(items: readonly T[], limit: number, expandAll = false): { hiddenCount: number; startIndex: number; visible: T[] }`：当 `expandAll || limit <= 0 || items.length <= limit` 时返回全量（`hiddenCount: 0, startIndex: 0`），否则返回尾部 `limit` 条及 `hiddenCount = items.length - limit`。
2. **共享稳定 Markdown 渲染器**：
   - 定义模块级常量 `export const REMARK_PLUGINS = [remarkGfm]`，并提供 `export const MemoMarkdown = memo(function MemoMarkdown({ content, className }: { content: string; className?: string }) { ... })`，在 `Chat.tsx`、`tasks.tsx`、`soul.tsx`、`preview.tsx` 中复用，消除每次重渲染新建 `[remarkGfm]` 数组导致 `ReactMarkdown` 强制重解析 AST。
3. **`Composer` 草稿状态内聚**：
   - 定义 `export interface ComposerHandle { setDraft(text: string, focus?: boolean): void; focus(): void }`。
   - 将 `[text, setText]` 移入 `Composer` 内部，通过 `ref` 暴露 `ComposerHandle` 给 `Chat`（供 `pendingPrefill`、撤回后 `reedit`、`NeedsYou` 的 `onEdit` 调用）。
   - `textarea` 自适应高度优化：缓存上一次 `text` 是否包含换行或超出单行宽度，避免每次空串/短串无意义触发强制布局；保持最高 `200px` 行为不变。
4. **`MessageRow` `React.memo` 化与稳定事件委托**：
   - `Chat` 中通过 `useCallback` + `useRef` 提供稳定的消息动作回调 `(action: 'quote' | 'edit' | 'recall' | 'regenerate' | 'reedit', m: Message) => void`，不再在 `.map()` 中为每条消息构造新 `actions` 对象。
   - 使用 `React.memo` 包裹单条消息行组件，比较 `m`（引用或 `id` + `content` + `updatedAt`/关键 `meta`）、`prevCreatedAt`、`prevRole`、`isEditing`、`fresh`、`name`、`canReedit`。
5. **长对话顶部增量展开与滚动锚点保持**：
   - `Chat` 维护 `[visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_MESSAGES)`，切换会话 `id` 时重置为 `80`。
   - 当 `finding === true`（`⌘F` 打开 `FindBar`）时传 `expandAll = true`，保证 DOM TreeWalker 能搜到全部历史消息。
   - 当 `hiddenCount > 0` 时，在消息流顶部渲染轻量白瓷胶囊按钮（如 `tx('查看更早的 {0} 条消息', Math.min(hiddenCount, LOAD_MORE_STEP))` 及剩余较多时的 `tx('展开全部（还有 {0} 条）', hiddenCount)`，同步写入 `i18n.en.ts`）。
   - 点击展开前记录 `scrollEl.scrollHeight` 与 `scrollEl.scrollTop` 到 `prependAnchorRef`，在紧随其后的 `useLayoutEffect` 中将 `scrollEl.scrollTop += scrollEl.scrollHeight - prevHeight`，并且**跳过自动滚到底部**，确保阅读位置丝毫不跳动！

---

### D2. 实时流节流、读秒下沉与折叠面板按需挂载（`live.ts`, `RightPane.tsx`, `tasks.tsx`, `shell.tsx`）

1. **`live.ts` `worker.part` 批处理冲刷机制**：
   - 在 `createLiveController`（及可注入 `workerFlushMs?: number`，默认 `48` ms）中维护 `pendingWorkerDeltas = new Map<string, string>()` 与 `workerFlushTimer`。
   - 收到 `worker.part`（`text` / `reasoning`）时仅追加到 `pendingWorkerDeltas` 并启动单次 `workerFlushTimer`（48ms 后一次性合并写入 `state.workerText`）。
   - 收到 `worker.part`（`step-start`）、`session.state`（该 ticket 非 `running`）、`applyStateSnapshot`、`resetLiveState` 或 `controller.stop()` 时，**立即清理/冲刷对应 `pendingWorkerDeltas`**，严防延迟定时器把旧步骤残余文本写回已清空状态！
2. **`useLive` 选择器引用稳定与精细化失效**：
   - `useLive<T>(select)` 内部用 `useRef` 缓存 `(prevState, prevSelected)`，当 `state` 未变或 `Object.is(nextSelected, prevSelected)` 时直接返回旧快照，避免无关字段变更（如 `workerText` 更新时只读 `connected` / `routerState` 的组件重复渲染）。
   - `reconcileState()` 末尾由 `qc.invalidateQueries()` 改为 `qc.invalidateQueries({ refetchType: 'active' })`，只重新拉取当前屏幕上挂载中的查询，避免冷门页查询（归档列表、审计日志等）并发雪崩。
   - `onVisible()` 在连接正常（`isConnected`）且距离上次收到 SSE 事件 `< 5_000ms` 时跳过冗余 `invalidateQueries`，仅在静默较久（`5s..25s`）时刷新活跃对话，超过 `25s` 走原有重连。
3. **1s 读秒与 `liveWorkerText` 下沉叶子组件**：
   - `RightPane.tsx` `ActivityTab`：移除顶层 `useNow(going.length > 0)`，新增叶子组件 `<RunningElapsedText createdAt={t.createdAt} runningJobs={t.runningJobs} />` 内部调用 `useNow(true)`；用 `useMemo` 缓存 `history` 排序结果；`PermissionsTab` 用 `useMemo` 缓存 `audit` 7 天统计并设 `staleTime: 30_000`。
   - `tasks.tsx` `TaskDrawer`：
     - 移除顶层 `now` `setInterval` 与 `liveWorkerText` 订阅；
     - 顶部运行状态徽标与耗时提取为独立叶子组件 `<RunningBadgeAndElapsed ... />`；
     - Worker 实时推理笔记提取为 `<LiveWorkerNote ticketId={id} note={node.note} isLatestStep={isLatestStep} status={node.status} />`，仅在最新运行步骤内订阅 `useLive(s => s.workerText[ticketId] ?? '')`；
     - `nodes = useMemo(() => d ? buildInspectorNodes(d, isRunning) : [], [d, isRunning])`，并将 `stepNodes` 作为 prop 传给 `StepDetailPane`，消除 `node.kind === 'end'` 分支中的二次 `buildInspectorNodes` 调用。
4. **折叠侧栏延迟卸载与后台停轮询**：
   - `shell.tsx` `Pane`：结合 `usePresence(open, 250)`，当 `open === false` 且收起过渡结束（`!shown`）时**不渲染 `{children}`**（仅保留 `width: 0` 空壳）；当点击或快捷键展开时 `open === true` 立即渲染 `{children}` 并播放宽度与透明度过渡。这样默认收起的左侧 `ThreadPanel` 或手动收起的 `RightPane` 完全零后台开销！
   - `watch.tsx` `BrowserWatch`：增加 `refetchIntervalInBackground: false`，且当 `t.stage !== 'working'` 时停止 `4_000ms` 轮询。
   - `browser.tsx` `useBrowsers`：增加 `refetchIntervalInBackground: false`。
   - `search.tsx`：搜索项 `onMouseMove` 增加 `if (active !== i) setActive(i)` 守卫。

---

### D3. CSS / GPU 合成管线治理（`index.css`, `shell.tsx`, `persona.tsx`）

1. **清除全局 `*:hover` 样式重算**：
   - `index.css`：将 `*:hover, .is-scrolling { scrollbar-color: ... }` 与 `:hover::-webkit-scrollbar-thumb` 替换为仅作用于 `.is-scrolling` 及滚动条伪元素自身 `:hover`（`::-webkit-scrollbar-thumb:hover`），彻底消灭鼠标划过普通 DOM 元素时的祖先链样式失效。
   - `shell.tsx` `useScrollingClass`：用 `WeakMap<Element, { timer: ReturnType<typeof setTimeout>; lastAt: number }>` 节流，同一滚动容器 200ms 内只续期一次定时器，且已含 `is-scrolling` 时不重复调用 `classList.add`。
2. **替换实时 `<feTurbulence>` 与补齐失焦动画暂停**：
   - `index.css`：将 `.flow::after` 与 `.liquid` 中的内联 `<feTurbulence>` SVG 滤镜替换为轻量静态 SVG 圆点/细纹图案（无 `<filter>` 节点，零软件光栅化开销），移除 `.flow::after` 在无限运动层上的 `mix-blend-mode: overlay`（改用低透明度静态颗粒叠加，视觉保持柔和哑光质感）。
   - 补齐 `html.blurred` 暂停规则：当桌面端或页面处于失焦状态时，暂停 `.mascot *`、`.ping-soft`、`.glow`、`.glow-corner`、`.wave-bar`、`.progress::after` 的无限动画。
3. **`Mascot` 指针追踪零回流改造（`persona.tsx`, `RightPane.tsx`）**：
   - `RightPane.tsx` 顶栏 28px 小头像去掉 `track`（仅空对话欢迎页大号 Mascot 保留视线追踪，重点突出且省资源）。
   - `persona.tsx` `Mascot` `track` 分支：不再在每帧 `pointermove` 的 `rAF` 中调用 `getBoundingClientRect()`；改为在挂载、`resize` 及低频时间戳（如 `> 500ms`）缓存一次 `rect`，`rAF` 内仅做纯数学坐标计算与 `eyes.current.style.transform` 写入。

---

### D4. 首屏与重型视图按需拆包（`vite.config.ts`, `App.tsx`, `Connect.tsx`, `RightPane.tsx`, `settings/Settings.tsx`）

1. **`vite.config.ts` 分包策略（严格保持 `base: './'`）**：
   - 保持 `base: './'` 不变。
   - 在 `build.rollupOptions.output.manualChunks(id)` 中将 `node_modules` 按稳定职责拆分为：
     - `vendor-react`：`react`、`react-dom`、`scheduler`、`@tanstack/react-query`
     - `vendor-markdown`：`react-markdown`、`remark-`、`rehype-`、`unified`、`micromark`、`mdast-`、`hast-`、`unist-`、`vfile`
     - `vendor-motion`：`motion`、`framer-motion`、`@animate-ui`、`radix-ui`、`@radix-ui`
     - `vendor-icons`：`lucide-react`
   - 主入口仍生成 `./assets/index-[hash].js`，确保 `live.ts` 中 `currentAsset()`（兼容 `./assets/index-...` 与 `/assets/index-...`）和 `checkFreshUi()` 热更新检测完好无损（同步加固 `live.ts` 中正则匹配以兼容 `./assets/index-*.js` 与 `/assets/index-*.js`）。
2. **路由级与弹层级 `React.lazy`**：
   - `App.tsx`：对 `Connect`、`QuickAsk`、`Settings`、`Activity`、`Library`、`GoalsPage`、`IdeasPage`、`TaskDrawer`、`SearchDialog` 使用 `lazy(...)` 按需加载（`SearchDialog` 仅在首次打开或快捷键触发时加载 chunk，快捷键监听保留在轻量外壳中；`TaskDrawer` 仅在 `useOpenTask()` 非空时挂载加载）。
   - `Connect.tsx`：将摄像头扫码器 `QrScanner`（依赖 `jsqr`）改为 `lazy` 按需加载。
   - `RightPane.tsx`：将 `BrowserPaneTab`（1083 行）与 `SoulSheet` / `MemorySheet` 改为按页签/弹窗激活时 `lazy` 加载。
   - `settings/Settings.tsx`：对重型设置子页使用 `lazy` + `<Suspense fallback={null}>`（配合 `.settings-static` 零闪烁切换）。

---

## 3. 兼容性与回滚设计

- **跨端兼容**：所有动态 `import()` 由 Vite 基于 `base: './'` 编译为相对 chunk 引用，在 daemon `--web`（`http://host:port/`）与 Electron 自定义协议（`app://nuonuo/`）下均可直接解析。
- **测试兼容**：`apps/web/src/*.test.ts` 在 Node 环境（无 DOM）运行，所有新增可测逻辑（`chat-perf.ts`、`live.ts` 节流冲刷）均设计为纯函数或支持定时器注入/假时钟（`vi.useFakeTimers()`），不引入任何浏览器全局耦合。
- **回滚点**：4 个里程碑彼此解耦，任一子项若引发视觉或测试回归，可独立按文件粒度回退而不影响其余优化。
