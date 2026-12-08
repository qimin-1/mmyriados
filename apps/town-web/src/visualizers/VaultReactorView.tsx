import { useEffect, useRef, useState } from 'react';
import * as echarts from 'echarts';
import type { ProtocolType, ThinkingGear } from '@ai-town/shared-types';
import { Copy, Cpu, Gauge, Plus, RefreshCw, Zap } from 'lucide-react';
import { townApi } from '../api/client';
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

  useEffect(() => {
    if (!sankeyRef.current) return;
    const chart = echarts.init(sankeyRef.current);
    const totalPrompt = quotaLedgers.reduce((s, l) => s + Number(l.prompt_tokens_sum || 0), 0) || 42000;
    const totalThink = quotaLedgers.reduce((s, l) => s + Number(l.thinking_tokens_sum || 0), 0) || 18000;
    const totalOut = quotaLedgers.reduce((s, l) => s + Number(l.output_tokens_sum || 0), 0) || 12000;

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
          data: [
            { name: '算力金库总池' },
            { name: '前缀输入 Prompt' },
            { name: '深度思考 Reasoning' },
            { name: '执行输出 Output' },
            { name: '镇长战略统筹' },
            { name: '区域工具执行' },
          ],
          links: [
            { source: '算力金库总池', target: '前缀输入 Prompt', value: Math.max(100, totalPrompt) },
            { source: '算力金库总池', target: '深度思考 Reasoning', value: Math.max(100, totalThink) },
            { source: '算力金库总池', target: '执行输出 Output', value: Math.max(100, totalOut) },
            { source: '前缀输入 Prompt', target: '镇长战略统筹', value: Math.max(50, Math.round(totalPrompt * 0.35)) },
            { source: '前缀输入 Prompt', target: '区域工具执行', value: Math.max(50, Math.round(totalPrompt * 0.65)) },
            { source: '深度思考 Reasoning', target: '镇长战略统筹', value: Math.max(50, totalThink) },
            { source: '执行输出 Output', target: '区域工具执行', value: Math.max(50, totalOut) },
          ],
        },
      ],
    });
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

  const handleFetchModels = async (epId: string) => {
    setBusyId(`fetch-${epId}`);
    try {
      const res = await townApi.fetchEndpointModels(epId);
      await loadData();
      addToast({ title: '模型清单已刷新', message: `共发现 ${res.models.length} 个模型`, level: 'info' });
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
            : [
                {
                  ledger_date: 'TODAY',
                  scope_type: 'MAYOR_RESERVE_POOL' as const,
                  scope_id: 'MAYOR_RESERVE',
                  virtual_limit_tokens: 1_000_000,
                  consumed_tokens: 185_000,
                  prompt_tokens_sum: 120_000,
                  thinking_tokens_sum: 40_000,
                  output_tokens_sum: 25_000,
                  threshold_state: 'GREEN' as const,
                  manual_topup_tokens: 0,
                },
                {
                  ledger_date: 'TODAY',
                  scope_type: 'SYSTEM_OVERHEAD' as const,
                  scope_id: 'SYSTEM_OVERHEAD',
                  virtual_limit_tokens: 1_000_000,
                  consumed_tokens: 92_000,
                  prompt_tokens_sum: 70_000,
                  thinking_tokens_sum: 12_000,
                  output_tokens_sum: 10_000,
                  threshold_state: 'GREEN' as const,
                  manual_topup_tokens: 0,
                },
              ]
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
              <div key={ep.endpoint_id} className="p-2 rounded-xl bg-slate-950/75 border border-slate-800 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-slate-100 font-medium truncate">{ep.display_name}</div>
                  <div className="text-[10px] font-mono text-slate-400 truncate">
                    {ep.protocol_type} · {ep.base_url}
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
                <div key={m.model_id} className="p-2.5 rounded-xl bg-slate-950/75 border border-slate-800 space-y-1.5">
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
                        Swap with a peer rather than drag: two values trade places
                        and every other model keeps its weight. A drag-and-reindex
                        would renumber the whole list, changing routing order for
                        models the owner never touched.
                      */}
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
                    </div>
                  </div>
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
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
