/**
 * The live weather the town is dressed in.
 *
 * The browser never talks to a weather provider directly. Two reasons: a provider that needs a key
 * would have to carry it into the bundle, where anyone can read it, and a browser calling a third
 * party from every visitor's machine leaks the town's location to that provider. The server does
 * the call and hands back the seven states the scene can draw.
 *
 * Configuration is entirely in the environment — no key is ever written into source or into a
 * config file:
 *
 *   TOWN_WEATHER_PROVIDER   open-meteo (default, needs no key) | none
 *   TOWN_WEATHER_LAT        latitude, e.g. 31.23
 *   TOWN_WEATHER_LON        longitude, e.g. 121.47
 *   TOWN_WEATHER_API_KEY    only for a provider that requires one; read here, never returned
 *   TOWN_WEATHER_CACHE_SEC  how long a reading is reused, default 600
 *
 * With no coordinates set the route answers 204 and the client keeps whatever weather the user
 * chose. A town that cannot reach a provider should look the way it did a second ago, not broken.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { TownServerContext } from '../context.js';

/** The states the scene can draw. Anything else is a client bug or a provider we do not know. */
const WeatherKeySchema = z.enum(['clear', 'cloudy', 'overcast', 'rain', 'storm', 'snow', 'fog']);

const ReportSchema = z.object({
  weather: WeatherKeySchema,
  temperatureC: z.number().nullable(),
  wind: z.number().nullable(),
  source: z.string(),
  observedAt: z.string(),
});

export type WeatherReportDto = z.infer<typeof ReportSchema>;

/**
 * Open-Meteo's WMO weather interpretation codes.
 *
 * Duplicated from the client's mapping on purpose: the client must never be trusted to normalise
 * a provider's answer, because a client that has been tampered with could otherwise put the town
 * into a state the server did not choose.
 */
function fromWmoCode(code: number): WeatherReportDto['weather'] {
  if (code === 0 || code === 1) return 'clear';
  if (code === 2) return 'cloudy';
  if (code === 3) return 'overcast';
  if (code === 45 || code === 48) return 'fog';
  if ((code >= 51 && code <= 57) || (code >= 61 && code <= 67) || (code >= 80 && code <= 82)) {
    return 'rain';
  }
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95) return 'storm';
  return 'cloudy';
}

function windFromKmh(kmh: number): number {
  const v = kmh / 60;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export interface WeatherProvider {
  readonly name: string;
  fetchReport(): Promise<WeatherReportDto | null>;
}

/**
 * Open-Meteo: no key, no account, free tier.
 *
 * The default because it means the integration can be switched on by setting two coordinates and
 * nothing else — nothing to buy, nothing to leak, nothing to rotate.
 */
class OpenMeteoProvider implements WeatherProvider {
  readonly name = 'open-meteo';

  constructor(
    private readonly lat: number,
    private readonly lon: number,
    private readonly apiKey: string | undefined,
  ) {}

  async fetchReport(): Promise<WeatherReportDto | null> {
    const params = new URLSearchParams({
      latitude: String(this.lat),
      longitude: String(this.lon),
      current: 'temperature_2m,weather_code,wind_speed_10m',
      timezone: 'auto',
    });
    // Only sent when configured. The key travels in a query string because that is what this
    // provider's API expects; it is never logged and never returned to the client.
    if (this.apiKey) params.set('apikey', this.apiKey);

    const response = await fetch(`https://api.open-meteo.com/v1/forecast?${params.toString()}`, {
      signal: AbortSignal.timeout(8000),
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      current?: { temperature_2m?: number; weather_code?: number; wind_speed_10m?: number; time?: string };
    };
    const cur = body.current;
    // No weather code means no reading. Guessing would put the town in a state nobody chose.
    if (!cur || typeof cur.weather_code !== 'number') return null;
    return {
      weather: fromWmoCode(cur.weather_code),
      temperatureC: typeof cur.temperature_2m === 'number' ? cur.temperature_2m : null,
      wind: typeof cur.wind_speed_10m === 'number' ? windFromKmh(cur.wind_speed_10m) : null,
      source: this.name,
      observedAt: cur.time ?? new Date().toISOString(),
    };
  }
}

/**
 * Build the provider from the environment, or null when there is nothing to call.
 *
 * Coordinates are required: a weather reading for an unspecified place is meaningless, and a
 * wrong guess would dress the town in weather from somewhere the user is not.
 */
export function createWeatherProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): WeatherProvider | null {
  const provider = (env['TOWN_WEATHER_PROVIDER'] ?? 'open-meteo').toLowerCase();
  if (provider === 'none' || provider === '') return null;

  const lat = Number(env['TOWN_WEATHER_LAT']);
  const lon = Number(env['TOWN_WEATHER_LON']);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || lon === 0) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;

  if (provider === 'open-meteo') {
    const key = env['TOWN_WEATHER_API_KEY'];
    return new OpenMeteoProvider(lat, lon, key && key.length > 0 ? key : undefined);
  }
  // An unknown provider name is a configuration mistake. Returning null leaves the town on the
  // weather the user chose rather than failing every request.
  return null;
}

export function registerWorldRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  const provider = createWeatherProviderFromEnv();
  const cacheSec = Number(process.env['TOWN_WEATHER_CACHE_SEC'] ?? 600);
  const ttlMs = Number.isFinite(cacheSec) && cacheSec > 0 ? cacheSec * 1000 : 600_000;

  let cached: { at: number; report: WeatherReportDto } | null = null;
  let inflight: Promise<WeatherReportDto | null> | null = null;

  /**
   * The town, as the socket would push it, over REST.
   *
   * A paired phone can reach this path (see the device allowlist); it is the
   * same projection `WORLD_SNAPSHOT` carries, so the pixel screen can paint
   * before its socket is open and after every reconnect. Nothing here is
   * privileged: zone geometry and agent states are already public to any paired
   * device over `town.visual.stream`.
   */
  app.get('/api/world/snapshot', async () => {
    const [zonesRes, agentsRes, leasesRes] = await Promise.all([
      ctx.pool.query(
        `SELECT zone_id, display_name, category, adapter_type, grid_x, grid_z,
                ui_schema_json -> 'building_style' AS building_style,
                runtime_status, max_action_slots,
                /*
                 * The console filters screen-relay candidates on this flag. It
                 * was absent from this projection, so every zone arrived without
                 * it and the relay selector could offer nothing but its
                 * fallback.
                 */
                has_gui_screen
         FROM zones
         ORDER BY category, zone_id`,
      ),
      ctx.pool.query(
        `SELECT agent_id, display_name, role, current_zone_id, lifecycle_state
         FROM agents
         WHERE archived_at IS NULL
         ORDER BY agent_id`,
      ),
      /*
       * Slot usage comes from live leases, not from a column: `zones` has no
       * `active_slots`, which is what made this endpoint answer 500 on its first
       * live call. `/api/zones` computes it the same way, so the phone and the
       * console report the same number.
       */
      ctx.pool.query<{ zone_id: string; active_count: string }>(
        `SELECT zone_id, COUNT(*)::text AS active_count
         FROM zone_leases
         WHERE released_at IS NULL AND plane = 'ACTION'
         GROUP BY zone_id`,
      ),
    ]);
    const activeByZone = new Map<string, number>();
    for (const row of leasesRes.rows) {
      activeByZone.set(row.zone_id, Number(row.active_count));
    }
    const zones = zonesRes.rows.map((row) => ({
      ...row,
      active_slots: activeByZone.get(String((row as { zone_id?: unknown }).zone_id)) ?? 0,
    }));
    return { zones, agents: agentsRes.rows };
  });

  app.get('/api/world/weather', async (_req, reply) => {
    if (!provider) {
      // 204: the route is fine, there is simply nothing configured. The client keeps its own
      // weather rather than treating this as an error.
      return reply.code(204).send();
    }

    const now = Date.now();
    if (cached && now - cached.at < ttlMs) {
      return cached.report;
    }

    // One call at a time. A weather API is a third party with a rate limit, and a page with
    // twenty tabs open should not be twenty requests a second.
    inflight ??= provider
      .fetchReport()
      .then((report) => {
        if (report) cached = { at: Date.now(), report };
        return report;
      })
      .catch(() => null)
      .finally(() => {
        inflight = null;
      });

    const report = await inflight;
    if (!report) {
      // Serve the last good reading if there is one; otherwise say nothing.
      return cached ? cached.report : reply.code(204).send();
    }
    // The shape is validated before it leaves, so a provider cannot inject fields the client
    // did not expect.
    return ReportSchema.parse(report);
  });

  // The town reports where it is, so the UI can say which reading it is showing. The coordinates
  // are not secrets — they are in the request the provider already saw.
  app.get('/api/world/location', async (_req, reply) => {
    if (!provider) return reply.code(204).send();
    const lat = Number(process.env['TOWN_WEATHER_LAT']);
    const lon = Number(process.env['TOWN_WEATHER_LON']);
    return { provider: provider.name, lat, lon };
  });
}
