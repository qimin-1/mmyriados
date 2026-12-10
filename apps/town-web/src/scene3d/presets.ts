/**
 * Lighting and camera presets.
 *
 * Every number here is an art decision, tuned by looking at renders rather than derived from a
 * physical model: the goal is a miniature that reads well, not a simulation.
 */

export type TimeKey = 'day' | 'sunset' | 'dusk' | 'night';
export type ViewKey = 'iso' | 'top' | 'street' | 'front' | 'sunward' | 'orbit';

export interface TimePreset {
  key: TimeKey;
  name: string;
  /** Degrees above the horizon. Below ~12 the shadows get long enough to swallow the board. */
  sunElevation: number;
  /** Degrees around the vertical axis, 0 = from +Z (towards the viewer). */
  sunAzimuth: number;
  sunColor: string;
  sunIntensity: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  fogColor: string;
  fogDensity: number;
  skyTop: string;
  skyHorizon: string;
  skyBottom: string;
  exposure: number;
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
  /** Emissive multiplier for building windows. */
  windowGlow: number;
  /** Emissive multiplier for street lamps, beacons and district frames. */
  lampGlow: number;
  rayColor: string;
  /**
   * Tyndall beams only appear when light is actually scattering through haze: a low sun raking
   * across a dusty board, or moonlight through mist. At noon the sun is overhead and the air is
   * clean, so there is nothing to see — that is what `rayOpacity: 0` means, not "hidden".
   */
  rayOpacity: number;
  /** Whether a visible sun disc is drawn, and how big its halo is. */
  sunDisc: number;
  sunHalo: number;
  stars: number;
  /**
   * 0..1: how much of the sky the cloud deck covers. A clear sky is a gradient, and a gradient
   * alone gives the eye nothing to judge the horizon by; a partial deck gives the scene depth and
   * gives the lake something to mirror.
   */
  cloudCover: number;
  /**
   * Cloud colour on the lit and shaded sides. Deriving these from the sun and zenith colours was
   * tried and produced grey mush: a cloud lit by a warm sun is still white, and its underside is
   * the colour of the air it hangs in, not the colour of the sky above it.
   */
  cloudLit: string;
  cloudShade: string;
  /** How much the board's own emissive trim contributes. */
  trimGlow: number;
  /** 0..1: how much sky the lake mirrors. A moonlit lake still reflects, but far less. */
  waterReflect: number;
  /** 0..1: how bright the unlit water shader is. Has to follow the time of day or it glows. */
  waterLight: number;
}

export const TIMES: Record<TimeKey, TimePreset> = {
  day: {
    key: 'day',
    name: '白天',
    sunElevation: 48,
    sunAzimuth: 38,
    sunColor: '#fff4e0',
    sunIntensity: 3.0,
    hemiSky: '#cfe4ff',
    hemiGround: '#6b6257',
    hemiIntensity: 1.1,
    fogColor: '#c3d6e8',
    fogDensity: 0.00008,
    skyTop: '#2f6fd0',
    skyHorizon: '#b9d4ee',
    skyBottom: '#9fb6c8',
    exposure: 1.0,
    bloomStrength: 0.2,
    bloomRadius: 0.5,
    bloomThreshold: 0.94,
    windowGlow: 0.0,
    lampGlow: 0.2,
    rayColor: '#fff6dc',
    rayOpacity: 0,
    sunDisc: 0.9,
    sunHalo: 0.35,
    stars: 0,
    cloudCover: 0.46,
    cloudLit: '#ffffff',
    cloudShade: '#9fb4cc',
    trimGlow: 0.3,
    waterReflect: 0.5,
    waterLight: 1,
  },
  sunset: {
    key: 'sunset',
    name: '夕阳',
    sunElevation: 7,
    sunAzimuth: 232,
    sunColor: '#ffb066',
    sunIntensity: 3.6,
    // The sky light has to stay cool at sunset. If the ambient is orange as well, every surface
    // is the same hue and the scene reads as an orange filter rather than as low sunlight: the
    // warm key against a cool fill is what makes the light look like light.
    hemiSky: '#8fa3d6',
    hemiGround: '#5b4338',
    hemiIntensity: 0.62,
    fogColor: '#c08a72',
    fogDensity: 0.00009,
    skyTop: '#2b4a92',
    skyHorizon: '#ffa868',
    skyBottom: '#77463f',
    exposure: 0.94,
    bloomStrength: 0.4,
    bloomRadius: 0.62,
    bloomThreshold: 0.86,
    windowGlow: 0.85,
    lampGlow: 1.3,
    rayColor: '#ffbe7c',
    rayOpacity: 0.13,
    sunDisc: 1.1,
    sunHalo: 0.7,
    stars: 0,
    cloudCover: 0.56,
    cloudLit: '#ffd9b0',
    cloudShade: '#7a5f78',
    trimGlow: 1.0,
    waterReflect: 0.45,
    waterLight: 0.8,
  },
  dusk: {
    key: 'dusk',
    name: '傍晚',
    sunElevation: 4,
    sunAzimuth: 244,
    sunColor: '#c48cff',
    sunIntensity: 1.05,
    hemiSky: '#6a6ec2',
    hemiGround: '#2a2438',
    hemiIntensity: 0.6,
    fogColor: '#474878',
    fogDensity: 0.00016,
    skyTop: '#12183a',
    skyHorizon: '#c66d8e',
    skyBottom: '#2e2746',
    exposure: 1.06,
    bloomStrength: 0.85,
    bloomRadius: 0.7,
    bloomThreshold: 0.62,
    windowGlow: 1.6,
    lampGlow: 2.1,
    rayColor: '#c8a4ff',
    rayOpacity: 0.13,
    sunDisc: 0.7,
    sunHalo: 0.6,
    stars: 0.45,
    cloudCover: 0.5,
    cloudLit: '#d8a6c0',
    cloudShade: '#3a3560',
    trimGlow: 1.6,
    waterReflect: 0.28,
    waterLight: 0.42,
  },
  night: {
    key: 'night',
    name: '夜晚',
    // A low moon, so the 追光 view can actually put it in frame: with a 36° lens a light source
    // more than about 20° above the horizon cannot share the frame with the ground.
    sunElevation: 13,
    sunAzimuth: 140,
    sunColor: '#a9c0ff',
    sunIntensity: 1.35,
    // Moonlight has to be bright enough that the green still reads as green. A night that is
    // genuinely dark is useless for looking at a board.
    hemiSky: '#5a74b8',
    hemiGround: '#232c42',
    hemiIntensity: 1.25,
    fogColor: '#0d1428',
    fogDensity: 0.00012,
    skyTop: '#050917',
    skyHorizon: '#1b2a4c',
    skyBottom: '#0b1020',
    exposure: 1.45,
    bloomStrength: 0.95,
    bloomRadius: 0.74,
    bloomThreshold: 0.52,
    windowGlow: 2.0,
    lampGlow: 3.0,
    rayColor: '#a6c2ff',
    rayOpacity: 0.05,
    sunDisc: 0.8,
    sunHalo: 0.3,
    stars: 1,
    cloudCover: 0.4,
    cloudLit: '#8fa6d8',
    cloudShade: '#141c38',
    trimGlow: 2.3,
    waterReflect: 0.12,
    waterLight: 0.2,
  },
};

export const TIME_ORDER: TimeKey[] = ['day', 'sunset', 'dusk', 'night'];

export interface ViewPreset {
  key: ViewKey;
  name: string;
  /** Degrees from straight down: 0 = plan view, 90 = horizontal. */
  polar: number;
  azimuth: number;
  /**
   * Camera distance as a fraction of the board edge, not a fixed number: the board is sized for
   * regions that do not exist yet, and a hard-coded distance would frame it wrongly the moment the
   * board grows.
   */
  distance: number;
  autoRotate: boolean;
  /**
   * When true the azimuth is derived from the current sun direction instead of the number above,
   * so the camera stands opposite the sun and looks into it. Without this the sun disc is out of
   * frame in every fixed preset, because they all look down at the board.
   */
  faceSun?: boolean;
}

export const VIEWS: Record<ViewKey, ViewPreset> = {
  iso: { key: 'iso', name: '斜视', polar: 52, azimuth: 35, distance: 0.65, autoRotate: false },
  top: { key: 'top', name: '俯瞰', polar: 6, azimuth: 0, distance: 0.75, autoRotate: false },
  street: {
    key: 'street',
    name: '街道',
    polar: 79,
    azimuth: 24,
    distance: 0.42,
    autoRotate: false,
  },
  front: { key: 'front', name: '正视', polar: 71, azimuth: 0, distance: 0.57, autoRotate: false },
  sunward: {
    key: 'sunward',
    name: '追光',
    polar: 84,
    azimuth: 0,
    distance: 0.49,
    autoRotate: false,
    faceSun: true,
  },
  orbit: { key: 'orbit', name: '环绕', polar: 57, azimuth: 35, distance: 0.68, autoRotate: true },
};

export const VIEW_ORDER: ViewKey[] = ['iso', 'top', 'street', 'front', 'sunward', 'orbit'];
