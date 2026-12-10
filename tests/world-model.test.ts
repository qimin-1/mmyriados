/**
 * The world model has to hold together at every combination of its axes, so these tests walk the
 * whole matrix rather than checking a few favourites: 24 hours x 7 weathers x 4 seasons is 672
 * states, and each one must be internally consistent.
 *
 * It lives in `tests/` rather than beside the source because the vitest config only picks up
 * `packages`, `apps/town-server`, `apps/edge-agents` and `tests` — a test under `apps/town-web`
 * is silently never run, which is the worst possible outcome for a test.
 */
import { describe, expect, it } from 'vitest';

import { SEASON_PROFILES } from '../apps/town-web/src/world/seasonProfiles';
import {
  dayLength,
  hourOfDay,
  keyLightPosition,
  nightFactor,
  seasonOfMonth,
  sunriseHour,
  sunsetHour,
  sunPosition,
} from '../apps/town-web/src/world/sunPath';
import { impliedWind, WEATHER_PROFILES } from '../apps/town-web/src/world/weatherProfiles';
import {
  fromWmoCode,
  openMeteoUrl,
  parseOpenMeteo,
  windFromKmh,
} from '../apps/town-web/src/world/weatherApi';
import {
  coerceWeather,
  easeWorldParams,
  mixHex,
  resolveWorld,
} from '../apps/town-web/src/world/worldResolve';
import {
  SEASON_ORDER,
  WEATHER_ORDER,
  type SeasonKey,
  type WeatherKey,
} from '../apps/town-web/src/world/worldTypes';

const SEASONS = SEASON_ORDER as SeasonKey[];
const WEATHERS = WEATHER_ORDER as WeatherKey[];

/** One channel of a packed hex colour, by shift: 16 = red, 8 = green, 0 = blue. */
function channel(hex: number, shift: number): number {
  return (hex >> shift) & 255;
}

describe('sun path', () => {
  it('has the sun above the horizon at noon and below it at midnight, in every season', () => {
    for (const season of SEASONS) {
      expect(sunPosition(12, season).elevation).toBeGreaterThan(30);
      expect(sunPosition(0, season).elevation).toBeLessThan(0);
    }
  });

  it('makes winter days shorter than summer days', () => {
    expect(dayLength('winter')).toBeLessThan(dayLength('summer'));
    expect(sunriseHour('winter')).toBeGreaterThan(sunriseHour('summer'));
    expect(sunsetHour('winter')).toBeLessThan(sunsetHour('summer'));
  });

  it('crosses the horizon exactly at sunrise and sunset', () => {
    for (const season of SEASONS) {
      expect(Math.abs(sunPosition(sunriseHour(season), season).elevation)).toBeLessThan(0.5);
      expect(Math.abs(sunPosition(sunsetHour(season), season).elevation)).toBeLessThan(0.5);
    }
  });

  it('keeps the key light above the horizon at every hour, so something always casts shadows', () => {
    for (const season of SEASONS) {
      for (let h = 0; h < 24; h += 0.25) {
        const key = keyLightPosition(h, season);
        expect(key.elevation).toBeGreaterThan(0);
        // A light source above ~40° cannot share a frame with the ground through a 40° lens.
        expect(key.elevation).toBeLessThanOrEqual(34);
      }
    }
  });

  it('moves the key light across the day rather than leaving it fixed', () => {
    const morning = keyLightPosition(8, 'summer');
    const evening = keyLightPosition(18, 'summer');
    expect(Math.abs(morning.azimuth - evening.azimuth)).toBeGreaterThan(30);
  });

  it('wraps hours outside 0..24 instead of producing garbage', () => {
    expect(sunPosition(25, 'summer')).toEqual(sunPosition(1, 'summer'));
    expect(sunPosition(-1, 'summer')).toEqual(sunPosition(23, 'summer'));
  });

  it('reads the local hour and the season from a Date', () => {
    expect(hourOfDay(new Date(2026, 5, 1, 13, 30))).toBeCloseTo(13.5, 5);
    expect(seasonOfMonth(0)).toBe('winter');
    expect(seasonOfMonth(3)).toBe('spring');
    expect(seasonOfMonth(6)).toBe('summer');
    expect(seasonOfMonth(9)).toBe('autumn');
    expect(seasonOfMonth(11)).toBe('winter');
  });
});

describe('night factor', () => {
  it('is 0 in full daylight, 1 in full night, and strictly between in twilight', () => {
    expect(nightFactor(30)).toBe(0);
    expect(nightFactor(-20)).toBe(1);
    const mid = nightFactor(0);
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(1);
  });

  it('is monotonic: it never gets darker as the sun rises', () => {
    let last = 1;
    for (let e = -20; e <= 30; e += 0.5) {
      const n = nightFactor(e);
      expect(n).toBeLessThanOrEqual(last + 1e-9);
      last = n;
    }
  });
});

describe('resolveWorld over the whole matrix', () => {
  const states = [];
  for (const season of SEASONS) {
    for (const weather of WEATHERS) {
      for (let hour = 0; hour < 24; hour += 1) {
        states.push({ hour, weather, season, wind: impliedWind(weather) });
      }
    }
  }

  it('covers 672 states', () => {
    expect(states.length).toBe(672);
  });

  it('never produces a number that is not finite', () => {
    for (const state of states) {
      const p = resolveWorld(state);
      for (const [key, value] of Object.entries(p)) {
        if (typeof value === 'number') {
          expect(Number.isFinite(value), `${key} at ${JSON.stringify(state)}`).toBe(true);
        }
      }
    }
  });

  it('keeps every 0..1 parameter inside its range', () => {
    const bounded = [
      'sunDisc',
      'sunHalo',
      'stars',
      'cloudCover',
      'rayOpacity',
      'precipAmount',
      'wetness',
      'snowCover',
      'lightning',
      'waterFrozen',
      'fireflies',
      'turfTintAmount',
      'ambientAmount',
      'wind',
      'waterReflect',
      'waterLight',
    ] as const;
    for (const state of states) {
      const p = resolveWorld(state);
      for (const key of bounded) {
        expect(p[key], `${key} at ${JSON.stringify(state)}`).toBeGreaterThanOrEqual(0);
        expect(p[key], `${key} at ${JSON.stringify(state)}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('never shows the sun disc and the stars at the same time', () => {
    for (const state of states) {
      const p = resolveWorld(state);
      expect(p.sunDisc * p.stars).toBeLessThan(0.01);
    }
  });

  it('never shows both rain and snow falling', () => {
    for (const state of states) {
      const p = resolveWorld(state);
      if (p.precipAmount > 0) expect(['rain', 'snow']).toContain(p.precipKind);
      else expect(p.precipKind).toBe('none');
    }
  });

  it('keeps the key light brighter than nothing at every state', () => {
    for (const state of states) {
      expect(resolveWorld(state).sunIntensity).toBeGreaterThan(0);
    }
  });

  it('dims the sun under cloud, in every season and at every hour', () => {
    for (const season of SEASONS) {
      for (const hour of [6, 9, 12, 15, 18]) {
        const clear = resolveWorld({ hour, weather: 'clear', season, wind: 0.2 });
        const storm = resolveWorld({ hour, weather: 'storm', season, wind: 0.95 });
        expect(storm.sunIntensity).toBeLessThan(clear.sunIntensity);
      }
    }
  });

  it('thickens the fog in fog and thins it in clear weather', () => {
    for (const season of SEASONS) {
      const clear = resolveWorld({ hour: 12, weather: 'clear', season, wind: 0.2 });
      const fog = resolveWorld({ hour: 12, weather: 'fog', season, wind: 0.05 });
      expect(fog.fogDensity).toBeGreaterThan(clear.fogDensity * 4);
    }
  });

  it('wets the ground when it rains and not when it is clear', () => {
    expect(
      resolveWorld({ hour: 12, weather: 'rain', season: 'summer', wind: 0.5 }).wetness,
    ).toBeGreaterThan(0.5);
    expect(resolveWorld({ hour: 12, weather: 'clear', season: 'summer', wind: 0.2 }).wetness).toBe(
      0,
    );
  });

  it('only lets snow lie in winter, or when it is actually snowing', () => {
    expect(
      resolveWorld({ hour: 12, weather: 'clear', season: 'summer', wind: 0.2 }).snowCover,
    ).toBe(0);
    expect(
      resolveWorld({ hour: 12, weather: 'clear', season: 'winter', wind: 0.2 }).snowCover,
    ).toBeGreaterThan(0.5);
    expect(
      resolveWorld({ hour: 12, weather: 'snow', season: 'autumn', wind: 0.3 }).snowCover,
    ).toBeGreaterThan(0);
  });

  it('puts fireflies out on summer nights only, and not in the rain', () => {
    expect(
      resolveWorld({ hour: 22, weather: 'clear', season: 'summer', wind: 0.2 }).fireflies,
    ).toBeGreaterThan(0.5);
    expect(
      resolveWorld({ hour: 12, weather: 'clear', season: 'summer', wind: 0.2 }).fireflies,
    ).toBe(0);
    expect(
      resolveWorld({ hour: 22, weather: 'clear', season: 'winter', wind: 0.2 }).fireflies,
    ).toBe(0);
    expect(
      resolveWorld({ hour: 22, weather: 'rain', season: 'summer', wind: 0.5 }).fireflies,
    ).toBe(0);
  });

  it('lights the windows at night and leaves them dark at noon in clear weather', () => {
    const noon = resolveWorld({ hour: 12, weather: 'clear', season: 'summer', wind: 0.2 });
    const midnight = resolveWorld({ hour: 0, weather: 'clear', season: 'summer', wind: 0.2 });
    expect(noon.windowGlow).toBeLessThan(0.05);
    expect(midnight.windowGlow).toBeGreaterThan(1);
  });

  it('switches the lamps on early when the weather is gloomy', () => {
    const clearNoon = resolveWorld({ hour: 12, weather: 'clear', season: 'summer', wind: 0.2 });
    const stormNoon = resolveWorld({ hour: 12, weather: 'storm', season: 'summer', wind: 0.95 });
    expect(stormNoon.lampGlow).toBeGreaterThan(clearNoon.lampGlow);
  });

  it('shows light shafts at golden hour and not at noon', () => {
    const noon = resolveWorld({ hour: 12, weather: 'clear', season: 'summer', wind: 0.2 });
    const dusk = resolveWorld({ hour: 18.5, weather: 'clear', season: 'summer', wind: 0.2 });
    expect(noon.rayOpacity).toBeLessThan(0.01);
    expect(dusk.rayOpacity).toBeGreaterThan(0.02);
  });

  it('makes the mist carry more light shafts than clear air does', () => {
    const clear = resolveWorld({ hour: 18.5, weather: 'clear', season: 'summer', wind: 0.2 });
    const fog = resolveWorld({ hour: 18.5, weather: 'fog', season: 'summer', wind: 0.05 });
    expect(fog.rayOpacity).toBeGreaterThan(clear.rayOpacity);
  });

  it('freezes the lake in winter and not in summer', () => {
    expect(
      resolveWorld({ hour: 12, weather: 'clear', season: 'winter', wind: 0.2 }).waterFrozen,
    ).toBeGreaterThan(0.5);
    expect(
      resolveWorld({ hour: 12, weather: 'clear', season: 'summer', wind: 0.2 }).waterFrozen,
    ).toBe(0);
  });

  it('drifts clouds faster as the wind rises', () => {
    const calm = resolveWorld({ hour: 12, weather: 'cloudy', season: 'summer', wind: 0.1 });
    const gale = resolveWorld({ hour: 12, weather: 'cloudy', season: 'summer', wind: 1 });
    expect(gale.cloudSpeed).toBeGreaterThan(calm.cloudSpeed);
  });

  it('gives every season a different look', () => {
    const seen = new Set(
      SEASONS.map((season) => {
        const p = resolveWorld({ hour: 12, weather: 'clear', season, wind: 0.2 });
        return `${p.leafA}-${p.leafB}-${p.leafC}-${p.turfTint}`;
      }),
    );
    expect(seen.size).toBe(SEASONS.length);
  });
});

describe('profiles', () => {
  it('defines a profile for every weather and every season', () => {
    for (const key of WEATHERS) expect(WEATHER_PROFILES[key]).toBeDefined();
    for (const key of SEASONS) expect(SEASON_PROFILES[key]).toBeDefined();
  });

  it('implies a stronger wind for a storm than for fog', () => {
    expect(impliedWind('storm')).toBeGreaterThan(impliedWind('rain'));
    expect(impliedWind('rain')).toBeGreaterThan(impliedWind('fog'));
  });

  it('refuses snow in high summer', () => {
    expect(coerceWeather('snow', 'summer')).toBe('rain');
    expect(coerceWeather('snow', 'winter')).toBe('snow');
    expect(coerceWeather('rain', 'summer')).toBe('rain');
  });
});

describe('mixHex', () => {
  it('returns the endpoints at 0 and 1 and clamps outside', () => {
    expect(mixHex(0x000000, 0xffffff, 0)).toBe(0x000000);
    expect(mixHex(0x000000, 0xffffff, 1)).toBe(0xffffff);
    expect(mixHex(0x000000, 0xffffff, 2)).toBe(0xffffff);
    expect(mixHex(0x000000, 0xffffff, -1)).toBe(0x000000);
  });

  it('blends each channel independently', () => {
    expect(mixHex(0xff0000, 0x0000ff, 0.5)).toBe(0x800080);
  });
});

describe('easeWorldParams', () => {
  const from = resolveWorld({ hour: 12, weather: 'clear', season: 'summer', wind: 0.2 });
  const to = resolveWorld({ hour: 23, weather: 'storm', season: 'winter', wind: 0.95 });

  it('moves towards the target without overshooting it', () => {
    let p = from;
    for (let i = 0; i < 200; i += 1) {
      const next = easeWorldParams(p, to, 0.016);
      expect(next.sunIntensity).toBeLessThanOrEqual(p.sunIntensity + 1e-9);
      expect(next.sunIntensity).toBeGreaterThanOrEqual(to.sunIntensity - 1e-9);
      expect(next.fogDensity).toBeGreaterThanOrEqual(p.fogDensity - 1e-12);
      p = next;
    }
  });

  it('converges on the target given enough time', () => {
    // The carry map is what the scene passes, so this is the real convergence behaviour.
    const carry = new Map<string, [number, number, number]>();
    let p = from;
    for (let i = 0; i < 600; i += 1) p = easeWorldParams(p, to, 0.016, 1.6, carry);
    expect(p.sunIntensity).toBeCloseTo(to.sunIntensity, 2);
    expect(p.snowCover).toBeCloseTo(to.snowCover, 2);
    for (const shift of [16, 8, 0]) {
      const diff = Math.abs(channel(p.skyTop, shift) - channel(to.skyTop, shift));
      expect(diff).toBeLessThanOrEqual(2);
    }
  });

  it('keeps easing a colour all the way to its target instead of stalling', () => {
    // The regression this guards: rounding each channel to an integer every frame means that once
    // the remaining distance is under half a step, the rounding returns the same value and the
    // colour freezes mid-blend while every other parameter keeps moving. The carry map holds the
    // fractions so the last steps are still taken.
    const carry = new Map<string, [number, number, number]>();
    let p = from;
    const seen = new Set<number>();
    for (let i = 0; i < 600; i += 1) {
      p = easeWorldParams(p, to, 0.016, 1.6, carry);
      seen.add(p.skyTop);
    }
    // A stalled ease would visit a handful of values and then stop.
    expect(seen.size).toBeGreaterThan(40);
    expect(p.skyTop).toBe(to.skyTop);
  });

  it('eases colours channel by channel, so no transition passes through a wrong hue', () => {
    // 0x2f6fd0 → 0x161a24. Interpolating these as single integers would carry the red channel's
    // large change into green and blue, and the midpoint would be a colour neither endpoint is
    // anywhere near.
    const carry = new Map<string, [number, number, number]>();
    const mid = easeWorldParams(from, to, 0.2, 40, carry).skyTop;
    for (const shift of [16, 8, 0]) {
      const got = channel(mid, shift);
      const lo = Math.min(channel(from.skyTop, shift), channel(to.skyTop, shift));
      const hi = Math.max(channel(from.skyTop, shift), channel(to.skyTop, shift));
      expect(got).toBeGreaterThanOrEqual(lo - 1);
      expect(got).toBeLessThanOrEqual(hi + 1);
    }
  });

  it('switches discrete kinds at once rather than easing them', () => {
    const next = easeWorldParams(from, to, 0.001);
    expect(next.precipKind).toBe(to.precipKind);
    expect(next.ambientKind).toBe(to.ambientKind);
  });

  it('does not explode on a long frame', () => {
    const next = easeWorldParams(from, to, 5);
    expect(Number.isFinite(next.sunIntensity)).toBe(true);
    expect(next.sunIntensity).toBeLessThanOrEqual(from.sunIntensity + 1e-9);
  });
});

describe('weather API mapping', () => {
  it('maps every WMO code to something the scene can draw', () => {
    for (let code = 0; code <= 99; code += 1) {
      expect(WEATHERS).toContain(fromWmoCode(code));
    }
  });

  it('maps the codes that matter to the right state', () => {
    expect(fromWmoCode(0)).toBe('clear');
    expect(fromWmoCode(2)).toBe('cloudy');
    expect(fromWmoCode(3)).toBe('overcast');
    expect(fromWmoCode(45)).toBe('fog');
    expect(fromWmoCode(61)).toBe('rain');
    expect(fromWmoCode(71)).toBe('snow');
    expect(fromWmoCode(95)).toBe('storm');
  });

  it('scales wind into 0..1 and clamps it', () => {
    expect(windFromKmh(0)).toBe(0);
    expect(windFromKmh(30)).toBeCloseTo(0.5, 5);
    expect(windFromKmh(200)).toBe(1);
    expect(windFromKmh(-5)).toBe(0);
  });

  it('reads an Open-Meteo payload', () => {
    const report = parseOpenMeteo({
      current: {
        temperature_2m: 7.4,
        weather_code: 61,
        wind_speed_10m: 18,
        time: '2026-12-08T09:00',
      },
    });
    expect(report).not.toBeNull();
    expect(report?.weather).toBe('rain');
    expect(report?.temperatureC).toBeCloseTo(7.4, 5);
    expect(report?.wind).toBeCloseTo(0.3, 5);
    expect(report?.source).toBe('open-meteo');
  });

  it('returns null rather than guessing when the payload has no weather code', () => {
    expect(parseOpenMeteo(null)).toBeNull();
    expect(parseOpenMeteo({})).toBeNull();
    expect(parseOpenMeteo({ current: { temperature_2m: 5 } })).toBeNull();
  });

  it('survives a payload whose optional fields are the wrong type', () => {
    const report = parseOpenMeteo({
      current: { weather_code: 0, temperature_2m: 'warm', wind_speed_10m: null },
    });
    expect(report?.weather).toBe('clear');
    expect(report?.temperatureC).toBeNull();
    expect(report?.wind).toBeNull();
  });

  it('builds a URL carrying only the coordinates and the fields it asks for', () => {
    const url = openMeteoUrl(31.23, 121.47);
    expect(url).toContain('latitude=31.23');
    expect(url).toContain('longitude=121.47');
    expect(url).toContain('weather_code');
    // No key anywhere: the provider is called without credentials, which is why it can be used
    // without anything to buy or to leak.
    expect(url).not.toMatch(/key|token|secret|apikey/i);
  });
});
