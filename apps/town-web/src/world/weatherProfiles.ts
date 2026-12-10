/**
 * What the air does to the picture.
 *
 * Each weather is a set of multipliers and offsets applied on top of whatever the sun is doing.
 * Writing them as deltas rather than as absolute looks is what lets "rain" and "dusk" combine:
 * rain at dusk is dim, blue and lit by the lamps; rain at noon is grey and bright. An absolute
 * preset for each of the two would have needed 7 x 24 hand-tuned pictures.
 *
 * Wind is a separate axis because it does not change what the weather *is*: a breezy clear day
 * and a still clear day have the same sky, but the clouds move and the trees sway.
 */
import type { WeatherKey } from './worldTypes';

export interface WeatherProfile {
  /** Multiplies cloud cover. Overcast forces it to nearly full. */
  cloudCover: number;
  /** Multiplies the sun's intensity. Thick cloud scatters most of it away. */
  sunFactor: number;
  /** Multiplies the sky fill light. Under cloud the light is diffuse, so ambient goes up. */
  hemiFactor: number;
  /** Multiplies the fog density. */
  fogFactor: number;
  /** 0..1: how much the sky is pulled towards flat grey. */
  greyOut: number;
  /** 0..1: how strongly the sun disc and its halo are hidden. */
  hideSun: number;
  /** Multiplies the star field. */
  starFactor: number;
  /** 0..1: how much rain or snow is falling. */
  precip: number;
  /** 0..1: how wet the ground is. */
  wetness: number;
  /** 0..1: how often lightning fires. */
  lightning: number;
  /** 0..1: how much the cloud deck is darkened underneath. */
  cloudDarken: number;
  /** Multiplies the bloom, which picks up the lamps in wet air. */
  bloomFactor: number;
  /** Extra Tyndall scattering. Mist makes shafts visible; rain washes them out. */
  rayBoost: number;
}

export const WEATHER_PROFILES: Record<WeatherKey, WeatherProfile> = {
  clear: {
    cloudCover: 0.34,
    sunFactor: 1,
    hemiFactor: 1,
    fogFactor: 1,
    greyOut: 0,
    hideSun: 0,
    starFactor: 1,
    precip: 0,
    wetness: 0,
    lightning: 0,
    cloudDarken: 0,
    bloomFactor: 1,
    rayBoost: 1,
  },
  cloudy: {
    cloudCover: 0.62,
    sunFactor: 0.82,
    hemiFactor: 1.12,
    fogFactor: 1.25,
    greyOut: 0.16,
    hideSun: 0.35,
    starFactor: 0.6,
    precip: 0,
    wetness: 0,
    lightning: 0,
    cloudDarken: 0.22,
    bloomFactor: 1.05,
    rayBoost: 1.25,
  },
  overcast: {
    cloudCover: 1,
    sunFactor: 0.28,
    hemiFactor: 1.3,
    fogFactor: 1.9,
    greyOut: 0.72,
    hideSun: 1,
    starFactor: 0.05,
    precip: 0,
    wetness: 0.15,
    lightning: 0,
    cloudDarken: 0.6,
    bloomFactor: 1.1,
    rayBoost: 0.3,
  },
  rain: {
    cloudCover: 1,
    sunFactor: 0.16,
    hemiFactor: 1.2,
    fogFactor: 3.2,
    greyOut: 0.8,
    hideSun: 1,
    starFactor: 0,
    precip: 0.75,
    wetness: 0.85,
    lightning: 0,
    cloudDarken: 0.75,
    bloomFactor: 1.3,
    rayBoost: 0,
  },
  storm: {
    cloudCover: 1,
    sunFactor: 0.08,
    hemiFactor: 1.05,
    fogFactor: 3.8,
    greyOut: 0.88,
    hideSun: 1,
    starFactor: 0,
    precip: 1,
    wetness: 1,
    lightning: 1,
    cloudDarken: 0.95,
    bloomFactor: 1.5,
    rayBoost: 0,
  },
  snow: {
    cloudCover: 0.9,
    sunFactor: 0.42,
    hemiFactor: 1.5,
    // Snowfall does reduce visibility, but only modestly: a metre of snow in the air is a long way
    // from a white-out, and the town has to stay readable through it. The white ground and the
    // flakes carry the effect; the fog is only there to soften the far edge.
    fogFactor: 1.5,
    greyOut: 0.55,
    hideSun: 0.85,
    starFactor: 0.1,
    precip: 0.7,
    wetness: 0,
    lightning: 0,
    cloudDarken: 0.35,
    bloomFactor: 1.2,
    rayBoost: 0.2,
  },
  fog: {
    cloudCover: 0.5,
    sunFactor: 0.38,
    hemiFactor: 1.5,
    // Dense, but the town has to stay readable through it. The board spans several thousand units
    // and the camera sits far outside it, so an exponential fog strong enough to look like mist at
    // the horizon also erases everything in the middle of the frame. The renderer caps the final
    // density for the same reason; this is the value that reaches the cap without slamming into
    // it from every direction.
    fogFactor: 4.2,
    greyOut: 0.85,
    hideSun: 0.8,
    starFactor: 0.05,
    precip: 0,
    wetness: 0.4,
    lightning: 0,
    cloudDarken: 0.2,
    bloomFactor: 1.35,
    // Mist is the one weather where light shafts are strongest: the air is full of the particles
    // that scatter the light into a visible beam.
    rayBoost: 2.2,
  },
};

/**
 * How much the wind should be felt, given the weather.
 *
 * Wind is an independent control, but some weather implies it: a storm without wind looks wrong,
 * and snow in a gale is a whiteout. This returns the wind the weather suggests, which the caller
 * can use as the default or blend with a manual setting.
 */
export function impliedWind(weather: WeatherKey): number {
  switch (weather) {
    case 'clear':
      return 0.2;
    case 'cloudy':
      return 0.35;
    case 'overcast':
      return 0.3;
    case 'rain':
      return 0.55;
    case 'storm':
      return 0.95;
    case 'snow':
      return 0.3;
    case 'fog':
      return 0.05;
  }
}
