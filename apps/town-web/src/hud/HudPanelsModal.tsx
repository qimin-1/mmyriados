import { useEffect, useRef, useState } from 'react';
import * as echarts from 'echarts';
import { BarChart3, Check, Compass, KeyRound, Lock, PackageCheck, Settings, Sparkles, X } from 'lucide-react';
import { townApi } from '../api/client';
import { ImChannelsPanel } from './ImChannelsPanel';
import { useTownStore } from '../store/townStore';
import type { ActivationLogRecord, ApprovalRecord } from '../types/town';

function TelemetryPanel() {
  const chartRef = useRef<HTMLDivElement>(null);
  const [overview, setOverview] = useState<{
    totalTokensToday: number;
    activeAgents: number;
    totalTasks: number;
    /** Null when no task has settled yet: "100%" across zero tasks is not a fact. */
    successRate: number | null;
    hourlySeries?: Array<{ hour: string; tokens: number }>;
  } | null>(null);
  const [activations, setActivations] = useState<ActivationLogRecord[]>([]);

  useEffect(() => {
    void townApi.getTelemetryOverview().then(setOverview).catch(() => undefined);
    void townApi.getTelemetryActivations().then((r) => setActivations(r.activations)).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!chartRef.current) return;
    const chart = echarts.init(chartRef.current);
    /*
     * No fallback bars. The chart used to draw five invented hours whenever the
     * server sent no series, which made an idle town look busy; the series is
     * real now (hourly token sums from `agent_activation_logs`), and an empty
     * series means "nothing happened yet" — which is what it should say.
     */
    const series = overview?.hourlySeries ?? [];
    if (series.length === 0) {
      chart.setOption({
        backgroundColor: 'transparent',
        title: {
          text: '今日尚无激活记录',
          left: 'center',
          top: 'middle',
          textStyle: { color: '#64748b', fontSize: 12, fontWeight: 'normal' },
        },
      });
      const onResizeEmpty = () => chart.resize();
      window.addEventListener('resize', onResizeEmpty);
      return () => {
        window.removeEventListener('resize', onResizeEmpty);
        chart.dispose();
      };
    }
    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis' },
      grid: { left: 44, right: 16, top: 20, bottom: 26 },
      xAxis: {
        type: 'category',
        data: series.map((s) => s.hour),
        axisLabel: { color: '#94a3b8', fontSize: 10 },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#94a3b8', fontSize: 10 },
        splitLine: { lineStyle: { color: 'rgba(148,163,184,0.12)' } },
      },
      series: [
        {
          name: 'Token 消耗',
          type: 'bar',
          data: series.map((s) => s.tokens),
          itemStyle: { color: '#38bdf8', borderRadius: [6, 6, 0, 0] },
        },
      ],
    });
    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.dispose();
    };
  }, [overview]);

  return (
    <div className="space-y-4 text-xs">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3 rounded-2xl bg-slate-900/75 border border-sky-500/30">
          <div className="text-slate-400">今日算力消耗</div>
          <div className="text-lg font-mono text-sky-300 mt-1">
            {(overview?.totalTokensToday ?? 0).toLocaleString()}
          </div>
        </div>
        <div className="p-3 rounded-2xl bg-slate-900/75 border border-cyan-500/30">
          <div className="text-slate-400">活跃角色</div>
          <div className="text-lg font-mono text-cyan-300 mt-1">{overview?.activeAgents ?? 0}</div>
        </div>
        <div className="p-3 rounded-2xl bg-slate-900/75 border border-indigo-500/30">
          <div className="text-slate-400">累计任务</div>
          <div className="text-lg font-mono text-indigo-300 mt-1">{overview?.totalTasks ?? 0}</div>
        </div>
        <div className="p-3 rounded-2xl bg-slate-900/75 border border-emerald-500/30">
          <div className="text-slate-400">验货通过率</div>
          <div className="text-lg font-mono text-emerald-300 mt-1">
            {overview?.successRate === null || overview === null
              ? '—'
              : `${String(Math.round(overview.successRate * 100))}%`}
          </div>
        </div>
      </div>

      <div className="p-3 rounded-2xl bg-slate-900/75 border border-slate-800">
        <div className="text-slate-300 mb-2 font-medium">分时段算力脉搏走势（2D ECharts）</div>
        <div ref={chartRef} className="w-full h-48" />
      </div>

      <div className="p-3 rounded-2xl bg-slate-900/75 border border-slate-800">
        <div className="text-slate-300 mb-2 font-medium">最近激活实况时间轴</div>
        <div className="max-h-48 overflow-y-auto holo-scroll space-y-1.5">
          {activations.length === 0 ? (
            <div className="text-slate-500 py-4 text-center">暂无激活记录</div>
          ) : (
            activations.map((a) => (
              <div
                key={a.activation_id}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-slate-950/70 border border-slate-800/80"
              >
                <div className="truncate">
                  <span className="text-cyan-300 font-mono mr-2">{a.agent_id}</span>
                  <span className="text-slate-300">{a.summary_text}</span>
                </div>
                <span className="text-[10px] font-mono text-slate-400 shrink-0">
                  {a.wakeup_source} · {a.duration_ms}ms
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function MinimapPanel({ onClose }: { onClose: () => void }) {
  const zones = useTownStore((s) => s.zones);
  const focusZoneCamera = useTownStore((s) => s.focusZoneCamera);
  const setInspectorTarget = useTownStore((s) => s.setInspectorTarget);
  const addToast = useTownStore((s) => s.addToast);

  const [wishText, setWishText] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [busy, setBusy] = useState(false);

  const handleWish = async () => {
    if (!wishText.trim()) return;
    setBusy(true);
    try {
      await townApi.foundryWish(wishText.trim());
      setWishText('');
      addToast({ title: '已派单造区工坊', message: 'pi 编程手正在寻源并构建新区域', level: 'info' });
    } catch (err) {
      addToast({
        title: '造区许愿失败',
        message: err instanceof Error ? err.message : '请求失败',
        level: 'error',
        healActionId: 'foundry.wish',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleImportRepo = async () => {
    if (!repoUrl.trim()) return;
    setBusy(true);
    try {
      await townApi.foundryImportRepo(repoUrl.trim());
      setRepoUrl('');
      addToast({ title: '仓库收编已启动', message: '正在安全沙盒内分析并封装为 .zone', level: 'info' });
    } catch (err) {
      addToast({
        title: '导入仓库失败',
        message: err instanceof Error ? err.message : '请求失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="p-3 rounded-2xl bg-slate-950/80 border border-purple-500/30">
        <div className="text-slate-300 mb-2">点击任意建筑图标即可瞬移 3D 镜头并打开详情：</div>
        <svg viewBox="-20 -18 40 36" className="w-full h-64 rounded-xl bg-slate-900/80 border border-slate-800">
          <line x1="-20" y1="0" x2="20" y2="0" stroke="rgba(56,189,248,0.2)" strokeWidth="0.15" />
          <line x1="0" y1="-18" x2="0" y2="18" stroke="rgba(56,189,248,0.2)" strokeWidth="0.15" />
          <text x="0" y="-15.5" textAnchor="middle" fill="#7dd3fc" fontSize="1.1">北区 · 记忆/能源/档案</text>
          <text x="-14" y="-0.6" textAnchor="middle" fill="#fdba74" fontSize="1.1">西区 · 感知</text>
          <text x="14" y="-0.6" textAnchor="middle" fill="#6ee7b7" fontSize="1.1">东区 · 工坊</text>
          <text x="0" y="16.5" textAnchor="middle" fill="#d8b4fe" fontSize="1.1">南区 · 动态业务大道</text>

          {zones.map((z) => {
            const color = z.ui_schema_json?.building_style?.accent_hex ?? '#38bdf8';
            return (
              <g
                key={z.zone_id}
                className="cursor-pointer"
                onClick={() => {
                  focusZoneCamera(z.zone_id);
                  setInspectorTarget({ kind: 'zone', zoneId: z.zone_id });
                  onClose();
                }}
              >
                <circle cx={z.grid_x} cy={z.grid_z} r="1.25" fill={color} fillOpacity="0.28" stroke={color} strokeWidth="0.2" />
                <text x={z.grid_x} y={z.grid_z + 2.1} textAnchor="middle" fill="#e2e8f0" fontSize="0.95">
                  {z.display_name.split('·')[0]?.trim()}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="p-3 rounded-2xl bg-slate-900/75 border border-rose-500/30 space-y-2">
          <div className="font-medium text-rose-200 flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5" />
            <span>自然语言许愿造区（南区起楼）</span>
          </div>
          <input
            value={wishText}
            onChange={(e) => setWishText(e.target.value)}
            placeholder="例如：帮我找个轻量 PDF 压缩工具并封装为区域"
            className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 text-slate-100"
          />
          <button
            type="button"
            disabled={busy || !wishText.trim()}
            onClick={() => void handleWish()}
            className="w-full py-1.5 rounded-xl bg-rose-500/25 hover:bg-rose-500/40 border border-rose-400/40 text-rose-100 cursor-pointer disabled:opacity-50"
          >
            派单造区工坊
          </button>
        </div>

        <div className="p-3 rounded-2xl bg-slate-900/75 border border-emerald-500/30 space-y-2">
          <div className="font-medium text-emerald-200">粘贴 GitHub 仓库一键收编</div>
          <input
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder="https://github.com/owner/repo"
            className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 text-slate-100 font-mono"
          />
          <button
            type="button"
            disabled={busy || !repoUrl.trim()}
            onClick={() => void handleImportRepo()}
            className="w-full py-1.5 rounded-xl bg-emerald-500/25 hover:bg-emerald-500/40 border border-emerald-400/40 text-emerald-100 cursor-pointer disabled:opacity-50"
          >
            收编为隔离 .zone 包
          </button>
        </div>
      </div>
    </div>
  );
}

function SettingsPanel() {
  const configs = useTownStore((s) => s.configs);
  const addToast = useTownStore((s) => s.addToast);
  const hydrateInitialState = useTownStore((s) => s.hydrateInitialState);

  const [timezone, setTimezone] = useState(String(configs['global.owner_timezone'] ?? 'Asia/Shanghai'));
  const [secrets, setSecrets] = useState<Array<{ secret_alias: string; category: string; updated_at: string }>>([]);
  const [secretAlias, setSecretAlias] = useState('');
  /*
   * Which zones may use the secret being added.
   *
   * The server has enforced a per-secret zone allow-list all along; the form had no
   * way to set it, so every secret landed with the single default `zone.vault` and a
   * zone that needed its own credential could never be authorised.
   */
  const [secretZoneIds, setSecretZoneIds] = useState<string[]>(['zone.vault']);
  const [secretValue, setSecretValue] = useState('');
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [passphrase, setPassphrase] = useState('');
  const [restorePath, setRestorePath] = useState('');

  useEffect(() => {
    void townApi.getVaultSecrets().then((r) => setSecrets(r.secrets)).catch(() => undefined);
    void townApi.getApprovals().then((r) => setApprovals(r.approvals)).catch(() => undefined);
  }, []);

  const handleSaveTimezone = async () => {
    try {
      await townApi.patchConfig({ 'global.owner_timezone': timezone });
      await hydrateInitialState();
      addToast({ title: '时区配置已更新', message: `统一锚定 ${timezone}`, level: 'info' });
    } catch (err) {
      addToast({ title: '保存失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const handleAddSecret = async () => {
    if (!secretAlias.trim() || !secretValue.trim()) return;
    try {
      await townApi.upsertVaultSecret({
        secret_alias: secretAlias.trim(),
        category: 'CUSTOM_SECRET',
        plaintext_value: secretValue.trim(),
        allowed_zone_ids: secretZoneIds,
      });
      setSecretAlias('');
      setSecretValue('');
      const r = await townApi.getVaultSecrets();
      setSecrets(r.secrets);
      addToast({ title: '密文已入 Vault', message: '前端不保留明文，仅记录别名索引', level: 'info' });
    } catch (err) {
      addToast({ title: '写入 Vault 失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const handleDeleteSecret = async (alias: string) => {
    try {
      await townApi.deleteVaultSecret(alias);
      const r = await townApi.getVaultSecrets();
      setSecrets(r.secrets);
      addToast({ title: '已删除', message: `VAULT:${alias}`, level: 'info' });
    } catch (err) {
      addToast({
        title: '删除失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  const handleDecideApproval = async (id: string, decision: 'APPROVED' | 'REJECTED') => {
    try {
      await townApi.decideApproval(id, decision);
      const r = await townApi.getApprovals();
      setApprovals(r.approvals);
      addToast({ title: '审批已处理', message: decision, level: 'info' });
    } catch (err) {
      addToast({ title: '审批失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const handleExportBackup = async () => {
    // The route requires 8; a 6-character passphrase passed here and was refused by the server.
    if (passphrase.trim().length < 8) {
      addToast({ title: '请填写搬家口令', message: '至少 8 位，用于重封装 vault.enc', level: 'warning' });
      return;
    }
    try {
      const res = await townApi.exportBackup(passphrase.trim());
      addToast({
        title: '加密搬家包已生成',
        message: `已排除 runtime/ 依赖：${res.archivePath ?? 'data/backup.tar.gz'}`,
        level: 'info',
      });
    } catch (err) {
      addToast({ title: '导出失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const handleRestoreBackup = async () => {
    if (!passphrase.trim() || !restorePath.trim()) return;
    try {
      const result = await townApi.restoreBackup(passphrase.trim(), restorePath.trim());
      /*
       * Read the per-stage result (F02).
       *
       * The route used to answer `ok: true` for a restore whose database replay had
       * failed — the vault was replaced, the data tree was untouched, and this toast
       * still said "成功". A partial restore must be shown as partial.
       */
      const database = result.pgRestore ?? 'UNKNOWN';
      const stagesText = result.stages
        ? Object.entries(result.stages)
            .map(([stage, state]) => `${stage}: ${state}`)
            .join(' · ')
        : '（未提供分项状态）';
      if (result.ok) {
        addToast({
          title: '搬家包恢复完成',
          message: `数据库 ${database} · ${stagesText}`,
          level: 'info',
        });
      } else {
        addToast({
          title: '搬家包只恢复了一部分',
          message: `数据库 ${database} · ${stagesText}`,
          level: 'error',
        });
      }
    } catch (err) {
      addToast({ title: '恢复失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="p-3 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2">
        <div className="font-medium text-sky-200">统一主人时区（水表切日 / 每日脉搏 / 农历锚点）</div>
        <div className="flex gap-2">
          <input
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
            className="flex-1 rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
          />
          <button
            type="button"
            onClick={() => void handleSaveTimezone()}
            className="px-3 py-1.5 rounded-xl bg-sky-500/25 border border-sky-400/40 text-sky-100 cursor-pointer"
          >
            热更新配置
          </button>
        </div>
      </div>

      <div className="p-3 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2">
        <div className="font-medium text-amber-200 flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5" />
          <span>密钥保险柜（仅展示 VAULT 代号元数据，永不回显明文）</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <input
            value={secretAlias}
            onChange={(e) => setSecretAlias(e.target.value)}
            placeholder="别名，如 github_pat"
            className="rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
          />
          <input
            type="password"
            value={secretValue}
            onChange={(e) => setSecretValue(e.target.value)}
            placeholder="明文值（加密存入 vault.enc）"
            className="rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
          />
          <button
            type="button"
            onClick={() => void handleAddSecret()}
            className="px-3 py-1.5 rounded-xl bg-amber-500/25 border border-amber-400/40 text-amber-100 cursor-pointer"
          >
            加密存入 Vault
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <span className="text-[11px] text-slate-500">授权区域</span>
          {['zone.vault', 'zone.foundry', 'zone.citadel', 'zone.depot', 'zone.perception'].map(
            (zid) => {
              const on = secretZoneIds.includes(zid);
              return (
                <button
                  key={zid}
                  type="button"
                  onClick={() =>
                    setSecretZoneIds((prev) =>
                      prev.includes(zid) ? prev.filter((z) => z !== zid) : [...prev, zid],
                    )
                  }
                  className={
                    'rounded-lg border px-2 py-0.5 font-mono text-[11px] cursor-pointer ' +
                    (on
                      ? 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                      : 'border-slate-700 bg-slate-950 text-slate-500')
                  }
                >
                  {zid}
                </button>
              );
            },
          )}
        </div>
        <div className="flex flex-wrap gap-1.5 pt-1">
          {secrets.map((s) => (
            <span
              key={s.secret_alias}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-950 border border-slate-700 font-mono text-amber-300"
            >
              VAULT:{s.secret_alias}
              <button
                type="button"
                onClick={() => void handleDeleteSecret(s.secret_alias)}
                title="删除"
                className="text-slate-500 hover:text-rose-300 cursor-pointer"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      </div>

      <div className="p-3 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2">
        <div className="font-medium text-cyan-200 flex items-center gap-1.5">
          <PackageCheck className="w-3.5 h-3.5" />
          <span>口令重封装无感搬家（排除 runtime/.venv）</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="transferPassphrase 搬家口令"
            className="rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 text-slate-100"
          />
          <input
            value={restorePath}
            onChange={(e) => setRestorePath(e.target.value)}
            placeholder="恢复归档路径（仅恢复时填写）"
            className="rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
          />
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void handleExportBackup()}
            className="px-3 py-1.5 rounded-xl bg-cyan-500/25 border border-cyan-400/40 text-cyan-100 cursor-pointer"
          >
            导出加密搬家包
          </button>
          <button
            type="button"
            onClick={() => void handleRestoreBackup()}
            className="px-3 py-1.5 rounded-xl bg-slate-800 border border-slate-600 text-slate-200 cursor-pointer"
          >
            恢复搬家包
          </button>
        </div>
      </div>

      <ImChannelsPanel />

      <div className="p-3 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2">
        <div className="font-medium text-rose-200 flex items-center gap-1.5">
          <KeyRound className="w-3.5 h-3.5" />
          <span>高危动作人工审批队列 ({approvals.filter((a) => a.status === 'PENDING').length})</span>
        </div>
        <div className="space-y-1.5 max-h-40 overflow-y-auto holo-scroll">
          {approvals.length === 0 ? (
            <div className="text-slate-500">暂无待审批项</div>
          ) : (
            approvals.map((ap) => (
              <div key={ap.approval_id} className="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-950/70 border border-slate-800">
                <div>
                  <span className="font-mono text-amber-300 mr-2">[{ap.risk_category}]</span>
                  <span className="text-slate-200">{ap.action_summary}</span>
                </div>
                {ap.status === 'PENDING' ? (
                  <div className="flex gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleDecideApproval(ap.approval_id, 'APPROVED')}
                      className="px-2 py-1 rounded bg-emerald-500/25 text-emerald-200 flex items-center gap-1 cursor-pointer"
                    >
                      <Check className="w-3 h-3" /> 批准
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDecideApproval(ap.approval_id, 'REJECTED')}
                      className="px-2 py-1 rounded bg-rose-500/25 text-rose-200 cursor-pointer"
                    >
                      驳回
                    </button>
                  </div>
                ) : (
                  <span className="font-mono text-[10px] text-slate-400">{ap.status}</span>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export function HudPanelsModal() {
  const activeHudPanel = useTownStore((s) => s.activeHudPanel);
  const setHudPanel = useTownStore((s) => s.setHudPanel);

  if (activeHudPanel === 'none') return null;

  const titleMap: Record<string, { title: string; icon: React.ReactNode }> = {
    telemetry: { title: '全镇数据战报与激活时间轴', icon: <BarChart3 className="w-4 h-4 text-indigo-400" /> },
    minimap: { title: '四象限雷达小地图寻路 & 造区发射台', icon: <Compass className="w-4 h-4 text-purple-400" /> },
    settings: { title: '系统设置 · 保险柜 · 搬家 · 审批', icon: <Settings className="w-4 h-4 text-sky-400" /> },
  };
  const header = titleMap[activeHudPanel] ?? { title: '控制台', icon: <Settings className="w-4 h-4" /> };

  return (
    <div
      /*
       * A real dark scrim, not a step on the remapped slate ramp: the ramp is inverted for the
       * light theme, so `bg-slate-900/35` would now be a white wash that bleaches the scene
       * behind the card instead of dimming it.
       */
      className="fixed inset-0 z-40 bg-slate-950/45 backdrop-blur-sm flex items-center justify-center p-4"
      /*
       * Clicking anywhere outside the card closes it, except on the settings panel, which the
       * brief keeps on its close button alone: it holds the vault, the move and the approvals, and
       * a stray tap beside it would drop whatever was half done there.
       *
       * The card stops the event itself, so a click that starts inside the card and ends on the
       * backdrop — a text selection dragged past the edge, say — does not close it either.
       */
      onClick={() => {
        if (activeHudPanel !== 'settings') setHudPanel('none');
      }}
    >
      <div
        className="holo-glass rounded-3xl w-full max-w-4xl max-h-[86vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-slate-700/70 flex items-center justify-between">
          <div className="flex items-center gap-2 font-semibold text-sm text-slate-100">
            {header.icon}
            <span>{header.title}</span>
          </div>
          <button
            type="button"
            onClick={() => setHudPanel('none')}
            className="p-1.5 rounded-xl hover:bg-slate-800 text-slate-400 hover:text-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-5 overflow-y-auto holo-scroll">
          {activeHudPanel === 'telemetry' && <TelemetryPanel />}
          {activeHudPanel === 'minimap' && <MinimapPanel onClose={() => setHudPanel('none')} />}
          {activeHudPanel === 'settings' && <SettingsPanel />}
        </div>
      </div>
    </div>
  );
}
