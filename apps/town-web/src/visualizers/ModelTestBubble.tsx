/**
 * One model's test bubble.
 *
 * `/api/models/:id/test-chat` existed and nothing called it, so the only way to
 * find out whether a model actually answered was to route a real task through it
 * and read the logs. This is the inline probe the spec asks for: type a prompt,
 * see the reply, the latency and the token count, without touching any agent.
 */
import { useState, type ReactElement } from 'react';

import { townApi } from '../api/client';

export interface ModelTestBubbleProps {
  readonly modelId: string;
  readonly modelName: string;
  readonly onClose: () => void;
}

export function ModelTestBubble({
  modelId,
  modelName,
  onClose,
}: ModelTestBubbleProps): ReactElement {
  const [prompt, setPrompt] = useState('用一句话说明你是谁');
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ latencyMs?: number; tokens?: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (): Promise<void> => {
    if (!prompt.trim()) return;
    setBusy(true);
    setError(null);
    setReply(null);
    setMeta(null);
    try {
      const res = await townApi.testChatModel(modelId, prompt.trim());
      setReply(res.message?.content ?? '(空响应)');
      setMeta({ latencyMs: res.latencyMs, tokens: res.usage?.totalTokens });
    } catch (err) {
      // Surface the server's own message: "model not found" and "upstream 400"
      // are different problems and both are actionable.
      setError(err instanceof Error ? err.message : '试聊失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-1.5 p-2 rounded-xl bg-slate-900/85 border border-cyan-500/30 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-mono text-cyan-300 truncate">{modelName}</span>
        <button
          type="button"
          onClick={onClose}
          className="text-[10px] text-slate-400 hover:text-slate-200 cursor-pointer"
        >
          收起
        </button>
      </div>
      <div className="flex gap-1.5">
        <input
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void run();
          }}
          className="flex-1 rounded-lg bg-slate-950 border border-slate-700 px-2 py-1 text-slate-100"
          placeholder="输入一句话"
        />
        <button
          type="button"
          disabled={busy || !prompt.trim()}
          onClick={() => void run()}
          className="px-2 py-1 rounded-lg bg-cyan-500/25 border border-cyan-400/40 text-cyan-100 disabled:opacity-40 cursor-pointer"
        >
          {busy ? '…' : '发送'}
        </button>
      </div>
      {error && <div className="text-[11px] text-rose-300 font-mono break-words">{error}</div>}
      {reply !== null && (
        <div className="text-[11px] text-slate-200 whitespace-pre-wrap break-words max-h-28 overflow-y-auto holo-scroll">
          {reply}
        </div>
      )}
      {meta && (
        <div className="text-[10px] font-mono text-slate-500">
          {meta.latencyMs !== undefined ? `${String(meta.latencyMs)}ms` : ''}
          {meta.tokens !== undefined ? ` · ${String(meta.tokens)} tokens` : ''}
        </div>
      )}
    </div>
  );
}