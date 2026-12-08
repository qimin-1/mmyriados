import { useZoneEnvProgress } from '../store/zone-env-progress';

/**
 * Top-of-screen progress for the post-restore dependency rebuild (spec 8.3 #12).
 *
 * Renders only while a rebuild is running and for a few seconds after it ends,
 * so it never becomes permanent chrome. The server drives every number here;
 * the bar does not invent progress.
 */
export function ZoneEnvRebuildBar() {
  const progress = useZoneEnvProgress((s) => s.progress);
  const visible = progress.active || progress.status === 'FINISHED';
  if (!visible) return null;

  const percent =
    progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
  const failed = progress.failed > 0;
  const missing = progress.missingToolchain > 0;

  return (
    <div
      className="pointer-events-none fixed left-1/2 top-0 z-50 w-[min(92vw,520px)] -translate-x-1/2 rounded-b-lg border border-t-0 border-cyan-400/30 bg-slate-950/90 px-3 py-2 text-[11px] text-slate-200 shadow-lg backdrop-blur"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-baseline justify-between gap-3 font-mono">
        <span className="tracking-wide text-cyan-200">区域环境重建</span>
        <span className="text-slate-300">
          {progress.done}/{progress.total}
        </span>
      </div>

      <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-slate-700/70">
        <div
          className={`h-full rounded-full transition-[width] duration-300 ${
            failed ? 'bg-amber-400' : 'bg-cyan-400'
          }`}
          style={{ width: `${percent}%` }}
        />
      </div>

      <div className="mt-1 flex items-center justify-between gap-3 font-mono text-[10px] text-slate-400">
        <span className="truncate">
          {progress.active ? (progress.current ?? '—') : '完成'}
          {progress.active && progress.status ? ` · ${progress.status}` : ''}
        </span>
        {progress.status === 'FINISHED' ? (
          <span className={failed || missing ? 'text-amber-300' : 'text-emerald-300'}>
            重装 {progress.rebuilt} · 失败 {progress.failed} · 缺工具链 {progress.missingToolchain}
          </span>
        ) : null}
      </div>
    </div>
  );
}