import type { ZoneUiSpec } from '@ai-town/shared-types';
import { useEffect, useState, type ReactElement } from 'react';
import { Activity, Clock, Cpu, FileBox, Monitor, Play, Settings2, Table2 } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { TownZone } from '../types/town';


/** `depot://sha256:<hash>[/<file>]` as the depot route's `<hash>/<file>` path, else unchanged. */
function depotFetchUrl(value: string, fallbackName: string): string {
  const match = /^depot:\/\/sha256:([^/]+)(?:\/(.*))?$/i.exec(value);
  if (!match) return value;
  const file = match[2] && match[2].length > 0 ? match[2] : fallbackName;
  return `/api/depot/file/${match[1]!}/${encodeURIComponent(file)}`;
}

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

/**
 * One action declared by a `quick_action_buttons` widget.
 *
 * Two declaration styles exist in the database and both must work: municipal
 * zones list `{ id, label, endpoint }` (a REST path the console POSTs to), and
 * foundry zones list `{ tool, label, args }` (a tool the zone itself declares).
 * The widget used to ignore both and draw three hardcoded lifecycle buttons, so
 * a foundry zone's own action was unreachable from the panel that advertises it.
 */
interface DeclaredAction {
  readonly id?: string;
  readonly label: string;
  readonly endpoint?: string;
  readonly tool?: string;
  readonly args?: Record<string, unknown>;
  /**
   * Field names the endpoint or tool insists on.
   *
   * Declared by the zone so the console can refuse an action it cannot populate,
   * instead of POSTing `{}` and reporting the resulting 400 as a failure.
   */
  readonly required?: readonly string[];
}

/**
 * Reads the actions a `quick_action_buttons` widget declares.
 *
 * Three declaration styles exist in the database and all three must work:
 *   * municipal zones: `{ actions: [{ id, label, endpoint }] }` — a REST path;
 *   * some foundry zones: `{ actions: [{ tool, label, args }] }` — a tool;
 *   * the foundry's own template: `{ tool: 'text_stats' }` at the widget level,
 *     with no `actions` array at all — a single button naming the tool.
 *
 * The widget used to ignore every one of them and draw three hardcoded
 * lifecycle buttons, so a foundry zone's own action was unreachable from the
 * panel that advertises it.
 */
function readDeclaredActions(widgetConfig: Record<string, unknown>): DeclaredAction[] {
  const raw = widgetConfig['actions'];
  if (!Array.isArray(raw)) {
    // Widget-level `tool`: the foundry template's single-action form.
    const lone = widgetConfig['tool'];
    if (typeof lone === 'string' && lone) {
      return [{ label: lone, tool: lone }];
    }
    return [];
  }
  const out: DeclaredAction[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const tool = typeof record['tool'] === 'string' ? record['tool'] : undefined;
    const label =
      typeof record['label'] === 'string' && record['label']
        ? record['label']
        : (tool ?? '');
    if (!label) continue;
    const requiredRaw = record['required'];
    const required = Array.isArray(requiredRaw)
      ? requiredRaw.filter((f): f is string => typeof f === 'string')
      : [];
    out.push({
      ...(typeof record['id'] === 'string' ? { id: record['id'] } : {}),
      ...(required.length > 0 ? { required } : {}),
      label,
      ...(typeof record['endpoint'] === 'string' ? { endpoint: record['endpoint'] } : {}),
      ...(tool ? { tool } : {}),
      ...(record['args'] && typeof record['args'] === 'object' && !Array.isArray(record['args'])
        ? { args: record['args'] as Record<string, unknown> }
        : {}),
    });
  }
  return out;
}

/**
 * Turns any API response into rows for a table.
 *
 * The endpoints a widget can name answer in several shapes (`{tasks:[…]}`,
 * `{events:[…]}`, a bare array, a single object). Picking the first array found
 * is honest: the alternative is a per-endpoint table of field names, which would
 * have to be edited every time a zone declares a new source.
 */
function flattenDataRows(body: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(body)) {
    return body.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object');
  }
  if (body && typeof body === 'object') {
    for (const value of Object.values(body as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        return value.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object');
      }
    }
    return [body as Record<string, unknown>];
  }
  return [];
}

/**
 * Fetches a widget's `data_source` when it is a same-origin API path.
 *
 * `structured_data_table` and `artifact_preview_grid` declared a `data_source`
 * and rendered nothing from it — the table always said "暂无结构化记录" and the
 * grid always said "产出物将在此只读展示", regardless of what the API held.
 *
 * External URLs are deliberately not fetched: the widget displays what the town
 * server publishes, and a bridge that follows arbitrary URLs a zone author wrote
 * would be an SSRF surface inside the owner's own session.
 */
function useWidgetData(dataSource: string | undefined): {
  rows: Array<Record<string, unknown>> | null;
  error: string | null;
} {
  const [rows, setRows] = useState<Array<Record<string, unknown>> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!dataSource || !dataSource.startsWith('/api/')) {
      setRows(null);
      setError(null);
      return;
    }
    let cancelled = false;
    void fetch(dataSource, { credentials: 'include' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
        return (await res.json()) as unknown;
      })
      .then((body) => {
        if (cancelled) return;
        setRows(flattenDataRows(body));
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setRows([]);
        setError(err instanceof Error ? err.message : '读取失败');
      });
    return () => {
      cancelled = true;
    };
  }, [dataSource]);

  return { rows, error };
}

/**
 * Artifact grid: inline `config.artifacts` when declared, else the data source.
 *
 * A fetched row is turned into a card only when it names something addressable —
 * a URI is checked by `sanitizeSafeUrl` and a blocked one is shown as blocked
 * rather than dropped, because a missing card is indistinguishable from an
 * empty API.
 */
function ArtifactGridWidget({
  widget,
  inline,
  zoneDisplayName,
}: {
  widget: ZoneUiSpec['widgets'][number];
  inline: Array<{ name: string; uri: string }>;
  zoneDisplayName: string;
}): ReactElement {
  const { rows, error } = useWidgetData(widget.data_source);
  const fetched: Array<{ name: string; uri: string }> = (rows ?? []).flatMap((row) => {
    /*
     * A bare `file_name` is not a servable path: the depot route keys its row by the hash, so
     * `/api/depot/file/<name>` can only 404. Artifacts always carry a `depot://` URI; when one
     * is absent the row simply has no link rather than a broken one.
     */
    const uri =
      typeof row['uri'] === 'string'
        ? depotFetchUrl(row['uri'], String(row['file_name'] ?? 'artifact'))
        : typeof row['depot_uri'] === 'string'
          ? depotFetchUrl(row['depot_uri'], String(row['file_name'] ?? 'artifact'))
          : null;
    if (!uri) return [];
    const name =
      typeof row['name'] === 'string'
        ? row['name']
        : typeof row['file_name'] === 'string'
          ? row['file_name']
          : typeof row['title'] === 'string'
            ? row['title']
            : uri;
    return [{ name, uri }];
  });
  const artifacts = inline.length > 0 ? inline : fetched;

  return (
    <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-purple-500/25 space-y-2">
      <div className="font-medium text-purple-200 flex items-center gap-1.5">
        <FileBox className="w-3.5 h-3.5" />
        <span>{widget.title}</span>
      </div>
      {error && <div className="text-[10px] text-rose-300">读取 {widget.data_source} 失败：{error}</div>}
      {artifacts.length === 0 ? (
        <div className="text-slate-400">{zoneDisplayName} 暂无产出物</div>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          {artifacts.map((art, i) => {
            const safe = sanitizeSafeUrl(art.uri);
            return (
              <div key={`${widget.id}-art-${String(i)}`} className="p-2 rounded-xl bg-slate-950/75 border border-slate-800 truncate">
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

/**
 * Structured table: inline `config.rows` when declared, else the data source.
 *
 * Columns come from the first row, which is what the declaration promises; a
 * row with extra keys loses them rather than producing a ragged table.
 */
function StructuredTableWidget({
  widget,
}: {
  widget: ZoneUiSpec['widgets'][number];
}): ReactElement {
  const { rows: fetched, error } = useWidgetData(widget.data_source);
  const inline = Array.isArray(widget.config['rows'])
    ? (widget.config['rows'] as Array<Record<string, unknown>>)
    : [];
  const rows = inline.length > 0 ? inline : (fetched ?? []);

  return (
    <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-emerald-500/25 space-y-2 md:col-span-2">
      <div className="font-medium text-emerald-200 flex items-center gap-1.5">
        <Table2 className="w-3.5 h-3.5" />
        <span>{widget.title}</span>
      </div>
      {error && <div className="text-[10px] text-rose-300">读取 {widget.data_source} 失败：{error}</div>}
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
                <tr key={`${widget.id}-row-${String(rIdx)}`} className="border-b border-slate-900 text-slate-200">
                  {Object.keys(rows[0] ?? {}).map((col) => (
                    <td key={col} className="py-1 px-2">
                      {String((r[col] ?? '') as string | number | boolean)}
                    </td>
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

interface DynamicZoneBridgeProps {
  zone: TownZone;
  uiSchema: ZoneUiSpec;
}

export function DynamicZoneBridge({ zone, uiSchema }: DynamicZoneBridgeProps): ReactElement {
  const screenFrames = useTownStore((s) => s.screenFrames);
  const cyberpulseLines = useTownStore((s) => s.cyberpulseLines);
  const addToast = useTownStore((s) => s.addToast);
  const refreshZonesAndAgents = useTownStore((s) => s.refreshZonesAndAgents);
  const [runningAction, setRunningAction] = useState<string | null>(null);

  const widgets = uiSchema.widgets ?? [];

  /**
   * Runs one declared action.
   *
   * A `tool` action goes through `/invoke-tool`, which checks the zone really
   * declares that tool; an `endpoint` action POSTs to the REST path the widget
   * names. Both report what the server answered — a `<UNTRUSTED_TOOL_OUTPUT>`
   * line is shown as-is rather than dressed up as success.
   */
  const handleDeclaredAction = async (action: DeclaredAction) => {
    const key = action.id ?? action.tool ?? action.label;
    /*
     * An action that needs inputs cannot be fired blind.
     *
     * The declaration carries `required` when the endpoint or tool validates its
     * body; without it the console used to POST `{}` (or `undefined`) and the server
     * answered 400, which surfaced as "区域操作失败" — indistinguishable from a real
     * fault. Refusing here and naming the fields is the honest signal: the action is
     * declared, its inputs are not, and the owner has to supply them.
     */
    const required = action.required ?? [];
    if (required.length > 0 && (!action.args || Object.keys(action.args).length === 0)) {
      addToast({
        title: '动作缺少参数',
        message: `${action.label} 需要 ${required.join('、')}，未发送请求`,
        level: 'error',
      });
      return;
    }
    setRunningAction(key);
    try {
      if (action.tool) {
        const res = await townApi.invokeZoneTool(zone.zone_id, action.tool, action.args);
        addToast({
          title: res.productive ? '工具已执行' : '工具返回异常',
          message: res.content.slice(0, 300),
          level: res.productive ? 'info' : 'error',
        });
      } else if (action.endpoint) {
        await townApi.postZoneEndpoint(action.endpoint, action.args ?? {});
        addToast({ title: '指令已下发', message: `${zone.display_name} · ${action.label}`, level: 'info' });
      } else {
        addToast({ title: '动作未声明执行方式', message: action.label, level: 'error' });
      }
      await refreshZonesAndAgents();
    } catch (err) {
      addToast({
        title: '区域操作失败',
        message: err instanceof Error ? err.message : '操作失败',
        level: 'error',
        healActionId: `zone.${zone.zone_id}.${key}`,
      });
    } finally {
      setRunningAction(null);
    }
  };

  if (widgets.length === 0) {
    return (
      <div className="p-4 rounded-2xl bg-slate-900/70 border border-slate-800 text-xs text-slate-400">
        该区域未声明扩展微件，已由专属奇观视图接管渲染。
      </div>
    );
  }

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
                  { label: '并发槽位', value: `${String(zone.active_slots ?? 0)}/${String(zone.max_action_slots)}` },
                  { label: '生命周期', value: zone.lifecycle_mode },
                ];
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-cyan-500/25 space-y-2">
                <div className="font-medium text-cyan-200">{widget.title}</div>
                <div className="grid grid-cols-3 gap-2">
                  {items.map((it, idx) => (
                    <div key={`${widget.id}-kpi-${String(idx)}`} className="p-2 rounded-xl bg-slate-950/75 border border-slate-800">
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
                    style={{ width: `${String(Math.max(4, pct))}%` }}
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
            const inline = Array.isArray(cfg['artifacts'])
              ? (cfg['artifacts'] as Array<{ name: string; uri: string }>)
              : [];
            return (
              <ArtifactGridWidget
                key={widget.id}
                widget={widget}
                inline={inline}
                zoneDisplayName={zone.display_name}
              />
            );
          }

          case 'structured_data_table':
            return <StructuredTableWidget key={widget.id} widget={widget} />;

          case 'quick_action_buttons': {
            const declared = readDeclaredActions(cfg);
            return (
              <div key={widget.id} className="p-3.5 rounded-2xl bg-slate-900/75 border border-rose-500/25 space-y-2">
                <div className="font-medium text-rose-200 flex items-center gap-1.5">
                  <Play className="w-3.5 h-3.5" />
                  <span>{widget.title}</span>
                </div>
                {declared.length === 0 ? (
                  <div className="text-slate-400">该区域未声明可执行动作</div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {declared.map((action) => {
                      const key = action.id ?? action.tool ?? action.label;
                      return (
                        <button
                          key={key}
                          type="button"
                          disabled={runningAction !== null}
                          onClick={() => void handleDeclaredAction(action)}
                          className="px-3 py-1.5 rounded-xl bg-sky-500/20 border border-sky-400/40 text-sky-100 cursor-pointer disabled:opacity-40 disabled:cursor-default"
                        >
                          {runningAction === key ? '执行中…' : action.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          }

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
                    等待 town.screen.stream 实时画面帧…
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
