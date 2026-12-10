/**
 * Persistence for the foundry's publish step.
 *
 * Every statement is a short single-line literal with positional placeholders.
 * The zone upsert is expressed as UPDATE-then-INSERT rather than one long
 * ON CONFLICT statement: the two-step form is easier to read, returns whether the
 * row was new, and keeps each statement small.
 */
import type { Pool } from 'pg';

export interface OccupiedRow {
  readonly zoneId: string;
  readonly x: number;
  readonly z: number;
}

export interface ZoneUpsertInput {
  readonly zoneId: string;
  readonly displayName: string;
  readonly category: string;
  readonly adapterType: string;
  readonly lifecycleMode: string;
  readonly runtimeStatus: string;
  readonly maxActionSlots: number;
  readonly gridX: number;
  readonly gridZ: number;
  readonly manifestJson: string;
  readonly uiSchemaJson: string;
}

/** Every occupied grid cell, for collision-free allocation. */
export async function listOccupiedSlots(pool: Pool): Promise<OccupiedRow[]> {
  const res = await pool.query('SELECT zone_id, grid_x, grid_z FROM zones ORDER BY zone_id');
  return res.rows.map((row) => ({
    zoneId: String(row['zone_id']),
    x: Number(row['grid_x']),
    z: Number(row['grid_z']),
  }));
}

/** Moves a zone to a new cell (used when repairing an existing collision). */
export async function relocateZone(
  pool: Pool,
  zoneId: string,
  x: number,
  z: number,
): Promise<void> {
  await pool.query('UPDATE zones SET grid_x = $2, grid_z = $3 WHERE zone_id = $1', [zoneId, x, z]);
}

/** Updates the published zone row; returns false when no row existed. */
async function updateZone(pool: Pool, input: ZoneUpsertInput): Promise<boolean> {
  /*
   * `has_gui_screen` is written alongside the manifest it came from.
   *
   * The column and `manifest_json.has_gui_screen` are two representations of one
   * fact, and the foundry only ever wrote the manifest. Readers that filter on
   * the column (the perception panel's relay-zone selector, screen ports) saw
   * every foundry-built zone as screen-less no matter what its manifest said.
   */
  const res = await pool.query(
    `UPDATE zones
        SET display_name = $2, adapter_type = $3, grid_x = $4, grid_z = $5,
            manifest_json = $6::jsonb, ui_schema_json = $7::jsonb, runtime_status = $8,
            has_gui_screen = COALESCE(($6::jsonb->>'has_gui_screen')::boolean, has_gui_screen)
      WHERE zone_id = $1`,
    [
      input.zoneId,
      input.displayName,
      input.adapterType,
      input.gridX,
      input.gridZ,
      input.manifestJson,
      input.uiSchemaJson,
      input.runtimeStatus,
    ],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Inserts a brand-new zone row. */
async function insertZone(pool: Pool, input: ZoneUpsertInput): Promise<void> {
  await pool.query(
    `INSERT INTO zones
       (zone_id, display_name, category, adapter_type, lifecycle_mode, runtime_status,
        max_action_slots, grid_x, grid_z, manifest_json, ui_schema_json, has_gui_screen)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb,
             COALESCE(($10::jsonb->>'has_gui_screen')::boolean, FALSE))`,
    [
      input.zoneId,
      input.displayName,
      input.category,
      input.adapterType,
      input.lifecycleMode,
      input.runtimeStatus,
      input.maxActionSlots,
      input.gridX,
      input.gridZ,
      input.manifestJson,
      input.uiSchemaJson,
    ],
  );
}

/** Inserts or refreshes the published zone row. */
export async function upsertZone(pool: Pool, input: ZoneUpsertInput): Promise<void> {
  if (await updateZone(pool, input)) return;
  await insertZone(pool, input);
}

/** Registers the zone as a causal node so the graph can reach it. */
export async function registerNexusNode(
  pool: Pool,
  zoneId: string,
  displayName: string,
): Promise<void> {
  await pool.query(
    'INSERT INTO nexus_nodes (node_id, display_name, causal_dimension, node_type, health_state) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (node_id) DO UPDATE SET display_name = EXCLUDED.display_name',
    [zoneId, displayName, 'WORKFLOW', 'ZONE', 'HEALTHY'],
  );
}

/** Links the foundry to the zone it produced. */
export async function linkFoundryEdge(pool: Pool, zoneId: string): Promise<void> {
  // The column is `relation_type` (spec 9, nexus_edges). Writing `edge_kind`
  // failed on every zone the foundry created, and the caller swallowed the
  // error, so a freshly made zone was never connected to the foundry in the
  // causal graph.
  await pool.query(
    'INSERT INTO nexus_edges (upstream_node_id, downstream_node_id, relation_type) VALUES ($1, $2, $3) ON CONFLICT (upstream_node_id, downstream_node_id, relation_type) DO NOTHING',
    ['zone.foundry', zoneId, 'PRODUCES'],
  );
}
