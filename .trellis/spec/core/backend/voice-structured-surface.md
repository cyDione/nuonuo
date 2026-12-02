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
