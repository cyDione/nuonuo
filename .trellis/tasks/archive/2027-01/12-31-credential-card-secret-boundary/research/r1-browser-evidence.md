# R1 隔离浏览器复验证据（合成数据，不连接真实服务）

- 环境：`/tmp/nuonuo-r1-visual`（Vite 8 + 真实 `SurfaceView` / `CredentialRequestCard` / `NeedsYou` / `Credentials` 组件 + 合成 connection/API stub；无真实服务、无配对、无密码操作）
- 浏览器：Google Chrome headless（Playwright Core 1.63）
- 桌面视口：1280×900（同时渲染 1200px 桌面框与 375px 移动框）
- 移动视口：375×812（`?mobile=1` 仅渲染 375px 框，页面 `scrollWidth=375`、`clientWidth=375`）
- 截图：`research/r1-browser/desktop-1280.png`、`research/r1-browser/mobile-375x812.png`
- 覆盖项（桌面 PASS 20 项 / 移动 PASS 19 项，无 FAIL）：
  - 未提交敏感 `SurfaceView` 不渲染输入框/提交按钮，不显示 `sk-vis-9999`，提供 `#/settings/credentials` 入口且点击后 hash 跳转成功
  - 普通非敏感 `TextField` 提交收到 409 后，在 refetch 前立即卸载输入框并只显示一次 `已提交`；同步真实状态后仍只显示一次
  - `scopes=[]` 与 `scopes=['approvals']`：凭据卡、凭据审批、凭据设置页全部只读提示，无输入框/批准按钮
  - `scopes` 切到 `['admin']` 后同一组件响应式显示表单/批准按钮/设置页内容
  - 凭据卡提交收到 409 后立即清空卸载并显示 `正在同步最新状态…`；同步为 submitted 后只显示一次 `已安全保存`，不显示账号/密钥/hint
  - 所有桌面/移动框无横向溢出（`scrollWidth <= clientWidth`）
