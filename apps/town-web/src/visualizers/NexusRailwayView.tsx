import { useEffect, useMemo, useState } from 'react';
import { Background, Controls, MiniMap, ReactFlow, type Edge, type Node } from '@xyflow/react';
import { GitBranch, RefreshCw, Zap } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { NexusEdgeRecord, NexusNodeRecord } from '../types/town';

const DIMENSION_COLORS: Record<string, string> = {
  INFRA: '#38bdf8',
  WORKFLOW: '#a855f7',
  LIFE_EVENT: '#34d399',
  GOAL_OUTCOME: '#facc15',
};

const FALLBACK_NODES: NexusNodeRecord[] = [
  { nodeId: 'ep:main', causalDimension: 'INFRA', nodeType: 'API_ENDPOINT', displayName: '主力 API 中转站', configPointer: {}, healthState: 'HEALTHY' },
  { nodeId: 'model:chat', causalDimension: 'INFRA', nodeType: 'API_MODEL', displayName: '主对话推理模型', configPointer: {}, healthState: 'HEALTHY' },
  { nodeId: 'zone:foundry', causalDimension: 'WORKFLOW', nodeType: 'ZONE', displayName: '造区工坊 Foundry', configPointer: {}, healthState: 'HEALTHY' },
  { nodeId: 'zone:concierge', causalDimension: 'LIFE_EVENT', nodeType: 'ZONE', displayName: '生活代办阁', configPointer: {}, healthState: 'HEALTHY' },
  { nodeId: 'goal:town_uptime', causalDimension: 'GOAL_OUTCOME', nodeType: 'GOAL', displayName: '全镇自治稳态目标', configPointer: {}, healthState: 'HEALTHY' },
];

const FALLBACK_EDGES: NexusEdgeRecord[] = [
  { edgeId: 'e1', upstreamNodeId: 'ep:main', downstreamNodeId: 'model:chat', relationType: 'PROVIDES', bindingMode: 'LIVE_POINTER' },
  { edgeId: 'e2', upstreamNodeId: 'model:chat', downstreamNodeId: 'zone:foundry', relationType: 'POWERS', bindingMode: 'OBSERVED_TRAFFIC' },
  { edgeId: 'e3', upstreamNodeId: 'model:chat', downstreamNodeId: 'zone:concierge', relationType: 'POWERS', bindingMode: 'OBSERVED_TRAFFIC' },
  { edgeId: 'e4', upstreamNodeId: 'zone:foundry', downstreamNodeId: 'goal:town_uptime', relationType: 'CONTRIBUTES', bindingMode: 'LIVE_POINTER' },
];

export function NexusRailwayView() {
  const addToast = useTownStore((s) => s.addToast);
  const [rawNodes, setRawNodes] = useState<NexusNodeRecord[]>(FALLBACK_NODES);
  const [rawEdges, setRawEdges] = useState<NexusEdgeRecord[]>(FALLBACK_EDGES);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [blastIds, setBlastIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const loadGraph = async () => {
    try {
      const res = await townApi.getNexusGraph();
      if (res.nodes.length > 0) {
        setRawNodes(res.nodes);
        setRawEdges(res.edges);
      }
    } catch {
      // Keep fallback demo railway graph when offline
    }
  };

  useEffect(() => {
    void loadGraph();
  }, []);

  const handleSelectNode = async (nodeId: string) => {
    setSelectedNodeId(nodeId);
    try {
      const blast = await townApi.previewNexusBlast(nodeId);
      setBlastIds(new Set([blast.rootNodeId, ...blast.impactedNodes.map((item) => item.node.nodeId)]));
    } catch {
      // Local BFS fallback if backend offline
      const visited = new Set<string>([nodeId]);
      const queue = [nodeId];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const edge of rawEdges) {
          if (edge.upstreamNodeId === cur && !visited.has(edge.downstreamNodeId)) {
            visited.add(edge.downstreamNodeId);
            queue.push(edge.downstreamNodeId);
          }
        }
      }
      setBlastIds(visited);
    }
  };

  const handleCascadeSwitch = async () => {
    if (!selectedNodeId) return;
    setBusy(true);
    try {
      const res = await townApi.cascadeSwitchNexus(selectedNodeId);
      await loadGraph();
      addToast({
        title: '全链换轨验活完成',
        message: `已同步校验 ${res.verifiedCount ?? blastIds.size} 个下游因果节点`,
        level: 'info',
      });
    } catch (err) {
      addToast({ title: '换轨验活失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const flowNodes = useMemo<Node[]>(() => {
    const dims = ['INFRA', 'WORKFLOW', 'LIFE_EVENT', 'GOAL_OUTCOME'];
    const rowCounters: Record<string, number> = {};
    return rawNodes.map((n) => {
      const col = Math.max(0, dims.indexOf(n.causalDimension));
      const row = rowCounters[n.causalDimension] ?? 0;
      rowCounters[n.causalDimension] = row + 1;
      const inBlast = blastIds.has(n.nodeId);
      const isSelected = selectedNodeId === n.nodeId;
      const color = DIMENSION_COLORS[n.causalDimension] ?? '#38bdf8';

      return {
        id: n.nodeId,
        position: { x: 40 + col * 240, y: 40 + row * 115 },
        data: {
          label: (
            <div className="text-left">
              <div className="text-[10px] font-mono opacity-80" style={{ color }}>
                {n.causalDimension} · {n.healthState}
              </div>
              <div className="text-xs font-semibold text-slate-100">{n.displayName}</div>
            </div>
          ),
        },
        style: {
          background: inBlast ? 'rgba(245, 158, 11, 0.22)' : 'rgba(15, 23, 42, 0.92)',
          border: `1.5px solid ${isSelected ? '#f43f5e' : inBlast ? '#f59e0b' : color}`,
          borderRadius: '14px',
          padding: '8px 12px',
          boxShadow: inBlast ? '0 0 18px rgba(245, 158, 11, 0.45)' : undefined,
          width: 195,
        },
      };
    });
  }, [rawNodes, blastIds, selectedNodeId]);

  const flowEdges = useMemo<Edge[]>(() => {
    return rawEdges.map((e) => {
      const hot = blastIds.has(e.upstreamNodeId) && blastIds.has(e.downstreamNodeId);
      return {
        id: e.edgeId,
        source: e.upstreamNodeId,
        target: e.downstreamNodeId,
        label: e.relationType,
        animated: hot || e.bindingMode === 'OBSERVED_TRAFFIC',
        style: {
          stroke: hot ? '#f59e0b' : e.bindingMode === 'LIVE_POINTER' ? '#38bdf8' : '#a855f7',
          strokeWidth: hot ? 2.5 : 1.5,
        },
        labelStyle: { fill: '#94a3b8', fontSize: 10 },
      };
    });
  }, [rawEdges, blastIds]);

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-2xl bg-slate-900/75 border border-purple-500/30">
        <div className="flex items-center gap-2 text-purple-200">
          <GitBranch className="w-4 h-4 text-purple-400" />
          <span>四维因果铁道道岔图（点击任意节点预览爆炸半径波纹）</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadGraph()}
            className="px-2.5 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-slate-200 flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            <span>刷新拓扑</span>
          </button>
          <button
            type="button"
            disabled={!selectedNodeId || busy}
            onClick={() => void handleCascadeSwitch()}
            className="px-3 py-1.5 rounded-xl bg-amber-500/25 hover:bg-amber-500/40 border border-amber-400/45 text-amber-100 flex items-center gap-1 cursor-pointer disabled:opacity-40"
          >
            <Zap className="w-3.5 h-3.5" />
            <span>⚡ 全链换轨验活 ({blastIds.size})</span>
          </button>
        </div>
      </div>

      <div className="h-[420px] rounded-2xl overflow-hidden border border-slate-800 bg-slate-950">
        <ReactFlow
          nodes={flowNodes}
          edges={flowEdges}
          onNodeClick={(_evt, node) => void handleSelectNode(node.id)}
          fitView
        >
          <Background color="#1e293b" gap={20} />
          <Controls />
          <MiniMap nodeColor="#38bdf8" maskColor="rgba(2, 6, 23, 0.78)" />
        </ReactFlow>
      </div>
    </div>
  );
}
