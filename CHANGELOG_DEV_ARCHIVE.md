# CHANGELOG_DEV 归档（2026-12-13 拆分）

> 较早的变更记录，原文未改。主文件只保留最近条目，以守住单文件 800 行红线。

## 2026-12-07 AI Town OS：M4 执行器/验收平面 + M5 造区与防投毒 + M6 端侧与像素 App

### Reason
用户要求按 `AI_TOWN_OS_DEV_SPEC_V6_1.md` 把项目做完（M1–M6）。本轮在 x79
`/opt/ai-town-os` 完成阶段 A 验收、补齐 M4 缺失的执行与验收平面、打通 M5 造区母机
与防投毒、交付 M6 端侧守护与 Android 像素 App 源码。

### Files changed（全部在 /opt/ai-town-os）

**门禁与前端缺陷**
- `package.json`：lint 加 `--no-error-on-unmatched-pattern`（M6 前的空目录使 ESLint 9 exit 2）。
- `apps/town-web/src/{types/town.ts,api/client.ts,visualizers/NexusRailwayView.tsx}`：
  Nexus 契约改 camelCase，对齐后端 `nexus-service.ts` 的 mapper。
- `apps/town-web/src/scene3d/{TownActors3D,TownCanvas3D}.tsx`：3 处 `<Html>` 加
  `zIndexRange={[20,0]}`（drei 默认 `[16777271,0]` 会盖住全部 z-40 弹窗）。
- `apps/town-server/src/routes/models-vault.routes.ts`：重复建模型/端点 500 → 409。

**流式与内部代理**
- `packages/model-router/src/streaming.ts`（新增）：SSE 客户端，支持 OpenAI/Anthropic/
  Gemini 三种 delta 形态，保留 `reasoning_content`，**转发 tool_calls**。
  修前 SSE 路径只取 text，`tool_calls` 被整体丢弃 —— 这是 pi 永远写不出文件的真正原因。
- `packages/model-router/src/router.ts`：新增 `chatCompletionStream()`，与阻塞路径共用
  候选解析、上下文夹紧、思考档位与配额记账。
- `packages/model-router/src/internal-proxy.ts`：给盲填代理加 SSE 分支
  （`text/event-stream` + `finish_reason` + `[DONE]`）。修前 pi 报
  `Stream ended without finish_reason` 并重试 3 次。
- `apps/town-server/src/routes/agents-chat.routes.ts`：SIDEBAND 改流式，推送
  `CHAT_STAGE`/`CHAT_DELTA`；失败回落阻塞路径且记录原因。

**任务执行与验收**
- `apps/town-server/src/services/task-executor.ts`（新增）：消费 `TASK_DISPATCH`，
  真实推理并把任务 QUEUED → VERIFY_PENDING，同时广播 3D 视觉帧。
  **修前事件处理器只打日志就 markDone，任务永远停在 QUEUED。**
- `apps/town-server/src/index.ts`：用执行器替换空处理器；接入造区编排器与巡猎调度；
  代理 token 改为运行时签发（修前读不存在的环境变量，子进程永远空 token）。
- `apps/town-server/src/routes/operations.routes.ts`：新增
  `POST /api/tasks/:id/{inspect,approve,reject}`。**修前 HMAC 验货底层已实现但无路由可达，
  任务到 VERIFY_PENDING 后永久卡死。**

**M5 造区母机**
- `apps/town-server/src/services/foundry-orchestrator.ts`（新增）：脚手架 → pi 授权 →
  校验 → 有界冒烟（5 轮）→ 热挂载 + `ZONE_REGISTERED`。
- `apps/town-server/src/services/pi-rpc-client.ts`（新增）：加载 foundry 沙盒里的 pi
  （pi 不在仓库依赖树内），只用官方 `RpcClient`，不手拼 JSONL 协议。
- `data/zones/zone.foundry/runtime/`：安装 `@earendil-works/pi-coding-agent@1.8.0`
  （装在 git-ignored 沙盒，不污染 lockfile）。
- `apps/town-server/src/services/skill-hunt-scheduler.ts`（新增）：12h 巡猎，
  复用 Chrono 的 `nextCronRunAfter`；单飞防叠加；只索引 CLEAN 技能。
- `apps/town-server/src/routes/knowledge-backup.routes.ts`：新增
  `POST /api/skills/hunt-now` 与 `GET /api/skills/hunt-status`。
- `packages/vault-security/src/sanitizer.ts`：新增 `PIPE_TO_SHELL`、`SSH_KEY_EXFIL`、
  `SENSITIVE_FILE_READ`。修前 `curl | bash` 只判 SUSPICIOUS，未达 REJECTED_MALICIOUS。

**M6 端侧与像素 App**
- `apps/town-server/src/routes/edge-pairing.routes.ts`（新增）：配对码签发/兑换/列表/吊销。
  修前 `/ws/edge` 会校验 `edge_pairing_tokens`，但没有任何入口能写这张表。
- `apps/edge-agents/node-daemon/src/{config,credential,telemetry,protocol,client,index}.ts`（新增）：
  配对持久化（0600）、反向 WS、30s 遥测、幂等事件、有界退避重连。
- `apps/mobile-pixel-app/`（新增）：Kotlin + Compose 完整 Gradle 工程 —— 2D 像素 Canvas
  城镇、500ms 省电脉冲、配对面板、Android 13–15 受限设置 3 步向导、Room 离线幂等队列。

**回归测试**
- `packages/vault-security/src/skill-gate.test.ts`（3 例）：恶意拦截 + 正常不误杀。
- `packages/shared-types/src/zone-id.test.ts`（3 例）：zone_id 两种合法形态 + 拒绝点号形态。

### State before
- `pnpm check` 红；阶段 A 四项验收从未做过。
- 派单后任务永远 QUEUED；到 VERIFY_PENDING 也无人能验收。
- model-router 只有阻塞调用；内部代理不支持流式，SSE 路径丢弃 tool_calls。
- 造区只有 HTTP 入口无编排；pi 未安装。
- 恶意技能只隔离不拒绝；12h 巡猎只有配置无消费者。
- `/ws/edge` 无配对入口；两个 M6 目录为空。

### State after
- `pnpm check` 全绿：**77/77 测试**（71 → 77），typecheck + lint + build 全过。
- 真浏览器（生产构建 18703）验收：3D 11 建筑/8 智能体正常；Nexus 10 节点 7 边；
  六大弹窗零标签遮挡；派单后抓到 `ENERGY_ORB_FIRED`/`THINKING_PULSE_BATCH`/`MATRIX_STREAM_BATCH`。
- 验收闭环 PASS：伪造 `evidenceRef` → 403；真实 HMAC → 200；approve → COMPLETED。
- 防投毒 PASS：恶意样本 → `REJECTED_MALICIOUS`（3 flag）；正常 → `VERIFIED_SAFE`。
- 造区 PASS：pi 真实调用 write 工具改 manifest → 校验通过 → 新区域
  `zone-ext-ext-jq-drill` 出现在 3D `WORLD_SNAPSHOT`（零重启热挂载）。
- 巡猎 PASS：`running=true`，`nextRunAt=2026-12-07T16:00:00Z`（12h 后），手动触发正常。
- 端侧 PASS：配对（单次码、48 字节密钥）→ 反向 WS 连接成功 → 伪造凭据被 **4003** 拒 →
  `perception_hot_states` 记录 `ONLINE` + 遥测指标。
- 像素 App PASS：`/ws/town?client=mobile_pixel` 返回 11 zones/8 agents，
  所有 Kotlin `@SerialName` 字段完全匹配。

### Verification results
passed — `pnpm check`（77 测试）。
passed — 真浏览器（AI 亲自操作 + 抓 WS 帧）。
passed — API 级实弹：执行器状态机、HMAC 验收、防投毒、配对、巡猎。
passed — 协议联调：mobile_pixel 客户端字段一致性。

### Known issues（如实记录，不是已完成）
- **上游不提供真流式**：独立探针实测 tokeniq 把整段内容缓冲约 3.2s 后一次性发 3 帧
  （span 1ms）。客户端实现正确，限制在上游。
- **Android APK 未编译**：x79 无 JDK/Gradle（仅 platform-tools），按文档 13.2 的
  「无 SDK」条款交付完整源码 + 协议联调验证；需在装有 Android SDK 的机器上
  `./gradlew assembleDebug`。
- **pi 授权依赖真实模型**：造区会消耗真实 tokens；`.env` 里的测试额度用尽后造区会失败。
- **node-daemon 未实现 EDGE_CMD**：远程命令执行与屏幕流需要租约+自治策略闸门，
  故意留空，避免变成无约束远程 shell。
- **x79 缺 uv**：宿主机体检仍显示 uv 未安装。

### Key technical points
- 该项目 REST 命名不统一：zones 直出 `SELECT *`（snake_case），nexus 走 package mapper
  （camelCase）。定位此类问题必须实测返回体，不能只看 TS 类型。
- drei `<Html>` 的 z-index 默认值压过一切常规 CSS 层级。
- 事件队列 `start(pool, handler)` 若 handler 只 `markDone`，就是"假调度"；
  判断调度是否真工作要看任务状态是否变化。
- pi RPC：`prompt` 返回 disposition，只有 `started` 才需等 `agent_settled`；
  `--provider` 必须配 `--model`；`models.json` 用 `apiKey`（支持 `$VAR`），无 `authEnvVar` 字段。
- **SSE 流式必须转发 `tool_calls`**：只取 `content` 会让 agent 永远调不动工具，
  且症状是"模型正常回话、任务正常结束、就是没有产出"。
- JSDoc 里写 cron 字面量 `0 */12 * * *` 会因 `*/` 提前闭合注释。
- zone 校验器读 `<zoneDir>/tools.map.json`（根目录）；zone_id 须匹配
  `/^zone\.[a-z0-9_]+$|^zone-ext-[a-z0-9-]+$/`。
- 跨环境写入受限时，用"远端 python 就地打补丁 + dry-run + 备份 + diff"最稳。

### 未完成
- Android `assembleDebug` 实编译（需 SDK 机器）。→ **2026-12-09 已补**：Windows 本机
  （JDK 21 + Android SDK 35）`gradlew assembleDebug` BUILD SUCCESSFUL，APK 17.5MB；
  同时修掉 4 个存量编译错误（`goAsync()` 无上下文、`SensorPolicy` 是 object 却走
  companion、`sampleDeviceTelemetry()` 缺参、缺 `NotificationRelay` 导入）。
- node-daemon 的 EDGE_CMD / 屏幕流（有意留空，需策略闸门）。
- IM 通知渠道（飞书/企微/钉钉/Telegram/Bark）与工坊 8.1 补全。
- H1/H2/H3 战略沙盘、圆桌作战室的实跑验证。→ **2026-12-09 已补**：
  基线脉搏真跑（`SYSTEM_LIFE_PULSE` 唤醒 → 写 `last_scout_brief` → 模型读简报后 [NOOP]）；
  H1 结单 H2 零等待晋升实测（PROMOTION_OK）；圆桌自动轮已在 8 轮接入
  `POST /api/war-room/:id/round/auto`。

---

## 2026-12-09 规范缺口清剿（11 轮，对照 V6.1 全文）

> 方法：14 个子代理按文档章节逐节审计 → 约 110 项「写了吗/接了吗/有人调用吗/最终可见吗」
> 判定 → 按依赖排序成 11 轮，每轮 typecheck 0 + 全量测试 + 重启 + 健康检查后才提交。
> 每个修复都必须有真实调用者，禁止再造「函数存在但无人调用」。

### 轮次与提交（x79 `/opt/ai-town-os`）
| 轮 | 提交 | 内容 |
| --- | --- | --- |
| 1 | 0c99042 | 坏调用改抛错；运行期配置热读；备份回放；市政工具进模型清单 |
| 2 | 5e572ab | 中断信号传进模型调用；异步挂起态 `WAITING_ASYNC` |
| 3 | f35bb7e | 记忆回读；halfvec 动态索引；真实上下文上限；playbook 向量与拒稿入库 |
| 4 | 394f706 | 删除边界闸；铁律主人专属；设备身份；WS 临时票；流式错误；断路器自愈 |
| 5 | c16bebb | 战役日预算；挂起前回写 tokens；储备池扣减；50 轮窗口 + 85% 压缩 |
| 6 | e80bf26 | 书库字段名；fetch-models/批量导入；备份下载契约；ZONE_REGISTERED；三帧托盘；SIDEBAND 纠偏 |
| 7 | 92d7d05 | HTTP 区域唤醒与调用；bwrap 沙箱；区域 PATH；depot 取件；异步作业唤醒；租约 TTL |
| 8 | bb0177d | 造区 `zone.ui.schema.json` 产出；圆桌自动轮；空闲分身回收 |
| 9 | 50b3a63 | 红线架构闸（2/3/17）；`no-explicit-any: error`；测试环境基座 |
| 10 | 8ed90be | 手机端帧分派（审批/代理状态）；审批 API；设备凭据白名单；gradlew |
| 11 | efdf13a | 现场摸底简报进脉搏；H1 结单 H2 零等待晋升；import-repo 真克隆 + SCOUT 寻源 + pi 安装脚本 |

### 本轮新发现并修掉的「假接线」
- `strategic_horizons.last_scout_brief` 从未被写入 → 脉搏现在先做确定性侦察汇总
  （感知在线/失联、在跑/受阻工单与重灾区域、待决审批、活跃战役、24h 档案/驿站流量），
  只 upsert 简报不动 H1/H2/H3；同文本喂给巡镇模型。
- 「H1 结单 0 等待晋升」只有 HTTP 路由，没有任何自动触发 → 审阅通过/无审阅结单两条路径
  都会立即晋升 H2（H2 为空时拒绝晋升，避免把 H1 抹成 `{}`）。
- `cloneUpstream` 端口从未被提供 → `foundry_import_repo` 克隆的是空气；现在真 `git clone`
  （depth 1），返回 commit/file list/license，失败抛 git stderr。URL 只许 http/https，
  先解析 DNS 再校验每个地址，拒绝 localhost/环回/私有/保留地址。
- 造区提示词没有任何寻源条款 → 补 SCOUT 段（代理/镜像搜索、Top-3 对比、AGPL 警告、
  锁定 commit_sha、无网络如实写「寻源不可用」）；`network.proxy_url` 同时喂 HTTPS_PROXY。
- pi 运行时是手工装上的，无脚本 → `apps/town-server/scripts/install-foundry-pi.sh`。

### 验证（2026-12-09 实测）
- `pnpm typecheck` 0；`vitest run` **52 文件 / 426 用例全绿**。
- 真实基线脉搏：`roll_count 2→3`，简报写入真实计数，巡镇模型读后答 `[NOOP]`。
- 晋升实测：临时 H1 任务 + 双分支 H2 → H1 变 successBranch、H2 清空、`PROMOTION_OK`。
- 设备凭据实测：`/api/approvals` 200、`/api/config` 403 `DEVICE_SCOPE`、伪造凭据 401。
- 手机 APK：Windows 本机 `BUILD SUCCESSFUL`，17,533,229 字节。

### 仍未实现（如实记录）
- **手机扫码配对**：Web 端雷达站目前是「可视代码矩阵 + 明文配对码」，不是可扫二维码；
  手机端只有手输配对码。真二维码编码器与相机扫描都没做（需要真机验证取景）。
- **MediaProjection 远程控屏**：3 秒接管屏幕（spec 8.2③）未实现，服务端也无屏幕帧通道。
- **GitHub 真克隆/寻源**：x79 无 GitHub 出口，只能靠 `network.proxy_url` 配代理后验；
  已用 30 条单测覆盖 URL 闸门与拒绝路径，真克隆留待有出口的机器。
- node-daemon 的 EDGE_CMD（同上，需策略闸门）。
