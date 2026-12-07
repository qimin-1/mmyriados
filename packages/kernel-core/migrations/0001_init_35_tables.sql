CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "vector";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- ==================== A. 系统配置、鉴权与安全基座（5 张） ====================

-- 1. 运行时全局配置唯一真源（支持版本号不可变快照原子热切换；YAML 仅作首次启动种子）
CREATE TABLE system_configs (
    config_key          VARCHAR(128) PRIMARY KEY,
    config_value_json   JSONB NOT NULL,
    config_version      BIGINT NOT NULL DEFAULT 1,
    updated_by          VARCHAR(64) NOT NULL DEFAULT 'SYSTEM',
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Web 控制台所有者账户表
CREATE TABLE users (
    user_id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    username            VARCHAR(64) UNIQUE NOT NULL,
    password_hash       TEXT NOT NULL,                          -- Argon2id 哈希
    role                VARCHAR(24) NOT NULL DEFAULT 'OWNER',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. 登录会话令牌表（支持 Web HTTP 与 WS 鉴权及主动吊销）
CREATE TABLE auth_sessions (
    session_id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id             UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    token_hash          CHAR(64) UNIQUE NOT NULL,
    expires_at          TIMESTAMPTZ NOT NULL,
    revoked_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. 端侧设备/Android 伴侣 App 扫码一次性配对与长效凭证表
CREATE TABLE edge_pairing_tokens (
    token_id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    device_id           VARCHAR(64),
    device_type         VARCHAR(32) NOT NULL,                   -- ANDROID_PIXEL_APP / LINUX_DAEMON / WIN_DAEMON / HOME_ASSISTANT
    pairing_code_hash   CHAR(64) UNIQUE NOT NULL,               -- 扫码用一次性短码哈希（10 分钟过期）
    client_secret_hash  CHAR(64),                               -- 配对成功后签发的设备长效密钥哈希
    status              VARCHAR(24) NOT NULL DEFAULT 'PENDING', -- PENDING / PAIRED / REVOKED
    expires_at          TIMESTAMPTZ NOT NULL,
    paired_at           TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. 密钥保险柜元数据与区域白名单表（真实密文仅存 data/vault.enc 权限 0600，绝不入明文库）
CREATE TABLE vault_secret_metadata (
    secret_alias        VARCHAR(96) PRIMARY KEY,                -- 如 'VAULT:DEEPSEEK_MAIN_KEY'
    display_name        VARCHAR(128) NOT NULL,
    secret_category     VARCHAR(32) NOT NULL,                   -- LLM_API_KEY / SSH_KEY / EXT_SERVICE / IM_BOT
    allowed_zone_ids    TEXT[] NOT NULL DEFAULT '{}',           -- 严格白名单：仅授权区域或路由器可盲填使用
    rotated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==================== B. 多模型 API 父子路由池与虚拟水表（3 张） ====================

-- 6. 上游中转站 / 供应商账户父表（换中转站地址或密钥仅改本表 1 行！）
CREATE TABLE api_endpoints (
    endpoint_id            VARCHAR(64) PRIMARY KEY,
    display_name           VARCHAR(128) NOT NULL,
    protocol_type          VARCHAR(32) NOT NULL,                -- OPENAI_COMPAT / OPENAI_RESPONSES / ANTHROPIC / GEMINI
    base_url               VARCHAR(512) NOT NULL,
    api_key_vault_ref      VARCHAR(128) NOT NULL REFERENCES vault_secret_metadata(secret_alias),
    available_models_cache JSONB NOT NULL DEFAULT '[]'::jsonb,  -- 一键拉取的可用模型缓存
    max_concurrency        INT NOT NULL DEFAULT 5,              -- 单 Key 并发上限
    stagger_jitter_ms      INT NOT NULL DEFAULT 1000,
    daily_virtual_quota    BIGINT NOT NULL DEFAULT 5000000,     -- 本账户每日虚拟 Token 总上限
    cooldown_until         TIMESTAMPTZ,                         -- 429 限流冷却截止时间
    enabled                BOOLEAN NOT NULL DEFAULT TRUE,
    config_version         BIGINT NOT NULL DEFAULT 1,
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. 具体可用模型子表（区分对话推理模型与 Embedding 向量模型，含动态思考能力档案）
CREATE TABLE api_models (
    model_id                 VARCHAR(96) PRIMARY KEY,           -- 如 'ep_deepseek:deepseek-chat'
    endpoint_id              VARCHAR(64) NOT NULL REFERENCES api_endpoints(endpoint_id) ON DELETE CASCADE,
    model_name               VARCHAR(128) NOT NULL,
    model_kind               VARCHAR(16) NOT NULL DEFAULT 'CHAT', -- CHAT / EMBEDDING
    embedding_dim            INT,                               -- model_kind='EMBEDDING' 时记录真实维度（支持 256~4000，如 1024/1536/3072）
    routing_tags             TEXT[] NOT NULL DEFAULT '{tier:workhorse}',
    priority_weight          INT NOT NULL DEFAULT 100,
    thinking_capability      VARCHAR(32) NOT NULL DEFAULT 'AUTO_DETECT', -- NONE / ALWAYS_ON / BINARY_SWITCH / GEARS_SUBSET / TOKEN_BUDGET / AUTO_DETECT
    supported_thinking_gears TEXT[] NOT NULL DEFAULT '{off,low,medium,high,max}',
    preserve_reasoning_field BOOLEAN NOT NULL DEFAULT TRUE,     -- 同轮工具调用回传 reasoning_content 防 DeepSeek 等报 400
    supports_tool_calling    BOOLEAN NOT NULL DEFAULT TRUE,
    physical_context_limit   INT NOT NULL DEFAULT 128000,       -- 模型真实物理窗口上限（防超长夹紧依据）
    override_thinking_level  VARCHAR(16),                       -- NULL 继承全局
    override_context_window  INT,                               -- NULL 继承角色默认
    last_latency_ms          INT,
    last_tokens_per_sec      NUMERIC(6,2),
    enabled                  BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (endpoint_id, model_name)
);

-- 8. 虚拟额度日度水表（ledger_date 由代码按 global.owner_timezone 显式传入并走 ON CONFLICT DO UPDATE 原子累加！）
CREATE TABLE quota_ledgers (
    ledger_date             DATE NOT NULL,                      -- 应用层按主人时区计算当日日期（禁盲目依赖服务器 UTC CURRENT_DATE）
    scope_type              VARCHAR(24) NOT NULL,               -- ENDPOINT / ZONE / MAYOR_RESERVE_POOL / SYSTEM_OVERHEAD
    scope_id                VARCHAR(64) NOT NULL,
    virtual_limit_tokens    BIGINT NOT NULL,
    consumed_tokens         BIGINT NOT NULL DEFAULT 0,
    prompt_tokens_sum       BIGINT NOT NULL DEFAULT 0,
    thinking_tokens_sum     BIGINT NOT NULL DEFAULT 0,
    output_tokens_sum       BIGINT NOT NULL DEFAULT 0,
    threshold_state         VARCHAR(24) NOT NULL DEFAULT 'GREEN', -- GREEN / YELLOW / ORANGE_SOFT_STOP / RED_LOCKED
    manual_topup_tokens     BIGINT NOT NULL DEFAULT 0,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (ledger_date, scope_type, scope_id)
);

-- ==================== C. 空间区域、智能体（含排队三元组）、工位锁与事务事件队列（4 张） ====================

-- 9. 区域注册与运行时状态表
CREATE TABLE zones (
    zone_id             VARCHAR(64) PRIMARY KEY,
    display_name        VARCHAR(128) NOT NULL,
    category            VARCHAR(32) NOT NULL,                   -- MUNICIPAL / DEV_TOOL / BUSINESS / CREATIVE / EDGE_DEVICE
    adapter_type        VARCHAR(32) NOT NULL,                   -- INTERNAL / LOCAL_CLI_PTY / LOCAL_HTTP_SERVICE / EDGE_NODE / EXTERNAL_DOCKER
    autonomy_override   VARCHAR(32),                            -- NULL 继承全局
    lifecycle_mode      VARCHAR(24) NOT NULL DEFAULT 'WARM_STANDBY', -- ALWAYS_ON / WARM_STANDBY / EPHEMERAL_JOB
    runtime_status      VARCHAR(24) NOT NULL DEFAULT 'SLEEPING',     -- ONLINE / SLEEPING / STARTING / UNHEALTHY / DISABLED
    max_action_slots    INT NOT NULL DEFAULT 1,
    lease_ttl_sec       INT NOT NULL DEFAULT 180,               -- 与第 11 章统一 180s
    idle_sleep_sec      INT NOT NULL DEFAULT 600,
    has_gui_screen      BOOLEAN NOT NULL DEFAULT FALSE,
    grid_x              INT NOT NULL,
    grid_z              INT NOT NULL,
    manifest_json       JSONB NOT NULL,
    ui_schema_json      JSONB NOT NULL,
    daily_virtual_quota BIGINT,
    last_used_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),     -- 供宿主机 85% 内存 LRU 休眠驱逐排序
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. 智能体花名册（支持单独模型绑定、潮汐分身与区域工位满员门口排队精准唤醒）
CREATE TABLE agents (
    agent_id                 VARCHAR(64) PRIMARY KEY,
    display_name             VARCHAR(64) NOT NULL,
    role                     VARCHAR(32) NOT NULL,              -- MAYOR / MINISTRY_DIRECTOR / ZONE_MANAGER / WORKER_NPC / SENTINEL / CURATOR / SKILL_HUNTER / NEXUS_CONDUCTOR / AUDITOR_MECHANIC
    ministry_group           VARCHAR(64),                       -- 动态内阁分管部委归属
    parent_template_agent_id VARCHAR(64) REFERENCES agents(agent_id) ON DELETE SET NULL,
    is_ephemeral_clone       BOOLEAN NOT NULL DEFAULT FALSE,    -- TRUE 表示潮汐弹性临时分身，结单即归档
    home_zone_id             VARCHAR(64) NOT NULL REFERENCES zones(zone_id),
    current_zone_id          VARCHAR(64) NOT NULL REFERENCES zones(zone_id),
    pinned_zone_id           VARCHAR(64) REFERENCES zones(zone_id),
    waiting_for_zone_id      VARCHAR(64) REFERENCES zones(zone_id) ON DELETE SET NULL, -- 工位满回退 DISPATCHED 时记录排队目标区
    wait_priority            INT NOT NULL DEFAULT 50,           -- 普通排队 50；挂起恢复自动提权 100
    queued_since             TIMESTAMPTZ,                       -- 进入门口排队时间戳（先来后到公平唤醒）
    lifecycle_state          VARCHAR(32) NOT NULL DEFAULT 'IDLE', -- 9 态枚举
    active_task_id           UUID,
    routing_tag              VARCHAR(32) NOT NULL DEFAULT 'tier:workhorse',
    preferred_model_id       VARCHAR(96) REFERENCES api_models(model_id) ON DELETE SET NULL, -- 单员工指定模型，删模型时 SET NULL 无感回退
    persona_card             TEXT NOT NULL,
    avatar_visual_config     JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_active_at           TIMESTAMPTZ,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_agents_zone_wait_queue
    ON agents(waiting_for_zone_id, wait_priority DESC, queued_since ASC)
    WHERE lifecycle_state = 'DISPATCHED' AND waiting_for_zone_id IS NOT NULL;

-- 11. 区域工位互斥锁租约表（领锁事务必须同时对 zones 对应行执行 SELECT ... FOR UPDATE！）
CREATE TABLE zone_leases (
    lease_id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    zone_id             VARCHAR(64) NOT NULL REFERENCES zones(zone_id),
    agent_id            VARCHAR(64) NOT NULL REFERENCES agents(agent_id),
    task_id             UUID,
    plane               VARCHAR(16) NOT NULL,                   -- ACTION / INSPECTION
    lease_mode          VARCHAR(24) NOT NULL DEFAULT 'ACTIVE_INTERACTIVE', -- ACTIVE_INTERACTIVE / RESERVED_BY_ASYNC_JOB
    acquired_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_heartbeat_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at          TIMESTAMPTZ NOT NULL,
    released_at         TIMESTAMPTZ
);
CREATE UNIQUE INDEX idx_single_active_action_lease_per_agent
    ON zone_leases(agent_id) WHERE plane = 'ACTION' AND lease_mode = 'ACTIVE_INTERACTIVE' AND released_at IS NULL;
CREATE INDEX idx_zone_active_interactive_leases
    ON zone_leases(zone_id) WHERE plane = 'ACTION' AND lease_mode = 'ACTIVE_INTERACTIVE' AND released_at IS NULL;

-- 12. PG 事务级持久化事件唤醒队列（取代外部 NATS，支持防抖合并、环路熔断与 7 天自动清扫）
CREATE TABLE event_queue (
    event_id            BIGSERIAL PRIMARY KEY,
    event_type          VARCHAR(48) NOT NULL,                   -- TASK_DISPATCH / ZONE_SLOT_OPENED / ZONE_JOB_FINISHED / PERCEPTION_ALERT / SCHEDULE_DUE / QUOTA_RESTORED / USER_DIRECTIVE / NEXUS_CASCADE
    target_agent_id     VARCHAR(64) REFERENCES agents(agent_id) ON DELETE CASCADE,
    coalesce_key        VARCHAR(128),                           -- 3000ms 防抖合并键
    correlation_id      UUID NOT NULL DEFAULT uuid_generate_v4(),
    hop_depth           SMALLINT NOT NULL DEFAULT 0,            -- 超过 max_hop_depth=8 硬拦截防死循环
    priority            INT NOT NULL DEFAULT 50,
    payload_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    status              VARCHAR(16) NOT NULL DEFAULT 'PENDING', -- PENDING / PROCESSING / DONE / DEAD_LETTER
    available_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_event_queue_fetch ON event_queue(priority DESC, event_id ASC) WHERE status = 'PENDING';
CREATE INDEX idx_event_queue_coalesce ON event_queue(target_agent_id, coalesce_key) WHERE status = 'PENDING';

-- ==================== D. 战略飞轮、圆桌黑板、工单与断点台账（6 张） ====================

-- 13. 长期自治运营法令表
CREATE TABLE campaigns (
    campaign_id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    title                VARCHAR(256) NOT NULL,
    user_raw_goal        TEXT NOT NULL,
    status               VARCHAR(24) NOT NULL DEFAULT 'ACTIVE', -- ACTIVE / PAUSED / COMPLETED
    trigger_spec         JSONB NOT NULL DEFAULT '{}'::jsonb,
    workflow_dag_spec    JSONB NOT NULL DEFAULT '{}'::jsonb,
    outcome_metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    daily_token_budget   BIGINT NOT NULL DEFAULT 2000000,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 14. 全息共享作战黑板表（同战役跨区智能体零失真信息共享）
CREATE TABLE campaign_blackboards (
    blackboard_id       UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    campaign_id         UUID NOT NULL REFERENCES campaigns(campaign_id) ON DELETE CASCADE,
    entry_key           VARCHAR(128) NOT NULL,
    author_agent_id     VARCHAR(64) NOT NULL REFERENCES agents(agent_id),
    content_json        JSONB NOT NULL,
    version_num         INT NOT NULL DEFAULT 1,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (campaign_id, entry_key)
);

-- 15. 圆桌作战室多主管碰撞记录表（最多 3 轮）
CREATE TABLE war_room_sessions (
    war_room_id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    campaign_id         UUID REFERENCES campaigns(campaign_id) ON DELETE SET NULL,
    convener_agent_id   VARCHAR(64) NOT NULL REFERENCES agents(agent_id),
    participant_ids     TEXT[] NOT NULL,
    topic               TEXT NOT NULL,
    rounds_json         JSONB NOT NULL DEFAULT '[]'::jsonb,     -- 每轮开拓/实干/挑刺发言记录
    final_resolution    JSONB,
    status              VARCHAR(24) NOT NULL DEFAULT 'OPEN',    -- OPEN / RESOLVED / ABORTED
    tokens_used         INT NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    closed_at           TIMESTAMPTZ
);

-- 16. 三视野滚动战略沙盘表（H1 做当前 / H2 备下一步 / H3 谋长远）
CREATE TABLE strategic_horizons (
    horizon_id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    scope_type          VARCHAR(24) NOT NULL,                   -- GLOBAL_TOWN / MINISTRY / ZONE
    scope_id            VARCHAR(64) NOT NULL,
    owner_agent_id      VARCHAR(64) NOT NULL REFERENCES agents(agent_id),
    h1_current_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
    h2_next_ready_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    h3_long_term_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_scout_brief    TEXT,
    roll_count          INT NOT NULL DEFAULT 0,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (scope_type, scope_id)
);

-- 17. 任务工单主表（inspection_evidence 持久化 HMAC 探针回执清单供验签）
CREATE TABLE tasks (
    task_id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    campaign_id         UUID REFERENCES campaigns(campaign_id),
    parent_task_id      UUID REFERENCES tasks(task_id),
    target_zone_id      VARCHAR(64) NOT NULL REFERENCES zones(zone_id),
    assigned_agent_id   VARCHAR(64) REFERENCES agents(agent_id),
    reviewer_agent_id   VARCHAR(64) REFERENCES agents(agent_id),
    title               VARCHAR(256) NOT NULL,
    objective_spec      JSONB NOT NULL,
    priority            INT NOT NULL DEFAULT 50,                -- 普通 50；挂起恢复自动提权 100
    status              VARCHAR(32) NOT NULL DEFAULT 'QUEUED',  -- QUEUED / RUNNING / WAITING_ASYNC / SUSPENDED_QUOTA / SUSPENDED_APPROVAL / SUSPENDED_HUMAN_ASSIST / VERIFY_PENDING / REJECTED_REWORK / COMPLETED / FAILED_ESCALATED
    rework_count        INT NOT NULL DEFAULT 0,                 -- 满 3 次强制熔断
    l1_retry_count      INT NOT NULL DEFAULT 0,                 -- 现场自愈上限 3 次
    virtual_token_limit BIGINT NOT NULL DEFAULT 150000,         -- 普通单默认 150K，造区单创建时覆盖 500K
    tokens_consumed     BIGINT NOT NULL DEFAULT 0,
    otp_grant_until     TIMESTAMPTZ,
    reserve_grants_used INT NOT NULL DEFAULT 0,                 -- 上限 2 次
    injected_playbooks  UUID[] NOT NULL DEFAULT '{}',
    output_artifacts    TEXT[] NOT NULL DEFAULT '{}',
    inspection_evidence JSONB NOT NULL DEFAULT '[]'::jsonb,     -- 存每次只读探针签发的 HMAC 回执元数据
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at        TIMESTAMPTZ
);
CREATE INDEX idx_tasks_queue ON tasks(target_zone_id, priority DESC, created_at ASC) WHERE status = 'QUEUED';

-- 18. 断线重连工作台账检查点表（50 轮无损且保留当轮 reasoning_content + 85% 触发浓缩）
CREATE TABLE task_checkpoints (
    task_id                 UUID PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
    step_seq                INT NOT NULL DEFAULT 0,
    last_step_idempotency   UUID NOT NULL,
    plan_checklist_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    key_facts_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
    compacted_summary       TEXT NOT NULL DEFAULT '',
    recent_raw_turns_json   JSONB NOT NULL DEFAULT '[]'::jsonb, -- 最近 50 轮原始轨迹（含当轮 reasoning_content）
    pending_core_mem_ops    JSONB NOT NULL DEFAULT '[]'::jsonb, -- 暂存当轮核心记忆修改，结步后刷入槽位 1 保前缀缓存
    pending_async_job_ref   VARCHAR(128),
    pending_user_directives JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==================== E. 纯 PG 原生分层记忆与经验积累库（4 张） ====================

-- 19. 命名空间物理隔离长期记忆与公共知识表（NativeFactExtractor 直写 + pg_trgm + halfvec 动态索引）
CREATE TABLE memories (
    memory_id       UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    namespace       VARCHAR(64) NOT NULL,                       -- 'mem:mayor:global' | 'mem:mgr:<zone_id>' | 'kb:public'
    category        VARCHAR(32) NOT NULL,
    content         TEXT NOT NULL,
    metadata_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    embedding       vector,                                     -- 灵活维度，配入 Embedding 模型后动态创建 ((embedding::halfvec(<dim>)) halfvec_cosine_ops) WHERE embedding_dim = <dim> 索引
    embedding_dim   INT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_memories_ns ON memories(namespace);
CREATE INDEX idx_memories_content_trgm ON memories USING GIN(content gin_trgm_ops);

-- 20. 管理层自编辑核心记忆块表
CREATE TABLE agent_core_memory_blocks (
    agent_id        VARCHAR(64) NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
    block_label     VARCHAR(64) NOT NULL,                       -- owner_preferences / domain_playbook / active_focus
    block_content   TEXT NOT NULL DEFAULT '',
    max_tokens      INT NOT NULL DEFAULT 1500,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (agent_id, block_label)
);

-- 21. 管理层双时态实体事实关系表
CREATE TABLE memory_entity_edges (
    edge_id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    namespace       VARCHAR(64) NOT NULL,
    subject_entity  VARCHAR(128) NOT NULL,
    predicate       VARCHAR(64) NOT NULL,
    object_entity   TEXT NOT NULL,
    valid_from      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    invalidated_at  TIMESTAMPTZ,                                -- 非 NULL 表示已被更新事实取代
    source_ref      VARCHAR(128),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_mem_edges_active ON memory_entity_edges(namespace, subject_entity) WHERE invalidated_at IS NULL;

-- 22. 经验积累宝库《避坑经验卡》表（经 PlaybookSanitizer 消毒，单卡 ≤180 Tokens，战前强制 Top-6 注入）
CREATE TABLE experience_playbooks (
    playbook_id        UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    scope_zone_id      VARCHAR(64) NOT NULL,                    -- 具体 zone_id / 'adapter:cli' / 'global'
    when_scenario      TEXT NOT NULL,
    pitfall_warning    TEXT NOT NULL,
    proven_solution    TEXT NOT NULL,
    confidence_score   NUMERIC(4,3) NOT NULL DEFAULT 0.700,
    is_pinned_iron_law BOOLEAN NOT NULL DEFAULT FALSE,          -- 主人锁死永久铁律，不降权不下架
    applied_count      INT NOT NULL DEFAULT 0,
    success_count      INT NOT NULL DEFAULT 0,
    status             VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',   -- ACTIVE / DEPRECATED / NEEDS_REVIEW
    embedding          vector,                                  -- 同样按活跃维度建立 halfvec(<dim>) 部分 HNSW 索引
    embedding_dim      INT,
    source_task_ids    UUID[] NOT NULL DEFAULT '{}',
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_playbooks_lookup ON experience_playbooks(scope_zone_id, status, is_pinned_iron_law DESC, confidence_score DESC);
CREATE INDEX idx_playbooks_trgm ON experience_playbooks USING GIN((when_scenario || ' ' || pitfall_warning) gin_trgm_ops);

-- ==================== F. 感知、五级只追加档案、战报、驿站、审批、排班、对话、提示词、生活、技能与因果网（13 张） ====================

-- 23. 万象感知多端实时热状态表
CREATE TABLE perception_hot_states (
    device_id        VARCHAR(64) PRIMARY KEY,
    device_type      VARCHAR(32) NOT NULL,                      -- ANDROID_PIXEL_APP / LINUX_DAEMON / WIN_DAEMON / CAMERA / HOME_IOT
    mapped_zone_id   VARCHAR(64) REFERENCES zones(zone_id),
    online_status    VARCHAR(16) NOT NULL DEFAULT 'OFFLINE',
    latest_metrics   JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 24. 中央不可篡改历史底单流水表（由下方 PostgreSQL 触发器硬锁只许 INSERT，严禁 UPDATE / DELETE！）
CREATE TABLE archive_events (
    event_id         BIGSERIAL PRIMARY KEY,
    event_category   VARCHAR(32) NOT NULL,
    source_id        VARCHAR(64) NOT NULL,
    task_id          UUID,
    is_untrusted_ext BOOLEAN NOT NULL DEFAULT FALSE,
    summary_text     TEXT NOT NULL,
    payload_json     JSONB NOT NULL,
    occurred_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_archive_cat_time ON archive_events(event_category, occurred_at DESC);

CREATE OR REPLACE FUNCTION prevent_archive_events_mutation() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'archive_events is strictly append-only: UPDATE and DELETE are forbidden';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_archive_events_immutable
    BEFORE UPDATE OR DELETE ON archive_events
    FOR EACH ROW EXECUTE FUNCTION prevent_archive_events_mutation();

-- 25. 中国式五级可下钻档案目录树表
CREATE TABLE archive_dossier_nodes (
    dossier_id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    parent_dossier_id   UUID REFERENCES archive_dossier_nodes(dossier_id),
    hierarchy_path      TEXT NOT NULL,
    level_depth         SMALLINT NOT NULL,                      -- 1=部委总志, 2=区域分志, 3=户籍履历袋/年月卷, 4=专项案卷, 5=原始底单页
    dossier_type        VARCHAR(32) NOT NULL,
    subject_ref_id      VARCHAR(96),
    title               VARCHAR(256) NOT NULL,
    executive_summary   TEXT NOT NULL,
    linked_event_ids    BIGINT[] NOT NULL DEFAULT '{}',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_dossier_parent ON archive_dossier_nodes(parent_dossier_id, created_at DESC);
CREATE INDEX idx_dossier_title_trgm ON archive_dossier_nodes USING GIN(title gin_trgm_ops);

-- 26. 管理员与员工激活实况时间轴专用表（供战报大屏高速筛选）
CREATE TABLE agent_activation_logs (
    activation_id       BIGSERIAL PRIMARY KEY,
    agent_id            VARCHAR(64) NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
    agent_role          VARCHAR(32) NOT NULL,
    wakeup_source       VARCHAR(32) NOT NULL,                   -- LIFE_PULSE / AI_SELF_TIMER / USER_CHAT / TASK_EVENT / PERCEPTION / QUOTA_RESUME
    zone_id             VARCHAR(64) REFERENCES zones(zone_id),
    plane               VARCHAR(16),
    task_id             UUID,
    summary_text        TEXT NOT NULL,
    duration_ms         INT NOT NULL DEFAULT 0,
    prompt_tokens       INT NOT NULL DEFAULT 0,
    thinking_tokens     INT NOT NULL DEFAULT 0,
    output_tokens       INT NOT NULL DEFAULT 0,
    status              VARCHAR(24) NOT NULL DEFAULT 'OK',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_activation_time ON agent_activation_logs(created_at DESC);
CREATE INDEX idx_activation_agent ON agent_activation_logs(agent_id, created_at DESC);

-- 27. 城镇物流驿站内容寻址文件表（底层文件强制 0444 只读）
CREATE TABLE depot_artifacts (
    artifact_uri     VARCHAR(160) PRIMARY KEY,
    sha256_hash      CHAR(64) NOT NULL,
    producer_zone_id VARCHAR(64) NOT NULL,
    producer_task_id UUID,
    file_name        VARCHAR(256) NOT NULL,
    mime_type        VARCHAR(96) NOT NULL,
    byte_size        BIGINT NOT NULL,
    storage_rel_path TEXT NOT NULL,
    is_pinned        BOOLEAN NOT NULL DEFAULT FALSE,
    expires_at       TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 28. 高危动作与人机屏幕接力审批表
CREATE TABLE approval_requests (
    approval_id      UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    task_id          UUID REFERENCES tasks(task_id),
    agent_id         VARCHAR(64) NOT NULL,
    zone_id          VARCHAR(64) NOT NULL,
    risk_category    VARCHAR(32) NOT NULL,                      -- DELETE_OP / MONEY_OUT / NEW_ZONE_INSTALL / PROD_CONFIG / QUOTA_TOPUP / HUMAN_SCREEN_ASSIST
    action_summary   TEXT NOT NULL,
    frozen_call_args JSONB NOT NULL,
    status           VARCHAR(16) NOT NULL DEFAULT 'PENDING',    -- PENDING / APPROVED / REJECTED / EXPIRED
    decided_by       VARCHAR(32),
    decided_at       TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 29. 保底生命脉搏与管理 AI 自主排班表
CREATE TABLE agent_schedules (
    schedule_id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    schedule_kind           VARCHAR(24) NOT NULL,               -- SYSTEM_LIFE_PULSE / AI_SELF_TIMER / USER_CUSTOM
    creator_agent_id        VARCHAR(64) REFERENCES agents(agent_id),
    target_agent_id         VARCHAR(64) NOT NULL REFERENCES agents(agent_id),
    zone_id                 VARCHAR(64) NOT NULL REFERENCES zones(zone_id),
    trigger_mode            VARCHAR(16) NOT NULL,               -- DELAY_ONCE / CRON_REPEAT
    cron_expr               VARCHAR(64),
    base_interval_sec       INT,
    current_backoff_factor  INT NOT NULL DEFAULT 1,
    consecutive_noop_runs   INT NOT NULL DEFAULT 0,
    wake_reason             TEXT NOT NULL,
    max_runs                INT,
    runs_completed          INT NOT NULL DEFAULT 0,
    per_run_token_budget    BIGINT NOT NULL DEFAULT 50000,
    paused_by_zone          BOOLEAN NOT NULL DEFAULT FALSE,     -- 区域暂停联锁标记
    enabled                 BOOLEAN NOT NULL DEFAULT TRUE,
    next_run_at             TIMESTAMPTZ NOT NULL,
    last_run_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_schedules_due ON agent_schedules(next_run_at) WHERE enabled = TRUE AND paused_by_zone = FALSE;

-- 30. 智能体游标分页单聊消息表（严格区分 SIDEBAND 只读快照问答与 DIRECTIVE 任务纠偏）
CREATE TABLE agent_chat_messages (
    message_seq      BIGSERIAL PRIMARY KEY,
    agent_id         VARCHAR(64) NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
    sender_type      VARCHAR(16) NOT NULL,                      -- USER / AGENT / SYSTEM_EVENT
    chat_mode        VARCHAR(24) NOT NULL DEFAULT 'SIDEBAND',   -- SIDEBAND / DIRECTIVE
    content          TEXT NOT NULL,
    attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    tokens_used      INT NOT NULL DEFAULT 0,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_agent_chat_latest ON agent_chat_messages(agent_id, message_seq DESC);

-- 31. 弹性提示词母版与进化版本表
CREATE TABLE prompt_templates (
    template_key         VARCHAR(64) PRIMARY KEY,
    display_name         VARCHAR(128) NOT NULL,
    active_prompt_text   TEXT NOT NULL,
    factory_default_text TEXT NOT NULL,
    version_num          INT NOT NULL DEFAULT 1,
    last_updated_by      VARCHAR(32) NOT NULL DEFAULT 'SYSTEM',
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 32. 主人生活日历与跨端代办账本表（按 global.owner_timezone 原生支持农历跨年循环换算！）
CREATE TABLE life_concierge_items (
    item_id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    category            VARCHAR(32) NOT NULL,                   -- BIRTHDAY_ANNIV / BILL_RENEWAL / PARCEL_TRAVEL / SHOPPING_ERRAND / HEALTH_NOTE
    dedup_fingerprint   VARCHAR(128) UNIQUE,
    title               VARCHAR(256) NOT NULL,
    calendar_type       VARCHAR(16) NOT NULL DEFAULT 'SOLAR',   -- SOLAR / LUNAR
    recurrence_rule     VARCHAR(32) NOT NULL DEFAULT 'ONCE',    -- ONCE / YEARLY / MONTHLY
    lunar_month         SMALLINT,                               -- 农历月 1~12（calendar_type='LUNAR' 时必填）
    lunar_day           SMALLINT,                               -- 农历日 1~30
    is_leap_month       BOOLEAN NOT NULL DEFAULT FALSE,
    next_due_at         TIMESTAMPTZ,                            -- 按主人时区自动换算出的下一次公历触发时间
    advance_remind_days INT[] NOT NULL DEFAULT '{7,3,0}',
    auto_errand_policy  VARCHAR(24) NOT NULL DEFAULT 'REMIND_ONLY', -- REMIND_ONLY / ASK_TO_ACT / AUTO_DELEGATE
    linked_task_id      UUID REFERENCES tasks(task_id),
    status              VARCHAR(24) NOT NULL DEFAULT 'UPCOMING',
    notes_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_concierge_due ON life_concierge_items(next_due_at) WHERE status IN ('UPCOMING', 'REMINDED');

-- 33. 万象技能藏经阁仓库表
CREATE TABLE skills_arsenal (
    skill_id             VARCHAR(96) PRIMARY KEY,
    display_name         VARCHAR(128) NOT NULL,
    domain_category      VARCHAR(32) NOT NULL,
    brief_trigger_desc   VARCHAR(256) NOT NULL,
    full_skill_markdown  TEXT NOT NULL,
    prev_skill_markdown  TEXT,                                  -- 保留上一版快照支持一键回退
    source_repo_url      VARCHAR(512),
    upstream_commit_sha  VARCHAR(64),
    security_scan_state  VARCHAR(24) NOT NULL DEFAULT 'QUARANTINED', -- QUARANTINED / VERIFIED_SAFE / REJECTED_MALICIOUS
    security_report_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    borrowed_count       INT NOT NULL DEFAULT 0,
    effectiveness_score  NUMERIC(4,3) NOT NULL DEFAULT 0.750,
    enabled              BOOLEAN NOT NULL DEFAULT TRUE,
    last_synced_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 34 & 35. 全息万物四维因果织网双表
CREATE TABLE nexus_nodes (
    node_id             VARCHAR(96) PRIMARY KEY,
    causal_dimension    VARCHAR(24) NOT NULL DEFAULT 'INFRA',   -- INFRA / WORKFLOW / LIFE_EVENT / GOAL_OUTCOME
    node_type           VARCHAR(32) NOT NULL,
    display_name        VARCHAR(128) NOT NULL,
    config_pointer_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    health_state        VARCHAR(16) NOT NULL DEFAULT 'HEALTHY',
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE nexus_edges (
    edge_id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    upstream_node_id    VARCHAR(96) NOT NULL REFERENCES nexus_nodes(node_id) ON DELETE CASCADE,
    downstream_node_id  VARCHAR(96) NOT NULL REFERENCES nexus_nodes(node_id) ON DELETE CASCADE,
    relation_type       VARCHAR(32) NOT NULL,
    binding_mode        VARCHAR(16) NOT NULL DEFAULT 'LIVE_POINTER', -- LIVE_POINTER / OBSERVED_TRAFFIC
    cascade_sync_rule   JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_traversed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (upstream_node_id, downstream_node_id, relation_type)
);
CREATE INDEX idx_nexus_upstream ON nexus_edges(upstream_node_id);
CREATE INDEX idx_nexus_downstream ON nexus_edges(downstream_node_id);
