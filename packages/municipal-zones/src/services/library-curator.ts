import { estimateTokens } from '@ai-town/memory-engine';
import type { PlaybookSanitizer } from '@ai-town/vault-security';
import type { Pool } from 'pg';

export interface ExperiencePlaybookRecord {
  readonly playbookId: string;
  readonly scopeZoneId: string;
  readonly whenScenario: string;
  readonly pitfallWarning: string;
  readonly provenSolution: string;
  readonly confidenceScore: number;
  readonly isPinnedIronLaw: boolean;
  readonly appliedCount: number;
  readonly successCount: number;
  readonly status: string;
  readonly sourceTaskIds: readonly string[];
  readonly updatedAt: Date;
}

export interface IngestExperienceCandidateInput {
  readonly scopeZoneId: string;
  readonly whenScenario: string;
  readonly pitfallWarning: string;
  readonly provenSolution: string;
  readonly confidenceScore?: number;
  readonly isPinnedIronLaw?: boolean;
  readonly sourceTaskIds?: readonly string[];
  readonly forceActiveAfterSanitize?: boolean;
}

export interface IngestExperienceResult {
  readonly playbook: ExperiencePlaybookRecord;
  readonly safe: boolean;
  readonly flags: readonly string[];
  readonly totalTokens: number;
}

const MAX_PLAYBOOK_CARD_TOKENS = 180;

function mapPlaybookRow(row: Record<string, unknown>): ExperiencePlaybookRecord {
  return {
    playbookId: String(row['playbook_id']),
    scopeZoneId: String(row['scope_zone_id']),
    whenScenario: String(row['when_scenario']),
    pitfallWarning: String(row['pitfall_warning']),
    provenSolution: String(row['proven_solution']),
    confidenceScore: Number(row['confidence_score']),
    isPinnedIronLaw: Boolean(row['is_pinned_iron_law']),
    appliedCount: Number(row['applied_count']),
    successCount: Number(row['success_count']),
    status: String(row['status']),
    sourceTaskIds: ((row['source_task_ids'] as string[] | null) ?? []).map(String),
    updatedAt: new Date(String(row['updated_at'])),
  };
}

function clampFieldToTokens(text: string, maxTokens: number): string {
  let out = text.trim();
  while (out.length > 0 && estimateTokens(out) > maxTokens) {
    out = out.slice(0, Math.max(1, Math.floor(out.length * 0.8))).trim();
  }
  return out;
}

/**
 * Sanitize an experience candidate through `PlaybookSanitizer`, enforce the 180-token card cap,
 * and persist it into `experience_playbooks`.
 *
 * Optional ports:
 *   * `scrubber` — strips credential fragments before the card is stored. Only
 *     the sanitizer used to run, and its rules cover injection beacons, not
 *     `sk-…` / DSN strings, so a key could land in the table verbatim.
 *   * `embed` — writes `embedding` / `embedding_dim`, without which the vector
 *     branch of retrieval has no candidates at all.
 *   * `initialConfidence` — the spec's 0.70 factory value, configurable.
 */
export async function ingestExperienceCandidate(
  pool: Pool,
  sanitizer: PlaybookSanitizer,
  input: IngestExperienceCandidateInput,
  ports: {
    scrubber?: { scrub(text: string): string };
    embed?: (text: string) => Promise<number[] | null>;
    initialConfidence?: number;
  } = {},
): Promise<IngestExperienceResult> {
  const scrub = (text: string): string => (ports.scrubber ? ports.scrubber.scrub(text) : text);

  const sWhen = sanitizer.sanitize(scrub(input.whenScenario));
  const sWarn = sanitizer.sanitize(scrub(input.pitfallWarning));
  const sSol = sanitizer.sanitize(scrub(input.provenSolution));

  const flags = Array.from(new Set([...sWhen.flags, ...sWarn.flags, ...sSol.flags]));
  const safe = flags.length === 0;

  let whenText = sWhen.sanitizedText.trim();
  let warnText = sWarn.sanitizedText.trim();
  let solText = sSol.sanitizedText.trim();

  if (estimateTokens(`${whenText}\n${warnText}\n${solText}`) > MAX_PLAYBOOK_CARD_TOKENS) {
    whenText = clampFieldToTokens(whenText, 60);
    warnText = clampFieldToTokens(warnText, 60);
    solText = clampFieldToTokens(solText, 60);
  }

  const totalTokens = estimateTokens(`${whenText}\n${warnText}\n${solText}`);
  const status = safe || input.forceActiveAfterSanitize ? 'ACTIVE' : 'NEEDS_REVIEW';
  const confidence = input.confidenceScore ?? ports.initialConfidence ?? 0.7;

  const vector = ports.embed
    ? await ports.embed(`${whenText}\n${warnText}`).catch(() => null)
    : null;

  const res = await pool.query<Record<string, unknown>>(
    `INSERT INTO experience_playbooks
       (scope_zone_id, when_scenario, pitfall_warning, proven_solution, confidence_score, is_pinned_iron_law, status, source_task_ids, embedding, embedding_dim)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9::vector, $10)
     RETURNING *`,
    [
      input.scopeZoneId,
      whenText,
      warnText,
      solText,
      confidence,
      input.isPinnedIronLaw ?? false,
      status,
      [...(input.sourceTaskIds ?? [])],
      vector ? JSON.stringify(vector) : null,
      vector ? vector.length : null,
    ],
  );

  return {
    playbook: mapPlaybookRow(res.rows[0]!),
    safe,
    flags,
    totalTokens,
  };
}

/** Spec §3.4 scoring constants, gathered so the update statement reads plainly. */
const SCORE_GAIN = 0.05;
const SCORE_LOSS = 0.2;
const SCORE_RETIRE_BELOW = 0.45;
const RETIRED_STATUS = 'NEEDS_REVIEW';

/**
 * Apply one piece of field feedback to a playbook's score (spec §3.4).
 *
 * The spec fixes the arithmetic and the retire threshold: a card that helped
 * gains `+0.05`, one that was applied and then failed loses `0.20`, and a card
 * below `0.45` moves to `NEEDS_REVIEW` so a curator re-examines it rather than
 * letting it keep steering tasks. Pinned iron laws are exempt — the owner marked
 * those as not-for-decay.
 *
 * `success` separates "the tip worked" from "we applied it and it did not",
 * which are different signals: only the second is evidence the card is wrong.
 * Both bump `applied_count`, so "applied but never reported" stays visible.
 */
export async function recordPlaybookOutcome(
  pool: Pool,
  playbookId: string,
  success: boolean,
): Promise<{ confidence: number; status: string } | null> {
  const delta = success ? SCORE_GAIN : -SCORE_LOSS;
  const res = await pool.query(
    'UPDATE experience_playbooks SET applied_count = applied_count + 1, success_count = success_count + $2::int, confidence_score = LEAST(1.000, GREATEST(0.000, confidence_score + $3::numeric)), status = CASE WHEN is_pinned_iron_law THEN status WHEN LEAST(1.000, GREATEST(0.000, confidence_score + $3::numeric)) < $4::numeric THEN $5 ELSE status END, updated_at = NOW() WHERE playbook_id = $1 RETURNING confidence_score, status',
    [playbookId, success ? 1 : 0, delta, SCORE_RETIRE_BELOW, RETIRED_STATUS],
  );
  const row = res.rows[0] as { confidence_score?: unknown; status?: unknown } | undefined;
  if (!row) return null;
  return { confidence: Number(row.confidence_score), status: String(row.status) };
}

/**
 * Select top-K (default 6) ACTIVE experience playbooks for pre-task injection,
 * prioritizing pinned iron laws, exact zone scope, trigram relevance, and confidence score.
 */
export async function selectPreTaskPlaybooks(
  pool: Pool,
  scopeZoneId: string,
  queryText: string,
  topK = 6,
): Promise<ExperiencePlaybookRecord[]> {
  const limit = Math.max(1, Math.min(20, topK));
  const res = await pool.query<Record<string, unknown>>(
    `SELECT *,
            similarity(when_scenario || ' ' || pitfall_warning || ' ' || proven_solution, $2) AS trgm_score
     FROM experience_playbooks
     WHERE status = 'ACTIVE'
       AND (scope_zone_id = $1 OR scope_zone_id = 'global' OR scope_zone_id LIKE 'adapter:%')
     ORDER BY is_pinned_iron_law DESC,
              (CASE WHEN scope_zone_id = $1 THEN 1 ELSE 0 END) DESC,
              trgm_score DESC,
              confidence_score DESC,
              updated_at DESC
     LIMIT $3`,
    [scopeZoneId, queryText, limit],
  );

  return res.rows.map(mapPlaybookRow);
}
