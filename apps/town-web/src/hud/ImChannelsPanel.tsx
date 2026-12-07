/**
 * IM delivery channels: what is configured, and whether it actually works.
 *
 * The panel edits `im.channels` / `notify.quiet_hours` / `im.digest_enabled` and
 * offers one real test send. Saving reports that the notifier is rebuilt at boot,
 * so nobody mistakes "saved" for "live".
 */
import { useCallback, useEffect, useState } from 'react';
import { MessageSquare, Plus, Send, Trash2 } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';

type ChannelKind = 'FEISHU' | 'WECOM' | 'DINGTALK' | 'TELEGRAM' | 'BARK';

const KINDS: Array<{ value: ChannelKind; label: string }> = [
  { value: 'FEISHU', label: '飞书' },
  { value: 'WECOM', label: '企业微信' },
  { value: 'DINGTALK', label: '钉钉' },
  { value: 'TELEGRAM', label: 'Telegram' },
  { value: 'BARK', label: 'Bark' },
];

interface ChannelDraft {
  kind: ChannelKind;
  secretAlias: string;
  secretResolved: boolean;
}

export function ImChannelsPanel() {
  const addToast = useTownStore((s) => s.addToast);

  const [channels, setChannels] = useState<ChannelDraft[]>([]);
  const [quietHours, setQuietHours] = useState('23:30-08:00');
  const [digestEnabled, setDigestEnabled] = useState(true);
  const [vaultAliases, setVaultAliases] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await townApi.getImChannels();
      setChannels(
        res.channels.map((channel) => ({
          kind: channel.kind as ChannelKind,
          secretAlias: channel.secretAlias,
          secretResolved: channel.secretResolved,
        })),
      );
      setQuietHours(res.quietHours);
      setDigestEnabled(res.digestEnabled);
    } catch (err) {
      addToast({
        title: 'IM 配置读取失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  }, [addToast]);

  useEffect(() => {
    void load();
    void townApi
      .getVaultSecrets()
      .then((res) => setVaultAliases(res.secrets.map((secret) => secret.secret_alias)))
      .catch(() => undefined);
  }, [load]);

  const save = async () => {
    setBusy(true);
    try {
      const res = await townApi.saveImChannels({
        channels: channels.map((channel) => ({
          kind: channel.kind,
          secretAlias: channel.secretAlias,
        })),
        quietHours,
        digestEnabled,
      });
      addToast({
        title: '已保存',
        message: res.appliesAfterRestart ? '重启服务后生效' : '',
        level: 'info',
      });
      await load();
    } catch (err) {
      addToast({
        title: '保存失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    try {
      const res = await townApi.testImChannel();
      addToast({
        title: res.ok ? '测试卡片已送达' : '未送达',
        message: res.ok ? res.delivered + ' 个渠道' : res.message ?? '',
        level: res.ok ? 'info' : 'error',
      });
    } catch (err) {
      addToast({
        title: '测试发送失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <span className="font-medium text-sky-200 flex items-center gap-1.5">
          <MessageSquare className="w-3.5 h-3.5 text-sky-400" />
          <span>IM 通知渠道 ({channels.length})</span>
        </span>
        <div className="flex gap-1.5">
          <button
            type="button"
            onClick={() =>
              setChannels((prev) => [
                ...prev,
                { kind: 'FEISHU', secretAlias: '', secretResolved: false },
              ])
            }
            className="px-2 py-1 rounded-lg bg-slate-800 border border-slate-600 text-slate-200 flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3 h-3" /> 新增
          </button>
          <button
            type="button"
            onClick={() => void test()}
            disabled={busy}
            className="px-2 py-1 rounded-lg bg-cyan-500/25 border border-cyan-400/40 text-cyan-100 flex items-center gap-1 cursor-pointer disabled:opacity-40"
          >
            <Send className="w-3 h-3" /> 发送测试卡片
          </button>
        </div>
      </div>

      <div className="space-y-2">
        {channels.length === 0 ? (
          <div className="py-5 text-center text-slate-500 border border-dashed border-slate-800 rounded-xl">
            未配置渠道
          </div>
        ) : (
          channels.map((channel, index) => (
            <div
              key={index}
              className="p-2.5 rounded-xl bg-slate-950/75 border border-slate-800 flex flex-wrap items-center gap-2"
            >
              <select
                value={channel.kind}
                onChange={(e) =>
                  setChannels((prev) =>
                    prev.map((item, i) =>
                      i === index ? { ...item, kind: e.target.value as ChannelKind } : item,
                    ),
                  )
                }
                className="rounded-lg bg-slate-900 border border-slate-700 px-2 py-1 text-slate-100"
              >
                {KINDS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>

              <input
                value={channel.secretAlias}
                onChange={(e) =>
                  setChannels((prev) =>
                    prev.map((item, i) =>
                      i === index ? { ...item, secretAlias: e.target.value } : item,
                    ),
                  )
                }
                list="im-vault-aliases"
                placeholder="Vault 密匙代号"
                className="flex-1 min-w-40 rounded-lg bg-slate-900 border border-slate-700 px-2 py-1 font-mono text-slate-100"
              />

              <span
                className={
                  'px-1.5 py-0.5 rounded font-mono text-[10px] border ' +
                  (channel.secretResolved
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-500/30'
                    : 'bg-slate-900 text-slate-400 border-slate-700')
                }
              >
                {channel.secretResolved ? '有密匙' : '无密匙'}
              </span>

              <button
                type="button"
                onClick={() => setChannels((prev) => prev.filter((_item, i) => i !== index))}
                className="p-1 rounded hover:bg-rose-950 text-rose-300 cursor-pointer"
                aria-label="移除渠道"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))
        )}
        <datalist id="im-vault-aliases">
          {vaultAliases.map((alias) => (
            <option key={alias} value={alias} />
          ))}
        </datalist>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="flex items-center gap-2 p-2.5 rounded-xl bg-slate-950/75 border border-slate-800">
          <span className="text-slate-300">免打扰</span>
          <input
            value={quietHours}
            onChange={(e) => setQuietHours(e.target.value)}
            placeholder="23:30-08:00"
            className="flex-1 rounded-lg bg-slate-900 border border-slate-700 px-2 py-1 font-mono text-slate-100"
          />
        </label>
        <label className="flex items-center gap-2 p-2.5 rounded-xl bg-slate-950/75 border border-slate-800">
          <input
            type="checkbox"
            checked={digestEnabled}
            onChange={(e) => setDigestEnabled(e.target.checked)}
            className="accent-cyan-500"
          />
          <span className="text-slate-300">晨晚报</span>
        </label>
      </div>

      <button
        type="button"
        onClick={() => void save()}
        disabled={busy}
        className="w-full py-1.5 rounded-xl bg-sky-500/25 border border-sky-400/40 text-sky-100 cursor-pointer disabled:opacity-40"
      >
        保存渠道配置
      </button>
    </div>
  );
}
