# 凭据卡与生成式表单秘密边界修复（v2）

## Goal

彻底阻断普通生成式交互卡片（`SurfaceView`）收集、落库、回显与向模型投递秘密的主路径，同时修复专用凭据输入卡（`CredentialRequestCard`）完成态摘要暴露、历史记录回读/导出重放及凭据/例外代用审批的管理员权限边界，确保模型可读非秘密账号元数据但绝不接触、披露或伪称已读取密码、API Key、Token 等秘密明文。

## Background & Root Causes (v2)

1. **主因路径（截图复现链路）——普通生成式 `SurfaceView` 收集并回显秘密**：
   - `packages/core/src/surface.ts` 与 `apps/web/src/surface.tsx` 未禁止普通 `TextField` 收集密码 / API Key / Token；提交后 `summarizeSurfaceResolution`（`surface.ts:744-759`）拼出 `提交（用户名: … · API Key: …）`，`Engine.submitSurfaceAction`（`engine.ts:779-876`）将其写入 `messages.meta.surface`（`dataModel`、`resolution`）与 `triggers`（`text`、`meta.values`）并直投 Router/Worker，`agents.ts:172` `recent()` 再注入后续模型上下文，前端 `surface.tsx:676,760` 同时保留输入框原值与底部绿色勾选明文摘要。
2. **次因路径——专用凭据卡完成态摘要泄露**：
   - `credentials.ts` `submitRequest` 将 `account` 与 `secretHint`（含长 API Key 末 4 位）写入 `resolvedSummary`，`app.ts` `credentialRequestViewFor` 与 `tasks.tsx` `CredentialRequestCard` 完成态透传并渲染该摘要。
3. **历史数据回读与导出重放**：
   - 旧 `submitted` 凭据请求、历史敏感 `Surface`、关联 `<surface_action>` `triggers` 在 `/v1/messages*`、`/v1/tickets*`、SSE、`recent`/`recall`、`transcript` 及 `apps/daemon/src/data.ts:86` `exportAll` 中仍会原样重放或导出已识别的敏感字段。
4. **宿主代用审批的管理员边界与模型契约**：
   - `apps/daemon/src/app.ts:1113` `POST /v1/approvals/:id` 允许仅具通用 `approvals` 作用域的非管理员设备做单次批准，未能限制只有管理员设备才可批准凭据使用与宿主一次性明文代用例外；同时模型侧需在代码契约层明确秘密不可读且不得错误声称“已收到/读到密钥”。

## Constraints & Scope Boundaries

- **基线与现场保护**：`main@81d0f96`，主工作区 `/Users/wuchunyu/Documents/MyProjects/nuonuo`；严禁触碰既有无关修改 `.trellis/config.yaml`。
- **不擅自清库或批量改写历史**：
  - 严格区分三类数据：① **未来防泄漏**（生成/校验/提交硬拦截，零秘密落库）；② **结构化旧卡与导出读时过滤**（对旧 `submitted` `credential_requests`、历史敏感 `Surface`、关联 `<surface_action>` `triggers`/`session_events` 及 `exportAll` 做读时投影脱敏，不执行破坏性批量清库或历史覆写）；③ **历史自由自然语言纯文本聊天、外部进程日志及已发往第三方外部渠道的内容**（属本期非回写边界，不擅自篡改用户历史对话正文）。
- **安全与架构红线**：
  - 不新增任何通用读密或向模型披露秘密原文的接口；无法由宿主在绑定边界内安全代用的场景一律走人工处理（设置页或浏览器接管），严禁臆造凭据目标或把历史普通表单中的值静默转存进 `SecretStore`。
  - **严禁为拦截错误措辞批量从 `SecretStore` 取出全部密钥扫描，也严禁用输出正则掩盖输入侧泄露**；若用代码拦截模型“已收到/读到密钥”错误声称，必须保证正常否定说明、技术讨论/代码块与普通日常消息零误伤。
  - Web 新增/修改中文界面文案遵循简洁常规软件用语，走静态 `tx('...')` 并同步 `apps/web/src/i18n.en.ts`（零漏译、零孤儿键）。

## Verification Scope

- **验证等级**：`L`（跨 `core`、`daemon`、`web` 的生成式表单输入边界、读时投影、导出脱敏与 RBAC 审批门禁）。
- **必验范围**：合成数据复现截图路径与旧历史测试（核验真实模型入参、持久化投递、跨端同步、导出与普通非敏感表单正例）、`pnpm eval`、`pnpm check`、隔离临时环境浏览器验收（绝不读取实际用户会话）、`git diff --check`、`task.py validate`。

## Acceptance Criteria

- [ ] **AC-01（专用凭据卡完成态折叠与新旧摘要脱敏）**：`CredentialVault.submitRequest` 落库 `resolvedSummary` 固定为 `'已安全保存'` 并置 `accountPreset: null`（`vault` 目标先将账号写入 `credentials.account` 元数据）；`credentialRequestView` 与 `credentialRequestViewFor` 对所有新旧 `status === 'submitted'` 记录（含 `admin` 与非 `admin`）统一输出 `accountPreset: null`、`resolvedSummary: '已安全保存'`、`canSubmit: false`；`<CredentialRequestCard />` 在非 `pending` / 提交 / 取消 / `409` 时清空本地 `secret`、`account`、`showSecret` 并卸载全部 `<input>`，完成态仅展示标题、图标、`tx('已安全保存')`（及 `vault` 非秘密授权范围），绝不显示 `account`、`secretHint`、`secret` 或原始 `resolvedSummary`。
- [ ] **AC-02（保留非秘密账号元数据与秘密不可读系统契约）**：`credential_list` 与 `get_my_settings`（`credentials` 域）继续返回 `account`、`hosts`、`policy`、`hasSecret` 等非秘密元数据（不含 `secret`、`secretRef`、`secretHint`），显式声明 `secretReadable: false`、`secretAccess: 'host_only'`；模型传入 `credential_list({ include_secret: true })` 询问/请求读取密钥时，确定性返回 `ok: false`、`code: 'secret_unreadable'`、`secretReadable: false`；`request_credential` 返回体、`<credential_ready secret_readable="false" />` 及会话上下文凭据卡状态标记均明确不可读且零秘密注入；不新增通用读密接口。
- [ ] **AC-03（普通凭据审批、宿主一次性例外代用与 `/v1/approvals/:id` 管理员门禁）**：普通凭据使用沿用默认询问 / 仅本次 / 永久允许、精确绑定域名、外部写操作与付款独立单次审批；确须由宿主一次性明文代用的例外必须走管理员单次批准卡（确定性展示用途、目标与动作，`canGrant === false` 不可被永久授权覆盖，且绝不向模型披露秘密原文；无法安全代用则引导人工处理）；`apps/daemon/src/app.ts:1113` `POST /v1/approvals/:id`（及渠道审批）在服务端强制校验仅 `admin` 作用域可批准凭据使用与例外代用审批（非 `admin` 即使传 `once` 也返回 `403 forbidden`），同时完整保留通用 `approvals` 作用域对正常非凭据审批的单次批准能力。
- [ ] **AC-04（零批量取密前提下的精确防误承诺代码边界）**：严禁批量读取 `SecretStore` 密钥，也不用输出正则掩盖输入泄露；仅以纯词法/句法规则在 Router `reply` / `message_owner` 与 Worker `report` 代码层拦截助手第一人称声称“我已收到/拿到/读到你填写的 API Key / 密码 / 密钥 / Token”（返回 `ok: false, code: 'secret_unreadable'`），且确保正常否定表述（“无法读取/看不到/不接触”）、技术讨论/代码块与普通消息完全不受影响；同步校准 `prompts.ts` 与 `agents.ts` 提示词。
- [ ] **AC-05（双语文案、375x812 适配、合成复现测试与隔离浏览器验收）**：双语 `tx(...)` 与 `i18n.en.ts` 零漏译零孤儿键；`375x812` 窄屏无横向溢出；以合成测试数据完整复现截图路径与旧历史，覆盖真实模型 `prompt` 入参断言、持久化/投递零泄漏、跨端/`409` 及普通非敏感表单正例；在隔离临时目录完成浏览器渲染核验，不触碰真实用户数据与 `.trellis/config.yaml`。
- [ ] **AC-06（新增 · 普通生成式 `Surface` 禁收秘密与真实安全入口分流）**：
  - 服务端在生成（`synthesizeSurface`）、校验（`validateSurface`）与提交（`Engine.submitSurfaceAction` / `POST /v1/surfaces/:id/action`）三处基于可信定义（组件 `bind`、`label`、`placeholder`、`id`、卡片 `title`/`subtitle`/文本及 `SurfaceBrief.goal`，覆盖中英文密码 / API Key / Token / Secret / 私钥 / 口令等变体）强制拒绝收集秘密；
  - 旧客户端或直调 API 提交敏感 `Surface` 时，服务端在落库前硬拒绝（HTTP `400`），**零写入** `triggers`、`messages`、`tickets`、`session_inbox`、日志或模型上下文，且**错误消息绝不回显任何提交值**；
  - 前端 `SurfaceView` 对未提交的敏感表单不渲染敏感输入框与提交动作；系统提供真实可用安全入口：已知确切绑定目标（且满足主人直聊/受权工单条件）走管理员专用 `request_credential`，无法安全确定目标时严禁臆造目标或静默转存历史值，统一引导至 `#/settings/credentials`（或对应设置页）手动完成。
- [ ] **AC-07（新增 · 普通非敏感表单保持功能、文本输入完成态折叠与历史敏感卡诚实状态）**：
  - 普通非敏感 `Surface`（含选择器、开关、滑块、日期及普通备注类 `TextField`）功能正常；
  - 凡含 `TextField` 的普通 `Surface` 进入完成态后（首次提交、刷新、跨端 SSE 同步、`409` 冲突自同步）统一折叠文本输入控件为固定状态（如 `tx('已提交')`），卸载输入框且不渲染原始输入值或含输入值的动态插值标题/副标题/徽标，`summarizeSurfaceResolution` 亦不再把 `TextField` 原文拼入 `resolution.summary`；
  - 历史已提交的敏感 `Surface` 展示“旧表单敏感内容已隐藏，且未存入凭据库”提示及 `#/settings/credentials` 入口，绝不伪称“已安全保存/已入库”。
- [ ] **AC-08（新增 · 旧请求、历史敏感 `Surface`、触发器回读与 `exportAll` 读时过滤）**：
  - 在不擅自清库或批量改写用户历史库表的前提下，对旧 `submitted` 凭据请求、历史敏感 `Surface`（`messages.meta.surface`、`dataModel`、`resolution.values`、`resolution.summary`、`tickets.attention.surface`、`reports.humanAction.surface`、`/v1/messages*`、`/v1/tickets*`、SSE `EventHub`）、关联 `<surface_action>` `triggers` / `recent()` / `recall`（`trg`、`cnv`、`thread`、`tkt`、`ses`）/ `transcript` / `voice` 回读，以及 `apps/daemon/src/data.ts:86` `exportAll` 导出实施统一读时投影过滤，不再重放或导出已识别的敏感秘密值，同时保留非秘密用户名/账号元数据供必要使用。
