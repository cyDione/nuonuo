# 现有凭据、账户与卡片协议调研报告（基线 `main@e8fb88d`）

## 1. 加密存储与凭据引用现状

### 1.1 `SecretStore` 加密后端（`packages/models/src/secrets.ts`, `env.ts`）
- **接口**：`SecretStore` 提供 `backend: 'keychain' | 'file' | 'memory'` 及 `get(ref)` / `set(ref, value)` / `delete(ref)`（刻意不提供全量枚举接口，所有非敏感元数据保存在 SQLite，秘密值仅按 `ref` 存取）。
- **平台策略（`openSecretStore`）**：
  - **macOS（`darwin`）默认使用 `FileSecrets`**：采用 AES-256-GCM 加密文件 `<home>/secrets/secrets.enc`（格式 `12B IV || 16B authTag || ciphertext`），主密钥 `<home>/secrets/master.key` 为 32 字节随机值、权限强制 `0o600`，所有写入均经 `.tmp` + `renameSync` 原子替换；避免未签名/自签名 Node 二进制每次升级触发 macOS Keychain 弹窗。支持显式 `NUONUO_SECRETS=migrate-keychain`（单次拒绝即熔断持久化 `migrated.json`）或 `keychain`。
  - **Linux / Windows**：探测 `@napi-rs/keyring`（服务名 `'nuonuo'`，读取时自动迁移旧 `'super-assistant'`），不可用时自动回退 `FileSecrets`。
- **环境变量只读包装（`EnvAwareSecrets`）**：`env:<VAR>` 动态读取守护进程 `process.env`，禁止写入与覆盖落盘。
- **Worker 环境变量净化（`packages/models/src/env.ts`, `packages/agent-runtime/src/env.ts`）**：`workerEnv()` 通过 `isSecretEnvName(name, value)` 剥离所有匹配 `API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|SESSION_KEY|SSH_AUTH_SOCK|COOKIE|PASSPHRASE`、内嵌 `scheme://user:pass@host` URL 及 `ENV_PROVIDERS` 的变量。

### 1.2 各子系统凭据存储、API 路由与前端表单映射

| 子系统 | 元数据位置（SQLite） | `SecretStore` 引用键格式 | `/v1/*` 路由（RBAC） | 前端表单与脱敏现状 |
|---|---|---|---|---|
| **模型供应商（Providers）** | `providers` 表（`secret_ref` 列） | `provider:<prv_id>` 或 `env:<VAR>` | `GET/POST /v1/providers`、`PATCH/DELETE /v1/providers/:id`（`admin`） | `Providers.tsx` + `Onboarding.tsx`：`type="password"`；API 仅返回 `hasKey`、`keyHint`（`…` + 末 4 位）、`keyEnv`；`assertKeyOrigin` 阻止未重填 Key 时修改 Base URL 域名 |
| **来源配置密钥（Sources）** | KV `source:<id>`（保存时删除 `secret` 字段） | `source:<id>:<fieldKey>` | `GET /v1/sources`、`PUT /v1/sources/:id`（`admin`） | `Sources.tsx` 复用 `FieldRow`（`FieldSpec.type === 'secret'`）：对外掩码为 `SECRET_SET = '••••••'`，提交 `'••••••'` 保持原值，提交空串删除 |
| **来源运行时 OAuth（GitHub/Gmail/插件）** | KV `source:<id>:login` / `email` / `oauth_state` | `source:<id>:runtime:refresh_token` 或 `token` | `ALL /v1/sources/:id/http/*`（`admin`）+ 公开回调 `/plugin/:id/oauth/callback`（校验 `state` + PKCE） | `packages/sources/src/auth.mjs`（`sdk.oauth` 支持 `code` + PKCE 与 `device` 轮询，`sdk.appToken` 单飞缓存）+ `Sources.tsx` `<Authorization />` |
| **第三方插件设置（Plugins）** | KV `plugin:<id>:settings`（剥离 `secret` 字段） | `plugin:<id>:setting:<fieldKey>` | `GET/PUT /v1/plugins/:id/settings`（`admin`） | `PluginWindow.tsx` 复用 `FieldRow`，掩码为 `SECRET_SET = '••••••'`；沙箱子进程经 `pluginEnv()` 白名单隔离宿主环境 |
| **MCP 服务（`settings:mcp`）** | KV `settings:mcp`（整段 JSON 数组） | **无（当前缺口！）** | `GET/PUT /v1/settings/mcp`（`admin`） | `Mcp.tsx` 使用多行 `KEY=VALUE` 文本框；若用户未用 `${ENV}` 而直接粘贴 Token/Header，**明文直写 SQLite KV 且 `GET /v1/settings/mcp` 原样返回明文** |
| **客户端认证与配对（Daemon Auth）** | `auth_devices`、`auth_sessions`（仅存 `sha256(nnr_*)`）、`auth_passkeys`、KV `auth:password`（`scrypt`） | 客户端侧：Electron `lib/vault.cjs`（AES-256-GCM / `safeStorage`）；Web `HttpOnly` Cookie 或 `sessionStorage` | `/v1/auth/*`、`/v1/devices*`、`/v1/sessions*` | `Connect.tsx` 支持 8 位一次性配对码/QR、主人密码、WebAuthn Passkey；`nna_*` 仅驻留内存 |
| **用户通用业务账户/密码/API Key** | **缺失**（`Memory` `SECRET` 正则拒收密钥） | **缺失** | **缺失** | **缺失**：用户既无统一凭据管理页，任务缺凭据时也无法弹出安全输入卡片 |

---

## 2. 现有卡片与审批协议核查（为何必须物理隔离 `NuonuoSurface`）

1. **生成式卡片 `NuonuoSurface`（`packages/core/src/surface.ts`, `apps/web/src/surface.tsx`）**：
   - `TextField` 仅支持明文文本输入（无 `password` 掩码类型）。
   - **致命隔离冲突**：`Engine.submitSurfaceAction`（`packages/core/src/engine.ts:L798-L855`）会将提交的 `values` 持久化写入 `messages.meta.surface.resolution.values` 与 `triggers.text`（`<surface_action>...JSON.stringify(values)</surface_action>`），并直接送入 Worker / Router 模型上下文！**因此密码与 API Key 绝对禁止走 `NuonuoSurface`**。
2. **普通问题作答 `/v1/tickets/:id/answer`（`packages/core/src/engine.ts:L219-L234`, `apps/web/src/tasks.tsx`）**：
   - 本质调用 `engine.receiveMessage(conversationId, content, { replyTo: ticket.id })`，同样将用户输入明文写入 `messages`、`triggers` 与模型上下文，**严禁用于回传密码或 API Key**。
3. **高危动作审批卡 `/v1/approvals`（`packages/core/src/review.ts`, `apps/web/src/tasks.tsx`）与系统权限卡 `ChatCard`（`apps/web/src/chatparts.tsx`）**：
   - 项目已确立「高危/安全交互与生成式 `Surface` 物理隔离、由硬编码组件 + 专用端点承载」的架构范式：
     - `<ApprovalCardView />` + `<ApprovalFacts />` 展示服务端确定性提取的 `_details`（`review.ts`），绑定 `accountFingerprint` 双重校验，仅通过按钮调 `POST /v1/approvals/:id`；
     - `ChannelApprovals`（`apps/daemon/src/channel-approvals.ts`）对复杂/结构化审批仅向外部 IM 发送「回糯糯客户端核对」引导，拒绝聊天软件内一键放行；
     - `groupOwnerAsks`（`apps/web/src/tasks.tsx:L135`）将审批与浏览器 `handoff` 放入 `priority` 独立优先展示，不被普通问题归组吞没。

---

## 3. 调研新发现的两处现有安全缺口（需在本次方案一并闭环）

1. **缺口 A：`SNAPSHOT_SCRIPT` 暴露 `<input type="password">` 的 DOM 明文 `.value`**：
   - 位置：`packages/agent-runtime/src/browser.ts:L38-L41`（同时被 `packages/sources/src/computer.ts` 部署到云电脑 `browserd.mjs`）：
     ```js
     const type = el.getAttribute('type')
     const label = (el.getAttribute('aria-label') || el.innerText || el.value || ...)
     ```
   - 风险：当密码输入框未设置 `aria-label` 且已填入密码（无论是主人在浏览器接管期间手输，还是宿主代填）时，`browser_snapshot` 会直接把 `el.value` 明文密码读入页面快照 → 写入 `Blobs` → 送入 Worker 模型上下文。
   - 修复：在 `SNAPSHOT_SCRIPT` 中对 `type?.toLowerCase() === 'password'` 屏蔽 `el.value`（非空仅显示 `'••••••'` 或留空回退 `placeholder`/`name`）。
2. **缺口 B：`/v1/settings/mcp` 将含密钥的 `env` 与 `headers` 明文写入 SQLite `kv` 并原样回传**：
   - 位置：`apps/daemon/src/app.ts:L1522-L1536`、`apps/daemon/src/runtime.ts:L106`、`apps/web/src/settings/Mcp.tsx:L56-L59`。
   - 风险：用户在 Web 设置页直接填写 `NOTION_API_KEY=ntn_...` 或 `Authorization=Bearer ...` 时，密钥明文落入 `state.db` 的 `kv` 表，且任何 `GET /v1/settings/mcp` 响应均返回明文。
   - 修复：保持 `${ENV_VAR}` 守护进程环境变量语法不变，对非 `${...}` 占位符的敏感 `env` / `headers` 键值自动存入 `SecretStore`（`mcp:<server>:env:<key>` / `mcp:<server>:header:<key>`），KV 与 GET 接口统一掩码为 `SECRET_SET`（`'••••••'`），运行时在 `McpManager` 连接前由宿主注入解密快照，并对旧库已有明文做平滑迁移擦除。
