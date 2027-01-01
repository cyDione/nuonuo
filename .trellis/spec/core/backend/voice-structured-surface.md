# `@nuonuo/core` 声带层、结构化输出与生成式卡片规范

## 1. Prompt 与代码的职责分工

- `packages/core/src/prompts.ts` 与 `packages/core/src/voice.ts` 负责**语感、节奏、人格与决策倾向**。
- 输出格式校验（`structured.ts` + Zod）、安全红线（`review.ts` / `gate.ts` / `access.ts`）与重试恢复（`agents.ts` / `runtime.ts`）**必须由代码强制保证**，禁止只写在 Prompt 里。

## 2. 脑声分相声带层（`packages/core/src/voice.ts`）

将 Phase A（带工具的 Router 决策脑）与 Phase B（**零工具**、`voice` 模型层、`reasoning: 'none'`、默认温度 `0.88`、超时 `6_000ms` 的 `VoiceRenderer` 声带）解耦：

- **0ms 智能旁路（`shouldBypassVoice`）**：非聊天渠道、`detailed: true`、带 `ticketId` 的任务汇报、含代码块/Markdown 表格/`#` 标题/>=2 项列表或超 360 字符的正文直接跳过声带并单气泡发送。
- **0ms 收尾快路径（`matchClosingFastPath`）**：对“行吧/嗯/好的/知道了/ok”等短收尾词直接按当前基调返回单气泡微回复，不调模型。
- **2D 语调垫 + 实时情绪衰减**：从 KV `plugin:mood:state:mood` 读取情绪快照，按半衰期衰减后用双线性象限权重（`warm`/`witty`/`calm`/`sharp`/中心 `natural`）从 `VOICE_STYLE_BANK` 选 5 条 few-shot 范例（强制 `1:2:3 = 2:3:1` 气泡分布与 Anti-Repetition Opener Gate），经 `computeBubbleBudget` 控制气泡预算、保护代码块（`extractCodeBlocks`/`restoreCodeBlocks`）与技术锚点（`extractTechnicalAnchors`），再由确定性 `sanitizeVoiceBubbles` + `cleanSpokenBubbles` 清洗并修补遗漏锚点。

## 3. 容错结构化输出（`packages/core/src/structured.ts`）

所有需要模型产出严格 JSON 的内部调用（审核卡片、主动筛选、记忆提炼、目标步骤、生成式卡片）统一使用 `generateStructured(hub, role, req)`：
- 自动向 System Prompt 注入 `## Output format`（字段说明 + JSON 示例），并将继承来的重推理档位（`medium`/`high`/`xhigh`/`max`）降为 `'low'`（除非目标层显式指定）。
- 若 `Output.object({ schema })` 抛出 `NoObjectGeneratedError`，通过 `jsonCandidates(text)` 剥离 `<think>`/`<thinking>`/`<reasoning>` 块、提取围栏 JSON 与配平 `{...}` 子串再做 `schema.safeParse` 挽救。
- 若供应商返回 400 拒绝 `response_format`，自动退回纯 Prompt 模式重试一次。
- 失败统一封装为 `StructuredCallError`（`'no_model' | 'budget' | 'call' | 'parse' | 'truncated'`）。

## 4. 统一生成式卡片协议（`packages/core/src/surface.ts`）

- 线协议兼容 A2UI v1.0（`SURFACE_PROTOCOL_VERSION = '1.0'`、`NUONUO_CATALOG_ID`、扁平 `components` 数组、`dataModel`、`@path` 绑定、`ActionBar`）。
- **固定 14 种语义组件**（`Card`, `Column`, `Row`, `Divider`, `Text`, `KeyValue`, `Timeline`, `PlaceItem`, `ChoiceGroup`, `ToggleRow`, `SliderField`, `DateTimeField`, `TextField`, `ActionBar`），**禁止包含任何原始 CSS/颜色值/边距字段**。
- **`validateSurface` 硬校验**：根节点必须为 `Card`、禁止嵌套 `Card`、无环无悬空 ID、最大深度 `3`、最多 `24` 个组件、拒绝原型污染路径（`__proto__`/`constructor`/`prototype`）、`Slider max > min`、最多 1 个主按钮。
- **零 `eval` 纯表达式求值**：`evaluateSurfaceExpr` / `evaluateSurfaceText` 支持 `@{path}` 与 `${...}` 及 4 个纯函数（`count`, `sum`, `daysBetween`, `currency`）。
- **静默降级与一次性冻结**：`synthesizeSurface` 失败时仅 `console.warn` 并返回 `undefined`，绝不阻断文本回复；`Engine.submitSurfaceAction` 校验载荷后原子冻结为 `status: 'submitted'` + `resolution`、清除工单 `attention` 并推 `message.updated` SSE，重复提交抛 `DomainError('conflict')`（HTTP `409`）。
- **物理安全隔离**：`legacyCardToSurface` 对 `mac_permission` 刻意返回 `undefined`；高危审批（`/v1/approvals`）与 `mac_permission` 永不走生成式 `Surface`。

## Scenario: Ordinary Surface Secret Hard Gates, TextField Summary Folding & Read-Time Projection (R1)

### 1. Scope / Trigger
- Trigger: 修改 `packages/core/src/{surface.ts,engine.ts,agents.ts,voice.ts,proactive.ts,review.ts}` 中生成式 Surface 校验/合成/提交、`summarizeSurfaceResolution`、读时投影或历史触发器回读时触发。

### 2. Signatures
- `containsSecretSignal(raw: string): boolean` / `detectSensitiveSurface(surface, submittedValues?): SensitiveSurfaceDetection`
- `isSensitiveSurfaceBrief(brief): boolean`
- `validateSurface(raw, opts?: { fallbackId?: string; allowLegacySensitiveRead?: boolean }): NuonuoSurface`
- `summarizeSurfaceResolution(surface, actionId, submittedValues): { label; summary; sanitizedValues; mergedDataModel }`
- `projectSurfaceForRead(surface, mode: 'ui' | 'export' | 'model'): NuonuoSurface`
- `sanitizeSurfaceActionText(text, lookupSurface?): string` / `sanitizeTriggerForRead(trigger, lookupSurface?): T`
- `sanitizeHistoryMessage(message, lookupSurface?): T`
- `Engine.submitSurfaceAction` / `Engine.answerAttention` / `Engine.report` / `Engine.reply` / `Engine.surfaceForRead`

### 3. Contracts
- **三层硬门禁**：
  - 生成前/合成后：`synthesizeSurface` 先判 `isSensitiveSurfaceBrief`（不再要求动词，递归检查 `goal`、`data` 键与字符串）直接拒绝，合成结果再走严格 `validateSurface`。
  - 结构校验：`validateSurface` 默认（`allowLegacySensitiveRead=false`）拒绝含敏感输入 Surface，抛 `SurfaceValidationError('普通交互卡片禁止收集密码、API Key 或令牌；请使用专用安全凭据卡 request_credential 或引导前往设置页配置')`；仅读时解析历史 JSON 可显式放开。
  - 提交：`Engine.submitSurfaceAction` 在任何写库前对 `baseSurface` 与 `input.values` 调 `detectSensitiveSurface`，命中即抛固定 `DomainError('invalid', '普通表单禁止提交密码、API Key 或令牌，请使用管理员专用凭据卡或在「设置 → 凭据」中配置')`（HTTP `400`），错误不回显提交键/值，零写入 `messages`/`tickets`/`triggers`/`session_inbox`/日志/模型上下文。`Engine.answerAttention` 对旧敏感 attention Surface 同样拒绝；`Engine.report` 校验 `humanAction.surface`；`Engine.reply` 自动附加旧敏感卡时丢弃而不阻断文本回复。
- **敏感识别范围**：覆盖中英文 `密码/口令/密钥/私钥/令牌/验证码/动态码`、`API Key/Token/Secret/Password` 及无分隔复合键（`accesstoken/refreshToken/authtoken/idtoken/privatekey/sshkey/signingkey/clientsecret/appsecret/secretkey/accesskey/appkey`）、`access/app/auth/master key`、中英文紧邻如“请输入API Key”、卡片上下文与 `resolution.summary/label`、`dataModel`/`resolution.values` 键；显式豁免 `username/account/email/用户名/账号/备注/max_tokens/token_limit` 等普通字段。
- **普通 `TextField` 摘要不回显**：`summarizeSurfaceResolution` 仍将普通 `TextField` 值写入 `sanitizedValues`/`mergedDataModel`，但不再拼入 `resolution.summary` 或求值动态 `action.label`；仅含文本输入时 `summary` 固定 `'已提交'`，含其他控件时仅摘要非文本选项。
- **读时投影（不批量改写历史）**：`projectSurfaceForRead` 对敏感 Surface 将敏感绑定在 ui 模式置 `''`、export/model 置 `'[REDACTED]'`，摘要保留用户名等非秘密元数据并脱敏秘密值；非敏感已提交 `TextField` 在 ui 模式清空回显并收敛为 `'已提交'`，model/export 保留业务文本；结构异常或检查抛错走 fail-closed（保留仅非秘密元数据键，其余值与摘要全部隐藏），绝不返回原 Surface。
- **`<surface_action>` 触发器/历史消息投影**：`sanitizeSurfaceActionText` 支持多条、孤立、摘要含信号但通用 `@value`、上下文标签、缺失/损坏载荷，保留外层 `<owner_message>/<message>` 标签、用户名与无关正文；`sanitizeTriggerForRead` 同步净化 `meta.values`；自由自然语言聊天不改写。`Engine.surfaceForRead` 覆盖 `messages.meta.surface`、`tickets.attention.surface`、`tickets.latest_report.humanAction.surface`、`reports.human_action.surface`，供 triggerLog/recent/recall/reviewPrompt/proactive.screen/voice.latestUserText 与 `sanitizeHistoryMessage` 共用。

### 4. Validation & Error Matrix
- 敏感 `SurfaceBrief` / `validateSurface` 敏感 Surface → 拒绝且不调用/不落库；旧客户端直调 `POST /v1/surfaces/:id/action` → HTTP `400`、零写入、错误体不含提交值。
- 普通非敏感 `TextField`（如 `备注`）→ 正常提交并投递结构化值；`resolution.summary` 不含原文，UI 投影后 `dataModel`/`values` 文本清空。
- 历史敏感 Surface 或异常结构 → 投影后无秘密；`projectSurfaceForRead` 异常路径 fail-closed，不返回原对象。
- 历史包装消息（`<owner_message>`/`<message>` 内紧邻 `<surface_action>` 的摘要）→ 仅脱敏秘密值与摘要值，保留外层标签与用户名。

### 5. Good/Base/Bad Cases
- Good: 截图路径“用户名 + API Key”普通表单在合成/校验/提交三层均被拒，HTTP 400 且无任何落库或模型上下文泄漏；旧历史卡与触发器在 HTTP/SSE/recent/recall/transcript/voice/exportAll/模型历史重放中均只显示用户名与 `[REDACTED]`。
- Base: 普通备注 `TextField` 表单提交成功，Worker 收到结构化值；UI 完成态折叠为一次 `已提交`。
- Bad: 仅靠 Prompt 禁止敏感字段而 `validateSurface`/`submitSurfaceAction` 放行；`summarizeSurfaceResolution` 把 `TextField` 原文拼进摘要；`projectSurfaceForRead` 异常时直接返回原对象；`surfaceForRead` 只查消息/attention 导致清空 attention 后报告中的通用 `@value` 漏脱敏。

### 6. Tests Required
- `packages/core/src/surface.test.ts`：断言中英文/复合键/上下文/无动词 brief/data 字符串识别、三层拒绝、`TextField` 摘要不回显、`projectSurfaceForRead` 正常与 fail-closed、`sanitizeSurfaceActionText` 多条/孤立/通用 `@value`/损坏载荷、`Engine.answerAttention/report/reply` 旧卡路径、`Engine.surfaceForRead` 覆盖 reports/latest_report 与历史 projector。
- `packages/core/src/credentials.test.ts`、`packages/core/src/review.test.ts`、`packages/agent-runtime/src/runtime.test.ts`：断言凭据不可读契约、凭据审批单次/例外、通用历史投影 hook 不修改存储事件。

### 7. Wrong vs Correct
#### Wrong
```ts
// 错误 1：历史投影异常时直接返回原 Surface，秘密原样穿透
} catch { return surface }
// 错误 2：只查消息与 attention，清空 attention 后报告中的通用 @value 漏脱敏
const surface = message?.meta?.surface ?? ticket?.attention?.surface
```
#### Correct
```ts
// 正确 1：异常路径 fail-closed，保留非秘密元数据并隐藏其余值与摘要
} catch { return failClosedSurface(surface, mode) }
// 正确 2：统一按 surfaceId 覆盖 message / attention / latest_report / reports.human_action
if (ticketLatest?.latestReport?.humanAction?.surface) return ticketLatest.latestReport.humanAction.surface
if (fromReport) return fromReport
```
