/**
 * Vault endpoint controls: cooldown countdown, unban, edit, delete, test chat.
 *
 * Every one of these had a backend route and a client method and no UI, so the
 * panel could add an endpoint and never touch it again. Grouped in their own
 * component rather than inlined in `VaultReactorView` so that file keeps its
 * room for the reactor and the ledger.
 */
import { useEffect, useMemo, useState, type ReactElement } from 'react';

import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { ApiEndpointRecord } from '../types/town';

export interface EndpointControlsProps {
  readonly endpoint: ApiEndpointRecord;
  /** Called after any mutation so the parent can reload. */
  readonly onChanged: () => void;
}

/** Seconds left on the cooldown, or 0 when there is none. */
export function cooldownRemainingSec(
  cooldownUntil: string | null | undefined,
  nowMs: number,
): number {
  if (!cooldownUntil) return 0;
  const until = Date.parse(cooldownUntil);
  if (Number.isNaN(until)) return 0;
  return Math.max(0, Math.ceil((until - nowMs) / 1000));
}

export function EndpointControls({ endpoint, onChanged }: EndpointControlsProps): ReactElement {
  const addToast = useTownStore((s) => s.addToast);
  const [now, setNow] = useState(() => Date.now());
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({
    displayName: endpoint.display_name,
    maxConcurrency: endpoint.max_concurrency ?? 5,
    dailyVirtualQuota: endpoint.daily_virtual_quota ?? 0,
  });

  const remaining = cooldownRemainingSec(endpoint.cooldown_until, now);

  // Tick only while a cooldown is running: a timer for every card forever is
  // pure waste in a panel that can hold a dozen endpoints.
  // A derived boolean used as the dependency, rather than the expression itself: React
  // compares by reference for objects but by value for primitives, and an inline expression
  // in the array is a fresh value each render.
  const cooling = remaining > 0;
  useEffect(() => {
    if (!cooling) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [cooling]);

  const isExpired = useMemo(
    () => Boolean(endpoint.cooldown_until) && remaining === 0,
    [endpoint.cooldown_until, remaining],
  );

  const handleUnban = async (): Promise<void> => {
    setBusy(true);
    try {
      await townApi.unbanEndpoint(endpoint.endpoint_id);
      addToast({ title: '已解封', message: endpoint.display_name, level: 'info' });
      onChanged();
    } catch (err) {
      addToast({
        title: '解封失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async (): Promise<void> => {
    setBusy(true);
    try {
      await townApi.updateEndpoint(endpoint.endpoint_id, {
        display_name: draft.displayName.trim(),
        max_concurrency: draft.maxConcurrency,
        daily_virtual_quota: draft.dailyVirtualQuota,
      });
      addToast({ title: '已保存', message: endpoint.endpoint_id, level: 'info' });
      setEditing(false);
      onChanged();
    } catch (err) {
      addToast({
        title: '保存失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = async (): Promise<void> => {
    setBusy(true);
    try {
      await townApi.updateEndpoint(endpoint.endpoint_id, { enabled: !endpoint.enabled });
      addToast({
        title: endpoint.enabled ? '已停用' : '已启用',
        message: endpoint.display_name,
        level: 'info',
      });
      onChanged();
    } catch (err) {
      addToast({
        title: '操作失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (): Promise<void> => {
    // Deletion takes its models and bindings with it; a single tap is not enough.
    if (!window.confirm(`删除中转站 ${endpoint.display_name}？其下模型与绑定会一并清除。`)) return;
    setBusy(true);
    try {
      await townApi.deleteEndpoint(endpoint.endpoint_id);
      addToast({ title: '已删除', message: endpoint.endpoint_id, level: 'info' });
      onChanged();
    } catch (err) {
      addToast({
        title: '删除失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <div className="mt-1.5 grid grid-cols-3 gap-1.5">
        <input
          value={draft.displayName}
          onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
          className="rounded-lg bg-slate-950 border border-slate-700 px-2 py-1 text-slate-100"
          placeholder="显示名"
        />
        <input
          type="number"
          min={1}
          max={100}
          value={draft.maxConcurrency}
          onChange={(e) => setDraft({ ...draft, maxConcurrency: Number(e.target.value) })}
          className="rounded-lg bg-slate-950 border border-slate-700 px-2 py-1 text-slate-100 font-mono"
          placeholder="并发上限"
        />
        <input
          type="number"
          min={0}
          value={draft.dailyVirtualQuota}
          onChange={(e) => setDraft({ ...draft, dailyVirtualQuota: Number(e.target.value) })}
          className="rounded-lg bg-slate-950 border border-slate-700 px-2 py-1 text-slate-100 font-mono"
          placeholder="日虚拟额度"
        />
        <div className="col-span-3 flex gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSave()}
            className="px-2 py-1 rounded-lg bg-emerald-500/25 border border-emerald-400/40 text-emerald-100 cursor-pointer"
          >
            保存
          </button>
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="px-2 py-1 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 cursor-pointer"
          >
            取消
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {endpoint.cooldown_until && remaining > 0 && (
        <span className="px-2 py-1 rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-100 font-mono">
          429 冷却 {remaining}s
        </span>
      )}
      {isExpired && (
        <span className="px-2 py-1 rounded-lg bg-slate-700/60 border border-slate-600 text-slate-300">
          冷却已到期
        </span>
      )}
      {(remaining > 0 || isExpired) && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleUnban()}
          className="px-2 py-1 rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-100 cursor-pointer"
        >
          一键解封
        </button>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => setEditing(true)}
        className="px-2 py-1 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 cursor-pointer"
      >
        编辑
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => void handleToggleEnabled()}
        className="px-2 py-1 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 cursor-pointer"
      >
        {endpoint.enabled ? '停用' : '启用'}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => void handleDelete()}
        className="px-2 py-1 rounded-lg bg-rose-500/20 border border-rose-400/40 text-rose-200 cursor-pointer"
      >
        删除
      </button>
    </div>
  );
}