import { useEffect, useRef, useState } from 'react';
import * as echarts from 'echarts';
import type { ProtocolType, ThinkingGear } from '@ai-town/shared-types';
import { Copy, Cpu, Gauge, Plus, RefreshCw, Zap } from 'lucide-react';
import { townApi } from '../api/client';
import { EndpointControls } from './EndpointControls';
import { ModelImportDialog } from './ModelImportDialog';
import { ModelTestBubble } from './ModelTestBubble';
import { ModelRowActions } from './ModelRowActions';
import { useTownStore } from '../store/townStore';
import type { ApiEndpointRecord, ApiModelRecord } from '../types/town';

const ALL_GEARS: ThinkingGear[] = ['off', 'low', 'medium', 'high', 'max'];

const THRESHOLD_STYLES: Record<string, { bar: string; badge: string; label: string }> = {
  GREEN: { bar: 'from-emerald-500 to-cyan-400', badge: 'text-emerald-300 border-emerald-500/40', label: '充沛 GREEN' },
  YELLOW: { bar: 'from-amber-400 to-yellow-300', badge: 'text-amber-300 border-amber-500/40', label: '预警 YELLOW' },
  ORANGE_SOFT_STOP: { bar: 'from-orange-500 to-amber-500', badge: 'text-orange-300 border-orange-500/40', label: '软停 ORANGE' },
  RED_LOCKED: { bar: 'from-rose-600 to-red-500', badge: 'text-rose-300 border-rose-500/40', label: '锁死 RED' },
};

export function VaultReactorView() {
  const quotaLedgers = useTownStore((s) => s.quotaLedgers);
  const addToast = useTownStore((s) => s.addToast);
  const refreshZonesAndAgents = useTownStore((s) => s.refreshZonesAndAgents);

  const [endpoints, setEndpoints] = useState<ApiEndpointRecord[]>([]);
  const [models, setModels] = useState<ApiModelRecord[]>([]);
  const [epName, setEpName] = useState('');
  const [protocolType, setProtocolType] = useState<ProtocolType>('OPENAI_COMPAT');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [newModelEpId, setNewModelEpId] = useState('');
  const [newModelName, setNewModelName] = useState('');
  const [newModelKind, setNewModelKind] = useState<'CHAT' | 'EMBEDDING'>('CHAT');
  const [busyId, setBusyId] = useState<string | null>(null);
  /** Set when a fetch returned models: drives the import dialog. */
  const [importTarget, setImportTarget] = useState<{
    endpointId: string;
    endpointName: string;
    models: Array<{ id: string; displayName?: string; contextLimit?: number }>;
  } | null>(null);
  /** Model id whose test bubble is open. */
  const [testModelId, setTestModelId] = useState<string | null>(null);
  /*
   * Drag-to-swap state.
   *
   * A pairwise swap, not a reindex: dragging one card onto another trades their
   * weights and leaves every other model untouched, which is what the old dropdown
   * did and what the comment on the card explains. Only the gesture is new.
   */
  const [dragModelId, setDragModelId] = useState<string | null>(null);
  const [dragOverModelId, setDragOverModelId] = useState<string | null>(null);

  const sankeyRef = useRef<HTMLDivElement>(null);

  const loadData = async () => {
    try {
      const [epRes, modRes] = await Promise.all([townApi.getEndpoints(), townApi.getModels()]);
      setEndpoints(epRes.endpoints);
      setModels(modRes.models);
      if (!newModelEpId && epRes.endpoints[0]) {
        setNewModelEpId(epRes.endpoints[0].endpoint_id);
      }
    } catch {
      // Offline preview fallback
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  /*
   * Sankey from the real ledger, not a shape drawn by hand.
   *
   * The previous chart fed the prompt total into two fixed branches at 35% and
   * 65% — numbers that were invented, not measured — so a healthy town and a
   * nearly exhausted one drew the same picture. The four scopes the ledger
   * actually has are the branches: endpoint quota, zone quota, the mayor's
   * reserve and system overhead. A scope with no spend is omitted rather than
   * drawn as a zero-width band, and when the ledger is empty the panel says so
   * instead of falling back to placeholder figures.
   */
  useEffect(() => {
    if (!sankeyRef.current) return;
    const chart = echarts.init(sankeyRef.current);

    const byScope = new Map<string, { prompt: number; think: number; output: number }>();
    for (const ledger of quotaLedgers) {
      const entry = byScope.get(ledger.scope_type) ?? { prompt: 0, think: 0, output: 0 };
      entry.prompt += Number(ledger.prompt_tokens_sum ?? 0);
      entry.think += Number(ledger.thinking_tokens_sum ?? 0);
      entry.output += Number(ledger.output_tokens_sum ?? 0);
      byScope.set(ledger.scope_type, entry);
    }

    const scopeLabels: Record<string, string> = {
      ENDPOINT: '渠道日额度',
      ZONE: '区域日额度',
      MAYOR_RESERVE_POOL: '镇长备用金',
      SYSTEM_OVERHEAD: '系统开销',
    };

    const nodes: Array<{ name: string }> = [];
    const links: Array<{ source: string; target: string; value: number }> = [];
    let anyFlow = false;

    // The pool is what the scopes draw from; its height is their real sum.
    nodes.push({ name: '算力总池' });

    for (const [scope, sums] of byScope) {
      const label = scopeLabels[scope] ?? scope;
      for (const [kind, value] of [
        ['前缀输入', sums.prompt],
        ['思考', sums.think],
        ['输出', sums.output],
      ] as const) {
        if (value <= 0) continue;
        anyFlow = true;
        const sink = `${label} · ${kind}`;
        if (!nodes.some((n) => n.name === sink)) nodes.push({ name: sink });
        links.push({ source: label, target: sink, value });
      }
      const scopeTotal = sums.prompt + sums.think + sums.output;
      if (scopeTotal > 0) {
        if (!nodes.some((n) => n.name === label)) nodes.push({ name: label });
        links.push({ source: '算力总池', target: label, value: scopeTotal });
      }
    }

    if (!anyFlow) {
      // Drawing a placeholder would be the same lie in a different shape.
      chart.setOption({
        backgroundColor: 'transparent',
        title: {
          text: '今日尚无真实消耗记录',
          left: 'center',
          top: 'middle',
          textStyle: { color: '#94a3b8', fontSize: 12, fontWeight: 'normal' },
        },
        series: [],
      });
    } else {
      chart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'item' },
        series: [
          {
            type: 'sankey',
            layout: 'none',
            emphasis: { focus: 'adjacency' },
            lineStyle: { color: 'gradient', curveness: 0.5 },
            label: { color: '#e2e8f0', fontSize: 11 },
            data: nodes,
            links,
          },
        ],
      });
    }

    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.dispose();
    };
  }, [quotaLedgers]);

  const handleAddEndpoint = async () => {
    if (!epName.trim() || !baseUrl.trim() || !apiKey.trim()) return;
    setBusyId('add-ep');
    try {
      const { endpoint } = await townApi.createEndpoint({
        display_name: epName.trim(),
        protocol_type: protocolType,
        base_url: baseUrl.trim(),
        api_key: apiKey.trim(),
      });
      setEpName('');
      setBaseUrl('');
      setApiKey('');
      await townApi.fetchEndpointModels(endpoint.endpoint_id).catch(() => undefined);
      await loadData();
      addToast({ title: 'API 中转站已添加', message: endpoint.display_name, level: 'info' });
    } catch (err) {
      addToast({ title: '添加失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    } finally {
      setBusyId(null);
    }
  };

  /*
   * Fetching models opens the import dialog.
   *
   * It used to refresh a cache and raise a toast — "found 24 models" with no way
   * to put any of them into `api_models`, which is the only thing the operator
   * wanted. The batch endpoint existed for exactly this screen.
   */
  const handleFetchModels = async (epId: string) => {
    setBusyId(`fetch-${epId}`);
    try {
      const res = await townApi.fetchEndpointModels(epId);
      const endpointName =
        endpoints.find((ep) => ep.endpoint_id === epId)?.display_name ?? epId;
      if (res.models.length === 0) {
        addToast({
          title: '上游未返回模型',
          message: `${endpointName}：可在下方手填模型名`,
          level: 'error',
        });
      } else {
        setImportTarget({ endpointId: epId, endpointName, models: res.models });
      }
    } catch (err) {
      addToast({ title: '拉取失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateModel = async () => {
    if (!newModelEpId || !newModelName.trim()) return;
    setBusyId('add-model');
    try {
      await townApi.createModel({
        endpoint_id: newModelEpId,
        model_name: newModelName.trim(),
        model_kind: newModelKind,
        routing_tags: newModelKind === 'EMBEDDING' ? ['tier:embedding'] : ['tier:workhorse'],
      });
      setNewModelName('');
      await loadData();
      addToast({ title: '模型已挂载', message: newModelName, level: 'info' });
    } catch (err) {
      addToast({ title: '挂载失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    } finally {
      setBusyId(null);
    }
  };

  const handleGearChange = async (model: ApiModelRecord, gear: ThinkingGear) => {
    try {
      await townApi.patchModel(model.model_id, { override_thinking_level: gear });
      await loadData();
    } catch (err) {
      addToast({ title: '档位更新失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const handleProbe = async (modelId: string) => {
    setBusyId(`probe-${modelId}`);
    try {
      const res = await townApi.probeModel(modelId);
      await loadData();
      addToast({
        title: '测速与工具体检完成',
        message: `延迟 ${res.latencyMs ?? '-'}ms · ${res.tokensPerSec ?? '-'} tok/s`,
        level: 'info',
      });
    } catch (err) {
      addToast({ title: '体检失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    } finally {
      setBusyId(null);
    }
  };

  /*
   * Cloning (spec §5.2 item 2 of the five).
   *
   * The id is derived from the source plus a short suffix rather than asked for:
   * a second account at the same vendor is by definition the same model on a new
   * channel, and typing an id by hand is how two models end up with names that
   * do not say which account serves them.
   */
  const handleCloneEndpoint = async (endpoint: ApiEndpointRecord) => {
    setBusyId(`clone-ep-${endpoint.endpoint_id}`);
    const suffix = Date.now().toString(36).slice(-4);
    try {
      await townApi.cloneEndpoint(endpoint.endpoint_id, {
        endpointId: `${endpoint.endpoint_id}_copy_${suffix}`,
        displayName: `${endpoint.display_name} (副本)`,
      });
      await loadData();
      addToast({ title: '渠道已克隆', message: endpoint.display_name, level: 'info' });
    } catch (err) {
      addToast({ title: '克隆失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    } finally {
      setBusyId(null);
    }
  };

  const handleCloneModel = async (model: ApiModelRecord, targetEndpointId: string) => {
    if (!targetEndpointId) return;
    setBusyId(`clone-model-${model.model_id}`);
    try {
      await townApi.cloneModel(model.model_id, {
        targetEndpointId,
        modelId: `${targetEndpointId}:${model.model_name}`,
      });
      await loadData();
      addToast({ title: '模型已克隆', message: `${model.model_name} → ${targetEndpointId}`, level: 'info' });
    } catch (err) {
      addToast({ title: '克隆失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    } finally {
      setBusyId(null);
    }
  };

  /*
   * Priority is a plain numeric column, so "drag to reorder" is a swap of two
   * values rather than a list reindex. Swapping keeps the set of weights stable:
   * a re-index would silently renumber every model and change routing order
   * beyond the two the owner moved.
   */
  const handleSwapPriority = async (a: ApiModelRecord, b: ApiModelRecord) => {
    setBusyId(`prio-${a.model_id}`);
    try {
      await Promise.all([
        townApi.patchModel(a.model_id, { priority_weight: b.priority_weight }),
        townApi.patchModel(b.model_id, { priority_weight: a.priority_weight }),
      ]);
      await loadData();
      addToast({ title: '优先级已调整', message: `${a.model_name} ⇅ ${b.model_name}`, level: 'info' });
    } catch (err) {
      addToast({ title: '调整失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    } finally {
      setBusyId(null);
    }
  };

  const handleTopup = async (scopeType: string, scopeId: string) => {
    try {
      await townApi.topupQuota({ scopeType, scopeId, tokens: 500_000 });
      await refreshZonesAndAgents();
      addToast({ title: '紧急注资成功', message: `${scopeId} +500,000 虚拟额度`, level: 'info' });
    } catch (err) {
      addToast({ title: '注资失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const handleReset = async (scopeType: string, scopeId: string) => {
    try {
      await townApi.resetQuota({ scopeType, scopeId });
      await loadData();
      addToast({ title: '水表已清零', message: scopeId, level: 'info' });
    } catch (err) {
      addToast({
        title: '清零失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  return (
    <div className="space-y-4 text-xs">
      {/* 4-Color Liquid Energy Reactor Pillars */}
      <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-amber-500/30 space-y-3">
        <div className="font-medium text-amber-200 flex items-center gap-1.5">
          <Zap className="w-4 h-4 text-amber-400" />
          <span>四色液态能量柱反应堆（按主人时区日度水表）</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {(quotaLedgers.length > 0
            ? quotaLedgers
            : []
          ).map((ledger) => {
            const st = THRESHOLD_STYLES[ledger.threshold_state] ?? THRESHOLD_STYLES.GREEN!;
            const pct = Math.min(
              100,
              Math.round((Number(ledger.consumed_tokens) / Math.max(1, Number(ledger.virtual_limit_tokens))) * 100),
            );
            return (
              <div key={`${ledger.scope_type}-${ledger.scope_id}`} className="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-slate-200 truncate">{ledger.scope_id}</span>
                  <span className={`px-1.5 py-0.5 rounded border text-[10px] ${st.badge}`}>{st.label}</span>
                </div>
                <div className="w-full h-3 rounded-full bg-slate-900 overflow-hidden border border-slate-800">
                  <div className={`h-full bg-gradient-to-r ${st.bar}`} style={{ width: `${Math.max(4, pct)}%` }} />
                </div>
                <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono">
                  <span>
                    {Number(ledger.consumed_tokens).toLocaleString()} / {Number(ledger.virtual_limit_tokens).toLocaleString()}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleTopup(ledger.scope_type, ledger.scope_id)}
                    className="text-amber-300 hover:underline cursor-pointer"
                  >
                    +500K 加额
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleReset(ledger.scope_type, ledger.scope_id)}
                    className="text-rose-300 hover:underline cursor-pointer"
                  >
                    清零
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* ECharts Sankey */}
      <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800">
        <div className="font-medium text-cyan-200 mb-1">算力流向桑基图（ECharts 2D）</div>
        <div ref={sankeyRef} className="w-full h-52" />
      </div>

      {/* Parent Endpoint + Child Model Pool */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2.5">
          <div className="font-medium text-sky-200 flex items-center gap-1.5">
            <Plus className="w-3.5 h-3.5" />
            <span>父表 `api_endpoints`（中转站 / 供应商）</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input
              value={epName}
              onChange={(e) => setEpName(e.target.value)}
              placeholder="中转站名称"
              className="rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-slate-100"
            />
            <select
              value={protocolType}
              onChange={(e) => setProtocolType(e.target.value as ProtocolType)}
              className="rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-slate-100"
            >
              <option value="OPENAI_COMPAT">OPENAI_COMPAT</option>
              <option value="OPENAI_RESPONSES">OPENAI_RESPONSES</option>
              <option value="ANTHROPIC">ANTHROPIC</option>
              <option value="GEMINI">GEMINI</option>
            </select>
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="Base URL"
              className="col-span-2 rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-1.5 font-mono text-slate-100"
            />
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="API Key (Vault 加密)"
              className="rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-1.5 font-mono text-slate-100"
            />
            <button
              type="button"
              disabled={busyId === 'add-ep'}
              onClick={() => void handleAddEndpoint()}
              className="rounded-xl bg-sky-500/25 border border-sky-400/40 text-sky-100 cursor-pointer"
            >
              新增中转站
            </button>
          </div>

          <div className="space-y-1.5 max-h-40 overflow-y-auto holo-scroll">
            {endpoints.map((ep) => (
              <div key={ep.endpoint_id} className="p-2 rounded-xl bg-slate-950/75 border border-slate-800 space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-slate-100 font-medium truncate">{ep.display_name}</div>
                    <div className="text-[10px] font-mono text-slate-400 truncate">
                      {ep.protocol_type} · {ep.base_url}
                    </div>
                    <div className="text-[10px] font-mono text-slate-500">
                      并发 {ep.max_concurrency ?? 5} · 日额度 {Number(ep.daily_virtual_quota ?? 0).toLocaleString()}
                      {ep.enabled === false ? ' · 已停用' : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={busyId === `clone-ep-${ep.endpoint_id}`}
                      onClick={() => void handleCloneEndpoint(ep)}
                      className="px-2 py-1 rounded-lg bg-violet-500/20 border border-violet-400/35 text-violet-200 flex items-center gap-1 cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                      <span>克隆</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === `fetch-${ep.endpoint_id}`}
                      onClick={() => void handleFetchModels(ep.endpoint_id)}
                      className="px-2 py-1 rounded-lg bg-cyan-500/20 border border-cyan-400/35 text-cyan-200 flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>拉模型</span>
                    </button>
                  </div>
                </div>
                {/* Cooldown / edit / enable / delete live here, next to the row
                    they act on; every one of them had a route and no button. */}
                <EndpointControls endpoint={ep} onChanged={() => void loadData()} />
              </div>
            ))}
          </div>
        </div>

        <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2.5">
          <div className="font-medium text-emerald-200 flex items-center gap-1.5">
            <Cpu className="w-3.5 h-3.5" />
            <span>子表 `api_models`（对话 & Embedding 槽 · 思考档位灰度控制）</span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <select
              value={newModelEpId}
              onChange={(e) => setNewModelEpId(e.target.value)}
              className="rounded-xl bg-slate-950 border border-slate-700 px-2 py-1.5 text-slate-100"
            >
              {endpoints.map((ep) => (
                <option key={ep.endpoint_id} value={ep.endpoint_id}>
                  {ep.display_name}
                </option>
              ))}
            </select>
            <input
              value={newModelName}
              onChange={(e) => setNewModelName(e.target.value)}
              placeholder="模型名 (如 deepseek-chat)"
              className="rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-1.5 font-mono text-slate-100"
            />
            <div className="flex gap-1">
              <select
                value={newModelKind}
                onChange={(e) => setNewModelKind(e.target.value as 'CHAT' | 'EMBEDDING')}
                className="rounded-xl bg-slate-950 border border-slate-700 px-2 py-1.5 text-slate-100"
              >
                <option value="CHAT">CHAT</option>
                <option value="EMBEDDING">EMBED</option>
              </select>
              <button
                type="button"
                disabled={busyId === 'add-model'}
                onClick={() => void handleCreateModel()}
                className="flex-1 rounded-xl bg-emerald-500/25 border border-emerald-400/40 text-emerald-100 cursor-pointer"
              >
                挂载
              </button>
            </div>
          </div>

          <div className="space-y-2 max-h-48 overflow-y-auto holo-scroll">
            {[...models]
              .sort((a, b) => b.priority_weight - a.priority_weight)
              .map((m) => {
              const supported = m.supported_thinking_gears ?? [];
              const isNoneCap = m.thinking_capability === 'NONE';
              const peers = models.filter((other) => other.model_id !== m.model_id);
              return (
                <div
                  key={m.model_id}
                  draggable={busyId !== `prio-${m.model_id}`}
                  onDragStart={(e) => {
                    setDragModelId(m.model_id);
                    // The id is the payload, so a drop does not depend on the card
                    // staying mounted while the drag is in flight.
                    e.dataTransfer.setData('text/plain', m.model_id);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragEnd={() => {
                    setDragModelId(null);
                    setDragOverModelId(null);
                  }}
                  onDragOver={(e) => {
                    if (!dragModelId || dragModelId === m.model_id) return;
                    // preventDefault is what marks this element as a valid drop target.
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    setDragOverModelId(m.model_id);
                  }}
                  onDragLeave={() => {
                    setDragOverModelId((cur) => (cur === m.model_id ? null : cur));
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const sourceId = e.dataTransfer.getData('text/plain');
                    setDragOverModelId(null);
                    setDragModelId(null);
                    if (!sourceId || sourceId === m.model_id) return;
                    const source = models.find((x) => x.model_id === sourceId);
                    if (source) void handleSwapPriority(source, m);
                  }}
                  className={
                    'p-2.5 rounded-xl bg-slate-950/75 border space-y-1.5 transition ' +
                    (dragOverModelId === m.model_id
                      ? 'border-amber-400/70 bg-amber-500/10'
                      : dragModelId === m.model_id
                        ? 'border-slate-600 opacity-60'
                        : 'border-slate-800')
                  }
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-mono text-slate-100 truncate">
                      {m.model_name}{' '}
                      <span className="text-[10px] text-cyan-300">
                        [{m.model_kind}] · {m.thinking_capability}
                      </span>
                      <span className="text-[10px] text-amber-300 ml-1">
                        权重 {m.priority_weight}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {/*
                        Keyboard fallback for the drag-to-swap gesture on the card.
                        Both do the same thing — two weights trade places, every other
                        model keeps its weight. A drag-and-reindex was rejected for the
                        reason it always was: it renumbers the whole list and changes
                        routing order for models the owner never touched.
                      */}
                      <button
                        type="button"
                        onClick={() =>
                          setTestModelId((current) => (current === m.model_id ? null : m.model_id))
                        }
                        className="px-1.5 py-0.5 rounded bg-cyan-500/20 border border-cyan-400/40 text-cyan-200 text-[10px] cursor-pointer"
                      >
                        试聊
                      </button>
                      <select
                        value=""
                        disabled={peers.length === 0 || busyId === `prio-${m.model_id}`}
                        onChange={(e) => {
                          const peer = peers.find((p) => p.model_id === e.target.value);
                          if (peer) void handleSwapPriority(m, peer);
                        }}
                        className="rounded bg-slate-900 border border-amber-500/40 text-amber-200 text-[10px] px-1 py-0.5 cursor-pointer"
                        title="与另一模型交换优先级权重"
                      >
                        <option value="">⇅</option>
                        {peers.map((peer) => (
                          <option key={peer.model_id} value={peer.model_id}>
                            {peer.model_name} ({peer.priority_weight})
                          </option>
                        ))}
                      </select>
                      {testModelId === m.model_id && (
                        <ModelTestBubble
                          modelId={m.model_id}
                          modelName={m.model_name}
                          onClose={() => setTestModelId(null)}
                        />
                      )}
                      <select
                        value=""
                        disabled={endpoints.length < 2 || busyId === `clone-model-${m.model_id}`}
                        onChange={(e) => {
                          if (e.target.value) void handleCloneModel(m, e.target.value);
                        }}
                        className="rounded bg-slate-900 border border-violet-500/40 text-violet-200 text-[10px] px-1 py-0.5 cursor-pointer"
                        title="克隆到另一个渠道"
                      >
                        <option value="">📋</option>
                        {endpoints
                          .filter((ep) => ep.endpoint_id !== m.endpoint_id)
                          .map((ep) => (
                            <option key={ep.endpoint_id} value={ep.endpoint_id}>
                              {ep.display_name}
                            </option>
                          ))}
                      </select>
                      <button
                        type="button"
                        disabled={busyId === `probe-${m.model_id}`}
                        onClick={() => void handleProbe(m.model_id)}
                        className="px-2 py-0.5 rounded bg-sky-500/20 border border-sky-400/40 text-sky-200 flex items-center gap-1 cursor-pointer"
                      >
                        <Gauge className="w-3 h-3" />
                        <span>体检 {m.last_latency_ms ? `${m.last_latency_ms}ms` : ''}</span>
                      </button>
                    </div>                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="text-[10px] text-slate-400 mr-1">思考档位:</span>
                    {ALL_GEARS.map((gear) => {
                      const allowed = !isNoneCap && (supported.length === 0 || supported.includes(gear));
                      const active = m.override_thinking_level === gear;
                      return (
                        <button
                          key={gear}
                          type="button"
                          disabled={!allowed}
                          onClick={() => void handleGearChange(m, gear)}
                          className={`px-2 py-0.5 rounded text-[10px] font-mono border transition ${
                            !allowed
                              ? 'opacity-30 bg-slate-900 border-slate-800 text-slate-600 cursor-not-allowed'
                              : active
                                ? 'bg-amber-500/30 border-amber-400 text-amber-200 cursor-pointer'
                                : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-cyan-400 cursor-pointer'
                          }`}
                        >
                          {gear}
                        </button>
                      );
                    })}
                  </div>
                  {/* Enable/disable, context-window override, delete. */}
                  <ModelRowActions
                    model={m}
                    busyId={busyId}
                    onBusy={setBusyId}
                    onChanged={() => void loadData()}
                    onToast={addToast}
                  />
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {importTarget && (
        <ModelImportDialog
          endpointId={importTarget.endpointId}
          endpointName={importTarget.endpointName}
          models={importTarget.models}
          onClose={() => setImportTarget(null)}
          onImported={() => void loadData()}
        />
      )}
    </div>
  );
}
