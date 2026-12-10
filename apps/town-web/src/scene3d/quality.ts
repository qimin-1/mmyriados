/**
 * How much rendering the device can afford.
 *
 * The scene's default quality is set for a desktop GPU: a 4096² shadow map, ambient occlusion at
 * full resolution, a device pixel ratio up to 1.8. On a phone or a tablet that combination is what
 * makes the frame flicker — the shadow map alone is 64 MB of depth buffer, and on a mobile GPU the
 * driver starts dropping render targets when it runs short, which shows up as black shapes and
 * square shadow blocks flashing in and out while the camera moves.
 *
 * So the quality is chosen once, from what the device actually is, rather than discovered by the
 * user when the screen starts glitching. The tiers are coarse on purpose: three of them, chosen
 * by a signal that is reliable — a coarse pointer and a small screen, or a GPU that reports itself
 * as a software renderer.
 */

export type QualityTier = 'high' | 'medium' | 'low';

export interface Quality {
  tier: QualityTier;
  /** Shadow map edge length in texels. */
  shadowMapSize: number;
  /** Whether ambient occlusion runs. */
  ao: boolean;
  /** Upper bound on the device pixel ratio. */
  maxPixelRatio: number;
  /** Whether the cloud layer is drawn at all. */
  clouds: boolean;
  /** Multiplier on the particle counts. */
  particleScale: number;
  /** How many trees the landscape scatters. */
  treeDensity: number;
  /**
   * Whether the canvas keeps its drawing buffer between frames.
   *
   * Off by default, because keeping it costs a copy every frame. On a touch device it has to be
   * on: mobile browsers composite a WebGL canvas asynchronously from the last presented frame, and
   * a canvas whose buffer has already been cleared hands them an empty one. That is what shows up
   * as black shapes and blocks flashing while the page is being scrolled or the camera dragged.
   */
  preserveDrawingBuffer: boolean;
}

/** The reason a tier was chosen, so the console can say why it is running light. */
export type QualityReason =
  | 'desktop'
  | 'coarse-pointer'
  | 'small-screen'
  | 'software-renderer'
  | 'low-memory';

export interface QualityChoice {
  quality: Quality;
  reason: QualityReason;
}

const TIERS: Record<QualityTier, Quality> = {
  high: {
    tier: 'high',
    shadowMapSize: 4096,
    ao: true,
    maxPixelRatio: 1.8,
    clouds: true,
    particleScale: 1,
    treeDensity: 1,
    preserveDrawingBuffer: false,
  },
  medium: {
    tier: 'medium',
    shadowMapSize: 2048,
    ao: false,
    maxPixelRatio: 1.5,
    clouds: true,
    particleScale: 0.6,
    treeDensity: 0.75,
    preserveDrawingBuffer: true,
  },
  low: {
    tier: 'low',
    // 1024 over a 7,000-unit frustum is coarse, but it is stable, and a soft blurry shadow is
    // better than a sharp one that flashes.
    shadowMapSize: 1024,
    ao: false,
    maxPixelRatio: 1,
    clouds: true,
    particleScale: 0.35,
    treeDensity: 0.5,
    preserveDrawingBuffer: true,
  },
};

/**
 * Read the GPU's own name, when the browser will say.
 *
 * `WEBGL_debug_renderer_info` is deprecated but still the only way to find out that a device is
 * running a software rasteriser, which is the case that fails worst: SwiftShader and llvmpipe
 * render a 4096² shadow map and full-screen ambient occlusion at a few frames a second and drop
 * targets under the load.
 */
export function gpuRendererName(): string | null {
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
    if (!gl) return null;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = ext
      ? (gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) as string | undefined)
      : (gl.getParameter(gl.RENDERER) as string | undefined);
    // Losing the context here would break the real canvas later, so it is released explicitly.
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}

/** Whether the renderer name is a software rasteriser rather than a real GPU. */
export function isSoftwareRenderer(name: string | null): boolean {
  if (!name) return false;
  return /swiftshader|llvmpipe|software|softpipe|microsoft basic render/i.test(name);
}

export interface DeviceSignals {
  /** `(pointer: coarse)` — a finger rather than a mouse. */
  coarsePointer: boolean;
  /** Shorter screen edge in CSS pixels. */
  shortEdge: number;
  /** `navigator.deviceMemory` in GiB, where the browser reports it. */
  deviceMemoryGiB: number | null;
  rendererName: string | null;
}

/** Read the signals, with every one of them optional so a missing API is not a crash. */
export function readDeviceSignals(): DeviceSignals {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { coarsePointer: false, shortEdge: 1024, deviceMemoryGiB: null, rendererName: null };
  }
  const coarsePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const shortEdge = Math.min(window.innerWidth, window.innerHeight);
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return {
    coarsePointer,
    shortEdge,
    deviceMemoryGiB: typeof mem === 'number' ? mem : null,
    rendererName: gpuRendererName(),
  };
}

/**
 * Pick a tier from the signals.
 *
 * The order matters: a software renderer is the worst case and is checked first, because a phone
 * with a software renderer is still a phone and the cheap checks would put it on `medium`.
 */
export function chooseQuality(signals: DeviceSignals): QualityChoice {
  if (isSoftwareRenderer(signals.rendererName)) {
    return { quality: TIERS.low, reason: 'software-renderer' };
  }
  // A device that reports 2 GiB or less cannot hold a 4096² depth buffer plus the composer's float
  // targets without the driver evicting something.
  if (signals.deviceMemoryGiB !== null && signals.deviceMemoryGiB <= 2) {
    return { quality: TIERS.low, reason: 'low-memory' };
  }
  if (signals.coarsePointer) {
    // A tablet with a real GPU can take a 2048 map; a phone cannot.
    const tablet = signals.shortEdge >= 700;
    return { quality: tablet ? TIERS.medium : TIERS.low, reason: 'coarse-pointer' };
  }
  if (signals.shortEdge < 700) {
    return { quality: TIERS.medium, reason: 'small-screen' };
  }
  return { quality: TIERS.high, reason: 'desktop' };
}

/** The choice for the device this code is running on. */
export function detectQuality(): QualityChoice {
  return chooseQuality(readDeviceSignals());
}
