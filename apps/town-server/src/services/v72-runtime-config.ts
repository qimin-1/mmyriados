/**
 * V7.2 Chapter 18 factory config live reader (Rule C17 hot-reload safe).
 *
 * Uses an explicit versioned snapshot invalidated immediately whenever
 * `PATCH /api/config` or `/api/config/restore` commits, so updates take effect
 * on the very next request without restarting `ai-town-os.service`.
 */
import type { SystemConfigStore } from '@ai-town/kernel-core';
import { SYSTEM_CONFIG_DEFAULTS, type SystemConfigKey } from '@ai-town/shared-types';

export class RuntimeConfigReader {
  private cachedValues: Record<string, unknown> | null = null;
  private cachedVersion = 0;

  constructor(private readonly store: Pick<SystemConfigStore, 'getSnapshot'>) {}

  /** Marks cached snapshot stale immediately on config mutation or restore. */
  invalidate(): void {
    this.cachedValues = null;
  }

  async snapshot(): Promise<{ version: number; values: Record<string, unknown> }> {
    if (this.cachedValues) {
      return { version: this.cachedVersion, values: this.cachedValues };
    }
    try {
      const snap = await this.store.getSnapshot();
      this.cachedVersion = snap.version;
      this.cachedValues = { ...SYSTEM_CONFIG_DEFAULTS, ...snap.values };
    } catch {
      this.cachedValues = { ...SYSTEM_CONFIG_DEFAULTS };
    }
    return { version: this.cachedVersion, values: this.cachedValues };
  }

  async get<K extends SystemConfigKey>(key: K): Promise<(typeof SYSTEM_CONFIG_DEFAULTS)[K]> {
    const { values } = await this.snapshot();
    const raw = values[key];
    return (raw !== undefined ? raw : SYSTEM_CONFIG_DEFAULTS[key]) as (typeof SYSTEM_CONFIG_DEFAULTS)[K];
  }

  async getHttpProtocolPolicy() {
    const { version, values } = await this.snapshot();
    const v = <K extends SystemConfigKey>(k: K) => (values[k] ?? SYSTEM_CONFIG_DEFAULTS[k]) as (typeof SYSTEM_CONFIG_DEFAULTS)[K];
    return {
      version,
      idempotencyGraceHours: Math.max(1, Number(v('privacy.protocol_grace_hours'))),
      wsTicketSec: Math.max(10, Number(v('auth.ws_ticket_sec'))),
      sessionHours: Math.max(1, Number(v('auth.session_hours'))),
      pairingTtlSec: Math.max(60, Number(v('auth.pairing_ttl_sec'))),
      stepUpMin: Math.max(1, Number(v('auth.step_up_min'))),
      externalDeleteManual: Boolean(v('security.external_delete_always_manual')),
      sensitiveHandoff: String(v('security.sensitive_handoff')),
    };
  }

  async getRuntimeProfile() {
    const { version, values } = await this.snapshot();
    const g = <K extends SystemConfigKey>(k: K) => (values[k] ?? SYSTEM_CONFIG_DEFAULTS[k]) as (typeof SYSTEM_CONFIG_DEFAULTS)[K];
    return {
      version,
      router: {
        concurrencyPerKey: Number(g('router.default_concurrency_per_key')),
        jitterRangeMs: g('router.default_stagger_jitter_ms'),
        jitterMinMs: Number(g('router.jitter_min_ms')),
        jitterMaxMs: Number(g('router.jitter_max_ms')),
        firstByteSec: Number(g('router.first_byte_sec')),
        requestTimeoutSec: Number(g('router.request_timeout_sec')),
        safeRetries: Number(g('router.safe_retries')),
        parameterRetry: Number(g('router.parameter_retry')),
        cooldownSec: Number(g('router.cooldown_sec')),
        profileTtlHours: Number(g('router.profile_ttl_hours')),
        defaultThinking: String(g('router.default_thinking')),
        workerTag: String(g('router.worker_tag')),
        managerTag: String(g('router.manager_tag')),
        fastTag: String(g('router.fast_tag')),
        embeddingTag: String(g('router.embedding_tag')),
      },
      schedule: {
        minCronMinutes: Number(g('schedule.ai_min_cron_minutes')),
        minDelayMinutes: Number(g('schedule.ai_min_delay_minutes')),
        maxTimersPerZone: Number(g('schedule.max_timers_per_zone')),
        perRunTokens: Number(g('schedule.per_run_tokens')),
        noopBackoffStreak: Number(g('schedule.noop_backoff_streak')),
        maxBackoff: Number(g('schedule.max_backoff')),
        catchupBatch: Number(g('schedule.catchup_batch')),
        pulseTimes: g('pulse.daily_baseline_times'),
        pulseJitterMin: Number(g('pulse.jitter_min')),
      },
      wakeup: {
        coalesceMs: Number(g('wakeup.coalesce_window_ms')),
        pollMs: Number(g('wakeup.poll_ms')),
        claimBatch: Number(g('wakeup.claim_batch')),
        claimTtlSec: Number(g('wakeup.claim_ttl_sec')),
        ordinaryPriority: Number(g('wakeup.ordinary_priority')),
        resumePriority: Number(g('wakeup.resume_priority_score')),
        urgentPriority: Number(g('wakeup.urgent_priority')),
        agingMin: Number(g('wakeup.aging_min')),
        agingStep: Number(g('wakeup.aging_step')),
        agingCap: Number(g('wakeup.aging_cap')),
        urgentStreak: Number(g('wakeup.urgent_streak')),
        maxHopDepth: Number(g('wakeup.max_hop_depth')),
        retrySec: g('wakeup.retry_sec'),
        reconcileMin: g('wakeup.reconcile_min'),
      },
      quotaSpend: {
        townDailyTokens: Number(g('quota.town_daily_tokens')),
        endpointDailyTokens: Number(g('quota.endpoint_daily_tokens')),
        credentialDailyTokens: Number(g('quota.credential_daily_tokens')),
        zoneDailyTokens: g('quota.zone_daily_tokens'),
        reserveGrantsMax: Number(g('quota.reserve_grants_max')),
        yellowRatio: Number(g('quota.yellow_warning_ratio')),
        strongRatio: Number(g('quota.strong_warning_ratio')),
        orangeRatio: Number(g('quota.orange_soft_stop_ratio')),
        mayorReserveRatio: Number(g('quota.mayor_daily_reserve_ratio')),
        overheadDailyTokens: Number(g('quota.system_overhead_daily_tokens')),
        burst5MinTokens: Number(g('quota.burst_5min_limit_tokens')),
        currencyLimits: g('quota.currency_limits'),
        unknownUsage: String(g('quota.unknown_usage')),
        autoPaidDefault: Boolean(g('spend.automatic_paid_default')),
        unknownPriceAuto: String(g('spend.unknown_price_auto')),
      },
      autonomyOps: {
        autonomyMode: String(g('global.autonomy_mode')),
        ownerTimezone: String(g('global.owner_timezone')),
        waitScanSec: Number(g('autonomy.wait_scan_sec')),
        resumeStartSec: Number(g('autonomy.resume_start_sec')),
        stallChecks: Number(g('autonomy.stall_checks')),
        approvalTtlMin: Number(g('approval.ttl_min')),
        approvalRemindMin: Number(g('approval.remind_before_min')),
        approvalHighImpactMin: Number(g('approval.high_impact_min')),
        goalEmptyReviewLimit: Number(g('goal.empty_review_limit')),
        goalReviewDays: Number(g('goal.review_interval_days')),
        goalDailyTokenLimit: Number(g('goal.daily_token_limit')),
        workflowMaxSubflowDepth: Number(g('workflow.max_subflow_depth')),
        workflowNodeTimeoutSec: Number(g('workflow.node_timeout_sec')),
        workflowJobTimeoutSec: Number(g('workflow.job_timeout_sec')),
        workflowOverlapPolicy: String(g('workflow.overlap_policy')),
        workflowMaxPending: Number(g('workflow.max_pending_per_stream')),
        taskOrdinaryTokens: Number(g('task.ordinary_tokens')),
        taskFoundryTokens: Number(g('task.foundry_tokens')),
        taskEvidenceTtlSec: Number(g('task.evidence_ttl_sec')),
        l1MaxRetries: Number(g('healing.l1_max_retries')),
        maxManagerReworks: Number(g('healing.max_manager_reworks')),
        intakeReviewMin: Number(g('intake.review_interval_min')),
        deliveryDefaultMode: String(g('delivery.default_mode')),
        residentWorkers: Number(g('staffing.resident_workers')),
        reviewSampleFloor: Number(g('staffing.review_sample_floor')),
      },
      storageEdgeBackup: {
        depotRetentionDays: Number(g('depot.temp_artifact_retention_days')),
        depotUploadPartMib: Number(g('depot.upload_part_mib')),
        depotFileLimitMib: Number(g('depot.default_file_limit_mib')),
        backupDailyCount: Number(g('backup.daily_count')),
        backupWeeklyCount: Number(g('backup.weekly_count')),
        backupMonthlyCount: Number(g('backup.monthly_count')),
        backupDrillDays: Number(g('backup.drill_days')),
        backupDailyTime: String(g('backup.daily_time')),
        replaySnapshotSec: Number(g('replay.snapshot_sec')),
        replaySnapshotEvents: Number(g('replay.snapshot_events')),
        replayRetentionDays: Number(g('replay.retention_days')),
        privacySensorDays: Number(g('privacy.raw_sensor_days')),
        privacyDiagDays: Number(g('privacy.diagnostic_days')),
        privacyChatDays: Number(g('privacy.chat_days')),
        edgeTelemetrySec: Number(g('edge.telemetry_sec')),
        edgeStaleSec: Number(g('edge.stale_sec')),
        edgeOfflineSec: Number(g('edge.offline_sec')),
        edgeMaxPending: Number(g('edge.max_pending_events')),
        handoffOfferTtlSec: Number(g('handoff.offer_ttl_sec')),
        handoffOwnerSessionSec: Number(g('handoff.owner_session_sec')),
        handoffStaleFrameMs: Number(g('handoff.stale_frame_ms')),
        recoveryStoreRef: g('recovery.independent_store_ref'),
        recoveryTargetLossMin: g('recovery.target_data_loss_min'),
        recoveryTargetRestoreMin: g('recovery.target_restore_min'),
      },
      uiKnowledgeGateway: {
        chatLatestLimit: Number(g('chat.default_latest_limit')),
        chatOlderBatch: Number(g('chat.load_older_batch_size')),
        chatFollowPx: Number(g('chat.follow_distance_px')),
        visualTickMs: Number(g('visual.cyberpulse_tick_ms')),
        visualMobileMs: Number(g('visual.mobile_tick_ms')),
        visualPulseBytes: Number(g('visual.pulse_bytes')),
        visualBridgeMs: Number(g('visual.bridge_ms')),
        visualSound: Boolean(g('visual.sound')),
        wsHeartbeatSec: Number(g('ws.heartbeat_sec')),
        wsMissedLimit: Number(g('ws.missed_limit')),
        wsReconnectSec: g('ws.reconnect_sec'),
        gatewayInlineBytes: Number(g('gateway.max_inline_tool_bytes')),
        gatewayPreviewBytes: Number(g('gateway.preview_side_bytes')),
        gatewayLeaseTtlSec: Number(g('gateway.default_lease_ttl_sec')),
        gatewayHeartbeatSec: Number(g('gateway.heartbeat_interval_sec')),
        gatewayReservationSec: Number(g('gateway.reservation_sec')),
        gatewayActionSlots: Number(g('gateway.action_slots')),
        gatewayInspectionSlots: Number(g('gateway.inspection_slots')),
        gatewayBackgroundSlots: Number(g('gateway.background_slots')),
        gatewayLlmTimeoutMs: Number(g('gateway.llm_timeout_ms')),
        runtimeIdleSleepSec: Number(g('runtime.default_idle_sleep_sec')),
        runtimeMaxAwake: Number(g('runtime.max_concurrent_awake_zones')),
        runtimeHealthFailures: Number(g('runtime.health_failures')),
        runtimeRamEvictRatio: Number(g('runtime.host_ram_evict_ratio')),
        runtimeResumeRatio: Number(g('runtime.resume_ratio')),
        runtimeDiskWarn: Number(g('runtime.disk_warn')),
        runtimeDiskPause: Number(g('runtime.disk_pause')),
        runtimeDiskCritical: Number(g('runtime.disk_critical')),
        networkProxy: String(g('network.proxy_url')),
        networkMirrors: g('network.mirrors'),
        networkAttempts: Number(g('network.route_attempts')),
        networkOfflineAllowed: Boolean(g('network.offline_allowed')),
        contextWorkerTokens: Number(g('context.worker_default_tokens')),
        contextManagerTokens: Number(g('context.manager_default_tokens')),
        contextUnknownTokens: Number(g('context.unknown_window_tokens')),
        contextSlidingTurns: Number(g('context.raw_sliding_turns')),
        contextCompactRatio: Number(g('context.compaction_trigger_ratio')),
        contextSafetyRatio: Number(g('context.safety_margin_ratio')),
        memoryBlocks: Number(g('memory.block_count')),
        memoryBlockTokens: Number(g('memory.block_tokens')),
        memoryCandidates: Number(g('memory.retrieval_candidates')),
        memoryRrfK: Number(g('memory.rrf_k')),
        playbookCardTokens: Number(g('playbook.max_card_tokens')),
        playbookTopK: Number(g('playbook.pre_task_inject_top_k')),
        playbookInitConf: Number(g('playbook.initial_confidence')),
        playbookReward: Number(g('playbook.reward')),
        playbookPenalty: Number(g('playbook.penalty')),
        playbookReviewBelow: Number(g('playbook.review_below')),
        embeddingMinDim: Number(g('embedding.min_dim')),
        embeddingMaxDim: Number(g('embedding.max_dim')),
        foundryDriver: String(g('foundry.coding_driver')),
        foundrySmokeRounds: Number(g('foundry.max_smoke_rounds')),
        foundryTimeoutSec: Number(g('foundry.build_timeout_sec')),
        foundryCandidates: Number(g('foundry.candidate_count')),
        auditCron: String(g('audit.daily_cron')),
        auditRetentionDays: Number(g('audit.completed_retention_days')),
        notifyQuiet: String(g('notify.quiet_hours')),
        notifyMorning: String(g('notify.morning')),
        notifyEvening: String(g('notify.evening')),
        skillAutoHuntCron: String(g('skill_hub.auto_hunt_cron')),
        skillAutoPublish: Boolean(g('skill_hub.auto_publish')),
      },
    };
  }
}
