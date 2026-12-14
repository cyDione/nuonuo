# PRD — Web 端全链路流畅度与渲染性能优化

## 1. 背景与目标

用户反馈 Nuonuo Web 端（`apps/web`，同时服务于 daemon `--web` 模式与 Electron `apps/desktop` 客户端）日常使用“页面总是卡卡的”。经全链路代码审计（详见 `research/web-lag-diagnosis.md`），卡顿来自四个叠加层面：

1. **打字输入重绘整棵消息树**：`Chat` 顶层持有输入框 `text` 状态，每敲一个键都导致整段对话全部历史气泡重新执行 `<ReactMarkdown remarkPlugins={[remarkGfm]}>` 解析与重排，且长对话一次性全量挂载 DOM。
2. **高频定时器与流式事件重绘风暴**：`RightPane` 与 `TaskDrawer` 顶层 `1s` 读秒状态、`worker.part` 无节流逐 token 全局广播、`reconcileState` 无差别全量 `invalidateQueries()`，以及已折叠侧栏（`Pane` `open=false`）仍常驻挂载请求与轮询。
3. **CSS / GPU 渲染管线掉帧**：`index.css` 中 `*:hover` / `:hover::-webkit-scrollbar-thumb` 全局通配悬停重算、`useScrollingClass` 每帧新建定时器、`<Mascot track>` 全局 `pointermove` 每帧 `getBoundingClientRect()` 强制回流、实时 `<feTurbulence>` 滤镜叠加 `mix-blend-mode: overlay` 与失焦未暂停无限动画。
4. **首屏 `1.41 MB` 单体 JS 包无按需分包**：所有非首屏路由、15 个设置子页、扫码器（`jsqr`/`qrcode`）、浏览器接管弹窗与任务检查器全部打入单一入口 chunk。

**本次优化目标**：在不改变现有 Figma v15「天光雾玻璃与实体白瓷」视觉风格、不触碰任何安全与跨端协议红线的前提下，彻底消除打字卡顿、滚动掉帧、任务执行期间周期性卡顿与首屏大包阻塞。

---

## 2. 核心需求范围

### R1. 聊天输入状态解耦、消息气泡 Memo 化与长对话窗口化
- 将输入框草稿文本状态隔离在 `Composer` 内部（通过命令式句柄支持外部预填 `prefill`、撤回重编辑 `reedit`、审批卡 `onEdit`），确保**在输入框打字时零消息气泡重渲染**。
- 抽取共享稳定 `REMARK_PLUGINS = [remarkGfm]` 与 `React.memo` 化的 Markdown / 消息项组件；缓存 `Chat` 内消息去重与工单派生计算。
- 为长对话引入默认窗口化渲染（默认挂载最近 80 条可见消息，超过时顶部提供双语 `tx(...)` 增量展开按钮，展开时保持滚动视口锚点不跳动；开启 `⌘F` 页内搜索 `FindBar` 时自动展开全部消息以确保搜索完整性）。

### R2. 实时流节流、读秒下沉与折叠面板按需挂载
- `live.ts` 对高频 `worker.part`（`text` / `reasoning` delta）做 ~50ms 批处理节流合并（遇到 `step-start`、`session.state` 结束、`applyStateSnapshot` 或 `stop` 时立即冲刷/清理，确保状态一致且可测试）。
- `live.ts` 中 `reconcileState` 改为仅刷新活跃查询（`refetchType: 'active'`），`onVisible` 在连接健康且刚收到过事件（如 `< 5s`）时跳过冗余失效风暴。
- 将 `RightPane`（`ActivityTab`）与 `TaskDrawer` 中的 `1s` 读秒计时器、以及 `TaskDrawer` 中的 `liveWorkerText` 订阅下沉到最小叶子组件，缓存 `buildInspectorNodes` 并消除重复调用。
- `Pane` 在收起动画结束后卸载内部子树（展开时立即挂载），避免默认折叠的对话抽屉或收起的右侧栏在后台常驻运行组件树、全局事件监听与子轮询；为 `BrowserWatch` / `useBrowsers` 补齐后台标签页停轮询策略；修复 `search.tsx` 同行 `onMouseMove` 重复 setState。

### R3. CSS / GPU 合成减负与零强制回流
- 移除 `index.css` 中 `*:hover` / `:hover::-webkit-scrollbar-thumb` 全局通配悬停规则，改为无全局样式重算的滚动条显隐方案；节流 `useScrollingClass` 滚动期间的 DOM class 与定时器更新频率。
- 优化 `Mascot` `track` 指针追踪：缓存元素包围盒（仅在尺寸/滚动变化或低频窗口更新，不在每帧 `pointermove` `requestAnimationFrame` 内调用 `getBoundingClientRect()`），并在窗口隐藏/失焦时暂停；移除 `RightPane` 顶栏 28px 小头像上不必要的常驻 `track`。
- 将 `.flow::after` 与 `.liquid` 中昂贵的实时 `<feTurbulence>` SVG 滤镜替换为视觉一致的轻量静态噪点纹理，避免动画层每帧触发软件滤镜重光栅化；补齐 `html.blurred` 下所有无限 CSS 动画（`.mascot *`、`.ping-soft`、`.glow`、`.wave-bar`、`.progress::after` 等）的 `animation-play-state: paused`。

### R4. 路由与重型模块按需拆包（Code Splitting）
- 在严格保留 `vite.config.ts` 中 `base: './'` 与入口 `index-[hash].js`（兼容 Electron `app://nuonuo/` 与 `live.ts` `checkFreshUi()`）的前提下，配置合理的 vendor 分包并对非首屏路由/重型弹层（`Settings` 及重型子页、`Connect` / `QrScanner`、`QuickAsk`、`Activity`、`Library`、`GoalsPage`、`IdeasPage`、`TaskDrawer`、`SearchDialog`、`BrowserPaneTab`、`SoulSheet`/`MemorySheet`）实施 `React.lazy` + 无闪烁 `<Suspense>` 按需加载。

---

## 3. 架构红线与约束（不可妥协）

1. **零 `@nuonuo/*` 依赖**：`apps/web` 不得引入任何后端包或额外 npm 依赖。
2. **网络与认证红线**：严禁出现 `/api/` 或原生 `EventSource`；严禁改动 `connection.ts` 的 Token 内存隔离与 Web Locks 单飞刷新语义；保草稿休眠唤醒自愈（`status: 'ready'` 保持挂载）不得退化。
3. **Electron 与 `--web` 双端静态产物兼容**：`vite.config.ts` 必须保持 `base: './'`；`live.ts` 的 `checkFreshUi()` 仍能正确识别入口脚本版本变化。
4. **安全隔离与动效规范**：高危审批（`NeedsYou` / `ApprovalCardView` `key={a.id}`）与 `mac_permission`（`ChatCard`）物理隔离不变；iframe 沙箱严禁加 `allow-same-origin`；`.settings-static` 与 `reduceMotion` 行为完整保留。
5. **跨端镜像类型与双语 i18n**：6 组镜像类型单行声明不变；任何新增中文界面文案必须走 `tx('...')` 并在 `apps/web/src/i18n.en.ts` 同步补齐占位符一致的英文翻译。

---

## 4. 验收标准（Acceptance Criteria）

1. **输入与长对话隔离**：
   - `Composer` 输入文字时不再触发 `Chat` 消息列表与 `<ReactMarkdown>` 重渲染。
   - 长对话（`> 80` 条消息）默认仅挂载最近 80 条消息，点击顶部展开更早消息时滚动视口位置平滑保持，打开 `⌘F` 搜索栏时自动全量展开不漏搜。
2. **实时流与定时器降温**：
   - `worker.part` 高频 delta 经批处理合并更新，且在 `step-start` / `session.state` 结束 / `applyStateSnapshot` / `stop` 时无残留脏文本（通过 `live.test.ts` 回归验证）。
   - 任务运行期间 `1s` 计时器仅重渲染独立读秒叶子节点，不再每秒重跑 `ActivityTab` 历史列表或 `TaskDrawer` 的 `buildInspectorNodes`。
   - 左右侧栏（`Pane`）完全收起后内部重型子树自动卸载，展开/收起过渡动画依然顺滑。
3. **CSS / GPU 零毒药**：
   - `index.css` 中不再存在 `*:hover` 或全局 `:hover::-webkit-scrollbar-thumb`；`html.blurred` 暂停全部常驻无限 CSS 动画；`.flow` / `.liquid` 移除实时 `<feTurbulence>` 滤镜；`Mascot` 指针追踪不再每帧调用 `getBoundingClientRect()`。
4. **分包体积可量化下降**：
   - `pnpm --filter @nuonuo/web build` 后，首屏主入口 JS（`index-*.js`）体积较基线（`1,413,524 bytes`）**下降 50% 以上**（目标 `< 650 KB`，按需页面/设置/扫码器拆分为独立异步 chunk，且所有相对路径符合 `base: './'`）。
5. **全量自动化门禁绿灯**：
   - 新增纯逻辑单元测试覆盖长对话去重/窗口切片与 `live.ts` 流式节流冲刷语义。
   - `pnpm check`（11 个工作区 `typecheck` + 全部 Vitest 单元测试含 `harness.test.ts` / `web-types.test.ts` / `i18n` 守卫 + `web` & `daemon` 生产构建）100% 通过。
