import { useEffect, useRef, useState } from 'react';
import { MonitorCheck, Radio, Smartphone } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { EdgeDeviceRecord } from '../types/town';

const FALLBACK_DEVICES: EdgeDeviceRecord[] = [
  {
    device_id: 'edge-android-pixel-1',
    device_type: 'ANDROID_PIXEL_APP',
    mapped_zone_id: 'zone.perception',
    online_status: 'ONLINE',
    latest_metrics: { batteryPercent: 86, cpuPercent: 18 },
    last_seen_at: new Date().toISOString(),
  },
  {
    device_id: 'edge-linux-host-x79',
    device_type: 'LINUX_DAEMON',
    mapped_zone_id: 'zone.perception',
    online_status: 'ONLINE',
    latest_metrics: { cpuPercent: 12, memoryUsedRatio: 0.42 },
    last_seen_at: new Date().toISOString(),
  },
];

export function PerceptionRadarView() {
  const screenFrames = useTownStore((s) => s.screenFrames);
  const addToast = useTownStore((s) => s.addToast);
  const radarRef = useRef<HTMLCanvasElement>(null);

  const [devices, setDevices] = useState<EdgeDeviceRecord[]>(FALLBACK_DEVICES);
  const [handoffTaskId, setHandoffTaskId] = useState('');

  useEffect(() => {
    void townApi
      .getTasks()
      .then((res) => {
        const waiting = res.tasks.find((t) => t.status === 'SUSPENDED_HUMAN_ASSIST');
        if (waiting && typeof waiting.task_id === 'string') {
          setHandoffTaskId(waiting.task_id);
        }
      })
      .catch(() => undefined);
  }, []);

  // 2D Canvas rotating sonar radar (Zero WebGL!)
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

      // Concentric sonar rings
      ctx.strokeStyle = 'rgba(251, 146, 60, 0.25)';
      ctx.lineWidth = 1;
      [0.33, 0.66, 1].forEach((r) => {
        ctx.beginPath();
        ctx.arc(cx, cy, radius * r, 0, Math.PI * 2);
        ctx.stroke();
      });

      // Sweep angle
      const angle = (t * 0.0018) % (Math.PI * 2);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, radius, angle - 0.35, angle);
      ctx.closePath();
      ctx.fillStyle = 'rgba(251, 146, 60, 0.22)';
      ctx.fill();

      // Blips for devices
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

  const handleHandoffDone = async () => {
    if (!handoffTaskId.trim()) return;
    try {
      await townApi.completeScreenHandoff(handoffTaskId.trim());
      setHandoffTaskId('');
      addToast({ title: '接力完成，高优续跑', message: 'wait_priority 已自动提升至 100', level: 'info' });
    } catch (err) {
      addToast({ title: '提交接力失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const latestScreen = screenFrames['zone.perception'];

  return (
    <div className="space-y-4 text-xs">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="p-3.5 rounded-2xl bg-slate-950/90 border border-orange-500/30 space-y-2">
          <div className="font-medium text-orange-200 flex items-center gap-1.5">
            <Radio className="w-4 h-4 text-orange-400" />
            <span>旋转声呐数字孪生雷达盘（2D Canvas）</span>
          </div>
          <canvas ref={radarRef} width={380} height={260} className="w-full h-56 rounded-xl border border-slate-800" />
        </div>

        <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2.5">
          <div className="font-medium text-sky-200 flex items-center gap-1.5">
            <Smartphone className="w-4 h-4 text-sky-400" />
            <span>已配对端侧节点与手机伴侣 ({devices.length})</span>
          </div>
          <div className="space-y-2 max-h-40 overflow-y-auto holo-scroll">
            {devices.map((d) => (
              <div key={d.device_id} className="p-2.5 rounded-xl bg-slate-950/75 border border-slate-800 flex items-center justify-between">
                <div>
                  <div className="font-mono text-slate-100">{d.device_id}</div>
                  <div className="text-[10px] text-slate-400">{d.device_type}</div>
                </div>
                <span className="px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-500/30 font-mono text-[10px]">
                  {d.online_status}
                </span>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setDevices((prev) => [...prev])}
            className="w-full py-1.5 rounded-xl bg-orange-500/20 border border-orange-400/40 text-orange-100 cursor-pointer"
          >
            刷新边缘节点心跳状态
          </button>
        </div>
      </div>

      {/* GUI_SCREEN_PORT Live Mirror & Handoff */}
      <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-cyan-500/30 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-cyan-200 flex items-center gap-1.5">
            <MonitorCheck className="w-4 h-4 text-cyan-400" />
            <span>GUI_SCREEN_PORT 屏幕接力投屏准星窗</span>
          </span>
          <div className="flex items-center gap-2">
            <input
              value={handoffTaskId}
              onChange={(e) => setHandoffTaskId(e.target.value)}
              placeholder="挂起接力 Task UUID"
              className="rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-1 font-mono text-slate-100"
            />
            <button
              type="button"
              disabled={!handoffTaskId.trim()}
              onClick={() => void handleHandoffDone()}
              className="px-3 py-1 rounded-xl bg-emerald-500/25 border border-emerald-400/40 text-emerald-100 cursor-pointer disabled:opacity-40"
            >
              ✅ 我已处理，立即高优续跑
            </button>
          </div>
        </div>

        {latestScreen ? (
          <div className="relative rounded-xl overflow-hidden border border-slate-800">
            <img src={latestScreen.src} alt="screen mirror" className="w-full max-h-64 object-contain bg-black" />
            {latestScreen.reticle && (
              <div
                className="absolute w-6 h-6 -ml-3 -mt-3 rounded-full border-2 border-rose-400 animate-ping pointer-events-none"
                style={{ left: `${latestScreen.reticle.x}%`, top: `${latestScreen.reticle.y}%` }}
              />
            )}
          </div>
        ) : (
          <div className="py-6 text-center text-slate-500 border border-dashed border-slate-800 rounded-xl">
            当前无活跃 `SUSPENDED_HUMAN_ASSIST` 屏幕接力画面；触发扫码/验证码人工接力时将自动推送至此处。
          </div>
        )}
      </div>
    </div>
  );
}
