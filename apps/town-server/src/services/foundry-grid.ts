/**
 * Deterministic grid allocation for new zones.
 *
 * The south avenue has a fixed set of slots; a zone keeps its slot across
 * redeploys, and a new zone takes the first free one. Overlap is a correctness
 * bug, not a cosmetic one: two buildings at the same coordinates render on top of
 * each other and the 3D scene cannot show which is which.
 */

/** Candidate slots on the south avenue, in fill order. */
const SOUTH_AVENUE_SLOTS: ReadonlyArray<{ x: number; z: number }> = (() => {
  const slots: Array<{ x: number; z: number }> = [];
  for (const z of [-6, -8, -10, -12, -14]) {
    for (const x of [-6, -4, -2, 1, 2, 4, 6]) {
      slots.push({ x, z });
    }
  }
  return slots;
})();

export interface OccupiedSlot {
  readonly zoneId: string;
  readonly x: number;
  readonly z: number;
}

export interface AllocatedSlot {
  readonly x: number;
  readonly z: number;
  /** True when the zone already had this slot and nothing moved. */
  readonly reused: boolean;
}

/** Formats a slot as the key used to detect collisions. */
export function slotKey(x: number, z: number): string {
  return String(x) + ',' + String(z);
}

/**
 * Chooses a slot for `zoneId`.
 *
 * Existing zones keep their slot even if it is "out of order": moving a live
 * building because a new one arrived would be a visible regression.
 */
export function allocateSlot(
  zoneId: string,
  occupied: readonly OccupiedSlot[],
): AllocatedSlot | null {
  const mine = occupied.find((slot) => slot.zoneId === zoneId);
  if (mine) {
    return { x: mine.x, z: mine.z, reused: true };
  }

  const taken = new Set(occupied.map((slot) => slotKey(slot.x, slot.z)));
  for (const candidate of SOUTH_AVENUE_SLOTS) {
    if (!taken.has(slotKey(candidate.x, candidate.z))) {
      return { x: candidate.x, z: candidate.z, reused: false };
    }
  }

  // The avenue is full: refuse rather than stack a building on an occupied cell.
  return null;
}

/** Total number of slots the south avenue offers. */
export function southAvenueCapacity(): number {
  return SOUTH_AVENUE_SLOTS.length;
}

/** Lists collisions in a set of occupied slots; empty means the town is clean. */
export function findCollisions(
  occupied: readonly OccupiedSlot[],
): Array<{ x: number; z: number; zoneIds: readonly string[] }> {
  const bySlot = new Map<string, string[]>();
  for (const slot of occupied) {
    const key = slotKey(slot.x, slot.z);
    const list = bySlot.get(key) ?? [];
    list.push(slot.zoneId);
    bySlot.set(key, list);
  }

  const collisions: Array<{ x: number; z: number; zoneIds: readonly string[] }> = [];
  for (const [key, zoneIds] of bySlot) {
    if (zoneIds.length < 2) continue;
    const [rawX, rawZ] = key.split(',');
    collisions.push({ x: Number(rawX), z: Number(rawZ), zoneIds });
  }
  return collisions;
}

/**
 * Reassigns colliding zones so each keeps a unique slot.
 *
 * The first zone in the group keeps its cell (stable), and the rest move to the
 * first free cell. Returns the moves so the caller can persist and log them.
 */
export function resolveCollisions(
  occupied: readonly OccupiedSlot[],
): Array<{ zoneId: string; from: string; to: { x: number; z: number } }> {
  const collisions = findCollisions(occupied);
  if (collisions.length === 0) return [];

  const taken = new Set<string>();
  const moves: Array<{ zoneId: string; from: string; to: { x: number; z: number } }> = [];

  // Reserve the cell of the first zone in every collision group.
  const keep = new Set<string>();
  for (const group of collisions) {
    const first = group.zoneIds[0];
    if (first) keep.add(first);
  }

  for (const slot of occupied) {
    const key = slotKey(slot.x, slot.z);
    if (keep.has(slot.zoneId)) {
      taken.add(key);
    }
  }

  for (const slot of occupied) {
    if (keep.has(slot.zoneId)) continue;
    const key = slotKey(slot.x, slot.z);
    if (!taken.has(key)) {
      taken.add(key);
      continue;
    }

    // This zone collided and did not win the cell: give it a free one.
    const candidate = SOUTH_AVENUE_SLOTS.find(
      (option) => !taken.has(slotKey(option.x, option.z)),
    );
    if (!candidate) continue;
    taken.add(slotKey(candidate.x, candidate.z));
    moves.push({
      zoneId: slot.zoneId,
      from: key,
      to: { x: candidate.x, z: candidate.z },
    });
  }

  return moves;
}
