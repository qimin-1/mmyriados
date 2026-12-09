/**
 * Import the models a provider reports, after searching and selecting.
 *
 * "拉模型" previously refreshed a cache and raised a toast — the operator saw
 * "found 24 models" and had no way to put any of them into `api_models`. The
 * batch route exists (`POST /api/models/batch`), so this is the screen it was
 * written for: filter by name, tick the ones to keep, import them in one call,
 * and see per-model results.
 */
import { useMemo, useState, type ReactElement } from 'react';

import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';

export interface ModelImportDialogProps {
  readonly endpointId: string;
  readonly endpointName: string;
  readonly models: ReadonlyArray<{ id: string; displayName?: string; contextLimit?: number }>;
  readonly onClose: () => void;
  readonly onImported: () => void;
}

export function ModelImportDialog({
  endpointId,
  endpointName,
  models,
  onClose,
  onImported,
}: ModelImportDialogProps): ReactElement {
  const addToast = useTownStore((s) => s.addToast);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<
    Array<{ modelName: string; ok: boolean; message?: string }>
  >([]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return models;
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(needle) ||
        (m.displayName ?? '').toLowerCase().includes(needle),
    );
  }, [models, query]);

  const allSelected = filtered.length > 0 && filtered.every((m) => selected.has(m.id));

  const toggle = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = (): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const m of filtered) next.delete(m.id);
      } else {
        for (const m of filtered) next.add(m.id);
      }
      return next;
    });
  };

  const handleImport = async (): Promise<void> => {
    if (selected.size === 0) return;
    setBusy(true);
    try {
      const picked = models
        .filter((m) => selected.has(m.id))
        .map((m) => ({
          modelName: m.id,
          ...(m.displayName ? { displayName: m.displayName } : {}),
          ...(m.contextLimit ? { contextLimit: m.contextLimit } : {}),
        }));
      const res = await townApi.batchCreateModels(endpointId, picked);
      const byName = new Map(res.results.map((r) => [r.modelName, r]));
      const rows = picked.map((m) => {
        const hit = byName.get(m.modelName);
        return {
          modelName: m.modelName,
          ok: Boolean(hit?.ok),
          ...(hit?.ok ? {} : { message: hit?.error ?? '未导入' }),
        };
      });
      setResults(rows);
      const okCount = rows.filter((r) => r.ok).length;
      addToast({
        title: okCount > 0 ? '已导入' : '未导入任何模型',
        message: `${String(okCount)}/${String(rows.length)} 个模型进入 api_models`,
        level: okCount > 0 ? 'info' : 'error',
      });
      if (okCount > 0) onImported();
    } catch (err) {
      addToast({
        title: '批量导入失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="holo-glass rounded-2xl w-full max-w-2xl max-h-[80vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-2.5 border-b border-slate-700/70 flex items-center justify-between gap-2">
          <div className="text-sm text-slate-100 truncate">
            导入模型 · <span className="font-mono text-cyan-300">{endpointName}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-2 py-1 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 cursor-pointer"
          >
            关闭
          </button>
        </div>

        <div className="px-4 py-2 flex items-center gap-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="按名称筛选"
            className="flex-1 rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-slate-100"
          />
          <button
            type="button"
            onClick={toggleAll}
            className="px-2.5 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-slate-200 cursor-pointer shrink-0"
          >
            {allSelected ? '取消全选' : '全选'}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto holo-scroll px-4 pb-2 space-y-1">
          {filtered.length === 0 && (
            <div className="text-slate-500 text-xs py-6 text-center">没有匹配的模型</div>
          )}
          {filtered.map((m) => (
            <label
              key={m.id}
              className="flex items-center gap-2 px-2 py-1.5 rounded-lg bg-slate-950/70 border border-slate-800 cursor-pointer"
            >
              <input
                type="checkbox"
                checked={selected.has(m.id)}
                onChange={() => toggle(m.id)}
                className="accent-cyan-400"
              />
              <span className="font-mono text-slate-100 truncate">{m.id}</span>
              {m.contextLimit ? (
                <span className="text-[10px] font-mono text-slate-500 shrink-0">
                  ctx {m.contextLimit.toLocaleString()}
                </span>
              ) : null}
            </label>
          ))}
        </div>

        {results.length > 0 && (
          <div className="px-4 pb-2 space-y-0.5 max-h-28 overflow-y-auto holo-scroll">
            {results.map((r) => (
              <div
                key={r.modelName}
                className={`text-[11px] font-mono ${r.ok ? 'text-emerald-300' : 'text-rose-300'}`}
              >
                {r.ok ? '✓' : '✗'} {r.modelName}
                {r.message ? ` — ${r.message}` : ''}
              </div>
            ))}
          </div>
        )}

        <div className="px-4 py-2.5 border-t border-slate-700/70 flex items-center justify-between gap-2">
          <span className="text-xs text-slate-400 font-mono">已选 {selected.size}</span>
          <button
            type="button"
            disabled={busy || selected.size === 0}
            onClick={() => void handleImport()}
            className="px-3 py-1.5 rounded-xl bg-sky-500 hover:bg-sky-400 on-accent font-semibold disabled:opacity-40 cursor-pointer"
          >
            {busy ? '导入中…' : '导入所选'}
          </button>
        </div>
      </div>
    </div>
  );
}