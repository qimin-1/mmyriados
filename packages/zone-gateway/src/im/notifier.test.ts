import { describe, expect, it } from 'vitest';
import { isQuietNow, localMinutes, parseQuietHours } from './quiet-hours.js';
import { ImNotifier } from './notifier.js';
import type { ImChannel, ImMessage } from './types.js';

const TZ = 'Asia/Shanghai';

/** Fixed instants expressed as UTC so the test does not depend on the host clock. */
function shanghai(hour: number, minute: number): Date {
  // Asia/Shanghai is UTC+8 with no DST.
  return new Date(Date.UTC(2026, 11, 7, hour - 8, minute, 0));
}

function recordingChannel(kind: ImChannel['kind'], fail = false) {
  const seen: ImMessage[] = [];
  const channel: ImChannel = {
    kind,
    async send(message) {
      seen.push(message);
      return fail ? { ok: false, detail: 'boom' } : { ok: true };
    },
  };
  return { channel, seen };
}

describe('parseQuietHours', () => {
  it('parses a wrapping window', () => {
    expect(parseQuietHours('23:30-08:00')).toEqual({ startMinutes: 1410, endMinutes: 480 });
  });

  it('parses a same-day window', () => {
    expect(parseQuietHours('01:00-06:00')).toEqual({ startMinutes: 60, endMinutes: 360 });
  });

  it('rejects malformed input instead of guessing', () => {
    expect(parseQuietHours('')).toBeNull();
    expect(parseQuietHours('23:30')).toBeNull();
    expect(parseQuietHours('25:00-08:00')).toBeNull();
    expect(parseQuietHours('08:00-08:00')).toBeNull();
  });
});

describe('localMinutes', () => {
  it('converts an instant into owner-local minutes', () => {
    expect(localMinutes(shanghai(23, 30), TZ)).toBe(23 * 60 + 30);
    expect(localMinutes(shanghai(7, 59), TZ)).toBe(7 * 60 + 59);
  });
});

describe('isQuietNow', () => {
  const window = parseQuietHours('23:30-08:00')!;

  it('is quiet late at night', () => {
    expect(isQuietNow(window, shanghai(23, 45), TZ)).toBe(true);
  });

  it('is quiet before the wake time', () => {
    expect(isQuietNow(window, shanghai(7, 30), TZ)).toBe(true);
  });

  it('is not quiet at the exact boundary start-1 and end', () => {
    expect(isQuietNow(window, shanghai(23, 29), TZ)).toBe(false);
    expect(isQuietNow(window, shanghai(8, 0), TZ)).toBe(false);
  });

  it('is not quiet during the day', () => {
    expect(isQuietNow(window, shanghai(14, 30), TZ)).toBe(false);
  });
});

describe('ImNotifier', () => {
  it('suppresses a normal digest during quiet hours', async () => {
    const { channel, seen } = recordingChannel('FEISHU');
    const notifier = new ImNotifier({
      channels: [channel],
      quietHoursSpec: '23:30-08:00',
      ownerTimezone: TZ,
      now: () => shanghai(2, 0),
    });

    const result = await notifier.sendDigest({ kind: 'EVENING', headline: 'h', lines: [] });
    expect(result.reason).toBe('QUIET_HOURS');
    expect(result.delivered).toBe(0);
    expect(seen).toHaveLength(0);
  });

  it('delivers an approval card during quiet hours (urgent bypass)', async () => {
    const { channel, seen } = recordingChannel('WECOM');
    const notifier = new ImNotifier({
      channels: [channel],
      quietHoursSpec: '23:30-08:00',
      ownerTimezone: TZ,
      now: () => shanghai(2, 0),
    });

    const result = await notifier.sendApprovalCard({
      approvalId: 'a1',
      riskCategory: 'DELETE_OP',
      actionSummary: 'delete zone',
      taskId: 't1',
      zoneId: 'zone.foundry',
      createdAt: shanghai(2, 0).toISOString(),
    });

    expect(result.delivered).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.urgent).toBe(true);
  });

  it('an approval card carries two buttons whose data the callback parser reads', async () => {
    const { channel, seen } = recordingChannel('FEISHU');
    const notifier = new ImNotifier({
      channels: [channel],
      quietHoursSpec: '23:30-08:00',
      ownerTimezone: TZ,
      now: () => shanghai(12, 0),
    });

    await notifier.sendApprovalCard({
      approvalId: 'ap-9',
      riskCategory: 'PAYMENT',
      actionSummary: 'pay invoice',
      taskId: 't1',
      zoneId: 'zone.citadel',
      createdAt: shanghai(12, 0).toISOString(),
    });

    const actions = seen[0]!.actions ?? [];
    expect(actions).toHaveLength(2);
    expect(actions[0]).toMatchObject({ label: '批准', data: 'APPROVE:ap-9', tone: 'approve' });
    expect(actions[1]).toMatchObject({ label: '驳回', data: 'REJECT:ap-9', tone: 'reject' });
    // The body no longer asks the owner to paste a URL: the buttons are the action.
    expect(seen[0]!.body).not.toContain('POST /api/approvals');
  });

  it('reports NO_CHANNELS rather than pretending success', async () => {
    const notifier = new ImNotifier({
      channels: [],
      quietHoursSpec: '23:30-08:00',
      ownerTimezone: TZ,
    });
    const result = await notifier.send({ title: 't', body: 'b', urgent: true });
    expect(result.reason).toBe('NO_CHANNELS');
  });

  it('counts a failing channel as failed and reports the detail', async () => {
    const { channel } = recordingChannel('BARK', true);
    const errors: string[] = [];
    const notifier = new ImNotifier({
      channels: [channel],
      quietHoursSpec: '23:30-08:00',
      ownerTimezone: TZ,
      now: () => shanghai(12, 0),
      onChannelError: (kind, detail) => errors.push(`${kind}:${detail}`),
    });

    const result = await notifier.send({ title: 't', body: 'b', urgent: true });
    expect(result.failed).toBe(1);
    expect(errors[0]).toContain('BARK');
  });
});
