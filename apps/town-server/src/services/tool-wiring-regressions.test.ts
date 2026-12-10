/**
 * Two tools that could never work, found in the live log rather than in the audit.
 *
 * `send_agent_message` inserted into `agent_messages`, a table that is not in the
 * schema — ten refusals on the live database, every one `relation does not exist`, so
 * no agent ever received a message from another. `read_campaign_blackboard` passed
 * `campaignId` straight into a uuid column, so a fragment came back as PostgreSQL's
 * `invalid input syntax for type uuid`, which reads as "the tool is broken".
 */
import { describe, expect, it, vi } from 'vitest';

import { insertAgentMessage } from './tool-repo-memory.js';
import { executeMunicipalTool } from './municipal-tool-executor.js';

interface Call {
  readonly sql: string;
  readonly values?: unknown[];
}

function poolStub() {
  const calls: Call[] = [];
  return {
    calls,
    pool: {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        return { rows: [], rowCount: 1 };
      }),
    } as never,
  };
}

describe('an inter-agent message goes somewhere the recipient reads', () => {
  it('writes to agent_chat_messages under the recipient, not a missing table', async () => {
    const { pool, calls } = poolStub();
    await insertAgentMessage(pool, {
      fromAgentId: 'mayor',
      toAgentId: 'curator',
      content: '把图书馆的 Top-6 卡递给我',
      isUrgent: false,
    });

    expect(calls).toHaveLength(1);
    // The old statement named `agent_messages`, which does not exist.
    expect(calls[0]!.sql).toContain('agent_chat_messages');
    expect(calls[0]!.sql).not.toContain('agent_messages ');
    // Keyed by the recipient: the transcript it will actually be read from.
    expect(calls[0]!.values?.[0]).toBe('curator');
    expect(String(calls[0]!.values?.[2])).toContain('mayor');
  });

  it('marks an urgent note and keeps the body intact', async () => {
    const { pool, calls } = poolStub();
    await insertAgentMessage(pool, {
      fromAgentId: 'sentinel',
      toAgentId: 'mayor',
      content: '感知站异常',
      isUrgent: true,
    });

    const content = String(calls[0]!.values?.[2]);
    expect(content).toContain('紧急');
    expect(content).toContain('感知站异常');
    expect(content).toContain('sentinel');
    // An inter-agent note is context, not an owner directive.
    expect(calls[0]!.values?.[1]).toBe('SIDEBAND');
  });
});

describe('a malformed campaign id is refused in words the model can act on', () => {
  // The guard refuses before any dependency is touched; the executor still needs
  // `scrubber` for its catch path.
  const deps = { scrubber: { scrub: (v: string) => v } } as never;
  const agent = { agentId: 'mayor', role: 'MAYOR', zoneId: 'zone.citadel', taskId: 't1' } as never;

  it('names the problem for a fragment', async () => {
    const result = await executeMunicipalTool(deps, 'read_campaign_blackboard', {
      campaignId: 'd843ded1',
    }, agent);
    expect(result.productive).toBe(false);
    expect(result.content).toContain('full UUID');
    // It must not surface PostgreSQL's syntax error as if the tool were broken.
    expect(result.content).not.toContain('invalid input syntax');
  });

  it('says the id is required when it is absent', async () => {
    const result = await executeMunicipalTool(deps, 'read_campaign_blackboard', {}, agent);
    expect(result.productive).toBe(false);
    expect(result.content).toContain('campaignId is required');
  });

  it('applies the same check on the write path', async () => {
    const result = await executeMunicipalTool(deps, 'write_campaign_blackboard', {
      campaignId: 'abc',
      entryKey: 'k',
      content: 'v',
    }, agent);
    expect(result.productive).toBe(false);
    expect(result.content).toContain('full UUID');
  });

  it('accepts a well-formed id, so the guard is not refusing everything', async () => {
    // Any failure here must come from the missing deps, never from the id check.
    const result = await executeMunicipalTool(deps, 'read_campaign_blackboard', {
      campaignId: '00000000-0000-4000-8000-000000000000',
    }, agent);
    expect(result.content).not.toContain('full UUID');
    expect(result.content).not.toContain('campaignId is required');
  });
});
