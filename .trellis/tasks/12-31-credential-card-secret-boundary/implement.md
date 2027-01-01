# 实施计划（v2）：凭据卡与生成式表单秘密边界修复（12-31-credential-card-secret-boundary）

## 1. 状态、授权与阶段记录

- **授权依据**：用户已明确批准「按 v2 方案实施」。
- **当前阶段**：`Phase 2: Execute`（`in_progress`）— 首轮实施（R0）与 TaskLead 只读集成复核/隔离浏览器验收已完成；当前由 Main 复用原 Worker 会话顶层代发 **R1 局部返工实施中**，待 R1 交付后进入增量复核验收、Phase 3.3 规范同步与 Phase 3.4 提交审批。
- **基线与工作区**：`main@81d0f96` · `/Users/wuchunyu/Documents/MyProjects/nuonuo`（验证等级：`L`）。
- **会话与派工链路**：
  - **R0 首轮实施（已交付并复核）**：Worker 会话 `fcdbbc00-3e3a-49c7-92c0-9a27ed7b3ac4`（`claude-code` / `role: Worker`）。
  - **R1 返工派工（进行中）**：复用同一 Worker 会话 `fcdbbc00-3e3a-49c7-92c0-9a27ed7b3ac4`，覆盖首轮复核检出的 `BLOCK-1`～`BLOCK-4`、`N1`、`409` 冲突即时卸载输入控件，以及合成历史 `session_events` 在 Router/Worker 真实模型重放中的零秘密验证。
- **允许修改文件清单（v2 基线 + R1 增量授权）**：
  - **v2 既有允许范围**：
    - `packages/core/src/{surface,engine,credentials,review,agents,voice,prompts,index}.ts` 及 `{surface,credentials,review}.test.ts`
    - `apps/daemon/src/{app,views,data,channel-approvals,runtime,settings-tools}.ts` 及 `{app,settings-tools}.test.ts`
    - `apps/web/src/{surface.tsx,tasks.tsx,api.ts,i18n.en.ts,credentials.test.ts,surface.test.ts}`（`api.ts` 严禁折行修改 6 个单行跨端镜像 `export type`）
  - **R1 增量放行范围**：
    - `packages/core/src/proactive.ts`（`Screener.screen` 历史 `<surface_action>` 触发器读时脱敏）
    - `apps/web/src/settings/Credentials.tsx`（`useIsAdmin` 移除空 `scopes` 默认 `admin` 的 fail-open）
    - `packages/agent-runtime/src/**`（**仅限**确为现有持久化 `session_events` 重放进模型 `history()` 所需的通用可选读时投影钩子及对应测试；严禁引入 `@nuonuo/core` 逆向依赖，严格保持 `agent-runtime -> db, models` 单向分层）
- **严禁触碰与排除项**：
  - `.trellis/config.yaml`（既有无关脏修改，严禁修改或纳入提交）
  - `apps/daemon/.nuonuo-visual/`（工作区外部生成的未跟踪残留，严禁纳入提交）
  - `packages/db/src/schema.ts` / `migrations.ts`（零表结构变更，严禁清库或批量改写用户历史表）
  - `~/.nuonuo` 等真实本地运行会话与数据库
  - 未获 Main 提交/收尾授权前，严禁执行 `git commit`、`git push`、`task.py archive` 或 `add_session.py`

---

## 2. v2 分步实施清单（目标保持不变）

### Step 1：普通 `Surface` 敏感输入硬拦截、非敏感 `TextField` 摘要收敛与读时投影原语（AC-06, AC-07, AC-08）
1. 在 `packages/core/src/surface.ts` 实现并导出：
   - `detectSensitiveSurface(surface, submittedValues?)` 与 `isSensitiveSurfaceBrief(brief)`（覆盖中英文变体绑定名、全小写无分隔符复合键名、标签、占位符、卡片标题上下文及 `brief.data`；明确豁免纯 `username`/`account`/备注/`max_tokens` 等非秘密字段）。
   - `validateSurface`（默认拒绝含敏感输入的卡片）与 `synthesizeSurface`（前置拦截敏感 `brief` 并校验输出）。
   - `summarizeSurfaceResolution`：保留普通非敏感 `TextField` 的 `sanitizedValues` 与 `mergedDataModel` 传递，但不再把 `TextField` 原值拼入 `resolution.summary` 或动态按钮 `label`。
   - `projectSurfaceForRead(surface, mode: 'ui' | 'export' | 'model')`（传入 `surface.resolution?.values` 联判）与 `sanitizeSurfaceActionText(text, lookupSurface?)` / `sanitizeTriggerForRead(trigger, lookupSurface?)`：对历史敏感 `Surface` 及 `<surface_action>` 触发器做纯读时过滤（按每个 `<surface_action>` 定位紧邻上方的动作摘要行脱敏，不破坏 `<owner_message>` / `<message>` 外层包装标签，保留 `@username` 等非秘密元数据，历史敏感卡摘要标记为未存入凭据库）。
2. 在 `packages/core/src/engine.ts`：
   - `submitSurfaceAction` 落库前调用 `detectSensitiveSurface(baseSurface, input.values)`，命中即抛固定文案 `DomainError('invalid', ...)`（零 DB/触发器/收件箱/日志写入，错误绝不回显提交值）；
   - `answerAttention` 对挂有历史未提交敏感 `attention.surface` 的工单同样拦截明文提交；
   - `reply` 自动挂载工单 `pendingSurface` 前若检出历史敏感卡则安全跳过挂载（避免触发 `validateSurface` 抛错阻断正常文字回复）；`report` 在 Engine 层对 `humanAction.surface` 执行 `validateSurface` 硬校验；
   - `surfaceForRead` / `triggerLog` 覆盖 `messages.meta`、`tickets.attention` 及已提交工单的 `reports.human_action` / `tickets.latest_report`。

### Step 2：专用凭据卡脱敏、不可读契约、管理员审批门禁与精确词法守卫（AC-01, AC-02, AC-03, AC-04）
1. `packages/core/src/credentials.ts`：
   - `CREDENTIAL_SAVED_SUMMARY = '已安全保存'`；`submitRequest` 落库固定 `resolvedSummary: '已安全保存'` 与 `accountPreset: null`；`credentialRequestView` 对新旧 `status === 'submitted'` 归一化。
   - 实现纯词法 `detectSecretReadClaim(text)`（**严禁读取 `SecretStore`**，先剥离代码块/行内代码，要求明确的读取/收到动作动词与带词边界的秘密宾语同时成立，零误伤凭据卡引导语、宿主代用说明、`max_tokens` 技术讨论、否定表述与普通消息）。
2. `packages/core/src/review.ts` 与 `proactive.ts`：
   - 导出 `isCredentialApproval` 与 `isCredentialExceptionApproval`；宿主一次性例外代用（`credentialException: true`）强制 `canGrant === false`、`effectiveScope = 'once'`、不被永久授权覆盖，并在 `extractApprovalDetails` 确定性输出用途、目标、动作三要素；
   - `Reviewer.reviewPrompt` 与 `Screener.screen` 读取 `triggers` 时统一接入读时脱敏。
3. `packages/core/src/agents.ts`、`voice.ts`、`prompts.ts`、`index.ts`（及按需 `packages/agent-runtime` 可选投影钩子）：
   - Router `reply` / Worker `report` 拦截敏感 `surface_brief` 并给出真实安全分流指引（已知确切目标且受权时改调 `request_credential`，无法确定目标时引导 `open: { route: 'settings/credentials' }` 等设置页，严禁臆造目标或转存历史值）；
   - `recent()`、`triggerCard`、`trg`/`cnv`/`thread`/`ses` 召回、Worker `assignment`/`trigger` 与 `inlineContext`、`voice.ts` `latestUserText` 以及既有 `session_events` 历史重放全面接入带完整 `lookupSurface` 的读时脱敏；
   - `credential_list`（含 `include_secret: true` 确定性拒绝契约）、`request_credential` 返回 `secretReadable: false`；`reply` / `message_owner` / `report` 接入 `detectSecretReadClaim`；校准 `prompts.ts`。

### Step 3：Daemon 接口投影、`exportAll` 脱敏与 `/v1/approvals/:id` 管理员校验（AC-01, AC-03, AC-08）
1. `apps/daemon/src/app.ts`：
   - `credentialRequestViewFor` 对所有 `submitted` 强制输出 `accountPreset: null`、`resolvedSummary: '已安全保存'`、`canSubmit: false`；
   - `enrichMessage`（含 `EventHub` SSE）对 `surface` / `meta.surface` 调用 `projectSurfaceForRead(..., 'ui')`；
   - `POST /v1/approvals/:id`：对 `isCredentialApproval(existing)` 强制要求 `isAdminOf(c)`，否则返回 `403 forbidden`（即使请求 `scope: 'once'`），保留正常非凭据审批对通用 `approvals` 作用域的兼容；`approvalView` 输出 `adminOnly`。
2. `apps/daemon/src/views.ts`、`channel-approvals.ts`、`runtime.ts`、`settings-tools.ts`：
   - `ticketView`、`reportsOf`、`transcript`（传入 `lookupSurface`）接入 `Surface` 与 `<surface_action>` 读时脱敏；
   - `approvalNeedsClient` 对 `isCredentialApproval` 恒返回 `true`；
   - `<credential_ready ... secret_readable="false" />`；`get_my_settings` `credentials` 项带 `secretReadable: false`。
3. `apps/daemon/src/data.ts` `exportAll`：
   - 对导出的 `messages`、`tickets`、`reports` 中的敏感 `Surface` 执行 `projectSurfaceForRead(..., 'export')`，对 `credential_requests` 中 `status === 'submitted'` 的行归一化 `resolved_summary: '已安全保存'`、`account_preset: null`。

### Step 4：Web 前端 `SurfaceView`、`CredentialRequestCard` 折叠与严格 Fail-Closed 门禁（AC-01, AC-03, AC-05, AC-06, AC-07）
1. `apps/web/src/surface.tsx`：
   - 镜像更新后的 `detectSensitiveSurface(surface, surface.resolution?.values)`：未提交敏感卡隐藏敏感输入框与提交按钮，展示 `#/settings/credentials` 安全入口；历史已提交敏感卡展示“内容已隐藏且未存入凭据库”诚实提示与设置入口（绝不伪称已入库）；
   - 含普通非敏感 `TextField` 的卡片在 `submitted`（首次提交、刷新、跨端 SSE）及收到 **`409` 冲突响应当拍**立即清空本地文本 state、即时进入折叠完成态卸载输入框（不等待异步 refetch 才卸载）、屏蔽含文本绑定的动态标题插值，固定展示紧凑完成态 `tx('已提交')`。
2. `apps/web/src/tasks.tsx`、`api.ts`、`settings/Credentials.tsx`、`i18n.en.ts`：
   - `CredentialRequestCard` 非 `pending` / 提交 / 取消 / `409` 即时清空 `secret` + `account` + `showSecret` 并进入折叠完成态（消除状态徽标与正文重复显示两次 `已安全保存` 的 `N1` 瑕疵），不渲染 `resolvedSummary`；
   - **前端 `scopes` 严格 fail-closed**：`isCredentialRequestSubmittable`、`CredentialUseCard`、`NeedsYou`、`PlainApprovalCardView`（处理带 `card` 的 `adminOnly` 审批）、`approvalsToTickets` 及 `settings/Credentials.tsx` `useIsAdmin` 统一使用响应式 `useConnection().scopes` 且仅在 `scopes.includes('admin')` 时放行管理操作（空 `scopes: []` 或缺失 `adminOnly` 的凭据审批一律只读拦截）；
   - 同步 `apps/web/src/i18n.en.ts`，保持零漏译、零孤儿键。

---

## 3. 首轮复核证据摘要（R0）与 R1 待验矩阵

### 3.1 R0 已完成检查与隔离浏览器证据摘要
- **自动化回归（R0）**：10 个定向测试套件 `226/226` 通过；`pnpm eval` `15 passed / 3 skipped`；`git diff --check` 0 错误；`task.py validate` 通过；`.trellis/config.yaml` 未触碰，暂存区为空。
- **隔离浏览器实测（R0，独立临时 `NUONUO_HOME`，已停服并清理临时目录与标签页）**：
  - 覆盖桌面（`1280×1255`）与移动（`375×812`）视口，渲染合成旧 `submitted` 专用凭据卡、旧历史敏感 `Surface` 与普通非敏感 `TextField` `Surface`；
  - `outerHTML` 全量断言：`sk-synth-9999`、`••••9f2a`、`legacy-acct@acme.com` 与已提交普通文本 `靠窗且安静车厢-SYNTH77` 均为 `false`，完成态卡片残余 `<input>` / `<textarea>` 数量为 `0`；
  - `#/settings/credentials` 引导链接跳转正常；`375×812` 视口 `scrollWidth === 375`（横向溢出节点数 `0`）。

### 3.2 R1 阻断项闭环与 `AC-01`～`AC-08` 待验清单

| 验收编号 | R0 状态 | R1 待验重点（Worker 交付后逐项核验） |
|---|---|---|
| `AC-01` | `BLOCK`（受 `BLOCK-3` + `N1`） | 核验 `isCredentialRequestSubmittable` 在 `scopes: []` / 非 `admin` 下严格 fail-closed、`409` 当拍即时卸载 `<input>`，以及完成态不再重复渲染两次 `已安全保存`（`N1`）。 |
| `AC-02` | `PASS`（R1 回归守卫） | 复验 `credential_list`（含 `include_secret: true`）、`get_my_settings`、`request_credential`、`<credential_ready>` 保持 `account` 可读且 `secretReadable: false`。 |
| `AC-03` | `BLOCK`（受 `BLOCK-3`） | 核验 `CredentialUseCard`、`NeedsYou`、`PlainApprovalCardView`、`approvalsToTickets`、`Credentials.tsx` 均改用响应式 `useConnection().scopes` 且空 `scopes` / 非 `admin` fail-closed；复验服务端 `/v1/approvals/:id` `admin` 403 与非凭据 `approvals` 200。 |
| `AC-04` | `BLOCK`（受 `BLOCK-1`） | 核验 `detectSecretReadClaim` 必带明确读取/收到动词与词边界，确认凭据卡引导语、宿主代用说明、`max_tokens` 讨论、代码块与否定句零误伤，同时仍拦截第一人称读密错误承诺。 |
| `AC-05` | `PASS`（R1 补齐增量用例与全量 `pnpm check`） | 核验合成历史 Router/Worker 真实模型重放 `opts.prompt` 测试、前端空 `scopes`/`409` 即时卸载测试、双语 `tx`/`i18n.en.ts` 对齐及隔离浏览器增量复验。 |
| `AC-06` | `BLOCK`（受 `BLOCK-4`） | 核验 `accesstoken`/`secretkey`/`privatekey`/`access key`/`app key`/`验证码` 等变体与 `SurfaceBrief` 判敏、`Engine.report` `validateSurface`、`Engine.reply` 跳过历史敏感 `pendingSurface`、`Engine.answerAttention` 拦截旧敏感关注卡提交。 |
| `AC-07` | `PASS`（R1 核验 `409` 即时卸载） | 复验普通非敏感 `TextField` 正常提交与完成态折叠，确认 `SurfaceView` 收到 `409` 当拍即时折叠卸载输入框、历史敏感卡保持“未存入凭据库”诚实提示。 |
| `AC-08` | `BLOCK`（受 `BLOCK-2`） | 核验包装态 `<owner_message>` 下 `lines[tagIdx - 1]` 摘要行脱敏且不破坏外层标签、`lookupSurface` 覆盖 `reports`/`latest_report`、Worker `inlineContext` 脱敏、`views.ts`/`voice.ts`/`review.ts`/`proactive.ts` 全接入，以及已持久化 `session_events` 在 Router/Worker `AgentRuntime` 实际重放给模型时零秘密泄露。 |

### 3.3 R1 交付后必跑验证命令
```bash
pnpm check
pnpm eval
git diff --check
python3 ./.trellis/scripts/task.py validate 12-31-credential-card-secret-boundary
git status --short
```

---

## 4. Phase 3.3 规范同步范围预检（待 R1 验收通过后、Phase 3.4 提交前执行）

本任务变更了跨层安全契约，且现有 `.trellis/spec/web/frontend/component-and-surface.md` 仍写有旧版 `!(scopes && scopes.length > 0 && !scopes.includes('admin'))` fail-open 示例与旧“已保存”措辞，**必须在 R1 验收通过后执行 Phase 3.3 规范同步**，覆盖以下 4（+1 按需）份规范文件：
1. `.trellis/spec/web/frontend/component-and-surface.md`：修正 `scopes` 空数组 fail-open 旧代码为严格 `Boolean(scopes?.includes('admin'))` + 响应式 `useConnection().scopes`；补充 `PlainApprovalCardView` `adminOnly` 守卫、`CredentialRequestCard` 完成态固定 `'已安全保存'` 与 `409` 即时卸载、`SurfaceView` 三态（敏感阻断、历史敏感“未存入凭据库”、普通 `TextField` 完成态折叠）。
2. `.trellis/spec/core/backend/voice-structured-surface.md`：补充普通 `Surface` 禁收秘密三层硬门禁（`synthesizeSurface`/`validateSurface`/`submitSurfaceAction` + `answerAttention`/`report`/`reply`）、普通 `TextField` `summarizeSurfaceResolution` 摘要不回显原文、以及历史 `Surface` / `<surface_action>` 读时非破坏性投影契约。
3. `.trellis/spec/core/backend/security-and-memory.md`：补充 `submitRequest` / `credentialRequestView` 固定 `'已安全保存'`、`credential_list` / `get_my_settings` `secretReadable: false`（`include_secret: true -> secret_unreadable`）、零 `SecretStore` 词法守卫 `detectSecretReadClaim`、以及 `isCredentialApproval` / `isCredentialExceptionApproval` 单次不可永久授权契约。
4. `.trellis/spec/daemon/backend/auth-and-rbac.md`（及 `.trellis/spec/daemon/backend/http-sse-and-errors.md` §4 导出脱敏简注）：补充 `POST /v1/approvals/:id` 对 `isCredentialApproval` 强制校验 `admin`（保留非凭据 `approvals`）、`credentialRequestViewFor` 新旧 `submitted` 统一脱敏、以及 HTTP/SSE/`transcript`/`exportAll()` 读时投影契约。
5. `.trellis/spec/agent-runtime/backend/session-and-reliability.md`（**条件项**：仅当 R1 实际在 `packages/agent-runtime` 新增了通用可选历史重放消息投影钩子时同步记录其签名与零 `@nuonuo/core` 依赖约束）。
