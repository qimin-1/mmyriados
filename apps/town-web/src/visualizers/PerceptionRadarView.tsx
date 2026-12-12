/**
 * Perception radar: paired edge devices plus the screen-handoff window.
 *
 * Everything shown here comes from the server. The device list, the pairing code
 * and the handoff task are all read live, so an unpaired town honestly shows
 * "nothing paired" rather than a pair of invented devices.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { MonitorCheck, QrCode, Radio, RefreshCw, Smartphone, Trash2 } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { EdgeDeviceRecord } from '../types/town';
import { PairingQrCode } from './PairingQrCode';

type DeviceType = 'ANDROID_PIXEL_APP' | 'LINUX_DAEMON' | 'WIN_DAEMON' | 'HOME_ASSISTANT';

const DEVICE_TYPES: Array<{ value: DeviceType; label: string }> = [
  { value: 'ANDROID_PIXEL_APP', label: '安卓伴侣' },
  { value: 'LINUX_DAEMON', label: 'Linux 守护' },
  { value: 'WIN_DAEMON', label: 'Windows 守护' },
  // Spec §6.1 lists a Home Assistant bridge among the perception sources; the
  // dropdown omitted it, so such a device could exist and never be paired here.
  { value: 'HOME_ASSISTANT', label: 'Home Assistant' },
];

interface PairingCode {
  code: string;
  expiresAt: string;
  deviceType: DeviceType;
}

export function PerceptionRadarView() {
  const screenFrames = useTownStore((s) => s.screenFrames);
  const zones = useTownStore((s) => s.zones);
  const addToast = useTownStore((s) => s.addToast);
  const radarRef = useRef<HTMLCanvasElement>(null);

  const [devices, setDevices] = useState<EdgeDeviceRecord[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(true);
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [deviceType, setDeviceType] = useState<DeviceType>('ANDROID_PIXEL_APP');
  const [handoffTaskId, setHandoffTaskId] = useState('');
  /*
   * Which zone's screen the relay window shows.
   *
   * The window was hard-wired to `zone.perception`, so a task suspended in any
   * zone that declares `has_gui_screen` showed no frame at all and its tap was
   * relayed under the wrong zone. The candidate list is the zones that actually
   * declare a screen, with the sentinel as the fallback when none does.
   *
   * The manifest is consulted as well as the column: zones built before the
   * foundry started writing `zones.has_gui_screen` carry the flag only inside
   * `manifest_json`, and filtering on the column alone hid them.
   */
  const declaresScreen = (zone: (typeof zones)[number]): boolean =>
    zone.has_gui_screen === true ||
    (zone.manifest_json as { has_gui_screen?: unknown } | undefined)?.has_gui_screen === true;
  /*
   * The sentinel is always offered: it is the relay owner even when no zone
   * declares a screen, and dropping it from the list whenever some other zone
   * did made the selector appear to replace the default rather than extend it.
   */
  const screenZones = [
    'zone.perception',
    ...zones.filter(declaresScreen).map((zone) => zone.zone_id),
  ].filter((zoneId, index, all) => all.indexOf(zoneId) === index);
  const [relayZoneId, setRelayZoneId] = useState('zone.perception');
  const effectiveRelayZone =
    screenZones.length === 0 || screenZones.includes(relayZoneId) ? relayZoneId : screenZones[0]!;

  const loadDevices = useCallback(async () => {
    setDevicesLoading(true);
    try {
      const res = await townApi.getEdgeDevices();
      setDevices(res.devices);
    } catch (err) {
      addToast({
        title: '设备列表读取失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setDevicesLoading(false);
    }
  }, [addToast]);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  useEffect(() => {
    void townApi
      .getTasks()
      .then((res) => {
        const waiting = res.tasks.find((t) => t.status === 'SUSPENDED_HUMAN_ASSIST');
        if (waiting && typeof waiting.task_id === 'string') setHandoffTaskId(waiting.task_id);
      })
      .catch(() => undefined);
  }, []);

  // Rotating sonar sweep stays 2D canvas: no extra WebGL context.
  useEffect(() => {
    const canvas = radarRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    const draw = (t: number) => {
      const w = canvas.width;
      const h = canvas.height;
      const cx = w / 2;
      const cy = h / 2;
      const radius = Math.min(w, h) * 0.42;

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#020617';
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = 'rgba(251, 146, 60, 0.25)';
      ctx.lineWidth = 1;
      for (const ratio of [0.33, 0.66, 1]) {
        ctx.beginPath();
        ctx.arc(cx, cy, radius * ratio, 0, Math.PI * 2);
        ctx.stroke();
      }

      const angle = (t * 0.0018) % (Math.PI * 2);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, radius, angle - 0.35, angle);
      ctx.closePath();
      ctx.fillStyle = 'rgba(251, 146, 60, 0.22)';
      ctx.fill();

      devices.forEach((dev, idx) => {
        const a = idx * 2.1 + 0.6;
        const dist = radius * (0.45 + (idx % 2) * 0.3);
        const bx = cx + Math.cos(a) * dist;
        const by = cy + Math.sin(a) * dist;
        ctx.beginPath();
        ctx.arc(bx, by, 5, 0, Math.PI * 2);
        ctx.fillStyle = dev.online_status === 'ONLINE' ? '#34d399' : '#64748b';
        ctx.fill();
        ctx.fillStyle = '#fed7aa';
        ctx.font = '10px monospace';
        ctx.fillText(dev.device_id, bx + 8, by + 3);
      });

      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(raf);
  }, [devices]);

  const handleGenerateCode = async () => {
    try {
      const res = await townApi.createPairingCode(deviceType);
      setPairing({ code: res.pairingCode, expiresAt: res.expiresAt, deviceType });
    } catch (err) {
      addToast({
        title: '生成配对码失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  const handleRevoke = async (deviceId: string) => {
    try {
      await townApi.revokeEdgeDevice(deviceId);
      addToast({ title: '设备已吊销', message: deviceId, level: 'info' });
      await loadDevices();
    } catch (err) {
      addToast({
        title: '吊销失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  const handleHandoffDone = async () => {
    if (!handoffTaskId.trim()) return;
    try {
      await townApi.completeScreenHandoff(handoffTaskId.trim());
      setHandoffTaskId('');
      addToast({ title: '接力完成，高优续跑', message: 'wait_priority 已提升至 100', level: 'info' });
    } catch (err) {
      addToast({
        title: '提交接力失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  /**
   * Relays one tap to the device that owns the screen.
   *
   * Sent as a directive to the perception sentinel rather than as a device
   * command: the phone is not listening for commands on a control socket, and a
   * directive is durable — the employee reads it at its next step boundary even
   * if it is mid-task.
   */
  const handleScreenTap = async (xPercent: number, yPercent: number): Promise<void> => {
    /*
     * The zone travels with the tap: a suspended task's screen belongs to its
     * own zone, and relaying every tap as `zone.perception` told the sentinel
     * the wrong place to act.
     */
    const zoneKey = effectiveRelayZone;
    /*
     * The tap goes with the task it is meant for.
     *
     * Without it the route has to guess which parked task the owner touched, and the handoff
     * button cannot work at all — `completeHandoff(null)` throws by design.
     */
    const handoff = await townApi.getScreenHandoff(zoneKey).catch(() => ({ handoff: null }));
    try {
      /*
       * The formal tap route, not a chat message to `sentinel`.
       *
       * The sentinel cannot touch a screen: it has no desktop control and no task to
       * resume, so the tap became a chat line nobody acted on. This route finds the task
       * actually parked in `SUSPENDED_HUMAN_ASSIST` for the zone, records the coordinates
       * on it and dispatches its executor.
       */
      await townApi.postScreenTap(zoneKey, {
        x: xPercent,
        y: yPercent,
        ...(handoff.handoff ? { taskId: handoff.handoff.taskId } : {}),
      });
      addToast({
        title: '已回传点击',
        message: `(${String(xPercent)}%, ${String(yPercent)}%)`,
        level: 'info',
      });
    } catch (err) {
      addToast({
        title: '回传失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  const latestScreen = screenFrames[effectiveRelayZone];

  return (
    <div className="space-y-4 text-xs">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="p-3.5 rounded-2xl bg-slate-950/90 border border-orange-500/30 space-y-2">
          <div className="font-medium text-orange-200 flex items-center gap-1.5">
            <Radio className="w-4 h-4 text-orange-400" />
            <span>声呐数字孪生雷达盘</span>
          </div>
          <canvas
            ref={radarRef}
            width={380}
            height={260}
            className="w-full h-56 rounded-xl border border-slate-800"
          />
        </div>

        <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-sky-200 flex items-center gap-1.5">
              <Smartphone className="w-4 h-4 text-sky-400" />
              <span>已配对端侧节点 ({devices.length})</span>
            </span>
            <button
              type="button"
              onClick={() => void loadDevices()}
              className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-100 cursor-pointer"
              aria-label="刷新设备"
            >
              <RefreshCw className={'w-3.5 h-3.5' + (devicesLoading ? ' animate-spin' : '')} />
            </button>
          </div>

          <div className="space-y-2 max-h-40 overflow-y-auto holo-scroll">
            {devices.length === 0 ? (
              <div className="py-6 text-center text-slate-500 border border-dashed border-slate-800 rounded-xl">
                尚无配对设备
              </div>
            ) : (
              devices.map((d) => (
                <div
                  key={d.device_id}
                  className="p-2.5 rounded-xl bg-slate-950/75 border border-slate-800 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-slate-100 truncate">{d.device_id}</div>
                    <div className="text-[10px] text-slate-400">{d.device_type}</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={
                        'px-2 py-0.5 rounded font-mono text-[10px] border ' +
                        (d.online_status === 'ONLINE'
                          ? 'bg-emerald-950 text-emerald-300 border-emerald-500/30'
                          : 'bg-slate-900 text-slate-400 border-slate-700')
                      }
                    >
                      {d.online_status}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleRevoke(d.device_id)}
                      className="p-1 rounded hover:bg-rose-950 text-rose-300 cursor-pointer"
                      aria-label={'吊销 ' + d.device_id}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Pairing */}
      <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-amber-500/30 space-y-2.5">
        <div className="font-medium text-amber-200 flex items-center gap-1.5">
          <QrCode className="w-4 h-4 text-amber-400" />
          <span>添加端侧设备</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={deviceType}
            onChange={(e) => setDeviceType(e.target.value as DeviceType)}
            className="rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-slate-100"
          >
            {DEVICE_TYPES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void handleGenerateCode()}
            className="px-3 py-1.5 rounded-xl bg-amber-500/20 border border-amber-400/40 text-amber-100 cursor-pointer"
          >
            生成配对码
          </button>
        </div>

        {pairing && (
          <div className="flex flex-wrap items-center gap-4 p-3 rounded-xl bg-slate-950/80 border border-amber-500/25">
            <PairingQrCode
              code={pairing.code}
              expiresAt={pairing.expiresAt}
              deviceType={pairing.deviceType}
            />
            <div className="space-y-1">
              <div className="font-mono text-2xl tracking-[0.3em] text-amber-200">{pairing.code}</div>
              <div className="text-[10px] text-slate-400">{pairing.deviceType}</div>
              <div className="text-[10px] text-slate-400">
                有效至 {new Date(pairing.expiresAt).toLocaleTimeString()}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Screen handoff */}
      <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-cyan-500/30 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-cyan-200 flex items-center gap-1.5">
            <MonitorCheck className="w-4 h-4 text-cyan-400" />
            <span>屏幕接力</span>
          </span>
          <div className="flex items-center gap-2">
            {/* Only zones that actually declare a screen can be relayed. */}
            <select
              value={effectiveRelayZone}
              onChange={(e) => setRelayZoneId(e.target.value)}
              className="rounded-xl bg-slate-950 border border-slate-700 px-2 py-1 text-[11px] text-cyan-100 cursor-pointer"
              title="选择要接力的区域"
            >
              {screenZones.map((zoneId) => (
                <option key={zoneId} value={zoneId}>
                  {zoneId}
                </option>
              ))}
            </select>
            <input
              value={handoffTaskId}
              onChange={(e) => setHandoffTaskId(e.target.value)}
              placeholder="接力 Task UUID"
              className="rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-1 font-mono text-slate-100"
            />
            <button
              type="button"
              disabled={!handoffTaskId.trim()}
              onClick={() => void handleHandoffDone()}
              className="px-3 py-1 rounded-xl bg-emerald-500/25 border border-emerald-400/40 text-emerald-100 cursor-pointer disabled:opacity-40"
            >
              完成验证，交还 AI
            </button>
          </div>
        </div>

        {latestScreen ? (
          <div className="relative rounded-xl overflow-hidden border border-slate-800">
            {/*
              Clicking the mirror relays a tap.
              The window was read-only, so an operator watching a captcha could
              do nothing with it; the point of the relay is to act. The position
              is sent as a percentage of the image, not pixels, because the phone
              that must act on it has a different screen size.
            */}
            <img
              src={latestScreen.src}
              alt="screen mirror"
              className="w-full max-h-64 object-contain bg-black cursor-crosshair"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) return;
                const x = Math.round(((event.clientX - rect.left) / rect.width) * 100);
                const y = Math.round(((event.clientY - rect.top) / rect.height) * 100);
                void handleScreenTap(x, y);
              }}
            />
            {latestScreen.reticle && (
              <div
                className="absolute w-6 h-6 -ml-3 -mt-3 rounded-full border-2 border-rose-400 animate-ping pointer-events-none"
                style={{ left: latestScreen.reticle.x + '%', top: latestScreen.reticle.y + '%' }}
              />
            )}
          </div>
        ) : (
          <div className="py-6 text-center text-slate-500 border border-dashed border-slate-800 rounded-xl">
            无活跃接力画面
          </div>
        )}
      </div>
    </div>
  );
}
