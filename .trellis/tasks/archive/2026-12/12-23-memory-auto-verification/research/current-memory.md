# 记忆现状与设计依据

2026-12-23，基线 main ece6a03。原有聊天布局任务及 .trellis/config.yaml 修改独立保留。

- packages/core/src/memory.ts:85–111 先按类别、范围和归一文本去重。相同的 pending 返回 exists，可信的新表述无法为它积累证据。入口接受 heated，但 packages/db/src/schema.ts:269–287 只保存 trust 等信息，旧 pending 无法可靠区分情绪与普通推断。
- packages/core/src/distiller.ts:54–96 以时间游标读取消息，只把 Web 主人的发言视为主人来源。提炼器看得到相关生效记忆，缺少观察项。每条产物附最近几条主人消息，不能把来源数量当独立证明。apps/daemon/src/runtime.ts:166–180 复用已有后台队列，默认安静两分钟后运行。
- packages/core/src/agents.ts:1049–1066 与 memory.ts:431–454 还有即时工具入口。触发 ID、任务 ID 与消息 ID 不等价。工具和后台再次处理同一轮不能算两次。
- memory.ts:113–135 已有手工确认及替代机制。现有 recall 对异项目降权，自动核验和替代必须额外严格限定类别、项目、目标状态。memory.ts:300–318 的合并依赖相似度，不能让它决定矛盾事实的方向。
- apps/daemon/src/app.ts:1022–1062、1099–1103 提供列表、逐条决定、Markdown 编辑与清除。apps/web/src/RightPane.tsx:334–362 目前将所有 pending 列在「新学到的，等你确认」，只展示前 5 项。soul.tsx:112–132 管理已生效内容。
- docs/07-architecture.md、docs/09-m6-muse-and-memory.md 与 .trellis/spec/core/backend/security-and-memory.md 要求由代码隔离来源，外部和高情绪待确认不直接生效。继续沿用现有身份检查、凭据拦截和本地召回。
