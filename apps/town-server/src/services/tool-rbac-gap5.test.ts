/**
 * Gap 5 — the role matrix has to be exhaustive, not illustrative.
 *
 * Two measured defects behind these tests:
 *
 *   * `requireLiveAssignee` checked only `archived_at`, so ACTION tasks were assigned to
 *     `sentinel` (SENTINEL) and twenty to `foundry-architect` (ZONE_MANAGER). The live
 *     table shows every one of those in FAILED_ESCALATED.
 *   * `canCallTool` returned `true` for every `ZONE_TOOLS` entry before reading the role,
 *     so a WORKER_NPC could call `request_human_screen_assist` — which takes over the
 *     owner's screen — exactly as freely as the mayor.
 *
 * The matrix is walked here role by role, tool by tool, so a future edit that opens one
 * cell has to change a test with it.
 */
import { describe, expect, it } from 'vitest';

import { requireLiveAssignee } from './assignee-guard.js';
import {
  canCallTool,
  MANAGEMENT_MATRIX,
  MANAGEMENT_ROLE_UNIVERSE,
  MANAGEMENT_TOOLS,
  UNIVERSAL_TOOLS,
  ZONE_TOOL_MATRIX,
  ZONE_TOOLS,
} from './tool-rbac.js';
import type { AgentRole } from '@ai-town/shared-types';

const ALL_ROLES: readonly AgentRole[] = [
  'MAYOR',
  'MINISTRY_DIRECTOR',
  'ZONE_MANAGER',
  'WORKER_NPC',
  'SENTINEL',
  'CURATOR',
  'SKILL_HUNTER',
  'NEXUS_CONDUCTOR',
  'AUDITOR_MECHANIC',
];

describe('the matrix covers every tool', () => {
  it('has a rule for each management tool', () => {
    for (const tool of MANAGEMENT_TOOLS) {
      expect(MANAGEMENT_MATRIX[tool], tool).toBeDefined();
    }
  });

  it('has a rule for each zone tool', () => {
    for (const tool of ZONE_TOOLS) {
      expect(ZONE_TOOL_MATRIX[tool], tool).toBeDefined();
    }
  });

  it('names only real roles in the management universe', () => {
    for (const role of MANAGEMENT_ROLE_UNIVERSE) {
      expect(ALL_ROLES, role).toContain(role);
    }
  });
});

describe('the owner-facing zone tools', () => {
  it('does not let a worker take the owner screen', () => {
    // `request_human_screen_assist` opens a live screen session with the owner. A worker
    // deciding that on its own is the defect this matrix exists to prevent.
    expect(canCallTool('WORKER_NPC', 'request_human_screen_assist')).toBe(false);
    expect(canCallTool('SENTINEL', 'request_human_screen_assist')).toBe(false);
  });

  it('lets the roles that own the relationship take the screen', () => {
    for (const role of ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'] as const) {
      expect(canCallTool(role, 'request_human_screen_assist'), role).toBe(true);
    }
  });

  it('keeps the owner personal list away from a worker', () => {
    expect(canCallTool('WORKER_NPC', 'upsert_life_concierge_item')).toBe(false);
    expect(canCallTool('MAYOR', 'upsert_life_concierge_item')).toBe(true);
    expect(canCallTool('CURATOR', 'upsert_life_concierge_item')).toBe(true);
  });

  it('still lets a worker park on an async job and save an artifact', () => {
    expect(canCallTool('WORKER_NPC', 'register_async_job')).toBe(true);
    expect(canCallTool('WORKER_NPC', 'save_depot_artifact')).toBe(true);
  });
});

describe('the skill hunter', () => {
  it('cannot dispatch work or rewrite the horizon', () => {
    // It was in the old blanket MANAGEMENT_ROLES set, which granted both.
    expect(canCallTool('SKILL_HUNTER', 'dispatch_task')).toBe(false);
    expect(canCallTool('SKILL_HUNTER', 'update_strategic_horizon')).toBe(false);
    expect(canCallTool('SKILL_HUNTER', 'spawn_tidal_clones')).toBe(false);
    expect(canCallTool('SKILL_HUNTER', 'update_town_config')).toBe(false);
  });

  it('can still read the archive and keep its own memory', () => {
    expect(canCallTool('SKILL_HUNTER', 'browse_archive_tree')).toBe(true);
    expect(canCallTool('SKILL_HUNTER', 'core_memory_append')).toBe(true);
  });
});

describe('the inspectorate', () => {
  it('can inspect but not dispatch', () => {
    expect(canCallTool('AUDITOR_MECHANIC', 'inspect_workspace_diff')).toBe(true);
    expect(canCallTool('AUDITOR_MECHANIC', 'inspect_terminal_tail')).toBe(true);
    expect(canCallTool('AUDITOR_MECHANIC', 'dispatch_task')).toBe(false);
  });

  it('can approve, because that is what an auditor is for', () => {
    expect(canCallTool('AUDITOR_MECHANIC', 'approve_or_reject_task')).toBe(true);
  });
});

describe('the only-mayor tool', () => {
  it('stays with the mayor alone', () => {
    for (const role of ALL_ROLES) {
      expect(canCallTool(role, 'update_town_config'), role).toBe(role === 'MAYOR');
    }
  });
});

describe('the universal tools', () => {
  it('are open to everyone, including the sentinel', () => {
    for (const tool of UNIVERSAL_TOOLS) {
      for (const role of ALL_ROLES) {
        expect(canCallTool(role, tool), `${role} ${tool}`).toBe(true);
      }
    }
  });
});

describe('the full matrix, cell by cell', () => {
  /** The expectation table, written out so a change has to be deliberate. */
  const EXPECTED: Record<string, readonly AgentRole[]> = {
    approve_or_reject_task: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER', 'AUDITOR_MECHANIC'],
    cancel_agent_schedule: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
    create_agent_schedule: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
    dispatch_task: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
    grant_reserve_quota: ['MAYOR', 'MINISTRY_DIRECTOR'],
    open_war_room: ['MAYOR', 'MINISTRY_DIRECTOR', 'NEXUS_CONDUCTOR'],
    spawn_tidal_clones: ['MAYOR', 'MINISTRY_DIRECTOR'],
    update_agent_schedule: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
    update_strategic_horizon: ['MAYOR', 'MINISTRY_DIRECTOR'],
    update_town_config: ['MAYOR'],
  };

  it('matches the written table for every role', () => {
    for (const [tool, allowed] of Object.entries(EXPECTED)) {
      for (const role of ALL_ROLES) {
        expect(canCallTool(role, tool), `${role} -> ${tool}`).toBe(allowed.includes(role));
      }
    }
  });
});

/** A pool that answers the single query `requireLiveAssignee` makes. */
function poolFor(row: { archived_at: string | null; role: AgentRole } | null) {
  return {
    query: async () => ({ rows: row === null ? [] : [row], rowCount: row === null ? 0 : 1 }),
  } as never;
}

describe('who may be assigned an ACTION task', () => {
  it('accepts a live worker', async () => {
    const check = await requireLiveAssignee(
      poolFor({ archived_at: null, role: 'WORKER_NPC' }),
      'worker-1',
    );
    expect(check.ok).toBe(true);
  });

  it('refuses the mayor, who coordinates rather than occupying a slot', async () => {
    // The first pass allowed this on the reasoning that the mayor executes direct orders. The
    // exec order rejects it and the live table agrees: three tasks were assigned to `mayor`,
    // and the historical 6e334974 / 0183d470 both ended FAILED_ESCALATED.
    const check = await requireLiveAssignee(poolFor({ archived_at: null, role: 'MAYOR' }), 'mayor');
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.content).toContain('MAYOR');
    expect(check.content).toContain('WORKER_NPC');
  });

  it('refuses the sentinel, which is what the live table showed', async () => {
    const check = await requireLiveAssignee(
      poolFor({ archived_at: null, role: 'SENTINEL' }),
      'sentinel',
    );
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.content).toContain('SENTINEL');
    expect(check.content).toContain('WORKER_NPC');
  });

  it('refuses a zone manager, which produced twenty escalated tasks', async () => {
    const check = await requireLiveAssignee(
      poolFor({ archived_at: null, role: 'ZONE_MANAGER' }),
      'foundry-architect',
    );
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.content).toContain('ZONE_MANAGER');
  });

  it('refuses every non-executing role', async () => {
    for (const role of ['SENTINEL', 'ZONE_MANAGER', 'CURATOR', 'SKILL_HUNTER', 'NEXUS_CONDUCTOR', 'AUDITOR_MECHANIC', 'MINISTRY_DIRECTOR'] as const) {
      const check = await requireLiveAssignee(poolFor({ archived_at: null, role }), 'x');
      expect(check.ok, role).toBe(false);
    }
  });

  it('still refuses an archived worker, for the original reason', async () => {
    const check = await requireLiveAssignee(
      poolFor({ archived_at: '2026-12-11T10:35:00Z', role: 'WORKER_NPC' }),
      'worker-1__clone_a4964974',
    );
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.content).toContain('retired');
  });

  it('still refuses an agent that does not exist', async () => {
    const check = await requireLiveAssignee(poolFor(null), 'ghost');
    expect(check.ok).toBe(false);
  });
});
