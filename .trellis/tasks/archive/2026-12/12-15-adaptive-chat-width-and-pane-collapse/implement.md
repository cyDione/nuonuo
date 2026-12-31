# Implementation Plan — Web 端聊天区流体自适应拓宽与窗口缩放侧栏自动折叠

> **重要提醒**：仓库根目录下有用户未提交的 `install.sh` 与 `package.json` 改动，实施过程中**严禁修改、暂存或还原 `install.sh` 与根 `package.json`**，也不要执行 `git commit`。

## 执行清单

### Step 1：响应式侧栏预算纯函数状态机与单元测试
- [ ] 新建 `apps/web/src/layout-responsive.ts`：
  - 实现 `PANE_LIMITS`、`MOBILE_BREAKPOINT (768)`、`DOCK_BREAKPOINT (1280)`、`RAIL_OFFSET (88)`、`RESIZER_WIDTH (8)`、`MIN_CHAT_STAGE (640)`；
  - 实现 `canFitBothPanes`、`clampDockedWidth`、`createInitialPaneState`、`applyViewportResize`、`applyTogglePane`、`applyResizePaneWidth`、`serializePanePrefs`。
- [ ] 新建 `apps/web/src/layout-responsive.test.ts`：
  - 覆盖宽屏双栏共存（`>= 1400px`）、缩窗至单栏区（`1280..1399px`）自动折叠左栏、单栏区手动切换左右栏互斥与关闭左栏自动恢复右栏、跨 `< 1280px` 自动收起左栏（防黑幕遮罩）与卸载右栏（保留 `desiredRightOpen`）、拉回 `>= 1280px` 自动恢复右栏并触发关闭 `PaneDrawer`、用户手动关闭右栏后缩放不乱弹回、跨 `< 768px` 收起浮层等全场景。

### Step 2：接入 `shell.tsx`、`App.tsx` 与 `Sidebar.tsx`
- [ ] 改造 `apps/web/src/shell.tsx`：
  - 使用 `layout-responsive.ts` 驱动 `panes` store（对外保持 `usePanes()` 返回 `{ left, right, leftOpen, rightOpen }` 签名完全兼容）；
  - 导出 `useResponsivePanes()` hook：监听 `window` `resize`（`rAF` 合帧），调用 `applyViewportResize` 更新 store，并在 `closeActivityDrawer === true` 时调用 `openActivity(false)` 关闭窄窗浮层；
  - `Resizer` 拖拽结束更新宽度后若新宽度使双栏不再满足 `canFitBothPanes`，同样按状态机收起另一侧以保护最小聊天宽度。
- [ ] 改造 `apps/web/src/App.tsx`：
  - 在 `Layout` 中调用 `useResponsivePanes()`；
  - 给中心列外层容器加上 `chat-stage` 类名。
- [ ] 改造 `apps/web/src/Sidebar.tsx`：
  - `FloatingRail` 结合 `useActivityOpen()` 计算 `companionOpen = rightOpen || activityOpen`，修正头像按钮 `aria-expanded` 与激活高亮边框。

### Step 3：流体自适应聊天列与内嵌卡片宽度升级
- [ ] 改造 `apps/web/src/index.css`：
  - 新增 `.chat-stage { container-type: inline-size; }` 与 `.chat-column { width: 100%; margin-inline: auto; max-width: min(100%, clamp(51rem, 86cqw, 61.5rem)); }`。
- [ ] 改造 `apps/web/src/Chat.tsx`：
  - 主聊顶栏、侧聊顶栏、未配模型提示、消息列表、错误/提示条、底部 `Composer` 全部切换至 `chat-column` + 对齐响应式水平内边距（`px-3.5 sm:px-6 lg:px-8`，`Composer` 为 `px-3 sm:px-6 lg:px-8`）；
  - 消息气泡与 `EditBox` 改为 `max-w-[88%] sm:max-w-[82%]`；`NeedsYou` 容器改为 `max-w-[min(100%,580px)]`。
- [ ] 改造 `apps/web/src/surface.tsx`、`apps/web/src/tasks.tsx`、`apps/web/src/chatparts.tsx`：
  - `SurfaceView` → `max-w-[min(100%,580px)]`；
  - `ApprovalCardView` → `max-w-[min(100%,540px)]`，`LearnedNote` → `max-w-[min(100%,520px)]`；
  - `ChatCard` → `max-w-[min(100%,520px)]`，`Compacted` 摘要 → `max-w-[min(100%,600px)]`。

### Step 4：门禁验证
- [ ] `pnpm --filter @nuonuo/web typecheck`
- [ ] `pnpm test apps/web/src/ apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts`
- [ ] `pnpm check`
