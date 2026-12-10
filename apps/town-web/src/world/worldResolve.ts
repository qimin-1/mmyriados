/**
 * Fold (hour, weather, season, wind) into the one flat parameter set the scene draws from.
 *
 * This is the whole world model. The scene never asks "is it raining?" — it reads
 * `params.wetness` and `params.precipAmount`, which means every combination of the three axes
 * comes out of one code path, and the frame-to-frame easing in `useWorld` can move between any
 * two states without a special case.
 *
 * Pure: no three.js, no DOM, no clock. Everything it needs is an argument, which is what lets the
 * tests in `worldResolve.test.ts` assert on specific hours and weathers.
 */
import { SEASON_PROFILES } from './seasonProfiles';
import {
  goldenHourFactor,
  keyLightPosition,
  nightFactor,
  sunPosition,
} from './sunPath';
import { WEATHER_PROFILES } from './weatherProfiles';
import type { PrecipKind, SeasonKey, WeatherKey, WorldInput, WorldParams } from './worldTypes';

/** Blend two hex colours by t, in sRGB space. Good enough for lighting colours. */
export function mixHex(a: number, b: number, t: number): number {
  const k = t < 0 ? 0 : t > 1 ? 1 : t;
  const ar = (a >> 16) & 255;
  const ag = (a >> 8) & 255;
  const ab = a & 255;
  const br = (b >> 16) & 255;
  const bg = (b >> 8) & 255;
  const bb = b & 255;
  const r = Math.round(ar + (br - ar) * k);
  const g = Math.round(ag + (bg - ag) * k);
  const bl = Math.round(ab + (bb - ab) * k);
  return (r << 16) | (g << 8) | bl;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Sky gradient at three sun elevations: noon, golden hour, night. */
const SKY_TOP = { day: 0x2f6fd0, golden: 0x2b4a92, night: 0x050917 };
const SKY_HORIZON = { day: 0xb9d4ee, golden: 0xffa868, night: 0x1b2a4c };
const SKY_BOTTOM = { day: 0x9fb6c8, golden: 0x77463f, night: 0x0b1020 };
const SUN_COLOR = { day: 0xfff4e0, golden: 0xffb066, night: 0xa9c0ff };
const HEMI_SKY = { day: 0xcfe4ff, golden: 0x8fa3d6, night: 0x5a74b8 };
const HEMI_GROUND = { day: 0x6b6257, golden: 0x5b4338, night: 0x232c42 };
const FOG_COLOR = { day: 0xc3d6e8, golden: 0xc08a72, night: 0x0d1428 };
const RAY_COLOR = { day: 0xfff6dc, golden: 0xffbe7c, night: 0xa6c2ff };
const CLOUD_LIT = { day: 0xffffff, golden: 0xffd9b0, night: 0x8fa6d8 };
const CLOUD_SHADE = { day: 0x9fb4cc, golden: 0x7a5f78, night: 0x141c38 };
/** What overcast pulls the sky towards: a neutral grey that still carries the time of day. */
const GREY = { day: 0xaab4be, golden: 0x8a7d78, night: 0x1c2028 };

export function resolveWorld(input: WorldInput): WorldParams {
  const { hour, weather, season, wind } = input;
  const w = WEATHER_PROFILES[weather];
  const s = SEASON_PROFILES[season];

  const sun = sunPosition(hour, season);
  const key = keyLightPosition(hour, season);
  const night = nightFactor(sun.elevation);
  const golden = goldenHourFactor(sun.elevation);

  /*
   * Three-way sky blend. `night` and `golden` overlap in twilight, so they are applied in order:
   * day → golden → night. Weighting them separately would leave a hole where both are partly
   * true and the sky would dip to a darker colour than either side.
   */
  const skyTop = mixHex(mixHex(SKY_TOP.day, SKY_TOP.golden, golden), SKY_TOP.night, night);
  const skyHorizon = mixHex(
    mixHex(SKY_HORIZON.day, SKY_HORIZON.golden, golden),
    SKY_HORIZON.night,
    night,
  );
  const skyBottom = mixHex(
    mixHex(SKY_BOTTOM.day, SKY_BOTTOM.golden, golden),
    SKY_BOTTOM.night,
    night,
  );
  const sunColor = mixHex(mixHex(SUN_COLOR.day, SUN_COLOR.golden, golden), SUN_COLOR.night, night);
  const hemiSky = mixHex(mixHex(HEMI_SKY.day, HEMI_SKY.golden, golden), HEMI_SKY.night, night);
  const hemiGround = mixHex(
    mixHex(HEMI_GROUND.day, HEMI_GROUND.golden, golden),
    HEMI_GROUND.night,
    night,
  );
  const fogBase = mixHex(mixHex(FOG_COLOR.day, FOG_COLOR.golden, golden), FOG_COLOR.night, night);
  const rayColor = mixHex(mixHex(RAY_COLOR.day, RAY_COLOR.golden, golden), RAY_COLOR.night, night);
  const cloudLit = mixHex(
    mixHex(CLOUD_LIT.day, CLOUD_LIT.golden, golden),
    CLOUD_LIT.night,
    night,
  );
  let cloudShade = mixHex(
    mixHex(CLOUD_SHADE.day, CLOUD_SHADE.golden, golden),
    CLOUD_SHADE.night,
    night,
  );

  // Cloud greys the sky out, but a grey sky at noon and a grey sky at dusk are different greys.
  const grey = mixHex(mixHex(GREY.day, GREY.golden, golden), GREY.night, night);
  const skyTopG = mixHex(skyTop, grey, w.greyOut * 0.85);
  const skyHorizonG = mixHex(skyHorizon, mixHex(grey, 0xffffff, 0.18), w.greyOut * 0.7);
  const skyBottomG = mixHex(skyBottom, grey, w.greyOut * 0.85);
  const fogColor = mixHex(fogBase, grey, w.greyOut * 0.6);

  // A darker cloud deck under rain: the underside is what the camera looks at from below.
  cloudShade = mixHex(cloudShade, 0x30363e, w.cloudDarken * 0.75);

  /*
   * Sun intensity. A sun below the horizon contributes nothing, so the key light is the moon's
   * intensity by night; the ramp between them is what makes the lamps come on at dusk rather than
   * at a fixed hour.
   */
  const dayIntensity = 3.0 * s.sunFactor * w.sunFactor;
  const moonIntensity = 1.35 * w.sunFactor;
  const sunIntensity = dayIntensity * (1 - night) + moonIntensity * night;

  // Snow on the ground is a bright surface that bounces light back up, which is why an overcast
  // winter day feels brighter than an overcast autumn one. It also lifts the night floor: a snowy
  // night is never as dark as a clear one, because the ground is reflecting what little light
  // there is.
  const snowBounce = 1 + s.snowCover * 0.35 + (weather === 'snow' ? 0.3 : 0);

  // The sun disc and the stars cannot both be visible, and neither survives cloud.
  const sunDisc = (1 - night) * (1 - w.hideSun) * 0.9;
  const sunHalo = (1 - night) * (1 - w.hideSun * 0.9) * (0.35 + golden * 0.4);
  /*
   * Stars only come out once the sun disc has gone. Both are driven by `night`, so at mid-twilight
   * each is at about half strength and the sky has a faint sun in it with stars showing through —
   * which is not a thing the sky does. The gate is a hard step on the disc: either the disc is
   * gone and the stars may appear, or it is not and they may not. A soft ramp leaves a band where
   * both are partly visible, which is exactly the state being ruled out.
   */
  const stars = sunDisc > 0.02 ? 0 : night * w.starFactor;

  /*
   * Rain and snow are the same mechanism with a different particle, but the weather decides
   * which. Snow also depends on the season: a "snow" weather in summer would be nonsense, so the
   * caller is expected to pair them, and the resolver just draws what it is told.
   */
  const precipKind: PrecipKind =
    w.precip <= 0 ? 'none' : weather === 'snow' ? 'snow' : 'rain';

  // Snow only lies if it is cold: the weather's snow accumulates on top of the season's own cover.
  const snowCover = clamp01(s.snowCover + (weather === 'snow' ? 0.28 : 0));

  /*
   * Fireflies come out on summer nights, and go in when anything falls from the sky. The gate is
   * hard rather than a multiplier on `precip`: at 0.75 rain the multiplier would leave a quarter
   * of them, and a firefly is a point of light — a quarter of them is not a faint swarm, it is a
   * full swarm that looks wrong.
   */
  const fireflies = w.precip > 0 ? 0 : s.fireflies * night * (1 - w.greyOut * 0.6);

  return {
    sunElevation: key.elevation,
    sunAzimuth: key.azimuth,
    sunColor,
    sunIntensity,
    hemiSky,
    hemiGround,
    hemiIntensity: (1.1 * (1 - night) + 1.25 * night) * w.hemiFactor * snowBounce,
    skyTop: skyTopG,
    skyHorizon: skyHorizonG,
    skyBottom: skyBottomG,
    sunDisc,
    sunHalo,
    stars,
    exposure: 1.0 * (1 - night) + 1.45 * night,

    fogColor,
    fogDensity: (0.00008 * (1 - night) + 0.00012 * night) * w.fogFactor,
    cloudCover: w.cloudCover,
    cloudLit,
    cloudShade,
    cloudSpeed: 0.004 + wind * 0.03,
    rayColor,
    // Shafts of light need a low sun and something in the air to scatter off. At noon the air is
    // clean and there is nothing to see, which is what `0` means.
    rayOpacity:
      golden *
      (1 - night * 0.7) *
      w.rayBoost *
      (weather === 'fog' ? 0.11 : 0.13) *
      (wind > 0.6 ? 0.6 : 1),

    bloomStrength: (0.2 * (1 - night) + 0.95 * night) * w.bloomFactor,
    bloomRadius: 0.5 + night * 0.24,
    bloomThreshold: 0.94 - night * 0.42,

    // Lamps and windows come on as the light goes, and earlier when the weather is gloomy.
    windowGlow: clamp01(night * 1.6 + w.greyOut * 0.5) * 2.0,
    lampGlow: (0.2 + night * 2.8 + w.greyOut * 0.6) * (1 + w.wetness * 0.4),
    trimGlow: (0.3 + night * 2.0) * w.bloomFactor,
    waterReflect: (0.5 * (1 - night) + 0.12 * night) * (1 - w.greyOut * 0.4),
    waterLight: 1 - night * 0.8,

    precipAmount: w.precip,
    precipKind,
    wetness: w.wetness,
    snowCover,
    lightning: w.lightning,
    waterFrozen: s.waterFrozen,
    fireflies,

    leafA: s.leafA,
    leafB: s.leafB,
    leafC: s.leafC,
    conifer: s.conifer,
    turfTint: s.turfTint,
    turfTintAmount: s.turfTintAmount,
    ambientKind: s.ambientKind,
    ambientAmount: s.ambientAmount,

    wind,
  };
}

/**
 * Packed hex colours.
 *
 * These are numbers, but they must not be eased as numbers: interpolating 0x2f6fd0 towards
 * 0x050917 as a single integer carries bits across channel boundaries, so the red channel's change
 * leaks into green and blue and every transition passes through a wrong colour. They are eased
 * channel by channel instead.
 */
const COLOR_KEYS = new Set<keyof WorldParams>([
  'sunColor',
  'hemiSky',
  'hemiGround',
  'skyTop',
  'skyHorizon',
  'skyBottom',
  'fogColor',
  'cloudLit',
  'cloudShade',
  'rayColor',
  'leafA',
  'leafB',
  'leafC',
  'conifer',
  'turfTint',
]);

/**
 * Ease one packed hex colour towards another, channel by channel.
 *
 * The unrounded channels are kept alongside the packed value. Without them the easing stalls: a
 * channel 20 steps from its target moves 5% of the way per frame, which rounds to 1, then to 0,
 * and the colour freezes mid-blend forever while every other parameter keeps moving. Carrying the
 * fractions means the last few steps are still taken, however slowly.
 *
 * `state` is a mutable map the caller owns, keyed by the parameter name.
 */
function easeHex(
  key: string,
  from: number,
  to: number,
  k: number,
  state: Map<string, [number, number, number]>,
): number {
  let cur = state.get(key);
  if (cur === undefined) {
    cur = [(from >> 16) & 255, (from >> 8) & 255, from & 255];
  }
  const next: [number, number, number] = [
    cur[0] + (((to >> 16) & 255) - cur[0]) * k,
    cur[1] + (((to >> 8) & 255) - cur[1]) * k,
    cur[2] + ((to & 255) - cur[2]) * k,
  ];
  state.set(key, next);
  return (Math.round(next[0]) << 16) | (Math.round(next[1]) << 8) | Math.round(next[2]);
}

/**
 * Ease a parameter set towards a target.
 *
 * The scene holds one `WorldParams` and moves it towards `resolveWorld(input)` every frame. That
 * is the whole transition system: any state can be reached from any other, and the sun's own
 * motion is already continuous so a change of weather or season just blends on top.
 *
 * `rate` is per second. Colours are eased as well as scalars, which is what makes the sky fade
 * from blue to grey rather than snap.
 */
export function easeWorldParams(
  current: WorldParams,
  target: WorldParams,
  dt: number,
  rate = 1.6,
  /** Per-parameter fractional channel state, so colour easing never stalls. See `easeHex`. */
  carry: Map<string, [number, number, number]> = new Map(),
): WorldParams {
  // Frame-rate independent exponential approach.
  const k = 1 - Math.exp(-rate * Math.min(dt, 0.25));
  const out = {} as Record<string, number | string>;
  for (const key of Object.keys(target) as Array<keyof WorldParams>) {
    const t = target[key];
    const c = current[key];
    if (typeof t === 'number' && typeof c === 'number') {
      out[key] = COLOR_KEYS.has(key) ? easeHex(key, c, t, k, carry) : c + (t - c) * k;
    } else if (typeof t === 'string' && typeof c === 'string') {
      // Discrete kinds switch immediately: easing between 'rain' and 'snow' has no meaning.
      out[key] = t;
    } else {
      out[key] = t;
    }
  }
  return out as unknown as WorldParams;
}

/** The weather a season makes plausible, used to reject nonsense combinations. */
export function coerceWeather(weather: WeatherKey, season: SeasonKey): WeatherKey {
  // Snow in high summer is not something the world can do. The caller is told what it got.
  if (weather === 'snow' && season === 'summer') return 'rain';
  return weather;
}
