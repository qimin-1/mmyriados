import type { MunicipalZonePlugin } from '@ai-town/shared-types';
import { archivesZone } from './zones/archives/index.js';
import { auditOpsZone } from './zones/audit-ops/index.js';
import { citadelZone } from './zones/citadel/index.js';
import { depotZone } from './zones/depot/index.js';
import { foundryZone } from './zones/foundry/index.js';
import { libraryZone } from './zones/library/index.js';
import { nexusZone } from './zones/nexus/index.js';
import { perceptionZone } from './zones/perception/index.js';
import { skillHubZone } from './zones/skill-hub/index.js';
import { vaultZone } from './zones/vault/index.js';

export const MUNICIPAL_ZONES: readonly MunicipalZonePlugin[] = [
  citadelZone,
  depotZone,
  nexusZone,
  perceptionZone,
  archivesZone,
  libraryZone,
  vaultZone,
  auditOpsZone,
  foundryZone,
  skillHubZone,
];

const MUNICIPAL_ZONE_MAP = new Map<string, MunicipalZonePlugin>(
  MUNICIPAL_ZONES.map((zone) => [zone.zoneId, zone]),
);

/**
 * Retrieve a registered municipal zone plugin by its canonical `zoneId` (e.g. `zone.citadel`).
 */
export function getMunicipalZone(zoneId: string): MunicipalZonePlugin | undefined {
  return MUNICIPAL_ZONE_MAP.get(zoneId);
}
