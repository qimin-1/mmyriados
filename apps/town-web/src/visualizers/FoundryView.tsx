/**
 * The foundry's own panel: wish, import, and watch the build.
 *
 * Clicking the foundry in the 3D town used to fall through to
 * `<DynamicZoneBridge />`, whose quick-action buttons posted an empty body to
 * `/api/foundry/wish` — a 400 every time, because a wish needs text. The real inputs
 * were in the minimap panel, which is not where a person looks when they click a
 * building.
 *
 * This is the panel that belongs there: a wish box, a repository import, and the
 * progress of whichever build is running. It shows state; it does not explain itself.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Hammer, GitBranch, Loader2, CheckCircle2, AlertCircle } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';

interface FoundryTask {
  readonly task_id: string;
  readonly title: string;
  readonly status: string;
  readonly progress?: number;
  /** `/api/tasks` rows carry `target_zone_id`; `zone_id` never arrives. */
  readonly target_zone_id?: string;
}

/** Statuses a foundry task moves through, in the order the five steps run. */
const BUILD_STEPS = ['SCOUT', 'SCAFFOLD', 'VALIDATE', 'SMOKE', 'PUBLISH'] as const;

function stepIndexOf(status: string): number {
  const upper = status.toUpperCase();
  const idx = BUILD_STEPS.findIndex((s) => upper.includes(s));
  return idx === -1 ? 0 : idx;
}

export function FoundryView() {
  const addToast = useTownStore((s) => s.addToast);
  const refreshZonesAndAgents = useTownStore((s) => s.refreshZonesAndAgents);
  /*
   * The build's own output stream.
   *
   * `MATRIX_STREAM_BATCH` frames already carry `lane: 'CODE_FLOW'` lines and the
   * store keeps them; this panel was the only consumer missing. A five-step bar
   * cannot distinguish "stuck at step 3" from "working at step 3" — the stream can.
   */
  /*
   * The selector returns the stored array, not a filtered copy.
   *
   * Zustand compares results by reference, so `s.cyberpulseLines.filter(...)` produced a
   * new array on every store read: each notification looked like a change, the
   * component re-rendered, the re-render read it again, and React stopped with #185
   * "Maximum update depth exceeded" — the whole console blanked the moment this panel
   * mounted. Filtering below is free because it happens once per render, not per read.
   */
  const pulseLines = useTownStore((s) => s.cyberpulseLines);
  const codeFlow = useMemo(
    () => pulseLines.filter((l) => l.lane === 'CODE_FLOW').slice(-40),
    [pulseLines],
  );

  const [wish, setWish] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [busy, setBusy] = useState<'wish' | 'repo' | null>(null);
  const [tasks, setTasks] = useState<readonly FoundryTask[]>([]);

  /*
   * Poll the foundry's own tasks. A build takes minutes and emits no push frame of
   * its own, so the panel reads rather than subscribes — the alternative is a websocket
   * channel for one building.
   */
  const loadTasks = useCallback(async () => {
    try {
      // `getTasks` takes no filter; the foundry set is selected here so the panel
      // does not depend on a server-side parameter that does not exist.
      const { tasks: rows } = await townApi.getTasks();
      setTasks(
        (rows as unknown as readonly FoundryTask[]).filter(
          // `/api/tasks` rows carry `target_zone_id`, not `zone_id`; the old name was always
          // empty, so this filter only ever matched on the title regex.
          (t) =>
            (t.target_zone_id ?? '').includes('foundry') || /Foundry|造区|导仓/i.test(t.title),
        ),
      );
    } catch {
      // A failed poll leaves the previous list on screen; the next tick retries.
    }
  }, []);

  useEffect(() => {
    void loadTasks();
    const timer = setInterval(() => void loadTasks(), 4000);
    return () => clearInterval(timer);
  }, [loadTasks]);

  const active = useMemo(
    () =>
      tasks.filter(
        (t) => t.status === 'RUNNING' || t.status === 'QUEUED' || t.status === 'WAITING_ASYNC',
      ),
    [tasks],
  );

  const submitWish = async () => {
    const text = wish.trim();
    if (!text) {
      addToast({ title: '需要一个愿望', message: '先用一句话说清要造什么', level: 'warning' });
      return;
    }
    setBusy('wish');
    try {
      const result = await townApi.foundryWish(text);
      if (result.ok) {
        addToast({ title: '已受理', message: '造区任务已建单', level: 'info' });
        setWish('');
        await loadTasks();
      } else {
        addToast({ title: '未受理', message: result.message ?? '未知原因', level: 'warning' });
      }
    } catch (err) {
      addToast({
        title: '许愿失败',
        message: err instanceof Error ? err.message : '请求失败',
        level: 'error',
      });
    } finally {
      setBusy(null);
    }
  };

  const submitRepo = async () => {
    const url = repoUrl.trim();
    if (!/^https?:\/\//i.test(url)) {
      addToast({ title: '地址无效', message: '需要一个 http(s) 仓库地址', level: 'warning' });
      return;
    }
    setBusy('repo');
    try {
      const result = await townApi.foundryImportRepo(url);
      if (result.ok) {
        addToast({ title: '已受理', message: '导仓任务已建单', level: 'info' });
        setRepoUrl('');
        await loadTasks();
        await refreshZonesAndAgents();
      } else {
        addToast({ title: '未受理', message: result.message ?? '未知原因', level: 'warning' });
      }
    } catch (err) {
      addToast({
        title: '导仓失败',
        message: err instanceof Error ? err.message : '请求失败',
        level: 'error',
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3">
      {/* Wish */}
      <section className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
          <Hammer className="h-3.5 w-3.5" />
          许愿造区
        </div>
        <textarea
          value={wish}
          onChange={(e) => setWish(e.target.value)}
          rows={3}
          placeholder="用一句话说要造什么"
          className="mt-2 w-full resize-none rounded-lg border border-white/10 bg-slate-950/60 px-2.5 py-2 text-[12px] text-slate-100 outline-none placeholder:text-slate-600 focus:border-cyan-400/40"
        />
        <button
          type="button"
          onClick={() => void submitWish()}
          disabled={busy !== null}
          className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-cyan-500/15 px-3 py-1.5 text-[11px] font-semibold text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-40"
        >
          {busy === 'wish' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          开工
        </button>
      </section>

      {/* Repo import */}
      <section className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
          <GitBranch className="h-3.5 w-3.5" />
          收编开源仓库
        </div>
        <input
          value={repoUrl}
          onChange={(e) => setRepoUrl(e.target.value)}
          placeholder="https://github.com/<org>/<repo>"
          className="mt-2 w-full rounded-lg border border-white/10 bg-slate-950/60 px-2.5 py-1.5 text-[12px] text-slate-100 outline-none placeholder:text-slate-600 focus:border-cyan-400/40"
        />
        <button
          type="button"
          onClick={() => void submitRepo()}
          disabled={busy !== null}
          className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-white/[0.06] px-3 py-1.5 text-[11px] font-semibold text-slate-200 hover:bg-white/[0.12] disabled:opacity-40"
        >
          {busy === 'repo' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          导入
        </button>
      </section>

      {/* Active builds */}
      <section className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
        <div className="text-[11px] font-semibold text-slate-300">
          进行中的构建 <span className="font-normal text-slate-500">{active.length}</span>
        </div>
        {active.length === 0 ? (
          <div className="mt-2 text-[11px] text-slate-500">无</div>
        ) : (
          <ul className="mt-2 space-y-2">
            {active.map((task) => {
              const step = stepIndexOf(task.status);
              return (
                <li key={task.task_id} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate text-slate-200">{task.title}</span>
                    <span
                      className={
                        task.status === 'RUNNING'
                          ? 'shrink-0 text-cyan-300'
                          : 'shrink-0 text-slate-400'
                      }
                    >
                      {task.status}
                    </span>
                  </div>
                  {/* Five steps, marked by position: a build that stalls shows which one. */}
                  <div className="flex gap-1">
                    {BUILD_STEPS.map((name, i) => (
                      <div
                        key={name}
                        title={name}
                        className={
                          'h-1 flex-1 rounded-full ' +
                          (i < step
                            ? 'bg-cyan-400/70'
                            : i === step
                              ? 'bg-cyan-400/30'
                              : 'bg-white/10')
                        }
                      />
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Recent outcomes, so a failed build is not silent */}
      {tasks.some((t) => t.status === 'COMPLETED' || t.status === 'FAILED_ESCALATED') ? (
        <section className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
          <div className="text-[11px] font-semibold text-slate-300">最近结果</div>
          <ul className="mt-2 space-y-1">
            {tasks
              .filter((t) => t.status === 'COMPLETED' || t.status === 'FAILED_ESCALATED')
              .slice(0, 5)
              .map((task) => (
                <li key={task.task_id} className="flex items-center gap-1.5 text-[11px]">
                  {task.status === 'COMPLETED' ? (
                    <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-400" />
                  ) : (
                    <AlertCircle className="h-3 w-3 shrink-0 text-rose-400" />
                  )}
                  <span className="truncate text-slate-300">{task.title}</span>
                </li>
              ))}
          </ul>
        </section>
      ) : null}

      {/*
        The live code flow.
        Rendered only while a build is in flight or the stream still has content, so
        an idle foundry stays quiet instead of showing an empty box.
      */}
      {codeFlow.length > 0 ? (
        <section className="rounded-xl border border-white/10 bg-black/40 p-3">
          <div className="flex items-center justify-between">
            <div className="text-[11px] font-semibold text-slate-300">代码流</div>
            <div className="text-[10px] text-slate-500">{codeFlow.length} 行</div>
          </div>
          <ol className="mt-2 max-h-48 space-y-0.5 overflow-y-auto font-mono text-[10px] leading-relaxed">
            {codeFlow.map((line) => (
              <li
                key={line.id}
                className={
                  line.level === 'ERROR' || line.level === 'WARN'
                    ? 'whitespace-pre-wrap break-all text-rose-300/90'
                    : 'whitespace-pre-wrap break-all text-emerald-200/80'
                }
              >
                {line.text}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}
