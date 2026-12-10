/**
 * What the time of year does to the picture.
 *
 * A season is not a colour swap. Winter is a shorter day with a low sun and snow on the ground;
 * autumn is a redder lawn under a harvest sun; summer is deep green and long evenings. The foliage
 * and turf colours are the obvious part, but the sun's warmth, the day length and what drifts
 * through the air all move together.
 */
import type { PrecipKind, SeasonKey } from './worldTypes';

export interface SeasonProfile {
  /** Three broadleaf foliage colours and one conifer colour, as hex. */
  leafA: number;
  leafB: number;
  leafC: number;
  conifer: number;
  /** Tint multiplied into the lawn, and how strongly it is applied. */
  turfTint: number;
  turfTintAmount: number;
  /** What drifts on the air in this season, and how much of it. */
  ambientKind: PrecipKind;
  ambientAmount: number;
  /** 0..1: how much snow lies on the ground. Winter only. */
  snowCover: number;
  /** 0..1: how far the lake has frozen. */
  waterFrozen: number;
  /** Multiplies the sun's warmth: a summer sun is whiter, a winter sun is weaker and yellower. */
  sunWarmth: number;
  /** Multiplies the sun's intensity. */
  sunFactor: number;
  /** 0..1: fireflies out after dark. */
  fireflies: number;
  /** 0..1: how much the bare branches show through the crown. */
  bareBranches: number;
}

export const SEASON_PROFILES: Record<SeasonKey, SeasonProfile> = {
  spring: {
    // Fresh yellow-green, with blossom on the third kind.
    leafA: 0x5c9c42,
    leafB: 0x86b84e,
    leafC: 0xf0b8cc,
    conifer: 0x3f7d3a,
    turfTint: 0xb9e08a,
    turfTintAmount: 0.3,
    ambientKind: 'petal',
    ambientAmount: 0.55,
    snowCover: 0,
    waterFrozen: 0,
    sunWarmth: 0.95,
    sunFactor: 1,
    fireflies: 0,
    bareBranches: 0.1,
  },
  summer: {
    // Deep, saturated green. The reference season the scene was tuned in.
    leafA: 0x3f7d3a,
    leafB: 0x6a9c45,
    leafC: 0x8fae52,
    conifer: 0x2f6b34,
    turfTint: 0xffffff,
    turfTintAmount: 0,
    ambientKind: 'none',
    ambientAmount: 0,
    snowCover: 0,
    waterFrozen: 0,
    sunWarmth: 1,
    sunFactor: 1.1,
    fireflies: 1,
    bareBranches: 0,
  },
  autumn: {
    // Ochre, rust and a red that is nearly crimson.
    leafA: 0xc8872e,
    leafB: 0xd9662a,
    leafC: 0xa8402a,
    conifer: 0x3a6b34,
    turfTint: 0xd9b56a,
    turfTintAmount: 0.42,
    ambientKind: 'leaf',
    ambientAmount: 0.7,
    snowCover: 0,
    waterFrozen: 0,
    sunWarmth: 1.12,
    sunFactor: 0.92,
    fireflies: 0,
    bareBranches: 0.35,
  },
  winter: {
    // Bare brown crowns with a dusting of frost; conifers keep their green but duller.
    leafA: 0x8a7a66,
    leafB: 0x9a8c78,
    leafC: 0x7d6f5e,
    conifer: 0x3a5a3c,
    turfTint: 0xdfe8f0,
    turfTintAmount: 0.25,
    ambientKind: 'none',
    ambientAmount: 0,
    snowCover: 0.72,
    waterFrozen: 0.85,
    sunWarmth: 0.85,
    sunFactor: 0.8,
    fireflies: 0,
    bareBranches: 0.85,
  },
};
