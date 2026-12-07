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
 */
export async function ingestExperienceCandidate(
  pool: Pool,
  sanitizer: PlaybookSanitizer,
  input: IngestExperienceCandidateInput,
): Promise<IngestExperienceResult> {
  const sWhen = sanitizer.sanitize(input.whenScenario);
  const sWarn = sanitizer.sanitize(input.pitfallWarning);
  const sSol = sanitizer.sanitize(input.provenSolution);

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
  const confidence = input.confidenceScore ?? 0.7;

  const res = await pool.query<Record<string, unknown>>(
    `INSERT INTO experience_playbooks
       (scope_zone_id, when_scenario, pitfall_warning, proven_solution, confidence_score, is_pinned_iron_law, status, source_task_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[])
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
    ],
  );

  return {
    playbook: mapPlaybookRow(res.rows[0]!),
    safe,
    flags,
    totalTokens,
  };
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
