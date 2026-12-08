# AI Town OS

> 纯 TypeScript + PostgreSQL 原生多智能体自治城镇操作系统（纯 3D 全息游戏控制台 · 无 Docker 原生沙盒 · 零行业硬编码造区母机）

## 环境前置条件

- **Node.js**: `>= 22.12.0`（参见 `.node-version`）
- **pnpm**: Workspace 包管理器（所有依赖已在 workspace 内锁定）
- **PostgreSQL 16**: 需启用 `pgvector`（支持 `halfvec` 最多 4000 维部分 HNSW 索引）、`pg_trgm` 与 `uuid-ossp` 扩展
- **宿主机可选/推荐工具链**（用于 `zone.foundry` 造区沙盒与备份）：
  - `git`、`python3`、`uv`（缺失时支持通过向导一键引导下载至 `data/bin/uv`）、`bwrap`（bubblewrap）、`pg_dump`

## 快速配置（`.env.example`）

复制环境变量模板并填入本地数据库连接串与随机 64 位十六进制密钥（切勿提交 `.env` 或在日志中打印密钥）：

```bash
cp .env.example .env
```

`.env.example` 核心字段说明：

| 变量名 | 说明 |
|---|---|
| `DATABASE_URL` | 主运行库连接串（如 `postgresql://ai_town:<pw>@127.0.0.1:5432/ai_town_os`） |
| `TEST_DATABASE_URL` | 隔离测试库连接串（`ai_town_os_test`） |
| `TOWN_MASTER_KEY` | 64 位 hex 主密钥，用于 `data/vault.enc`（`0600`）AES-256-GCM 加解密 |
| `TOWN_HMAC_SECRET` | 64 位 hex 密钥，用于区域 `INSPECTION` 验货回执 HMAC 签名 |
| `TOWN_SESSION_SECRET` | 64 位 hex 密钥，用于 Web 登录态与 WS Ticket 签名 |
| `TOWN_HTTP_PORT` | Fastify 主服务端口（默认 `18700`） |
| `TOWN_INTERNAL_PROXY_PORT` | 仅监听 `127.0.0.1` 的内部盲填 LLM/Embedding 代理端口（默认 `18701`） |
| `TOWN_WEB_DEV_PORT` | Vite 3D 前端开发端口（默认 `18702`，代理 `/api` 与 `/ws` 至 `18700`） |
| `TOWN_DATA_DIR` | 全镇唯一持久化目录（默认 `/opt/ai-town-os/data`） |
| `TOWN_OWNER_TIMEZONE` | 主人统一时区锚点（默认 `Asia/Shanghai`） |
| `TOWN_TEST_LLM_*` | 可选实弹大模型槽位，供 `pnpm test:live-llm` 使用 |

## 常用工程命令

```bash
# 1. 安装依赖（已安装时无需重复执行）
pnpm install

# 2. 执行数据库迁移（35 张核心表 + 不可篡改触发器）
#    town-server 启动时也会自动调用 @ai-town/kernel-core 的 runMigrations(pool)
npx tsx -e "import 'dotenv/config'; import { createPgPool, runMigrations } from '@ai-town/kernel-core'; const p = createPgPool(process.env.DATABASE_URL!); await runMigrations(p); await p.end();"

# 3. 全量质量门禁（类型检查 + ESLint + Vitest 单元测试/防漂移测试 + 前后端构建）
pnpm check

# 4. 仅运行架构防漂移护栏测试
npx vitest run tests/architecture-rails.test.ts

# 5. 云端免费大模型实弹测试（需配置 TOWN_TEST_LLM_*）
pnpm test:live-llm

# 6. 启动后端主服务与纯 3D 前端控制台
pnpm dev:server
pnpm dev:web
```

## 目录总览

```text
ai-town-os/
├── apps/
│   ├── town-server/         # Fastify 5 主服务装配与分域 REST/WS 路由
│   ├── town-web/            # 纯 3D 全息游戏控制台（React 19 + R3F 9 + Drei 10 + Tailwind v4）
│   ├── edge-agents/
│   │   └── node-daemon/     # M6: Linux/Windows 端侧轻量守护节点（待实现）
│   └── mobile-pixel-app/    # M6: Android Kotlin 2D 像素风城镇伴侣 App（待实现）
├── packages/
│   ├── shared-types/        # Zod 契约、9 态状态机枚举、Manifest/UI Schema、WS/Edge 帧定义
│   ├── vault-security/      # AES-256-GCM 保险柜、口令搬家重封装、SecretScrubber、防投毒安检
│   ├── model-router/        # 父子 API 路由池、4 协议适配、思考保真、4 色水表、内部盲填代理
│   ├── kernel-core/         # 35 表迁移、ConfigStore、9 态 FSM、事务调度、Chrono、战略/圆桌
│   ├── zone-runtime/        # 无 Docker ProcessSupervisor、白名单 cleanEnv、PiRpcCodingDriver
│   ├── zone-gateway/        # 行锁工位租约、排队唤醒、双平面 RBAC、HMAC 验货、256KB 驿站守卫
│   ├── memory-engine/       # NativeFactExtractor、Core Memory、pg_trgm+halfvec 检索、前缀组装
│   ├── nexus-graph/         # 四维因果织网、爆炸半径预演、全链换轨验活
│   └── municipal-zones/     # 十大内置市政核心区声明式插件与服务切片
├── zone-scaffolds/          # 三大纯协议空脚手架（tpl-local-cli / tpl-local-http / tpl-batch-worker）
├── config/                  # town.bootstrap.yaml 首次建库种子配置
├── data/                    # 全镇唯一持久化根目录（vault.enc / depot / zones / bin）
├── docs/                    # V6.1 开发规范与 DeepSeek 续接指南
└── tests/                   # 跨仓库架构防漂移自动化护栏测试
```

## 许可证

本项目以 **GNU Affero General Public License v3.0**（AGPL-3.0）发布，全文见
[`LICENSE`](LICENSE)。

AGPL 的关键约束：如果你修改了本项目并通过网络向他人提供服务，你必须同样以
AGPL-3.0 公开你修改后的完整源码。这挡住了「拿去做闭源 SaaS」的用法；个人自用、
内部部署或开源衍生都不受影响。
