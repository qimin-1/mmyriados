import { useEffect, useState } from 'react';
import { DownloadCloud, RefreshCw, RotateCcw, ShieldAlert, ShieldCheck, Sparkles } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { SkillRecord } from '../types/town';


export function SkillHubView() {
  const addToast = useTownStore((s) => s.addToast);
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [selected, setSelected] = useState<SkillRecord | null>(null);
  const [repoUrl, setRepoUrl] = useState('');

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

  /*
   * There is no repo-import route on the server.
   *
   * Measured: `POST /api/skills {repoUrl}` answers 400 — `CreateSkillSchema` requires
   * `skillId`, `displayName`, `domainCategory`, `briefTriggerDesc` and `fullSkillMarkdown`,
   * and no route anywhere accepts a repository URL for skills (only the foundry does, for
   * whole zones). The old handler therefore always failed, whatever the owner pasted.
   *
   * Until a clone-and-scan route exists, the honest behaviour is to say so instead of
   * pretending the paste did something. The toast carries the real constraint, not a
   * fabricated success.
   */
  const handleImport = () => {
    const url = repoUrl.trim();
    if (!url) return;
    addToast({
      title: '暂不支持按仓库导入技能',
      message: '服务端没有该接口；技能需以完整定义入库（skillId / 名称 / 分类 / 触发描述 / 正文）。',
      level: 'warning',
    });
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
          disabled={!repoUrl.trim()}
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
          {skills.length === 0 ? (
            <div className="text-slate-500 py-8 text-center">
              技能库为空：巡猎结果或手动导入后会出现在此
            </div>
          ) : selected ? (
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
