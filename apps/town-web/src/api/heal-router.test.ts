/**
 * F24: the heal button routes to the object it names.
 *
 * Every producer of `healActionId` uses a dotted id. The previous fix understood only
 * `task:`, so every real id was rejected and the button did nothing.
 */
import { describe, expect, it } from 'vitest';

import { dispatchMechanicHeal } from './heal-router';

function recorder() {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const requestJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
    calls.push(init === undefined ? { path } : { path, init });
    return { ok: true } as T;
  };
  return { calls, requestJson };
}

describe('F24 heal routing', () => {
  it('sends task:<uuid> to the task heal route', async () => {
    const { calls, requestJson } = recorder();
    await dispatchMechanicHeal(requestJson, 'task:0b0e3a60-0000-4000-8000-000000000001');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe('/api/tasks/0b0e3a60-0000-4000-8000-000000000001/heal');
    expect(calls[0]!.init?.method).toBe('POST');
  });

  it('rejects an empty task id instead of calling a route with no id', async () => {
    const { calls, requestJson } = recorder();
    await expect(dispatchMechanicHeal(requestJson, 'task:')).rejects.toThrow(/缺少工单号/);
    expect(calls).toHaveLength(0);
  });

  it('routes zone.<id>.restart and .resume to the real zone routes', async () => {
    const { calls, requestJson } = recorder();
    await dispatchMechanicHeal(requestJson, 'zone.zone.foundry.restart');
    await dispatchMechanicHeal(requestJson, 'zone.zone.citadel.resume');
    expect(calls.map((c) => c.path)).toEqual([
      '/api/zones/zone.foundry/restart',
      '/api/zones/zone.citadel/resume',
    ]);
  });

  it('refuses config and wish ids with a diagnostic, creating no work', async () => {
    const { calls, requestJson } = recorder();
    await expect(dispatchMechanicHeal(requestJson, 'config.autonomy_mode')).rejects.toThrow(
      /不是可由系统自愈的对象/,
    );
    await expect(dispatchMechanicHeal(requestJson, 'foundry.wish')).rejects.toThrow(
      /不是可由系统自愈的对象/,
    );
    // The original defect: a heal click became a zone-build wish.
    expect(calls).toHaveLength(0);
  });

  it('refuses unknown shapes rather than guessing an endpoint', async () => {
    const { calls, requestJson } = recorder();
    await expect(dispatchMechanicHeal(requestJson, 'something.else')).rejects.toThrow(
      /无法识别的自愈标识/,
    );
    await expect(dispatchMechanicHeal(requestJson, 'zone.zone.foundry.explode')).rejects.toThrow(
      /无法识别的自愈标识/,
    );
    expect(calls).toHaveLength(0);
  });
});
