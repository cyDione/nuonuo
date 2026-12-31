# Technical Design — Web 端聊天区流体自适应拓宽与窗口缩放侧栏自动折叠

## 1. 模块划分

```
apps/web/src/
├── layout-responsive.ts       # [新增] 纯函数：视口断点与侧栏宽度预算状态机（零 DOM 耦合）
├── layout-responsive.test.ts  # [新增] Node 环境 Vitest 纯逻辑回归测试
├── shell.tsx                  # 接入 layout-responsive 状态机、window resize 监听与跨断点抽屉协同
├── App.tsx                    # 中心聊天舞台添加 .chat-stage 容器查询上下文
├── index.css                  # 新增 .chat-stage 与 .chat-column (clamp + cqw 流体容器宽度)
├── Chat.tsx                   # 顶栏、横幅、消息流、Composer 统一迁移至 .chat-column；气泡与卡片宽度升级
├── Sidebar.tsx                # FloatingRail 头像按钮 aria-expanded 与高亮态对齐桌面/窄窗实际展开态
├── surface.tsx / tasks.tsx / chatparts.tsx # 内嵌卡片最大宽度从 440~460px 升级至 520~600px 协调区间
```

> **工作区注意**：根目录存在用户上一轮保留的 `install.sh` 与 `package.json` 本地改动，本次任务只修改 `apps/web/` 与 `.trellis/`，严禁触碰或回滚 `install.sh` 与根 `package.json`。

---

## 2. 核心设计细节

### D1. 纯函数响应式侧栏状态机（`apps/web/src/layout-responsive.ts`）

1. **常量定义**：
   - `MOBILE_BREAKPOINT = 768`（`< 768` 为手机布局，无 `FloatingRail`）
   - `DOCK_BREAKPOINT = 1280`（`>= 1280` 为桌面常驻侧栏布局，对齐 Tailwind `xl` 与 `openPane` 的 `min-width: 1280px`）
   - `RAIL_OFFSET = 88`（`md+` 左侧悬浮胶囊栏占位）
   - `RESIZER_WIDTH = 8`
   - `MIN_CHAT_STAGE = 640`（并排展开侧栏时必须给中心聊天区保留的最小舞台宽度）
   - `PANE_LIMITS = { left: { min: 240, max: 360, initial: 280 }, right: { min: 330, max: 460, initial: 376 } }`

2. **内部持久状态 vs 对外有效状态（`PaneStoreState` → `Panes`）**：
   ```ts
   export interface PaneStoreState {
     left: number
     right: number
     /** 当前左栏开关（>=1280 为常驻左栏，768..1279 为 FloatingThreadDrawer 浮层） */
     leftOpen: boolean
     /** 当前桌面常驻右栏实际是否展开（vw < 1280 时恒为 false，促使隐藏 RightPane 卸载） */
     rightOpen: boolean
     /** 用户在桌面宽屏下期望的右栏常驻偏好（持久化到 localStorage['sa-panes-v15']） */
     desiredRightOpen: boolean
     /** 左栏在宽屏下是否因缩窗预算不足被自动折叠（用于同次会话拉回宽屏时可选恢复，或仅对右栏做自动恢复） */
     leftAutoFolded: boolean
     /** 上一次处理的视口宽度，用于识别跨 1280 / 768 断点的方向性跳变 */
     viewportWidth: number
   }
   ```
   - **纯函数 `canFitBothPanes(viewportWidth: number, left: number, right: number): boolean`**：
     `viewportWidth >= DOCK_BREAKPOINT && (viewportWidth - RAIL_OFFSET - left - right - RESIZER_WIDTH * 2 >= MIN_CHAT_STAGE)`
     （默认 `280 + 376` 下阈值为 `88 + 280 + 376 + 16 + 640 = 1400px`）。
   - **纯函数 `clampDockedWidth(viewportWidth: number, sideWidth: number, limits: { min: number; max: number }): number`**：
     确保在 `>= 1280px` 单栏展开时，即便用户曾把右栏拉到 `460px`，也不会让中心聊天舞台低于 `MIN_CHAT_STAGE`。

3. **状态转换规则（纯函数）**：
   - **`createInitialPaneState(viewportWidth: number, saved?: Partial<{ left: number; right: number; leftOpen: boolean; rightOpen: boolean }>): PaneStoreState`**：
     - `desiredRightOpen = saved?.rightOpen ?? true`
     - 若 `viewportWidth < DOCK_BREAKPOINT`：`leftOpen = false`（绝不在窄窗冷启动直接弹遮罩），`rightOpen = false`。
     - 若 `viewportWidth >= DOCK_BREAKPOINT`：
       - `rightOpen = desiredRightOpen`
       - `wantLeft = saved?.leftOpen ?? false`
       - 若 `wantLeft && rightOpen && !canFitBothPanes(viewportWidth, left, right)`：`leftOpen = false`（保护聊天宽度），否则 `leftOpen = wantLeft`。
   - **`applyViewportResize(state: PaneStoreState, nextWidth: number): { state: PaneStoreState; closeActivityDrawer: boolean }`**：
     - `wasDesktop = state.viewportWidth >= DOCK_BREAKPOINT`
     - `isDesktop = nextWidth >= DOCK_BREAKPOINT`
     - `wasTabletOrUp = state.viewportWidth >= MOBILE_BREAKPOINT`
     - `isTabletOrUp = nextWidth >= MOBILE_BREAKPOINT`
     - **Case 1：从桌面宽屏缩窄跨入 `< 1280px`（`wasDesktop && !isDesktop`）**：
       - `leftOpen = false`（防止常驻左栏瞬间变成全屏黑幕 `FloatingThreadDrawer`！）
       - `leftAutoFolded = false`
       - `rightOpen = false`（触发隐藏 `RightPane` 优雅卸载，但**保留 `state.desiredRightOpen` 不变**！）
     - **Case 2：在 `< 1280px` 内继续缩窄跨入手机 `< 768px`（`wasTabletOrUp && !isTabletOrUp`）**：
       - `leftOpen = false`
     - **Case 3：从 `< 1280px` 拉宽回到桌面 `>= 1280px`（`!wasDesktop && isDesktop`）**：
       - `leftOpen = false`（收起窄窗可能开着的 `FloatingThreadDrawer`）
       - `rightOpen = state.desiredRightOpen`（自动恢复用户的桌面右栏偏好！）
       - 返回 `closeActivityDrawer: true`（由 `shell.tsx` 同步调用 `openActivity(false)` 关闭窄窗的 `PaneDrawer` 浮层，无缝衔接常驻右栏！）。
     - **Case 4：始终在 `>= 1280px` 内缩放（`wasDesktop && isDesktop`）**：
       - 若 `!canFitBothPanes(nextWidth, state.left, state.right)`：
         - 若 `state.leftOpen && state.rightOpen`：自动折叠左栏（`leftOpen = false`, `leftAutoFolded = true`），保留 `rightOpen = true`；
         - 若 `!state.leftOpen && !state.rightOpen && state.desiredRightOpen`（例如此前因单栏区互斥临时收起了右栏，随后左栏也关了）：恢复 `rightOpen = true`。
       - 若 `canFitBothPanes(nextWidth, state.left, state.right)`（窗口拉宽到足够双栏并排）：
         - 若 `!state.rightOpen && state.desiredRightOpen`：自动恢复 `rightOpen = true`；
         - 若 `!state.leftOpen && state.leftAutoFolded`：自动恢复 `leftOpen = true, leftAutoFolded = false`。
   - **`applyTogglePane(state: PaneStoreState, side: 'left' | 'right', explicitOpen?: boolean): PaneStoreState`**：
     - 切换 `left`：
       - `nextLeft = explicitOpen ?? !state.leftOpen`
       - `leftAutoFolded = false`
       - 若 `state.viewportWidth >= DOCK_BREAKPOINT && nextLeft && state.rightOpen && !canFitBothPanes(...)`：
         - 单栏预算区互斥：自动将 `rightOpen` 置为 `false`（**注意：不修改 `desiredRightOpen`**！这样当用户随后把左栏关掉，或把窗口拉宽到 `>= 1400px` 时，`desiredRightOpen` 还能贴心恢复！）；
       - 若 `!nextLeft && state.viewportWidth >= DOCK_BREAKPOINT && !state.rightOpen && state.desiredRightOpen`：
         - 用户在单栏区临时打开左栏看了一眼后又关掉左栏 → 自动恢复此前被互斥让位的 `rightOpen = true`！
     - 切换 `right`：
       - `nextRight = explicitOpen ?? !state.rightOpen`
       - **用户显式操作右栏**：同步更新 `desiredRightOpen = nextRight`！
       - 若 `state.viewportWidth >= DOCK_BREAKPOINT && nextRight && state.leftOpen && !canFitBothPanes(...)`：
         - 单栏预算区互斥：`leftOpen = false`, `leftAutoFolded = false`。
   - **持久化策略**：写入 `localStorage['sa-panes-v15']` 时，保存 `{ left, right, leftOpen: isDesktop ? leftOpen : false, rightOpen: desiredRightOpen }`，防止在窄窗刷新后丢失用户的桌面右栏偏好或把窄窗临时浮层状态带入下次冷启动。

---

### D2. 流体自适应聊天容器与卡片比例（`index.css`, `App.tsx`, `Chat.tsx`, `surface.tsx`, `tasks.tsx`, `chatparts.tsx`）

1. **CSS Container Query 舞台与列（`apps/web/src/index.css`）**：
   ```css
   .chat-stage { container-type: inline-size; }
   .chat-column {
     width: 100%;
     margin-inline: auto;
     max-width: min(100%, clamp(51rem, 86cqw, 61.5rem));
   }
   ```
   - 兼容性：`container-type: inline-size` 与 `cqw` 在所有现代 Chromium / Electron / Safari 16+ / Firefox 110+ 原生支持且零 JS 开销；当侧栏展开/收起或拖拽 `Resizer` 改变宽度时，`.chat-column` 自动按中心舞台实际像素宽度实时丝滑伸缩！
2. **`App.tsx`**：
   - 将中心列容器（原 `<div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">`）加上 `chat-stage` 类名，并在 `Layout` 挂载 `useResponsivePanes()` hook（监听 `window` `resize`，`requestAnimationFrame` 合帧防抖，触发 `instantly(...)` 无过渡跳变或平滑收起）。
3. **`Chat.tsx` 统一列宽与气泡宽度**：
   - 主聊顶栏、侧聊顶栏、未配模型横幅、消息列表容器、错误/提示横幅、`Composer` 外层全部统一使用 `chat-column` + 一致响应式水平内边距（顶栏/消息/横幅 `px-3.5 sm:px-6 lg:px-8`，`Composer` `px-3 sm:px-6 lg:px-8`），彻底消除原本 `700px` 与 `max-w-3xl`（`768px`）错位以及 `636px` 过窄问题。
   - 助手 `Bubble`、用户消息气泡容器与 `EditBox` 最大宽度由 `max-w-[85%]` 优化为 `max-w-[88%] sm:max-w-[82%]`（窄屏更充分利用横向空间，宽屏约 `754px` 兼顾段落阅读舒适度与表格/代码块展示）。
   - `Composer` 的 `ResizeObserver` 已在监听 `textarea` 实际宽度（`widthRef.current = entry.contentRect.width`），拓宽后单行宽度估算自动适配，无需硬编码宽度。
4. **内嵌卡片协调拓宽**：
   - `Chat.tsx` 中 `NeedsYou` 外层容器：`max-w-[460px]` → `max-w-[min(100%,580px)]`
   - `surface.tsx` 中 `SurfaceView` 卡片根容器：`max-w-[460px]` → `max-w-[min(100%,580px)]`
   - `tasks.tsx` 中 `ApprovalCardView`：`max-w-[460px]` → `max-w-[min(100%,540px)]`；`LearnedNote`：`max-w-[440px]` → `max-w-[min(100%,520px)]`
   - `chatparts.tsx` 中 `ChatCard`（`mac_permission`）：`max-w-[440px]` → `max-w-[min(100%,520px)]`；`Compacted` 摘要框：`max-w-[520px]` → `max-w-[min(100%,600px)]`
5. **`Sidebar.tsx` 状态指示同步**：
   - `FloatingRail` 中引入 `useActivityOpen()`，将头像按钮 `aria-expanded` 与激活边框条件改为 `const companionOpen = rightOpen || activityOpen`，确保无论在 `>= 1280px` 还是 `< 1280px` 都能准确反映右侧伴随面板是否打开。
