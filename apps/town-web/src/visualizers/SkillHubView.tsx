import { useEffect, useState } from 'react';
import { DownloadCloud, RefreshCw, RotateCcw, ShieldAlert, ShieldCheck, Sparkles } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { SkillRecord } from '../types/town';

const FALLBACK_SKILLS: SkillRecord[] = [
  {
    skill_id: 'skill.pg-diagnostics',
    display_name: 'PostgreSQL 索引体检符文',
    domain_category: 'INFRA',
    brief_trigger_desc: '排查慢查询与 halfvec HNSW 索引命中率',
    full_skill_markdown: '# PG Diagnostics\n只读 EXPLAIN ANALYZE 检视。',
    security_scan_state: 'VERIFIED_SAFE',
    security_report_json: { rulesChecked: 12, findings: 0 },
    borrowed_count: 14,
    effectiveness_score: 0.92,
    enabled: true,
    last_synced_at: new Date().toISOString(),
  },
  {
    skill_id: 'skill.uv-packaging',
    display_name: 'uv 隔离打包符文',
    domain_category: 'FOUNDRY',
    brief_trigger_desc: '在独立 .venv 中安全安装开源 CLI 依赖',
    full_skill_markdown: '# uv Packaging\n使用 data/bin/uv 创建隔离环境。',
    security_scan_state: 'VERIFIED_SAFE',
    security_report_json: { rulesChecked: 12, findings: 0 },
    borrowed_count: 9,
    effectiveness_score: 0.89,
    enabled: true,
    last_synced_at: new Date().toISOString(),
  },
];

export function SkillHubView() {
  const addToast = useTownStore((s) => s.addToast);
  const [skills, setSkills] = useState<SkillRecord[]>(FALLBACK_SKILLS);
  const [selected, setSelected] = useState<SkillRecord | null>(FALLBACK_SKILLS[0] ?? null);
  const [repoUrl, setRepoUrl] = useState('');
  const [busy, setBusy] = useState(false);

  const loadSkills = async () => {
    try {
      const res = await townApi.getSkills();
      if (res.skills.length > 0) {
        setSkills(res.skills);
        setSelected(res.skills[0] ?? null);
      }
    } catch {
      // Fallback preview
    }
  };

  useEffect(() => {
    void loadSkills();
  }, []);

  const handleImport = async () => {
    if (!repoUrl.trim()) return;
    setBusy(true);
    try {
      await townApi.importSkill({ repoUrl: repoUrl.trim() });
      setRepoUrl('');
      await loadSkills();
      addToast({ title: '技能已克隆并送检', message: '安检门正在执行防投毒扫描', level: 'info' });
    } catch (err) {
      addToast({ title: '导入技能失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleSync = async (skillId: string) => {
    try {
      await townApi.syncSkill(skillId);
      await loadSkills();
      addToast({ title: '技能已增量同步', message: skillId, level: 'info' });
    } catch (err) {
      addToast({ title: '同步失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const handleRollback = async (skillId: string) => {
    try {
      await townApi.rollbackSkill(skillId);
      await loadSkills();
      addToast({ title: '已一键回退上一稳定版', message: skillId, level: 'info' });
    } catch (err) {
      addToast({ title: '回退失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="p-3 rounded-2xl bg-slate-900/75 border border-emerald-500/30 flex flex-wrap items-center gap-2">
        <Sparkles className="w-4 h-4 text-emerald-400" />
        <input
          value={repoUrl}
          onChange={(e) => setRepoUrl(e.target.value)}
          placeholder="粘贴 GitHub Skill 仓库 URL（克隆后强制过防投毒安检门）"
          className="flex-1 min-w-56 rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
        />
        <button
          type="button"
          disabled={busy || !repoUrl.trim()}
          onClick={() => void handleImport()}
          className="px-3 py-1.5 rounded-xl bg-emerald-500/25 border border-emerald-400/40 text-emerald-100 flex items-center gap-1 cursor-pointer disabled:opacity-50"
        >
          <DownloadCloud className="w-3.5 h-3.5" />
          <span>克隆并安检入阁</span>
        </button>
      </div>

      {/* Rune Skill Matrix */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {skills.map((sk) => {
            const safe = sk.security_scan_state === 'VERIFIED_SAFE';
            const rejected = sk.security_scan_state === 'REJECTED_MALICIOUS';
            return (
              <div
                key={sk.skill_id}
                onClick={() => setSelected(sk)}
                className={`p-3 rounded-2xl border transition cursor-pointer ${
                  selected?.skill_id === sk.skill_id
                    ? 'bg-emerald-950/35 border-emerald-400'
                    : 'bg-slate-900/75 border-slate-800 hover:border-slate-600'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-100 truncate">{sk.display_name}</span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono flex items-center gap-1 shrink-0 ${
                      safe
                        ? 'bg-emerald-950 text-emerald-300 border border-emerald-500/40'
                        : rejected
                          ? 'bg-rose-950 text-rose-300 border border-rose-500/40'
                          : 'bg-amber-950 text-amber-300 border border-amber-500/40'
                    }`}
                  >
                    {safe ? <ShieldCheck className="w-3 h-3" /> : <ShieldAlert className="w-3 h-3" />}
                    {sk.security_scan_state}
                  </span>
                </div>
                <div className="text-slate-400 mt-1 line-clamp-2">{sk.brief_trigger_desc}</div>
                <div className="mt-2 flex items-center justify-between text-[10px] font-mono text-slate-400">
                  <span>借阅光丝 {sk.borrowed_count} 次</span>
                  <span>效用 {(Number(sk.effectiveness_score) * 100).toFixed(0)}%</span>
                </div>
              </div>
            );
          })}
        </div>

        <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2.5">
          {selected ? (
            <>
              <div className="font-semibold text-emerald-200">{selected.display_name}</div>
              <div className="text-[11px] font-mono text-slate-400">{selected.skill_id}</div>
              <pre className="p-2.5 rounded-xl bg-slate-950 border border-slate-800 max-h-48 overflow-y-auto holo-scroll text-[11px] text-slate-200 whitespace-pre-wrap">
                {selected.full_skill_markdown}
              </pre>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void handleSync(selected.skill_id)}
                  className="flex-1 py-1.5 rounded-xl bg-sky-500/20 border border-sky-400/40 text-sky-200 flex items-center justify-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" /> 同步上游
                </button>
                <button
                  type="button"
                  onClick={() => void handleRollback(selected.skill_id)}
                  className="flex-1 py-1.5 rounded-xl bg-amber-500/20 border border-amber-400/40 text-amber-200 flex items-center justify-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" /> 一键回退
                </button>
              </div>
            </>
          ) : (
            <div className="text-slate-500 py-10 text-center">选择一个技能符文查看安检报告</div>
          )}
        </div>
      </div>
    </div>
  );
}
