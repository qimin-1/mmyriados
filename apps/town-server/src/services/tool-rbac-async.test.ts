import { describe, expect, it } from 'vitest';
import { canCallTool, toolsForRole, ZONE_TOOLS } from './tool-rbac.js';

/**
 * Guards the spec §10.4 tool matrix.
 *
 * `register_async_job` was listed in the spec but never implemented — no schema,
 * no dispatcher case, no RBAC entry — so an execution agent that started a long
 * job had no choice but to sit in `ACTIVE_STEP` holding its zone slot until the
 * job finished. These tests pin the contract that made the omission visible, so
 * a future edit that drops the tool from any of the three places fails here
 * rather than in production.
 */
describe('zone-operational tool matrix', () => {
  it('includes register_async_job so execution agents can park on a job', () => {
    expect((ZONE_TOOLS as readonly string[]).includes('register_async_job')).toBe(true);
  });

  it('lets every execution-capable role park a task on an async job', () => {
    // The tool releases a slot rather than granting extra power, so the roles
    // that actually run steps must all be able to call it.
    for (const role of ['WORKER_NPC', 'ZONE_MANAGER', 'MAYOR'] as const) {
      expect(canCallTool(role, 'register_async_job')).toBe(true);
    }
  });

  it('still gates management-only tools away from workers', () => {
    // Positive control: the matrix must not have been loosened to make the
    // assertion above pass.
    expect(canCallTool('WORKER_NPC', 'dispatch_task')).toBe(false);
    expect(canCallTool('WORKER_NPC', 'update_town_config')).toBe(false);
    expect(canCallTool('MAYOR', 'update_town_config')).toBe(true);
  });

  it('exposes the tool to a worker through the manifest builder', () => {
    const all = ['register_async_job', 'dispatch_task', 'peek_town_context'];
    expect(toolsForRole('WORKER_NPC', all)).toContain('register_async_job');
    expect(toolsForRole('WORKER_NPC', all)).not.toContain('dispatch_task');
  });
});
