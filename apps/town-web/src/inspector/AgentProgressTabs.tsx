/**
 * The two archive-backed tabs of the agent modal: task progress and the
 * resident's own history.
 *
 * Both read one payload (`/api/archives/resident/:agentId`), so the fetch lives
 * in the parent and this component only renders. Split out of
 * `AgentChatModal.tsx` to keep that file under the 800-line architecture rail.
 *
 * Nothing is invented when a section is empty: an agent with no tasks says so.
 */
import { Bot, FileText, Zap } from 'lucide-react';

import type { ResidentHistoryPayload } from '../types/town';

function timestamp(value: string): string {
  return value.slice(0, 19).replace('T', ' ');
}

export function AgentProgressTabs(props: {
  readonly tab: 'progress' | 'history';
  readonly payload: ResidentHistoryPayload | null;
  readonly loading: boolean;
  readonly error: string | null;
}): React.ReactElement | null {
  const { tab, payload, loading, error } = props;

  if (loading && !payload) {
    return <div className="text-center text-slate-400 py-8">正在读取档案…</div>;
  }
  if (error && !payload) {
    return <div className="text-center text-rose-300 py-8">{error}</div>;
  }
  if (!payload) return null;

  if (tab === 'progress') {
    return (
      <>
        <div className="flex items-center gap-1.5 text-slate-300">
          <Zap className="w-4 h-4 text-amber-300" />
          <span>最近任务</span>
          <span className="font-mono text-slate-500">{payload.tasks.length}</span>
        </div>
        {payload.tasks.length === 0 ? (
          <div className="text-slate-500 py-4">该角色还没有任务记录。</div>
        ) : (
          payload.tasks.map((task) => (
            <div
              key={task.task_id}
              className="rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-slate-100 break-words">{task.title}</span>
                <span className="shrink-0 font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300">
                  {task.status}
                </span>
              </div>
              <div className="mt-1 font-mono text-[10px] text-slate-500">
                {timestamp(task.created_at)}
                {task.completed_at ? ` → ${timestamp(task.completed_at)}` : ''}
              </div>
            </div>
          ))
        )}
      </>
    );
  }

  return (
    <>
      <div className="flex items-center gap-1.5 text-slate-300">
        <Bot className="w-4 h-4 text-sky-300" />
        <span>被唤醒记录</span>
        <span className="font-mono text-slate-500">{payload.activations.length}</span>
      </div>
      {payload.activations.length === 0 ? (
        <div className="text-slate-500 py-2">暂无唤醒记录。</div>
      ) : (
        payload.activations.map((row) => (
          <div
            key={row.activation_id}
            className="rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="text-slate-100 break-words">
                {row.summary_text || row.wakeup_source}
              </span>
              <span className="shrink-0 font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300">
                {row.status}
              </span>
            </div>
            <div className="mt-1 font-mono text-[10px] text-slate-500">
              {row.zone_id} · {row.tokens} tok · {row.duration_ms}ms · {timestamp(row.created_at)}
            </div>
          </div>
        ))
      )}

      <div className="flex items-center gap-1.5 text-slate-300 mt-2">
        <FileText className="w-4 h-4 text-amber-300" />
        <span>归入本角色的宗卷</span>
        <span className="font-mono text-slate-500">{payload.dossiers.length}</span>
      </div>
      {payload.dossiers.length === 0 ? (
        <div className="text-slate-500 py-2">暂无宗卷。</div>
      ) : (
        payload.dossiers.map((dossier) => (
          <div
            key={dossier.dossier_id}
            className="rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2"
          >
            <div className="text-slate-100 break-words">{dossier.title}</div>
            <div className="mt-1 font-mono text-[10px] text-slate-500">
              L{dossier.level_depth} · {dossier.hierarchy_path}
            </div>
            {dossier.executive_summary ? (
              <div className="mt-1 text-slate-400 break-words">{dossier.executive_summary}</div>
            ) : null}
          </div>
        ))
      )}
    </>
  );
}