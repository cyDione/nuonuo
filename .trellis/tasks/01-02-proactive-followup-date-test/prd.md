# 修复日期敏感主动跟进测试

## Goal

让主动跟进集成测试使用当前有效的日期预期，并恢复全量 `pnpm check` 通过。

## Requirements

- 仅修复 `apps/daemon/src/proactive-followup-integration.test.ts` 中依赖固定日期的测试预期。
- 测试应继续验证假期推荐日期、重排流程和后续过期行为，不降低断言强度。
- 不修改主动跟进生产逻辑，不触碰凭据安全改动或 `.trellis/config.yaml`。
- 保持测试在 Asia/Shanghai 时区和跨日期运行时稳定。

## Acceptance Criteria

- [x] 目标集成测试通过。
- [x] 全量 `pnpm check` 通过。
- [x] `git diff --check` 通过。
- [x] 变更仅包含测试、任务记录和必要的规范记录。

## Notes

- 这是独立于已归档凭据安全任务的小修复。
- 使用当前系统日期 2027-01-02 验证，不读取真实用户数据或凭据。
