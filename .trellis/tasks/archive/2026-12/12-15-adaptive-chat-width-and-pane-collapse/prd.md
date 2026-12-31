# PRD — Web 端聊天区流体自适应拓宽与窗口缩放侧栏自动折叠

## 1. 背景与问题诊断

对标主流现代 AI Web 端（Muse、ChatGPT Web，见用户提供的两张参考图），当前 Nuonuo Web 端（`apps/web`）聊天主界面存在两个明显的空间体验短板：

1. **聊天框写死过窄（实际内容宽仅 `636px`）**：
   - `Chat.tsx` 的顶栏、消息流与底部 `Composer` 全部硬编码为 `max-w-[700px] md:px-8`（`700 - 64 = 636px` 实际可用宽度），在大屏或收起侧栏后两侧空出大片留白，输入框、表格、代码块与生成式卡片显得局促逼仄。
   - 错误/提示横幅却使用了不一致的 `max-w-3xl`，而 `SurfaceView`、`ApprovalCardView`、`NeedsYou`、`ChatCard` 等卡片被限制在 `440px~460px`，与拓宽后的对话流不协调。
2. **窗口宽度变化时无侧栏自适应折叠与恢复（Resize 无响应）**：
   - `shell.tsx` 仅在页面初次加载时读一次 `window.innerWidth >= 1280`，完全没有监听窗口 `resize`。
   - 在 `1280px..1400px` 中等桌面宽度同时打开左右双栏（`88 + 280 + 376 + 16 = 760px` 外框）时，聊天区被挤压到不足 `520px`。
   - 当左栏在宽屏（`>= 1280px`）处于常驻展开态（`leftOpen: true`）时，一旦用户把浏览器窗口拉窄跨越 `1280px`（`xl` 断点），`FloatingThreadDrawer`（`max-md:hidden xl:hidden`）会突然弹出全屏黑幕遮罩（`bg-[var(--scrim)]`）盖住聊天区；反之在 `< 1280px` 打开了右侧抽屉（`activityOpen: true`）再拉宽到 `>= 1280px` 时遮罩也不会自动收起。
   - 窗口 `< 1280px` 时，`Pane side="right"` 虽然被 `max-xl:hidden` 隐藏，但 `rightOpen` 仍为 `true`，导致隐藏的 `<RightPane>` 未卸载且左侧悬浮球头像按钮 `aria-expanded` 状态失真。

---

## 2. 核心需求

### R1. 基于中心舞台容器宽度的流体自适应聊天列
- 为中心聊天舞台挂载 CSS Container Query（`.chat-stage { container-type: inline-size; }`），提供统一的 `.chat-column` 自适应宽度容器：
  - **窄屏 / 分屏窗口**：100% 铺满可用中心宽度（配紧凑响应式内边距），零无效侧边浪费。
  - **标准笔记本（如 `1440px` 且右栏展开，中心舞台约 `968px`）**：外宽自动扩展至约 `830px+`（实际内容与输入框宽约 `780px+`，较原 `636px` 拓宽约 `+23%`）。
  - **大屏显示器或收起侧栏后（中心舞台 `>= 1150px`）**：平滑扩展至舒适阅读与卡片/表格上限（外宽 `61.5rem` / `984px`，实际内容与输入框宽约 `920px`）。
- 顶栏（主聊/侧聊）、未配置模型提示条、消息列表、错误/提示条与底部 `Composer` 统一对齐 `.chat-column`。
- 协调气泡与内嵌卡片宽度：消息气泡采用响应式 `max-w-[88%] sm:max-w-[82%]`；`SurfaceView`、`NeedsYou`、`ApprovalCardView`、`LearnedNote`、`ChatCard`、`Compacted` 摘要适度放宽至 `520px~600px` 区间（`min(100%, ...)`），与拓宽后的对话流视觉协调。

### R2. 窗口缩放阶梯式自动折叠与拉宽恢复
- 引入纯函数响应式侧栏预算状态机（便于 Node Vitest 100% 覆盖测试）并在 `shell.tsx` 接入 `window` `resize` 监听：
  1. **宽屏双栏区（`vw >= 1280px` 且 `vw >= 88 + left + right + 16 + 640`）**：允许左右侧栏同时并排常驻展开。
  2. **桌面单栏保护区（`vw >= 1280px` 但不足以同时容纳双栏 + `640px` 聊天区）**：
     - 窗口从宽屏拉窄进入该区间且左右栏同时开着时，**自动优先折叠左栏**（`ThreadPanel`），保留右栏并确保聊天区至少拥有 `>= 640px` 舒适宽度；
     - 在该区间内手动点开左栏时**自动互斥收起右栏**，手动点开右栏时**自动互斥收起左栏**，绝不把聊天区挤扁（因互斥或缩放自动收起的右栏不覆盖用户的宽屏偏好 `desiredRightOpen`，待左栏关掉或窗口拉宽时可顺滑恢复，或保持清晰可预期的用户意图）。
  3. **紧凑 / 平板区（`768px <= vw < 1280px`）**：
     - 窗口从 `>= 1280px` 拉窄跨过 `1280px` 瞬间：**立即自动收起常驻 `leftOpen`**（彻底杜绝突然弹出 `FloatingThreadDrawer` 黑幕遮罩），并将有效 `rightOpen` 置为 `false`（让隐藏的 `<RightPane>` 真正卸载，同时保留用户的桌面偏好 `desiredRightOpen`）。
     - 在 `< 1280px` 区间内，用户仍可正常点击「主聊 ⌄ / 对话」或 `⌘\` 主动呼出浮层 `FloatingThreadDrawer`，也可点击糯糯头像呼出 `PaneDrawer`。
     - 当窗口重新拉宽回到 `>= 1280px` 时：**自动关闭窄窗浮层 `PaneDrawer` / `FloatingThreadDrawer`**，并按用户保存的桌面偏好 `desiredRightOpen` **自动恢复右侧栏常驻展开**。
  4. **手机窄屏区（`vw < 768px`）**：跨越 `< 768px` 时自动重置 `leftOpen = false`。
- 修复 `Sidebar.tsx` `FloatingRail` 头像按钮的展开高亮态：在 `>= 1280px` 反映 `rightOpen`，在 `< 1280px` 反映 `useActivityOpen()`。

---

## 3. 架构红线与约束

1. **零新增依赖、零 `@nuonuo/*` 依赖**：仅使用原生 CSS Container Queries + React 19 `useSyncExternalStore` + TypeScript。
2. **保留既有性能与安全护栏**：不回退上一轮 `Composer` 输入状态隔离、`MemoMarkdown`、`Pane` `usePresence` 延迟卸载、`vite.config.ts` `base: './'` 与按需拆包；不触碰仓库根目录下未提交的 `install.sh` 与 `package.json`。
3. **双语 i18n 与镜像类型守卫**：不折行 5 个单行镜像联合类型；若有任何文案变动必须走 `tx(...)` 并同步 `i18n.en.ts`。

---

## 4. 验收标准（Acceptance Criteria）

1. **视觉与自适应宽度达标**：
   - `1440px` 窗口（右栏开）：聊天输入框与消息流实际内容宽达到 `~780px+`（原 `636px`）；
   - `1440px+`（侧栏收起）或 `1920px+` 宽屏：聊天列平滑扩展至 `~920px` 内容宽（外宽 `~984px`），顶栏、消息流、提示条与 `Composer` 左右边缘严丝合缝对齐；
   - `< 768px` 移动端：100% 铺满无横向溢出。
2. **窗口缩放自动折叠与恢复零瑕疵**：
   - `1600px` 双栏全开 → 缩至 `1320px`：左栏自动折叠，聊天区不被挤压；
   - `1320px` 单栏区点开左栏 → 右栏自动互斥收起；
   - `1440px`（左栏或右栏开）→ 缩至 `1024px`：零黑幕遮罩突袭，`Pane` 内部隐藏子树自动卸载，聊天区占满中心；
   - `1024px` → 拉回 `1440px`：若用户未手动关过右栏，右栏自动恢复常驻展开（且窄窗期间若打开过 `PaneDrawer` 会自动关闭浮层转回常驻右栏）。
3. **测试与门禁 100% 绿灯**：
   - 新增 `apps/web/src/layout-responsive.test.ts` 覆盖全部缩放阶梯、互斥切换、跨断点防遮罩与拉宽恢复纯逻辑测试；
   - `pnpm check` 全绿通过。
