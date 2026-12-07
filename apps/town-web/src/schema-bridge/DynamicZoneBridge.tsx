import type { ZoneUiSpec } from '@ai-town/shared-types';
import { Activity, Clock, Cpu, FileBox, Monitor, Play, Settings2, Table2 } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { TownZone } from '../types/town';

export function sanitizeSafeUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/api/') || trimmed.startsWith('depot://')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

interface DynamicZoneBridgeProps {
  zone: TownZone;
  uiSchema: ZoneUiSpec;
}

export function DynamicZoneBridge({ zone, uiSchema }: DynamicZoneBridgeProps) {
  const screenFrames = useTownStore((s) => s.screenFrames);
  const cyberpulseLines = useTownStore((s) => s.cyberpulseLines);
  const addToast = useTownStore((s) => s.addToast);
  const refreshZonesAndAgents = useTownStore((s) => s.refreshZonesAndAgents);

  const widgets = uiSchema.widgets ?? [];
  if (widgets.length === 0) {
    return (
      <div className="p-4 rounded-2xl bg-slate-900/70 border border-slate-800 text-xs text-slate-400">
        该区域未声明扩展微件，已由专属奇观视图接管渲染。
      </div>
    );
  }

  const handleQuickAction = async (action: string) => {
    try {
      if (action === 'pause') await townApi.pauseZone(zone.zone_id);
      else if (action === 'resume') await townApi.resumeZone(zone.zone_id);
      else if (action === 'restart') await townApi.restartZone(zone.zone_id);
      await refreshZonesAndAgents();
      addToast({ title: '区域指令已下发', message: `${zone.display_name} -> ${action}`, level: 'info' });
    } catch (err) {
      addToast({
        title: '区域操作失败',
        message: err instanceof Error ? err.message : '操作失败',
        level: 'error',
        healActionId: `zone.${zone.zone_id}.${action}`,
      });
    }
  };

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
      {widgets.map((widget) => {
        const cfg = widget.config ?? {};
        switch (widget.kind) {
          case 'building_3d_spec':
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-sky-500/25 space-y-1.5">
                <div className="font-medium text-sky-200 flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5" />
                  <span>{widget.title}</span>
                </div>
                <div className="text-slate-300 font-mono">
                  坐标 ({zone.grid_x}, {zone.grid_z}) · 轮廓 {uiSchema.building_style?.silhouette ?? 'module'} · 高度{' '}
                  {uiSchema.building_style?.height_units ?? 3}u
                </div>
              </div>
            );

          case 'kpi_stat_cards': {
            const items = Array.isArray(cfg.items)
              ? (cfg.items as Array<{ label: string; value: string | number }>)
              : [
                  { label: '运行状态', value: zone.runtime_status },
                  { label: '并发槽位', value: `${zone.active_slots ?? 0}/${zone.max_action_slots}` },
                  { label: '生命周期', value: zone.lifecycle_mode },
                ];
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-cyan-500/25 space-y-2">
                <div className="font-medium text-cyan-200">{widget.title}</div>
                <div className="grid grid-cols-3 gap-2">
                  {items.map((it, idx) => (
                    <div key={`${widget.id}-kpi-${idx}`} className="p-2 rounded-xl bg-slate-950/75 border border-slate-800">
                      <div className="text-[10px] text-slate-400">{it.label}</div>
                      <div className="font-mono text-cyan-300 mt-0.5 truncate">{String(it.value)}</div>
                    </div>
                  ))}
                </div>
              </div>
            );
          }

          case 'slot_and_timer_bar': {
            const pct = zone.async_progress ?? Math.min(100, ((zone.active_slots ?? 0) / Math.max(1, zone.max_action_slots)) * 100);
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-amber-500/25 space-y-2">
                <div className="flex items-center justify-between font-medium text-amber-200">
                  <span className="flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5" />
                    <span>{widget.title}</span>
                  </span>
                  <span className="font-mono text-[11px]">TTL {zone.lease_ttl_sec}s</span>
                </div>
                <div className="w-full h-2.5 rounded-full bg-slate-950 overflow-hidden border border-slate-800">
                  <div
                    className="h-full bg-gradient-to-r from-amber-400 to-cyan-400 transition-all"
                    style={{ width: `${Math.max(4, pct)}%` }}
                  />
                </div>
              </div>
            );
          }

          case 'cyber_flow_monitor': {
            const zoneLines = cyberpulseLines.slice(-6);
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-cyan-500/25 space-y-2">
                <div className="font-medium text-cyan-200 flex items-center gap-1.5">
                  <Activity className="w-3.5 h-3.5" />
                  <span>{widget.title}</span>
                </div>
                <div className="font-mono text-[11px] space-y-1 max-h-28 overflow-y-auto holo-scroll">
                  {zoneLines.length === 0 ? (
                    <div className="text-slate-500">脉冲通道静默中</div>
                  ) : (
                    zoneLines.map((l) => (
                      <div key={l.id} className="text-slate-300 truncate">
                        [{l.lane}] {l.text}
                      </div>
                    ))
                  )}
                </div>
              </div>
            );
          }

          case 'artifact_preview_grid': {
            const artifacts = Array.isArray(cfg.artifacts)
              ? (cfg.artifacts as Array<{ name: string; uri: string }>)
              : [];
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-purple-500/25 space-y-2">
                <div className="font-medium text-purple-200 flex items-center gap-1.5">
                  <FileBox className="w-3.5 h-3.5" />
                  <span>{widget.title}</span>
                </div>
                {artifacts.length === 0 ? (
                  <div className="text-slate-400">0444 内容寻址驿站已就绪，产出物将在此只读展示。</div>
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    {artifacts.map((art, i) => {
                      const safe = sanitizeSafeUrl(art.uri);
                      return (
                        <div key={`${widget.id}-art-${i}`} className="p-2 rounded-xl bg-slate-950/75 border border-slate-800 truncate">
                          {safe ? (
                            <a href={safe} target="_blank" rel="noreferrer" className="text-purple-300 hover:underline">
                              {art.name}
                            </a>
                          ) : (
                            <span className="text-slate-400">{art.name} (已拦截不安全 URI)</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          }

          case 'structured_data_table': {
            const rows = Array.isArray(cfg.rows) ? (cfg.rows as Array<Record<string, unknown>>) : [];
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-emerald-500/25 space-y-2 md:col-span-2">
                <div className="font-medium text-emerald-200 flex items-center gap-1.5">
                  <Table2 className="w-3.5 h-3.5" />
                  <span>{widget.title}</span>
                </div>
                {rows.length === 0 ? (
                  <div className="text-slate-400">暂无结构化记录</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-slate-800 text-slate-400">
                          {Object.keys(rows[0] ?? {}).map((col) => (
                            <th key={col} className="py-1 px-2 font-mono">{col}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {rows.slice(0, 8).map((r, rIdx) => (
                          <tr key={rIdx} className="border-b border-slate-900 text-slate-200">
                            {Object.values(r).map((val, cIdx) => (
                              <td key={cIdx} className="py-1 px-2">{String(val ?? '')}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          }

          case 'quick_action_buttons':
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-rose-500/25 space-y-2">
                <div className="font-medium text-rose-200 flex items-center gap-1.5">
                  <Play className="w-3.5 h-3.5" />
                  <span>{widget.title}</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleQuickAction('resume')}
                    className="px-3 py-1.5 rounded-xl bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 cursor-pointer"
                  >
                    唤醒区域
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleQuickAction('pause')}
                    className="px-3 py-1.5 rounded-xl bg-amber-500/20 border border-amber-400/40 text-amber-200 cursor-pointer"
                  >
                    休眠释放内存
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleQuickAction('restart')}
                    className="px-3 py-1.5 rounded-xl bg-sky-500/20 border border-sky-400/40 text-sky-200 cursor-pointer"
                  >
                    重启进程
                  </button>
                </div>
              </div>
            );

          case 'zone_config_panel':
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-700 space-y-2">
                <div className="font-medium text-slate-200 flex items-center gap-1.5">
                  <Settings2 className="w-3.5 h-3.5" />
                  <span>{widget.title}</span>
                </div>
                <div className="text-slate-300 font-mono">
                  适配器：{zone.adapter_type} · 闲置休眠：{zone.idle_sleep_sec}s · 自治覆盖：{zone.autonomy_override ?? '继承全局'}
                </div>
              </div>
            );

          case 'live_screen_mirror': {
            const frame = screenFrames[zone.zone_id];
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-orange-500/30 space-y-2 md:col-span-2">
                <div className="font-medium text-orange-200 flex items-center gap-1.5">
                  <Monitor className="w-3.5 h-3.5" />
                  <span>{widget.title}</span>
                </div>
                {frame ? (
                  <img src={frame.src} alt={zone.display_name} className="w-full max-h-64 object-contain rounded-xl border border-slate-800" />
                ) : (
                  <div className="py-6 text-center text-slate-500 border border-dashed border-slate-800 rounded-xl">
                    等待 `town.screen.stream` 实时画面帧…
                  </div>
                )}
              </div>
            );
          }

          default:
            return null;
        }
      })}
    </div>
  );
}
