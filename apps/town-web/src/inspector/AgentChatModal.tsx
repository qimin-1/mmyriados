import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Check,
  Copy,
  FileText,
  Paperclip,
  RotateCcw,
  Send,
  Square,
  X,
  Zap,
} from 'lucide-react';
import { townApi } from '../api/client';
import type { ChatContextPreview } from '../store/chat-context-preview.js';
import { useTownStore } from '../store/townStore';
import type { AgentChatMessage } from '../types/town';

/**
 * The prompt_templates key for a role's master prompt.
 *
 * The server stores these as `role:` + the raw role enum (`role:MAYOR`), which
 * is what `rolePromptKey` in the executor does and what the seed data writes.
 * This file used to build the key itself as `role.` + lowercased role
 * (`role.mayor`), so the editor's read always came back empty and saving
 * inserted a second, never-read row under the wrong key. One function, one
 * convention, matching the server.
 */
function rolePromptKey(role: string): string {
  return `role:${role}`;
}

/**
 * Safe Markdown renderer that never injects raw HTML and strictly blocks
 * external image beacons `![...](http...)` per Section 8.1 Rule 7.
 */
function renderSafeMarkdown(text: string): ReactNode[] {
  const lines = text.split('\n');
  const nodes: ReactNode[] = [];
  let inCode = false;
  let codeBuffer: string[] = [];

  const formatInline = (line: string, keyPrefix: string): ReactNode[] => {
    // Strip/block external markdown image beacons ![alt](http(s)://...)
    const sanitized = line.replace(
      /!\[([^\]]*)\]\((https?:\/\/[^)]+)\)/gi,
      (_m, alt: string) => `[已拦截外链图片信标: ${alt || 'image'}]`,
    );
    const parts = sanitized.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
    return parts.map((part, idx) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return (
          <code key={`${keyPrefix}-c-${idx}`} className="px-1 py-0.5 rounded bg-slate-950/90 text-cyan-300 font-mono text-[11px]">
            {part.slice(1, -1)}
          </code>
        );
      }
      if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
        return (
          <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-white">
            {part.slice(2, -2)}
          </strong>
        );
      }
      return <span key={`${keyPrefix}-t-${idx}`}>{part}</span>;
    });
  };

  lines.forEach((line, i) => {
    if (line.trim().startsWith('```')) {
      if (!inCode) {
        inCode = true;
        codeBuffer = [];
      } else {
        inCode = false;
        nodes.push(
          <pre key={`code-${i}`} className="my-1.5 p-2.5 rounded-xl bg-slate-950/90 border border-slate-800 overflow-x-auto font-mono text-[11px] text-cyan-200">
            <code>{codeBuffer.join('\n')}</code>
          </pre>,
        );
      }
      return;
    }
    if (inCode) {
      codeBuffer.push(line);
      return;
    }
    nodes.push(
      <p key={`line-${i}`} className="leading-relaxed whitespace-pre-wrap break-words">
        {line.length === 0 ? '\u00A0' : formatInline(line, `l${i}`)}
      </p>,
    );
  });

  if (inCode && codeBuffer.length > 0) {
    nodes.push(
      <pre key="code-tail" className="my-1.5 p-2.5 rounded-xl bg-slate-950/90 border border-slate-800 overflow-x-auto font-mono text-[11px] text-cyan-200">
        <code>{codeBuffer.join('\n')}</code>
      </pre>,
    );
  }
  return nodes;
}

export function AgentChatModal() {
  const target = useTownStore((s) => s.activeInspectorTarget);
  const agents = useTownStore((s) => s.agents);
  const agentPulses = useTownStore((s) => s.agentPulses);
  const chatByAgent = useTownStore((s) => s.chatByAgent);
  const draftByAgent = useTownStore((s) => s.draftByAgent);
  const setInspectorTarget = useTownStore((s) => s.setInspectorTarget);
  const loadOlderMessages = useTownStore((s) => s.loadOlderMessages);
  const setAgentChatMode = useTownStore((s) => s.setAgentChatMode);
  const setDraft = useTownStore((s) => s.setDraft);
  const sendChatMessage = useTownStore((s) => s.sendChatMessage);
  const abortAgentExecution = useTownStore((s) => s.abortAgentExecution);
  const addToast = useTownStore((s) => s.addToast);

  const agentId = target?.kind === 'agent' ? target.agentId : null;
  const agent = agents.find((a) => a.agent_id === agentId) ?? null;
  const bucket = agentId ? chatByAgent[agentId] : undefined;
  const draft = agentId ? (draftByAgent[agentId] ?? '') : '';

  const [tab, setTab] = useState<'chat' | 'prompt'>('chat');
  const [copiedSeq, setCopiedSeq] = useState<number | null>(null);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  /** Prompt digest from the last SIDEBAND turn on this agent, for the "回答依据" panel. */
  const [contextPreview, setContextPreview] = useState<ChatContextPreview | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<
    Array<{ name: string; mime: string; dataBase64: string }>
  >([]);
  const [promptText, setPromptText] = useState('');
  const [promptLoadedFor, setPromptLoadedFor] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const autoFollowRef = useRef(true);
  const initialJumpedAgentRef = useRef<string | null>(null);
  const prependAnchorRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);

  // Reset jump tracker when opening a different agent
  useEffect(() => {
    initialJumpedAgentRef.current = null;
    autoFollowRef.current = true;
    setShowJumpLatest(false);
    setTab('chat');
    // The digest describes one agent's last turn; carrying it across would
    // attribute one agent's prompt to another.
    setContextPreview(null);
  }, [agentId]);

  // Rule 1 & Rule 2: Frame-0 jump to bottom (or top of oversized last message) & scrollHeight compensation
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !agentId || !bucket || bucket.loading) return;

    if (prependAnchorRef.current) {
      const { prevHeight, prevTop } = prependAnchorRef.current;
      const delta = el.scrollHeight - prevHeight;
      el.scrollTop = prevTop + delta;
      prependAnchorRef.current = null;
      return;
    }

    if (initialJumpedAgentRef.current !== agentId) {
      initialJumpedAgentRef.current = agentId;
      const lastChild = el.lastElementChild as HTMLElement | null;
      if (lastChild && lastChild.offsetHeight > el.clientHeight * 0.85) {
        el.scrollTop = lastChild.offsetTop;
      } else {
        el.scrollTop = el.scrollHeight;
      }
      return;
    }

    if (autoFollowRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [agentId, bucket?.loading, bucket?.messages.length, bucket?.streamingText]);

  // Load prompt template on prompt tab
  useEffect(() => {
    if (tab !== 'prompt' || !agent || promptLoadedFor === agent.agent_id) return;
    const key = rolePromptKey(agent.role);
    void townApi
      .getPrompt(key)
      .then((res) => {
        setPromptText(res.active_prompt_text);
        setPromptLoadedFor(agent.agent_id);
      })
      .catch(() => {
        setPromptText(agent.persona_card ?? '# 出厂默认角色准则');
        setPromptLoadedFor(agent.agent_id);
      });
  }, [tab, agent, promptLoadedFor]);

  if (!agentId || !agent || !bucket) return null;

  const livePulse = agentPulses[agentId];

  // Rule 3: Anti-magnet scroll lock when scrolled up > 60px
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const unlocked = distanceFromBottom > 60;
    autoFollowRef.current = !unlocked;
    setShowJumpLatest(unlocked);
  };

  const handleLoadOlder = async () => {
    const el = scrollRef.current;
    if (el) {
      prependAnchorRef.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
    }
    await loadOlderMessages(agentId);
  };

  const handleJumpLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    autoFollowRef.current = true;
    setShowJumpLatest(false);
    el.scrollTop = el.scrollHeight;
  };

  const ingestFiles = (files: FileList | null) => {
    if (!files) return;
    Array.from(files).forEach((file) => {
      if (file.size > 4 * 1024 * 1024) {
        addToast({ title: '附件过大', message: `${file.name} 超过 4MB 限制`, level: 'warning' });
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result ?? '');
        const b64 = result.includes(',') ? result.split(',')[1] ?? '' : result;
        setPendingAttachments((prev) => [
          ...prev,
          { name: file.name, mime: file.type || 'application/octet-stream', dataBase64: b64 },
        ]);
      };
      reader.readAsDataURL(file);
    });
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    ingestFiles(e.dataTransfer.files);
  };

  const handleSend = () => {
    const trimmed = draft.trim();
    if (!trimmed && pendingAttachments.length === 0) return;
    const attach = pendingAttachments;
    setPendingAttachments([]);
    autoFollowRef.current = true;
    setShowJumpLatest(false);
    // Keep the prompt digest for this conversation so the "回答依据" panel can
    // explain the reply. Held here rather than in the store: townStore is at the
    // 800-line architecture rail, and this is view state for one panel.
    void sendChatMessage(agentId, trimmed || '（附带文件）', attach).then((preview) => {
      if (preview) setContextPreview(preview);
    });
  };

  const handleCopy = (msg: AgentChatMessage) => {
    void navigator.clipboard?.writeText(msg.content);
    setCopiedSeq(msg.message_seq);
    window.setTimeout(() => setCopiedSeq(null), 1500);
  };

  const handleRetry = (msg: AgentChatMessage) => {
    void sendChatMessage(agentId, msg.content);
  };

  const handleSavePrompt = async () => {
    const key = rolePromptKey(agent.role);
    try {
      await townApi.updatePrompt(key, promptText);
      addToast({ title: '提示词已热更新', message: `${agent.display_name} 下步立即生效`, level: 'info' });
    } catch (err) {
      addToast({ title: '保存失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
    >
      <div className="holo-glass rounded-3xl w-full max-w-3xl h-[84vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3 border-b border-slate-800/90 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-sky-500/20 border border-sky-400/40 flex items-center justify-center shrink-0">
              <Bot className="w-4 h-4 text-sky-300" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-100 truncate">{agent.display_name}</div>
              <div className="text-[11px] font-mono text-cyan-300 truncate">
                {agent.role} · {agent.lifecycle_state} · {agent.current_zone_id}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setTab('chat')}
              className={`px-2.5 py-1 rounded-xl text-xs cursor-pointer ${
                tab === 'chat' ? 'bg-sky-500/25 text-sky-100 border border-sky-400/40' : 'text-slate-400 hover:text-white'
              }`}
            >
              双态对话
            </button>
            <button
              type="button"
              onClick={() => setTab('prompt')}
              className={`px-2.5 py-1 rounded-xl text-xs cursor-pointer ${
                tab === 'prompt' ? 'bg-sky-500/25 text-sky-100 border border-sky-400/40' : 'text-slate-400 hover:text-white'
              }`}
            >
              提示词微调
            </button>
            <button
              type="button"
              onClick={() => setInspectorTarget(null)}
              className="p-1.5 rounded-xl hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {tab === 'prompt' ? (
          <div className="flex-1 p-5 flex flex-col gap-3 text-xs">
            <div className="text-slate-300 flex items-center gap-1.5">
              <FileText className="w-4 h-4 text-amber-300" />
              <span>弹性提示词母版（三七法则：30% 宪法硬锁 + 70% 动态演化）</span>
            </div>
            <textarea
              value={promptText}
              onChange={(e) => setPromptText(e.target.value)}
              className="flex-1 rounded-2xl bg-slate-950/85 border border-slate-700 p-3 font-mono text-slate-100 holo-scroll resize-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => void handleSavePrompt()}
                className="px-4 py-2 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold cursor-pointer"
              >
                保存并热更新
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Rule 6: Instant stage pulse bar (never dead-freeze) */}
            {(bucket.stageText || livePulse?.stageText || bucket.sending) && (
              <div className="px-4 py-1.5 bg-cyan-950/60 border-b border-cyan-500/30 text-[11px] text-cyan-200 flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-cyan-400 animate-ping" />
                  <span>{bucket.stageText || livePulse?.stageText || '思考脉冲流响应中…'}</span>
                </span>
                {livePulse && livePulse.rateTps > 0 && (
                  <span className="font-mono text-cyan-300">{livePulse.rateTps.toFixed(1)} tok/s</span>
                )}
              </div>
            )}

            {/* Message viewport */}
            <div className="relative flex-1 overflow-hidden">
              <div
                ref={scrollRef}
                onScroll={handleScroll}
                className="h-full overflow-y-auto holo-scroll p-4 space-y-3 text-xs"
              >
                {/*
                  Context preview: what the last SIDEBAND turn actually fed the
                  model. Collapsed by default so it never competes with the
                  conversation, but one click shows whether the persona was
                  present, which memory blocks had content, and how many turns of
                  history were replayed — the facts needed to judge why an answer
                  came out the way it did.
                */}
                {contextPreview && (
                  <details className="rounded-xl bg-slate-950/70 border border-slate-800">
                    <summary className="px-3 py-2 cursor-pointer text-[11px] text-slate-400 select-none">
                      回答依据 · 人设{contextPreview.persona.present ? '✓' : '✗'} · 记忆块{' '}
                      {contextPreview.memoryBlocks.filter((b) => b.hasContent).length}/
                      {contextPreview.memoryBlocks.length} · 历史 {contextPreview.historyTurns} 轮
                    </summary>
                    <div className="px-3 pb-2.5 space-y-1.5 text-[11px] font-mono text-slate-400">
                      <div className="flex flex-wrap gap-x-3 gap-y-1">
                        <span>
                          人设{' '}
                          <span className={contextPreview.persona.present ? 'text-emerald-300' : 'text-amber-300'}>
                            {contextPreview.persona.present ? '已注入' : '缺失'}
                          </span>{' '}
                          {contextPreview.persona.chars} 字符
                        </span>
                        <span>提示词 {contextPreview.promptChars} 字符</span>
                        <span>上限 {contextPreview.maxTokens} tok</span>
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-1">
                        {contextPreview.memoryBlocks.map((block) => (
                          <span key={block.label}>
                            {block.label}{' '}
                            <span className={block.hasContent ? 'text-emerald-300' : 'text-slate-600'}>
                              {block.hasContent ? `${block.chars} 字` : '空'}
                            </span>
                          </span>
                        ))}
                      </div>
                      <div className="text-slate-500">
                        {contextPreview.snapshot.currentZoneId}
                        {contextPreview.snapshot.currentZoneName
                          ? `（${contextPreview.snapshot.currentZoneName}）`
                          : ''}{' '}
                        · {contextPreview.snapshot.lifecycleState}
                        {contextPreview.snapshot.activeTaskId
                          ? ` · 工单 ${contextPreview.snapshot.taskStatus ?? 'UNKNOWN'}`
                          : ' · 无在跑工单'}
                      </div>
                    </div>
                  </details>
                )}

                {/* Rule 2: Load older 20 messages button */}
                {bucket.hasMore && (
                  <div className="flex justify-center">
                    <button
                      type="button"
                      disabled={bucket.loadingOlder}
                      onClick={() => void handleLoadOlder()}
                      className="px-3 py-1 rounded-full bg-slate-900/90 hover:bg-slate-800 border border-slate-700 text-slate-300 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <ArrowUp className="w-3 h-3" />
                      <span>{bucket.loadingOlder ? '载入中…' : '↑ 载入更早 20 条'}</span>
                    </button>
                  </div>
                )}

                {bucket.loading && (
                  <div className="text-center text-slate-400 py-8">正在拉取最新 15 条对话…</div>
                )}

                {!bucket.loading && bucket.messages.length === 0 && (
                  <div className="text-center text-slate-500 py-10">
                    暂无历史对话。默认处于 [💬 旁路询问不打断] 模式，随时发问不干扰后台长任务。
                  </div>
                )}

                {bucket.messages.map((msg) => {
                  const isUser = msg.sender_type === 'USER';
                  return (
                    <div
                      key={msg.message_seq}
                      className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                    >
                      <div
                        className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 border ${
                          isUser
                            ? msg.chat_mode === 'DIRECTIVE'
                              ? 'bg-amber-950/65 border-amber-400/40 text-amber-50'
                              : 'bg-sky-950/70 border-sky-400/40 text-sky-50'
                            : 'bg-slate-900/85 border-slate-700/80 text-slate-100'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-3 mb-1 text-[10px] opacity-75 font-mono">
                          <span>
                            {isUser ? (msg.chat_mode === 'DIRECTIVE' ? '⚡ 纠偏指令' : '💬 旁路询问') : agent.display_name}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleCopy(msg)}
                              className="hover:text-cyan-300 cursor-pointer"
                              title="复制"
                            >
                              {copiedSeq === msg.message_seq ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                            </button>
                            {isUser && (
                              <button
                                type="button"
                                onClick={() => handleRetry(msg)}
                                className="hover:text-cyan-300 cursor-pointer"
                                title="重发"
                              >
                                <RotateCcw className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </div>
                        <div>{renderSafeMarkdown(msg.content)}</div>
                        {msg.attachments_json?.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {msg.attachments_json.map((att, idx) => (
                              <span
                                key={`${msg.message_seq}-att-${idx}`}
                                className="px-2 py-0.5 rounded bg-slate-950/80 border border-slate-700 text-[10px] text-purple-300 font-mono"
                              >
                                📦 {att.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}

                {bucket.streamingText && (
                  <div className="flex flex-col items-start">
                    <div className="max-w-[85%] rounded-2xl px-3.5 py-2.5 border bg-slate-900/85 border-cyan-500/40 text-slate-100">
                      {renderSafeMarkdown(bucket.streamingText)}
                    </div>
                  </div>
                )}
              </div>

              {/* Rule 3: Jump to latest floating pill */}
              {showJumpLatest && (
                <button
                  type="button"
                  onClick={handleJumpLatest}
                  className="absolute bottom-3 right-4 px-3 py-1.5 rounded-full bg-cyan-500 text-slate-950 font-semibold text-xs shadow-lg flex items-center gap-1 cursor-pointer"
                >
                  <ArrowDown className="w-3.5 h-3.5" />
                  <span>↓ 回到最新</span>
                </button>
              )}
            </div>

            {/* Footer: Rule 5 Dual-Mode Toggle + Abort + Rule 4 Draft + Rule 7 Attach */}
            <div className="p-3 border-t border-slate-800/90 bg-slate-950/75 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAgentChatMode(agentId, 'SIDEBAND')}
                    className={`px-2.5 py-1 rounded-xl border transition cursor-pointer ${
                      bucket.mode === 'SIDEBAND'
                        ? 'bg-sky-500/25 border-sky-400 text-sky-100'
                        : 'bg-slate-900 border-slate-700 text-slate-400'
                    }`}
                  >
                    💬 旁路询问不打断
                  </button>
                  <button
                    type="button"
                    onClick={() => setAgentChatMode(agentId, 'DIRECTIVE')}
                    className={`px-2.5 py-1 rounded-xl border transition cursor-pointer ${
                      bucket.mode === 'DIRECTIVE'
                        ? 'bg-amber-500/25 border-amber-400 text-amber-100'
                        : 'bg-slate-900 border-slate-700 text-slate-400'
                    }`}
                  >
                    <Zap className="w-3 h-3 inline mr-1" />
                    ⚡ 下达新指令纠偏
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => void abortAgentExecution(agentId)}
                  className="px-2.5 py-1 rounded-xl bg-rose-500/20 hover:bg-rose-500/35 border border-rose-400/40 text-rose-200 flex items-center gap-1 cursor-pointer"
                >
                  <Square className="w-3 h-3" />
                  <span>⏹ 紧急中断</span>
                </button>
              </div>

              {pendingAttachments.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {pendingAttachments.map((att, idx) => (
                    <span
                      key={`${att.name}-${idx}`}
                      className="px-2 py-0.5 rounded-lg bg-purple-950/60 border border-purple-400/40 text-[11px] text-purple-200 flex items-center gap-1"
                    >
                      <span>{att.name}</span>
                      <button
                        type="button"
                        onClick={() => setPendingAttachments((prev) => prev.filter((_, i) => i !== idx))}
                        className="cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="flex items-end gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => ingestFiles(e.target.files)}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="p-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 cursor-pointer"
                  title="附加图片/文件自动存入驿站"
                >
                  <Paperclip className="w-4 h-4" />
                </button>
                <textarea
                  rows={2}
                  value={draft}
                  onChange={(e) => setDraft(agentId, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleSend();
                    }
                  }}
                  placeholder={
                    bucket.mode === 'SIDEBAND'
                      ? '旁路只读提问（0 写入任务断点，不打断当前工作）…'
                      : '输入纠偏指令（将在下一步边界原子注入并按需重规划）…'
                  }
                  className="flex-1 rounded-2xl bg-slate-900/90 border border-slate-700 px-3 py-2 text-xs text-slate-100 resize-none focus:outline-none focus:border-sky-400"
                />
                <button
                  type="button"
                  disabled={bucket.sending && !draft.trim()}
                  onClick={handleSend}
                  className="px-4 py-2.5 rounded-2xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>发送</span>
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
