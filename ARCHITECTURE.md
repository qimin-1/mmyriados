# AI Town OS — 系统架构与工程护栏

## 1. 四层解耦系统地图

```text
+-------------------------------------------------------------------------+
| 表现层 (Clients)                                                        |
|  - apps/town-web: 纯 3D 全息城镇（唯一共享 WebGL 上下文 + 2D 弹窗奇观）    |
|  - apps/mobile-pixel-app: Android Kotlin 2D 像素伴侣（M6，独立 Gradle）   |
|  - apps/edge-agents/node-daemon: 端侧反向加密 WS 守护进程（M6）           |
+-----------------------------------+-------------------------------------+
                                    | HTTPS REST + WS (/ws/town, /ws/edge)
+-----------------------------------v-------------------------------------+
| 接入与网关层 (apps/town-server + packages/zone-gateway)                  |
|  - 分域路由: auth-bootstrap / models-vault / zones-foundry /             |
|              agents-chat / knowledge-backup / operations                |
|  - TownWsHub: 150ms 合并赛博脉冲帧（<=4KB/帧）+ 5 通道统一信封              |
|  - ZoneGateway: 行锁工位租约 (SELECT...FOR UPDATE)、双平面 RBAC、HMAC 验签 |
+-----------------------------------+-------------------------------------+
                                    |
+-----------------------------------v-------------------------------------+
| 内核、认知与路由层                                                        |
|  - packages/kernel-core: 35表PG迁移、ConfigStore、9态FSM、Chrono、战略   |
|  - packages/model-router: 父子API池、思考保真、4色水表、127.0.0.1盲填代理   |
|  - packages/memory-engine: 原生PG分层记忆、pg_trgm+halfvec、前缀缓存组装  |
|  - packages/nexus-graph: 四维因果网、爆炸半径预演、全链换轨验活            |
|  - packages/vault-security: AES-256-GCM、SecretScrubber、防投毒安检       |
+-----------------------------------+-------------------------------------+
                                    | 白名单 cleanEnv + 本地回环代理
+-----------------------------------v-------------------------------------+
| 区域生态与隔离运行时层                                                    |
|  - packages/municipal-zones: 十大市政核心区声明式切片                      |
|  - packages/zone-runtime: ProcessSupervisor、PiRpcCodingDriver、85%驱逐  |
|  - zone-scaffolds/: 三大纯协议空脚手架（零行业业务硬编码）                  |
+-------------------------------------------------------------------------+
```

## 2. 包依赖有向无环图（Package DAG）

所有包通过 TypeScript Project References 与 `pnpm` workspace 严格约束单向依赖，严禁循环依赖：

```text
shared-types
  ├── vault-security
  ├── model-router        (depends on: shared-types, vault-security)
  ├── kernel-core         (depends on: shared-types)
  ├── zone-runtime        (depends on: shared-types, vault-security)
  ├── nexus-graph         (depends on: shared-types, kernel-core)
  ├── memory-engine       (depends on: shared-types, kernel-core, model-router)
  ├── zone-gateway        (depends on: shared-types, kernel-core, vault-security, zone-runtime)
  └── municipal-zones     (depends on: shared-types, kernel-core, memory-engine, model-router,
                           nexus-graph, vault-security, zone-gateway, zone-runtime)
        └── apps/town-server (mounts all packages/*)
        └── apps/town-web    (depends on: shared-types; communicates via /api/* and /ws/town)
```

## 3. 核心架构铁律（由 `tests/architecture-rails.test.ts` 自动化守门）

1. **零行业预写代码**：`packages/`、`apps/`、`zone-scaffolds/` 下严禁预写 `commerce`、`quant`、`media`、`news` 等垂直业务模块，行业工具由 `zone.foundry` 在运行期通过 `CodingDriverPort`（默认 `PiRpcCodingDriver`）现场造区热挂载。
2. **PostgreSQL 35 表与不可篡改触发器**：`packages/kernel-core/migrations/0001_init_35_tables.sql` 必须精确包含 35 个 `CREATE TABLE` 及 `trg_archive_events_immutable`（物理阻断对 `archive_events` 的 `UPDATE/DELETE`）。
3. **无密钥泄漏子进程**：`packages/zone-runtime/src/` 严禁将 `...process.env` 展开传入 `spawn`，必须经 `buildCleanSubprocessEnv` 白名单构造环境，`data/vault.enc` 强制 `0600`。
4. **锁死兼容技术栈**：严禁依赖 `mem0ai`、`pixi.js` 或 `@react-three/drei@^9`（Web 端锁定 React 19 + R3F 9 + `@react-three/drei ^10` + 唯一共享 WebGL 上下文，弹窗内仅用 2D Canvas / React Flow / ECharts）。
5. **模块边界与文件上限**：所有 `.ts`/`.tsx` 源码文件严格控制在 `<= 750` 行（自动化红线 `<= 800` 行）。
6. **配置与时区唯一真源**：运行期配置统一以 PostgreSQL `system_configs` 表为真源，日水表、每日 3 次保底脉搏与农历换算统一锚定 `global.owner_timezone`。

## 4. 如何扩展新区域与新路由切片

### 新增内置市政区（或检查插件格式）

1. 在 `packages/municipal-zones/src/zones/<zone-name>/index.ts` 新建独立切片，导出满足 `MunicipalZonePlugin` 接口的对象（含 `zoneId`、`displayName`、`gridX`、`gridZ`、`manifest`、`uiSchema`、`tools`）。
2. 在 `packages/municipal-zones/src/registry.ts` 中注册该插件实例，并通过 `validateZonePackage` 静态校验。
3. 前端 `apps/town-web` 无需修改核心代码即可由 `<DynamicZoneBridge />` 自动按 `uiSchema` 渲染对应组件。

### 新增 Fastify REST 路由切片

1. 在 `apps/town-server/src/routes/<domain>.routes.ts` 编写纯域内路由注册函数 `register<Domain>Routes(app, ctx)`。
2. 使用 `zod` 校验入参，所有异常信息经 `ctx.scrubber.scrub(...)` 脱敏后再返回，涉及审批/租约/配置变更时通过 `ctx.wsHub` 广播事件。
3. 在 `apps/town-server/src/app.ts` 挂载该路由函数并补充集成测试至 `apps/town-server/src/town-server.test.ts`。
