/**
 * Per-model lifecycle controls for the vault panel.
 *
 * The panel could add a model and could switch its thinking gear, but a model
 * that was imported by mistake could not be turned off, deleted, or given a
 * context window narrower than the endpoint's declaration — the backend routes
 * for all three have existed the whole time.
 *
 * Split out of `VaultReactorView.tsx` so that file stays under the 800-line rail.
 */
import { useState } from 'react';
import { Power, Trash2 } from 'lucide-react';

import { townApi } from '../api/client';
import type { ApiModelRecord } from '../types/town';

export function ModelRowActions(props: {
  readonly model: ApiModelRecord;
  readonly busyId: string | null;
  readonly onBusy: (id: string | null) => void;
  readonly onChanged: () => void;
  readonly onToast: (toast: {
    title: string;
    message: string;
    level: 'info' | 'error' | 'warning';
  }) => void;
}): React.ReactElement {
  const { model, busyId, onBusy, onChanged, onToast } = props;
  const [windowDraft, setWindowDraft] = useState(
    model.override_context_window === null || model.override_context_window === undefined
      ? ''
      : String(model.override_context_window),
  );

  const toggleEnabled = async (): Promise<void> => {
    const id = `enable-${model.model_id}`;
    onBusy(id);
    try {
      const next = !model.enabled;
      const res = await townApi.patchModel(model.model_id, { enabled: next });
      /*
       * Disabling a model unbinds every agent pinned to it (the route does that
       * on purpose). Saying so matters: the owner should know the pin is gone
       * rather than discovering it when a worker runs on a different model.
       */
      const fallback = (res as { fallback?: { affectedAgents?: number } }).fallback;
      onToast({
        title: next ? '模型已启用' : '模型已停用',
        message: fallback?.affectedAgents
          ? `${String(fallback.affectedAgents)} 个角色已解绑，回到路由池`
          : model.model_name,
        level: 'info',
      });
      onChanged();
    } catch (err) {
      onToast({
        title: '切换失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      onBusy(null);
    }
  };

  const deleteModel = async (): Promise<void> => {
    if (!window.confirm(`删除模型 ${model.model_name}？绑定它的角色会回到路由池。`)) return;
    const id = `delete-${model.model_id}`;
    onBusy(id);
    try {
      const res = await townApi.deleteModel(model.model_id);
      const fallback = (res as { fallback?: { affectedAgents?: number } }).fallback;
      onToast({
        title: '模型已删除',
        message: fallback?.affectedAgents
          ? `${String(fallback.affectedAgents)} 个角色已解绑`
          : model.model_name,
        level: 'info',
      });
      onChanged();
    } catch (err) {
      onToast({
        title: '删除失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      onBusy(null);
    }
  };

  /**
   * Applies the context-window override.
   *
   * An empty box clears the override back to the endpoint's declaration (the
   * route accepts null for exactly that), which is why it is not validated as a
   * number when blank.
   */
  const applyWindow = async (): Promise<void> => {
    const trimmed = windowDraft.trim();
    if (trimmed.length > 0 && !/^\d+$/.test(trimmed)) {
      onToast({ title: '窗口值无效', message: '只能填正整数，或留空清除覆盖', level: 'warning' });
      return;
    }
    const id = `window-${model.model_id}`;
    onBusy(id);
    try {
      await townApi.patchModel(model.model_id, {
        override_context_window: trimmed.length === 0 ? null : Number(trimmed),
      });
      onToast({
        title: trimmed.length === 0 ? '已恢复默认窗口' : '窗口已覆盖',
        message: model.model_name,
        level: 'info',
      });
      onChanged();
    } catch (err) {
      onToast({
        title: '保存失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      onBusy(null);
    }
  };

  return (
    <div className="flex items-center gap-1 flex-wrap">
      <button
        type="button"
        disabled={busyId === `enable-${model.model_id}`}
        onClick={() => void toggleEnabled()}
        className={`px-1.5 py-0.5 rounded border text-[10px] flex items-center gap-1 cursor-pointer ${
          model.enabled
            ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
            : 'bg-slate-900 border-slate-700 text-slate-400'
        }`}
        title={model.enabled ? '停用后绑定它的角色会回到路由池' : '启用'}
      >
        <Power className="w-3 h-3" />
        <span>{model.enabled ? '启用中' : '已停用'}</span>
      </button>
      <input
        value={windowDraft}
        onChange={(e) => setWindowDraft(e.target.value)}
        onBlur={() => {
          /*
           * Save on every blur, not only when the text differs from the
           * rendered value.
           *
           * The comparison read `model.override_context_window` from the
           * closure captured when this row last rendered. After any other
           * action (enabling a model re-fetches the list) that closure is a
           * generation behind, so a genuine edit compared against a stale
           * "unchanged" and was silently dropped. The PATCH is idempotent, so
           * an unnecessary save costs one request and changes nothing.
           */
          void applyWindow();
        }}
        placeholder={String(model.physical_context_limit ?? '窗口')}
        className="w-20 rounded bg-slate-900 border border-slate-700 text-slate-200 text-[10px] px-1 py-0.5 font-mono"
        title="覆盖本模型的上下文窗口（留空=用端点声明值）"
      />
      <button
        type="button"
        disabled={busyId === `delete-${model.model_id}`}
        onClick={() => void deleteModel()}
        className="px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-400/40 text-rose-200 text-[10px] flex items-center gap-1 cursor-pointer"
        title="删除模型"
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </div>
  );
}