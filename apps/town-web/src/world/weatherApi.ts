/**
 * Turn a provider's answer into a `WeatherReport`.
 *
 * This is the seam where a real weather API will be plugged in. Nothing here knows about any
 * particular provider: it maps the vocabulary a provider uses onto the seven states the scene
 * can draw. A provider that reports something the scene cannot express (hail, sandstorm) is
 * mapped to the closest thing that is not a lie, and `source` records where the reading came
 * from so the UI can say so.
 *
 * No credentials. A provider needs an API key, and a key belongs in the server's environment, not
 * in the bundle: the browser calls `/api/world/weather`, the server calls the provider.
 */
import type { WeatherKey, WeatherReport } from './worldTypes';

/**
 * Open-Meteo's WMO weather interpretation codes, mapped to what the scene can draw.
 *
 * Open-Meteo is the default because it needs no API key and has a free tier, which means the
 * integration can be switched on without anything to buy. Any other provider can be added by
 * mapping its codes here.
 */
export function fromWmoCode(code: number): WeatherKey {
  if (code === 0 || code === 1) return 'clear';
  if (code === 2) return 'cloudy';
  if (code === 3) return 'overcast';
  if (code === 45 || code === 48) return 'fog';
  // 51-57 drizzle, 61-67 rain, 80-82 showers: all rain as far as the scene is concerned.
  if ((code >= 51 && code <= 57) || (code >= 61 && code <= 67) || (code >= 80 && code <= 82)) {
    return 'rain';
  }
  // 71-77 snow, 85-86 snow showers.
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  // 95 thunderstorm, 96/99 with hail.
  if (code >= 95) return 'storm';
  return 'cloudy';
}

/** Beaufort-ish wind speed in km/h to the scene's 0..1. 60 km/h is a gale. */
export function windFromKmh(kmh: number): number {
  const v = kmh / 60;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

interface OpenMeteoResponse {
  current?: {
    temperature_2m?: number;
    weather_code?: number;
    wind_speed_10m?: number;
    time?: string;
  };
}

/**
 * Read an Open-Meteo `/v1/forecast?current=...` payload.
 *
 * Returns null when the payload does not carry a weather code, rather than guessing: a scene
 * showing the wrong weather with confidence is worse than one showing the weather it had.
 */
export function parseOpenMeteo(payload: unknown): WeatherReport | null {
  const body = payload as OpenMeteoResponse | null;
  const cur = body?.current;
  if (!cur || typeof cur.weather_code !== 'number') return null;
  return {
    weather: fromWmoCode(cur.weather_code),
    temperatureC: typeof cur.temperature_2m === 'number' ? cur.temperature_2m : null,
    wind: typeof cur.wind_speed_10m === 'number' ? windFromKmh(cur.wind_speed_10m) : null,
    source: 'open-meteo',
    observedAt: cur.time ?? new Date().toISOString(),
  };
}

/** Build the Open-Meteo URL for a location. Latitude and longitude are not secrets. */
export function openMeteoUrl(lat: number, lon: number): string {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: 'temperature_2m,weather_code,wind_speed_10m',
    timezone: 'auto',
  });
  return `https://api.open-meteo.com/v1/forecast?${params.toString()}`;
}
