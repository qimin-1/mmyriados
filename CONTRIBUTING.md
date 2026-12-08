# 贡献与本地开发指南（Contributing Guide）

## 1. 零密钥本地启动（Secret-Free Bootstrap）

1. 复制模板创建本地 `.env`，严禁将 `.env`、`data/vault.enc` 或任何真实 API Key 提交至版本库：
   ```bash
   cp .env.example .env
   ```
2. 使用随机 64 位十六进制字符串填充 `TOWN_MASTER_KEY`、`TOWN_HMAC_SECRET` 与 `TOWN_SESSION_SECRET`：
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
3. 单元测试与集成测试默认连接隔离测试库 `ai_town_os_test`（通过 `TEST_DATABASE_URL` 配置），避免污染主库 `ai_town_os`。

### 测试对数据库的依赖（重要）

`packages/model-router` 下的两组集成测试会连真实 PostgreSQL，因此 **`pnpm test` 需要先配好 `TEST_DATABASE_URL`**：

```bash
# 1. 建一个专用测试库（不要用主库）
createdb ai_town_os_test

# 2. 写进 .env
echo 'TEST_DATABASE_URL=postgresql://<user>:<pw>@127.0.0.1:5432/ai_town_os_test' >> .env
```

**没配库时会怎样**：这两组测试会 **skip**（不是 fail），`pnpm test` 仍然 exit 0，
并在输出里打印 `[skip] no test database configured …`。因此：

- 首次克隆后想跑全量 283 个用例 → 必须先配库，否则会看到 `275 passed | 8 skipped`
- 看到 `8 skipped` 不代表代码有问题，是环境没配齐；此时**这些用例什么都没验证**

CI 若以 `pnpm test` 作为门禁，务必注入 `TEST_DATABASE_URL`（或一个指向临时 PG 服务的连接串），
否则 8 个数据库用例会被静默跳过。

## 2. 单一全量自检命令

每次提交或交付里程碑前，必须执行统一门禁命令并确保零错误通过：

```bash
pnpm check
```

该命令依次执行：
1. `pnpm typecheck`（`tsc -b --pretty false` 全 monorepo 类型检查）
2. `pnpm lint`（`eslint packages apps/town-server apps/town-web/src tests`）
3. `pnpm test`（Vitest 全量单测、集成测试及 `tests/architecture-rails.test.ts` 防漂移护栏）
4. `pnpm build`（后端 `tsc -b` + 前端 `@ai-town/town-web` 生产构建）

如配置了云端免费大模型槽位（`TOWN_TEST_LLM_*`），另需运行实弹联调：

```bash
pnpm test:live-llm
```

## 3. 代码与 PR 卫生规范

- **严守单文件行数上限**：所有 `.ts`/`.tsx` 源码文件须控制在 **750 行以内**（自动化门禁红线 800 行）。职责过重时请按域拆分子模块。
- **严禁 `any` 与静默吞错**：TS 严格模式下禁止引入隐式/显式 `any`；前端异常需转化为可读 Toast（并在适用时附带 `healActionId`）。
- **严禁打印明文密钥**：所有报错堆栈、日志输出及 WS 脉冲流均须经过 `SecretScrubber` 脱敏。
- **严禁预写垂直行业逻辑**：所有业务能力须保持协议化、插件化，通过 `zone.foundry` 在运行期生成 `.zone` 隔离包。
- **单 WebGL 上下文铁律**：`apps/town-web` 仅允许 `TownCanvas3D.tsx` 持有一个 `<Canvas>`；所有建筑奇观弹窗内部必须使用 2D Canvas、SVG、`@xyflow/react` 或 `echarts`。
- **双端形态锁定**：不得在 `apps/town-web` 中添加 2D/PixiJS 切换、左侧后台菜单或人类 CLI 输入框；不得在 `package.json` 中引入 `mem0ai`、`pixi.js` 或 `@react-three/drei@^9`。
