/**
 * Citadel strategy: three-horizon rolling plan, war room, and tidal clones.
 *
 * Field names follow the kernel records exactly (`h1Current`, `warRoomId`,
 * `roundNumber`, …) so a mismatch surfaces as a type error instead of an empty
 * panel. The 2–4 participant rule is enforced server-side; the buttons mirror it.
 */
import { useCallback, useEffect, useState } from 'react';
import { Crown, Layers, Swords, Users } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';

type Tab = 'horizons' | 'warroom' | 'clones';

interface HorizonRecord {
  h1Current: Record<string, unknown>;
  h2NextReady: Record<string, unknown>;
  h3LongTerm: Record<string, unknown>;
  rollCount: number;
  lastScoutBrief: string | null;
}

interface WarRoomRound {
  roundNumber: number;
  pioneerView: string;
  pragmatistView: string;
  criticView: string;
  synthesis?: string;
}

interface WarRoomSession {
  warRoomId: string;
  topic: string;
  status: string;
  rounds: WarRoomRound[];
}

/** Renders a horizon object as one line, falling back to the key list. */
function summarise(value: Record<string, unknown> | undefined): string {
  if (!value) return '尚未设定';
  const text = value['summary'] ?? value['text'] ?? value['goal'];
  if (typeof text === 'string' && text.trim()) return text;
  const keys = Object.keys(value);
  return keys.length === 0 ? '尚未设定' : keys.join(' · ');
}

export function CitadelStrategyView() {
  const addToast = useTownStore((s) => s.addToast);
  const agents = useTownStore((s) => s.agents);

  const [tab, setTab] = useState<Tab>('horizons');
  const [horizons, setHorizons] = useState<HorizonRecord | null>(null);
  const [warRoom, setWarRoom] = useState<WarRoomSession | null>(null);
  const [participants, setParticipants] = useState<string[]>([]);
  const [topic, setTopic] = useState('');
  const [cloneCount, setCloneCount] = useState(2);
  const [cloneTemplate, setCloneTemplate] = useState('');
  const [busy, setBusy] = useState(false);

  const loadHorizons = useCallback(async () => {
    try {
      const res = await townApi.getHorizons('GLOBAL_TOWN', 'town-root');
      setHorizons(res.horizons as unknown as HorizonRecord);
    } catch {
      // A town that has never rolled has no row; the empty state says so.
      setHorizons(null);
    }
  }, []);

  useEffect(() => {
    void loadHorizons();
  }, [loadHorizons]);

  useEffect(() => {
    if (!cloneTemplate && agents.length > 0) setCloneTemplate(agents[0]!.agent_id);
  }, [agents, cloneTemplate]);

  const rollHorizons = async () => {
    setBusy(true);
    try {
      await townApi.rollHorizons({
        scopeType: 'GLOBAL_TOWN',
        scopeId: 'town-root',
        ownerAgentId: cloneTemplate || 'mayor',
        h1Current: { summary: '维持全镇稳态运行' },
        h2NextReady: { summary: '扩建外接工具区并压缩日常算力' },
        h3LongTerm: { summary: '形成无人值守的自治城镇' },
      });
      await loadHorizons();
      addToast({ title: '战略已滚动', message: 'H2 → H1', level: 'info' });
    } catch (err) {
      addToast({
        title: '滚动失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const promote = async () => {
    setBusy(true);
    try {
      await townApi.promoteHorizons({
        scopeType: 'GLOBAL_TOWN',
        scopeId: 'town-root',
        branch: 'success',
        nextH2: { summary: '待定' },
      });
      await loadHorizons();
      addToast({ title: 'H2 已晋升为 H1', message: '', level: 'info' });
    } catch (err) {
      addToast({
        title: '晋升失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const openWarRoom = async () => {
    if (participants.length < 2 || participants.length > 4) {
      addToast({ title: '圆桌需要 2–4 名角色', message: '', level: 'error' });
      return;
    }
    setBusy(true);
    try {
      const res = await townApi.openWarRoom({
        convenerAgentId: participants[0]!,
        participantIds: participants,
        topic: topic || '本轮作战议题',
      });
      setWarRoom(res.session as unknown as WarRoomSession);
      addToast({ title: '作战室已开启', message: '', level: 'info' });
    } catch (err) {
      addToast({
        title: '开启失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const resolveWarRoom = async () => {
    if (!warRoom) return;
    setBusy(true);
    try {
      await townApi.resolveWarRoom(warRoom.warRoomId, {
        finalResolution: { decision: '按合成意见执行' },
        status: 'RESOLVED',
      });
      addToast({ title: '已拍板', message: '决议已归档', level: 'info' });
      setWarRoom(null);
    } catch (err) {
      addToast({
        title: '拍板失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const spawnClones = async () => {
    if (!cloneTemplate) return;
    setBusy(true);
    try {
      const res = await townApi.spawnClones(cloneTemplate, { count: cloneCount });
      addToast({ title: '已召募分身', message: String(res.spawned.length) + ' 个', level: 'info' });
    } catch (err) {
      addToast({
        title: '召募失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const tabs: Array<{ id: Tab; label: string; icon: React.ReactNode }> = [
    { id: 'horizons', label: '三阶战略', icon: <Layers className="w-3.5 h-3.5" /> },
    { id: 'warroom', label: '圆桌作战室', icon: <Swords className="w-3.5 h-3.5" /> },
    { id: 'clones', label: '潮汐分身', icon: <Users className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="space-y-3 text-xs">
      <div className="flex gap-1.5">
        {tabs.map((entry) => (
          <button
            key={entry.id}
            type="button"
            onClick={() => setTab(entry.id)}
            className={
              'px-3 py-1.5 rounded-xl border flex items-center gap-1.5 cursor-pointer ' +
              (tab === entry.id
                ? 'bg-amber-500/25 border-amber-400/50 text-amber-100'
                : 'bg-slate-900/70 border-slate-700 text-slate-300')
            }
          >
            {entry.icon}
            {entry.label}
          </button>
        ))}
      </div>

      {tab === 'horizons' && (
        <div className="space-y-2.5">
          <div className="p-3 rounded-2xl bg-slate-900/75 border border-amber-500/30 flex items-center justify-between">
            <span className="font-medium text-amber-200 flex items-center gap-1.5">
              <Crown className="w-3.5 h-3.5" />
              <span>滚动次数 {horizons?.rollCount ?? 0}</span>
            </span>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => void rollHorizons()}
                disabled={busy}
                className="px-2.5 py-1 rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-100 cursor-pointer disabled:opacity-40"
              >
                滚动三阶
              </button>
              <button
                type="button"
                onClick={() => void promote()}
                disabled={busy}
                className="px-2.5 py-1 rounded-lg bg-emerald-500/20 border border-emerald-400/40 text-emerald-100 cursor-pointer disabled:opacity-40"
              >
                H2 晋升 H1
              </button>
            </div>
          </div>

          {(
            [
              ['H1', horizons?.h1Current],
              ['H2', horizons?.h2NextReady],
              ['H3', horizons?.h3LongTerm],
            ] as const
          ).map(([label, value]) => (
            <div key={label} className="p-2.5 rounded-xl bg-slate-950/75 border border-slate-800">
              <div className="text-[10px] font-mono text-slate-400">{label}</div>
              <div className="text-slate-100 mt-0.5">{summarise(value)}</div>
            </div>
          ))}
        </div>
      )}

      {tab === 'warroom' && (
        <div className="space-y-2.5">
          {!warRoom ? (
            <div className="p-3 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2">
              <input
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                placeholder="议题"
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1.5 text-slate-100"
              />
              <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto holo-scroll">
                {agents.map((agent) => {
                  const selected = participants.includes(agent.agent_id);
                  return (
                    <button
                      key={agent.agent_id}
                      type="button"
                      onClick={() =>
                        setParticipants((prev) =>
                          selected
                            ? prev.filter((id) => id !== agent.agent_id)
                            : prev.length >= 4
                              ? prev
                              : [...prev, agent.agent_id],
                        )
                      }
                      className={
                        'px-2 py-1 rounded-full border cursor-pointer ' +
                        (selected
                          ? 'bg-amber-500/25 border-amber-400/50 text-amber-100'
                          : 'bg-slate-950 border-slate-700 text-slate-300')
                      }
                    >
                      {agent.display_name}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => void openWarRoom()}
                disabled={busy || participants.length < 2}
                className="w-full py-1.5 rounded-xl bg-amber-500/25 border border-amber-400/40 text-amber-100 cursor-pointer disabled:opacity-40"
              >
                开会 ({participants.length}/4)
              </button>
            </div>
          ) : (
            <div className="p-3 rounded-2xl bg-slate-900/75 border border-amber-500/30 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-amber-200">{warRoom.topic}</span>
                <span className="font-mono text-[10px] text-slate-400">{warRoom.status}</span>
              </div>
              {warRoom.rounds.length === 0 ? (
                <div className="py-4 text-center text-slate-500 border border-dashed border-slate-800 rounded-xl">
                  尚无发言
                </div>
              ) : (
                warRoom.rounds.map((round) => (
                  <div
                    key={round.roundNumber}
                    className="p-2 rounded-xl bg-slate-950/75 border border-slate-800 space-y-1"
                  >
                    <div className="text-[10px] font-mono text-slate-400">
                      第 {round.roundNumber} 轮
                    </div>
                    <div className="text-slate-200">
                      <span className="text-amber-300">先锋 </span>
                      {round.pioneerView}
                    </div>
                    <div className="text-slate-200">
                      <span className="text-sky-300">务实 </span>
                      {round.pragmatistView}
                    </div>
                    <div className="text-slate-200">
                      <span className="text-rose-300">批判 </span>
                      {round.criticView}
                    </div>
                    {round.synthesis && (
                      <div className="text-slate-100">
                        <span className="text-emerald-300">合成 </span>
                        {round.synthesis}
                      </div>
                    )}
                  </div>
                ))
              )}
              <button
                type="button"
                onClick={() => void resolveWarRoom()}
                disabled={busy}
                className="w-full py-1.5 rounded-xl bg-emerald-500/25 border border-emerald-400/40 text-emerald-100 cursor-pointer disabled:opacity-40"
              >
                一键拍板
              </button>
            </div>
          )}
        </div>
      )}

      {tab === 'clones' && (
        <div className="p-3 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2">
          <select
            value={cloneTemplate}
            onChange={(e) => setCloneTemplate(e.target.value)}
            className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1.5 text-slate-100"
          >
            {agents.map((agent) => (
              <option key={agent.agent_id} value={agent.agent_id}>
                {agent.display_name}
              </option>
            ))}
          </select>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={1}
              max={10}
              value={cloneCount}
              onChange={(e) => setCloneCount(Number(e.target.value))}
              className="w-20 rounded-lg bg-slate-950 border border-slate-700 px-2 py-1 font-mono text-slate-100"
            />
            <button
              type="button"
              onClick={() => void spawnClones()}
              disabled={busy || !cloneTemplate}
              className="flex-1 py-1.5 rounded-xl bg-sky-500/25 border border-sky-400/40 text-sky-100 cursor-pointer disabled:opacity-40"
            >
              召募分身
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
