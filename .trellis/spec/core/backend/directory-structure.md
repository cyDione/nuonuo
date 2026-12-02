# `@nuonuo/core` 目录结构

## 源码布局（`packages/core/src/`，共 24 文件，均经 `index.ts` 重新导出）

| 模块分组 | 文件 | 核心职责与关键导出 |
| --- | --- | --- |
| **核心引擎与 Agent** | `model.ts` | 领域基础类型：`Ticket`, `TicketStage`, `STAGE_LABEL`, `Report`, `Attention`, `Mandate`, `IncomingTrigger`, `SourcePort`, `webchatThread` |
| | `engine.ts` | 唯一领域写入口：`Engine`, `ROUTER_SESSION` (`'ses_router'`), `DomainError`, `ExecutionSettings`, `cleanSpokenBubbles`, `Delivery` |
| | `agents.ts` | 三类 Agent 注册与组合扩展：`registerAgents`, `OpenLink`, `ChatCard`, `chatLength`, `combineExtensions`, `routerContextOf`, `isOwnerDirectTurn`, `memoryExtension`, `gatedToolsExtension`, `shellGateExtension`, `localAppsExtension`, `calendarExtension`, `accessExtension`, `sandboxExtension`, `browserExtension`, `mcpExtension`, `instructionsExtension`, `proactiveExtension` |
| | `prompts.ts` | 系统提示词：`ROUTER_PROMPT`, `WORKER_PROMPT`, `PROACTIVE_WORKER_PROMPT`, `SUBAGENT_PROMPT` |
| **声带、结构化与卡片** | `voice.ts` | 脑声分相声带层：`VoiceRenderer`, `shouldBypassVoice`, `matchClosingFastPath`, `VOICE_STYLE_BANK`, `computeBubbleBudget`, `sanitizeVoiceBubbles` |
| | `structured.ts` | 容错结构化输出：`generateStructured`, `StructuredCallError`, `jsonCandidates`, `formatInstructions` |
| | `surface.ts` | Nuonuo Surface v1（A2UI v1.0）：`NuonuoSurfaceSchema`, `validateSurface`, `createSurface`, `evaluateSurfaceExpr`, `evaluateSurfaceText`, `synthesizeSurface`, `legacyCardToSurface`, `summarizeSurfaceResolution` |
| **安全与隔离** | `review.ts` | 安全审核与审批：`Reviewer`, `classifyShell`, `credentialAccess`, `spending`, `ApprovalCardSchema`, `canGrant`, `grantKey` |
| | `gate.ts` | 统一非 Shell / Shell 权限门：`ToolGate`, `ToolPolicy` |
| | `access.ts` | 主机目录/本地应用/来源权限模型：`LocalAccess`, `LOCAL_APPS`, `LocalApp`, `LOCKED_NEVER`, `shellWriteTargets` |
| | `sandbox.ts` | Docker 命令沙箱包装：`sandboxCommand`, `sandboxApplies`, `SandboxSettings` |
| **记忆、人格与主动性** | `memory.ts` | 记忆平面运行时：`Memory`, `MEMORY_KINDS`, `WRITE_AT` (`0.8`), `REVIEW_AT` (`0.5`), `isHeatedText` |
| | `distiller.ts` | 后台旁路记忆筛选与提炼：`Distiller` |
| | `instructions.ts` | 版本化 Markdown 灵魂/常驻指令：`Instructions` (`INSTRUCTIONS_MAX = 20_000`) |
| | `persona.ts` | 助理身份配置与提示词拼装：`Persona`, `persona`, `savePersona`, `personaPrompt` |
| | `proactive.ts` | 两阶段主动接单（Fast Path + Slow Path Screener）：`fastPath`, `Screener`, `ProactiveSettings` |
| | `watchdog.ts` | 外部控制环与零 token 自愈探针：`Watchdog`, `WATCHDOG_SESSION` (`'ses_watchdog'`) |
| **生活与工具扩展** | `skills.ts` / `goals.ts` / `feed.ts` / `ideas.ts` | 技能（`Skills`）、长期目标（`Goals`）、动态（`Feed`, `FEED_ICONS`）、点子（`Ideas`）及对应 Agent 扩展 |
| | `localapps.ts` / `calendar.ts` | macOS JXA (`osascript`) 应用集成（`LocalApps`, `MacPermissionError`）与统一多后端日历能力（`calendarTools`） |

## 测试文件（19 个）

`access.test.ts`, `calendar.test.ts`, `engine.test.ts`, `feed.test.ts`, `gate.test.ts`, `goals.test.ts`, `ideas.test.ts`, `localapps.test.ts`, `m5.test.ts`, `m6.test.ts`, `memory.test.ts`, `reliability.test.ts`, `review.test.ts`, `sandbox.test.ts`, `sources.test.ts`, `structured.test.ts`, `surface.test.ts`, `voice.test.ts`, `watchdog.test.ts`。

## 跨端镜像真相源

- `FEED_ICONS`（`feed.ts`）↔ `apps/web/src/api.ts` `FeedIcon`
- `LOCAL_APPS`（`access.ts`）↔ `apps/web/src/api.ts` `LocalApp` & `apps/web/src/chatparts.tsx`
- `OpenLink` 路由正则与描述（`agents.ts`）↔ `apps/web/src/route.ts` `SETTINGS_TABS`
