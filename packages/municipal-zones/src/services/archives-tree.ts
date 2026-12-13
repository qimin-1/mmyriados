import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';

export interface ArchiveEventRecord {
  readonly eventId: number;
  readonly eventCategory: string;
  readonly sourceId: string;
  readonly taskId: string | null;
  readonly isUntrustedExt: boolean;
  readonly summaryText: string;
  readonly payload: Record<string, unknown>;
  readonly occurredAt: Date;
}

export interface ArchiveDossierNode {
  readonly dossierId: string;
  readonly parentDossierId: string | null;
  readonly hierarchyPath: string;
  readonly levelDepth: number;
  readonly dossierType: string;
  readonly subjectRefId: string | null;
  readonly title: string;
  readonly executiveSummary: string;
  readonly linkedEventIds: readonly number[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AppendArchiveEventInput {
  readonly eventCategory: string;
  readonly sourceId: string;
  readonly taskId?: string | null;
  readonly isUntrustedExt?: boolean;
  readonly summaryText: string;
  readonly payload?: Record<string, unknown>;
  readonly ministryKey?: string;
  readonly ministryTitle?: string;
  readonly zoneId?: string;
  readonly zoneTitle?: string;
  readonly subjectRefId?: string;
  readonly subjectTitle?: string;
  readonly dossierTitle?: string;
}

export interface BrowseArchiveTreeResult {
  readonly currentNode: ArchiveDossierNode | null;
  readonly children: readonly ArchiveDossierNode[];
  readonly linkedEvents: readonly ArchiveEventRecord[];
}

function mapDossierRow(row: Record<string, unknown>): ArchiveDossierNode {
  const rawLinked = (row['linked_event_ids'] as Array<string | number> | null) ?? [];
  return {
    dossierId: String(row['dossier_id']),
    parentDossierId: row['parent_dossier_id'] ? String(row['parent_dossier_id']) : null,
    hierarchyPath: String(row['hierarchy_path']),
    levelDepth: Number(row['level_depth']),
    dossierType: String(row['dossier_type']),
    subjectRefId: row['subject_ref_id'] ? String(row['subject_ref_id']) : null,
    title: String(row['title']),
    executiveSummary: String(row['executive_summary']),
    linkedEventIds: rawLinked.map((id) => Number(id)),
    createdAt: new Date(String(row['created_at'])),
    updatedAt: new Date(String(row['updated_at'])),
  };
}

function mapEventRow(row: Record<string, unknown>): ArchiveEventRecord {
  return {
    eventId: Number(row['event_id']),
    eventCategory: String(row['event_category']),
    sourceId: String(row['source_id']),
    taskId: row['task_id'] ? String(row['task_id']) : null,
    isUntrustedExt: Boolean(row['is_untrusted_ext']),
    summaryText: String(row['summary_text']),
    payload: (row['payload_json'] as Record<string, unknown>) ?? {},
    occurredAt: new Date(String(row['occurred_at'])),
  };
}

async function ensureDossierNode(
  client: PoolClient,
  params: {
    parentDossierId: string | null;
    hierarchyPath: string;
    levelDepth: number;
    dossierType: string;
    subjectRefId: string | null;
    title: string;
    executiveSummary: string;
    appendEventId?: number;
  },
): Promise<ArchiveDossierNode> {
  const existing = await client.query<Record<string, unknown>>(
    `SELECT * FROM archive_dossier_nodes WHERE hierarchy_path = $1 LIMIT 1`,
    [params.hierarchyPath],
  );

  if (existing.rows[0]) {
    if (params.appendEventId !== undefined) {
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE archive_dossier_nodes
         SET linked_event_ids = CASE
               WHEN $2::bigint = ANY(linked_event_ids) THEN linked_event_ids
               ELSE array_append(linked_event_ids, $2::bigint)
             END,
             executive_summary = $3,
             updated_at = NOW()
         WHERE dossier_id = $1
         RETURNING *`,
        [existing.rows[0]['dossier_id'], params.appendEventId, params.executiveSummary],
      );
      return mapDossierRow(updated.rows[0]!);
    }
    return mapDossierRow(existing.rows[0]);
  }

  /*
   * ON CONFLICT, not a plain INSERT.
   *
   * The lookup above is a read-then-write: two workers settling at the same moment
   * both saw no row and both inserted, which produced duplicate nodes for one
   * hierarchy path (the unique index added in migration 0004 now backs this clause).
   * The conflict target repeats the partial index predicate.
   */
  const inserted = await client.query<Record<string, unknown>>(
    `INSERT INTO archive_dossier_nodes
       (parent_dossier_id, hierarchy_path, level_depth, dossier_type, subject_ref_id, title, executive_summary, linked_event_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint[])
     ON CONFLICT (hierarchy_path) WHERE hierarchy_path IS NOT NULL
     DO UPDATE SET
       executive_summary = EXCLUDED.executive_summary,
       title = EXCLUDED.title,
       updated_at = NOW()
     RETURNING *`,
    [
      params.parentDossierId,
      params.hierarchyPath,
      params.levelDepth,
      params.dossierType,
      params.subjectRefId,
      params.title,
      params.executiveSummary,
      params.appendEventId !== undefined ? [params.appendEventId] : [],
    ],
  );
  return mapDossierRow(inserted.rows[0]!);
}

/**
 * Append an immutable record into `archive_events` and link it into the 5-level
 * Chinese dossier tree (`部委总志 -> 区域分志 -> 户籍/年月卷 -> 专项案卷 -> 原始底单页`).
 */
export async function appendArchiveEvent(
  pool: Pool,
  input: AppendArchiveEventInput,
): Promise<{
  event: ArchiveEventRecord;
  leafDossier: ArchiveDossierNode;
  dossierPathIds: readonly string[];
}> {
  return withTransaction(pool, async (client) => {
    const evRes = await client.query<Record<string, unknown>>(
      `INSERT INTO archive_events
         (event_category, source_id, task_id, is_untrusted_ext, summary_text, payload_json)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       RETURNING *`,
      [
        input.eventCategory,
        input.sourceId,
        input.taskId ?? null,
        input.isUntrustedExt ?? false,
        input.summaryText,
        JSON.stringify(input.payload ?? {}),
      ],
    );
    const event = mapEventRow(evRes.rows[0]!);

    const ministryKey = input.ministryKey ?? 'ministry:municipal';
    const zoneKey = input.zoneId ?? input.sourceId;
    const monthTag = event.occurredAt.toISOString().slice(0, 7);
    const subjectKey = input.subjectRefId ?? `${input.sourceId}:${monthTag}`;
    const caseKey = input.eventCategory;

    const l1 = await ensureDossierNode(client, {
      parentDossierId: null,
      hierarchyPath: ministryKey,
      levelDepth: 1,
      dossierType: 'MINISTRY_ANNALS',
      subjectRefId: ministryKey,
      title: input.ministryTitle ?? '市政总署部委总志',
      executiveSummary: '第1级：部委总志根节点',
    });

    const l2 = await ensureDossierNode(client, {
      parentDossierId: l1.dossierId,
      hierarchyPath: `${ministryKey}/${zoneKey}`,
      levelDepth: 2,
      dossierType: 'ZONE_ANNALS',
      subjectRefId: zoneKey,
      title: input.zoneTitle ?? `${zoneKey} 区域分志`,
      executiveSummary: `第2级：${zoneKey} 区域运行分志`,
    });

    const l3 = await ensureDossierNode(client, {
      parentDossierId: l2.dossierId,
      hierarchyPath: `${ministryKey}/${zoneKey}/${subjectKey}`,
      levelDepth: 3,
      dossierType: 'SUBJECT_FOLIO',
      subjectRefId: subjectKey,
      title: input.subjectTitle ?? `户籍年月卷 (${subjectKey})`,
      executiveSummary: `第3级：${subjectKey} 户籍履历与年月卷`,
    });

    const l4 = await ensureDossierNode(client, {
      parentDossierId: l3.dossierId,
      hierarchyPath: `${ministryKey}/${zoneKey}/${subjectKey}/${caseKey}`,
      levelDepth: 4,
      dossierType: 'SPECIAL_DOSSIER',
      subjectRefId: caseKey,
      title: input.dossierTitle ?? `${caseKey} 专项案卷`,
      executiveSummary: `第4级：${caseKey} 专项事件案卷`,
    });

    const l5 = await ensureDossierNode(client, {
      parentDossierId: l4.dossierId,
      hierarchyPath: `${ministryKey}/${zoneKey}/${subjectKey}/${caseKey}/ev-${event.eventId}`,
      levelDepth: 5,
      dossierType: 'ORIGINAL_VOUCHER',
      subjectRefId: String(event.eventId),
      title: `原始底单 #${event.eventId}`,
      executiveSummary: input.summaryText.slice(0, 240),
      appendEventId: event.eventId,
    });

    return {
      event,
      leafDossier: l5,
      dossierPathIds: [l1.dossierId, l2.dossierId, l3.dossierId, l4.dossierId, l5.dossierId],
    };
  });
}

/**
 * Drill down the 5-level dossier tree from root (`parentId` omitted) down to level-5 original events.
 */
export async function browseArchiveTree(
  pool: Pool,
  parentId?: string | null,
): Promise<BrowseArchiveTreeResult> {
  if (!parentId) {
    const roots = await pool.query<Record<string, unknown>>(
      `SELECT * FROM archive_dossier_nodes
       WHERE parent_dossier_id IS NULL
       ORDER BY level_depth ASC, created_at ASC`,
    );
    return {
      currentNode: null,
      children: roots.rows.map(mapDossierRow),
      linkedEvents: [],
    };
  }

  const currentRes = await pool.query<Record<string, unknown>>(
    `SELECT * FROM archive_dossier_nodes WHERE dossier_id = $1`,
    [parentId],
  );
  const currentNode = currentRes.rows[0] ? mapDossierRow(currentRes.rows[0]) : null;

  const childRes = await pool.query<Record<string, unknown>>(
    `SELECT * FROM archive_dossier_nodes
     WHERE parent_dossier_id = $1
     ORDER BY level_depth ASC, created_at DESC`,
    [parentId],
  );

  let linkedEvents: ArchiveEventRecord[] = [];
  if (currentNode && currentNode.linkedEventIds.length > 0) {
    const evRes = await pool.query<Record<string, unknown>>(
      `SELECT * FROM archive_events
       WHERE event_id = ANY($1::bigint[])
       ORDER BY occurred_at DESC, event_id DESC`,
      [currentNode.linkedEventIds],
    );
    linkedEvents = evRes.rows.map(mapEventRow);
  }

  return {
    currentNode,
    children: childRes.rows.map(mapDossierRow),
    linkedEvents,
  };
}
