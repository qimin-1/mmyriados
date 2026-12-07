# DeepSeek 接力开发与防漂移指南（M1–M4 基座 → M4 深化 / M5 / M6）

> 本文档面向后续接力编码 AI（如 DeepSeek），明确记录 **M1–M4 基座已完成并验证的工程边界** 与 **M4 深化、M5 `pi` 造区、M6 端侧守护与 Android 2D 像素 App 的分步交付清单**。开工前请同步对照 `docs/AI_TOWN_OS_DEV_SPEC_V6_1.md`。

---

## 一、已完成并验证的基座资产（M1–M4 Base）

以下模块已在 `/opt/ai-town-os` 落盘且可通过 `pnpm check` 与 `tests/architecture-rails.test.ts` 验证：

1. **契约与数据库基座（M1）**
   - `packages/shared-types`：9 态状态机与合法跳转表、Zone Manifest & UI Schema、WS 5 通道信封、`EdgeFrame`、`CodingDriverPort`、`SYSTEM_CONFIG_DEFAULTS`。
   - `packages/kernel-core`：`0001_init_35_tables.sql`（精确 35 张表 + `trg_archive_events_immutable` 不可篡改触发器）、`ConfigStore`、`AgentStateMachine`、PG 事务 `EventQueue`、`ChronoEngine`（主人时区 3 脉搏 + 30m/3次退避护栏）、`war-room` / `blackboard` / `horizons` / `tidal-clones`。
   - `packages/vault-security`：`VaultCipher`（AES-256-GCM + 口令搬家重封装）、`SecretResolver`、`SecretScrubber`、`PlaybookSanitizer` / Skill 防投毒扫描、密码学登录与 Session Token。
   - `packages/model-router`：父子拆表（`api_endpoints` + `api_models`）、4 协议编解码（`OPENAI_COMPAT` / `OPENAI_RESPONSES` / `ANTHROPIC` / `GEMINI`）、动态思考防报错与 `reasoning_content` 保真、4 色水表原子记账、速率断路器、`127.0.0.1` 内部盲填代理（`/chat/completions` + `/embeddings`）。

2. **运行时、网关、记忆与市政服务切片（M2–M3）**
   - `packages/zone-runtime`：`ProcessSupervisor`（白名单 `buildCleanSubprocessEnv`，绝不展开 `...process.env`）、`PiRpcCodingDriver`（`CodingDriverPort` 包装）、`zone-validator`、85% RAM LRU 驱逐、三大空脚手架 `zone-scaffolds/tpl-{local-cli,local-http,batch-worker}`。
   - `packages/zone-gateway`：`SELECT ... FOR UPDATE` 工位行锁与门口排队唤醒、双平面 RBAC、`INSPECTION` HMAC 验货铁证、`256KB` 大文件转存 `data/depot`（`0444` 只读）。
   - `packages/memory-engine`：纯 TS+PG `NativeFactExtractor`、自编辑核心记忆块、`pg_trgm` + `halfvec`（4000 维部分 HNSW 索引与无向量降级）、6 槽位字典序前缀缓存组装器。
   - `packages/nexus-graph`：四维因果织网、爆炸半径 BFS/拓扑预演、全链换轨验活。
   - `packages/municipal-zones`：十大市政核心区声明式注册表与服务切片（`archives-tree`、`audit-cleaner`、`concierge-lunar` 农历跨年、`library-curator`）。

3. **主服务端与纯 3D Web 控制台（M4 Base）**
   - `apps/town-server`：Fastify 5 装配入口 + 6 个分域路由切片（`auth-bootstrap`、`models-vault`、`zones-foundry`、`agents-chat`、`knowledge-backup`、`operations`）+ `TownWsHub`（5 通道统一信封）+ `backup-service`。
   - `apps/town-web`：
     - 纯 3D 城镇 `TownCanvas3D.tsx` + `TownActors3D.tsx`（唯一共享 `<Canvas>`、四象限确定性网格、抛物线二次贝塞尔光桥、5 色事件光球、JARVIS 脉冲环、0101 路网、`document.visibilityState` 省电暂停）。
     - 极简顶栏 `TopHudBar.tsx`（精确 8 按钮 + 可折叠脱敏矩阵瀑布流 + `[满血脉冲/清爽极简]` + Toast 自愈按钮）、`BootstrapWizardModal.tsx`（宿主机 `host-doctor` 体检 + `install-uv` + 3 步开荒）、`HudPanelsModal.tsx`。
     - `AgentChatModal.tsx`（完整落地 8.1 节 7 项强制 UX 细则：`limit=15` 首帧沉底、`before_seq=20` `scrollHeight` 锁位置、`>60px` 防磁铁、`localStorage` 分角色草稿、`SIDEBAND`/`DIRECTIVE` 双态 + 紧急中断、即时脉冲条、复制/重发/拖放附件 + 拦截外部 `![](http...)` 信标）。
     - 6 大非 WebGL 建筑奇观（`VaultReactorView`、`NexusRailwayView`、`LibraryNebulaView`、`ArchivesDossierView`、`SkillHubView`、`PerceptionRadarView`）+ `<DynamicZoneBridge />`（8 类安全微件 + URL 清洗）。
   - `tests/architecture-rails.test.ts`：防行业代码偷塞、35 表+触发器、`...process.env`、`mem0ai/pixi/drei^9` 与 800 行上限守门测试。

---

## 二、接力待办清单（请严格按顺序推进）

### 阶段 A：M4 可视化深度打磨 & 真实浏览器端到端验收
- [ ] **真机浏览器实测与 WebGL 上下文零丢失门禁**：启动 `pnpm dev:server` 与 `pnpm dev:web`，用无头/桌面浏览器依次打开与关闭 6 大建筑奇观弹窗 10 轮以上，确认零 `WEBGL_CONTEXT_LOST` 与控制台零报错。
- [ ] **实时 `town.chat.stream` 逐字流与 `SIDEBAND` 并发隔离深化**：在 `apps/town-server/src/routes/agents-chat.routes.ts` 接入真实 `model-router` 流式推理推送 `CHAT_STAGE`/`CHAT_DELTA`/`CHAT_DONE` 至 `TownWsHub`，验证员工长耗时工具执行期间 `SIDEBAND` 提问 1 秒内秒回且 `task_checkpoints` 零写入。
- [ ] **工坊 8.1 补全与 IM 通知渠道**：补全飞书/企微/钉钉/Telegram/Bark 结构化审批卡片发送器，并在 `HudPanelsModal` / `BuildingModal` 中接入 `depot` 预览下载与 `concierge` 农历日程增改交互。
- [ ] **运行 M4 实弹测试**：配置免费云端大模型跑通 1 次真实派单，目视验证 3D 抛物线光桥、五色光球与 150ms 脉冲流同步触发。

### 阶段 B：M5 `pi` 造区母机全链路与技能藏经阁实弹闭环
- [ ] **打通 `zone.foundry` 自主造区编排器**：
  - 将 `POST /api/foundry/wish` 与 `POST /api/foundry/import-repo` 队列任务接入后端调度工作流：
    1. 需求解析与开源寻源 / GitHub 仓库拉取（支持 `network.proxy_url` 与国内 npm/pypi 镜像）；
    2. 注入 `zone-scaffolds/tpl-*` 并启动 `PiRpcCodingDriver`（经 `buildCleanSubprocessEnv` + `http://127.0.0.1:18701/internal/llm-proxy/v1` 零明文代理运行）；
    3. 调用 `validateZonePackage` 静态校验 + 最多 5 轮沙盒冒烟自愈；
    4. 写入 `zones` 表并向 `TownWsHub` 广播 `ZONE_REGISTERED`，在 3D 南区动态大道零重启起楼立即可用。
- [ ] **打通 `zone.skill_hub` 12 小时自动巡猎与防投毒闭环**：
  - 实现每 12 小时巡猎任务与 `POST /api/skills` 仓库克隆入口，强制经过 `vault-security` 恶意指令/外传脚本扫描门，验证恶意 `SKILL.md` 被标为 `REJECTED_MALICIOUS`。
- [ ] **M5 验收门禁**：自然语言许愿封装 1 个真实轻量开源 CLI 工具为 `.zone` 并实弹调用成功 + 恶意技能拦截单测全绿。

### 阶段 C：M6 `node-daemon` 端侧守护、`GUI_SCREEN_PORT` 与 Android 2D 像素 App
- [ ] **端侧守护进程 `apps/edge-agents/node-daemon`**：
  - 实现短码/扫码配对换取 `<device_id>:<client_secret>`、反向 WebSocket 直连 `/ws/edge`、每 30s 上报 `EDGE_TELEMETRY`、受 `ACTION` 租约与自治档位保护的受控命令执行及桌面截屏推送至 `town.screen.stream`。
  - 补全 `GUI_SCREEN_PORT` 3 秒人机接力挂起（`SUSPENDED_HUMAN_ASSIST`）与限时 1 秒 OTP 验证码摆渡。
- [ ] **Android 2D 像素风城镇伴侣 `apps/mobile-pixel-app`**：
  - 使用原生 **Kotlin + Jetpack Compose** 构建独立 Gradle 工程（注意：绝不可阻塞根仓库 `pnpm build`！）。
  - 实装 2D 像素地砖/像素建筑/像素小人/像素抛物线光点渲染，订阅 `WS /ws/town?client=mobile_pixel`（默认 `500ms` 省电脉冲摘要）。
  - 实装扫码配对、**Android 13～15 侧载“受限设置”3 步解锁向导**、权限体检灯、短信/通知 **Room 本地持久化 + `idempotencyId` 幂等重传**（`EDGE_EVENT` → `EDGE_ACK`）、快捷审批卡片与生活代办联动闭环。
  - 若当前宿主机无 Android SDK，确保源码与 Gradle 目录完整，并通过协议联调模拟器验证“模拟欠费短信 → 感知去重 → 生活代办提醒”全闭环。

---

## 三、严防漂移铁律（每次改动后必查 `pnpm check`）

1. **禁止预写垂直业务**：绝对不要提前写电商、量化、剪辑、新闻等行业代码；所有工具都应由 `zone.foundry` 在运行期造区生成。
2. **禁止替换核心技术选型**：禁止引入 `mem0ai`、`pixi.js`、`@react-three/drei@^9`、`@fastify/websocket@^10`、Docker 强依赖或本地散落 SQLite。
3. **禁止破坏前端纯 3D 形态**：`apps/town-web` 保持唯一 WebGL `<Canvas>`，不加 2D 切换、不加左侧管理菜单、不加人类 CLI 框，弹窗内只用 2D Canvas / SVG / React Flow / ECharts。
4. **禁止子进程泄密**：所有子进程继续严格走 `buildCleanSubprocessEnv`，`SecretScrubber` 脱敏所有日志与错误返回。
5. **保持单文件 `<= 750` 行**：新增路由、组件、Kotlin 页面均按域拆分，勿堆砌巨型单文件。
