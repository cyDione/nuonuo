# `@nuonuo/plugins` 内置插件实现与测试规范

## 1. 目录布局（`packages/plugins/src/`）

| 文件 | 模式 | 关键说明 |
| --- | --- | --- |
| `index.ts` | 统一导出与顺序注册 | 导出全部 8 个插件模块（**不导出 `fakes.ts`**）及 `BUILT_IN_PLUGINS = [telegramPlugin, gmailPlugin, feishuPlugin, discordPlugin, wecomPlugin, dingtalkPlugin, slackPlugin, moodPlugin]`（数组顺序即设置页 UI 展示顺序） |
| `telegram.ts` | `defineChannel` | Bot API 长轮询 `getUpdates`、Forum Topics、Inline Keyboard 审批按钮、消息编辑、20 MB 附件下载 |
| `feishu.ts` | `defineChannel` + `appToken` | 飞书长连接 WebSocket、手写轻量 protobuf `pbbp2.Frame`（`encodeFrame`/`decodeFrame`）、回复线程与交互卡片 |
| `discord.ts` | `defineChannel` | Discord Gateway WebSocket、按钮组件审批与消息编辑 |
| `wecom.ts` | `defineChannel` | 企业微信智能机器人 WebSocket、AES-256-CBC 媒体解密（`decryptMedia`）、文本审批 |
| `dingtalk.ts` | `defineChannel` + `appToken` | 钉钉 Stream WebSocket、文本审批 |
| `slack.ts` | `defineChannel` | Slack Socket Mode WebSocket、线程回复、Block Kit 审批按钮 |
| `gmail.ts` | 原生 `SourceKind` + `oauth(code)` | History API 轮询；**回复仅存草稿（永不直接发邮件）**；提供 `gmail_search`/`gmail_read`/`gmail_draft`（`writes: ['gmail_draft']`）与 Google Calendar `calendar(ctx)` 后端 |
| `mood.ts` | 非来源内置插件 | 仅用 `inlineContext`（每轮 `<mood>`）+ `routerTools`（`mood_sync`）+ 插件 KV 状态实现心境/情绪衰减/2D 语调垫/私密日记；向 `apps/daemon` 导出只读与管理函数（`moodView`, `setMoodTone`, `hadHeatedTurn`, `recordMoodStop` 等） |
| `fakes.ts` | 仅测试用替身 | `FakeTelegram`, `FakeGmail`, `FakeSocket`, `FakeFeishu`, `FakeDiscord`, `FakeWeCom`, `FakeDingTalk`, `FakeSlack` |

## 2. 核心约定

1. **严格自举 `@nuonuo/plugin-sdk`**：`packages/plugins/package.json` 的生产 `dependencies` 只能包含 `@nuonuo/plugin-sdk`。如果新渠道需要新的底层原语，先加到 `packages/sources` 再经 `packages/plugin-sdk` 暴露，禁止内置插件私自 import `@nuonuo/core` 或 `@nuonuo/db`（测试 `devDependencies` 除外）。
2. **宿主注册方式**：`apps/daemon/src/runtime.ts` 遍历 `BUILT_IN_PLUGINS` 调用 `plugins.registerBuiltIn(plugin)`（内置插件不可卸载，`thirdParty: false`，未配置启用前保持关闭）。
3. **依赖注入可测性**：每个渠道工厂（`telegramKind(deps?)` 等）必须接受可选 `{ fetch?, socket? }` 依赖注入，保证单测 100% 离线确定性执行。
4. **敏感信息保护**：所有凭证字段（Bot Token、App Secret、AES Key 等）在 `fields` 中必须声明 `type: 'secret'`；OAuth 凭证走 `oauth()` 存入密钥库。

## 3. 测试规范

- **跨渠道共享契约矩阵（`packages/plugins/src/channels.test.ts`）**：所有 6 个聊天渠道共用同一套场景测试矩阵（收发、白名单、`/new` 分线程、分段、审批按钮/文本回复、断线重连）。**新增聊天渠道必须加入 `fakes.ts` 并接入 `channels.test.ts` 矩阵**。
- `mood.test.ts` 覆盖情绪半衰期衰减、记仇阻尼、2D 语调垫、高情绪吐槽判定（`isHeatedTurn`）与日记上限。
- `plugins.test.ts` 覆盖 Gmail（OAuth、草稿隔离、Google Calendar）与 Telegram 媒体附件集成。
