/**
 * A well-formed campaign id that names nothing is not a campaign.
 *
 * Measured live on task 48bcf58f: the model wrote to the blackboard, the insert
 * died on `campaign_blackboards_campaign_id_fkey`, it tried another key, and the
 * 8-step ceiling ended the run with nothing done. The healing ladder retried three
 * times and the checkpoint reached 21 turns with `tokens_consumed` still 0.
 *
 * Two things had to be true for that to happen, and both are pinned here:
 *
 *   * the write path let the database reject the row instead of answering with a
 *     usable error, so the model kept guessing;
 *   * the read path returned `[]` for an unknown campaign, which reads as "the
 *     board is empty" rather than "that campaign does not exist".
 */
import { describe, expect, it, vi } from 'vitest';

import { handleZonedTool } from './municipal-tool-zoned.js';

const EXISTING = '6a2a204d-d193-41d8-8b3a-7b7d181bc570';
const FAKE = '11111111-2222-3333-4444-555555555555';

/** A pool that knows exactly one campaign and records every statement. */
function poolKnowingOne() {
  const statements: string[] = [];
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      statements.push(sql);
      if (sql.includes('FROM campaigns WHERE campaign_id')) {
        return params[0] === EXISTING
          ? { rows: [{ exists: 1 }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM campaigns')) {
        return { rows: [{ campaign_id: EXISTING, title: '圆桌法令 · 实测' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  };
  return { pool, statements };
}

const AGENT = { agentId: 'mayor', role: 'MAYOR' } as never;

describe('the campaign blackboard', () => {
  it('refuses a write to a campaign that does not exist, and names the real ones', async () => {
    const { pool, statements } = poolKnowingOne();

    const out = await handleZonedTool(
      { pool } as never,
      'write_campaign_blackboard',
      { campaignId: FAKE, entryKey: 'checkpoint', content: { note: 'x' } },
      AGENT,
    );

    expect(out.productive).toBe(false);
    // The message has to be usable by the next hop: it names a real id.
    expect(out.content).toContain('does not exist');
    expect(out.content).toContain(EXISTING);
    // Nothing reached the insert that used to fail on the foreign key.
    expect(statements.some((s) => s.includes('INSERT INTO campaign_blackboards'))).toBe(false);
  });

  it('says the campaign is missing instead of reporting an empty board', async () => {
    const { pool } = poolKnowingOne();

    const out = await handleZonedTool(
      { pool } as never,
      'read_campaign_blackboard',
      { campaignId: FAKE },
      AGENT,
    );

    // `[]` here would read as "nothing written yet" and invite another attempt.
    expect(out.content).not.toBe('[]');
    expect(out.content).toContain('does not exist');
  });

  it('still writes when the campaign is real', async () => {
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM campaigns WHERE campaign_id')) {
          return params[0] === EXISTING
            ? { rows: [{ exists: 1 }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (sql.includes('INSERT INTO campaign_blackboards') || sql.includes('version_num')) {
          return { rows: [{ version_num: 1, author_agent_id: 'mayor' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };

    const out = await handleZonedTool(
      { pool } as never,
      'write_campaign_blackboard',
      { campaignId: EXISTING, entryKey: 'checkpoint', content: { note: 'x' } },
      AGENT,
    );

    expect(out.productive).toBe(true);
  });
});
