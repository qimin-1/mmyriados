import { describe, expect, it } from 'vitest';
import { assembleAgentContext } from '@ai-town/memory-engine';

/**
 * Guards the wiring added to the task executor: the 6-slot assembler must keep
 * the static prefix byte-stable (slot 1 first, tools sorted) and must put the
 * Top-6 playbooks — iron laws first — into slot 3.
 *
 * These assert on the assembler contract rather than on the executor, because
 * the executor's job is only "load rows, call this, send the slots in order".
 */

const BASE = {
  role: 'ZONE_MANAGER' as const,
  physicalContextLimit: 128_000,
  rolePromptText: 'you are a manager',
  coreMemoryBlocks: [],
  taskObjective: 'do the thing',
};

describe('6-slot context assembly (executor wiring)', () => {
  it('keeps the static prefix first and stable across different objectives', () => {
    const a = assembleAgentContext({ ...BASE, tools: [], taskObjective: 'objective A' });
    const b = assembleAgentContext({ ...BASE, tools: [], taskObjective: 'objective B' });

    // Slot 1 must be identical for both: that is what makes the upstream prefix
    // cache hit. If the objective leaked into slot 1, every task would miss.
    expect(a.systemPromptMessages[0]).toBe(b.systemPromptMessages[0]);
    expect(a.systemPromptMessages[0]).toContain('you are a manager');
  });

  it('sorts core memory blocks so the prefix does not churn', () => {
    const forward = assembleAgentContext({
      ...BASE,
      tools: [],
      coreMemoryBlocks: [
        { agentId: 'a', blockLabel: 'zeta', blockContent: 'z', maxTokens: 100 },
        { agentId: 'a', blockLabel: 'alpha', blockContent: 'a', maxTokens: 100 },
      ],
    });
    const reversed = assembleAgentContext({
      ...BASE,
      tools: [],
      coreMemoryBlocks: [
        { agentId: 'a', blockLabel: 'alpha', blockContent: 'a', maxTokens: 100 },
        { agentId: 'a', blockLabel: 'zeta', blockContent: 'z', maxTokens: 100 },
      ],
    });

    expect(forward.systemPromptMessages[0]).toBe(reversed.systemPromptMessages[0]);
    expect(forward.systemPromptMessages[0]!.indexOf('alpha')).toBeLessThan(
      forward.systemPromptMessages[0]!.indexOf('zeta'),
    );
  });

  it('injects at most six playbooks with iron laws ranked first', () => {
    const playbooks = [
      ...Array.from({ length: 8 }, (_, i) => ({
        playbookId: `p${i}`,
        whenScenario: `scenario ${i}`,
        pitfallWarning: `pitfall ${i}`,
        provenSolution: `solution ${i}`,
        confidenceScore: 0.9 - i * 0.05,
      })),
      {
        playbookId: 'iron',
        whenScenario: 'iron scenario',
        pitfallWarning: 'iron pitfall',
        provenSolution: 'iron solution',
        confidenceScore: 0.5,
        isPinnedIronLaw: true,
      },
    ];

    const assembled = assembleAgentContext({ ...BASE, tools: [], playbooks });
    const joined = assembled.systemPromptMessages.join('\n');

    expect(joined).toContain('iron scenario');
    // Six total, so with the iron law pinned in, only five of the eight remain.
    const cards = joined.match(/- \[p\d+\]|- \[iron\]/g) ?? [];
    expect(cards).toHaveLength(6);
    // The iron law must lead, even though its confidence is the lowest.
    expect(cards[0]).toBe('- [iron]');
  });

  it('still assembles when there is no memory and no playbook yet', () => {
    // A fresh town has empty tables; assignment must not fail on that path.
    const assembled = assembleAgentContext({ ...BASE, tools: [] });
    expect(assembled.systemPromptMessages.length).toBeGreaterThan(0);
    expect(assembled.systemPromptMessages.join('\n')).toContain('do the thing');
  });
});
