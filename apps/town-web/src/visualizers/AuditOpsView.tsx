/**
 * Audit operations: the exception mailbox, per-task heal ladder, and sweep.
 *
 * Read side of `zone.audit_ops`. The sweep button shows what it will delete
 * before it deletes it, so the owner is never pressing a button that means
 * "remove an unknown number of rows".
 */
import { useCallback, useEffect, useState } from 'react';
import { Brush, HeartPulse, LogOut, ShieldAlert, Users } from 'lucide-react';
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

interface SessionView {
  sessionId: string;
  username: string;
  role: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  expired: boolean;
  current: boolean;
}

export function AuditOpsView() {
  const addToast = useTownStore((s) => s.addToast);

  const [exceptions, setExceptions] = useState<ExceptionEntry[]>([]);
  const [preview, setPreview] = useState<{ deadRows: number; zombieSchedules: number; nextAuditAt: string } | null>(null);
  const [taskId, setTaskId] = useState('');
  const [ladder, setLadder] = useState<LadderView | null>(null);
  const [busy, setBusy] = useState(false);
  const [sessions, setSessions] = useState<SessionView[]>([]);
  const [sessionCounts, setSessionCounts] = useState({ active: 0, ended: 0, total: 0 });

  const loadSessions = useCallback(async () => {
    try {
      const res = await townApi.getSessions('all', 100);
      setSessions(res.sessions);
      setSessionCounts(res.counts);
    } catch (err) {
      addToast({
        title: '会话清单读取失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  }, [addToast]);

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
    void loadSessions();
  }, [loadExceptions, loadPreview, loadSessions]);

  const revokeSession = async (sessionId: string) => {
    try {
      const res = await townApi.revokeSession(sessionId);
      addToast({
        title: res.self ? '已吊销当前会话' : '会话已吊销',
        message: res.self ? '下次请求将要求重新登录' : '该会话立即失效',
        level: 'info',
      });
      await loadSessions();
    } catch (err) {
      addToast({
        title: '吊销失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  const revokeOthers = async () => {
    setBusy(true);
    try {
      const res = await townApi.revokeOtherSessions();
      addToast({
        title: '已吊销其他会话',
        message: `共 ${res.revokedCount} 条，当前会话保留`,
        level: 'info',
      });
      await loadSessions();
    } catch (err) {
      addToast({
        title: '批量吊销失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const pruneSessions = async () => {
    setBusy(true);
    try {
      const res = await townApi.pruneSessions();
      addToast({
        title: '已清空失效会话',
        message: `删除 ${res.deletedCount} 条，活跃会话未受影响`,
        level: 'info',
      });
      await loadSessions();
    } catch (err) {
      addToast({
        title: '清理失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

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

      <div className="p-3 rounded-2xl bg-slate-900/75 border border-sky-500/30 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-sky-200 flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5 text-sky-400" />
            <span>登录会话</span>
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void revokeOthers()}
              disabled={busy || sessionCounts.active <= 1}
              className="px-2.5 py-1 rounded-lg bg-sky-500/20 border border-sky-400/40 text-sky-100 cursor-pointer disabled:opacity-40"
            >
              吊销其他会话
            </button>
            <button
              type="button"
              onClick={() => void pruneSessions()}
              disabled={busy || sessionCounts.ended === 0}
              className="px-2.5 py-1 rounded-lg bg-slate-700/40 border border-slate-600 text-slate-200 cursor-pointer disabled:opacity-40"
            >
              清空失效
            </button>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 font-mono text-[10px] text-slate-300">
          <span className="px-2 py-0.5 rounded bg-slate-950 border border-emerald-700/60 text-emerald-200">
            活跃 {sessionCounts.active}
          </span>
          <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700">
            已结束 {sessionCounts.ended}
          </span>
          <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700">
            合计 {sessionCounts.total}
          </span>
        </div>
        <div className="space-y-1.5 max-h-56 overflow-y-auto holo-scroll">
          {sessions.length === 0 ? (
            <div className="py-5 text-center text-slate-500 border border-dashed border-slate-800 rounded-xl">
              无会话记录
            </div>
          ) : (
            sessions.map((entry) => {
              const ended = entry.revokedAt !== null || entry.expired;
              return (
                <div
                  key={entry.sessionId}
                  className="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-950/75 border border-slate-800"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-200 truncate">{entry.username}</span>
                      <span className="text-[10px] font-mono text-slate-500">{entry.role}</span>
                      {entry.current && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/20 border border-sky-400/40 text-sky-200">
                          当前
                        </span>
                      )}
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded border ${
                          ended
                            ? 'bg-slate-800/60 border-slate-700 text-slate-400'
                            : 'bg-emerald-500/15 border-emerald-600/50 text-emerald-200'
                        }`}
                      >
                        {ended ? (entry.revokedAt ? '已吊销' : '已过期') : '有效'}
                      </span>
                    </div>
                    <div className="text-[10px] font-mono text-slate-500 truncate">
                      建于 {new Date(entry.createdAt).toLocaleString()} · 至{' '}
                      {new Date(entry.expiresAt).toLocaleString()}
                    </div>
                  </div>
                  {!ended && (
                    <button
                      type="button"
                      onClick={() => void revokeSession(entry.sessionId)}
                      className="shrink-0 p-1.5 rounded-lg bg-rose-500/15 border border-rose-400/40 text-rose-200 cursor-pointer"
                      aria-label="吊销该会话"
                    >
                      <LogOut className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })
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
