import { describe, expect, it } from 'vitest';
import {
  allocateSlot,
  findCollisions,
  resolveCollisions,
  slotKey,
  southAvenueCapacity,
  type OccupiedSlot,
} from './foundry-grid.js';

/**
 * Grid allocation exists to prevent two buildings rendering on one cell. The two
 * properties worth pinning: an existing zone never moves, and a new zone never
 * lands on an occupied cell.
 */

function occupied(entries: Array<[string, number, number]>): OccupiedSlot[] {
  return entries.map(([zoneId, x, z]) => ({ zoneId, x, z }));
}

describe('allocateSlot', () => {
  it('gives the first free south-avenue cell to a new zone', () => {
    const slot = allocateSlot('zone-ext-new', occupied([['zone.a', 2, 4]]));
    expect(slot).not.toBeNull();
    expect(slot!.reused).toBe(false);
    expect(slotKey(slot!.x, slot!.z)).not.toBe('2,4');
  });

  it('keeps an existing zone on its own cell, even out of order', () => {
    const slot = allocateSlot('zone.a', occupied([['zone.a', 6, -14]]));
    expect(slot).toEqual({ x: 6, z: -14, reused: true });
  });

  it('never returns a cell that another zone already holds', () => {
    const taken = occupied([
      ['zone.a', -6, -6],
      ['zone.b', -4, -6],
      ['zone.c', -2, -6],
    ]);
    const slot = allocateSlot('zone-ext-fresh', taken);
    expect(slot).not.toBeNull();
    const keys = taken.map((entry) => slotKey(entry.x, entry.z));
    expect(keys).not.toContain(slotKey(slot!.x, slot!.z));
  });

  it('returns null once every avenue cell is taken', () => {
    const capacity = southAvenueCapacity();
    const full: OccupiedSlot[] = [];
    const seen = new Set<string>();

    // Fill the avenue by asking for slots one at a time.
    for (let i = 0; i < capacity; i += 1) {
      const slot = allocateSlot('zone-ext-fill-' + String(i), full);
      expect(slot).not.toBeNull();
      full.push({ zoneId: 'zone-ext-fill-' + String(i), x: slot!.x, z: slot!.z });
      seen.add(slotKey(slot!.x, slot!.z));
    }

    expect(seen.size).toBe(capacity);
    expect(allocateSlot('zone-ext-overflow', full)).toBeNull();
  });
});

describe('findCollisions', () => {
  it('reports nothing for a clean town', () => {
    expect(findCollisions(occupied([['zone.a', 0, 0], ['zone.b', 2, 0]]))).toEqual([]);
  });

  it('groups zones sharing a cell', () => {
    const collisions = findCollisions(
      occupied([['zone.a', -4, -6], ['zone.b', -4, -6], ['zone.c', 0, 0]]),
    );
    expect(collisions).toHaveLength(1);
    expect(collisions[0]!.zoneIds).toEqual(['zone.a', 'zone.b']);
  });
});

describe('resolveCollisions', () => {
  it('moves the later zone and keeps the first in place', () => {
    const moves = resolveCollisions(
      occupied([['zone.a', -4, -6], ['zone.b', -4, -6]]),
    );
    expect(moves).toHaveLength(1);
    expect(moves[0]!.zoneId).toBe('zone.b');
    expect(moves[0]!.from).toBe('-4,-6');
    expect(slotKey(moves[0]!.to.x, moves[0]!.to.z)).not.toBe('-4,-6');
  });

  it('is a no-op for a clean town', () => {
    expect(resolveCollisions(occupied([['zone.a', 0, 0]]))).toEqual([]);
  });
});
