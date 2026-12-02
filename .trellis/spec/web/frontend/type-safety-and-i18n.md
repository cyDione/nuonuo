# `@nuonuo/web` 跨端镜像类型与双语 i18n 规范

## 1. 跨端镜像类型规范（`apps/daemon/src/web-types.test.ts` + `harness.test.ts` 守卫）

由于 `apps/web` 零 `@nuonuo/*` 依赖，以下 6 组字面量类型在 Web 端镜像定义，增删枚举值时**必须与后端同步**：

| Web 端符号 | Web 端定义文件 | 后端对应常量 |
| --- | --- | --- |
| `ProviderKind` | `apps/web/src/api.ts` | `packages/models/src/catalog.ts` (`PROVIDER_KINDS`) |
| `RoleId` | `apps/web/src/api.ts` | `packages/models/src/roles.ts` (`ROLE_IDS`) |
| `FeedIcon` | `apps/web/src/api.ts` | `packages/core/src/feed.ts` (`FEED_ICONS`) |
| `LocalApp` | `apps/web/src/api.ts`（并用于 `chatparts.tsx`） | `packages/core/src/access.ts` (`LOCAL_APPS`) |
| `ModelType` | `apps/web/src/settings/hooks.ts` | `packages/models/src/discovery.ts` (`MODEL_TYPES`) |
| `SETTINGS_TABS` | `apps/web/src/route.ts` | `packages/core/src/agents.ts` (`OpenLink`) |

> **语法要求（重要）**：`web-types.test.ts` 使用单行正则 `export type ${name} = ([^\n]+)` 提取上述联合类型，因此 `ProviderKind`、`RoleId`、`FeedIcon`、`LocalApp`、`ModelType` 的 `export type` 声明**必须保持单行，禁止自动格式化折行**。

## 2. 双语 i18n 规范（`i18n.ts`, `i18n.en.ts`）

- `apps/web/src` 中**所有面向用户的中文界面文案**必须用 `tx('中文原文', arg0, arg1, ...)` 包裹，动态插值统一使用位置占位符 `{0}`、`{1}`。
- 必须在 `apps/web/src/i18n.en.ts` 的 `EN` 字典中同步补齐完全匹配的英文翻译。
- 语言偏好（`'zh' | 'en' | 'system'`）存 `localStorage['sa-ui-language']`，切换时经 `setUiLanguage` 刷新页面生效。
- **自动化硬守卫（`apps/daemon/src/harness.test.ts`）**：
  1. 静态扫描 `apps/web/src` 全部非测试 `.ts`/`.tsx` 中的 `tx('...')` 字面量键，漏译即红灯。
  2. 校验 `i18n.en.ts` 每组中英文中的 `{N}` 占位符集合完全一致，编号不一致或遗漏即红灯。
- 禁止把动态拼接的模板字符串传给 `tx(...)`（静态扫描无法校验且查不到译文键）；动态值一律走 `{0}`、`{1}` 实参。
