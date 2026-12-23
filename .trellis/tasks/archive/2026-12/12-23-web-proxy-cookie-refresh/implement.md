# v1 实施与检查清单

- [x] 复核批准范围、`main` 基线与无关未提交文件（`.trellis/config.yaml`、`12-15-adaptive-chat-width-and-pane-collapse/`），切出独立分支 `fix/web-proxy-cookie-refresh` 实施。
- [x] AC-01/04/05 修改 `apps/daemon/src/config.ts`、`auth.ts` 与 `auth-routes.ts`：实现私网反代 + `Sec-Fetch-Site: same-origin` 同源识别、`NUONUO_TRUSTED_ORIGINS`、`isSecureRequest` 对齐、`cookieSet` 对称返回及 `missing_refresh` 细分错误码；在 `auth-service.test.ts` 补齐局域网/Docker HTTPS 反代、极简反代、跨端口 `:3000` 拦截、跨站伪造拦截与 `local-admin.key` / `clientIp` 不退化单测。
- [x] AC-02/03/04 修改 `apps/web/src/connection.ts` 与 `connection.test.ts`：支持 `cookieSet === false` 自动转 `sessionStorage` 令牌续期、Cookie 被剥离/403 `origin_mismatch`/401 `missing_refresh` 时的无重放单次自愈回退、跨标签 `auth-sync` 清空过期内存备用令牌及 `localStorage` 零密钥断言。
- [x] 独立复查全部变更，同步更新 `.trellis/spec/daemon/backend/auth-and-rbac.md` 与 `.trellis/spec/web/frontend/network-and-auth.md`，运行 `pnpm test apps/daemon/src/ apps/web/src/` 与全仓 `pnpm check`。
- [x] 按确认范围提交、归档、合入并重新打包部署本机服务，核验本机 `0.0.0.0:7420` 线上状态。
