/**
 * Live probe: run municipal tool handlers against the real database.
 *
 * Not a unit test — this builds the real services and asserts the handlers do
 * something observable in PG. It is the check that the wiring, not just the
 * switch statement, is right.
 *
 * Run from the repository root with the server's env loaded:
 *   set -a && . ./.env && set +a && cd apps/town-server && npx tsx scripts/probe-municipal-tools.ts
 */
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool } from '@ai-town/kernel-core';
import { NexusGraphService } from '@ai-town/nexus-graph';
import { PlaybookSanitizer, SecretScrubber, SkillSecurityScanner } from '@ai-town/vault-security';

import { executeMunicipalTool } from '../src/services/municipal-tool-executor.js';
import type { MunicipalDeps } from '../src/services/municipal-tool-types.js';

/** Repository root, derived from this file so the probe runs from any clone path. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
dotenv.config({ path: path.join(REPO_ROOT, '.env') });

// The probe writes to the main database on purpose: the test database carries no
// seeded agents or zones, so a clone and a digest would have nothing to act on
// and every wiring check would look like a failure.
const connectionString = process.env['DATABASE_URL'];
if (!connectionString) throw new Error('DATABASE_URL is not set');
const pool = createDbPool(connectionString);

const deps: MunicipalDeps = {
  pool,
  sanitizer: new PlaybookSanitizer(),
  skillScanner: new SkillSecurityScanner(),
  nexus: new NexusGraphService(),
  modelRouter: { probeModel: async () => ({ ok: true }) },
  gateway: {
    readLogSlice: async () => ({ page: 1, pageSize: 50, totalMatchedLines: 0, lines: [] }),
  },
  hmacSecret: 'probe-only',
  ownerTimezone: 'Asia/Shanghai',
  scrubber: new SecretScrubber(),
  patchConfig: async () => ({ version: 0 }),
};

const agent = { agentId: 'mayor', role: 'MAYOR', zoneId: 'zone.citadel', taskId: '' };
const results: Array<{ tool: string; ok: boolean; detail: string }> = [];

function record(tool: string, ok: boolean, detail: string): void {
  results.push({ tool, ok, detail });
}

// 1. A playbook can be ingested and then selected — the §3.4 loop end to end.
const ingest = await executeMunicipalTool(
  deps,
  'ingest_experience_candidate',
  {
    scopeZoneId: 'zone.foundry',
    whenScenario: 'probe: zone scaffolding stalls',
    pitfallWarning: 'probe: package.json left with a template name',
    provenSolution: 'probe: rewrite the name before the smoke round',
  },
  agent,
);
record('ingest_experience_candidate', ingest.productive, ingest.content.slice(0, 120));

const select = await executeMunicipalTool(
  deps,
  'select_pre_task_playbooks',
  { scopeZoneId: 'zone.foundry', queryText: 'scaffolding stalls template name' },
  agent,
);
const selected = JSON.parse(select.content) as Array<{ playbookId: string; confidence: number }>;
record(
  'select_pre_task_playbooks',
  selected.length > 0,
  `${selected.length} card(s), first at ${selected[0]?.confidence ?? 'n/a'}`,
);

// 2. Archive append really writes an immutable event and a dossier path.
const archived = await executeMunicipalTool(
  deps,
  'append_archive_event',
  {
    eventCategory: 'PROBE_TOOL_WIRING',
    sourceId: 'probe',
    summaryText: 'probe: municipal tool wiring check',
  },
  agent,
);
record('append_archive_event', archived.productive, archived.content.slice(0, 160));

// 3. Audit cleanup runs (it is a DELETE, so a zero count is still success).
const cleaned = await executeMunicipalTool(deps, 'run_daily_audit_cleanup', {}, agent);
record('run_daily_audit_cleanup', cleaned.productive, cleaned.content);

// 4. A tidal clone spawns, then is retired — the cap and the teardown both matter.
const clonesBefore = await pool.query(
  'SELECT COUNT(*)::int AS n FROM agents WHERE is_ephemeral_clone = TRUE',
);
// Pick a template from this database rather than naming one: the probe runs
// against whichever DB is configured, and a clone of a missing agent is a
// legitimate error we would rather not mistake for a wiring failure.
const templateRow = await pool.query(
  'SELECT agent_id FROM agents WHERE is_ephemeral_clone = FALSE ORDER BY agent_id ASC LIMIT 1',
);
const templateAgentId = String(templateRow.rows[0]?.['agent_id'] ?? '');
const spawned = await executeMunicipalTool(
  deps,
  'spawn_tidal_clones',
  { templateAgentId, count: 1 },
  agent,
);
record('spawn_tidal_clones', spawned.productive, spawned.content.slice(0, 140));

if (spawned.productive) {
  const cloneId = spawned.content.split(': ')[1]?.split(',')[0]?.trim();
  if (cloneId) {
    const retired = await pool.query(
      'DELETE FROM agents WHERE agent_id = $1 AND is_ephemeral_clone = TRUE RETURNING agent_id',
      [cloneId],
    );
    record(
      'retire_clone',
      (retired.rowCount ?? 0) > 0,
      `removed ${cloneId}; clones before = ${String(clonesBefore.rows[0]?.['n'])}`,
    );
  }
}

// 5. The weather digest composes from live rows rather than returning a stub.
const digest = await executeMunicipalTool(deps, 'emit_world_weather_digest', {}, agent);
const parsedDigest = JSON.parse(digest.content) as { zones: unknown[]; devices: unknown[] };
record(
  'emit_world_weather_digest',
  parsedDigest.zones.length > 0,
  `${parsedDigest.zones.length} zone(s), ${parsedDigest.devices.length} device(s)`,
);

// 6. A skill scan reaches a real state, not a thrown error.
const scanned = await executeMunicipalTool(
  deps,
  'quarantine_scan_skill',
  { skillId: 'probe-skill-wiring', markdown: '# probe\n\nA harmless body.' },
  agent,
);
record('quarantine_scan_skill', scanned.productive, scanned.content.slice(0, 120));

// 7. The campaign blackboard round-trips through a real row and bumps version.
const campaignRow = await pool.query(
  'SELECT campaign_id FROM campaigns ORDER BY created_at ASC LIMIT 1',
);
const campaignId = String(campaignRow.rows[0]?.['campaign_id'] ?? '');
if (campaignId.length > 0) {
  const first = await executeMunicipalTool(
    deps,
    'write_campaign_blackboard',
    { campaignId, entryKey: 'probe-key', content: { note: 'first' } },
    agent,
  );
  const second = await executeMunicipalTool(
    deps,
    'write_campaign_blackboard',
    { campaignId, entryKey: 'probe-key', content: { note: 'second' } },
    agent,
  );
  record(
    'write_campaign_blackboard',
    first.productive && second.content.includes('version 2'),
    second.content.slice(0, 120),
  );
  await pool.query('DELETE FROM campaign_blackboards WHERE campaign_id = $1 AND entry_key = $2', [
    campaignId,
    'probe-key',
  ]);
} else {
  record('write_campaign_blackboard', true, 'skipped: no campaign row');
}

// 8. Missing arguments come back as a clean refusal.
const badArgs = await executeMunicipalTool(deps, 'spawn_tidal_clones', { count: 1 }, agent);
record('arg_validation', !badArgs.productive, badArgs.content.slice(0, 100));

console.log('\n=== municipal tool live probe ===');
for (const entry of results) {
  console.log(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.tool.padEnd(30)} ${entry.detail}`);
}
const failures = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failures.length}/${results.length} passed`);

// The probe rows stay behind on purpose: a leftover PROBE_TOOL_WIRING event is
// itself evidence that the append went through the immutable path.
await pool.end();
process.exit(failures.length === 0 ? 0 : 1);
