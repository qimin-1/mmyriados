/**
 * The errand ledger's clock: remind before a due date, then roll the date forward.
 *
 * `computeNextDueAt` already understands lunar calendar dates and leap months, but it
 * only ran once, when an item was created. So a yearly birthday produced one
 * reminder the first year and then went silent, and a repeating item kept its
 * original `next_due_at` forever. Nothing watched the column.
 *
 * Three duties, run on the maintenance tick:
 *   1. remind at each of `advance_remind_days` (default 7, 3, 0 days before)
 *   2. when the due moment passes, advance a repeating item to its next occurrence
 *   3. honour `auto_errand_policy` — remind, ask, or dispatch
 *
 * Reminding is idempotent per (item, day-offset): the ticker fires every minute and
 * must not send seven reminders on day 7.
 */
import type { Pool } from 'pg';
import { computeNextDueAt } from '@ai-town/municipal-zones';

export interface ErrandReminderDeps {
  readonly pool: Pool;
  readonly ownerTimezone: string;
  readonly wsHub: {
    publishAlert(kind: string, frame: Record<string, unknown>): void;
    publishVisual(kind: string, frame: Record<string, unknown>): void;
  };
  /** Same notifier the digests use; absent means console + phone only. */
  readonly imNotifier?: {
    sendText?(input: { text: string }): Promise<{ delivered: boolean; reason?: string }>;
  };
  /** Queues a task for an AUTO_DELEGATE item. */
  readonly dispatchErrand?: (input: {
    readonly itemId: string;
    readonly title: string;
    readonly category: string;
  }) => Promise<{ ok: boolean; taskId?: string }>;
  readonly now?: () => Date;
}

export interface ErrandSweepResult {
  readonly reminded: number;
  readonly advanced: number;
  readonly dispatched: number;
}

interface ErrandRow {
  item_id: string;
  category: string;
  title: string;
  calendar_type: string;
  recurrence_rule: string;
  lunar_month: number | null;
  lunar_day: number | null;
  is_leap_month: boolean;
  next_due_at: Date | null;
  advance_remind_days: number[] | null;
  auto_errand_policy: string;
  status: string;
  notes_json: Record<string, unknown> | null;
}

/**
 * Whole calendar days between two instants, by UTC date.
 *
 * Truncating elapsed milliseconds gives 6 for dates exactly seven days apart, because
 * the due time is earlier in the day than "now" — which would silently skip the
 * 7-day reminder. Comparing date parts is what "days before" means to a person.
 */
function daysBetween(from: Date, to: Date): number {
  const fromDay = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const toDay = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  return Math.round((toDay - fromDay) / 86_400_000);
}

/**
 * Sweeps one pass of the ledger.
 *
 * Items are read in one query rather than per-item: the ledger is small and the
 * ticker runs every minute, so a query per row would be wasteful on an idle town.
 */
export async function sweepErrands(deps: ErrandReminderDeps): Promise<ErrandSweepResult> {
  const now = deps.now ? deps.now() : new Date();
  let reminded = 0;
  let advanced = 0;
  let dispatched = 0;

  const res = await deps.pool.query<ErrandRow>(
    `SELECT item_id, category, title, calendar_type, recurrence_rule,
            lunar_month, lunar_day, is_leap_month, next_due_at,
            advance_remind_days, auto_errand_policy, status, notes_json
       FROM life_concierge_items
      WHERE status IN ('UPCOMING', 'REMINDING')
        AND next_due_at IS NOT NULL
      ORDER BY next_due_at ASC
      LIMIT 200`,
  );

  for (const row of res.rows) {
    const due = row.next_due_at ? new Date(row.next_due_at) : null;
    if (!due) continue;

    const daysLeft = daysBetween(now, due);
    const rawOffsets = Array.isArray(row.advance_remind_days) ? row.advance_remind_days : [7, 3, 0];
    // Largest first, so `offsets[0]` is the earliest reminder (7 days before, not 0).
    const offsets = [...rawOffsets].sort((a, b) => b - a);
    const notes = row.notes_json ?? {};
    const sentOffsets = Array.isArray(notes['remindedOffsets'])
      ? (notes['remindedOffsets'] as number[])
      : [];

    /*
     * Remind when today is one of the offsets. `daysLeft` counts down, so "3 days
     * before" is a match when the remaining days equal the offset. Offsets already
     * sent for this occurrence are skipped, which is what makes a per-minute tick
     * safe.
     */
    if (offsets.includes(daysLeft) && !sentOffsets.includes(daysLeft)) {
      /*
       * `notes_json` holds a JSON array; `::int[]` cannot be applied to jsonb.
       *
       * Measured: `ERROR: cannot cast type jsonb to integer[]` for every item that had
       * already been reminded once, so the second reminder was never written and the
       * duplicate-suppression guard could never work. The history is read back through
       * `jsonb_array_elements_text` — the same JSON array this file reads above.
       */
      await deps.pool.query(
        `UPDATE life_concierge_items
            SET notes_json = notes_json || jsonb_build_object(
                  'remindedOffsets',
                  to_jsonb(($2::int[] || COALESCE(
                    ARRAY(SELECT jsonb_array_elements_text(notes_json->'remindedOffsets'))::int[],
                    '{}'
                  )))
                ),
                status = CASE WHEN status = 'UPCOMING' THEN 'REMINDING' ELSE status END,
                updated_at = NOW()
          WHERE item_id = $1`,
        [row.item_id, [daysLeft]],
      );

      const when = daysLeft === 0 ? '今天' : `${String(daysLeft)} 天后`;
      deps.wsHub.publishAlert('ERRAND_REMINDER', {
        itemId: row.item_id,
        category: row.category,
        title: row.title,
        daysLeft,
      });
      await deps.imNotifier
        ?.sendText?.({ text: `【生活代办】${row.title}（${when}到期）` })
        .catch(() => undefined);
      reminded += 1;

      // AUTO_DELEGATE acts on the earliest reminder, not on the due day: the work
      // needs lead time or delegating it at 00:00 is pointless.
      if (row.auto_errand_policy === 'AUTO_DELEGATE' && daysLeft === offsets[0] && deps.dispatchErrand) {
        const outcome = await deps.dispatchErrand({
          itemId: row.item_id,
          title: row.title,
          category: row.category,
        }).catch(() => ({ ok: false as const }));
        if (outcome.ok) {
          dispatched += 1;
          await deps.pool.query(
            `UPDATE life_concierge_items SET linked_task_id = $2, updated_at = NOW() WHERE item_id = $1`,
            [row.item_id, outcome.taskId ?? null],
          );
        }
      }
    }

    /*
     * Past due: advance a repeating item, close a one-off. Recurrence is computed
     * from the current instant, not from the old due date, so a server that was off
     * for a month does not generate a month of back-dated reminders.
     */
    if (due.getTime() <= now.getTime()) {
      if (row.recurrence_rule === 'ONCE') {
        await deps.pool.query(
          `UPDATE life_concierge_items SET status = 'DONE', updated_at = NOW() WHERE item_id = $1`,
          [row.item_id],
        );
        continue;
      }

      const next = computeNextDueAt(
        {
          calendarType: row.calendar_type === 'LUNAR' ? 'LUNAR' : 'SOLAR',
          recurrenceRule: row.recurrence_rule === 'MONTHLY' ? 'MONTHLY' : 'YEARLY',
          ...(row.lunar_month !== null ? { lunarMonth: row.lunar_month } : {}),
          ...(row.lunar_day !== null ? { lunarDay: row.lunar_day } : {}),
          isLeapMonth: Boolean(row.is_leap_month),
          now,
        },
        deps.ownerTimezone,
      );
      await deps.pool.query(
        `UPDATE life_concierge_items
            SET next_due_at = $2,
                status = 'UPCOMING',
                notes_json = notes_json - 'remindedOffsets',
                updated_at = NOW()
          WHERE item_id = $1`,
        [row.item_id, next.toISOString()],
      );
      advanced += 1;
      deps.wsHub.publishVisual('ERRAND_ROLLED_FORWARD', {
        itemId: row.item_id,
        title: row.title,
        nextDueAt: next.toISOString(),
      });
    }
  }

  return { reminded, advanced, dispatched };
}
