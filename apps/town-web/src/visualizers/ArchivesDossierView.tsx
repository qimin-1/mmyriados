import { useEffect, useRef, useState } from 'react';
import { ChevronRight, FileText, FolderTree, UserSquare2 } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { DossierNodeRecord } from '../types/town';

const LEVEL_NAMES = ['', '1级·部委总志', '2级·区域分志', '3级·户籍履历袋/年月卷', '4级·专项案卷', '5级·原始不可篡改底单'];

const FALLBACK_NODES: DossierNodeRecord[] = [
  {
    dossier_id: 'root-1',
    parent_dossier_id: null,
    hierarchy_path: '/ministry/municipal',
    level_depth: 1,
    dossier_type: 'MINISTRY_CHRONICLE',
    title: '市政核心部委总志',
    executive_summary: '统筹城镇算力调度、自愈巡检与造区工坊的不可篡改档案卷宗。',
    linked_event_ids: [1, 2],
    created_at: new Date().toISOString(),
  },
  {
    dossier_id: 'root-2',
    parent_dossier_id: null,
    hierarchy_path: '/ministry/residents',
    level_depth: 1,
    dossier_type: 'RESIDENT_ARCHIVE',
    title: '智能体户籍履历总册',
    executive_summary: '记录全镇 9 类角色的功绩、休眠与跨区联席工作履历。',
    linked_event_ids: [3],
    created_at: new Date().toISOString(),
  },
];

export function ArchivesDossierView() {
  const agents = useTownStore((s) => s.agents);
  const waveCanvasRef = useRef<HTMLCanvasElement>(null);

  const [breadcrumbs, setBreadcrumbs] = useState<Array<{ id: string | null; title: string }>>([
    { id: null, title: '全镇总档案库' },
  ]);
  const [nodes, setNodes] = useState<DossierNodeRecord[]>(FALLBACK_NODES);
  const [selectedNode, setSelectedNode] = useState<DossierNodeRecord | null>(FALLBACK_NODES[0] ?? null);

  const loadLevel = async (parentId: string | null) => {
    try {
      const res = await townApi.getArchivesTree(parentId);
      if (res.nodes.length > 0) {
        setNodes(res.nodes);
        setSelectedNode(res.nodes[0] ?? null);
      } else if (parentId !== null) {
        setNodes([]);
      }
    } catch {
      // Keep fallback tree when offline
    }
  };

  useEffect(() => {
    void loadLevel(null);
  }, []);

  // 2D Canvas acoustic timeline star-river
  useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    const render = (t: number) => {
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#020617';
      ctx.fillRect(0, 0, w, h);

      for (let i = 0; i < 48; i += 1) {
        const x = (i / 48) * w + 6;
        const amp = 10 + Math.abs(Math.sin(t * 0.002 + i * 0.4)) * 22;
        ctx.fillStyle = i % 5 === 0 ? '#22d3ee' : 'rgba(56, 189, 248, 0.45)';
        ctx.fillRect(x, h / 2 - amp / 2, 5, amp);
      }
      raf = window.requestAnimationFrame(render);
    };
    raf = window.requestAnimationFrame(render);
    return () => window.cancelAnimationFrame(raf);
  }, []);

  const handleDrillDown = (node: DossierNodeRecord) => {
    setSelectedNode(node);
    if (node.level_depth < 5) {
      setBreadcrumbs((prev) => [...prev, { id: node.dossier_id, title: node.title }]);
      void loadLevel(node.dossier_id);
    }
  };

  const handleBreadcrumb = (index: number) => {
    const target = breadcrumbs[index];
    if (!target) return;
    setBreadcrumbs((prev) => prev.slice(0, index + 1));
    void loadLevel(target.id);
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="p-3 rounded-2xl bg-slate-950/90 border border-cyan-500/30 space-y-2">
        <div className="flex items-center justify-between text-cyan-200">
          <span className="font-medium">声波时间星河 · Append-Only 不可篡改底单流水</span>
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
              <div className="text-slate-500 py-8 text-center">该案卷下暂无子卷宗</div>
            ) : (
              nodes.map((node) => (
                <button
                  key={node.dossier_id}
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
                      {LEVEL_NAMES[node.level_depth] ?? `L${node.level_depth}`}
                    </span>
                  </div>
                  <div className="text-slate-400 mt-1 line-clamp-2">{node.executive_summary}</div>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Resident Identity Card */}
        <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2.5">
          <div className="font-medium text-sky-200 flex items-center gap-1.5">
            <UserSquare2 className="w-4 h-4 text-sky-400" />
            <span>{selectedNode ? '卷宗摘要 & 户籍身份证卡' : '角色户籍花名册'}</span>
          </div>
          {selectedNode && (
            <div className="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-1">
              <div className="text-cyan-300 font-mono text-[10px]">{selectedNode.hierarchy_path}</div>
              <div className="text-slate-100 font-medium">{selectedNode.title}</div>
              <div className="text-slate-400">{selectedNode.executive_summary}</div>
            </div>
          )}
          <div className="space-y-1.5 max-h-36 overflow-y-auto holo-scroll">
            {agents.map((ag) => (
              <div key={ag.agent_id} className="px-2.5 py-1.5 rounded-xl bg-slate-950/75 border border-slate-800 flex items-center justify-between">
                <span className="text-slate-200">{ag.display_name}</span>
                <span className="font-mono text-[10px] text-cyan-300">{ag.role}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
