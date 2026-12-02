# `@nuonuo/sources` 目录结构

## 源码布局（`packages/sources/src/`）

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `index.ts` | 包统一入口 | 重新导出除 `computer-browserd.ts` 外全部模块 |
| `kind.ts` | 来源插件协议类型定义 | `SourceKind<C>`, `SourceContext<C>`, `FieldSpec`, `Health`, `SavedFile`, `SourceAction`, `DeviceCode`, `OutgoingMessage` |
| `registry.ts` | 来源注册表、配置/密钥隔离、外发队列与第三方代理 | `SourceRegistry`, `outsiderContext`, `SECRET_SET` (`'••••••'`), `SourceSettings`, `SecretPort` |
| `channel.mjs` + `channel.d.mts` | **零导入纯 JS** 聊天渠道公共壳（可直接运行于沙箱子进程内） | `makeDefineChannel`, `ChannelError`, `channelThread`, `parseChannelThread`, `plainText`, `splitText`, `fetchFile`, `runSocket` |
| `auth.mjs` + `auth.d.mts` | **仅依赖 `node:crypto` 纯 JS** 鉴权共用层 | `oauth`（PKCE 授权码 / Device Flow）, `appToken`（单飞租户 Token 缓存） |
| `channel-scaffold.ts` | `nuonuo channel new` 脚手架与预设模板 | `CHANNEL_PRESETS`, `scaffoldChannel` |
| `github.ts` / `fake-github.ts` | 内置 GitHub REST 轮询来源与测试替身 | `githubKind`, `GithubConfigSchema`, `FakeGithub` |
| `cron.ts` / `routines.ts` | 5 字段本地时间 Cron 解析与定时例行任务来源（`id: 'cron'`） | `parseCron`, `nextRun`, `Routines`, `routinesKind` |
| `plugins.ts` | 插件管理器与 SDK 构造 | `PluginManager`, `PLUGIN_API_VERSION` (`1`), `definePlugin`, `defineChannel`, `sdk`, `NuonuoPlugin`, `PluginManifest` |
| `plugin-sandbox.ts` + `plugin-runner.mjs` | 第三方插件 Node 权限沙箱宿主与纯 JS 子进程入口 | `PluginSandbox`, `SandboxHost`, `runnerPath`, `permissionFlag`, `sandboxWanted` |
| `plugin-install.ts` + `plugin-deps.ts` | 零依赖安全下载/解压与纯 JS npm 依赖安装（不执行生命周期脚本） | `parseOrigin`, `fetchPlugin`, `extractTarball`, `installDependencies` |
| `plugin-window.ts` | 插件设置页与沙箱 iframe 窗口桥 | `PluginWindow`, `WINDOW_HEADERS`, `BRIDGE_JS`, `readSettings`, `readWindow` |
| `computer.ts` + `computer-browserd.ts` | 云电脑共用层、X11/Docker 隔离执行与内嵌远端 `browserd.mjs` | `Computers`, `defineComputer`, `computerExtension`, `ComputerError`, `runApproved` |

## 打包联动注意

`apps/daemon/tsdown.config.ts` 的 `build:done` 钩子会将 `plugin-runner.mjs`、`channel.mjs`、`auth.mjs` 拷贝至 `apps/daemon/dist/` 供沙箱进程 fork 加载。修改或新增沙箱子进程所需的纯 `.mjs` 文件时，**必须同步更新 `apps/daemon/tsdown.config.ts` 与 `plugin-sandbox.ts` 的 `--allow-fs-read` 白名单**。

## 测试文件（10 个）

`auth.test.ts`, `computer.test.ts`, `computer-instabox.live.test.ts`, `github.test.ts`, `npm-registry.test.ts`, `plugin-inline.test.ts`, `plugin-install.test.ts`, `plugin-window.test.ts`, `plugins.test.ts`, `routines.test.ts`。
