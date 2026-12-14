# Implementation Plan — Web 端全链路流畅度与渲染性能优化

## 执行顺序与里程碑清单

### Milestone 1：聊天输入解耦、Markdown Memo 化与长对话窗口化（D1）
- [ ] 新建 `apps/web/src/chat-perf.ts`：
  - 实现纯函数 `filterVisibleMessages`、`sliceMessageWindow`（`INITIAL_VISIBLE_MESSAGES = 80`, `LOAD_MORE_STEP = 80`）。
  - 导出模块级常量 `REMARK_PLUGINS = [remarkGfm]` 与 `MemoMarkdown` 组件。
- [ ] 改造 `apps/web/src/Chat.tsx`（及必要的 `chatparts.tsx` / `soul.tsx` / `preview.tsx` 共享 `MemoMarkdown`）：
  - 将草稿状态 `[text, setText]` 内聚到 `Composer`，通过 `ComposerHandle` ref 支持 `prefill`、撤回 `reedit`、`NeedsYou` `onEdit`。
  - 使用 `useMemo` 缓存 `filterVisibleMessages`、`renderedSurfaceIds` 与当前会话 `tickets` 派生数组。
  - 将消息项组件 `React.memo` 化，改用稳定动作委托回调替代 `.map()` 内联闭包对象。
  - 接入 `sliceMessageWindow` 窗口化渲染：顶部按需展示「查看更早消息 / 展开全部」胶囊按钮，使用 `useLayoutEffect` 锁定展开前后的 `scrollHeight` 差值以保持滚动视口零跳动；`finding`（`⌘F`）开启时自动 `expandAll = true`。
- [ ] 在 `apps/web/src/i18n.en.ts` 同步补齐所有新增 `tx(...)` 英文翻译（占位符严格对齐）。
- [ ] 新建 `apps/web/src/chat-perf.test.ts`，覆盖消息去重过滤与窗口切片边界用例。

### Milestone 2：实时流节流、1s 读秒下沉与折叠面板按需激活（D2）
- [ ] 改造 `apps/web/src/live.ts`：
  - `useLive` 增加基于 `Object.is` 的选择器结果缓存。
  - `createLiveController` 对 `worker.part` 的 `text`/`reasoning` 增量引入 ~48ms 批处理合并冲刷；在 `step-start`、`session.state` 非 `running`、`applyStateSnapshot`、`resetLiveState`、`stop()` 时立即清理/冲刷待定增量，杜绝旧文本回写。
  - `reconcileState()` 末尾改为 `qc.invalidateQueries({ refetchType: 'active' })`；`onVisible()` 在连接健康且距上次事件 `< 5_000ms` 时跳过冗余失效；`currentAsset()` / `checkFreshUi()` 兼容 `./assets/index-*.js` 与 `/assets/index-*.js`。
- [ ] 补充 `apps/web/src/live.test.ts`：验证 `worker.part` 高频增量合并冲刷，以及 `step-start` / `session.state(idle)` / `applyStateSnapshot` 不会出现延迟脏写。
- [ ] 改造 `apps/web/src/RightPane.tsx` 与 `apps/web/src/tasks.tsx`：
  - 下沉 `ActivityTab` 与 `TaskDrawer` 的 `1s` 读秒计时器到独立叶子组件；
  - 下沉 `TaskDrawer` 的 `liveWorkerText` 订阅到 `WorkerNoteCard` 叶子组件；
  - `useMemo` 缓存 `buildInspectorNodes(d, isRunning)`（并消除 `StepDetailPane` 内重复调用）以及 `ActivityTab` `history` 排序、`PermissionsTab` `audit` 统计。
- [ ] 改造 `apps/web/src/shell.tsx`（`Pane` 基于 `usePresence(open, 250)` 收起后卸载子树）、`apps/web/src/watch.tsx`、`apps/web/src/browser.tsx`（`refetchIntervalInBackground: false` 与非运行态停轮询）、`apps/web/src/search.tsx`（`onMouseMove` 相等守卫）。

### Milestone 3：CSS / GPU 渲染管线减负与零强制回流（D3）
- [ ] 改造 `apps/web/src/index.css`：
  - 移除 `*:hover` 与 `:hover::-webkit-scrollbar-thumb` 全局通配悬停规则；
  - 将 `.flow::after` 与 `.liquid` 的内联实时 `<feTurbulence>` 滤镜替换为轻量静态颗粒纹理并去掉动态层上的昂贵混合重光栅化；
  - 补齐 `html.blurred` 对 `.mascot *`、`.ping-soft`、`.glow`、`.glow-corner`、`.wave-bar`、`.progress::after` 的 `animation-play-state: paused`。
- [ ] 改造 `apps/web/src/shell.tsx` `useScrollingClass`：加入 200ms 节流与已有 class 短路判断。
- [ ] 改造 `apps/web/src/persona.tsx` `Mascot`（缓存包围盒避免每帧 `pointermove` `getBoundingClientRect()` 强制回流，隐藏/失焦时暂停）并去掉 `RightPane.tsx` 顶栏 28px 小头像上的常驻 `track`。

### Milestone 4：首屏 `1.41 MB` 按需拆包与全量门禁验证（D4）
- [ ] 改造 `apps/web/vite.config.ts`：保持 `base: './'`，配置 `manualChunks` 拆分 `vendor-react`、`vendor-markdown`、`vendor-motion`、`vendor-icons`。
- [ ] 改造 `apps/web/src/App.tsx`、`apps/web/src/Connect.tsx`、`apps/web/src/RightPane.tsx`、`apps/web/src/settings/Settings.tsx`：对非首屏页面、重型设置子页、`QrScanner`、`BrowserPaneTab`、`SoulSheet`/`MemorySheet`、`TaskDrawer`、`SearchDialog` 实施 `React.lazy` + `<Suspense>`（保留 `⌘K` 全局快捷键轻量外壳，首次触发再挂载弹窗包）。
- [ ] 运行验证门禁并对比构建产物大小。

---

## 验证命令与质量门禁（Review Gates）

1. **Web 类型检查**：
   ```bash
   pnpm --filter @nuonuo/web typecheck
   ```
2. **Web 单元测试与架构/类型/i18n 守卫测试**：
   ```bash
   pnpm test apps/web/src/ apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts
   ```
3. **生产构建与分包体积检查**（确认 `dist/index.html` 仍为 `./assets/index-*.js` 且主入口 chunk `< 650 KB`）：
   ```bash
   pnpm --filter @nuonuo/web build
   ls -lh apps/web/dist/assets/
   ```
4. **全仓终验门禁（必跑且必须全绿）**：
   ```bash
   pnpm check
   ```
