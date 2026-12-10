import { Building2, Pause, Play, RotateCw, Trash2, Users, X } from 'lucide-react';
import { townApi } from '../api/client';
import { DynamicZoneBridge } from '../schema-bridge/DynamicZoneBridge';
import { useTownStore } from '../store/townStore';
import { ArchivesDossierView } from './ArchivesDossierView';
import { AuditOpsView } from './AuditOpsView';
import { CitadelStrategyView } from './CitadelStrategyView';
import { LibraryNebulaView } from './LibraryNebulaView';
import { NexusRailwayView } from './NexusRailwayView';
import { PerceptionRadarView } from './PerceptionRadarView';
import { SkillHubView } from './SkillHubView';
import { VaultReactorView } from './VaultReactorView';
import { DepotDossierView } from './DepotDossierView';
import { ConciergeCalendarView } from './ConciergeCalendarView';
import { FoundryView } from './FoundryView';

export function BuildingModal() {
  const target = useTownStore((s) => s.activeInspectorTarget);
  const zones = useTownStore((s) => s.zones);
  const agents = useTownStore((s) => s.agents);
  const setInspectorTarget = useTownStore((s) => s.setInspectorTarget);
  const openAgentChat = useTownStore((s) => s.openAgentChat);
  const refreshZonesAndAgents = useTownStore((s) => s.refreshZonesAndAgents);
  const addToast = useTownStore((s) => s.addToast);

  if (target?.kind !== 'zone') return null;
  const zone = zones.find((z) => z.zone_id === target.zoneId);
  if (!zone) return null;

  const zoneAgents = agents.filter(
    (a) => a.current_zone_id === zone.zone_id || a.home_zone_id === zone.zone_id,
  );
  const accent = zone.ui_schema_json?.building_style?.accent_hex ?? '#38bdf8';

  const handleLifecycle = async (action: 'pause' | 'resume' | 'restart' | 'delete') => {
    try {
      if (action === 'pause') await townApi.pauseZone(zone.zone_id);
      else if (action === 'resume') await townApi.resumeZone(zone.zone_id);
      else if (action === 'restart') await townApi.restartZone(zone.zone_id);
      else if (action === 'delete') {
        await townApi.deleteZone(zone.zone_id);
        setInspectorTarget(null);
      }
      await refreshZonesAndAgents();
      addToast({ title: '区域指令完成', message: `${zone.display_name} · ${action}`, level: 'info' });
    } catch (err) {
      addToast({
        title: '区域操作失败',
        message: err instanceof Error ? err.message : '操作失败',
        level: 'error',
        healActionId: `zone.${zone.zone_id}.${action}`,
      });
    }
  };

  const renderSpecializedBody = () => {
    switch (zone.zone_id) {
      case 'zone.vault':
        return <VaultReactorView />;
      case 'zone.nexus':
        return <NexusRailwayView />;
      case 'zone.library':
        return <LibraryNebulaView />;
      case 'zone.archives':
        return <ArchivesDossierView />;
      case 'zone.skill_hub':
        return <SkillHubView />;
      case 'zone.perception':
        return <PerceptionRadarView />;
      case 'zone.depot':
        return <DepotDossierView />;
      // The owner's life ledger lives inside the citadel per spec 7.1: keep its
      // schema widgets and append the ledger below them.
      case 'zone.citadel':
        return (
          <div className="space-y-3">
            <DynamicZoneBridge zone={zone} uiSchema={zone.ui_schema_json} />
            <CitadelStrategyView />
            <ConciergeCalendarView />
          </div>
        );
      case 'zone.audit_ops':
        return <AuditOpsView />;
      /*
       * The foundry had no panel of its own, so clicking it fell through to the
       * schema bridge, whose quick-action buttons posted an empty wish and got a 400.
       */
      case 'zone.foundry':
        return <FoundryView />;
      default:
        return <DynamicZoneBridge zone={zone} uiSchema={zone.ui_schema_json} />;
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 bg-slate-950/45 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6"
      /* Outside the card closes it; the card stops the event so a click inside never does. */
      onClick={() => setInspectorTarget(null)}
    >
      <div
        className="holo-glass rounded-3xl w-full max-w-5xl max-h-[88vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-700/70 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div
              className="w-9 h-9 rounded-xl border flex items-center justify-center"
              style={{ borderColor: accent, backgroundColor: `${accent}22` }}
            >
              <Building2 className="w-4 h-4" style={{ color: accent }} />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-100">{zone.display_name}</div>
              <div className="text-[11px] font-mono text-slate-400">
                {zone.zone_id} · {zone.adapter_type} · {zone.runtime_status} · 槽位 {zone.active_slots ?? 0}/{zone.max_action_slots}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 text-xs">
            <button
              type="button"
              onClick={() => void handleLifecycle('resume')}
              className="px-2.5 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/30 border border-emerald-400/35 text-emerald-200 flex items-center gap-1 cursor-pointer"
            >
              <Play className="w-3 h-3" /> 唤醒
            </button>
            <button
              type="button"
              onClick={() => void handleLifecycle('pause')}
              className="px-2.5 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/30 border border-amber-400/35 text-amber-200 flex items-center gap-1 cursor-pointer"
            >
              <Pause className="w-3 h-3" /> 休眠
            </button>
            <button
              type="button"
              onClick={() => void handleLifecycle('restart')}
              className="px-2.5 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/30 border border-sky-400/35 text-sky-200 flex items-center gap-1 cursor-pointer"
            >
              <RotateCw className="w-3 h-3" /> 重启
            </button>
            {zone.category !== 'MUNICIPAL' && (
              <button
                type="button"
                onClick={() => void handleLifecycle('delete')}
                className="px-2.5 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/30 border border-rose-400/35 text-rose-200 flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" /> 拆除
              </button>
            )}
            <button
              type="button"
              onClick={() => setInspectorTarget(null)}
              className="p-1.5 rounded-xl hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer ml-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Zone Resident Agents quick bar */}
        {zoneAgents.length > 0 && (
          <div className="px-5 py-2 bg-slate-950/60 border-b border-slate-800/80 flex flex-wrap items-center gap-2 text-xs">
            <span className="text-slate-400 flex items-center gap-1">
              <Users className="w-3.5 h-3.5 text-sky-400" />
              驻区角色:
            </span>
            {zoneAgents.map((ag) => (
              <button
                key={ag.agent_id}
                type="button"
                onClick={() => void openAgentChat(ag.agent_id)}
                className="px-2.5 py-1 rounded-full bg-slate-900 hover:bg-sky-950 border border-sky-400/35 text-sky-100 flex items-center gap-1.5 cursor-pointer"
              >
                <span>{ag.display_name}</span>
                <span className="text-[10px] font-mono text-cyan-300">{ag.lifecycle_state}</span>
              </button>
            ))}
          </div>
        )}

        {/* Modal Body — Strictly 2D Canvas / React Flow / ECharts / Schema Bridge (Zero extra WebGL!) */}
        <div className="p-5 overflow-y-auto holo-scroll">{renderSpecializedBody()}</div>
      </div>
    </div>
  );
}
