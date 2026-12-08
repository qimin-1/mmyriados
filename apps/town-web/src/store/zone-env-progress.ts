import { create } from 'zustand';

/**
 * Progress of the post-restore zone environment rebuild (spec 8.3 #12).
 *
 * A restore deliberately ships no `node_modules` / `.venv`, so the server
 * replays installs for every zone afterwards and reports each step on
 * `town.visual.stream`. Those frames used to arrive with no consumer at all:
 * the restore returned a success payload and the owner watched nothing happen
 * for several minutes.
 *
 * Kept in its own store rather than `townStore` because this is one-shot
 * maintenance state, not town state, and the town store sits at the 800-line
 * architecture rail.
 */
export interface ZoneEnvProgress {
  readonly active: boolean;
  readonly done: number;
  readonly total: number;
  readonly current: string | null;
  readonly status: string | null;
  readonly rebuilt: number;
  readonly failed: number;
  readonly missingToolchain: number;
}

const IDLE: ZoneEnvProgress = {
  active: false,
  done: 0,
  total: 0,
  current: null,
  status: null,
  rebuilt: 0,
  failed: 0,
  missingToolchain: 0,
};

/** How long a finished bar stays up before it clears itself. */
const FINISHED_LINGER_MS = 6_000;

interface ZoneEnvProgressState {
  progress: ZoneEnvProgress;
  apply: (type: string, payload: Record<string, unknown>) => void;
}

let clearTimer: ReturnType<typeof setTimeout> | null = null;

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export const useZoneEnvProgress = create<ZoneEnvProgressState>((set, get) => ({
  progress: IDLE,

  apply: (type, payload) => {
    if (clearTimer) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }

    if (type === 'ZONE_ENV_REBUILD_STARTED') {
      set({
        progress: {
          ...IDLE,
          active: true,
          total: num(payload['total'], 0),
        },
      });
      return;
    }

    if (type === 'ZONE_ENV_REBUILD_PROGRESS') {
      const prev = get().progress;
      set({
        progress: {
          ...prev,
          active: true,
          // A progress frame can arrive before STARTED after a reconnect; the
          // frame carries its own counters so the bar is still correct.
          done: num(payload['done'], prev.done),
          total: num(payload['total'], prev.total),
          current: str(payload['zoneDir']),
          status: str(payload['status']),
        },
      });
      return;
    }

    if (type === 'ZONE_ENV_REBUILD_FINISHED') {
      const prev = get().progress;
      set({
        progress: {
          ...prev,
          active: false,
          done: prev.total,
          current: null,
          status: 'FINISHED',
          rebuilt: num(payload['rebuilt'], 0),
          failed: num(payload['failed'], 0),
          missingToolchain: num(payload['missingToolchain'], 0),
        },
      });
      clearTimer = setTimeout(() => {
        set({ progress: IDLE });
        clearTimer = null;
      }, FINISHED_LINGER_MS);
    }
  },
}));

/**
 * Feeds one websocket frame into the rebuild bar.
 *
 * Returns true when the frame belonged here, so the caller can keep its own
 * dispatch readable. Never throws — a malformed frame must not break the socket.
 */
export function applyZoneEnvFrame(type: string, payload: Record<string, unknown>): boolean {
  if (
    type !== 'ZONE_ENV_REBUILD_STARTED' &&
    type !== 'ZONE_ENV_REBUILD_PROGRESS' &&
    type !== 'ZONE_ENV_REBUILD_FINISHED'
  ) {
    return false;
  }
  useZoneEnvProgress.getState().apply(type, payload);
  return true;
}