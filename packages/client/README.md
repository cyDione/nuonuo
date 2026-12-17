# @nuonuo/client

Nuonuo（糯糯）统一公开协议 `/v1/*`（Protocol v2，见 [`docs/11-client-protocol.md`](../../docs/11-client-protocol.md)）的 TypeScript SDK。零外部依赖，仅需标准 `fetch`、`ReadableStream` 和 `TextDecoder`，可直接运行于 Node 18+、Deno、Bun、浏览器、Electron、React Native 以及嵌入式 WebView。

```ts
import { NuonuoClient, parsePairUri } from '@nuonuo/client'

// 1. 在服务端运行 `nuonuo pair --admin --qr` 获得配对码或 `nuonuo://pair?...` 连接串
const auth = await NuonuoClient.pair('https://nuonuo.example.com', 'K7QF-2M9D', {
  name: '客厅音箱',
  kind: 'speaker',
})
// 将 auth.refreshToken 存入系统钥匙串或加密存储（不要存明文）

// 2. 创建客户端（自动在 401 时单飞轮换 accessToken / refreshToken）
const nuonuo = new NuonuoClient({
  baseUrl: 'https://nuonuo.example.com',
  accessToken: auth.accessToken,
  refreshToken: auth.refreshToken,
  onTokensUpdated: bundle => saveRefreshToken(bundle.refreshToken),
  onAuthLost: err => promptReLogin(err),
})

const hello = await nuonuo.hello()
const reply = await nuonuo.ask('明天要带伞吗？', { onProgress: m => speak(m.text) })
speak(reply.text)

// 3. 实时事件流（基于 fetch SSE，支持 Last-Event-ID 断线重连与 401 自动刷新）
for await (const e of nuonuo.events()) {
  if (e.type === 'message' && e.message) show(e.message)
  if (e.type === 'notice') notify(e.notice.title, e.notice.body)
  if (e.type === 'approval' && e.op === 'requested') askOwner(e.approval)
}
```

| 方法 | 说明 |
|---|---|
| `NuonuoClient.discover(baseUrl)` | 探测服务端版本与启用的认证方式（`pairing` / `password` / `passkey`） |
| `NuonuoClient.pair(baseUrl, code, device)` | 用一次性配对码换取 `accessToken` + 轮换 `refreshToken` |
| `NuonuoClient.loginWithPassword(baseUrl, password, device)` | 使用服务端主人密码登录并获取令牌对 |
| `parsePairUri(uri)` | 解析二维码/深链中的 `nuonuo://pair?server=...&code=...` |
| `hello()` / `state()` | 握手信息（协议版本、`features`、主对话 id）与实时状态快照 |
| `conversations()` / `createConversation(title?)` | 话题列表 / 创建新话题 |
| `messages(conversation, { after, limit })` / `message(id)` | 读取历史消息或按 ID 获取单条消息 |
| `send(text, { conversation, attachments, clientId })` | 发消息（自动带幂等 `clientId`） |
| `ask(text, { onProgress, timeoutMs })` / `waitForReply(message)` | 发送并等待最终回复（支持纯文本、Surface 卡片及非终态转终态更新） |
| `stopConversation(conversation)` / `markRead(conversation)` | 停止当前话题运行 / 标记已读 |
| `upload(blob, name, conversationId?)` / `resourceTicket(path, maxUses?)` | 上传附件 / 申请 30 秒单路径资源票据（用于下载或沙箱 iframe） |
| `tickets()` / `ticket(id)` / `approvals()` / `decide(id, approve, opts?)` | 查看任务与审批，回答「要不要做」 |
| `surfaceCatalog()` / `submitSurfaceAction(surfaceId, actionId, values?)` | 查询 Surface 组件目录并提交交互卡片动作 |
| `devices()` / `refresh()` / `logout()` | 查看已配对设备 / 手动轮换令牌 / 登出并吊销当前会话 |
| `events({ conversation, lastEventId, signal, reconnect })` | 实时事件流（SSE） |

出错时抛出 `NuonuoError`（含 `status` 与 `code`）。当 `refreshToken` 失效或被吊销时，SDK 会触发 `onAuthLost` 回调并抛出 401 错误，提示重新认证。
