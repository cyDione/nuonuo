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
- **凭据输入卡 `<CredentialRequestCard />` 与凭据使用确认卡 `<CredentialUseCard />`（`apps/web/src/tasks.tsx`, `apps/web/src/Chat.tsx`）**：
  - 严禁交给 `SurfaceView`、普通聊天消息或 `/v1/tickets/:id/answer`，始终硬编码独立渲染并仅提交 `POST /v1/credential-requests/:id/{submit,cancel}`；同一 `crq_*` 在 `Chat.tsx` 消息流与 `NeedsYou` 间通过 `hideCredentialIds` 去重。
  - `isCredentialRequestSubmittable(view, useConnection().scopes)` 与 `credentialApprovalScopes(a)` 必须严格 **fail-closed**：非 `admin` `scopes`（即使 `canSubmit` 缺省）一律只渲染只读提示、零 `<input>` 表单闪现；`credentialUse` 审批仅在 `a.standing === true` 时显示「永久允许」，`standing` 为 `false` 或 `undefined`（外部写操作、花钱操作或残缺载荷）一律只显示「仅本次」与「取消」。
- **同会话普通问题归组、有效推荐与 `canWriteTasks` 延期门控（`apps/web/src/tasks.tsx`, `apps/web/src/Chat.tsx`）**：
  - `groupOwnerAsks(tickets)` 将待主人处理的工单分为 `priority`（审批、**含待填凭据卡 `pendingCredentialRequests(t).length > 0` 的工单**、浏览器接管 `attention.kind === 'handoff'` 及无 `attention` 的受阻/失败项，逐张独立渲染，绝不被问题归组吞没或落入 `/answer` 明文输入框）、`questions`（未延期普通问题，由 `<GroupedQuestions />` 集中渲染，每题保留各自 `ticket.id`、`attention.at` 与独立提交）与 `deferred`（带 `attentionDeferredAt` 的已稍后处理折叠组）。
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

## Scenario: Hardcoded Credential Cards, Non-Admin/Standing Fail-Closed Guards & Ask Grouping Isolation

### 1. Scope / Trigger
- Trigger: 修改 `apps/web/src/{api.ts,tasks.tsx,Chat.tsx,RightPane.tsx,settings/Credentials.tsx,settings/Mcp.tsx,i18n.en.ts}` 中凭据设置页、`<CredentialRequestCard />`、`<CredentialUseCard />`、`groupOwnerAsks` 或跨端镜像类型/双语文案时触发。

### 2. Signatures
- `defaultCredentialPolicy(): CredentialPolicy`（恒返回 `'ask'`）
- `isCredentialRequestSubmittable(r: Pick<CredentialRequestView, 'status' | 'canSubmit'>, scopes?: readonly string[]): boolean`
- `credentialRequestGrantOptions(target: CredentialTarget): CredentialGrantScope[]`
- `credentialApprovalScopes(a: { standing?: boolean; credentialUse?: boolean }): ('once' | 'always')[]`
- `pendingCredentialRequests(t: Pick<Ticket, 'credentialRequests'>, hiddenIds?: ReadonlySet<string>): CredentialRequestView[]`
- `CredentialRequestCard({ request }: { request: CredentialRequestView }): JSX.Element`

### 3. Contracts
- **物理隔离与前端秘密瞬态存储**：
  - `<CredentialRequestCard />` 与 `SurfaceView`/Markdown 物理隔离，确定性展示服务端 `用途`、`服务`、`绑定域名` 与 `目标类型`；`vault` 目标提供「仅本次」（默认）与「永久允许」双选及边界说明，`source`/`plugin`/`mcp` 目标仅展示对应连接保存说明，不伪造 `vault` 授权范围选项。
  - `secret` 仅存组件局部 `useState('')`（默认 `type="password"`、`autoComplete="off"`），提交、取消、收到 `409` 或 `status` 非 `'pending'` 时立即置空，绝不进入 URL、`localStorage`、聊天发送框或普通 DOM 文本；`credentialSecretHint` 对 `login` 恒返回 `'••••••'`。
  - `settings/Credentials.tsx` 新建默认 `ask`，修改 `hosts` 强制要求重填密钥并将策略回退 `'ask'`；`settings/Mcp.tsx` 原样保留未修改的 `'••••••'` 掩码行；授权变更或撤销（`RightPane.tsx`、`LearnedNote`、`CredentialUseCard`）同步失效 `['grants']` 与 `['credentials']`。
- **`groupOwnerAsks` 防吞卡（`S3-B1`）**：
  - `groupOwnerAsks` 在检查 `attentionDeferredAt` 与归入 `questions` 之前，必须将 `pendingCredentialRequests(t).length > 0` 归入 `priority`，确保 Worker 同时带 `attention` 时仍由 `NeedsYou` 渲染 `<CredentialRequestCard />` 而不会落入 `GroupedQuestions` 暴露 `/tickets/:id/answer` 明文输入框；右侧栏 `ActivityTab` 等待项 `detailLine` 同步回退展示 `pendingCredentialRequests(t)[0]?.title`。
- **`scopes` 与 `standing` 双重 Fail-Closed（`S3-B2`）**：
  - `isCredentialRequestSubmittable(view, scopes)`：必须显式 `hasAdminScope(scopes)`（`scopes.includes('admin')`）；`r.status !== 'pending'`、`r.canSubmit === false`、`scopes` 为 `undefined`/`[]`/未知或不含 `admin` 时一律返回 `false`，绝不闪现 `<input>` 表单。
  - `credentialApprovalScopes(a)`：`credentialWrite` 或 `credentialException` 恒返回 `['once']`；仅当 `credentialUse && standing === true` 时返回 `['once', 'always']`，`standing` 为 `false`/`undefined` 仅返回 `['once']`。
  - `isCredentialApprovalItem(a)` 覆盖 `adminOnly`、`credentialUse`、`credentialWrite`、`credentialException`、`input.credentialId`/`credential_id` 及 `tool` 为 `credential_fetch`/`browser_fill_credential`；`NeedsYou` 先于 plain `card` 分支路由凭据审批，`approvalsToTickets` 同步映射 `credentialWrite`/`Exception`/`Id`/工具名到 `credentialUse` 与 `adminOnly`。
- **单行镜像类型与双语软件文案**：
  - 修改 `apps/web/src/api.ts` 时保持 `ProviderKind`、`RoleId`、`FeedIcon`、`LocalApp` 等单行 `export type` 不折行；所有新增中文文案使用简洁常规软件用语（无 AI 自述）、以静态字面量 `tx('...')` 包裹并同步 `apps/web/src/i18n.en.ts` 的 `{0}`/`{1}` 占位符。

### 4. Validation & Error Matrix
- 提交或取消凭据卡/凭据审批收到 HTTP `409 Conflict`（他端已提交或请求已过期） → `isConflictError(e)` 立即清空本地 `secret`、`account`、`showSecret` 并卸载表单（凭据卡显示 `正在同步最新状态…`，Surface 立即锁定完成态），同时失效 `['messages']`、`['tickets']`、`['approvals']`、`['credentials']`、`['grants']` 对齐服务端真实只读快照，绝不先保留输入框再重取。
- 非 `admin` 设备查看设置页 `#/settings/credentials` 或对话内待填 `<CredentialRequestCard />` → 直接展示只读提示文案，不渲染任何表单 `<input>`，不发起触发 `403` 的管理请求。
- 编辑已保存凭据修改绑定域名但未重填密钥 → 前端提交前直接拦截提示，与服务端 `400` 校验一致。

### 5. Good/Base/Bad Cases
- Good: Worker 调用 `request_credential` 并以 `report(status: 'waiting', human_action)` 挂起，`groupOwnerAsks` 将其放入 `priority` 渲染 `<CredentialRequestCard />`；管理员在桌面端选择「仅本次」保存后原地冻结为单次 `已安全保存`，手机端只读卡片同步且不显示账号/hint/原始摘要。
- Base: `/v1/approvals` 降级合成或外部写/花钱凭据审批携带 `standing: false`（或缺省 `standing`），`credentialApprovalScopes` 仅返回 `['once']`，界面不渲染「永久允许」。
- Bad: `groupOwnerAsks` 漏判 `pendingCredentialRequests` 导致工单落入 `GroupedQuestions` 诱使用户把密钥输进明文回答框；`isCredentialRequestSubmittable` 仅判 `canSubmit !== false` 导致非 `admin` 设备收到缺省字段时闪现密码框；或 `credentialApprovalScopes` 写 `a.standing === false ? ['once'] : ['once', 'always']` 在 `undefined` 时 fail-open。

### 6. Tests Required
- `apps/web/src/credentials.test.ts` & `apps/web/src/route.test.ts`：断言默认 `'ask'`、`login` 恒掩码、`vault` vs `source`/`plugin`/`mcp` 选项隔离、非 `admin` `scopes` 且 `canSubmit: undefined` 时只读无 `<input>`、`standing: false | undefined` 隐藏「永久允许」、`groupOwnerAsks` 含待填凭据卡 + `attention` 归入 `priority`、`409` 判定、MCP `'••••••'` 行解析保留及 `#/settings/credentials` 路由解析。
- `apps/daemon/src/{harness,web-types}.test.ts`：断言 `tx()` / `i18n.en.ts` 100% 覆盖与占位符一致、`SETTINGS_TABS` 与 `OpenLink` 同步、单行镜像 `export type` 与零后端依赖。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：groupOwnerAsks 漏判 pendingCredentialRequests，导致带 attention 的工单落入 GroupedQuestions 明文回答框
if (t.approvals.length > 0 || t.attention?.kind === 'handoff' || !t.attention) { priority.push(t); continue }
// 错误 2：canSubmit 与 standing 在 undefined 时 fail-open，非 admin 闪现表单且残缺载荷暴露「永久允许」
export const isCredentialRequestSubmittable = (r: Pick<CredentialRequestView, 'status' | 'canSubmit'>) => r.status === 'pending' && r.canSubmit !== false
export const credentialApprovalScopes = (a: { standing?: boolean; credentialUse?: boolean }) => !a.credentialUse ? [] : a.standing === false ? ['once'] : ['once', 'always']
```
#### Correct
```ts
// 正确 1：待填凭据卡工单一律归入 priority 走 NeedsYou 硬编码卡片
if (t.approvals.length > 0 || pendingCredentialRequests(t).length > 0 || t.attention?.kind === 'handoff' || !t.attention) { priority.push(t); continue }
// 正确 2：显式 admin 与 standing === true 双重 fail-closed
export const hasAdminScope = (scopes?: readonly string[]) => Array.isArray(scopes) && scopes.includes('admin')
export const isCredentialRequestSubmittable = (r: Pick<CredentialRequestView, 'status' | 'canSubmit'>, scopes?: readonly string[]) =>
  r.status === 'pending' && r.canSubmit !== false && hasAdminScope(scopes)
export const credentialApprovalScopes = (a: { standing?: boolean; credentialUse?: boolean; credentialWrite?: boolean; credentialException?: boolean }) =>
  !a.credentialUse && !a.credentialWrite && !a.credentialException ? [] : (a.credentialWrite || a.credentialException || a.standing !== true) ? ['once'] : ['once', 'always']
```


## Scenario: Strict Admin Fail-Closed, Credential Completion/409 Unmount & Surface Three-State Rendering (R1)

### 1. Scope / Trigger
- Trigger: 修改 `apps/web/src/{api.ts,tasks.tsx,surface.tsx,settings/Credentials.tsx,i18n.en.ts}` 中凭据卡/凭据审批/凭据设置页权限门禁、完成态或普通生成式 Surface 渲染时触发。

### 2. Signatures
- `hasAdminScope(scopes?: readonly string[]): boolean`
- `isCredentialApprovalItem(a): boolean`
- `isCredentialRequestSubmittable(r, scopes): boolean`
- `credentialApprovalScopes(a): ('once' | 'always')[]`
- `detectSensitiveSurface(surface, submittedValues?): { hasSensitiveInput: boolean; sensitiveBinds: string[]; sensitiveComponents: string[] }`
- `SurfaceView({ surface }: { surface: NuonuoSurface }): JSX.Element`

### 3. Contracts
- **显式 `admin` 与响应式权限**：`Credentials`、`<CredentialRequestCard />`、`<CredentialUseCard />`、`NeedsYou` 凭据分支全部要求 `hasAdminScope(scopes)`；`[]`、`undefined`、`['approvals']` 等一律只读提示（凭据卡 `请在管理员设备填写此凭据`、审批 `请在管理员设备确认此凭据操作`、设置页 `请在管理员设备查看和管理凭据`），并随 `useConnection()` 权限变化即时切换。普通非凭据审批仍保留通用 `approvals` 单次批准。
- **凭据审批入口全覆盖**：`isCredentialApprovalItem` 依据 `adminOnly`、`credentialUse`/`credentialWrite`/`credentialException`、`input.credentialId`/`credential_id` 及 `tool` 名识别；`NeedsYou` 在 plain `card` 分支之前处理凭据审批；`approvalsToTickets` 将上述字段映射为 `credentialUse` 与 `adminOnly`。
- **凭据卡完成态与 409**：`submitted` 仅展示一次 `tx('已安全保存')`（头部不再重复状态标签），绝不渲染 `account`/`secretHint`/`secret`/原始 `resolvedSummary`；`cancelled`/`expired` 显示 `已取消`/`已过期` 与原因，不误报保存。提交/取消/409 立即清空 `secret`、`account`、`showSecret`；409 在重取前即卸载表单并展示 `tx('正在同步最新状态…')`，待服务端状态回传后同步真实完成态。
- **Surface 三态**：
  1. 识别为敏感表单（`detectSensitiveSurface` 命中 `components`、卡片上下文、`resolution.summary/label` 或 `dataModel`/`resolution.values` 键）：未提交时不渲染任何敏感 `<input>`/`<textarea>`/提交按钮，展示阻断提示与 `#/settings/credentials` 入口；历史已提交展示“内容已隐藏且未存入凭据库”诚实提示与设置入口，绝不显示 `已安全保存`。
  2. 普通含 `TextField` 且 `submitted`：清空本地文本绑定值，卸载输入框；标题/副标题/徽标使用剔除文本绑定后的模型求值；底部只显示一次紧凑 `tx('已提交')`，不显示原值；409 立即锁定完成态并清空卸载，再随查询同步真实状态。
  3. 无 `TextField` 的普通交互/展示卡片：保持原交互与完成态展示。

### 4. Validation & Error Matrix
- 任意凭据入口在 `scopes=[]` / 未知 / `['approvals']` → 只读提示、零 `<input>`、零批准按钮、不发管理请求；切换为 `['admin']` 后同一组件响应式出现表单/按钮。
- 凭据卡或 Surface 提交收到 `409` → 立即清空卸载并显示同步态；凭据卡不得残留输入框或先展示旧摘要。
- 历史敏感 Surface 或摘要含秘密信号/通用 `@value` 的 Surface → 不渲染原秘密，给出设置入口；普通非敏感 `TextField` 正例仍可输入并提交。

### 5. Good/Base/Bad Cases
- Good: 桌面与 375×812 移动视口下，`[]`/`approvals` 设备看到只读凭据卡/审批/设置页，切换 `admin` 后出现表单；凭据卡 409 后输入框立即消失，同步后只出现一次 `已安全保存`。
- Base: 普通含备注 `TextField` 的表单提交后，输入框卸载、只出现一次 `已提交`，无动态标题泄漏备注原文。
- Bad: 凭据审批带 `card` 时先走 plain 审批分支导致非管理员看到按钮；`scopes=[]` 被当作本机管理员而渲染密码框；409 后先保留输入框等待 refetch。

### 6. Tests Required
- `apps/web/src/credentials.test.ts` & `apps/web/src/surface.test.ts`：断言 `[]`/未知/`approvals` fail-closed、`admin` 显示表单与审批按钮、`credentialUse/write/exception/id/tool` 推断、`approvalsToTickets` 映射、取消/过期不误报保存、`已安全保存` 仅一次、Surface 三态与单次 `已提交`。
- 隔离浏览器（真实组件 + 合成数据）：桌面与 375×812 覆盖 `[]`/`approvals`/`admin`、409 即时卸载同步、`#/settings/credentials` 跳转与零横向溢出。

### 7. Wrong vs Correct
#### Wrong
```tsx
const isAdmin = scopes.length === 0 || scopes.includes('admin') // [] 被误判为管理员
if (t.approvals[0]?.card) return renderApprovalCard(t) // 凭据审批带 card 时绕过 admin 门禁
```
#### Correct
```tsx
const isAdmin = hasAdminScope(scopes) // 仅显式 admin
if (first && isCredentialApprovalItem(first)) return <CredentialUseCard a={first} onLearned={onLearned} />
if (first?.card) return renderApprovalCard(t, { onEdit, onLearned })
```
