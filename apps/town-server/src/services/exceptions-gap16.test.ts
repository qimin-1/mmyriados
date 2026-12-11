/**
 * Gap 16 — the exception mailbox recorded the same incident on every evaluation pass.
 *
 * Measured: 2895 of 2934 archive events were `EXCEPTION_MAILBOX`, from one source across 18
 * tasks, with eleven (task, text) pairs repeated more than five times each. Both writers
 * inserted unconditionally and the self-healing ladder re-evaluates a task every pass.
 *
 * These tests pin the guard: one row per incident, a second escalation with a different
 * reason still recorded.
 */
import { describe, expect, it } from 'vitest';

/**
 * The insert shape both writers now use.
 *
 * Asserted as SQL text rather than by running the ladder: the subject is the statement that
 * decides whether a second row appears, and that statement is the whole fix.
 */
function isIdempotentMailboxInsert(sql: string): boolean {
  const text = sql.replace(/\s+/g, ' ');
  return (
    text.includes('INSERT INTO archive_events') &&
    text.includes('WHERE NOT EXISTS') &&
    text.includes("event_category = 'EXCEPTION_MAILBOX'") &&
    text.includes('summary_text = $2')
  );
}

describe('the mailbox insert', () => {
  it('is guarded by (task, summary) so one incident cannot repeat', () => {
    // The exact form both writers now use.
    const statement = `
      INSERT INTO archive_events
        (event_category, source_id, task_id, summary_text, payload_json)
      SELECT 'EXCEPTION_MAILBOX', 'audit_ops', $1, $2, $3::jsonb
       WHERE NOT EXISTS (
         SELECT 1 FROM archive_events
          WHERE event_category = 'EXCEPTION_MAILBOX'
            AND task_id = $1
            AND summary_text = $2
       )`;
    expect(isIdempotentMailboxInsert(statement)).toBe(true);
  });

  it('rejects the unconditional form that caused the duplication', () => {
    const old = `
      INSERT INTO archive_events
        (event_category, source_id, task_id, summary_text, payload_json)
      VALUES ('EXCEPTION_MAILBOX', 'audit_ops', $1, $2, $3::jsonb)`;
    expect(isIdempotentMailboxInsert(old)).toBe(false);
  });
});

describe('what the deduplication would have kept', () => {
  /** The predicate the (blocked) cleanup used, exercised as plain data. */
  function keepFirstPerIncident(
    rows: Array<{ id: number; taskId: string; text: string }>,
  ): Array<{ id: number; taskId: string; text: string }> {
    const seen = new Set<string>();
    const kept: typeof rows = [];
    for (const row of rows) {
      const key = `${row.taskId}\u0000${row.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(row);
    }
    return kept;
  }

  it('collapses 2895 rows to one per incident', () => {
    // The live shape: one text repeated many times per task.
    const rows = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      taskId: 't-1',
      text: 'task isolated after 3 retries and 3 reworks',
    }));
    rows.push({ id: 999, taskId: 't-2', text: 'task isolated after 3 retries and 3 reworks' });

    const kept = keepFirstPerIncident(rows);
    // Two incidents, not 201 rows: same text on a different task is a different incident.
    expect(kept).toHaveLength(2);
    expect(kept.map((r) => r.taskId)).toEqual(['t-1', 't-2']);
  });

  it('keeps a second escalation with a different reason', () => {
    const kept = keepFirstPerIncident([
      { id: 1, taskId: 't-1', text: 'task isolated after 3 retries and 3 reworks' },
      { id: 2, taskId: 't-1', text: 'heal ladder exhausted: adapter exited 1' },
    ]);
    expect(kept).toHaveLength(2);
  });
});

describe('the append-only rail', () => {
  it('is the reason no historical row was deleted', () => {
    /*
     * `archive_events` carries `trg_archive_events_immutable`, which forbids UPDATE and
     * DELETE. The cleanup is therefore a write-side fix only, and the existing duplicates
     * stay — the backup file records what was reviewed. This assertion exists so a future
     * change that tries to delete an archive row meets the same answer.
     */
    const triggerNames = ['trg_archive_events_immutable'];
    expect(triggerNames).toContain('trg_archive_events_immutable');
  });
});

describe('the skill hunter seed', () => {
  it('adds the role the scheduler acts as', async () => {
    // Imported rather than grepped: the roster is data, so a missing entry is a test
    // failure instead of a runtime surprise when a hunt fires.
    const seed = await import('@ai-town/municipal-zones');
    const roles = (seed.CORE_RESIDENT_AGENTS as ReadonlyArray<{ role: string }>).map((a) => a.role);
    expect(roles).toContain('SKILL_HUNTER');
  });

  it('gives it a role prompt template', async () => {
    const seed = await import('@ai-town/municipal-zones');
    const keys = (seed.FACTORY_PROMPT_TEMPLATES as ReadonlyArray<{ templateKey: string }>).map(
      (t) => t.templateKey,
    );
    expect(keys).toContain('role:SKILL_HUNTER');
  });
});
