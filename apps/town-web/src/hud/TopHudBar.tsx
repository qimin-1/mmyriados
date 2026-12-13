import { useState } from 'react';
import type { AutonomyMode } from '@ai-town/shared-types';
import {
  Activity,
  BarChart3,
  Bot,
  ChevronDown,
  ChevronUp,
  Clock,
  Compass,
  PauseCircle,
  PlayCircle,
  Settings,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import { SEASON_NAMES, SEASON_ORDER, WEATHER_NAMES, WEATHER_ORDER } from '../world/worldTypes';

const AUTONOMY_LABELS: Record<AutonomyMode, string> = {
  FULL_OPEN_SANDBOX: '全开沙盒',
  BALANCED_GUARDED: '平衡护栏',
  STRICT_SUPERVISED: '严格审批',
};

export function TopHudBar() {
  const agents = useTownStore((s) => s.agents);
  const quotaLedgers = useTownStore((s) => s.quotaLedgers);
  const bootstrapStatus = useTownStore((s) => s.bootstrapStatus);
  const autonomyMode = useTownStore((s) => s.autonomyMode);
  const emergencyStopped = useTownStore((s) => s.emergencyStopped);
  const wsConnected = useTownStore((s) => s.wsConnected);
  const pulseMode = useTownStore((s) => s.pulseMode);
  const hour = useTownStore((s) => s.hour);
  const followClock = useTownStore((s) => s.followClock);
  const weather = useTownStore((s) => s.weather);
  const season = useTownStore((s) => s.season);
  const windOverride = useTownStore((s) => s.windOverride);
  const followWeather = useTownStore((s) => s.followWeather);
  const weatherReport = useTownStore((s) => s.weatherReport);
  const matrixOpen = useTownStore((s) => s.matrixOpen);
  const cyberpulseLines = useTownStore((s) => s.cyberpulseLines);
  const toasts = useTownStore((s) => s.toasts);

  const toggleAutonomyMode = useTownStore((s) => s.toggleAutonomyMode);
  const toggleEmergencyStop = useTownStore((s) => s.toggleEmergencyStop);
  const setPulseMode = useTownStore((s) => s.setPulseMode);
  const setHour = useTownStore((s) => s.setHour);
  const setFollowClock = useTownStore((s) => s.setFollowClock);
  const setWeather = useTownStore((s) => s.setWeather);
  const setSeason = useTownStore((s) => s.setSeason);
  const setWindOverride = useTownStore((s) => s.setWindOverride);
  const setFollowWeather = useTownStore((s) => s.setFollowWeather);
  const setMatrixOpen = useTownStore((s) => s.setMatrixOpen);
  const setHudPanel = useTownStore((s) => s.setHudPanel);
  const setInspectorTarget = useTownStore((s) => s.setInspectorTarget);
  const openAgentChat = useTownStore((s) => s.openAgentChat);
  const dismissToast = useTownStore((s) => s.dismissToast);
  const addToast = useTownStore((s) => s.addToast);

  const [autonomyMenuOpen, setAutonomyMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);

  const activeAgentsCount = agents.filter((a) => a.lifecycle_state !== 'IDLE').length;
  const totalConsumed = quotaLedgers.reduce((acc, q) => acc + Number(q.consumed_tokens || 0), 0);
  const totalLimit = quotaLedgers.reduce((acc, q) => acc + Number(q.virtual_limit_tokens || 0), 0);
  const quotaPct = totalLimit > 0 ? Math.min(100, Math.round((totalConsumed / totalLimit) * 100)) : 0;

  const handleSelfHeal = async (healActionId: string, toastId: string) => {
    try {
      await townApi.dispatchMechanicHeal(healActionId);
      dismissToast(toastId);
      addToast({
        title: '维修工已出动',
        message: `审计自愈局已接单排查 [${healActionId}]`,
        level: 'info',
      });
    } catch (err) {
      addToast({
        title: '派单自愈失败',
        message: err instanceof Error ? err.message : '请检查服务连接',
        level: 'error',
      });
    }
  };

  return (
    <>
      {/* Floating Game HUD Top Bar — Strictly 8 core buttons */}
      <header className="pointer-events-none fixed top-3 inset-x-0 z-30 flex justify-center px-3">
        <div className="pointer-events-auto relative holo-glass rounded-2xl px-2.5 py-1.5 flex flex-wrap items-center gap-1 text-xs">
          {/* 1. 算力水表 */}
          <button
            type="button"
            onClick={() => setInspectorTarget({ kind: 'zone', zoneId: 'zone.vault' })}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900/60 hover:bg-amber-950/60 border border-amber-400/30 text-amber-200 transition cursor-pointer"
            title="打开能源金库水表反应堆"
          >
            <Zap className="w-3.5 h-3.5 text-amber-400" />
            <span>算力水表</span>
            <span className="font-mono text-[11px] text-amber-300">{quotaPct}%</span>
          </button>

          {/* 2. 在岗人数 */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setAgentMenuOpen((v) => !v);
                setAutonomyMenuOpen(false);
              }}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900/60 hover:bg-sky-950/60 border border-sky-400/30 text-sky-100 transition cursor-pointer"
            >
              <Bot className="w-3.5 h-3.5 text-sky-400" />
              <span>在岗人数</span>
              <span className="font-mono text-[11px] text-cyan-300">
                {activeAgentsCount}/{agents.length}
              </span>
            </button>
            {agentMenuOpen && (
              <div className="absolute left-0 mt-2 w-60 holo-glass rounded-xl p-1.5 z-50 max-h-72 overflow-y-auto holo-scroll">
                <div className="px-2 py-1 text-[10px] text-slate-400 border-b border-slate-800">
                  点击角色直接开启旁路/纠偏对话
                </div>
                {agents.map((ag) => (
                  <button
                    key={ag.agent_id}
                    type="button"
                    onClick={() => {
                      setAgentMenuOpen(false);
                      void openAgentChat(ag.agent_id);
                    }}
                    className="w-full flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-sky-500/15 text-left transition cursor-pointer"
                  >
                    <span className="text-slate-100 truncate">{ag.display_name}</span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300">
                      {ag.lifecycle_state}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 3. 下次脉搏 */}
          <button
            type="button"
            onClick={() => setMatrixOpen(!matrixOpen)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900/60 hover:bg-cyan-950/60 border border-cyan-400/30 text-cyan-100 transition cursor-pointer"
            title="展开/折叠神经矩阵脉冲瀑布流"
          >
            <Clock className="w-3.5 h-3.5 text-cyan-400" />
            <span>下次脉搏</span>
            <span className="font-mono text-[11px] text-cyan-300">
              {bootstrapStatus?.nextPulseAt ? bootstrapStatus.nextPulseAt.slice(11, 16) : '14:30'}
            </span>
          </button>

          {/* 4. 数据战报 */}
          <button
            type="button"
            onClick={() => setHudPanel('telemetry')}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900/60 hover:bg-indigo-950/60 border border-indigo-400/30 text-indigo-100 transition cursor-pointer"
          >
            <BarChart3 className="w-3.5 h-3.5 text-indigo-400" />
            <span>数据战报</span>
          </button>

          {/* 5. 自治模式▾ */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setAutonomyMenuOpen((v) => !v);
                setAgentMenuOpen(false);
              }}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900/60 hover:bg-emerald-950/60 border border-emerald-400/30 text-emerald-100 transition cursor-pointer"
            >
              <Shield className="w-3.5 h-3.5 text-emerald-400" />
              <span>自治模式▾</span>
              <span className="text-[11px] text-emerald-300">{AUTONOMY_LABELS[autonomyMode]}</span>
            </button>
            {autonomyMenuOpen && (
              <div className="absolute left-0 mt-2 w-48 holo-glass rounded-xl p-1.5 z-50">
                {(['FULL_OPEN_SANDBOX', 'BALANCED_GUARDED', 'STRICT_SUPERVISED'] as AutonomyMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => {
                      setAutonomyMenuOpen(false);
                      void toggleAutonomyMode(m);
                    }}
                    className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs transition cursor-pointer ${
                      autonomyMode === m ? 'bg-emerald-500/20 text-emerald-200' : 'hover:bg-slate-800/80 text-slate-200'
                    }`}
                  >
                    {AUTONOMY_LABELS[m]}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 6. 小地图寻路 */}
          <button
            type="button"
            onClick={() => setHudPanel('minimap')}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900/60 hover:bg-purple-950/60 border border-purple-400/30 text-purple-100 transition cursor-pointer"
          >
            <Compass className="w-3.5 h-3.5 text-purple-400" />
            <span>小地图寻路</span>
          </button>

          {/* 7. 全镇急停 */}
          <button
            type="button"
            onClick={() => {
                      /*
                       * This halts every agent in the town. A stray click used to do
                       * it with no prompt at all.
                       */
                      if (window.confirm('立即全局停机？所有智能体将停止工作。')) {
                        void toggleEmergencyStop();
                      }
                    }}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border transition cursor-pointer ${
              emergencyStopped
                ? 'bg-rose-600/80 border-rose-300 text-white animate-pulse'
                : 'bg-slate-900/75 hover:bg-rose-950/60 border-rose-400/35 text-rose-200'
            }`}
          >
            {emergencyStopped ? (
              <PlayCircle className="w-3.5 h-3.5 text-white" />
            ) : (
              <PauseCircle className="w-3.5 h-3.5 text-rose-400" />
            )}
            <span>{emergencyStopped ? '解除急停' : '全镇急停'}</span>
          </button>

          {/* 8. 系统设置 */}
          <button
            type="button"
            onClick={() => setHudPanel('settings')}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900/60 hover:bg-slate-800 border border-slate-500/40 text-slate-100 transition cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5 text-slate-300" />
            <span>系统设置</span>
            <span
              className={`w-2 h-2 rounded-full ${wsConnected ? 'bg-emerald-400' : 'bg-amber-400'}`}
              title={wsConnected ? 'WS 实时脉冲已连接' : 'WS 离线/重连中'}
            />
          </button>
        </div>
      </header>

      {/* Collapsible Cyber Matrix Waterfall Drawer + Pulse Mode Switch */}
      <div className="fixed bottom-3 left-3 z-30 flex flex-col items-start gap-2 max-w-xl">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setMatrixOpen(!matrixOpen)}
            className="holo-glass px-3 py-1.5 rounded-xl text-xs flex items-center gap-1.5 text-cyan-200 hover:bg-cyan-950/60 transition cursor-pointer"
          >
            <Terminal className="w-3.5 h-3.5 text-cyan-400" />
            <span>内核神经矩阵瀑布流 ({cyberpulseLines.length})</span>
            {matrixOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            onClick={() => setPulseMode(pulseMode === 'full' ? 'minimal' : 'full')}
            className="holo-glass px-2.5 py-1.5 rounded-xl text-xs flex items-center gap-1 text-slate-200 hover:bg-slate-800/80 transition cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5 text-sky-400" />
            <span>{pulseMode === 'full' ? '满血脉冲' : '清爽极简'}</span>
          </button>
        </div>

        {/* The world: hour, weather, season, wind. Labels only, no explanation. */}
        <div className="holo-glass rounded-xl p-1.5 flex flex-col gap-1 text-xs w-72 max-w-[92vw]">
          <div className="flex items-center gap-1.5 px-1">
            <span className="text-slate-400 w-8 shrink-0">时刻</span>
            <input
              type="range"
              min={0}
              max={23.95}
              step={0.05}
              value={hour}
              onChange={(e) => {
                setFollowClock(false);
                setHour(Number(e.target.value));
              }}
              className="flex-1 accent-sky-400 cursor-pointer"
              aria-label="时刻"
            />
            <span className="font-mono text-[11px] text-sky-200 w-11 text-right">
              {String(Math.floor(hour)).padStart(2, '0')}:
              {String(Math.floor((hour % 1) * 60)).padStart(2, '0')}
            </span>
            <button
              type="button"
              onClick={() => setFollowClock(!followClock)}
              className={`px-2 py-0.5 rounded-lg text-[11px] transition cursor-pointer border ${
                followClock
                  ? 'chip-on'
                  : 'text-slate-300 hover:bg-slate-800/70 border-transparent'
              }`}
            >
              实时
            </button>
          </div>

          <div className="flex items-center gap-1 px-1">
            <span className="text-slate-400 w-8 shrink-0">天气</span>
            <div className="flex flex-wrap gap-0.5">
              {WEATHER_ORDER.map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setFollowWeather(false);
                    setWeather(key);
                  }}
                  className={`px-1.5 py-0.5 rounded-lg text-[11px] transition cursor-pointer border ${
                    weather === key
                      ? 'chip-on'
                      : 'text-slate-300 hover:bg-slate-800/70 border-transparent'
                  }`}
                >
                  {WEATHER_NAMES[key]}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-1 px-1">
            <span className="text-slate-400 w-8 shrink-0">季节</span>
            <div className="flex gap-0.5">
              {SEASON_ORDER.map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setSeason(key)}
                  className={`px-2 py-0.5 rounded-lg text-[11px] transition cursor-pointer border ${
                    season === key
                      ? 'chip-on'
                      : 'text-slate-300 hover:bg-slate-800/70 border-transparent'
                  }`}
                >
                  {SEASON_NAMES[key]}
                </button>
              ))}
            </div>
            <span className="text-slate-400 ml-auto">风</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={windOverride ?? 0.3}
              onChange={(e) => setWindOverride(Number(e.target.value))}
              className="w-16 accent-sky-400 cursor-pointer"
              aria-label="风"
            />
            {windOverride !== null && (
              <button
                type="button"
                onClick={() => setWindOverride(null)}
                className="px-1.5 py-0.5 rounded-lg text-[10px] text-slate-300 hover:bg-slate-800/70 transition cursor-pointer"
              >
                自动
              </button>
            )}
          </div>

          <div className="flex items-center gap-1 px-1">
            <span className="text-slate-400 w-8 shrink-0">实况</span>
            <button
              type="button"
              onClick={() => setFollowWeather(!followWeather)}
              className={`px-2 py-0.5 rounded-lg text-[11px] transition cursor-pointer border ${
                followWeather
                  ? 'bg-emerald-400 text-slate-950 border-emerald-500'
                  : 'text-slate-300 hover:bg-slate-800/70 border-transparent'
              }`}
            >
              {followWeather ? '跟随' : '手动'}
            </button>
            {weatherReport && (
              <span className="font-mono text-[10px] text-slate-400 truncate">
                {weatherReport.source}
                {weatherReport.temperatureC !== null ? ` ${weatherReport.temperatureC.toFixed(1)}℃` : ''}
              </span>
            )}
          </div>
        </div>

        {matrixOpen && (
          <div className="holo-glass rounded-2xl p-3 w-[34rem] max-w-[92vw] h-56 flex flex-col">
            <div className="flex items-center justify-between text-[11px] text-slate-400 pb-1.5 border-b border-slate-800/90">
              <span className="flex items-center gap-1.5 text-cyan-300">
                <Activity className="w-3.5 h-3.5" />
                150ms 合并赛博脉冲（已脱敏）
              </span>
              <span className="font-mono">{wsConnected ? 'STREAM LIVE' : 'STANDBY'}</span>
            </div>
            <div className="flex-1 overflow-y-auto holo-scroll mt-1.5 space-y-1 font-mono text-[11px]">
              {cyberpulseLines.length === 0 ? (
                <div className="text-slate-500 py-8 text-center">
                  当前城镇处于零功耗静默守望状态，待智能体思考或执行工具时将实时涌现 0101 脉冲流。
                </div>
              ) : (
                cyberpulseLines.map((line) => (
                  <div key={line.id} className="flex items-start gap-2 leading-tight">
                    <span
                      className={`px-1 rounded text-[9px] ${
                        line.lane === 'CODE_FLOW' ? 'bg-fuchsia-950 text-fuchsia-300' : 'bg-cyan-950 text-cyan-300'
                      }`}
                    >
                      {line.lane}
                    </span>
                    <span className="text-slate-200 break-all">{line.text}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {/* Bottom-Right Toast Stack with One-Click Mechanic Self-Heal */}
      {toasts.length > 0 && (
        <div className="fixed bottom-3 right-3 z-50 flex flex-col gap-2 w-80 max-w-[92vw]">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className={`holo-glass rounded-2xl p-3 text-xs border ${
                toast.level === 'error'
                  ? 'border-rose-500/60 bg-rose-950/75'
                  : toast.level === 'warning'
                    ? 'border-amber-500/60 bg-amber-950/70'
                    : 'border-sky-500/50'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-semibold text-slate-100">{toast.title}</div>
                  <div className="text-slate-300 mt-0.5 leading-relaxed">{toast.message}</div>
                </div>
                <button
                  type="button"
                  onClick={() => dismissToast(toast.id)}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {toast.healActionId && (
                <button
                  type="button"
                  onClick={() => void handleSelfHeal(toast.healActionId!, toast.id)}
                  className="mt-2 w-full py-1.5 px-2.5 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/35 border border-cyan-400/40 text-cyan-200 flex items-center justify-center gap-1.5 transition cursor-pointer"
                >
                  <Wrench className="w-3.5 h-3.5" />
                  <span>🔧 一键派维修工自愈</span>
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
