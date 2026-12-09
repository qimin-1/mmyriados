import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, FileText, FolderTree, UserSquare2 } from 'lucide-react';
import { archiveApi } from '../api/archive-api';
import { useTownStore } from '../store/townStore';
import type { ArchiveEventRecord, DossierNodeRecord, ResidentHistoryPayload } from '../types/town';

const LEVEL_NAMES = ['', '1级·部委总志', '2级·区域分志', '3级·户籍履历袋/年月卷', '4级·专项案卷', '5级·原始不可篡改底单'];

export function ArchivesDossierView() {
  const agents = useTownStore((s) => s.agents);
  const waveCanvasRef = useRef<HTMLCanvasElement>(null);

  const [breadcrumbs, setBreadcrumbs] = useState<Array<{ id: string | null; title: string }>>([
    { id: null, title: '全镇总档案库' },
  ]);
  const [nodes, setNodes] = useState<DossierNodeRecord[]>([]);
  const [linkedEvents, setLinkedEvents] = useState<ArchiveEventRecord[]>([]);
  const [recentEvents, setRecentEvents] = useState<ArchiveEventRecord[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [residentId, setResidentId] = useState<string | null>(null);
  const [resident, setResident] = useState<ResidentHistoryPayload | null>(null);
  const [residentError, setResidentError] = useState<string | null>(null);

  const loadLevel = async (parentId: string | null) => {
    try {
      const res = await archiveApi.getTree(parentId);
      setNodes(res.children);
      setLinkedEvents(res.linkedEvents);
      setLoadError(null);
    } catch (err) {
      setNodes([]);
      setLinkedEvents([]);
      setLoadError(err instanceof Error ? err.message : '档案读取失败');
    }
  };

  useEffect(() => {
    void loadLevel(null);
    void archiveApi
      .getEvents(80)
      .then((r) => setRecentEvents(r.events))
      .catch(() => setRecentEvents([]));
  }, []);

  /*
   * The waveform is the event ledger, not a decoration.
   *
   * It used to be 48 bars of `Math.sin(t * 0.002 + i * 0.4)` — an animation with
   * no inputs, so it drew the same shape whether a thousand events or none had
   * been written. Each bar now stands for one `archive_events` row, newest on the
   * right, height by category volume within the window, and a red bar is an
   * untrusted external source.
   */
  const wave = useMemo(() => {
    const buckets = new Map<string, { count: number; untrusted: boolean; latest: ArchiveEventRecord }>();
    for (const event of recentEvents) {
      const existing = buckets.get(event.event_category);
      if (existing) {
        existing.count += 1;
        existing.untrusted = existing.untrusted || event.is_untrusted_ext === true;
        if (new Date(event.occurred_at) > new Date(existing.latest.occurred_at)) existing.latest = event;
      } else {
        buckets.set(event.event_category, {
          count: 1,
          untrusted: event.is_untrusted_ext === true,
          latest: event,
        });
      }
    }
    return [...buckets.entries()].map(([category, data]) => ({ category, ...data }));
  }, [recentEvents]);

  useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, w, h);

    if (wave.length === 0) {
      ctx.fillStyle = '#64748b';
      ctx.font = '11px sans-serif';
      ctx.fillText('暂无归档事件', 12, h / 2 + 4);
      return;
    }

    const max = Math.max(...wave.map((entry) => entry.count));
    const slot = Math.max(8, Math.floor(w / wave.length));
    const barWidth = Math.max(4, Math.min(16, slot - 4));
    wave.forEach((entry, index) => {
      const height = 8 + (entry.count / max) * (h - 22);
      const x = 8 + index * slot;
      ctx.fillStyle = entry.untrusted ? '#fb7185' : 'rgba(34, 211, 238, 0.75)';
      ctx.fillRect(x, h - 8 - height, barWidth, height);
      ctx.fillStyle = '#94a3b8';
      ctx.font = '8px monospace';
      ctx.fillText(String(entry.count), x, h - 12 - height);
    });
    ctx.fillStyle = '#64748b';
    ctx.font = '9px sans-serif';
    ctx.fillText(
      `最近 ${String(recentEvents.length)} 条 · ${String(wave.length)} 类事件 · 红色=不可信外部来源`,
      8,
      12,
    );
  }, [wave, recentEvents.length]);

  const handleDrillDown = (node: DossierNodeRecord) => {
    if (node.levelDepth < 5) {
      setBreadcrumbs((prev) => [...prev, { id: node.dossierId, title: node.title }]);
      void loadLevel(node.dossierId);
    }
  };

  const handleBreadcrumb = (index: number) => {
    const target = breadcrumbs[index];
    if (!target) return;
    setBreadcrumbs((prev) => prev.slice(0, index + 1));
    void loadLevel(target.id);
  };

  /*
   * Opening a resident's history is a real query per agent, fetched on demand:
   * the roster lists eleven people and preloading all of them would be eleven
   * round trips for one that gets read.
   */
  const handleOpenResident = async (agentId: string) => {
    setResidentId(agentId);
    setResident(null);
    setResidentError(null);
    try {
      const payload = await archiveApi.getResidentHistory(agentId);
      // A slower earlier click must not overwrite a newer selection.
      setResident((prev) => (prev?.agentId === agentId ? prev : payload));
    } catch (err) {
      setResidentError(err instanceof Error ? err.message : '履历读取失败');
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="p-3 rounded-2xl bg-slate-950/90 border border-cyan-500/30 space-y-2">
        <div className="flex items-center justify-between text-cyan-200">
          <span className="font-medium">事件流水声波 · Append-Only 不可篡改底单</span>
          <span className="font-mono text-[10px] text-emerald-300">PG Trigger: trg_archive_events_immutable</span>
        </div>
        <canvas ref={waveCanvasRef} width={640} height={66} className="w-full h-16 rounded-xl border border-slate-800" />
      </div>

      {/* 5-Level Dossier Drill-Down Corridor */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="lg:col-span-2 p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2.5">
          <div className="flex flex-wrap items-center gap-1 text-[11px] text-slate-300">
            <FolderTree className="w-3.5 h-3.5 text-cyan-400 mr-1" />
            {breadcrumbs.map((b, idx) => (
              <span key={`${b.id ?? 'root'}-${idx}`} className="flex items-center gap-1">
                {idx > 0 && <ChevronRight className="w-3 h-3 text-slate-500" />}
                <button
                  type="button"
                  onClick={() => handleBreadcrumb(idx)}
                  className="hover:text-cyan-300 underline-offset-2 hover:underline cursor-pointer"
                >
                  {b.title}
                </button>
              </span>
            ))}
          </div>

          <div className="space-y-2 max-h-60 overflow-y-auto holo-scroll">
            {nodes.length === 0 ? (
              <div className={loadError ? 'text-rose-300 py-8 text-center' : 'text-slate-500 py-8 text-center'}>
                {loadError ?? '该案卷下暂无子卷宗'}
              </div>
            ) : (
              nodes.map((node) => (
                <button
                  key={node.dossierId}
                  type="button"
                  onClick={() => handleDrillDown(node)}
                  className="w-full text-left p-2.5 rounded-xl bg-slate-950/75 hover:bg-cyan-950/35 border border-slate-800 hover:border-cyan-400/40 transition cursor-pointer"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-slate-100 flex items-center gap-1.5">
                      <FileText className="w-3.5 h-3.5 text-cyan-400" />
                      <span>{node.title}</span>
                    </span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-900 text-cyan-300">
                      {LEVEL_NAMES[node.levelDepth] ?? `L${node.levelDepth}`}
                    </span>
                  </div>
                  <div className="text-slate-400 mt-1 line-clamp-2">{node.executiveSummary}</div>
                </button>
              ))
            )}
          </div>

          {linkedEvents.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10px] text-slate-400">该卷宗挂载底单（{linkedEvents.length}）</div>
              <div className="max-h-24 overflow-y-auto holo-scroll space-y-1">
                {linkedEvents.slice(0, 8).map((event) => (
                  <div key={event.event_id} className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-slate-950/70 border border-slate-800/80">
                    <span className="font-mono text-[10px] text-cyan-300">#{event.event_id}</span>
                    <span className="text-slate-300 truncate">{event.summary_text}</span>
                    <span className="font-mono text-[9px] text-slate-500 shrink-0">
                      {new Date(event.occurred_at).toLocaleTimeString()}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Resident Roster + Drill-down */}
        <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2.5">
          <div className="font-medium text-sky-200 flex items-center gap-1.5">
            <UserSquare2 className="w-4 h-4 text-sky-400" />
            <span>{resident ? '角色履历袋' : '角色户籍花名册'}</span>
          </div>

          {resident ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-mono text-cyan-300">{resident.agentId}</span>
                <button
                  type="button"
                  onClick={() => {
                    setResident(null);
                    setResidentId(null);
                  }}
                  className="text-[10px] px-2 py-0.5 rounded bg-slate-950 border border-slate-700 hover:border-sky-400/50 text-slate-300 cursor-pointer"
                >
                  返回花名册
                </button>
              </div>
              {residentError && <div className="text-rose-300">{residentError}</div>}
              <div className="space-y-1">
                <div className="text-[10px] text-slate-400">最近激活（{resident.activations.length}）</div>
                <div className="max-h-24 overflow-y-auto holo-scroll space-y-1">
                  {resident.activations.length === 0 ? (
                    <div className="text-slate-500">无激活记录</div>
                  ) : (
                    resident.activations.map((a) => (
                      <div key={a.activation_id} className="px-2 py-1 rounded-lg bg-slate-950/70 border border-slate-800/80">
                        <div className="flex items-center justify-between">
                          <span className="text-[9px] font-mono text-sky-300">{a.status}</span>
                          <span className="text-[9px] font-mono text-slate-500">
                            {a.tokens} tok · {a.duration_ms}ms
                          </span>
                        </div>
                        <div className="text-slate-300 truncate">{a.summary_text}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>
              <div className="space-y-1">
                <div className="text-[10px] text-slate-400">相关卷宗（{resident.dossiers.length}）</div>
                <div className="max-h-16 overflow-y-auto holo-scroll space-y-1">
                  {resident.dossiers.length === 0 ? (
                    <div className="text-slate-500">无卷宗</div>
                  ) : (
                    resident.dossiers.map((d) => (
                      <div key={d.dossier_id} className="text-slate-300 truncate">
                        {LEVEL_NAMES[d.level_depth] ?? `L${d.level_depth}`} · {d.title}
                      </div>
                    ))
                  )}
                </div>
              </div>
              <div className="space-y-1">
                <div className="text-[10px] text-slate-400">经手工单（{resident.tasks.length}）</div>
                <div className="max-h-16 overflow-y-auto holo-scroll space-y-1">
                  {resident.tasks.length === 0 ? (
                    <div className="text-slate-500">无工单</div>
                  ) : (
                    resident.tasks.map((t) => (
                      <div key={t.task_id} className="flex items-center justify-between gap-2 text-slate-300">
                        <span className="truncate">{t.title}</span>
                        <span className="font-mono text-[9px] text-slate-500 shrink-0">{t.status}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-1.5 max-h-60 overflow-y-auto holo-scroll">
              {agents.length === 0 ? (
                <div className="text-slate-500 py-4 text-center">暂无在册角色</div>
              ) : (
                agents.map((ag) => (
                  <button
                    key={ag.agent_id}
                    type="button"
                    onClick={() => void handleOpenResident(ag.agent_id)}
                    className={
                      'w-full px-2.5 py-1.5 rounded-xl bg-slate-950/75 border flex items-center justify-between cursor-pointer ' +
                      (residentId === ag.agent_id
                        ? 'border-sky-400/60'
                        : 'border-slate-800 hover:border-sky-400/40')
                    }
                  >
                    <span className="text-slate-200">{ag.display_name}</span>
                    <span className="font-mono text-[10px] text-cyan-300">{ag.role}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
