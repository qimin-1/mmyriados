export const SYSTEM_CONFIG_DEFAULTS = {
  'global.autonomy_mode': 'FULL_OPEN_SANDBOX',
  'global.owner_timezone': 'Asia/Shanghai',
  'security.external_delete_always_manual': true,
  'embedding.active_dimension': null as number | null,
  'context.worker_default_tokens': 500_000,
  'context.manager_default_tokens': 1_000_000,
  'context.raw_sliding_turns': 50,
  'context.compaction_trigger_ratio': 0.85,
  'gateway.max_inline_tool_bytes': 262_144,
  'gateway.default_lease_ttl_sec': 180,
  'gateway.heartbeat_interval_sec': 15,
  'runtime.default_idle_sleep_sec': 600,
  'runtime.max_concurrent_awake_zones': 6,
  'runtime.host_ram_evict_ratio': 0.85,
  'ambient.world_digest_tokens': 800,
  'pulse.daily_baseline_times': ['09:00', '14:30', '21:00'],
  'schedule.ai_min_cron_minutes': 30,
  'schedule.ai_min_delay_minutes': 5,
  'schedule.max_timers_per_zone': 10,
  'schedule.noop_backoff_streak': 3,
  'wakeup.coalesce_window_ms': 3000,
  'wakeup.resume_priority_score': 100,
  'wakeup.max_hop_depth': 8,
  /**
   * Model turns one task may take before the loop stops.
   *
   * Was a literal 8 in the executor. Clamped into the spec's 8–24 range at the
   * call site, so a typo here cannot make a single task spin forever.
   */
  'executor.max_steps': 16,
  'council.war_room_max_rounds': 3,
  'workforce.max_tidal_clones': 10,
  'playbook.max_card_tokens': 180,
  'playbook.pre_task_inject_top_k': 6,
  'playbook.initial_confidence': 0.7,
  'quota.yellow_warning_ratio': 0.75,
  'quota.orange_soft_stop_ratio': 1.0,
  'quota.mayor_daily_reserve_ratio': 0.2,
  'quota.system_overhead_daily_tokens': 1_000_000,
  'quota.burst_5min_limit_tokens': 1_500_000,
  'router.default_concurrency_per_key': 5,
  'router.default_stagger_jitter_ms': [300, 1500] as [number, number],
  'chat.default_latest_limit': 15,
  'chat.load_older_batch_size': 20,
  'visual.cyberpulse_tick_ms': 150,
  'healing.l1_max_retries': 3,
  'healing.max_manager_reworks': 3,
  'foundry.coding_driver': 'pi',
  'foundry.max_smoke_rounds': 5,
  'foundry.build_timeout_sec': 300,
  /*
   * Wall clock for one model call.
   *
   * The router defaulted to 60s, which was fine for a non-reasoning model. The models
   * this town now runs on think first: measured 16s for one short answer, and a
   * tool-loop turn carries a 26-tool manifest on top. A 60s budget turned a finished
   * task into three timeouts and a terminal failure, so the budget is explicit and
   * configurable rather than inherited from a constant.
   */
  'gateway.llm_timeout_ms': 180_000,
  'skill_hub.auto_hunt_cron': '0 */12 * * *',
  // Remote skill feeds read by the hunt. Empty by default: the local inbox is
  // always scanned, and a URL here is an explicit opt-in to network egress.
  'skill_hub.feed_urls': [] as string[],
  'audit.daily_cron': '0 4 * * *',
  /*
   * Whether the daily audit also asks the auditor to review prompts. The
   * deterministic sweep always runs; this only controls the token-spending half,
   * so an operator can keep the cleanup without paying for a daily model call.
   */
  'audit.ai_review_enabled': true,
  'notify.quiet_hours': '23:30-08:00',
  // IM delivery channels (spec 8.2). Each entry names a vault alias; an
  // empty array means no external notification is configured.
  'im.channels': [] as Array<{
    kind: 'FEISHU' | 'WECOM' | 'DINGTALK' | 'TELEGRAM' | 'BARK';
    secretAlias: string;
    options?: Record<string, string>;
  }>,
  // Digests are informational summaries pushed twice a day.
  'im.digest_enabled': true,
  'depot.temp_artifact_retention_days': 7,
  'network.proxy_url': '',
  'network.mirrors': {
    npm: 'https://registry.npmmirror.com',
    pypi: 'https://pypi.tuna.tsinghua.edu.cn/simple',
    github: '',
  },
} as const;

export type SystemConfigKey = keyof typeof SYSTEM_CONFIG_DEFAULTS;
