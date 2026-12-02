# `@nuonuo/agent-runtime` 开发规范

> 无状态持久化会话事件流、步间收件箱注入、后台进程、Blob 溢出召回、浏览器与 MCP 运行时（`packages/agent-runtime`）。

---

## 开发前检查清单（Pre-Development Checklist）

修改 `packages/agent-runtime` 前必读：
1. [目录结构](./directory-structure.md) — 运行时核心与 4 组内置工具布局
2. [会话事件流与可靠性规范](./session-and-reliability.md) — 无状态事件流、Prompt Cache 卫生、原子收件箱、全双工中断、崩溃标记、超时重试与上下文压缩
3. [工具安全与环境隔离规范](./tools-and-isolation.md) — `workerEnv` 脱敏、符号链接防护、`Jobs` 进程组与 PID 验真、浏览器接管互斥与 MCP 最小环境
4. [质量与测试规范](./quality-guidelines.md) — `testing.ts` 脚本化测试原语与禁用清单
5. 共享指南：[跨层思维指南](../../guides/cross-layer-thinking-guide.md)

---

## 模块定位

- **包名**：`@nuonuo/agent-runtime`（`packages/agent-runtime`，仅依赖 `@nuonuo/db`、`@nuonuo/models`）
- **验证命令**：`pnpm test packages/agent-runtime/src/` 与 `pnpm check`
