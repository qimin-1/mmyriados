import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { Pool, type PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DepotService } from './depot-service.js';
import { signInspectionEvidence, verifyInspectionEvidence } from './evidence-hmac.js';
import {
  LeaseConflictError,
  ZoneGatewayService,
  type DbClientLike,
  type DbPoolLike,
} from './gateway-service.js';
import { canAccessPlane, GatewayForbiddenError } from './rbac-policy.js';

// Derived from this file so the suite runs from a clone at any path.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
dotenv.config({ path: path.join(REPO_ROOT, '.env') });

const TEST_SCHEMA = 'subagent4_gw_test';
const TEST_DB_URL =
  process.env['TEST_DATABASE_URL'] ??
  'postgresql://ai_town_os_user@127.0.0.1:5432/ai_town_os_test';

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createScopedPool(pgPool: Pool, schema: string): DbPoolLike {
  const wrapClient = (c: PoolClient): DbClientLike => ({
    query: (text, values) => c.query(text, values),
    release: () => c.release(),
  });
  return {
    query: async (text, values) => {
      const c = await pgPool.connect();
      try {
        await c.query(`SET search_path TO ${schema}, public`);
        return await c.query(text, values);
      } finally {
        c.release();
      }
    },
    connect: async () => {
      const c = await pgPool.connect();
      await c.query(`SET search_path TO ${schema}, public`);
      return wrapClient(c);
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('RBAC policy matrix', () => {
  it('hard-blocks supervisory roles (403) on ACTION and WORKER_NPC (403) on INSPECTION', () => {
    const blockedOnAction = [
      'MAYOR',
      'MINISTRY_DIRECTOR',
      'ZONE_MANAGER',
      'SENTINEL',
      'CURATOR',
      'AUDITOR_MECHANIC',
    ] as const;

    for (const role of blockedOnAction) {
      const res = canAccessPlane(role, 'ACTION', 'zone.foundry', 'zone.foundry');
      expect(res.allowed).toBe(false);
      expect(res.statusCode).toBe(403);
    }

    const workerInspect = canAccessPlane('WORKER_NPC', 'INSPECTION', 'zone.foundry', 'zone.foundry');
    expect(workerInspect.allowed).toBe(false);
    expect(workerInspect.statusCode).toBe(403);

    const workerAction = canAccessPlane('WORKER_NPC', 'ACTION', 'zone.mayor', 'zone.foundry', {
      assignedTaskZone: 'zone.foundry',
    });
    expect(workerAction.allowed).toBe(true);
    expect(workerAction.statusCode).toBe(200);

    const mgrInspectOther = canAccessPlane('ZONE_MANAGER', 'INSPECTION', 'zone.foundry', 'zone.vault');
    expect(mgrInspectOther.allowed).toBe(false);
    expect(mgrInspectOther.statusCode).toBe(403);

    const mgrInspectDepot = canAccessPlane('ZONE_MANAGER', 'INSPECTION', 'zone.foundry', 'zone.depot');
    expect(mgrInspectDepot.allowed).toBe(true);
  });
});

describe('HMAC inspection evidence', () => {
  it('signs evid_<ts>_<hmac_sha256> and rejects forged or cross-bound tokens', () => {
    const secret = 'test-hmac-secret-at-least-16-chars';
    const signed = signInspectionEvidence(secret, {
      taskId: '11111111-1111-1111-1111-111111111111',
      reviewerAgentId: 'mgr-foundry',
      zoneId: 'zone.foundry',
      stepSeq: 4,
      ts: 1700000000000,
    });

    expect(signed.evidenceRef).toMatch(/^evid_1700000000000_[0-9a-f]{64}$/);
    expect(
      verifyInspectionEvidence(secret, signed.evidenceRef, {
        taskId: '11111111-1111-1111-1111-111111111111',
        reviewerAgentId: 'mgr-foundry',
        zoneId: 'zone.foundry',
        stepSeq: 4,
      }),
    ).toEqual({ valid: true, ts: 1700000000000 });

    // Forged signature or wrong reviewer
    const forged = signed.evidenceRef.slice(0, -4) + 'dead';
    expect(
      verifyInspectionEvidence(secret, forged, {
        taskId: '11111111-1111-1111-1111-111111111111',
        reviewerAgentId: 'mgr-foundry',
        zoneId: 'zone.foundry',
        stepSeq: 4,
      }).valid,
    ).toBe(false);

    expect(
      verifyInspectionEvidence(secret, signed.evidenceRef, {
        taskId: '11111111-1111-1111-1111-111111111111',
        reviewerAgentId: 'other-mgr',
        zoneId: 'zone.foundry',
        stepSeq: 4,
      }).valid,
    ).toBe(false);
  });
});

describe('Depot 0444 protection, 256KB tool output guard & delete boundary', () => {
  it('writes 0444 depot artifact, verifies SHA-256, and falls back on EXDEV', async () => {
    const root = await makeTempDir('zg-depot-');
    const depot = new DepotService({ depotRoot: path.join(root, 'depot') });
    const artifact = await depot.putArtifact({
      fileName: 'report.txt',
      mimeType: 'text/plain',
      producerZoneId: 'zone.foundry',
      buffer: Buffer.from('immutable-payload-123', 'utf8'),
    });

    expect(artifact.artifactUri).toMatch(/^depot:\/\/sha256:[0-9a-f]{64}\/report\.txt$/);
    const stat = await fs.stat(artifact.absolutePath);
    expect(stat.mode & 0o777).toBe(0o444);
    expect((await depot.verifyIntegrity(artifact.artifactUri)).ok).toBe(true);

    const staged = await depot.stageForTask(
      artifact.artifactUri,
      path.join(root, 'task-in'),
      { simulateExdev: true },
    );
    expect(['COW_COPY', 'FALLBACK_COPY']).toContain(staged.method);
    const stagedStat = await fs.stat(staged.stagedPath);
    expect(stagedStat.mode & 0o777).toBe(0o444);
  });

  it('truncates >256KB tool output into depot and serves readLogSlice', async () => {
    const root = await makeTempDir('zg-guard-');
    const depot = new DepotService({ depotRoot: path.join(root, 'depot') });
    const gw = new ZoneGatewayService({
      hmacSecret: 'test-hmac-secret-at-least-16-chars',
      depotService: depot,
    });

    const small = await gw.guardToolOutput({
      callId: 'call-small',
      zoneId: 'zone.foundry',
      outputText: 'hello world',
    });
    expect(small.truncated).toBe(false);
    expect(small.content).toBe('hello world');

    const lines: string[] = [];
    for (let i = 0; i < 6000; i += 1) {
      lines.push(`line-${i}: ${i === 4242 ? 'CRITICAL_NEEDLE_FOUND' : 'padding-data-0123456789abcdef0123456789abcdef'}`);
    }
    const bigText = lines.join('\n');
    expect(Buffer.byteLength(bigText, 'utf8')).toBeGreaterThan(262_144);

    const guarded = await gw.guardToolOutput({
      callId: 'call-big',
      zoneId: 'zone.foundry',
      outputText: bigText,
    });
    expect(guarded.truncated).toBe(true);
    expect(guarded.depotUri).toMatch(/^depot:\/\/sha256:/);
    expect(guarded.totalLines).toBe(6000);
    expect(Buffer.byteLength(guarded.headText!, 'utf8')).toBeLessThanOrEqual(16 * 1024 + 4);
    expect(Buffer.byteLength(guarded.tailText!, 'utf8')).toBeLessThanOrEqual(16 * 1024 + 4);

    const slice = await gw.readLogSlice({
      callId: 'call-big',
      keyword: 'CRITICAL_NEEDLE_FOUND',
      page: 1,
      pageSize: 10,
    });
    expect(slice.totalMatchedLines).toBe(1);
    expect(slice.lines[0]).toContain('line-4242');
  });

  it('allows task workspace temp file delete and blocks external DELETE_OP even in FULL_OPEN_SANDBOX', async () => {
    const gw = new ZoneGatewayService({ hmacSecret: 'test-hmac-secret-at-least-16-chars' });
    // Inside the repository, so the boundary check sees a plausible workspace root
    // wherever the clone lives.
    const wsRoot = path.join(REPO_ROOT, 'data', 'zones-workspaces');

    const okDel = await gw.deleteBoundaryCheck({
      zoneId: 'zone.foundry',
      taskId: 'task-123',
      targetPath: `${wsRoot}/zone.foundry/tasks/task-123/tmp/build.log`,
      workspacesRoot: wsRoot,
      autonomyMode: 'FULL_OPEN_SANDBOX',
    });
    expect(okDel.allowed).toBe(true);
    expect(okDel.requiresApproval).toBe(false);

    const badTraversal = await gw.deleteBoundaryCheck({
      zoneId: 'zone.foundry',
      taskId: 'task-123',
      targetPath: `${wsRoot}/zone.foundry/tasks/task-123/../../other-zone/secret.txt`,
      workspacesRoot: wsRoot,
      autonomyMode: 'FULL_OPEN_SANDBOX',
    });
    expect(badTraversal.allowed).toBe(false);
    expect(badTraversal.requiresApproval).toBe(true);
    expect(badTraversal.riskCategory).toBe('DELETE_OP');
  });
});

describe('ZoneGatewayService PG integration (ai_town_os_test)', () => {
  let rawPool: Pool;
  let scopedPool: DbPoolLike;

  beforeAll(async () => {
    rawPool = new Pool({ connectionString: TEST_DB_URL });
    await rawPool.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await rawPool.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    await rawPool.query(`
      SET search_path TO ${TEST_SCHEMA}, public;
      CREATE TABLE zones (
        zone_id VARCHAR(64) PRIMARY KEY,
        display_name VARCHAR(128) NOT NULL,
        max_action_slots INT NOT NULL DEFAULT 1,
        lease_ttl_sec INT NOT NULL DEFAULT 180,
        runtime_status VARCHAR(24) NOT NULL DEFAULT 'SLEEPING',
        last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE agents (
        agent_id VARCHAR(64) PRIMARY KEY,
        role VARCHAR(32) NOT NULL,
        home_zone_id VARCHAR(64) NOT NULL REFERENCES zones(zone_id),
        current_zone_id VARCHAR(64) NOT NULL REFERENCES zones(zone_id),
        waiting_for_zone_id VARCHAR(64) REFERENCES zones(zone_id),
        wait_priority INT NOT NULL DEFAULT 50,
        queued_since TIMESTAMPTZ,
        lifecycle_state VARCHAR(32) NOT NULL DEFAULT 'IDLE',
        active_task_id UUID,
        last_active_at TIMESTAMPTZ
      );
      CREATE TABLE tasks (
        task_id UUID PRIMARY KEY,
        target_zone_id VARCHAR(64) NOT NULL REFERENCES zones(zone_id),
        -- Needed by the door-queue fallback: the wake has to address the task's
        -- agent and order candidates by priority.
        assigned_agent_id VARCHAR(64) REFERENCES agents(agent_id),
        title VARCHAR(256) NOT NULL DEFAULT 'task',
        objective_spec JSONB NOT NULL DEFAULT '{}'::jsonb,
        priority INT NOT NULL DEFAULT 50,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        status VARCHAR(32) NOT NULL DEFAULT 'QUEUED',
        rework_count INT NOT NULL DEFAULT 0,
        inspection_evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
        completed_at TIMESTAMPTZ
      );
      CREATE TABLE zone_leases (
        lease_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        zone_id VARCHAR(64) NOT NULL REFERENCES zones(zone_id),
        agent_id VARCHAR(64) NOT NULL REFERENCES agents(agent_id),
        task_id UUID,
        plane VARCHAR(16) NOT NULL,
        lease_mode VARCHAR(24) NOT NULL DEFAULT 'ACTIVE_INTERACTIVE',
        acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL,
        released_at TIMESTAMPTZ
      );
      CREATE UNIQUE INDEX idx_single_active_action_lease
        ON zone_leases(agent_id) WHERE plane = 'ACTION' AND lease_mode = 'ACTIVE_INTERACTIVE' AND released_at IS NULL;
      CREATE TABLE event_queue (
        event_id BIGSERIAL PRIMARY KEY,
        event_type VARCHAR(48) NOT NULL,
        target_agent_id VARCHAR(64),
        coalesce_key VARCHAR(128),
        priority INT NOT NULL DEFAULT 50,
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE approval_requests (
        approval_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        task_id UUID,
        agent_id VARCHAR(64) NOT NULL,
        zone_id VARCHAR(64) NOT NULL,
        risk_category VARCHAR(32) NOT NULL,
        action_summary TEXT NOT NULL,
        frozen_call_args JSONB NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
        -- Migration 0009: the decision guard refuses an expired approval, so the
        -- fixture has to carry the column the production writer now sets.
        expires_at TIMESTAMPTZ
      );
      INSERT INTO zones (zone_id, display_name, max_action_slots, lease_ttl_sec) VALUES
        ('zone.foundry', 'Foundry', 1, 180),
        ('zone.depot', 'Depot', 2, 180);
      INSERT INTO agents (agent_id, role, home_zone_id, current_zone_id) VALUES
        ('worker-1', 'WORKER_NPC', 'zone.foundry', 'zone.foundry'),
        ('worker-2', 'WORKER_NPC', 'zone.foundry', 'zone.foundry'),
        ('worker-3', 'WORKER_NPC', 'zone.foundry', 'zone.foundry'),
        ('mgr-foundry', 'ZONE_MANAGER', 'zone.foundry', 'zone.foundry');
      INSERT INTO tasks (task_id, target_zone_id) VALUES
        ('11111111-1111-1111-1111-111111111111', 'zone.foundry');
    `);
    scopedPool = createScopedPool(rawPool, TEST_SCHEMA);
  });

  afterAll(async () => {
    await rawPool.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await rawPool.end();
  });

  it('enforces slot capacity queue, priority wakeup on disconnect, RBAC 403, HMAC verification, and 3-rework circuit breaker', async () => {
    const gw = new ZoneGatewayService({
      pool: scopedPool,
      hmacSecret: 'pg-test-hmac-secret-key-123456',
    });

    // 1. Manager blocked 403 on ACTION
    await expect(
      gw.connectZone({
        agentId: 'mgr-foundry',
        zoneId: 'zone.foundry',
        plane: 'ACTION',
      }),
    ).rejects.toThrow(GatewayForbiddenError);

    // 2. Worker-1 acquires slot 1/1
    const c1 = await gw.connectZone({
      agentId: 'worker-1',
      zoneId: 'zone.foundry',
      plane: 'ACTION',
      taskId: '11111111-1111-1111-1111-111111111111',
    });
    expect(c1.connected).toBe(true);
    expect(c1.leaseId).toBeTruthy();

    // 3. Single active ACTION lease per agent enforced
    await expect(
      gw.connectZone({
        agentId: 'worker-1',
        zoneId: 'zone.depot',
        plane: 'ACTION',
      }),
    ).rejects.toThrow(LeaseConflictError);

    // 4. Worker-2 (priority 50) & Worker-3 (priority 100 resume) queue at door
    const q2 = await gw.connectZone({
      agentId: 'worker-2',
      zoneId: 'zone.foundry',
      plane: 'ACTION',
      waitPriority: 50,
    });
    expect(q2).toEqual({ connected: false, queued: true, waitingForZoneId: 'zone.foundry' });

    const q3 = await gw.connectZone({
      agentId: 'worker-3',
      zoneId: 'zone.foundry',
      plane: 'ACTION',
      waitPriority: 100,
    });
    expect(q3).toEqual({ connected: false, queued: true, waitingForZoneId: 'zone.foundry' });

    // 5. Disconnect worker-1 -> wakes worker-3 (priority 100 > 50)
    const disc = await gw.disconnectZone({
      leaseId: c1.leaseId!,
      agentId: 'worker-1',
      zoneId: 'zone.foundry',
    });
    expect(disc.released).toBe(true);
    expect(disc.wokenAgentId).toBe('worker-3');

    // 5b. Nobody at the door, but a task is QUEUED for the zone: the release
    //     must re-dispatch it, or the slot sits idle until the lease TTL expires.
    // Both earlier waiters must leave the door: worker-2 is still parked from
    // step 4 and would otherwise be the one woken.
    await rawPool.query(
      `UPDATE agents SET lifecycle_state = 'IDLE', waiting_for_zone_id = NULL, queued_since = NULL
        WHERE agent_id IN ('worker-2', 'worker-3')`,
    );
    // The test schema has no uuid default, so the id is supplied here.
    const fallbackTaskUuid = '99999999-9999-4999-8999-999999999999';
    await rawPool.query(
      `INSERT INTO tasks (task_id, target_zone_id, assigned_agent_id, title, objective_spec, status, priority)
       VALUES ($1, 'zone.foundry', 'worker-3', 'door fallback task', '{}'::jsonb, 'QUEUED', 100)`,
      [fallbackTaskUuid],
    );
    const fallbackTaskId = fallbackTaskUuid;

    const c2 = await gw.connectZone({
      agentId: 'worker-3',
      zoneId: 'zone.foundry',
      plane: 'ACTION',
      taskId: fallbackTaskId,
    });
    expect(c2.connected).toBe(true);

    await rawPool.query(`DELETE FROM event_queue WHERE payload_json->>'zoneId' = 'zone.foundry'`);
    // Put the task back to QUEUED so the fallback has something to dispatch.
    await rawPool.query(`UPDATE tasks SET status = 'QUEUED' WHERE task_id = $1`, [fallbackTaskId]);

    const disc2 = await gw.disconnectZone({
      leaseId: c2.leaseId!,
      agentId: 'worker-3',
      zoneId: 'zone.foundry',
    });
    expect(disc2.released).toBe(true);
    expect(disc2.wokenAgentId).toBe('worker-3');

    const fallbackEvent = await rawPool.query<{ event_type: string; payload: string }>(
      `SELECT event_type, payload_json->>'taskId' AS payload
         FROM event_queue
        WHERE payload_json->>'taskId' = $1`,
      [fallbackTaskId],
    );
    expect(fallbackEvent.rows.map((row) => row.event_type)).toContain('TASK_DISPATCH');
    expect(fallbackEvent.rows.some((row) => row.payload === fallbackTaskId)).toBe(true);

    await rawPool.query(`DELETE FROM event_queue WHERE payload_json->>'taskId' = $1`, [fallbackTaskId]);
    await rawPool.query(`DELETE FROM tasks WHERE task_id = $1`, [fallbackTaskId]);
    await rawPool.query(`UPDATE agents SET lifecycle_state = 'IDLE' WHERE agent_id = 'worker-3'`);
    await rawPool.query(`DELETE FROM zone_leases WHERE zone_id = 'zone.foundry'`);

    // 6. Forged evidence rejected 403
    await expect(
      gw.approveOrRejectTask({
        taskId: '11111111-1111-1111-1111-111111111111',
        reviewerAgentId: 'mgr-foundry',
        verdict: 'APPROVE',
        evidenceRef: 'evid_1700000000000_' + 'a'.repeat(64),
      }),
    ).rejects.toThrow(GatewayForbiddenError);

    // 7. Real probe + 3-rework circuit breaker
    const probe = await gw.recordInspectionProbe({
      taskId: '11111111-1111-1111-1111-111111111111',
      reviewerAgentId: 'mgr-foundry',
      zoneId: 'zone.foundry',
      stepSeq: 1,
      probeType: 'inspect_workspace_diff',
    });
    const r1 = await gw.approveOrRejectTask({
      taskId: '11111111-1111-1111-1111-111111111111',
      reviewerAgentId: 'mgr-foundry',
      verdict: 'REJECT',
      evidenceRef: probe.evidenceRef,
    });
    expect(r1).toEqual({ status: 'REJECTED_REWORK', reworkCount: 1, circuitBreakerTriggered: false });

    const r2 = await gw.approveOrRejectTask({
      taskId: '11111111-1111-1111-1111-111111111111',
      reviewerAgentId: 'mgr-foundry',
      verdict: 'REJECT',
      evidenceRef: probe.evidenceRef,
    });
    expect(r2).toEqual({ status: 'REJECTED_REWORK', reworkCount: 2, circuitBreakerTriggered: false });

    const r3 = await gw.approveOrRejectTask({
      taskId: '11111111-1111-1111-1111-111111111111',
      reviewerAgentId: 'mgr-foundry',
      verdict: 'REJECT',
      evidenceRef: probe.evidenceRef,
    });
    expect(r3).toEqual({ status: 'FAILED_ESCALATED', reworkCount: 3, circuitBreakerTriggered: true });

    // 8. Reap expired lease + deleteBoundaryCheck recording approval_requests
    await scopedPool.query(
      `INSERT INTO zone_leases (zone_id, agent_id, plane, expires_at)
       VALUES ('zone.depot', 'worker-2', 'ACTION', NOW() - interval '200 seconds')`,
    );
    const reaped = await gw.reapExpiredLeases();
    expect(reaped.length).toBeGreaterThanOrEqual(1);

    const delRes = await gw.deleteBoundaryCheck({
      zoneId: 'zone.foundry',
      taskId: '11111111-1111-1111-1111-111111111111',
      targetPath: '/etc/hosts',
      workspacesRoot: path.join(REPO_ROOT, 'data', 'zones-workspaces'),
      autonomyMode: 'FULL_OPEN_SANDBOX',
      agentId: 'worker-1',
      recordApprovalIfBlocked: true,
    });
    expect(delRes.allowed).toBe(false);
    expect(delRes.approvalRequestId).toBeTruthy();
  });
});
