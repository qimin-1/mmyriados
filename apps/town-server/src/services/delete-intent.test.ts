/**
 * The deletion gate and the burst breaker both had the same failure shape: the
 * mechanism existed, was correct, and nothing ever reached it. These tests drive
 * the real functions rather than asserting their presence.
 */
import { BurstCircuitBreaker } from '@ai-town/model-router';
import { describe, expect, it, vi } from 'vitest';
import {
  collectDeletionTargets,
  isDestructiveTool,
  parkExternalDelete,
} from './delete-intent.js';

describe('delete intent classification', () => {
  it('treats a destructive tool name as destructive even with no arguments', () => {
    expect(isDestructiveTool('delete_zone_data', {})).toBe(true);
    expect(isDestructiveTool('purge_cache', {})).toBe(true);
  });

  it('treats an explicit destructive argument as destructive', () => {
    expect(isDestructiveTool('manage_files', { removePaths: ['/etc/x'] })).toBe(true);
  });

  it('leaves ordinary readers alone', () => {
    expect(isDestructiveTool('read_file', { path: '/etc/hosts' })).toBe(false);
    expect(isDestructiveTool('list_dir', { target: '.' })).toBe(false);
  });

  it('collects path-shaped arguments and absolute tokens from a command', () => {
    const targets = collectDeletionTargets({
      files: ['a.txt', '/srv/b.txt'],
      command: 'rm -rf /opt/data && echo done',
    });
    expect(targets).toContain('a.txt');
    expect(targets).toContain('/srv/b.txt');
    expect(targets).toContain('/opt/data');
  });
});

describe('parkExternalDelete', () => {
  const base = {
    toolName: 'read_file',
    args: { path: '/etc/hosts' },
    agentId: 'agent-1',
    zoneId: 'zone-1',
    taskId: 'task-1',
    workspace: '/data/zones-workspaces/zone-1/tasks/task-1',
    dataDir: '/data',
    workspacesRoot: '/data/zones-workspaces',
    autonomyMode: 'FULL_OPEN_SANDBOX',
  };

  it('lets a non-destructive call through without consulting the checker', async () => {
    const check = vi.fn();
    await expect(parkExternalDelete({ ...base, deleteBoundaryCheck: check })).resolves.toBeNull();
    expect(check).not.toHaveBeenCalled();
  });

  it('refuses a destructive call when no checker is wired', async () => {
    const verdict = await parkExternalDelete({
      ...base,
      toolName: 'delete_file',
      args: { path: 'a.txt' },
    });
    expect(verdict).toMatch(/no delete-boundary checker/);
  });

  it('parks an external target and reports the approval id', async () => {
    const check = vi.fn().mockResolvedValue({
      allowed: false,
      requiresApproval: true,
      approvalRequestId: 'approval-9',
      reason: 'outside workspace',
    });
    const verdict = await parkExternalDelete({
      ...base,
      toolName: 'delete_file',
      args: { path: '/srv/real-data' },
      deleteBoundaryCheck: check,
    });
    expect(verdict).toContain('approval-9');
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ targetPath: '/srv/real-data', agentId: 'agent-1' }),
    );
  });

  it('probes the data dir when a destructive call names no path at all', async () => {
    const check = vi.fn().mockResolvedValue({ allowed: false, reason: 'platform data' });
    await parkExternalDelete({
      ...base,
      toolName: 'delete_zone',
      args: {},
      deleteBoundaryCheck: check,
    });
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ targetPath: '/data' }));
  });

  it('allows a delete that stays inside the task workspace', async () => {
    const check = vi.fn().mockResolvedValue({ allowed: true, reason: 'inside workspace' });
    const verdict = await parkExternalDelete({
      ...base,
      toolName: 'delete_temp_file',
      args: { path: 'scratch/out.log' },
      deleteBoundaryCheck: check,
    });
    expect(verdict).toBeNull();
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({
        targetPath: '/data/zones-workspaces/zone-1/tasks/task-1/scratch/out.log',
      }),
    );
  });
});

describe('burst circuit breaker', () => {
  it('re-arms once the window drains instead of staying tripped forever', () => {
    const breaker = new BurstCircuitBreaker({ windowMs: 60_000, limitTokens: 100 });
    const t0 = 1_000_000;
    breaker.record(150, t0);
    expect(breaker.isTripped(t0)).toBe(true);
    // Two minutes later the offending spend is outside the window.
    expect(breaker.isTripped(t0 + 120_000)).toBe(false);
  });

  it('clears immediately on owner resume, even mid-window', () => {
    const breaker = new BurstCircuitBreaker({ windowMs: 60_000, limitTokens: 100 });
    const t0 = 2_000_000;
    breaker.record(150, t0);
    expect(breaker.isTripped(t0 + 1_000)).toBe(true);
    breaker.reset();
    expect(breaker.isTripped(t0 + 1_000)).toBe(false);
    expect(breaker.getWindowUsage(t0 + 1_000)).toBe(0);
  });
});