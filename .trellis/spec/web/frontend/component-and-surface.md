# `@nuonuo/web` 组件、生成式卡片与安全隔离规范

## 1. 生成式卡片渲染（`apps/web/src/surface.tsx`）

- 零 `@a2ui/*` 第三方依赖，原生渲染 14 种语义组件：`Card`, `Column`, `Row`, `Divider`, `Text`, `KeyValue`, `Timeline`, `PlaceItem`, `ChoiceGroup`, `ToggleRow`, `SliderField`, `DateTimeField`, `TextField`, `ActionBar`（最大递归深度 `4`）。
- 安全 `@path` 数据模型读写拒绝 `__proto__`/`constructor`/`prototype` 并限制每段 `/^[a-zA-Z0-9_-]{1,40}$/`；支持 `${...}` 与 `@{...}` 插值及 4 个纯函数（`count`, `sum`, `daysBetween`, `currency`）。
- **一次性原子提交与 `409` 自同步**：点击 `ActionBar` 调用 `POST /v1/surfaces/:surfaceId/action`，成功后立即冻结为只读快照；若收到 HTTP `409`，清空报错并失效 `['messages']` 与 `['tickets']` 静默对齐服务端最新结果。
- `Chat.tsx` 通过 `hideSurface` 避免同一 `surfaceId` 在消息流和 `NeedsYou` 卡片中重复渲染。

## 2. 高危交互物理隔离（不可妥协）

- **高危审批（`/v1/approvals`）**：严禁交给 `SurfaceView`，始终由 `apps/web/src/tasks.tsx` 的 `NeedsYou` / `ApprovalCardView` 硬编码渲染，提交 `POST /v1/approvals/:id`（`{ approve, scope?: 'task' | 'always', note? }`）并支持 `LearnedNote` 通过 `DELETE /v1/grants/:grantId` 撤销长期授权。
- **macOS 系统权限引导（`meta.card.type === 'mac_permission'`）**：严禁交给 `SurfaceView`，始终由 `apps/web/src/chatparts.tsx` 的 `ChatCard` 硬编码渲染（使用镜像类型 `LocalApp`，由 `web-types.test.ts` 守卫）。

## 3. iframe 沙箱与视觉克制规则

- **HTML 产物预览（`apps/web/src/preview.tsx`）**：使用 `<iframe srcDoc sandbox="allow-scripts allow-popups allow-forms">`，**严禁添加 `allow-same-origin`**。
- **第三方插件窗口（`apps/web/src/settings/PluginWindow.tsx`）**：使用 `<iframe sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer">` + `postMessage` RPC 桥（`{ nuonuo: 'ask' | 'answer' }`），**严禁添加 `allow-same-origin`**。
- **设置页静默无动效**：`apps/web/src/settings/Settings.tsx` 根节点挂载 `.settings-static`（`index.css` 强制关闭全部 transition/animation），新增设置控件遵循该约束且优先复用 `settings/kit.tsx`。
- **尊重减弱动效**：`main.tsx` 将 `usePrefs().reduceMotion` 透传给 `<MotionConfig>` 与 `html[data-motion="reduce"]`，新动效组件必须服从该开关。
- **对话内搜索**：`chatparts.tsx` 的 `FindBar` 使用浏览器原生 CSS Custom Highlight API（`::highlight(find)` / `::highlight(find-current)`），无需破坏性拆分 DOM。

## 4. 浏览器只读预览与主动接管

- 右栏缩略图、打开页面成功、云桌面和任务卡「打开浏览器」均进入只读预览。用鉴权截图刷新画面。优先匹配任务对应的标签页，没有精确匹配时再回退到云桌面。轮询不切换预览目标。
- 「接管」按钮的点击事件调用 `BrowserSession.takeOver`。同一次操作只允许一个 `POST /v1/browsers/handoff`。成功后才挂载键鼠输入、可编辑地址栏和交互式云桌面。失败保留只读画面并允许重试。
- 挂载、卸载和关闭预览均不发送 `handoff`、`input` 或 `return`。`return` 可能唤醒等待中的任务。已接管的任务卡仅在明确交还时发送，已接管的临时窗口关闭时自动交还一次。
- 修改这些入口时运行 `pnpm test apps/web/src/browser-session.test.ts`。在 React StrictMode 下检查预览的请求记录、Tab 焦点和 Esc 退出，确认背景的地址栏、关闭页面按钮和抽屉不响应预览内的操作。
