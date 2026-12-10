/**
 * Sun position and sky colour for a given hour.
 *
 * The town used to have four hand-tuned time presets. They were good pictures, but a picture
 * cannot be interpolated: switching from "day" to "sunset" is a hard cut, and there is nothing in
 * between. A sun that actually moves along an arc, with the sky colour derived from how high it
 * is, gives every minute of the day its own lighting and makes the transitions continuous.
 *
 * The elevation curve is not a physical model. A real sun climbs steeply and spends hours near the
 * horizon, which wastes most of the day in flat light. This one is flattened so the sun spends
 * more of its arc at a useful raking angle, which is what the scene is tuned for.
 */
import type { SeasonKey } from './worldTypes';

/** Hours from sunrise to sunset, by season. Winter days are short. */
export function dayLength(season: SeasonKey): number {
  switch (season) {
    case 'spring':
      return 12.5;
    case 'summer':
      return 14.5;
    case 'autumn':
      return 11.5;
    case 'winter':
      return 9.5;
  }
}

/** Hour at which the sun crosses the horizon, by season. */
export function sunriseHour(season: SeasonKey): number {
  return 12 - dayLength(season) / 2;
}

export function sunsetHour(season: SeasonKey): number {
  return 12 + dayLength(season) / 2;
}

export interface SunPosition {
  /** Degrees above the horizon; negative at night. */
  elevation: number;
  /** Degrees around the vertical axis. */
  azimuth: number;
}

/**
 * Where the sun is at a given hour.
 *
 * Azimuth sweeps from east through south to west over the day, so shadows swing round the town
 * the way they do in the world: long in the morning, short at noon, long and pointing the other
 * way in the evening.
 */
export function sunPosition(hour: number, season: SeasonKey): SunPosition {
  const rise = sunriseHour(season);
  const set = sunsetHour(season);
  const h = ((hour % 24) + 24) % 24;
  // 0 at sunrise, 1 at sunset, and the same ramp run backwards through the night.
  const span = set - rise;
  const t = (h - rise) / span;

  let elevation: number;
  if (t >= 0 && t <= 1) {
    // A half-sine over the day, peaked at noon.
    elevation = Math.sin(t * Math.PI) * 62;
  } else {
    // Night: the sun is below the horizon. It keeps going so the moon can take its place.
    const nightT = t > 1 ? (t - 1) / (1 + (24 - span) / span) : (t + 1) / (1 + (24 - span) / span);
    elevation = -Math.sin(nightT * Math.PI) * 38;
  }

  // 100° → 260° across the day; the night continues round the back.
  const azimuth = 100 + t * 160;
  return { elevation, azimuth: ((azimuth % 360) + 360) % 360 };
}

/**
 * The scene's key light is the sun by day and the moon by night.
 *
 * The moon is placed opposite the sun and kept low, because a light source more than about 20°
 * above the horizon cannot share a frame with the ground through a 40° lens. Moonlight still
 * casts shadows — that is what makes the night scene read as lit rather than as a dimmed day.
 */
export function keyLightPosition(hour: number, season: SeasonKey): SunPosition {
  const sun = sunPosition(hour, season);
  if (sun.elevation > 0) {
    // Cap the elevation: at 62° a shadow is barely longer than its caster and vanishes among the
    // tree shadows. 34° roughly doubles its length and rakes the light across the facades.
    return { elevation: Math.min(sun.elevation, 34), azimuth: sun.azimuth };
  }
  const moonElev = Math.min(26, Math.max(9, -sun.elevation * 0.7));
  return { elevation: moonElev, azimuth: (sun.azimuth + 180) % 360 };
}

/** 0 at full day, 1 at deep night, with a smooth ramp through twilight. */
export function nightFactor(elevation: number): number {
  // Twilight spans roughly -6°..+6° of sun elevation.
  const t = (6 - elevation) / 12;
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

/** 0..1: how much the sun is reddened by the atmosphere, strongest at the horizon. */
export function goldenHourFactor(elevation: number): number {
  const t = (14 - elevation) / 14;
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

/** Fractional hour of the local clock, as a pure function of a Date. */
export function hourOfDay(now: Date): number {
  return now.getHours() + now.getMinutes() / 60 + now.getSeconds() / 3600;
}

/** Season for a given month (0 = January), northern hemisphere. */
export function seasonOfMonth(month: number): SeasonKey {
  if (month >= 2 && month <= 4) return 'spring';
  if (month >= 5 && month <= 7) return 'summer';
  if (month >= 8 && month <= 10) return 'autumn';
  return 'winter';
}
