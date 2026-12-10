## 要解决的问题

<!-- 先说清现状的痛点，再说你打算怎么改。 -->

## 方案说明

## 影响范围

- [ ] 涉及数据库迁移（`packages/kernel-core/migrations/`）
- [ ] 涉及公开 API 或 WS 帧格式
- [ ] 涉及前端交互
- [ ] 仅内部重构，不改变外部行为

## 自检

- [ ] `pnpm check` 本地全绿（typecheck / lint / test / build）
- [ ] 新增或修改的行为有对应测试
- [ ] 没有提交 `.env`、真实密钥、`data/` 下的运行产物
- [ ] 如果需要新的环境变量，已同步写入 `.env.example`
- [ ] 单个源码文件不超过 800 行（`tests/architecture-rails.test.ts` 会检查）

## 关联 issue

<!-- 例如 Closes #12 -->
