/**
 * Perception rule engine: zero-token local classification (spec 7.1).
 *
 * The perception zone is required to filter device traffic locally before any
 * model is involved — "本地规则引擎 0 Token 过滤". Before this, an incoming SMS
 * was archived and wrapped as UNTRUSTED_SENSOR_DATA and that was the end of it:
 * a bill reminder or a parcel notice never became a life-ledger entry, so chain
 * 7 ("perception catches bill/birthday/parcel -> dedup-merged into
 * life_concierge_items") had no implementation at all.
 *
 * This module is deliberately deterministic: keyword and pattern matching only,
 * no model call, so a busy SMS inbox costs zero tokens.
 */

export type PerceptionCategory = 'BILL' | 'PARCEL' | 'BIRTHDAY' | 'APPOINTMENT' | 'UNKNOWN';

export interface PerceptionClassification {
  readonly category: PerceptionCategory;
  /** Confidence 0..1; only >= 0.6 is acted upon by the caller. */
  readonly confidence: number;
  /** Stable fingerprint for the dedup unique index. */
  readonly dedupFingerprint: string;
  readonly title: string;
  /** ISO date (YYYY-MM-DD) when a due date could be extracted. */
  readonly solarDate?: string;
  readonly matchedKeywords: readonly string[];
}

interface Rule {
  readonly category: PerceptionCategory;
  readonly keywords: readonly string[];
}

/**
 * Keywords are Chinese plus common English because the owner's devices send
 * both, and a missed bill is worse than a false positive (the ledger entry is
 * reversible; a missed payment is not).
 */
const RULES: readonly Rule[] = [
  {
    category: 'BILL',
    keywords: [
      '账单',
      '应还',
      '还款',
      '缴费',
      '欠费',
      '扣款',
      '到期',
      '信用卡',
      '花呗',
      '水费',
      '电费',
      '燃气',
      '话费',
      'bill',
      'payment due',
      'invoice',
    ],
  },
  {
    category: 'PARCEL',
    keywords: [
      '快递',
      '包裹',
      '取件',
      '驿站',
      '派送',
      '签收',
      '物流',
      '已到',
      'parcel',
      'package',
      'delivery',
    ],
  },
  {
    category: 'BIRTHDAY',
    keywords: ['生日', '寿辰', '周年', 'birthday', 'anniversary'],
  },
  {
    category: 'APPOINTMENT',
    keywords: ['预约', '挂号', '就诊', '体检', 'appointment', 'booking', 'reservation'],
  },
];

/** Date patterns seen in Chinese bill/parcel SMS. */
const FULL_DATE = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})/;
const MONTH_DAY = /(\d{1,2})月(\d{1,2})[日号]/;
const DUE_DAY = /(?:到期日?|截止日?|最后还款日?|最晚)[^\d]{0,6}(\d{1,2})(?:[日号])?/;
const AMOUNT = /(\d+(?:\.\d{1,2})?)\s*(?:元|块|RMB|CNY)/;

/** Extracts a YYYY-MM-DD due date, or undefined when none is present. */
export function extractDueDate(text: string, now: Date = new Date()): string | undefined {
  const full = text.match(FULL_DATE);
  if (full) {
    const y = full[1]!;
    return `${y}-${full[2]!.padStart(2, '0')}-${full[3]!.padStart(2, '0')}`;
  }

  const monthDay = text.match(MONTH_DAY);
  if (monthDay) {
    return `${now.getUTCFullYear()}-${monthDay[1]!.padStart(2, '0')}-${monthDay[2]!.padStart(2, '0')}`;
  }

  const dayOnly = text.match(DUE_DAY);
  if (dayOnly) {
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    return `${now.getUTCFullYear()}-${month}-${dayOnly[1]!.padStart(2, '0')}`;
  }

  return undefined;
}

/**
 * Fingerprint for the dedup index.
 *
 * Deliberately coarse: the same bill arriving repeatedly (weekly reminders) must
 * collapse into one ledger entry, so the fingerprint is category + due date +
 * the amount when one is present — never the full message text, which contains
 * a changing timestamp in almost every provider template.
 */
export function fingerprintFor(
  category: PerceptionCategory,
  text: string,
  dueDate?: string,
): string {
  const amount = text.match(AMOUNT);
  const amountKey = amount ? amount[1]! : 'noamount';
  return `${category}|${dueDate ?? 'nodate'}|${amountKey}`;
}

/**
 * Classify one device message.
 *
 * Returns UNKNOWN with confidence 0 when nothing matches, so the caller can fall
 * back to the sentinel path without special-casing.
 */
export function classifyPerceptionMessage(
  text: string,
  now: Date = new Date(),
): PerceptionClassification {
  const lower = text.toLowerCase();
  const hits: Array<{ category: PerceptionCategory; matched: string[] }> = [];

  for (const rule of RULES) {
    const matched = rule.keywords.filter((kw) => lower.includes(kw.toLowerCase()));
    if (matched.length > 0) {
      hits.push({ category: rule.category, matched });
    }
  }

  if (hits.length === 0) {
    return {
      category: 'UNKNOWN',
      confidence: 0,
      dedupFingerprint: fingerprintFor('UNKNOWN', text),
      title: text.slice(0, 60),
      matchedKeywords: [],
    };
  }

  // Most keyword hits wins; ties keep rule order so BILL beats PARCEL (a
  // message mentioning both is almost always a payment for a delivery).
  hits.sort((a, b) => b.matched.length - a.matched.length);
  const winner = hits[0]!;
  const solarDate = extractDueDate(text, now);

  // Confidence: more distinct keyword hits and a parseable date both raise it.
  const keywordScore = Math.min(1, winner.matched.length / 2);
  const dateScore = solarDate ? 0.3 : 0;
  const confidence = Math.min(1, 0.4 + keywordScore * 0.3 + dateScore);

  return {
    category: winner.category,
    confidence,
    dedupFingerprint: fingerprintFor(winner.category, text, solarDate),
    title: text.trim().slice(0, 120),
    ...(solarDate ? { solarDate } : {}),
    matchedKeywords: winner.matched,
  };
}

/** Maps a perception category onto the life-ledger category vocabulary. */
export function toConciergeCategory(category: PerceptionCategory): string {
  switch (category) {
    case 'BILL':
      return 'BILL_RENEWAL';
    case 'PARCEL':
      return 'PARCEL_TRAVEL';
    case 'BIRTHDAY':
      return 'BIRTHDAY_ANNIV';
    case 'APPOINTMENT':
      return 'HEALTH_NOTE';
    default:
      return 'HEALTH_NOTE';
  }
}
