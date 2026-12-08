/**
 * Runtime view of `system_configs`.
 *
 * `SYSTEM_CONFIG_DEFAULTS` is the factory table: the values a brand-new town
 * starts with. It is not the live value. Until now every service read the
 * defaults object directly, so editing `system_configs` (or the HUD settings
 * panel) changed nothing at all — 29 of the 49 parameters in spec chapter 11 had
 * no runtime consumer.
 *
 * `SystemConfigStore` publishes each loaded snapshot through
 * `configureRuntimeConfig`, and code reads `cfg(key)`. Modules that capture a
 * value at import time (they export it as a constant) register a refresher with
 * `onRuntimeConfigChange` so the exported binding is updated too.
 */
import { SYSTEM_CONFIG_DEFAULTS, type SystemConfigKey } from './defaults.js';

type Listener = () => void;

let overrides: Record<string, unknown> = Object.create(null);
const listeners = new Set<Listener>();

/** Only accept a value whose shape matches the factory default. */
function sameShape(defaultValue: unknown, candidate: unknown): boolean {
  if (Array.isArray(defaultValue)) return Array.isArray(candidate);
  if (defaultValue === null) return true;
  return typeof candidate === typeof defaultValue;
}

/**
 * Publishes one complete configuration snapshot.
 *
 * Called with the whole loaded snapshot, never per key: half a snapshot is how
 * you get two services agreeing on different versions of the same setting.
 */
export function configureRuntimeConfig(values: Record<string, unknown> | null | undefined): void {
  const next: Record<string, unknown> = Object.create(null);
  if (values) {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue;
      if (!(key in SYSTEM_CONFIG_DEFAULTS)) continue;
      const fallback = (SYSTEM_CONFIG_DEFAULTS as Record<string, unknown>)[key];
      // A wrong-typed row must not take the town down; the factory value wins.
      if (!sameShape(fallback, value)) continue;
      next[key] = value;
    }
  }
  overrides = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A refresher must never break configuration loading.
    }
  }
}

/** The live value for a key: the configured one when valid, otherwise the factory default. */
export function cfg<K extends SystemConfigKey>(key: K): (typeof SYSTEM_CONFIG_DEFAULTS)[K] {
  const value = overrides[key];
  return (value === undefined ? SYSTEM_CONFIG_DEFAULTS[key] : value) as (typeof SYSTEM_CONFIG_DEFAULTS)[K];
}

/** Registers a refresher for every `configureRuntimeConfig` call. */
export function onRuntimeConfigChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test hook: drops all overrides back to the factory table. */
export function resetRuntimeConfig(): void {
  configureRuntimeConfig(null);
}