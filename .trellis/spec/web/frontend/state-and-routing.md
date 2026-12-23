# `@nuonuo/web` 状态管理与路由规范

## 1. 状态分层（禁止引入 Redux / Zustand）

| 状态类型 | 标准方案 | 真实示例 |
| --- | --- | --- |
| **服务端异步状态** | **TanStack Query v5**（`@tanstack/react-query`） | `['health', ...]`, `['conversations']`, `['messages', id]`, `['main-conversation']`, `['tickets']`, `['ticket', id]`, `['persona']`, `['memories']`, `['memories', 'markdown']`, `['catalog']`, `['providers']`, `['roles']`, `['models', providerId, role]`, `['notify']`, `['feed']`, `['goals']`, `['ideas']`, `['artifacts']`, `['browsers']` |
| **全局/瞬态客户端状态** | 模块级变量 + 订阅 Set + React 19 **`useSyncExternalStore`** | `useConnection` (`connection.ts`), `useLive` / `useActivityOpen` / `useOpenTask` (`live.ts`), `usePrefs` (`prefs.ts`), `usePanes` (`shell.tsx`), `usePaneTab` (`RightPane.tsx`) |
| **组件局部交互状态** | React `useState` / `useReducer` / `useRef` | 表单草稿、浮层开关、选中态 |

**缓存更新模式**：
- **每个不同返回结构的后端端点必须使用互不冲突的 `queryKey`**：例如权限访问控制 `GET /v1/settings/access` 使用 `['access']`（对齐服务端 `settings.updated` 事件 key），而服务端网络配置 `GET /v1/system/access` 必须使用 `['system-access']`，严禁两个不同结构的端点共用同一 `queryKey` 导致切页时命中异构缓存引发运行时崩溃。
- 变更操作（Mutation）优先使用 `qc.setQueryData` 做乐观更新 + `onSettled`/`onSuccess` 触发 `qc.invalidateQueries`；对可能与后台旁路并发冲突的长文本编辑（如 `MemorySheet` `PUT /v1/memories/markdown`），在进入编辑态时快照 `baseVersion`（参见 `memory-state.ts` `syncServerMarkdown`），禁止后台刷新重置用户正在输入的 `draft`，并在收到 `409` 时保留草稿提示核对。
- 全局 `QueryClient`（`main.tsx`）禁用 `refetchOnWindowFocus`，并在 `401` 时跳过重试（交由 `authedFetch` 刷新认证）。
- 聊天兜底轮询严格通过 `pendingReplyPollInterval()`（`live.ts`）控制：空闲时返回 `false`（零轮询），仅在等待助手回复的 120s 窗口内开启（在线 3.5s / 离线 1.5s）。

## 2. Hash 路由（`apps/web/src/route.ts`）

- 纯函数 `parseRoute(hash)` + `useRoute()`（监听 `hashchange`）+ `go(path)` + `leaveSettings()`（记住进入设置前的非设置路径）。
- 支持路由：`#/`、`#/c/:id`、`#/new`、`#/activity`、`#/library`、`#/goals`、`#/ideas`、`#/me`（跳转主聊并打开右侧 `'who'` 页签）、`#/quick`、`#/waiting`、`#/settings/:tab(/:item)`。
- 历史兼容重定向：`settings/instructions` / `settings/memory` → `{ page: 'me' }`；`settings/review` → `{ page: 'settings', tab: 'execution' }`。
- **修改 `SETTINGS_TABS` 必须同步**：同时更新 `packages/core/src/agents.ts` 的 `OpenLink` 正则与描述（`harness.test.ts` 强校验）。

## 3. 偏好同步与设置 Hooks（`prefs.ts`, `settings/hooks.ts`）

- `prefs.ts` 将主题、强调色、字号、减少动效、语音与快捷键存 `localStorage['sa-prefs']`，监听 `storage` 跨标签同步，并镜像写入 `PUT /v1/settings/client-prefs`（收到 SSE `prefs.updated` 时反向合并）。
- `settings/hooks.ts` 收口设置页共享查询：`useCatalog()`、`useProviders()`、`useModelOptions(provider, role)`（非错误结果 `staleTime: 10m`）、`useNotify()`（乐观 `PUT /settings/notifications`）、`useDesktopPrefs()`（在纯浏览器环境安全返回 `null`）。
