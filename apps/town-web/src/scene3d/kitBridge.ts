/**
 * Bridge between the town's zone records and the diorama building kits.
 *
 * `buildings.ts` ships one archetype per region slug it knows; this town's slugs are different
 * (`zone.citadel`, `zone.vault`, `zone-ext-…`), so every zone has to be mapped to a kit
 * explicitly, with a deterministic fallback for the zones the foundry creates at runtime.
 */
import type { TownZone } from '../types/town';
import type { Kit } from './buildings';

/**
 * The eleven municipal zones. Each gets the kit whose silhouette matches what it does, so the
 * town reads at a glance instead of being eleven variations of a box.
 */
const KIT_BY_ZONE: Record<string, Kit> = {
  'zone.citadel': 'citadel',
  'zone.depot': 'hall',
  'zone.vault': 'vault',
  'zone.library': 'library',
  'zone.archives': 'archive',
  'zone.nexus': 'relay',
  'zone.perception': 'observatory',
  'zone.concierge': 'cloister',
  'zone.foundry': 'workshop',
  'zone.skill_hub': 'lab',
  'zone.audit_ops': 'tribunal',
};

/** The foundry's own creations are all workspaces, but they must not look identical. */
const FOUNDRY_KITS: Kit[] = ['factory', 'sandbox', 'replica', 'campus', 'dome', 'tower'];

export function kitForZone(zone: TownZone): Kit {
  const known = KIT_BY_ZONE[zone.zone_id];
  if (known !== undefined) return known;

  let hash = 0;
  for (let i = 0; i < zone.zone_id.length; i += 1) {
    hash = (hash * 31 + zone.zone_id.charCodeAt(i)) >>> 0;
  }
  return FOUNDRY_KITS[hash % FOUNDRY_KITS.length] ?? 'factory';
}

/** Stable per-zone seed, so a building keeps its variation across reloads and re-sorts. */
export function seedForZone(zone: TownZone): number {
  let hash = 2166136261;
  for (let i = 0; i < zone.zone_id.length; i += 1) {
    hash ^= zone.zone_id.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}
