# `@nuonuo/web` 组件、生成式卡片与安全隔离规范

## 1. 生成式卡片渲染（`apps/web/src/surface.tsx`）

- 零 `@a2ui/*` 第三方依赖，原生渲染 14 种语义组件：`Card`, `Column`, `Row`, `Divider`, `Text`, `KeyValue`, `Timeline`, `PlaceItem`, `ChoiceGroup`, `ToggleRow`, `SliderField`, `DateTimeField`, `TextField`, `ActionBar`（最大递归深度 `4`）。
- 安全 `@path` 数据模型读写拒绝 `__proto__`/`constructor`/`prototype` 并限制每段 `/^[a-zA-Z0-9_-]{1,40}$/`；支持 `${...}` 与 `@{...}` 插值及 4 个纯函数（`count`, `sum`, `daysBetween`, `currency`）。
- **一次性原子提交与 `409` 自同步**：点击 `ActionBar` 调用 `POST /v1/surfaces/:surfaceId/action`，成功后立即冻结为只读快照；若收到 HTTP `409`，清空报错并失效 `['messages']` 与 `['tickets']` 静默对齐服务端最新结果。
- `Chat.tsx` 通过 `hideSurface` 避免同一 `surfaceId` 在消息流和 `NeedsYou` 卡片中重复渲染。

## 2. 高危交互物理隔离与普通决策归组规范（不可妥协）

- **高危审批与 `<ApprovalFacts />` 确定性实参展示（`/v1/approvals`, `apps/web/src/tasks.tsx`）**：
  - 严禁交给 `SurfaceView`，始终由 `NeedsYou` / `ApprovalCardView` 硬编码渲染，提交 `POST /v1/approvals/:id`（`{ approve, scope?: 'task' | 'always', note? }`）并支持 `LearnedNote` 通过 `DELETE /v1/grants/:grantId` 撤销长期授权；仅当服务端 `standing === true`（非破坏性且非花钱操作）时才渲染任务级/长期授权按钮。
  - **真实参数不可替代**：`NeedsYou` 与 `ApprovalCardView` 均必须挂载 `<ApprovalFacts details={a.details} />`，直接展示服务端 `review.ts` 确定性提取的 `details.rows`（对象、动作、内容）、`details.attachments`（文件名、大小、`sha256` 前 12 位或「不存在」）与 `details.amount`；模型生成的 `card.rows` 绝不替代或覆盖 `<ApprovalFacts />`。
- **同会话普通问题归组、有效推荐与 `canWriteTasks` 延期门控（`apps/web/src/tasks.tsx`, `apps/web/src/Chat.tsx`）**：
  - `groupOwnerAsks(tickets)` 将待主人处理的工单分为 `priority`（审批、浏览器接管 `attention.kind === 'handoff'` 及无 `attention` 的受阻/失败项，逐张独立渲染，绝不被问题归组吞没）、`questions`（未延期普通问题，由 `<GroupedQuestions />` 集中渲染，每题保留各自 `ticket.id`、`attention.at` 与独立提交）与 `deferred`（带 `attentionDeferredAt` 的已稍后处理折叠组）。
  - `validRecommendation(attention)` 防御性校验 `recommended` 必须精确命中当前 `options` 或 `surface` 的 `ChoiceGroup`/`ActionBar` 选项（`handoff` 恒为 `undefined`），仅展示高亮建议与一句 `reason`，绝不自动代答或代授权。
  - **`onDefer` 权限门控与已延期去重**：由 `canWriteTaskScopes(scopes)`（`scopes.length === 0 || scopes.includes('admin') || scopes.includes('tasks:write')`）判定设备写任务权限——`Chat.tsx` 对未延期组 `askGroups.questions` **仅在 `canWriteTasks` 为真时传入 `onDefer={deferAsk}`**（仅具 `chat + tasks:read` 的只读设备传 `undefined` 不渲染点击即 `403` 的「稍后处理」按钮，其回答通过 `answerAsk` 自动回退为带 `replyTo: ticketId` 的普通对话消息）；对已延期展开组 `askGroups.deferred` **不传 `onDefer`**，且 `GroupedQuestions` 与 `NeedsYou` 内部同时施加 `onDefer && !t.attentionDeferredAt` 守卫，杜绝已延期项重复展示「稍后处理」。
- **macOS 系统权限引导（`meta.card.type === 'mac_permission'`）**：严禁交给 `SurfaceView`，始终由 `apps/web/src/chatparts.tsx` 的 `ChatCard` 硬编码渲染（使用镜像类型 `LocalApp`，由 `web-types.test.ts` 守卫）。

## 3. iframe 沙箱与视觉克制规则

- **HTML 产物预览（`apps/web/src/preview.tsx`）**：使用 `<iframe srcDoc sandbox="allow-scripts allow-popups allow-forms">`，**严禁添加 `allow-same-origin`**。
- **第三方插件窗口（`apps/web/src/settings/PluginWindow.tsx`）**：使用 `<iframe sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer">` + `postMessage` RPC 桥（`{ nuonuo: 'ask' | 'answer' }`），**严禁添加 `allow-same-origin`**。
- **设置页静默无动效**：`apps/web/src/settings/Settings.tsx` 根节点挂载 `.settings-static`（`index.css` 强制关闭全部 transition/animation），新增设置控件遵循该约束且优先复用 `settings/kit.tsx`。
- **尊重减弱动效**：`main.tsx` 将 `usePrefs().reduceMotion` 透传给 `<MotionConfig>` 与 `html[data-motion="reduce"]`，新动效组件必须服从该开关。
- **对话内搜索**：`chatparts.tsx` 的 `FindBar` 使用浏览器原生 CSS Custom Highlight API（`::highlight(find)` / `::highlight(find-current)`），无需破坏性拆分 DOM。

## 4. 浏览器只读预览与主动接管（`browser-session.ts`, `browser.tsx`, `settings/Execution.tsx`）

- 右栏缩略图、打开页面成功、云桌面、任务卡「打开浏览器」以及设置页 `settings/Execution.tsx` 云电脑「打开桌面」（调用 `POST /v1/computers/:id/desktop` 必须传 `{ viewOnly: true }`，严禁在未接管时传 `viewOnly: false` 触发 `409`）均只进入只读预览。用鉴权截图刷新画面；优先匹配任务对应的标签页，没有精确匹配时再回退到云桌面；轮询不切换预览目标。
- 「接管」按钮的点击事件调用 `BrowserSession.takeOver`。同一次操作只允许一个 `POST /v1/browsers/handoff`。成功后才进入 `'active'` 态挂载键鼠输入、可编辑地址栏和交互式云桌面（`requestCloudDesktop(computerId, false)`）；失败回退 `'preview'` 只读画面并允许重试。云桌面 `desktop:root` 在 `'active'` 态执行 `goto` 返回迁移后的新 `res.key`（如 `cloud:<id>:desktop:browser`）时，`BrowserSession.input` 同步更新 `target.key`。
- 挂载、卸载和在 `'preview'` 态关闭预览均不发送 `handoff`、`input` 或 `return`。**处于 `'active'` 接管态时（无论是任务接管还是右侧栏临时接管），点击「交还给糯糯」（`requestHandBack()`）以及点击关闭按钮 `X`、按 `Escape` 或点击背景遮罩，统一经 `BrowserSession.requestDismiss()` 返回 `'remind'` 并置 `confirmReturn: true`，强制先触发交还前表单残留检查提醒确认**（提醒检查未提交的密码、验证码、卡号或草稿，严禁在 UI 关闭动作中静默直发 `POST /v1/browsers/return` 绕过提醒；`'requesting'` / `'returning'` 过渡态下 `requestDismiss()` 返回 `'ignore'` 阻止并发关闭）。仅在用户确认交还调用 `handBack()` 且 `/v1/browsers/return` 成功后才关闭窗口（失败保持 `'active'` 保护态并提示错误）。
- 修改这些入口时运行 `pnpm test apps/web/src/browser-session.test.ts`。在 React StrictMode 下检查预览的请求记录、Tab 焦点和 Esc 退出，确认背景的地址栏、关闭页面按钮和抽屉不响应预览内的操作。

## Scenario: Browser Takeover Residue Reminder, Deterministic Approval Facts & Scoped Grouped Questions

### 1. Scope / Trigger
- Trigger: 修改 `apps/web/src/{browser-session.ts,browser.tsx,settings/Execution.tsx}` 的预览/接管/关闭状态机，或修改 `apps/web/src/{tasks.tsx,Chat.tsx}` 的审批实参渲染、多问题归组与「稍后处理」权限/去重逻辑时触发。

### 2. Signatures
- `BrowserView = { target: BrowserOpenResult; mode: 'preview' | 'requesting' | 'active' | 'returning'; error?: string; confirmReturn?: boolean }`
- `BrowserSession.requestDismiss(): 'close' | 'remind' | 'ignore'`
- `BrowserSession.requestHandBack(): void`、`BrowserSession.cancelHandBack(): void`、`BrowserSession.handBack(): Promise<boolean>`
- `ApprovalFacts({ details }: { details: ApprovalDetails | null | undefined }): JSX.Element | null`
- `canWriteTaskScopes(scopes: readonly string[]): boolean`
- `groupOwnerAsks(tickets: readonly Ticket[]): { priority: Ticket[]; questions: Ticket[]; deferred: Ticket[] }`
- `validRecommendation(attention: Ticket['attention']): { recommended: string; reason?: string } | undefined`
- `GroupedQuestions({ tickets, renderedSurfaceIds, onAnswer, onDefer, onEdit }): JSX.Element | null`

### 3. Contracts
- `BrowserDialog.dismiss()`：当 `session.requestDismiss() === 'close'`（仅 `'preview'` 或空视图）时直接零请求关闭弹窗；当返回 `'remind'`（`'active'` 接管态，含临时接管与任务接管）时留在弹窗内展示表单残留确认栏；确认后调 `session.handBack()` 发送 `POST /v1/browsers/return`。
- `Execution.tsx` `openDesktop`：固定请求 `POST /v1/computers/:id/desktop` body `{ viewOnly: true }`。
- `Chat.tsx` 问题归组与回答路由：
  - `canWriteTasks === true`：`answerAsk` 调 `POST /v1/tickets/:id/answer`（`{ option }` 或 `{ text }`），`askGroups.questions` 传 `onDefer={deferAsk}`（调 `POST /v1/tickets/:id/attention/defer`）；
  - `canWriteTasks === false`（如仅 `chat + tasks:read` 设备）：`askGroups.questions` 不传 `onDefer`，`answerAsk` 回退调用 `POST /v1/conversations/:id/messages`（带 `replyTo: ticketId`）；
  - `askGroups.deferred` 展开区始终不传 `onDefer`。

### 4. Validation & Error Matrix
- 接管申请 `POST /v1/browsers/handoff` 失败或返回 `ok: false` → 回退 `mode: 'preview'` 并写入 `view.error`，不挂载交互输入或 `viewOnly: false` 桌面流。
- 交还 `POST /v1/browsers/return` 失败 → `BrowserSession.handBack()` 返回 `false`，回退 `{ ...current, confirmReturn: false, error }` 保持 `'active'` 接管保护，不关闭弹窗。
- 服务端返回的 `attention.recommended` 未命中当前 `options` / `surface` 选项或 `kind === 'handoff'` → `validRecommendation` 返回 `undefined`，按普通问题渲染。
- `t.attentionDeferredAt` 已非空或 `onDefer === undefined` → `NeedsYou` 与 `GroupedQuestions` 均隐藏「稍后处理」按钮。

### 5. Good/Base/Bad Cases
- Good: 主人在右侧栏临时接管浏览器填写密码后误按 `Escape`（或点右上角 `X`），`requestDismiss()` 拦截关闭并弹出表单残留检查提醒，确认交还成功后才发送 `/browsers/return` 并关闭。
- Base: 仅授予 `chat + tasks:read` 的轻量配对设备查看对话归组问题时，不显示会触发 `403` 的「稍后处理」按钮，点击选项仍可通过带 `replyTo` 的聊天消息正常回答对应工单。
- Bad: 临时接管处于 `'active'` 态点 `X` 时静默直调 `/browsers/return` 跳过残留提醒；在 `Execution.tsx`「打开桌面」传 `{ viewOnly: false }` 导致未接管恒报 `409`；或对已延期的 `askGroups.deferred` 再次传入 `onDefer` 渲染重复的「稍后处理」按钮。

### 6. Tests Required
- `apps/web/src/browser-session.test.ts`：断言 `'preview'` 零请求关闭、`'active'` 态（任务接管与临时接管）点 `requestDismiss()` 均进入 `confirmReturn: true` 而不直接发 `/browsers/return`、`handBack()` 失败保留 `'active'` 态、`goto` 新键自动同步 `target.key`。
- `apps/web/src/{followup,live}.test.ts`：断言 `groupOwnerAsks` 不吞审批与接管、`validRecommendation` 剥离无效建议、`canWriteTaskScopes` 门控 `onDefer` 以及已延期项 `attentionDeferredAt` 不重复渲染延期按钮。

### 7. Wrong vs Correct
#### Wrong
```tsx
// 错误 1：active 临时接管点关闭时直接调 session.close() 静默发送 /browsers/return，绕过表单残留检查提醒
const dismiss = () => onClose()
// 错误 2：在设置页未接管时请求可交互桌面流，且无视设备 tasks:write 权限和已延期状态一律传 onDefer
api.post(`/computers/${id}/desktop`, { viewOnly: false })
<GroupedQuestions tickets={askGroups.deferred} onAnswer={answerAsk} onDefer={deferAsk} />
```
#### Correct
```tsx
// 正确 1：关闭动作统一经 requestDismiss() 路由，preview 直关，active 强制先进表单残留提醒
const dismiss = () => { if (!pending && !leaving && session.requestDismiss() === 'close') finishClose() }
// 正确 2：设置页仅请求 viewOnly: true 只读流；未延期组按 canWriteTasks 门控 onDefer，已延期组不传且组件内双重守卫 !t.attentionDeferredAt
api.post(`/computers/${encodeURIComponent(c.id)}/desktop`, { viewOnly: true })
<GroupedQuestions tickets={askGroups.questions} onAnswer={answerAsk} {...(canWriteTasks ? { onDefer: deferAsk } : {})} />
<GroupedQuestions tickets={askGroups.deferred} onAnswer={answerAsk} />
```
