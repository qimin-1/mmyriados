import { useEffect, useMemo, useState } from 'react';
import { BookOpen, Brain, Lock, Upload } from 'lucide-react';
import { libraryApi } from '../api/archive-api';
import { useTownStore } from '../store/townStore';
import type { LibraryMemoryRecord, PlaybookRecord } from '../types/town';
import { NebulaLayout, type NebulaEdge, type NebulaNode } from './NebulaLayout';

/** Colour of an iron law: the one thing a reader must not miss. */
const IRON_LAW_COLOR = '#facc15';
const PLAYBOOK_COLOR = '#38bdf8';
const MEMORY_COLOR = '#a78bfa';

/** Colour by memory category, so a namespace reads as a cluster rather than noise. */
function memoryColor(record: LibraryMemoryRecord): string {
  const key = `${record.namespace}|${record.category}`;
  let hash = 0;
  for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${String(hash)} 70% 62%)`;
}

export function LibraryNebulaView() {
  const addToast = useTownStore((s) => s.addToast);

  const [playbooks, setPlaybooks] = useState<PlaybookRecord[]>([]);
  const [memories, setMemories] = useState<LibraryMemoryRecord[]>([]);
  const [selectedPlaybook, setSelectedPlaybook] = useState<PlaybookRecord | null>(null);
  const [selectedMemory, setSelectedMemory] = useState<LibraryMemoryRecord | null>(null);
  const [editRule, setEditRule] = useState('');
  const [docTitle, setDocTitle] = useState('');
  const [docContent, setDocContent] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadPlaybooks = async () => {
    try {
      const res = await libraryApi.getPlaybooks();
      setPlaybooks(res.playbooks);
      setSelectedPlaybook((prev) => {
        // Keep the current selection if it still exists; otherwise show the
        // first card rather than blanking the editor on every refresh.
        const kept = prev ? res.playbooks.find((p) => p.playbook_id === prev.playbook_id) : null;
        const next = kept ?? res.playbooks[0] ?? null;
        setEditRule(next?.do_rule ?? '');
        return next;
      });
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '经验卡读取失败');
    }
  };

  const loadMemories = async () => {
    try {
      const res = await libraryApi.getMemories(120);
      setMemories(res.memories);
    } catch {
      // A library with no readable memories is a real state; the nebula simply
      // shows playbooks alone rather than substituting invented stars.
      setMemories([]);
    }
  };

  useEffect(() => {
    void loadPlaybooks();
    void loadMemories();
  }, []);

  /*
   * The graph. Playbooks and memories are different things and are coloured
   * differently; the only edges drawn are ones derived from the data —
   * a playbook to its own zone, and a memory to a playbook whose scenario its
   * text mentions. Nothing is linked just to fill the picture.
   */
  const { nodes, edges } = useMemo(() => {
    const nextNodes: NebulaNode[] = [];
    const nextEdges: NebulaEdge[] = [];

    for (const pb of playbooks) {
      nextNodes.push({
        id: `pb:${pb.playbook_id}`,
        kind: 'playbook',
        label: pb.title?.trim() || pb.when_scenario.slice(0, 18) || pb.playbook_id.slice(0, 8),
        weight: pb.is_pinned_iron_law ? 1 : Math.min(1, pb.confidence_score),
        color: pb.is_pinned_iron_law ? IRON_LAW_COLOR : PLAYBOOK_COLOR,
        group: pb.scope_zone_id,
      });
    }

    for (const mem of memories) {
      nextNodes.push({
        id: `mem:${mem.memory_id}`,
        kind: 'memory',
        label: mem.category,
        weight: mem.has_embedding ? 0.5 : 0.28,
        color: memoryColor(mem),
        group: mem.namespace,
      });
    }

    for (const pb of playbooks) {
      for (const mem of memories) {
        const scenario = pb.when_scenario.trim();
        if (scenario.length >= 4 && mem.content.includes(scenario)) {
          nextEdges.push({ source: `mem:${mem.memory_id}`, target: `pb:${pb.playbook_id}`, weight: 0.8 });
        }
      }
    }

    return { nodes: nextNodes, edges: nextEdges };
  }, [playbooks, memories]);

  const handleSelect = (id: string) => {
    if (id.startsWith('pb:')) {
      const pb = playbooks.find((p) => `pb:${p.playbook_id}` === id) ?? null;
      setSelectedPlaybook(pb);
      setSelectedMemory(null);
      setEditRule(pb?.do_rule ?? '');
      return;
    }
    const mem = memories.find((m) => `mem:${m.memory_id}` === id) ?? null;
    setSelectedMemory(mem);
  };

  const handleTogglePin = async () => {
    if (!selectedPlaybook) return;
    try {
      await libraryApi.patchPlaybook(selectedPlaybook.playbook_id, {
        is_pinned_iron_law: !selectedPlaybook.is_pinned_iron_law,
        do_rule: editRule,
      });
      await loadPlaybooks();
      addToast({ title: '经验卡已更新', message: '战前 Top-6 注入权重已同步', level: 'info' });
    } catch (err) {
      addToast({ title: '更新失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const handleUploadDoc = async () => {
    if (!docTitle.trim() || !docContent.trim()) return;
    try {
      await libraryApi.uploadDoc({ title: docTitle.trim(), content: docContent.trim() });
      setDocTitle('');
      setDocContent('');
      await Promise.all([loadPlaybooks(), loadMemories()]);
      addToast({ title: '文档已入馆消毒沉淀', message: '经 PlaybookSanitizer 清洗后写入记忆库', level: 'info' });
    } catch (err) {
      addToast({ title: '上传失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const ironLawCount = playbooks.filter((p) => p.is_pinned_iron_law).length;

  return (
    <div className="space-y-4 text-xs">
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-3">
        <div className="lg:col-span-3 p-3 rounded-2xl bg-slate-950/90 border border-amber-400/30 space-y-2">
          <div className="flex items-center justify-between text-amber-200">
            <span className="flex items-center gap-1.5 font-medium">
              <Brain className="w-4 h-4 text-amber-400" />
              <span>记忆星云</span>
            </span>
            <span className="text-[11px] text-slate-400 font-mono">
              经验卡 {playbooks.length} · 铁律 {ironLawCount} · 长期记忆 {memories.length}
            </span>
          </div>
          <NebulaLayout
            nodes={nodes}
            edges={edges}
            selectedId={
              selectedPlaybook
                ? `pb:${selectedPlaybook.playbook_id}`
                : selectedMemory
                  ? `mem:${selectedMemory.memory_id}`
                  : null
            }
            onSelect={handleSelect}
          />
          <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-400">
            <span className="flex items-center gap-1">
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: IRON_LAW_COLOR }} />
              铁律经验卡
            </span>
            <span className="flex items-center gap-1">
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: PLAYBOOK_COLOR }} />
              经验卡
            </span>
            <span className="flex items-center gap-1">
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: MEMORY_COLOR }} />
              长期记忆（按分类着色）
            </span>
            {loadError && <span className="text-rose-300">{loadError}</span>}
          </div>
        </div>

        <div className="lg:col-span-2 p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 flex flex-col gap-3">
          {selectedMemory ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-mono text-violet-300 break-all">{selectedMemory.namespace}</span>
                <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 font-mono text-[10px]">
                  {selectedMemory.category}
                </span>
              </div>
              <div className="text-slate-200 whitespace-pre-wrap max-h-56 overflow-y-auto holo-scroll">
                {selectedMemory.content}
              </div>
              <div className="text-[10px] text-slate-500 font-mono">
                {selectedMemory.has_embedding ? '已向量化' : '未向量化（仅三元组可检索）'} ·{' '}
                {new Date(selectedMemory.created_at).toLocaleString()}
              </div>
            </div>
          ) : selectedPlaybook ? (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-cyan-300">{selectedPlaybook.scope_zone_id}</span>
                <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 font-mono text-[10px]">
                  置信度 {(selectedPlaybook.confidence_score * 100).toFixed(0)}%
                </span>
              </div>
              <div className="text-slate-200 font-medium">场景：{selectedPlaybook.when_scenario}</div>
              <textarea
                rows={4}
                value={editRule}
                onChange={(e) => setEditRule(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-700 p-2 text-slate-100"
              />
              <div className="text-[11px] text-rose-300 bg-rose-950/40 border border-rose-500/30 rounded-xl p-2">
                避坑警示：{selectedPlaybook.pitfall_warning}
              </div>
              <button
                type="button"
                onClick={() => void handleTogglePin()}
                className="w-full py-2 rounded-xl bg-amber-500/25 hover:bg-amber-500/35 border border-amber-400/45 text-amber-100 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Lock className="w-3.5 h-3.5" />
                <span>{selectedPlaybook.is_pinned_iron_law ? '保存规则（已锁死铁律）' : '保存并锁死为最高铁律'}</span>
              </button>
            </div>
          ) : (
            <div className="text-slate-500 py-12 text-center">
              {playbooks.length === 0 && memories.length === 0
                ? '经验图书馆尚无记录'
                : '点击星云节点查看经验卡或记忆原文'}
            </div>
          )}
        </div>
      </div>

      <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2">
        <div className="font-medium text-sky-200 flex items-center gap-1.5">
          <BookOpen className="w-3.5 h-3.5" />
          <span>手动投喂文档进经验整理室（自动防投毒安检）</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <input
            value={docTitle}
            onChange={(e) => setDocTitle(e.target.value)}
            placeholder="经验标题"
            className="rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 text-slate-100"
          />
          <input
            value={docContent}
            onChange={(e) => setDocContent(e.target.value)}
            placeholder="核心规则与避坑正文"
            className="rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 text-slate-100"
          />
          <button
            type="button"
            onClick={() => void handleUploadDoc()}
            className="px-3 py-1.5 rounded-xl bg-sky-500/25 border border-sky-400/40 text-sky-100 flex items-center justify-center gap-1 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>消毒入库</span>
          </button>
        </div>
      </div>
    </div>
  );
}
