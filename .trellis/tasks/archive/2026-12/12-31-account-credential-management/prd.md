# 账户与凭据管理（Account & Credential Management）

## 目标与背景

Nuonuo 目前已具备底层 `SecretStore`（macOS AES-256-GCM 加密文件 / Linux & Windows 系统钥匙串）、模型供应商 API Key 存储、内置来源 OAuth（GitHub Device Flow / Gmail PKCE）及来源/插件 `secret` 设置字段，但缺少面向用户的**通用账户、密码与 API Key 凭据库**，且当任务缺少凭据或用户希望提供账户密钥时，**不会弹出安全的加密输入卡片**（若用户在普通聊天框或生成式 `NuonuoSurface` 输入，明文会落入 `messages` / `triggers` 数据库并进入模型上下文，违背 `AGENTS.md` 安全红线）。同时，现有 `settings:mcp` 存在敏感 `env`/`headers` 明文写入 SQLite KV 的缺口，浏览器 `SNAPSHOT_SCRIPT` 存在读取 `<input type="password">` 的 `.value` 明文风险。

本任务在不重造第三方 OAuth/SSO 协议的前提下，为 Nuonuo 建立统一的加密凭据管理、聊天内联安全凭据输入卡片与宿主零明文代理使用闭环。

## 已批准设计决策（2026-12-31 用户确认锁定）

1. **凭据管理入口**：新增一级设置页 **`设置 → 连接 → 凭据`（`#/settings/credentials`）**，并在主界面右侧栏 **`权限`** 底部提供「已保存凭据 ›」快捷入口。
2. **凭据与卡片 RBAC 权限**：仅 **`admin`** 设备可查看、新增、修改、删除凭据以及提交/取消凭据输入卡片；其他仅具 `chat` / `tasks:read` / `approvals` 等非 `admin` 权限的配对设备在对话中仅展示只读提示「请在管理员设备填写此凭据」。
3. **统一先询问策略与「仅本次 / 永久允许」明确双选**：
   - **所有凭据一律默认先询问（`policy: 'ask'`）**：不论 `api_key` 还是 `login`，新建默认均为 `每次询问`（`ask`），不设“API Key 默认自动使用”。
   - **卡片明确提供「仅本次」和「永久允许」两个选项**：
     - **凭据输入卡片 `<CredentialRequestCard />`**（`vault` 凭据录入/更新）：明确提供 **「仅本次」**（`grant: 'once'`，默认：凭据保存为 `policy: 'ask'`，若由当前挂起工单发起则仅授权该工单消费一次非花钱的绑定域名凭据调用，后续仍需询问；若在直聊中无挂起工单录入则首次使用即询问）与 **「永久允许」**（`grant: 'always'`：凭据保存为 `policy: 'always'` 并建立绑定指纹授权）。
     - **凭据使用确认卡片（`Reviewer` Approval Card）**：所有处于 `ask` 策略的凭据在调用 `credential_fetch` 或 `browser_fill_credential` 前均先弹出确认卡片，明确提供 **「仅本次」**（`scope: 'once'`）与 **「永久允许」**（`scope: 'always'`，花钱操作除外）及拒绝操作；设置页 `设置 → 连接 → 凭据` 与右侧栏 `权限` 支持随时查看并撤销「永久允许」回退至「每次询问」。
   - **「永久允许」硬性边界**：永久允许严格限定在该凭据绑定的**精确 `hosts` / 目标账号与当前权限及账号策略指纹范围内**；**绝不能绕过外部写操作、花钱操作或既有 `Reviewer`**（`credential_fetch` 的 `POST`/`PUT`/`PATCH`/`DELETE` 外部写请求仍必须经过 `Reviewer.gateTool` 审核/确认；花钱操作每次强制单次确认且禁止永久允许；命中 `Reviewer` 禁止规则一律拦截；修改 `hosts`、`account` 或轮换密钥自动作废旧授权与待批单）。
4. **同批安全缺口闭环**：同批完成 **MCP 明文敏感配置平滑迁移入 `SecretStore`** 与 **浏览器 `SNAPSHOT_SCRIPT` 密码框 `.value` 快照脱敏修复**。

## 需求与验收标准（Acceptance Criteria）

- [ ] **AC-01 统一加密凭据库与设置页管理**：新增 `设置 → 连接 → 凭据`（`#/settings/credentials`）并在右侧栏 `权限` 提供快捷跳转入口，支持增删改查两类用户凭据——`api_key`（API Key / Token，含请求头/认证方案配置）与 `login`（网站或服务账号/用户名 + 密码），新建默认使用策略一律为 `每次询问`（`ask`），支持在 `每次询问`（`ask`）与 `永久允许`（`always`，仅限绑定域名且受审核规则约束）间查看与切换；同时集中展示已连接模型供应商、来源授权与 MCP 服务的只读状态跳转链接。秘密值仅存 `SecretStore`（`credential:crd_*:secret`），SQLite `credentials` 表与所有 `GET /v1/*` 响应零明文；`login` 密码与长度 `< 12` 的短密钥恒脱敏为 `••••••`，长度 `>= 12` 的 `api_key` 仅展示 `••••` + 末 4 位；修改已有凭据的绑定域名 `hosts` 时必须同时重新填写秘密值，且修改 `hosts` 或 `account` 自动撤销旧永久授权并重置为 `ask`（除非重填秘密值时显式重新指定）。
- [ ] **AC-02 缺失凭据检测与硬编码安全输入卡片（物理隔离 `NuonuoSurface`）**：当主人发起的任务缺少所需凭据（含通用凭据库 `vault`、未配密钥的 `source` / `plugin` `secret` 字段或 `mcp` 密钥），或主人在直聊中要求录入账户/密码/API Key 时，Worker 或 Router 调用 `request_credential` 生成持久化请求单（`crq_*`），前端在消息流与待确认高优队列渲染硬编码 `<CredentialRequestCard />`（确定性展示用途目标与绑定域名 `hosts`，`vault` 凭据明确提供「仅本次」与「永久允许」两个选择，绝不走 `NuonuoSurface`、普通聊天消息或 `/v1/tickets/:id/answer`）。静默主动任务（`proactive`）与外部来源触发任务（`externalOrigin`）在代码层硬拦截，禁止发起凭据输入请求。
- [ ] **AC-03 卡片原子回传、一次性冻结与挂起任务自动续跑**：提交卡片走专用接口 `POST /v1/credential-requests/:id/submit`（取消走 `/cancel`），服务端事务内 CAS 校验 `pending -> submitted`（重复提交或已过期/已取消返回 `409 Conflict`，前端自动刷新同步为只读完成态并显示已选授权范围），将秘密值直接写入对应 `SecretStore` 槽位（`vault` 新建/更新凭据并按 `grant: 'once' | 'always'` 落库策略与单次消费令牌，或回填 `source` / `plugin` / `mcp` 密钥并热生效），随后向等待中的 Worker 注入**零明文** `<credential_ready>` 事件自动唤醒续跑。
- [ ] **AC-04 宿主代理代填（HTTP & 本机浏览器）与域名防钓鱼锁定**：Worker 仅可调用 `credential_list` 获取无密元数据，并通过宿主代理工具 `credential_fetch`（代签 HTTP 请求）和 `browser_fill_credential`（本机 Playwright 密码框直填）使用凭据。宿主代码强制核验目标 URL / 当前浏览器页面域名精确匹配凭据绑定的 `hosts`（禁止跨域名重定向携带认证头，禁止向非绑定域名填密，严格遵守浏览器接管期 `handoffEpoch` 互斥锁）。
- [ ] **AC-05 全链路零模型上下文、零日志与零快照泄漏**：`credential_fetch` 返回响应或异常文本写入 `Blobs` / 回传模型前，宿主自动将秘密原值及其 URL 编码、Basic Base64 编码形式擦除为 `[REDACTED_CREDENTIAL]`；修复 `SNAPSHOT_SCRIPT` 使 `<input type="password">` 永不导出 DOM `.value`；确保 `messages`、`triggers`、`session_events`、`session_inbox`、`blobs`、`memories`、`audit_log`、`console.*`、`exportAll()` 与 `workerEnv()` 全链路零明文凭据。
- [ ] **AC-06 MCP 密钥入库加固与既有第三方协议零重复建设**：将 `/v1/settings/mcp` 中敏感 `env` / `headers` 非 `${ENV_VAR}` 明文值迁入 `SecretStore`（`mcp:<server>:env:<k>` / `mcp:<server>:header:<k>`），KV 与 `GET /v1/settings/mcp` 统一返回 `••••••` 掩码（提交 `••••••` 保持原值，HTTP MCP 服务在保留 `••••••` 掩码头时禁止跨域名修改 `url`，删除服务同步删密钥，旧库已有明文启动时平滑迁移擦除）；完整保留并复用现有 `ModelHub`、`SourceRegistry`、`PluginManager` 与 `sdk.oauth()` / `sdk.appToken()`，不另造第二套 OAuth 状态机。
- [ ] **AC-07 RBAC 权限边界、统一先询问策略（「仅本次 / 永久允许」）与低能力渠道隔离**：
  1. `/v1/credentials*` 与 `POST /v1/credential-requests/:id/{submit,cancel}` 严格要求 `admin` 权限；其他非 `admin` 配对设备查看对话时仅展示只读提示「请在管理员设备填写此凭据」，不引发页面 `403` 报错；外部 IM 聊天渠道（Telegram/飞书/Slack/Discord/企微/钉钉）仅发送回客户端安全卡片填写引导，拒绝渠道文本回传密码。
  2. 所有凭据（`api_key` 与 `login`）使用均默认先询问（`policy: 'ask'`），弹出凭据使用确认卡并提供 **「仅本次」**（`scope: 'once'`）与 **「永久允许」**（`scope: 'always'`）两个明确选项（设置页与右侧栏 `权限` 双向同步并可随时撤销）。
  3. **「永久允许」绝不越界**：仅对凭据绑定的精确 `hosts` / 目标账号及当前权限与账号指纹（`accountFingerprint` + `permissionsHash`）生效；`credential_fetch` 的外部写请求（`POST`/`PUT`/`PATCH`/`DELETE`）仍必须通过既有 `Reviewer.gateTool` 审核/确认，任何命中 `spending(...)` 的花钱操作每次强制单次确认（禁止展示或接受「永久允许」），命中 `Reviewer` 禁止规则直接拦截；凭据修改/轮换/删除自动使旧待批单与失配授权失效。
- [ ] **AC-08 旧库向后兼容迁移、常规软件文案、双语 i18n 与多端兼容**：新增 SQLite 增量迁移在旧库上平滑升级；所有新增 Web 界面文案采用简洁常规软件用语（去除拟人自述与口语赘述，保留必要安全事实与后果说明），100% 通过 `tx()` + `i18n.en.ts` 双语校验、`SETTINGS_TABS` / `OpenLink` 路由校验与 Monorepo 单向依赖校验；桌面宽屏、`< 768px` 窄屏与旧版 `@nuonuo/client` SDK 兼容无回归。

## 明确排除项（Non-Goals）

1. **不重造第三方 OAuth / SSO / OIDC 协议**：GitHub Device Flow、Gmail Loopback PKCE 及插件 SDK 的 `sdk.oauth()` 保持现有唯一实现。
2. **不做通用密码管理器外围能力**：不做浏览器扩展全局自动填充、跨设备云端密钥同步、随机密码生成器、第三方密码库（1Password/Bitwarden CSV）批量导入导出。
3. **不做 2FA / TOTP / 短信验证码托管与验证码代填**：遇到双因素认证、手机验证码、图形人机验证（CAPTCHA）或支付确认页面，一律继续走现有 `request_handoff` 浏览器人工接管，严禁任何绕过或自动代填。
4. **不改动模型供应商首次接入协议**：无模型时 Router 无法推理出卡，模型供应商 API Key 维持现有 `Onboarding` 与 `设置 → 模型供应商` 流程。
5. **不向 Worker `shell` 全局注入凭据环境变量，首期不做云电脑远端 `browserd` 跨网填密与 SSH 私钥代理**：云电脑桌面登录继续使用云桌面 `handoff` 接管。
