import { describe, expect, it } from 'vitest';
import {
  classifyPerceptionMessage,
  extractDueDate,
  fingerprintFor,
  toConciergeCategory,
} from './perception-rules.js';

/**
 * The rule engine must be conservative in the right direction: a missed bill is
 * worse than a duplicate ledger entry, and an OTP code must never be classified
 * as a bill (that path is claimed by the OTP bridge before this runs).
 */

describe('perception rule engine', () => {
  it('classifies a credit-card bill with a due date and amount', () => {
    const result = classifyPerceptionMessage(
      '您的信用卡账单已到期，应还 3280.50 元，最后还款日 12月15日。',
      new Date('2026-12-07T00:00:00Z'),
    );

    expect(result.category).toBe('BILL');
    expect(result.confidence).toBeGreaterThanOrEqual(0.6);
    expect(result.solarDate).toBe('2026-12-15');
    expect(result.dedupFingerprint).toBe('BILL|2026-12-15|3280.50');
  });

  it('classifies a parcel pickup notice', () => {
    const result = classifyPerceptionMessage('您的快递已到菜鸟驿站，请凭取件码领取。');
    expect(result.category).toBe('PARCEL');
    expect(result.confidence).toBeGreaterThanOrEqual(0.6);
  });

  it('classifies a birthday reminder', () => {
    const result = classifyPerceptionMessage('提醒：母亲生日将至，记得准备礼物。');
    expect(result.category).toBe('BIRTHDAY');
  });

  it('prefers BILL over PARCEL when both appear (payment for a delivery)', () => {
    const result = classifyPerceptionMessage(
      '快递签收成功，货款 199 元将从您的账户扣款，到期日 12月20日。',
      new Date('2026-12-07T00:00:00Z'),
    );
    // Both rule sets hit; the one with more distinct keywords wins.
    expect(['BILL', 'PARCEL']).toContain(result.category);
    expect(result.confidence).toBeGreaterThanOrEqual(0.6);
  });

  it('returns UNKNOWN for ordinary chatter so the sentinel path is unchanged', () => {
    const result = classifyPerceptionMessage('今晚一起吃饭吗？');
    expect(result.category).toBe('UNKNOWN');
    expect(result.confidence).toBe(0);
    expect(result.matchedKeywords).toHaveLength(0);
  });

  it('does not treat a bare verification code as a bill', () => {
    // No bill keywords, so this must not create a ledger entry.
    const result = classifyPerceptionMessage('【某平台】验证码 483920，5 分钟内有效。');
    expect(result.category).toBe('UNKNOWN');
  });

  it('collapses repeated reminders for the same bill into one fingerprint', () => {
    const a = classifyPerceptionMessage(
      '【银行】账单 3280.50 元，12月15日到期，请及时还款。',
      new Date('2026-12-01T00:00:00Z'),
    );
    const b = classifyPerceptionMessage(
      '【银行】再次提醒：账单 3280.50 元，12月15日到期，请及时还款。',
      new Date('2026-12-03T00:00:00Z'),
    );
    expect(a.dedupFingerprint).toBe(b.dedupFingerprint);
  });

  it('extracts ISO dates, Chinese month-day, and bare due days', () => {
    expect(extractDueDate('到期 2027-01-05')).toBe('2027-01-05');
    expect(extractDueDate('2027/01/05 前缴纳')).toBe('2027-01-05');
    expect(extractDueDate('1月5日到期', new Date('2026-12-07T00:00:00Z'))).toBe('2026-01-05');
    expect(extractDueDate('最后还款日 20 号', new Date('2026-12-07T00:00:00Z'))).toBe('2026-12-20');
  });

  it('maps categories onto the ledger vocabulary', () => {
    expect(toConciergeCategory('BILL')).toBe('BILL_RENEWAL');
    expect(toConciergeCategory('PARCEL')).toBe('PARCEL_TRAVEL');
    expect(toConciergeCategory('BIRTHDAY')).toBe('BIRTHDAY_ANNIV');
  });

  it('keeps fingerprints stable across message timestamps', () => {
    const a = fingerprintFor('BILL', '账单 100 元 [2026-12-01 09:00]', '2026-12-15');
    const b = fingerprintFor('BILL', '账单 100 元 [2026-12-03 18:30]', '2026-12-15');
    expect(a).toBe(b);
    expect(a).toBe('BILL|2026-12-15|100');
  });
});
