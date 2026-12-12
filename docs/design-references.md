# 设计参考与借用来源

本文件记录本项目从外部参考中借用的设计、取值与做法，供后续会话与协作者复用，避免重复调研。
每条写清：借了什么、从哪来、为什么适配本项目。

## 1. 巡镇工具集按角色裁剪（RW-6）

- **借用**：一个调度器只把「该角色真的能调、且当前上下文中真的能成功」的工具下发给模型，而不是把全量清单交给模型再事后拒绝。
- **来源**：Anthropic 的 tool-use 文档对「工具集过大导致模型乱选」的说明；以及 OpenAI function-calling 指南中建议按会话阶段裁剪工具的实践。
- **适配**：本项目巡镇唤醒没有在飞工单，因此 `connect_zone`/`disconnect_zone`/`save_depot_artifact`/`register_async_job`/`request_human_screen_assist` 结构上不可能成功，排除在巡镇清单外（`schedule-wake.ts` 的 `PATROL_UNSUPPORTED_TOOLS`），再叠加角色 RBAC（`tool-rbac.ts`）。

## 2. 「productive」与「成功」分离（RW-6 追加）

- **借用**：把「这次调用是否成功」与「这一步是否改变了系统状态」当作两个独立信号。
- **来源**：Kubernetes controller 的 "observed generation" 与 reconcile 结果分离；以及 Temporal/Step Functions 中 activity 的「结果」与「是否推进工作流」分离。
- **适配**：`productive` 原本用于日程退避（连续无产出则拉长间隔），只读工具天然 `productive:false`。把 `ok` 改判为「内容是否以 `ERROR` 开头」（dispatcher 既有约定），避免 `browse_archive_tree` 这类只读工具被误记为失败（`patrol-tools.ts`）。

## 3. 每日提醒的「已发偏移」幂等账本（errand-reminders）

- **借用**：在待办行上记录「本周期已提醒过的提前天数」，重复 tick 时跳过。
- **来源**：cron 型提醒系统（如 `systemd` timer 的 `OnCalendar` + `Persistent=true` 语义、以及 Todoist/Reminders 的「提前 N 天提醒」）常见的幂等手段：以「周期 + 偏移」为幂等键。
- **适配**：本项目 ticker 每分钟跑一次，必须靠 `notes_json.remindedOffsets` 去重。修复前该字段的写入语句把 `jsonb` 当 `int[]` 强转，PostgreSQL 直接报错，导致第二次提醒永远写不进去——见 `errand-reminders.ts` 的注释与真库回归测试。

## 4. 关机分步限时 + 命名（shutdown-hooks）

- **借用**：优雅停机按子系统分步执行，每步有独立预算，整体有截止时间，且每步都记录。
- **来源**：Kubernetes `preStop` + `terminationGracePeriodSeconds` 的分层超时模型；Node.js 官方对 `server.close()` 需要配合连接追踪的说明。
- **适配**：本项目串行 await 九个子系统且无日志，systemd 每次 `stop-sigterm` 超时后 SIGKILL，且日志无任何停机痕迹。改为每步 4–6 秒、整体 20 秒（小于 unit 的 `TimeoutStopSec=25`），并逐行 JSON 记录。

## 5. 首启账号创建的原子化（auth setup）

- **借用**：用 `INSERT ... WHERE NOT EXISTS` 把「检查是否已有账号」和「创建账号」合成单条语句。
- **来源**：PostgreSQL 文档对「读后写」竞态的标准解法；以及 Rails/Django 首次迁移创建超级用户脚本常用的单语句守卫。
- **适配**：本项目 `users.username` 唯一但角色不唯一，两次并发 setup 用不同用户名都能通过 COUNT 检查，会建出两个 OWNER。

## 6. 会话上限回收（login）

- **借用**：每个用户保留最近 N 个并发会话，更早的过期而非删除。
- **来源**：GitHub/GitLab 的「活跃会话」页面语义（保留近期，其余标记失效，历史仍可见）。
- **适配**：本项目每次登录新增一条 7 天有效会话、从不回收，实测累积到 211 条有效 OWNER 会话。保留最近 5 条，其余置 `revoked_at`（可逆）。
