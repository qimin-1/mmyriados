/**
 * The bridge between the world model and the scene.
 *
 * The model resolves (hour, weather, season, wind) into one flat parameter set; the scene draws
 * whatever set it is handed. This hook is the only place the two meet: it resolves the target,
 * eases the live set towards it a frame at a time, and hands the live set to the scene through a
 * ref. Nothing in the scene subscribes to the store, so a clock tick that changes the hour does
 * not re-render a single component — the lighting just moves.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';

import { useTownStore } from '../store/townStore';
import { hourOfDay } from './sunPath';
import { impliedWind } from './weatherProfiles';
import { easeWorldParams, resolveWorld } from './worldResolve';
import type { WorldParams } from './worldTypes';

/** How often the hour is re-read from the real clock. A minute is plenty. */
const CLOCK_TICK_MS = 20_000;
/** How often a live weather provider is polled. */
const WEATHER_POLL_MS = 300_000;

/** Live world state, read by the scene through a ref rather than through a re-render. */
export interface WorldState {
  params: WorldParams;
  /** Seconds since the scene started, for the easing. */
  lastTime: number;
}

export function useWorld(): { ref: React.RefObject<WorldState>; params: WorldParams } {
  const hour = useTownStore((s) => s.hour);
  const weather = useTownStore((s) => s.weather);
  const season = useTownStore((s) => s.season);
  const windOverride = useTownStore((s) => s.windOverride);
  const followClock = useTownStore((s) => s.followClock);
  const followWeather = useTownStore((s) => s.followWeather);
  const setHour = useTownStore((s) => s.setHour);
  const refreshWeather = useTownStore((s) => s.refreshWeather);

  const wind = windOverride ?? impliedWind(weather);

  const target = useMemo(
    () => resolveWorld({ hour, weather, season, wind }),
    [hour, weather, season, wind],
  );

  // The live set starts at the target, so the first frame is already correct rather than easing
  // in from whatever the previous state happened to be.
  const ref = useRef<WorldState>({ params: target, lastTime: 0 });

  // Follow the real clock. Polled rather than driven by a per-frame Date.now(): the hour only
  // needs to be right to the minute, and re-rendering on every frame to move the sun by a
  // fraction of a degree would be waste.
  useEffect(() => {
    if (!followClock) return;
    const tick = (): void => setHour(hourOfDay(new Date()));
    tick();
    const id = window.setInterval(tick, CLOCK_TICK_MS);
    return () => window.clearInterval(id);
  }, [followClock, setHour]);

  // Poll the live weather provider, but only while the user has asked the town to follow it.
  useEffect(() => {
    if (!followWeather) return;
    void refreshWeather();
    const id = window.setInterval(() => void refreshWeather(), WEATHER_POLL_MS);
    return () => window.clearInterval(id);
  }, [followWeather, refreshWeather]);

  // One shared map carries the fractional colour channels between frames; without it the colour
  // easing stalls a few steps short of its target.
  const carry = useMemo(() => new Map<string, [number, number, number]>(), []);

  useFrame((state) => {
    const st = ref.current;
    const now = state.clock.elapsedTime;
    const dt = Math.max(0, now - st.lastTime);
    st.lastTime = now;
    st.params = easeWorldParams(st.params, target, dt, 1.6, carry);
  });

  return { ref, params: target };
}
