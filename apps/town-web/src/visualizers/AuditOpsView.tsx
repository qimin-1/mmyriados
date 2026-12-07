/**
 * Audit operations: the exception mailbox, per-task heal ladder, and sweep.
 *
 * Read side of `zone.audit_ops`. The sweep button shows what it will delete
 * before it deletes it, so the owner is never pressing a button that means
 * "remove an unknown number of rows".
 */
import { useCallback, useEffect, useState } from 'react';
import { Brush, HeartPulse, ShieldAlert } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';

interface ExceptionEntry {
  event_id: string;
  summary: string;
  payload: Record<string, unknown>;
  created_at: string;
}

interface LadderView {
  task: {
    task_id: string;
    title: string;
    status: string;
    target_zone_id: string;
  };
  ladder: {
    l1Retries: number;
    maxL1Retries: number;
    reworks: number;
    maxReworks: number;
    escalated: boolean;
  };
  activations: Array<{
    summary_text: string;
    wakeup_source: string;
    status: string;
    created_at: string;
  }>;
}

export function AuditOpsView() {
  const addToast = useTownStore((s) => s.addToast);

  const [exceptions, setExceptions] = useState<ExceptionEntry[]>([]);
  const [preview, setPreview] = useState<{ deadRows: number; zombieSchedules: number; nextAuditAt: string } | null>(null);
  const [taskId, setTaskId] = useState('');
  const [ladder, setLadder] = useState<LadderView | null>(null);
  const [busy, setBusy] = useState(false);

  const loadExceptions = useCallback(async () => {
    try {
      const res = await townApi.getAuditExceptions(80);
      setExceptions(res.exceptions);
    } catch (err) {
      addToast({
        title: '异常清单读取失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  }, [addToast]);

  const loadPreview = useCallback(async () => {
    try {
      setPreview(await townApi.getAuditSweepPreview());
    } catch {
      setPreview(null);
    }
  }, []);

  useEffect(() => {
    void loadExceptions();
    void loadPreview();
  }, [loadExceptions, loadPreview]);

  const loadLadder = async () => {
    if (!taskId.trim()) return;
    try {
      const res = await townApi.getAuditTaskLadder(taskId.trim());
      setLadder(res);
    } catch (err) {
      setLadder(null);
      addToast({
        title: '自愈阶梯读取失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  const healTask = async () => {
    if (!taskId.trim()) return;
    setBusy(true);
    try {
      const res = await townApi.healTask(taskId.trim());
      addToast({ title: '已触发自愈', message: JSON.stringify(res.outcome).slice(0, 120), level: 'info' });
      await loadLadder();
      await loadExceptions();
    } catch (err) {
      addToast({
        title: '自愈失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const sweep = async () => {
    setBusy(true);
    try {
      const res = await townApi.auditSweep();
      addToast({
        title: '清扫完成',
        message: JSON.stringify(res.summary).slice(0, 160),
        level: 'info',
      });
      await loadPreview();
      await loadExceptions();
    } catch (err) {
      addToast({
        title: '清扫失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="p-3 rounded-2xl bg-slate-900/75 border border-rose-500/30 space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-rose-200 flex items-center gap-1.5">
            <HeartPulse className="w-3.5 h-3.5 text-rose-400" />
            <span>任务自愈阶梯</span>
          </span>
          <button
            type="button"
            onClick={() => void healTask()}
            disabled={busy || !taskId.trim()}
            className="px-2.5 py-1 rounded-lg bg-rose-500/20 border border-rose-400/40 text-rose-100 cursor-pointer disabled:opacity-40"
          >
            触发自愈
          </button>
        </div>
        <input
          value={taskId}
          onChange={(e) => setTaskId(e.target.value)}
          onBlur={() => void loadLadder()}
          placeholder="Task UUID"
          className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1.5 font-mono text-slate-100"
        />
        {ladder && (
          <div className="p-2.5 rounded-xl bg-slate-950/75 border border-slate-800 space-y-1.5">
            <div className="text-slate-200 truncate">{ladder.task.title}</div>
            <div className="flex flex-wrap gap-2 font-mono text-[10px] text-slate-400">
              <span>{ladder.task.status}</span>
              <span>L1 {ladder.ladder.l1Retries}/{ladder.ladder.maxL1Retries}</span>
              <span>返工 {ladder.ladder.reworks}/{ladder.ladder.maxReworks}</span>
              {ladder.ladder.escalated && <span className="text-rose-300">已升级</span>}
            </div>
            {ladder.activations.length > 0 && (
              <div className="max-h-28 overflow-y-auto holo-scroll space-y-1 pt-1 border-t border-slate-800">
                {ladder.activations.map((entry, index) => (
                  <div key={index} className="flex items-center justify-between gap-2 text-[10px]">
                    <span className="text-slate-300 truncate">{entry.summary_text}</span>
                    <span className="font-mono text-slate-500 shrink-0">{entry.wakeup_source}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="p-3 rounded-2xl bg-slate-900/75 border border-amber-500/30 space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-amber-200 flex items-center gap-1.5">
            <Brush className="w-3.5 h-3.5 text-amber-400" />
            <span>清扫预览</span>
          </span>
          <button
            type="button"
            onClick={() => void sweep()}
            disabled={busy}
            className="px-2.5 py-1 rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-100 cursor-pointer disabled:opacity-40"
          >
            清理 7 天死行与僵尸闹钟
          </button>
        </div>
        <div className="flex flex-wrap gap-2 font-mono text-[10px] text-slate-300">
          <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700">
            死行 {preview?.deadRows ?? 0}
          </span>
          <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700">
            僵尸闹钟 {preview?.zombieSchedules ?? 0}
          </span>
          {preview && (
            <span className="text-slate-500">
              下次巡检 {new Date(preview.nextAuditAt).toLocaleString()}
            </span>
          )}
        </div>
      </div>

      <div className="p-3 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2">
        <div className="font-medium text-slate-200 flex items-center gap-1.5">
          <ShieldAlert className="w-3.5 h-3.5 text-slate-400" />
          <span>异常隔离清单 ({exceptions.length})</span>
        </div>
        <div className="space-y-1.5 max-h-56 overflow-y-auto holo-scroll">
          {exceptions.length === 0 ? (
            <div className="py-5 text-center text-slate-500 border border-dashed border-slate-800 rounded-xl">
              无隔离异常
            </div>
          ) : (
            exceptions.map((entry) => (
              <div key={entry.event_id} className="p-2 rounded-xl bg-slate-950/75 border border-slate-800">
                <div className="text-slate-200 truncate">{entry.summary}</div>
                <div className="text-[10px] font-mono text-slate-500">
                  {new Date(entry.created_at).toLocaleString()}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
