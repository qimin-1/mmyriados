import { createDbPool, runMigrations } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import dotenv from 'dotenv';
import path from 'node:path';
import { buildTownApp } from './app.js';
import { createTownServerContext } from './context.js';
import { TaskExecutor } from './services/task-executor.js';
import { FoundryOrchestrator } from './services/foundry-orchestrator.js';
import { SkillHuntScheduler } from './services/skill-hunt-scheduler.js';
import { ScheduleTicker } from './services/schedule-ticker.js';
import { DepotNotifier } from './services/depot-notifier.js';
import { MaintenanceTicker } from './services/maintenance-ticker.js';
import { ApprovalNotifier } from './services/approval-notifier.js';

export * from './app.js';
export * from './auth-hook.js';
export * from './context.js';
export * from './ws/town-hub.js';

async function main(): Promise<void> {
  dotenv.config({ path: '/opt/ai-town-os/.env' });

  const pool = createDbPool();
  const migrationsDir = path.resolve('/opt/ai-town-os/packages/kernel-core/migrations');
  await runMigrations(pool, migrationsDir);

  const ctx = await createTownServerContext({
    pool,
    startInternalProxy: true,
    internalProxyPort: Number(process.env['TOWN_INTERNAL_PROXY_PORT'] ?? 18701),
  });

  await seedMunicipalTown(pool, ctx.configStore);

  const foundryOrchestrator = new FoundryOrchestrator({
    pool,
    wsHub: ctx.wsHub,
    scrubber: ctx.scrubber,
    dataDir: process.env['TOWN_DATA_DIR'] ?? '/opt/ai-town-os/data',
    piBin:
      process.env['TOWN_PI_BIN'] ??
      '/opt/ai-town-os/data/zones/zone.foundry/runtime/node_modules/.bin/pi',
    internalProxyBaseUrl: `http://127.0.0.1:${process.env['TOWN_INTERNAL_PROXY_PORT'] ?? 18701}/internal/llm-proxy/v1`,
    issueProxyToken: (taskId: string) =>
      ctx.proxyTokenRegistry.issueToken({
        taskId,
        zoneId: 'zone.foundry',
        agentId: 'foundry-architect',
        routingTag: 'tier:workhorse',
        ttlMs: 15 * 60 * 1000,
      }),
    maxSmokeRounds: 5,
    roundTimeoutMs: 300_000,
  });

  const taskExecutor = new TaskExecutor({
    pool,
    modelRouter: ctx.modelRouter,
    wsHub: ctx.wsHub,
    scrubber: ctx.scrubber,
    isEmergencyStopped: () => ctx.emergencyStopped,
    foundryOrchestrator,
  });

  // skill_hub: 12-hour hunt per spec (`0 */12 * * *`). Discovery is supplied by
  // a candidate source; returning an empty list is a valid no-op hunt.
  const skillHunt = new SkillHuntScheduler({
    pool,
    wsHub: ctx.wsHub,
    scanner: ctx.skillScanner,
    cronExpr: '0 */12 * * *',
    discover: async () => [],
  });
  ctx.skillHunt = skillHunt;
  skillHunt.start();

  // Spec 2.4: daily life pulses and AI self-timers are rows in agent_schedules;
  // this ticker is what actually fires them onto the event queue.
  const scheduleTicker = new ScheduleTicker({
    pool,
    wsHub: ctx.wsHub,
    ownerTimezone: String(await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai')),
    tickIntervalMs: 30_000,
  });
  scheduleTicker.start();

  // Spec 2.4 baseline: resident agents get three daily life pulses. The engine
  // method existed but had no caller, so `agent_schedules` stayed nearly empty
  // and the ticker above had nothing to fire. Only ALWAYS_ON homes qualify:
  // a WARM_STANDBY zone must not be woken by its own schedule.
  try {
    const ownerTz = String(
      await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
    );
    const resident = await pool.query<{ agent_id: string; home_zone_id: string }>(
      `SELECT a.agent_id, a.home_zone_id
       FROM agents a
       JOIN zones z ON z.zone_id = a.home_zone_id
       WHERE z.lifecycle_mode = 'ALWAYS_ON'
         AND a.agent_id NOT LIKE '%__clone_%'
       ORDER BY a.agent_id`,
    );
    let seeded = 0;
    for (const row of resident.rows) {
      const schedules = await ctx.chrono.ensureBaselineLifePulses(
        pool,
        row.agent_id,
        row.home_zone_id,
        ownerTz,
      );
      seeded += schedules.length;
    }
    console.log(
      `[chrono] baseline life pulses ready: ${resident.rowCount} agents, ${seeded} schedules`,
    );
  } catch (err) {
    // A pulse-seeding failure must not stop the server: the town still serves
    // requests, and the next boot retries.
    console.error('[chrono] baseline pulse seeding failed', err);
  }

  // Announce every new pending approval to IM + the 3D console.
  const approvalNotifier = new ApprovalNotifier({
    pool,
    imNotifier: ctx.imNotifier,
    wsHub: ctx.wsHub,
    scrubber: ctx.scrubber,
    pollIntervalMs: 15_000,
  });
  approvalNotifier.start();

  // Spec 8.3 #5: a finished product must announce itself to chat, mobile and IM.
  const depotNotifier = new DepotNotifier({
    pool,
    imNotifier: ctx.imNotifier,
    wsHub: ctx.wsHub,
    scrubber: ctx.scrubber,
    pollIntervalMs: 20_000,
  });
  depotNotifier.start();

  // Two spec duties that no request triggers: closing expired OTP grants (6.3)
  // and the morning/evening digest (8.2).
  const maintenanceTicker = new MaintenanceTicker({
    pool,
    imNotifier: ctx.imNotifier,
    wsHub: ctx.wsHub,
    configStore: ctx.configStore,
    ownerTimezone: String(
      await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
    ),
    tickIntervalMs: 60_000,
  });
  maintenanceTicker.start();

  await ctx.eventQueue.start(pool, async (events) => {
    await taskExecutor.handleBatch(events);
    for (const ev of events) {
      await ctx.eventQueue.markDone(pool, ev.eventId);
    }
  });

  const app = await buildTownApp(ctx, { logger: true });
  const host = process.env['TOWN_HTTP_HOST'] ?? '0.0.0.0';
  const port = Number(process.env['TOWN_HTTP_PORT'] ?? 18700);

  await app.listen({ host, port });

  const shutdown = async (): Promise<void> => {
    await app.close();
    approvalNotifier.stop();
    depotNotifier.stop();
    maintenanceTicker.stop();
    scheduleTicker.stop();
    skillHunt.stop();
    await ctx.eventQueue.stop();
    await ctx.supervisor.shutdownAll();
    if (ctx.internalProxy) {
      await ctx.internalProxy.close();
    }
    await pool.end();
  };

  process.once('SIGINT', () => {
    void shutdown().then(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().then(() => process.exit(0));
  });
}

const isEntrypoint =
  process.argv[1] &&
  (process.argv[1].endsWith('index.js') || process.argv[1].endsWith('index.ts'));
if (isEntrypoint) {
  void main();
}
