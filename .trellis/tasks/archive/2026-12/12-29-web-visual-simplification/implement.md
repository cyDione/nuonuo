# 糯糯 Web 全站视觉精简与侧栏折叠 — 实施规划（v1）

- **任务目录**：`.trellis/tasks/12-29-web-visual-simplification`
- **版本与状态**：方案 `v1` · `2026-12-29` · 当前处于 **Trellis Phase 1（1.1 规划，`status: planning`）**，**尚未获准实施或提交**
- **仓库与基线**：`/Users/wuchunyu/Documents/MyProjects/nuonuo` · `main@f8efbabe9d093f7d3934a70a82473be4cbff0066`
- **配套基准文档**：[需求与验收](prd.md)（R1–R5、AC01–AC08）、[视觉方案](design.md)、[全站页面盘点](research/web-surfaces.md)、[图稿记录](research/mockups.md)
  - **已归集视觉图稿（`WEB-PLAN-R1`）及使用边界**：已核验 `WEB-PLAN-R1`（Kettu Worker ID `aa832897-dd87-43fe-a7b3-312bd179aaf7` / 回执内部 ID `6cf4710b-e3ab-4a8f-93e2-90997212f94f`，基线 `main@f8efbabe9d093f7d3934a70a82473be4cbff0066`，零产品文件修改）交付的两张文档静态图：[浅色聊天与用量](research/chat-usage.png)（sha256 前 12 位 `bb3ddc58fca9`）、[深色点子与手机用量](research/ideas-mobile.png)（sha256 前 12 位 `c2fb1052e64a`）。**确认两图可用于 v1 方案审阅，不作技术实施硬编码依据或运行时验收证据**：图中「近 7 天」与数值仅为静态示例，实际默认范围仍为**「今天」**（`'1'`）；右侧栏顶部切换实施时保留**可读文字名称及原有四页签顺序**（`活动 · 浏览器 · 它是谁 · 权限`）；窄屏与桌面各自沿用原有导航结构（手机抽屉与设置原生分组 `<select>` vs 桌面左悬浮胶囊栏与可折叠侧栏）；深浅静态拼排示意绝不代替第六节真实视口与交互验收。

---

## 一、实施边界与不可突破红线

1. **允许修改范围**：仅限 `apps/web/src/**` 自有前端样式、视图组件、纯前端分组状态辅助模块及配套单元测试与英文词典 `apps/web/src/i18n.en.ts`。
2. **严禁触碰范围**：
   - 不修改任何后端包（`packages/*`、`apps/daemon`）、桌面原生进程（`apps/desktop` 主进程/preload）、SDK（`packages/client`）、数据库 Schema 与迁移；
   - 不新增第三方 npm 依赖，不修改 `apps/web/package.json`（保持零 `@nuonuo/*` 依赖）与 `apps/web/vite.config.ts`（保持 `base: './'` 与既有 `manualChunks` 按需拆包边界）；
   - 不改动 `/v1/*` 请求路径、参数与响应口径，不新增后端偏好同步字段，不改动鉴权状态机（`connection.ts`）、SSE 游标流（`live.ts`）、模型路由/设置决策规则或 `prompts.ts` / `voice.ts`；
   - 不改动 `ProviderKind`、`RoleId`、`FeedIcon`、`LocalApp`、`ModelType` 单行联合类型及 `SETTINGS_TABS` 15 项路由标识与历史兼容重定向；
   - 不向 HTML 产物预览 iframe（`preview.tsx`）、第三方插件窗口 iframe（`settings/PluginWindow.tsx`）、云桌面流或用户上传内容注入样式，**严禁给上述沙箱 iframe 添加 `allow-same-origin`**。
3. **既有核心能力保护**：
   - **高危交互物理隔离**：高危审批（`NeedsYou` / `ApprovalCardView`）必须继续硬编码挂载确定性 `<ApprovalFacts details={a.details} />`，`mac_permission` 继续由 `ChatCard` 硬编码渲染，严禁转交 `SurfaceView`；`groupOwnerAsks` 不吞没审批与浏览器接管，`canWriteTaskScopes` 与 `!t.attentionDeferredAt` 双重门控「稍后处理」。
   - **浏览器只读预览与接管契约**：所有浏览器与云桌面入口（含 `settings/Execution.tsx`「打开桌面」固定传 `{ viewOnly: true }`）默认只进入 `'preview'` 只读预览；仅明确点击「接管」成功后进入 `'active'` 交互态；处于 `'active'` 态点交还、`X`、`Escape` 或遮罩统一经 `BrowserSession.requestDismiss()` 进入 `'remind'` 表单残留检查确认，确认交还成功后才关窗。
   - **性能与自适应预算**：保留 `layout-responsive.ts` 视口预算状态机（`768px`、`1280px` 分界与 `MIN_CHAT_STAGE = 640px`）、`.chat-stage` + `.chat-column`、`Composer` 草稿内聚、`MemoMarkdown`、80 条 `sliceMessageWindow` 窗口化与滚动锚点补偿、`TaskDrawer` 内高频耗时读秒与流式文本叶子组件化（`RunningBadgeAndElapsed`、`LiveWorkerNote`；右栏活动普通运行项首屏不再挂秒表）、`html.blurred` 暂停常驻动画及 `.settings-static` 零动效。

---

## 二、授权前检查清单（进入 Phase 2 前置门禁）

在用户审阅方案并明确同意“开始实施”前，必须逐项满足以下条件，**严禁提前运行 `task.py start` 或派发开发会话**：

- [ ] **规划产物齐全且口径一致**：`prd.md`、`design.md`、`implement.md` 与 `research/web-surfaces.md` 均已落盘，AC01–AC08、默认开合策略、字号留白目标及安全边界无冲突。
- [ ] **上下文清单校验通过**：`implement.jsonl` 与 `check.jsonl` 已填入真实 `.trellis/spec/web/frontend/*.md`、跨层指南与研究文档，运行 `python3 ./.trellis/scripts/task.py validate .trellis/tasks/12-29-web-visual-simplification` 通过。
- [ ] **基线与工作区核对**：确认当前仓库位于 `main@f8efbabe9d093f7d3934a70a82473be4cbff0066`（或用户确认的最新基线），快照当前工作区既有未提交改动（`.trellis/config.yaml` 及其他 `.trellis/tasks/*` 目录），确保后续集成与提交绝不误覆盖或混入无关文件。
- [ ] **用户明确实施授权**：Main 向用户呈交方案评审，待用户明确批准进入实施后，在所属会话执行 `python3 ./.trellis/scripts/task.py start 12-29-web-visual-simplification` 将状态由 `planning` 切换为 `in_progress`，再按第六节派发隔离工作区 Worker。

---

## 三、验收编号覆盖总表（AC01–AC08）

| 验收编号 | 关联需求 | 核心落点工作包 | 关键核验依据 |
| --- | --- | --- | --- |
| **AC01** 全站层次和间距 | R1 | WP1、WP2、WP3、WP4、WP5 | 全站自有入口（主壳、4 内容页、设置 15 页及详情、灵魂/记忆、连接、引导、离线、搜索、快问、任务、预览、弹窗）去除逐行装饰线与套娃重框，组距（桌面 32–40px / 手机 24–32px）显著大于组内间距，输入/选择/焦点边界清晰。 |
| **AC02** 对话与阅读 | R1、R2 | WP1、WP4 | 主聊/侧聊顶栏、消息列、提示横幅、输入区沿 `.chat-column` 对齐；去除 `cron` 与 `Compacted` 两侧装饰横线及顶栏硬底线；长会话窗口化、附件、引用、草稿、查找（`⌘F`）及触屏操作正常。 |
| **AC03** 数值与明细 | R2 | WP1、WP3 | 用量页默认「今天」，独立放宽至可容四列数字，空间不足或移动端依次减为两列、单列；36–44px（手机 28–34px）核心值按「调用、Token、缓存读、估算费用」排列，带短标签与单位且完整值不省略；「按模型查看明细」一次展开原八列（明确 Token 为输入+输出之和），**当存在调用失败（`failures > 0`）时在折叠入口旁直接标明失败总数**，缺价显示 `—` 并保留说明（绝不伪造零），取数中、接口失败、无调用、未定价与实际零清晰区分；动态与目标仅在有数值时突出 48–52px 主数字，保留趋势、目标量、进度与原操作。 |
| **AC04** 分组与定位 | R3 | WP2 | 左栏（侧聊默认展开、来自外部与已归档默认收起）、右栏活动（**待确认、待决定或有风险的项常显不折叠**；普通分组中**「正在执行」`going` 与「等待对方回复」`waitingReply` 明确区分**、默认展开，**普通历史**默认收起且有新失败时组头提示；四页签保留可读名称与原顺序）、设置五组（默认展开当前组）均可独立开合；本窗口内记录手动选择，**切往其他路由返回或移动/浮层抽屉重挂时还原手动选择并按当前项定位，打开具体项自动展开所在组后仍允许用户手动再收起（收起时组头保留当前位置及未读/异常提示），后台轮询或 SSE 刷新绝不抢回已收起的组**；**搜索时临时展开命中组（不写回手动状态），清除搜索后恢复搜索前手动开合，若搜索期间选中了新项则同时露出新选中项所在组**；与整栏开关/宽度（`sa-panes-v15`）完全分离。 |
| **AC05** 卡片和列表 | R2、R4 | WP1、WP3 | **点子废除两排不等宽网格，统一按中心容器可用宽度采用等宽两列（`1fr 1fr`），单卡可用宽度 `<280px` 或移动端减为单列**，「你可能还想」独立轻排于网格下方；**成果按中心容器可用宽度最多等宽三列，单卡 `<220px` 或移动端逐级减为两列、单列**；跨行共享列线，末行缺项沿用原列线不拉宽单卡、不补假卡；同排标题、正文起点与底部动作对齐，长标题可换行、正文撑高整行不遮按钮；动态按日期轻排，目标拖排、点子处理、成果筛选排序与预览完整可用。 |
| **AC06** 状态与权限 | R5 | WP1、WP2、WP4、WP5 | 普通完成/在线状态去掉整块红绿底色与大色标；**活动栏普通运行项（`going`）首屏仅保留任务名、实际当前动作和必要状态，不再挂步骤胶囊、秒表或固定假进度条**（真实步骤、耗时和日志在 `TaskDrawer` 的 `RunningBadgeAndElapsed` 等叶子组件查看）；**等待对方回复（`waitingReply`）保留独立安静的等待提示与关键到期/核实时点，绝不显示为正在运行，其中待决定或有风险的项常显**；失败、待决定、暂停影响、未发草稿、`<ApprovalFacts />` 审批实参、代价与恢复操作无需靠颜色或悬停即可识别；浏览器只读预览、明确接管、交还前表单残留确认与沙箱隔离零退化。 |
| **AC07** 自适应与可访问性 | R1、R3、R4 | WP1、WP2、WP3、WP4、WP5 | `390 / 768 / 1024 / 1280 / 1440 / 1600px` 及双栏临界宽度往返缩放无意外横滚、黑幕闪现或丢焦点，宽表与代码块局部滚动；分组头支持键盘与触屏操作并暴露 `aria-expanded`，收起后子项退出 Tab 序且收起前将组内焦点归还组头；三档字号、浅深主题、6 套强调色及减少动效下对比度达标（正文 `>=4.5:1`，大字/必要控件 `>=3:1`）。 |
| **AC08** 双语与工程回归 | R5 | WP2、WP3、WP4、WP5 | 全部新增中文走 `tx(...)` 且与 `i18n.en.ts` 词条及 `{0}`/`{1}` 占位符完全对齐，同步清理删减文案遗留的孤儿翻译键；懒加载拆包、快捷键、Hash 路由与镜像类型守卫不回归，`pnpm check` 全绿，交付代表性画面与实机证据并单列未覆盖项。 |

---

## 四、有序工作包拆解（WP1 → WP5）

### WP1：全站基础视觉原语、间距尺度与状态标签收敛（等级：M）

- **前置依赖**：无（全站视觉基线，必须最先完成）。
- **允许修改范围**：
  - `apps/web/src/index.css`
  - `apps/web/src/ui.tsx`
  - `apps/web/src/settings/kit.tsx`
- **对照现状与改造内容**：
  1. **表面层次与边框阴影克制（`index.css`）**：
     - 保留现有浅/深色主题变量、6 套强调色、`html[data-text="small"|"large"]` 根字号缩放、`html[data-motion="reduce"]`、`.settings-static`、`html.blurred` 动画暂停及 `.chat-stage` / `.chat-column` 容器机制；严禁引入全局通配抹除规则或 `*:hover`。
     - 收敛 `.ceramic-card` 与通用表面的默认投影和描边强度：独立可操作卡片最多保留一层干净浅色面与克制边界，为内容页容器查询（`@container`）提供中心区可用宽度断点支撑，确保双栏展开压缩中心区宽度时网格按容器而非视口减列。
  2. **通用控件与空/错态呼吸感（`ui.tsx`）**：
     - 保持 `Button`、`IconButton`、`Seg` 的点击热区、可辨识边界与 `:focus-visible` 焦点环（对比度 `>=3:1`）；`Empty` 与 `ErrorBoundary` 拉大上下留白，不套冗余外框。
  3. **设置与数字共享套件重构（`settings/kit.tsx`）**：
     - `Page`：拉大页面顶部与组间垂直间距（默认字号下桌面组距 `32–40px`、手机 `24–32px`，采用 `rem` 随字号偏好缩放），支持为需要宽排统计的页面（如用量页）传入更宽的容器变体。
     - `Section` / `Row` / `Block` / `Foot`：去掉 `Section` 当前 `ceramic-card` 厚重外框与 `[&>*+*]:border-t [&>*+*]:border-line` 逐行死板分割线，改用组标题 + 柔和浅底面（或留白分组）+ 紧凑对齐的行内排版（标题与所属内容相距 `12–16px`，正文与辅助说明紧凑贴合，右侧输入/选择/开关保持清晰控件边界与足够行高点击区）。
     - `Pill`：去除硬框胶囊套红绿底/重色块，普通在线/已连接状态改为安静的小圆点或小图标配中性文字；警告与错误保留明确语义色辅助与可读文字。
     - `Stat`：去掉每个指标各自套一层 `.ceramic-card` 圆角重框的碎片化写法，升级为大号等宽数字（`tabular-nums`，桌面 `36–44px`、手机 `28–34px`）+ 短标签（与数值间距 `6–8px`）+ 明确单位/币种的舒展数字原语。
- **验收编号**：AC01、AC03（原语）、AC06（状态原语）、AC07（对比度/字号/动效基线）。
- **本包必验项**：`pnpm --filter @nuonuo/web typecheck`。

---

### WP2：三处侧栏分组折叠状态机、深链/搜索定位与伴随面板去噪（等级：M）

- **前置依赖**：WP1。
- **允许修改范围**：
  - `apps/web/src/group-collapse.ts`（新增：零 DOM 耦合的本窗口分组开合、深链自动展开与搜索临时展开恢复纯函数 store）
  - `apps/web/src/group-collapse.test.ts`（新增：Node 环境 Vitest 纯逻辑单元测试）
  - `apps/web/src/Sidebar.tsx`
  - `apps/web/src/More.tsx`
  - `apps/web/src/App.tsx`（仅 `MobileBar`、`Offline`、`Centered` 外壳留白与无冗余框微调，不动 `Layout` 双栏挂载结构与 `shell.tsx` / `layout-responsive.ts`）
  - `apps/web/src/RightPane.tsx`
  - `apps/web/src/watch.tsx`
  - `apps/web/src/mood.tsx`
  - `apps/web/src/skills.tsx`
  - `apps/web/src/soul.tsx`
  - `apps/web/src/settings/Settings.tsx`
- **对照现状与改造内容**：
  1. **本窗口分组折叠与定位纯函数模型（`group-collapse.ts` + `group-collapse.test.ts`）**：
     - 以稳定分组 ID（如 `threads:side` / `threads:outside` / `threads:archived`、`activity:going` / `activity:waiting-reply` / `activity:history`、`settings:<groupKey>`）记录**当前窗口本次使用期间**用户的手动开合选择（模块内存级 `useSyncExternalStore`，不写 `PUT /v1/settings/client-prefs`、不写长期 `localStorage`、不污染 `sa-panes-v15` 整栏开关和拖拽宽度，折叠操作不触发任何额外接口写入或标记已读）。
     - **手动恢复与路由定位契约**（必须在 `group-collapse.test.ts` 逐条单测覆盖）：
       1. **点击单组独立切换**：点击组标题仅切换该组手动状态，不影响其他组；即便该组包含当前打开的对话/设置项，展开定位后用户**仍可手动再将其收起**（禁止在渲染期写死 `open = manual || hasActive`，而是在激活目标路由/切换当前项 ID 或抽屉重挂需定位当前项时触发自动展开，随后允许用户手动收起，并在收起后的组头上显示当前位置标记及未读/异常提示）。
       2. **跨路由与抽屉重挂恢复**：从聊天切到动态/目标/设置再返回，或窗口跨 `768px` / `1280px` 导致桌面侧栏与移动/浮层抽屉卸载重挂时，完整保留本窗口已记录的手动分组开合选择并按当前活动项还原定位；**普通后台 TanStack Query 轮询或 SSE 事件刷新绝不覆盖或抢回用户手动收起的组**。
       3. **搜索临时视图与清除恢复**：搜索词非空（`q.trim().length > 0`）时进入只读**临时展开态**，展开所有存在命中项的分组，绝不改写搜索前的手动开合记录；当用户**清除搜索词**（删空或重置）时，立即恢复搜索前的手动开合状态——若用户在搜索期间未切换选中项，完全还原搜索前开合；若用户在搜索期间点击选中了新的目标项，则还原其他组手动状态的同时**自动保持新选中项所在组展开**，确保新选中项在视野内不丢失。
     - 可访问性辅助：统一分组头 `<button type="button" aria-expanded={...}>` 与组内新建/更多操作物理分离（禁止按钮嵌按钮）；收起时若 `document.activeElement` 位于即将隐藏的子树内，先将焦点平滑移回对应分组头按钮，隐藏子项彻底退出 Tab 焦点序。
  2. **左侧对话列表与移动抽屉（`Sidebar.tsx`、`More.tsx`、`App.tsx`）**：
     - 保留桌面左悬浮主导航 `FloatingRail`（去掉两条 `h-px bg-line` 装饰短线，改用组间距区分头像、主页面与搜索/设置）；主聊卡片与新建侧聊入口始终直达。
     - `ThreadList`（桌面左栏、平板浮层抽屉与手机抽屉共用同一套分组状态）：默认**「侧聊」展开，「来自外部」与「已归档」收起**（无侧聊时沿用原空态引导）；收起时组头保留当前会话所在位置标记及组内未读/「等你点头」提示点或短计数；打开 `#/c/:id` 时展开对应组并定位，用户手动再收起后组头仍标明当前所在组。
     - 精简 `ThreadPanel`、`MobileSidebarBody`、`MobileBar`、`More` 弹层中的多余分割线与套框。
  3. **右侧伴随面板四页签与灵魂/记忆抽屉（`RightPane.tsx`、`watch.tsx`、`mood.tsx`、`skills.tsx`、`soul.tsx`）**：
     - 顶部 `Seg` 保持现有四页签顺序与**可读文字名称**（`活动`、`浏览器`、`它是谁`、`权限`）。
     - `ActivityTab` 分层与可区分状态契约：
       - **置顶常显区（不可折叠隐藏）**：`waitingOwner`（等你点头、审批、问题、浏览器接管、必须处理的受阻/失败项）以及 `waitingReply` 中**待用户决定或有风险的项**（如 `followupPhase(f) === 'attention'`、`unverifiable` 无法核实、补发待重新计时等需主人判断的跟进项）始终常显。
       - **正在执行（`going`）**：独立可折叠普通组（默认展开）。**普通运行项首屏仅保留任务名、实际当前动作（如 `currentStep.label` 或最新动作摘要）和必要运行状态指示，不再挂载「第 N 步」步骤胶囊、首屏秒表（`RunningElapsedText`）或 `w-2/3` 固定假进度色条**；真实步骤、耗时读秒与完整日志统一在点击打开既有任务详情 `TaskDrawer`（由 `RunningBadgeAndElapsed`、`LiveWorkerNote` 等叶子化计时组件承载）查看；配套 `BrowserWatch`（`watch.tsx`）同步精简外框与重复步骤/分钟小字，保持只读画面查看入口。
       - **等待对方回复（安静等待态 `waitingReply`）**：**必须与「正在执行」（`going`）明确区分**（独立可折叠分组，默认展开；绝不混入 `going`、绝不挂旋转加载器显示为“正在运行”）；保留独立安静的等待提示、目标对象和**关键时点**（到期检查时间 `dueAt` 与时区、已暂停后台检查提示、草稿已备好未发送提示及改期/查看原邮件等操作）。
       - **普通历史（`dormantFollowup` + `history`）**：独立可折叠普通组（默认收起）；去除历史失败项整行 `bg-danger-soft` 大红底（改用错误图标 +「已停下」文字），收起期间若有新失败项在组头直接提示有异常（无需仅靠颜色判断）。
     - 精简 `FollowupActivityCard`、`AttentionControls`（暂停后台检查及影响预览）、`FollowupTrialControl` 与底部下次定时预告的多重边框，完整保留暂停影响预览与权限门控。
     - `WhoTab`、`PermissionsTab`、`MoodSection`/`MindWindow`、`SkillsSection`、`SoulSheet`/`MemorySheet`：去掉各节之间生硬的 `border-t border-line` 连续横线与嵌套内框，拉大节间留白，完整保留 `MemorySheet` 观察中/仅你可确认折叠组与 `409` 草稿冲突保护。
  4. **设置中心五组导航与用量宽容器支持（`settings/Settings.tsx`）**：
     - 桌面侧栏保留现有五组（助理、连接、安全、模型、应用）共 15 页，默认**展开当前 `tab` 所在组**（其余组可按需开合或默认收起，点击或深链跳往其他组时自动展开目标组）；输入「搜索设置」时临时展开所有匹配组，清空后恢复此前手动开合并露出当前选中项；去掉侧栏右边界生硬重线。
     - 手机端 `< md` 保留顶部「返回」与原生 `<select>` `<optgroup>` 分组选单（去顶栏冗余底线，用模糊轻底分隔）。
     - 为 `tab === 'usage'` 提供可容纳四列核心大数字的放宽内容容器宽度（其余 14 个表单设置页保持舒适阅读宽度 `max-w-[720px]`）。
- **验收编号**：AC01、AC04、AC06、AC07、AC08。
- **本包必验项**：`pnpm --filter @nuonuo/web typecheck` 与 `pnpm test apps/web/src/group-collapse.test.ts apps/web/src/layout-responsive.test.ts apps/web/src/route.test.ts`。

---

### WP3：核心大数字与可展开明细、容器自适应对齐卡片网格（等级：M）

- **前置依赖**：WP1、WP2（复用 WP1 数字原语与 WP2 `Settings.tsx` 用量页宽容器）。
- **允许修改范围**：
  - `apps/web/src/settings/Usage.tsx`
  - `apps/web/src/Activity.tsx`
  - `apps/web/src/goals.tsx`
  - `apps/web/src/ideas.tsx`
  - `apps/web/src/library.tsx`
  - `apps/web/src/preview.tsx`
- **对照现状与改造内容**：
  1. **用量页核心四数与一键展开明细（`settings/Usage.tsx`）**：
     - 首屏默认选中**「今天」**（`days = '1'`，保留今天 / 近 7 天 / 近 30 天切换），按固定顺序排列四个核心指标：**调用**、**Token**（短标签，在说明或表头明确为输入与输出之和）、**缓存读**、**估算费用**（沿用现有聚合与 `fmtUsd(total.cost)` 精度口径，未配置价格为 `null` 时显示 `—` 并保留缺价说明，绝不伪造 `$0.00`）。
     - 响应式与移动端减列：在放宽后的用量容器下宽时四列等基线排布，宽度不足时优先减为两列，手机极窄视口或大字号/长金额下再减为单列（`4 → 2 → 1` 列），数值采用 `36–44px`（手机 `28–34px`）`tabular-nums`，完整显示数值与币种/单位，不省略、不套四个厚重白瓷小框。
     - 明细折叠与失败入口提示：将原首屏直铺的八列宽表收进**「按模型查看明细」**可展开区（复用当前时间范围的同一份查询结果，不额外重复发请求）；计算当前时间范围总失败数 `totalFailures = rows.reduce((n, r) => n + r.failures, 0)`，**当 `totalFailures > 0` 时，必须在「按模型查看明细」折叠入口旁直接标明失败数**（例如可读文字标明 `N 次失败`），确保明细收起时异常绝不被隐藏；一次点击展开原八列（层、模型、调用、失败、输入、输出、缓存读、费用），列标题与金额/数值按列对齐，过宽时仅在表格自身容器内局部横向滚动；严格区分**取数加载中、接口请求失败、无调用记录、未定价（`—`）与实际零费用（`$0.00`）**五种不同反馈。
  2. **动态页与目标页主数字聚焦及列表轻排（`Activity.tsx`、`goals.tsx`）**：
     - `Activity.tsx`：`Hero` 仅在 `item.card` 含数值时突出 `48–52px` 核心大数字、单位、原价/前值对比与趋势方向，精简外围冗余字句；`DigestPanel` 去掉外框套内框（外 `ceramic` 内 `sunken` 双重盒），改为单层柔和分组；按天分组拉大组距，普通动态行与 `Noticed` 主动发现行去掉逐条厚重卡片投影，保持图标、标题、时间与动作紧凑对齐，触屏与键盘焦点下收藏/有用/少推操作可达。
     - `goals.tsx`：置顶/首卡量化目标突出 `48–52px` 核心数值、目标总量、单位与变化/进度方向（无数值目标保持自然文字主视觉，不造假数字）；普通目标卡与子目标清单去掉 `border-t` 硬分割线和重框，保留拖拽排序手柄、新增目标引导、子目标勾选及 AI 拆解建议。
  3. **点子页等宽两列与成果页三列容器自适应及移动端减列（`ideas.tsx`、`library.tsx`、`preview.tsx`）**：
     - `ideas.tsx`：彻底废除原第一排 `2fr_1fr_1fr` 与第二排 `1.6fr_1.6fr_1fr` 两套不等宽网格及 `wide` 特权列宽；外层容器启用 `@container`，按中心区实际可用列宽统一排布全部活动点子卡（保持原推荐顺序）：**空间充足时采用统一等宽两列（`grid-cols-2`，`1fr 1fr`），当单卡可用宽度 `< ~280px`（如双栏挤压或手机/窄视口移动端）时自动减为单列（`grid-cols-1`）**；奇数末行单卡沿用左列宽度，空位不拉宽单卡、不补假卡；同排卡片短标题区、正文起点与底部首要操作（`mt-auto`）共用行内对齐，长标题允许自然换行、长中英文正文撑高整行而不截断或遮挡按钮；「你可能还想」（`more`）作为独立轻量列表置于卡片网格下方，不再塞入卡片行挤占列宽。
     - `library.tsx`：同样基于中心容器实际可用宽度排布：**最多等宽三列，当单卡可用宽度 `< ~220px` 时逐级减为两列，在移动端窄视口下减为单列**；末行缺项沿用既有列线不拉宽单卡；缩略图、文件名（长名可合理换行或完整可读）与来源日期对齐，保留类型 `Seg` 筛选与最近/按名字排序。
     - `preview.tsx`：精简 `ArtifactModal` 头部硬线与CSV表格冗余外框，**100% 保持 HTML 产物 `<iframe srcDoc sandbox="allow-scripts allow-popups allow-forms">`（严禁加 `allow-same-origin`）**、鉴权媒体加载与原对话跳转。
- **验收编号**：AC01、AC03、AC05、AC06、AC07。
- **本包必验项**：`pnpm --filter @nuonuo/web typecheck` 与 `pnpm test apps/web/src/`。

---

### WP4：对话阅读流、高危审批/跟进语义卡、浏览器外框与辅助入口精简（等级：M）

- **前置依赖**：WP1。
- **允许修改范围**：
  - `apps/web/src/Chat.tsx`
  - `apps/web/src/chatparts.tsx`
  - `apps/web/src/tasks.tsx`
  - `apps/web/src/surface.tsx`
  - `apps/web/src/TaskDrawer.tsx`
  - `apps/web/src/browser.tsx`
  - `apps/web/src/handoff.tsx`
  - `apps/web/src/Connect.tsx`
  - `apps/web/src/QrScanner.tsx`
  - `apps/web/src/onboarding.tsx`
  - `apps/web/src/QuickAsk.tsx`
  - `apps/web/src/SearchBox.tsx`
- **对照现状与改造内容**：
  1. **对话舞台去装饰线与阅读节奏优化（`Chat.tsx`、`chatparts.tsx`）**：
     - 主聊与侧聊顶栏去掉 `border-b border-line/70` 硬底线，与消息列、未配置模型提示、错误提示、`Composer` 输入区严格共享 `.chat-column` 左右列线；拉大用户与助手轮次之间的呼吸间距，连续助手多气泡（`meta.bubbles`）用紧凑排版归组。
     - 去掉 `Chat.tsx` 中 `cron` 定时触发消息两侧的 `h-px flex-1 bg-line` 横线及 `chatparts.tsx` 中 `Compacted`（「前面 N 条整理好了」）两侧横线与胶囊描边，改为安静的居中轻文本触发器。
     - 触屏与键盘可达性：确保消息复制、引用、编辑、撤回、重试及 `FindBar`（`⌘F`）在触屏与键盘 `:focus-visible` 下清晰可用；保持 `Composer` 草稿隔离、拖拽/粘贴附件、`sliceMessageWindow` 80 条窗口化与 `scrollHeight` 锚点零回归。
  2. **审批、问题归组、跟进与生成式卡片去色块保事实（`tasks.tsx`、`surface.tsx`、`chatparts.tsx`、`TaskDrawer.tsx`）**：
     - `NeedsYou` / `ApprovalCardView`：去掉 `ApprovalCardView` 内部 `border-dashed` 分割线与 `ApprovalFacts` 多重描边，用浅底色块与清晰键值对齐突出服务端确定性提取的 `<ApprovalFacts details={a.details} />`（对象、动作、附件大小与 `sha256`、金额）及不可逆风险说明；审批确认按钮、范围授权（`standing === true`）及 `LearnedNote` 撤销完整保留。
     - `GroupedQuestions`：去掉外卡套内描边小卡的双重框，改用清晰分组间距分隔同会话多问题，严守 `canWriteTasks` 与 `!t.attentionDeferredAt` 的「稍后处理」门控。
     - `FollowupCard`（`chatparts.tsx`）与 `SurfaceView`（`surface.tsx`）：去掉卡片头部硬分割线与 `SurfaceView` 已提交态的“顶部绿胶囊 + 底部绿横幅”双重绿色强调（收敛为一处安静明确的勾选 + 结果回执文字）；`Timeline` 去掉 `divide-y` 逐行线；保留 `FollowupCard` 全部 9 个分支的核实时间、未发草稿提示、复制/重拟/改期/标为已处理动作与 `409` 刷新语义。
     - `TaskDrawer.tsx`：去掉已完成任务的绿色大胶囊底块（改为安静勾选图标 + 文字），失败与运行态保留明确文字、计时（`RunningBadgeAndElapsed`）与终止/重试动作；精简左右分栏线框，代码与终端输出块保持自身局部滚动。
  3. **浏览器预览/接管外框与连接/引导/快问/搜索精简（`browser.tsx`、`handoff.tsx`、`Connect.tsx`、`QrScanner.tsx`、`onboarding.tsx`、`QuickAsk.tsx`、`SearchBox.tsx`）**：
     - `browser.tsx` / `handoff.tsx`：仅适度弱化糯糯自有弹窗头部/底栏分割线与列表套框，**不触碰 `BrowserSession` 状态机、`LiveScreenshot`、云桌面 iframe 流、只读预览默认态、点击「接管」触发 `takeOver` 以及 `'active'` 态关闭必经 `requestDismiss() === 'remind'` 表单残留检查提醒的任何逻辑**。
     - `Connect.tsx` & `QrScanner.tsx`：去掉已保存服务列表、本地部署面板的多重边框，拉大表单组距，完整保留非加密远程 HTTP 风险勾选、配对码/密码/Passkey 三种登录、扫码识别与桌面一键本机/Docker 部署。
     - `onboarding.tsx`、`QuickAsk.tsx`、`SearchBox.tsx`：去掉步骤卡、搜索分组与快问底栏的硬分割线，拉大内边距，完整保留四步首次引导（含记忆导入预览确认才入库）、`⌘⇧Space` 透明背景与键盘上下键选条、`⌘K` 搜索历史/高亮与回车直问。
- **验收编号**：AC01、AC02、AC06、AC07、AC08。
- **本包必验项**：`pnpm --filter @nuonuo/web typecheck` 与 `pnpm test apps/web/src/browser-session.test.ts apps/web/src/followup.test.ts apps/web/src/chat-perf.test.ts apps/web/src/live.test.ts apps/web/src/connection.test.ts`。

---

### WP5：设置中心其余 14 子页全量精简、双语词典孤儿键收口与全量验证（等级：L）

- **前置依赖**：WP1、WP2、WP3、WP4。
- **允许修改范围**：
  - `apps/web/src/settings/Assistant.tsx`
  - `apps/web/src/settings/Routines.tsx`
  - `apps/web/src/settings/Sources.tsx`
  - `apps/web/src/settings/Plugins.tsx`
  - `apps/web/src/settings/PluginWindow.tsx`
  - `apps/web/src/settings/Mcp.tsx`
  - `apps/web/src/settings/Execution.tsx`
  - `apps/web/src/settings/Providers.tsx`
  - `apps/web/src/settings/ModelPicker.tsx`
  - `apps/web/src/settings/Roles.tsx`
  - `apps/web/src/settings/General.tsx`
  - `apps/web/src/settings/Notifications.tsx`
  - `apps/web/src/settings/Voice.tsx`
  - `apps/web/src/settings/Shortcuts.tsx`
  - `apps/web/src/settings/DataPrivacy.tsx`
  - `apps/web/src/settings/RawRecords.tsx`
  - `apps/web/src/settings/System.tsx`
  - `apps/web/src/i18n.en.ts`
- **对照现状与改造内容**：
  1. **14 个设置子页与插件窗口外框逐页走查去噪**：
     - 清理各子页在 `kit.tsx` 之外手写的逐行 `border-t border-line` / `divide-y`（如 `Roles.tsx` 高级语言模型层、`RawRecords.tsx` 原始事件与审核记录列表、`Notifications.tsx` 静音说明双层灰框与 `AgreementList`、`PluginWindow.tsx` 设置页 `divide-y`）、冗余重复教学小字和抢眼红绿胶囊（`Providers.tsx`、`Mcp.tsx`、`Execution.tsx`、`Plugins.tsx` 中的连通/在线/刚装好状态统一改为 WP1 温和状态样式，真实连接失败/未配置/加载失败保留明确错误原因与重试/跳转入口）。
     - 窄屏表单保护：核对 `Providers.tsx` 价格编辑五列网格、`Roles.tsx` 主模型选择行、`Assistant.tsx` 安静时间段、`System.tsx` 配对二维码与密码表单在手机宽度下的换行或局部横向滚动，杜绝控件重叠与整页意外横滚。
     - 安全约束复核：`Execution.tsx` 云电脑「打开桌面」保持 `{ viewOnly: true }`；`PluginWindow.tsx` 第三方插件 iframe 保持 `sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer"`（无 `allow-same-origin`）；`DataPrivacy.tsx` 清除记忆/聊天与 `System.tsx` 吊销设备保持明确后果说明与确认保护；全设置中心保持 `.settings-static` 零动效。
  2. **双语词典精确同步与孤儿键清理（`i18n.en.ts`）**：
     - 为 WP1–WP5 全部新增或调整后的 `tx('...')` 中文键补齐自然、简短的英文翻译，核对 `{0}`、`{1}` 位置占位符集合 100% 一致。
     - **关键守卫闭合**：`apps/daemon/src/harness.test.ts` 包含 `keeps apps/web/src/i18n.en.ts free of unreferenced orphan keys` 断言——凡在精简“满屏杂乱小字”过程中被移除或合并的旧 `tx('...')` 中文键，必须同步从 `i18n.en.ts` 删除（同时保留 `harness.test.ts` 白名单中的 13 个后端动态文案键 `dynamicBackendKeys` 不误删）。
  3. **全仓工程回归与浏览器实机走查**：
     - 运行全套单元测试、架构/类型/i18n 守卫测试与 `pnpm check` 生产构建，并按第六节视口与交互矩阵完成桌面/窄屏实机核验与证据留存。
- **验收编号**：AC01、AC06、AC07、AC08（全站收口）。
- **本包必验项**：`pnpm test apps/web/src/ apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts` 与 `pnpm check`。

---

## 五、依赖关系、风险控制与回退点

### 1. 工作包依赖与串并行策略

```mermaid
flowchart LR
  WP1["WP1 基础视觉原语与 kit.tsx"] --> WP2["WP2 三处侧栏分组折叠与右栏"]
  WP2 --> WP3["WP3 核心大数字与容器自适应卡片"]
  WP3 --> WP4["WP4 对话流、审批跟进与浏览器/接入"]
  WP4 --> WP5["WP5 设置 14 页走查、i18n 收口与全量验证"]
  WP5 --> R1["R1 独立只读评审"]
  R1 --> I1["I1 受控主工作区集成"]
```

- **冲突规避说明**：由于 WP2、WP3、WP4、WP5 均可能增删中文文案并汇聚到同一个 `apps/web/src/i18n.en.ts`（且 WP2 与 WP3 在 `Settings.tsx` 的用量页容器宽度上衔接），开发阶段采用**单条隔离工作区按序推进（或分波次串行移交，每波次建立干净 Git/快照回退锚点）**，严禁多个并行 Worker 同时并发改写 `i18n.en.ts` 与 `index.css` 造成词典冲突。

### 2. 核心风险与预防措施

| 风险项 | 触发原因 | 预防与拦截措施 |
| --- | --- | --- |
| **间距拉大后窄屏/双栏挤压横滚** | 外边距与卡片内边距放大后，在 `390px` 手机或 `1400px` 双栏并存（中心区仅 `640px`）时撑爆行宽 | 点子与成果一律改按中心容器可用宽度（`@container`）而非视口 `window` 断点切列；用量窄时逐级减为 2/1 列；八列明细表与代码块仅在自身容器 `overflow-x-auto` 局部滚动。 |
| **默认折叠隐藏待处理异常或深链迷失** | 左栏外部/归档、右栏历史、设置非当前组默认收起 | 「等你点头」与待决策项置顶常驻不进折叠；收起组头保留未读点与新失败提示；路由深链命中时自动展开目标组；搜索为只读临时展开态，清空后恢复手动选择且保持新选中项可见；`group-collapse.test.ts` 锁死全部状态流转。 |
| **弱化线框后控件与状态不可辨** | 去掉逐行分割线和红绿大色块后，输入框、选中项或报错对比度下降 | 严禁全局通配清零 `border` / `outline`；输入、选择、开关、拖放与 `:focus-visible` 保持 `>=3:1` 清晰边界，正文对比度 `>=4.5:1`；异常用明确图标 + 可读原因 + 恢复按钮表达。 |
| **删减文案触发 `harness.test.ts` 孤儿键失败** | 精简冗余说明小字后未同步清理 `i18n.en.ts` 旧词条 | WP5 专门执行 `pnpm test apps/daemon/src/harness.test.ts`，一次性清零漏译键、占位符错位与未引用孤儿键。 |
| **懒加载拆包退化或安全隔离破损** | 常驻侧栏误静态导入懒加载页面，或预览/插件 iframe 属性被误改 | 保持 `App.tsx` / `Settings.tsx` / `RightPane.tsx` / `search.tsx` 既有 `React.lazy` 边界，分组状态放纯轻量模块 `group-collapse.ts`；R1 评审专项核对 `sandbox` 属性、`ApprovalFacts` 与 `browser-session.test.ts`。 |

### 3. 分级回退点（Rollback Checkpoints）

- **CP1（基础原语回退点，WP1 完成后）**：若 `kit.tsx` 或 `index.css` 表面调整在部分暗色/高对比主题下导致表单层次不清，优先回调 `index.css` 表面透明度/边界变量或 `kit.tsx` `Section` 底色，无需回退业务页面逻辑。
- **CP2（分组折叠回退点，WP2 完成后）**：分组折叠全部收敛在 `group-collapse.ts` 及三处侧栏头部渲染；若某处折叠交互在特定抽屉下引发焦点异常，可单独将该区域的初始策略退回常驻展开，不影响 `shell.tsx` / `layout-responsive.ts` 整栏布局与其他页面。
- **CP3（单页卡片/数字回退点，WP3–WP4 完成后）**：`Usage.tsx`、`Activity.tsx`、`goals.tsx`、`ideas.tsx`、`library.tsx`、`Chat.tsx` 彼此文件完全正交；单一页面排版不理想时仅按文件粒度回退重调，不波及其他页面。
- **CP4（主工作区保护回退点，I1 集成前）**：全部开发在隔离工作区验证通过并经 R1 独立只读评审放行前不写入主工作区；主工作区既有的 `.trellis/config.yaml` 及其他 `.trellis/tasks/*` 未提交产物全程原样保留，绝不执行 `git reset --hard` 或 `git checkout -- .` 等破坏性命令，亦不触碰任何用户数据库或远端状态。

---

## 六、验证命令与桌面/窄屏交互验收标准

### 1. 必跑工程验证命令

| 阶段 | 命令 | 目的与触发条件 |
| --- | --- | --- |
| **前端类型快速检查** | `pnpm --filter @nuonuo/web typecheck` | 每个工作包改完立即核验 TypeScript 类型零报错 |
| **前端纯逻辑与状态机单测** | `pnpm test apps/web/src/` | 覆盖 `group-collapse`（新增）、`layout-responsive`、`browser-session`、`followup`、`chat-perf`、`live`、`connection`、`prefs`、`route` 全部纯逻辑回归 |
| **跨端架构与双语 i18n 硬守卫** | `pnpm test apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts` | 校验零 `@nuonuo/*` 越界依赖、无 `/api/` 或原生 `EventSource`、`SETTINGS_TABS` 路由对齐、6 组单行镜像类型对齐，以及 `tx(...)` 零漏译、占位符一致、零孤儿键 |
| **全仓交付必跑门禁** | `pnpm check` | **AGENTS.md 强制必跑**：11 个工作区 `typecheck` + 全部 Vitest 单元测试 + `apps/web` 与 `apps/daemon` 生产构建 |
| **条件触发门禁（按规则判定）** | `pnpm eval` | **按 `AGENTS.md` 第 4 节条件判定**：本任务严格限定在 `apps/web/src/**`，**不修改** `packages/core/src/prompts.ts`、`voice.ts` 或后端路由/设置决策规则，故正常实施**不触发** `pnpm eval`；若出现触及上述文件的计划外改动须立即拦截回退（除非用户另行明确授权改动上述规则文件，届时必跑 `pnpm eval`） |

### 2. 桌面与窄屏实机交互验收矩阵（浏览器渲染走查）

开发收口（WP5）与独立评审（R1）必须在真实浏览器（启动开发服务并通过浏览器工具访问）按以下维度实测并记录证据（**脱敏红线：所有截图与记录严禁包含真实用户隐私通信、API Key、会话令牌或有效配对码**）：

1. **多视口、双栏临界与移动端减列往返缩放**：
   - 依次在 `390px`（手机移动端单列、顶栏 `MobileBar`、左滑菜单抽屉、底部活动抽屉、设置原生 `<select>` 分组选单）、`768px`（`md` 左悬浮胶囊栏切换点）、`1024px`（平板左浮层会话抽屉 + 右侧抽屉）、`1280px`（`xl` 桌面单栏保护区，左右栏互斥保证中心区 `>=640px`）、`1440px`（双栏并存临界区）、`1600px`（宽屏双栏同时展开）之间来回拖拽缩放。
   - **合格判据**：全程无整页意外横向滚动条、跨 `1280px` 缩窗不闪出黑幕遮罩、聊天消息与输入框草稿不丢失；**点子在桌面等宽两列排布，在双栏挤压导致单卡 `<280px` 或 `390px` 移动端下可靠减为单列，奇数末行不拉宽单卡**；成果在宽容器下三列，单卡 `<220px` 及移动端依次减为两列、单列；同排标题、正文起点与底部操作按钮严格对齐。
2. **三处分组折叠、本窗口手动恢复、搜索清除与深链定位**：
   - **左栏**：验证初始「侧聊」展开、「来自外部」与「已归档」收起；访问 `#/c/<外部或归档会话ID>` 自动展开对应组并定位当前项，**随后点击该组标题仍可手动再收起且组头保留当前位置与未读/待处理提示**；切往动态/设置再返回或缩窄至 `390px` 打开移动抽屉重挂时，手动开合状态完整恢复；后台刷新不抢回已收起的组；开关整栏（`⌘\`）或拖拽改宽不影响各组手动开合状态。
   - **右栏活动**：验证顶部四页签保留可读名称与原顺序；**「等你点头」以及跟进中待决定或有风险的项始终常显不可折叠**；验证**「正在执行」（`going`）与「等待对方回复」（安静 `waitingReply`）明确区分**——前者首屏仅显示任务名、实际当前动作和必要运行状态（**无步骤胶囊、无首屏秒表、无固定假进度条**，点击进入 `TaskDrawer` 可看真实步骤、日志及 `RunningBadgeAndElapsed` 叶子化计时），后者显示独立安静的等待提示与关键检查时点（不显示为正在运行）；初始普通「历史记录」收起（有新失败记录时收起组头可见明确异常提示）；开关右栏（`⌘I`）前后手动分组状态与定位保持一致。
   - **设置导航与搜索清除**：验证五组默认展开当前 `tab` 所在组；访问 `#/settings/system`、`#/settings/providers/:id` 等深链或前进/后退自动展开对应组；手动调整若干组开合后输入「搜索设置」关键词（如 `MCP`、`token`、`Passkey`）临时展开全部命中组——**直接清空搜索词时完整恢复搜索前手动开合；搜索中点击切换到另一组的新设置页再清空搜索词时，恢复其余组手动状态并自动保持新选中项所在组展开**；`Esc` 从子项退回列表、再按退回聊天。
3. **核心大数字、明细展开与失败入口提示**：
   - 打开 `#/settings/usage`：确认默认时间范围为**「今天」**，切换今天 / 近 7 天 / 近 30 天结果与原口径一致；核对调用、Token（明确为输入+输出之和）、缓存读、估算费用四项大数字与单位完整不省略，窄视口与移动端平滑减为 2 列 / 1 列；**在存在失败调用（`failures > 0`）的数据下，确认明细收起时「按模型查看明细」入口旁直接标明失败数**，点击一次展开原八列且列标题与金额对齐；逐一核对取数中、接口失败、无调用、未填价格（`—` + 说明，不伪造零）与实际零值五种状态反馈；对比动态页 `Hero` 与目标页置顶目标（含无数值目标文字回退）。
4. **双语、浅深主题、字号、动效与键盘/触屏无障碍**：
   - 切换 **中文 / English**、**浅色 / 深色** + 至少 2 种强调色、**字号（小 / 标准 / 大）**、开启 **减少动态效果**（及核对设置页 `.settings-static` 全程无过渡动画）。
   - 纯键盘 `Tab` / `Shift+Tab` / `Enter` / `Space` 走查分组头：确认 `aria-expanded` 准确切换、收起后组内子项退出焦点顺序、焦点在组内触发收起时焦点安全归还组头、`:focus-visible` 轮廓在浅深主题下均清晰可见；模拟触屏（无 `:hover`）确认动态收藏/反馈、聊天引用/复制、目标菜单等关键操作可达。
5. **高危审批、权限隔离与浏览器接管专项复核**：
   - 核对审批卡 `<ApprovalFacts />` 真实参数、只读设备（无 `tasks:write`）不渲染「稍后处理」、`FollowupCard` 未发草稿语义；
   - 核对浏览器入口默认只读预览、点击「接管」才进入可交互态、在 `'active'` 接管态按 `Esc` 或点 `X` 必先弹出表单残留检查确认栏；核对 `preview.tsx` 与 `PluginWindow.tsx` 的 iframe `sandbox` 属性未混入 `allow-same-origin`。
6. **未覆盖项诚实披露**：凡因本机未接入真实外部渠道（如云电脑流、OAuth 远端回调、真实摄像头扫码）而采用模拟数据或代码契约核验的场景，必须在交付验收记录中单列说明已验范围与待用户实机确认项。

---

## 七、随后可供顶层代发的 Worker 清单摘要（仅规划 · 任一阶段均未批准执行）

> **状态声明**：当前任务处于 `planning` 阶段，**以下清单仅为供用户与 Main 审阅的后续派发规划摘要，任一 Worker 均未获准启动，未执行 `task.py start`，亦未创建任何子会话**。待用户批准方案并由所属会话执行 `task.py start` 后，由顶层按序为开发 Worker 分配隔离工作区串行推进（规避 `i18n.en.ts` 与共享样式并发冲突），最后经独立只读评审通过后执行受控集成。

### 1. 开发波次 `W1` — 基础视觉原语与三处侧栏分组折叠（承接 WP1 + WP2）

- **首行标识**：`Active task: .trellis/tasks/12-29-web-visual-simplification`
- **任务编号与角色**：`W1-foundation-and-collapsible-nav` · `role: "Worker"`
- **职责**：完成 WP1（`index.css`、`ui.tsx`、`settings/kit.tsx` 去逐行硬线、去套娃重框、组距/数字/状态标签原语重构）与 WP2（新增 `group-collapse.ts` + `group-collapse.test.ts` 纯函数状态机，锁死本窗口手动分组恢复、当前项定位后允许手动再收起、后台刷新不抢回、搜索临时展开与清空恢复/新选中项露出契约；完成左栏会话分组、右栏伴随面板四页签［保留可读名称与原顺序；活动页待确认与待决定/有风险项常显；`going` 首屏仅留任务名/当前动作/必要状态并去掉步骤胶囊、秒表与假进度；`waitingReply` 与 `going` 独立区分保留安静等待提示与关键时点；普通历史默认收起且异常在组头提示］及灵魂/记忆抽屉、设置五组导航的独立折叠与焦点归还无障碍，并为 `Settings.tsx` 用量页提供宽容器支持）。
- **等级**：`M`
- **授权依据**：待用户批准 `prd.md` / `design.md` / `implement.md` v1 且 `task.py start` 激活后生效（当前未授权）。
- **基线与工作区**：`main@f8efbabe9d093f7d3934a70a82473be4cbff0066` · 独立隔离工作区。
- **允许修改范围**：`apps/web/src/{index.css,ui.tsx,group-collapse.ts,group-collapse.test.ts,Sidebar.tsx,More.tsx,App.tsx,RightPane.tsx,watch.tsx,mood.tsx,skills.tsx,soul.tsx,i18n.en.ts}`、`apps/web/src/settings/{kit.tsx,Settings.tsx}`。
- **验收编号**：AC01（主壳/侧栏/右栏/设置壳）、AC04、AC06（右栏运行项去步骤胶囊/秒表/假进度条、`waitingReply` 与 `going` 区分及历史异常提示）、AC07（分组键盘/焦点/响应式双栏独立性）、AC08（本批词条双语对齐）。
- **必验项**：
  1. `pnpm --filter @nuonuo/web typecheck`
  2. `pnpm test apps/web/src/group-collapse.test.ts apps/web/src/layout-responsive.test.ts apps/web/src/route.test.ts apps/daemon/src/harness.test.ts`
- **可复用证据**：`group-collapse.test.ts` 纯逻辑测试结果与 `layout-responsive.test.ts` 双栏预算回归结果，供后续波次直接复用（后续若未改这两处无需重复重测单测以外的相同项）。
- **额外检查及理由**：检查 `MemorySheet`（`memory-state.test.ts`）确保右栏灵魂/记忆抽屉样式精简未影响 `409` 草稿冲突状态机。
- **停止条件**：触及 `layout-responsive.ts` 双栏预算契约、`SETTINGS_TABS` 枚举或后端 API 时立即停止并报告 TaskLead。

### 2. 开发波次 `W2` — 核心大数字明细、容器自适应卡片与对话/审批/浏览器精简（承接 WP3 + WP4）

- **首行标识**：`Active task: .trellis/tasks/12-29-web-visual-simplification`
- **任务编号与角色**：`W2-stats-cards-chat-and-flows` · `role: "Worker"`
- **职责**：基于 `W1` 产物，完成 WP3（`settings/Usage.tsx` 默认「今天」、核心四数 `4→2→1` 列自适应、「按模型查看明细」折叠及 `failures > 0` 时入口旁直接标明失败总数、五种取数/缺价/零值区分；`Activity.tsx` 与 `goals.tsx` 主数字聚焦与列表轻排；`ideas.tsx` 统一等宽两列并在单卡 `<280px` 或移动端减为单列、奇数末行不拉宽、`More` 下置轻排；`library.tsx` 最多等宽三列并在 `<220px` 或移动端逐级减列；`preview.tsx` 外框精简）与 WP4（`Chat.tsx`、`chatparts.tsx`、`tasks.tsx`、`surface.tsx`、`TaskDrawer.tsx`、`browser.tsx`、`handoff.tsx`、`Connect.tsx`、`QrScanner.tsx`、`onboarding.tsx`、`QuickAsk.tsx`、`SearchBox.tsx` 去横线去重框去大红绿底块，严守审批实参、问题归组门控与浏览器预览/接管/交还提醒边界）。
- **等级**：`M`
- **授权依据**：待用户批准进入实施且 `W1` 验收通过后串行派发（当前未授权）。
- **基线与工作区**：承接 `W1` 已验工作区快照（隔离工作区）。
- **允许修改范围**：`apps/web/src/{index.css,Activity.tsx,goals.tsx,ideas.tsx,library.tsx,preview.tsx,Chat.tsx,chatparts.tsx,tasks.tsx,surface.tsx,TaskDrawer.tsx,browser.tsx,handoff.tsx,Connect.tsx,QrScanner.tsx,onboarding.tsx,QuickAsk.tsx,SearchBox.tsx,i18n.en.ts}`、`apps/web/src/settings/Usage.tsx`。
- **验收编号**：AC01、AC02、AC03、AC05、AC06、AC07、AC08。
- **必验项**：
  1. `pnpm --filter @nuonuo/web typecheck`
  2. `pnpm test apps/web/src/ apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts`
- **可复用证据**：复用 `W1` 已通过的分组折叠单测；本波产出 `browser-session.test.ts`、`followup.test.ts`、`chat-perf.test.ts` 回归证据。
- **额外检查及理由**：静态核验 `preview.tsx` iframe `sandbox` 属性无 `allow-same-origin`、`tasks.tsx` `<ApprovalFacts />` 挂载未丢失、`Chat.tsx` `Composer` 草稿未上提。
- **停止条件**：发现需修改 `BrowserSession` 核心接管协议、`SurfaceComponent` 跨端联合类型或后端返回结构时立即停止并报告 TaskLead。

### 3. 开发波次 `W3` — 设置 14 子页全量收口、i18n 孤儿键清理与浏览器实机验收（承接 WP5）

- **首行标识**：`Active task: .trellis/tasks/12-29-web-visual-simplification`
- **任务编号与角色**：`W3-settings-sweep-i18n-and-verify` · `role: "Worker"`
- **职责**：基于 `W2` 产物，完成 WP5——逐页精简其余 14 个设置子页与 `PluginWindow.tsx` 外框，清理全部冗余分割线、双层套框、重复教学语与大色块标签，收口 `i18n.en.ts` 新增译文与被删文案遗留的孤儿键，跑通全仓 `pnpm check`，并在真实浏览器完成第六节全部视口（`390..1600px`）、中英、浅深、字号、减少动效、键盘焦点与关键交互路径实测取证。
- **等级**：`L`
- **授权依据**：待用户批准进入实施且 `W2` 验收通过后串行派发（当前未授权）。
- **基线与工作区**：承接 `W2` 已验工作区快照（隔离工作区）。
- **允许修改范围**：`apps/web/src/settings/{Assistant,Routines,Sources,Plugins,PluginWindow,Mcp,Execution,Providers,ModelPicker,Roles,General,Notifications,Voice,Shortcuts,DataPrivacy,RawRecords,System}.tsx`、`apps/web/src/i18n.en.ts`（及实机走查发现的 `apps/web/src/**` 内局部样式缺陷微调）。
- **验收编号**：AC01–AC08 全量闭环。
- **必验项**：
  1. `pnpm test apps/web/src/ apps/daemon/src/harness.test.ts apps/daemon/src/web-types.test.ts`
  2. `pnpm check`（全仓 11 工作区 `typecheck` + 全量 Vitest + `web`/`daemon` 生产构建）
  3. 浏览器实机渲染走查（覆盖第六节第 2 部分 1–6 项，记录脱敏证据与未覆盖项说明）
- **可复用证据**：`pnpm check` 完整构建与测试通过日志、各断点与主题/语言的浏览器实机核验记录。
- **额外检查及理由**：因改动覆盖整个 `apps/web` 与设置 15 页，按 `AGENTS.md` 强制执行全仓 `pnpm check`，并检查构建产物 `apps/web/dist/assets/` 确认 `React.lazy` 按需分包未退化回首屏主包。
- **停止条件**：若 `pnpm check` 出现同一失败连续两次无新依据可解，或需突破 `apps/web/src/**` 边界时立即停止并报告 TaskLead。

### 4. 独立评审 `R1` — 只读全量技术与视觉契约评审

- **首行标识**：`Active task: .trellis/tasks/12-29-web-visual-simplification`
- **任务编号与角色**：`R1-readonly-acceptance-review` · `role: "Worker"`（**严格只读**）
- **职责**：不修改任何文件，对照 `prd.md`（AC01–AC08）、`design.md`、`implement.md`、`research/web-surfaces.md` 与 `.trellis/spec/web/frontend/*.md` 逐项审计 `W3` 交付差异、安全隔离边界（`ApprovalFacts`、`mac_permission`、`BrowserSession`、`viewOnly: true`、iframe `sandbox`）、无障碍焦点/对比度、双语词条及 `W3` 实机验证证据完整性；发现问题列出精确文件行号交回 `W3` 返工。
- **等级**：`L`
- **授权依据**：待 `W3` 完成交付后派发（当前未授权）。
- **基线与工作区**：只读检视 `W3` 交付工作区与 `main@f8efbab` 的完整 `git diff`。
- **允许修改范围**：**无（严格零文件写入）**。
- **验收编号**：AC01–AC08 逐条复核签收。
- **必验项**：核验 `git diff --stat` 修改边界（确认 100% 位于 `apps/web/src/**`）、核验 `W3` `pnpm check` 与浏览器实机证据（不无故重复重跑已通过的全量构建，仅在发现证据缺失或矛盾时点名补验）。
- **可复用证据**：`W3` 测试/构建日志与脱敏实机核验记录。
- **额外检查及理由**：专项静态检索 `allow-same-origin`、`viewOnly`、`ApprovalFacts`、`canWriteTasks`、`SETTINGS_TABS` 与 5 个单行联合类型声明，杜绝安全或跨端类型隐性退化。
- **停止条件**：输出结构化通过/驳回清单后即刻结束会话；严禁自行顺手改码。

### 5. 受控集成 `I1` — 合入主工作区与提交前收尾准备（按需）

- **首行标识**：`Active task: .trellis/tasks/12-29-web-visual-simplification`
- **任务编号与角色**：`I1-controlled-integration` · `role: "Worker"`
- **职责**：仅在 `R1` 只读评审全部通过后，将 `W3` 已验 `apps/web/src/**` 变更干净同步回主工作区（严格保护主工作区既有 `.trellis/config.yaml` 与其他 `.trellis/tasks/*` 未提交文件），在主工作区执行一次最终 `pnpm check` 确认产物一致，随后**停在 `git commit` 之前**交回 TaskLead 与 Main 按 Trellis Phase 3.3–3.4 评估规范更新并向用户申请一次性提交确认。
- **等级**：`M`
- **授权依据**：待 `R1` 通过且获明确集成指令后执行；**未获用户另行批准前严禁执行 `git commit`、`git push` 或 `task.py archive`**。
