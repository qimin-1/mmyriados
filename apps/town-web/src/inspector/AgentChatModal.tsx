import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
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
import { archiveApi } from '../api/archive-api';
import { useTownStore } from '../store/townStore';
import type { AgentChatMessage, ApiModelRecord, ResidentHistoryPayload } from '../types/town';
import { AgentProgressTabs } from './AgentProgressTabs';
import { rolePromptKey } from './role-prompt-key';

export { rolePromptKey };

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

/** `depot://sha256:<hash>/<file>` as a URL the browser can fetch; null when unrecognised. */
function depotHref(uri: string | undefined, name: string): string | null {
  if (!uri) return null;
  const match = /^depot:\/\/sha256:([0-9a-f]{64})(?:\/(.*))?$/i.exec(uri);
  if (!match) return null;
  const file = match[2] && match[2].length > 0 ? match[2] : name;
  return `/api/depot/file/${match[1]!}/${encodeURIComponent(file)}`;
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

  const [tab, setTab] = useState<'chat' | 'prompt' | 'progress' | 'history'>('chat');
  const [copiedSeq, setCopiedSeq] = useState<number | null>(null);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<
    Array<{ name: string; mime: string; dataBase64: string }>
  >([]);
  const [promptText, setPromptText] = useState('');
  const [promptLoadedFor, setPromptLoadedFor] = useState<string | null>(null);
  /** Chat models the owner can pin this agent to; empty means "not loaded yet". */
  const [chatModels, setChatModels] = useState<ApiModelRecord[]>([]);
  /*
   * Task progress and the resident's own history read the archive endpoint the
   * roster already uses (`/api/archives/resident/:agentId`): activations, the
   * dossiers filed under this agent, and its recent tasks. Both tabs are loaded
   * lazily — opening a chat must not cost two extra queries.
   */
  const [progress, setProgress] = useState<ResidentHistoryPayload | null>(null);
  const [progressLoading, setProgressLoading] = useState(false);
  const [progressError, setProgressError] = useState<string | null>(null);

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
    setProgress(null);
    setProgressError(null);
  }, [agentId]);

  /*
   * Loads the two archive-backed tabs on first open.
   *
   * Both tabs read one payload, so the fetch is keyed on "one of them is
   * showing and nothing has been loaded for this agent yet" rather than on the
   * individual tab: switching progress ↔ history must not refetch.
   */
  useEffect(() => {
    if (tab !== 'progress' && tab !== 'history') return;
    if (!agentId || progressLoading || progress?.agentId === agentId) return;
    setProgressLoading(true);
    setProgressError(null);
    void archiveApi
      .getResidentHistory(agentId)
      .then((payload) => setProgress(payload))
      .catch((err: unknown) => {
        setProgressError(err instanceof Error ? err.message : '读取失败');
      })
      .finally(() => setProgressLoading(false));
  }, [tab, agentId, progressLoading, progress?.agentId]);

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
    // `message_seq` too: a retry replaces the row with the same count but a new id.
  }, [agentId, bucket?.loading, bucket?.messages.length, bucket?.messages.at(-1)?.message_seq, bucket?.streamingText]);

  // Load prompt template on prompt tab
  useEffect(() => {
    if (tab !== 'prompt' || !agent || promptLoadedFor === agent.agent_id) return;
    /*
     * The key is `role:MAYOR`: a colon and the role exactly as stored.
     *
     * This used to build `role.${role.toLowerCase()}` — a dot and a lowercase
     * name — which matches no row: the read 404'd and silently fell back to the
     * persona card, and every save wrote to a dead key the backend never reads.
     * The prompt tab looked functional and changed nothing.
     */
    const key = rolePromptKey(agent.role);
    void townApi
      .getPrompt(key)
      .then((res) => {
        // The response is `{ prompt: row }`; reading the row off the envelope is
        // what made the textarea render empty on every open.
        setPromptText(res.prompt.active_prompt_text);
        setPromptLoadedFor(agent.agent_id);
      })
      .catch(() => {
        setPromptText(agent.persona_card ?? '# 出厂默认角色准则');
        setPromptLoadedFor(agent.agent_id);
      });
  }, [tab, agent, promptLoadedFor]);

  // Chat models for the pin dropdown, loaded once when the prompt tab opens.
  useEffect(() => {
    if (tab !== 'prompt' || chatModels.length > 0) return;
    void townApi
      .getModels()
      .then((res) => {
        setChatModels(res.models.filter((m) => m.model_kind === 'CHAT' && m.enabled));
      })
      .catch(() => setChatModels([]));
  }, [tab, chatModels.length]);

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

  /**
   * Pasted files and screenshots.
   *
   * A drop and a file picker were handled; Ctrl+V was not, and a pasted screenshot is the
   * most common attachment there is. A clipboard image is frequently only in `items`
   * (with `kind === 'file'`) and absent from `files`, so both are read. When something was
   * pasted the default is suppressed — otherwise the browser would paste the filename as
   * text into the message as well.
   */
  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const fromFiles = Array.from(e.clipboardData.files ?? []);
    const fromItems = Array.from(e.clipboardData.items ?? [])
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    const pasted = fromFiles.length > 0 ? fromFiles : fromItems;
    if (pasted.length === 0) return;

    e.preventDefault();
    const transfer = new DataTransfer();
    for (const file of pasted) transfer.items.add(file);
    ingestFiles(transfer.files);
  };

  const handleSend = () => {
    const trimmed = draft.trim();
    if (!trimmed && pendingAttachments.length === 0) return;
    const attach = pendingAttachments;
    setPendingAttachments([]);
    autoFollowRef.current = true;
    setShowJumpLatest(false);
    void sendChatMessage(agentId, trimmed || '（附带文件）', attach);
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

  /**
   * Restores the role master prompt to its factory text.
   *
   * The backend route has existed all along (`POST /api/prompts/:key/reset`) and
   * the client method with it; nothing called either, so an over-tuned template
   * could only be repaired by hand in the database.
   */
  const handleResetPrompt = async () => {
    const key = rolePromptKey(agent.role);
    try {
      const res = await townApi.resetPrompt(key);
      setPromptText(res.prompt.active_prompt_text);
      addToast({ title: '已恢复出厂母版', message: key, level: 'info' });
    } catch (err) {
      addToast({
        title: '恢复失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  /** Pins this agent to one model, or clears the pin back to the routing pool. */
  const handlePinModel = async (modelId: string) => {
    try {
      await townApi.patchAgent(agent.agent_id, {
        preferred_model_id: modelId.length > 0 ? modelId : null,
      });
      addToast({
        title: modelId.length > 0 ? '已绑定模型' : '已回到默认路由池',
        message: modelId || 'routing_tag 决定',
        level: 'info',
      });
    } catch (err) {
      addToast({
        title: '绑定失败',
        message: err instanceof Error ? err.message : '失败',
        level: 'error',
      });
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 bg-slate-950/45 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
      /*
       * A click outside the card closes the conversation. The card stops the event itself, so a
       * drag that starts inside it — a file being dropped, text being selected — never closes it,
       * and a click on the backdrop still passes the drop through to `onDrop`.
       */
      onClick={() => setInspectorTarget(null)}
    >
      <div
        className="holo-glass rounded-3xl w-full max-w-3xl h-[84vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3 border-b border-slate-700/70 flex items-center justify-between gap-2">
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
              onClick={() => setTab('progress')}
              className={`px-2.5 py-1 rounded-xl text-xs cursor-pointer ${
                tab === 'progress' ? 'bg-sky-500/25 text-sky-100 border border-sky-400/40' : 'text-slate-400 hover:text-white'
              }`}
            >
              任务进度
            </button>
            <button
              type="button"
              onClick={() => setTab('history')}
              className={`px-2.5 py-1 rounded-xl text-xs cursor-pointer ${
                tab === 'history' ? 'bg-sky-500/25 text-sky-100 border border-sky-400/40' : 'text-slate-400 hover:text-white'
              }`}
            >
              个人履历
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
              <span className="font-mono">{rolePromptKey(agent.role)}</span>
            </div>
            <textarea
              value={promptText}
              onChange={(e) => setPromptText(e.target.value)}
              className="flex-1 rounded-2xl bg-slate-950/85 border border-slate-700 p-3 font-mono text-slate-100 holo-scroll resize-none"
            />
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={agent.preferred_model_id ?? ''}
                onChange={(e) => void handlePinModel(e.target.value)}
                className="px-2.5 py-2 rounded-xl bg-slate-950/85 border border-slate-700 text-slate-200 font-mono cursor-pointer"
              >
                <option value="">跟随默认路由池（{agent.routing_tag}）</option>
                {chatModels.map((model) => (
                  <option key={model.model_id} value={model.model_id}>
                    {model.model_name}
                  </option>
                ))}
              </select>
              <div className="ml-auto flex gap-2">
                <button
                  type="button"
                  onClick={() => void handleResetPrompt()}
                  className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 cursor-pointer"
                >
                  恢复出厂母版
                </button>
                <button
                  type="button"
                  onClick={() => void handleSavePrompt()}
                  className="px-4 py-2 rounded-xl bg-sky-500 hover:bg-sky-400 on-accent font-semibold cursor-pointer"
                >
                  保存并热更新
                </button>
              </div>
            </div>
          </div>
        ) : tab === 'progress' || tab === 'history' ? (
          <div className="flex-1 overflow-y-auto holo-scroll p-4 flex flex-col gap-3 text-xs">
            <AgentProgressTabs
              tab={tab}
              payload={progress}
              loading={progressLoading}
              error={progressError}
            />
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
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {msg.attachments_json.map((att, idx) => {
                              // Real preview, not `📦 name`: images inline, other files a download.
                              const href = depotHref(att.uri, att.name);
                              const key = `${msg.message_seq}-att-${idx}`;
                              const chip =
                                'rounded bg-slate-950/80 border border-slate-700 font-mono text-[10px]';
                              if (!href) {
                                return <span key={key} className={`px-2 py-0.5 text-slate-400 ${chip}`}>{att.name}</span>;
                              }
                              if (String(att.mime ?? '').startsWith('image/')) {
                                return (
                                  <a key={key} href={href} target="_blank" rel="noreferrer" title={att.name}>
                                    <img
                                      src={href}
                                      alt={att.name}
                                      className="h-20 w-20 object-cover rounded border border-slate-700 hover:border-cyan-400"
                                    />
                                  </a>
                                );
                              }
                              return (
                                <a
                                  key={key}
                                  href={href}
                                  target="_blank"
                                  rel="noreferrer"
                                  download={att.name}
                                  className={`px-2 py-0.5 text-purple-300 hover:border-cyan-400 ${chip}`}
                                >
                                  📎 {att.name}
                                </a>
                              );
                            })}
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
                  className="absolute bottom-3 right-4 px-3 py-1.5 rounded-full bg-cyan-500 on-accent font-semibold text-xs shadow-lg flex items-center gap-1 cursor-pointer"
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
                  onPaste={handlePaste}
                  /* Screenshots paste here; this is the composer, not the prompt box. */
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
                  className="px-4 py-2.5 rounded-2xl bg-sky-500 hover:bg-sky-400 on-accent font-semibold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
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
