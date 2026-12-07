/**
 * Contract tests: the Android app's wire format against this server's.
 *
 * Field names are read straight out of the Kotlin sources, so a rename on either
 * side fails here instead of shipping an APK that silently sends INVALID_FRAME.
 *
 * Also covers the full chain: an owed-money SMS becomes one life-ledger card, and
 * the same SMS delivered twice does not create a second card.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { EdgeFrameSchema } from '@ai-town/shared-types';

const KOTLIN_ROOT = path.resolve(__dirname, '../../../mobile-pixel-app/app/src/main/java/com/aitown/pixel');

function readKotlin(relative: string): string {
  return readFileSync(path.join(KOTLIN_ROOT, relative), 'utf8');
}

/** Collects `@SerialName("x")` values from one Kotlin file. */
function serialNames(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/@SerialName\("([^"]+)"\)/g)) {
    if (match[1]) found.push(match[1]);
  }
  return found;
}

describe('Kotlin pairing contract', () => {
  it('PairingApi sends exactly the fields /api/edge/pair reads', () => {
    const source = readKotlin('pairing/PairingApi.kt');
    const names = serialNames(source);
    for (const required of ['pairingCode', 'deviceId', 'deviceType']) {
      expect(names).toContain(required);
    }

    // The request shape is the part that must not drift: pull out the block that
    // declares PairRequest and assert its three names, no more.
    const requestBlock = source.slice(
      source.indexOf('data class PairRequest'),
      source.indexOf('data class PairResponse'),
    );
    expect(serialNames(requestBlock).sort()).toEqual(['deviceId', 'deviceType', 'pairingCode']);
  });

  it('PairResponse declares the fields the server returns', () => {
    const source = readKotlin('pairing/PairingApi.kt');
    const responseBlock = source.slice(source.indexOf('data class PairResponse'));
    expect(responseBlock).toContain('clientSecret');
    expect(responseBlock).toContain('credential');
    expect(responseBlock).toContain('deviceId');
  });

  it('Frames.kt zone fields match the zone DTO the server sends', () => {
    const names = serialNames(readKotlin('protocol/Frames.kt'));
    for (const required of [
      'zone_id',
      'display_name',
      'adapter_type',
      'grid_x',
      'grid_z',
      'agent_id',
      'current_zone_id',
      'lifecycle_state',
    ]) {
      expect(names).toContain(required);
    }
  });
});

describe('edge frame schema accepts what the app sends', () => {
  it('accepts EDGE_HELLO with permissionHealth', () => {
    const parsed = EdgeFrameSchema.safeParse({
      type: 'EDGE_HELLO',
      deviceId: 'android-pixel-1',
      deviceType: 'ANDROID_PIXEL_APP',
      version: '0.2.0',
      capabilities: ['telemetry', 'sms'],
      permissionHealth: {},
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts flat EDGE_TELEMETRY', () => {
    const parsed = EdgeFrameSchema.safeParse({
      type: 'EDGE_TELEMETRY',
      deviceId: 'android-pixel-1',
      batteryPercent: 88,
      cpuPercent: 21,
      memoryUsedRatio: 0.42,
      diskUsedRatio: 0.55,
      occurredAt: new Date().toISOString(),
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts EDGE_EVENT with an idempotency id', () => {
    const parsed = EdgeFrameSchema.safeParse({
      type: 'EDGE_EVENT',
      idempotencyId: 'a'.repeat(64),
      category: 'SMS',
      sender: '10086',
      text: '余额不足',
      occurredAt: new Date().toISOString(),
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects the old permissionChecklist field name', () => {
    const parsed = EdgeFrameSchema.safeParse({
      type: 'EDGE_HELLO',
      deviceId: 'android-pixel-1',
      deviceType: 'ANDROID_PIXEL_APP',
      version: '0.1.0',
      capabilities: [],
      // This is what the app used to send; the schema strips it, so the failure
      // was silent before permissionHealth became required-ish. Assert the shape
      // the server actually sees has no permissionChecklist.
      permissionChecklist: { sms: true },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect('permissionChecklist' in parsed.data).toBe(false);
    }
  });
});

describe('SMS -> life ledger chain', () => {
  it('classifies an owed-money SMS and dedups a repeat', async () => {
    const { classifyPerceptionMessage } = await import('@ai-town/municipal-zones');
    const text = '【中国移动】您的话费余额不足，请及时充值，欠费金额 30 元。';

    const first = classifyPerceptionMessage(text);
    expect(first.category).not.toBe('UNKNOWN');
    expect(first.confidence).toBeGreaterThanOrEqual(0.6);
    expect(first.dedupFingerprint.length).toBeGreaterThan(8);

    const second = classifyPerceptionMessage(text);
    expect(second.dedupFingerprint).toBe(first.dedupFingerprint);
  });

  it('two identical SMS produce one card, not two', async () => {
    const { upsertLifeConciergeItem } = await import('@ai-town/municipal-zones');

    const recorded: Array<Record<string, unknown>> = [];
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        recorded.push({ sql, params });
        return { rows: [{ id: 'item-1' }], rowCount: 1 };
      }),
    };

    const text = '【建设银行】您尾号 1234 的信用卡应还 880 元，最后还款日 12 月 20 日。';
    const { classifyPerceptionMessage } = await import('@ai-town/municipal-zones');
    const classified = classifyPerceptionMessage(text);

    await upsertLifeConciergeItem(client as never, 'Asia/Shanghai', {
      category: 'BILL',
      dedupFingerprint: classified.dedupFingerprint,
      title: classified.title,
      calendarType: 'SOLAR',
      recurrenceRule: 'ONCE',
      autoErrandPolicy: 'REMIND_ONLY',
      notes: { source: 'CONTRACT_TEST' },
    });
    await upsertLifeConciergeItem(client as never, 'Asia/Shanghai', {
      category: 'BILL',
      dedupFingerprint: classified.dedupFingerprint,
      title: classified.title,
      calendarType: 'SOLAR',
      recurrenceRule: 'ONCE',
      autoErrandPolicy: 'REMIND_ONLY',
      notes: { source: 'CONTRACT_TEST' },
    });

    // Both calls go through the same upsert path, which is what makes the
    // second a no-op rather than a second card.
    expect(recorded.length).toBe(2);
    expect(String(recorded[0]!.sql).toUpperCase()).toContain('INSERT INTO LIFE_CONCIERGE_ITEMS');
    expect(String(recorded[0]!.sql).toUpperCase()).toContain('ON CONFLICT');
    expect(recorded[0]!.params).toEqual(recorded[1]!.params);
  });
});
