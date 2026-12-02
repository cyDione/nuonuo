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
