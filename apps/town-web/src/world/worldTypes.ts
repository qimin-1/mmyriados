/**
 * World state types.
 *
 * The scene used to be lit by one of four hard-coded presets. That is enough for a diorama but not
 * for a place: a town that is always "afternoon, clear, summer" reads as a render. These types
 * describe a world with three independent axes — where the sun is, what the air is doing, and
 * what time of year it is — which the resolver in `worldResolve.ts` folds into one flat parameter
 * set that the scene consumes.
 *
 * Everything here is plain data. No three.js, no DOM: the resolver and its tests run in Node.
 */

export type WeatherKey = 'clear' | 'cloudy' | 'overcast' | 'rain' | 'storm' | 'snow' | 'fog';
export type SeasonKey = 'spring' | 'summer' | 'autumn' | 'winter';

/** What is falling out of the sky. One kind at a time; the particle system draws it. */
export type PrecipKind = 'none' | 'rain' | 'snow' | 'petal' | 'leaf';

export const WEATHER_ORDER: WeatherKey[] = [
  'clear',
  'cloudy',
  'overcast',
  'rain',
  'storm',
  'snow',
  'fog',
];

export const SEASON_ORDER: SeasonKey[] = ['spring', 'summer', 'autumn', 'winter'];

export const WEATHER_NAMES: Record<WeatherKey, string> = {
  clear: '晴',
  cloudy: '多云',
  overcast: '阴',
  rain: '雨',
  storm: '雷暴',
  snow: '雪',
  fog: '雾',
};

export const SEASON_NAMES: Record<SeasonKey, string> = {
  spring: '春',
  summer: '夏',
  autumn: '秋',
  winter: '冬',
};

/** The three axes the world is driven by. */
export interface WorldInput {
  /** Fractional hour of the day, 0..24. */
  hour: number;
  weather: WeatherKey;
  season: SeasonKey;
  /** 0 = still, 1 = a gale. Drives cloud speed, tree sway and how far rain slants. */
  wind: number;
}

/**
 * Everything the scene needs to draw a frame, flattened.
 *
 * Colours are hex numbers rather than strings so the whole set can be interpolated with plain
 * arithmetic — the scene eases towards a target parameter set every frame, which is what turns
 * "switch to night" from a hard cut into a sunset.
 */
export interface WorldParams {
  /* ---- sun and sky ---- */
  sunElevation: number;
  sunAzimuth: number;
  sunColor: number;
  sunIntensity: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  skyTop: number;
  skyHorizon: number;
  skyBottom: number;
  sunDisc: number;
  sunHalo: number;
  stars: number;
  exposure: number;

  /* ---- atmosphere ---- */
  fogColor: number;
  fogDensity: number;
  cloudCover: number;
  cloudLit: number;
  cloudShade: number;
  /** How fast the cloud deck drifts, in shader units per second. */
  cloudSpeed: number;
  rayColor: number;
  rayOpacity: number;

  /* ---- post ---- */
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;

  /* ---- the town itself ---- */
  windowGlow: number;
  lampGlow: number;
  trimGlow: number;
  waterReflect: number;
  waterLight: number;

  /* ---- weather surfaces ---- */
  /** 0..1: how much rain or snow is falling, and of what kind. */
  precipAmount: number;
  precipKind: PrecipKind;
  /** 0..1: rain soaked into the ground. Lowers roughness so tarmac shines. */
  wetness: number;
  /** 0..1: snow lying on the ground and roofs. */
  snowCover: number;
  /** 0..1: how often lightning fires. 0 = never. */
  lightning: number;
  /** 0..1: the lake has frozen over. */
  waterFrozen: number;
  /** 0..1: fireflies out. Summer nights only. */
  fireflies: number;

  /* ---- season surfaces ---- */
  /** Three foliage colours for the broadleaf trees, and one for the conifers. */
  leafA: number;
  leafB: number;
  leafC: number;
  conifer: number;
  /** Multiplier on the lawn texture, and how strongly it is applied. */
  turfTint: number;
  turfTintAmount: number;
  /** Ambient fall: blossom petals in spring, dead leaves in autumn. */
  ambientKind: PrecipKind;
  ambientAmount: number;

  /* ---- wind ---- */
  wind: number;
}

/** What a live weather provider reports, after normalisation. */
export interface WeatherReport {
  weather: WeatherKey;
  /** Degrees Celsius, when the provider reports it. */
  temperatureC: number | null;
  /** 0..1, when the provider reports it. */
  wind: number | null;
  /** Where the reading came from: a provider name, or `simulated`. */
  source: string;
  /** ISO timestamp of the reading. */
  observedAt: string;
}
