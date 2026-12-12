/**
 * The SIDEBAND reply: either a plain conversation or, for an idle manager, one that
 * can actually act on the town.
 *
 * This block used to sit inline in `agents-chat.routes.ts`, which left that file over
 * the 800-line rail once the tool path was added. Moving it here also puts the two
 * halves of one decision next to each other: *whether* the turn may run tools, and
 * what the owner sees when it does.
 *
 * The streaming half is untouched — it is the path every reply has taken for months,
 * and a rewrite of it would be a regression risk with no feature behind it.
 */
import type { ChatMessage, ChatCompletionRequest, ChatCompletionResponse, ToolDefinition } from '@ai-town/model-router';
import { NoHealthyModelError } from '@ai-town/model-router';

import { canRunChatTools, parseToolArgs, runChatTools } from './chat-tools.js';

export interface SidebandReplyDeps {
  /**
   * The router, typed structurally rather than as `Record<string, unknown>`.
   *
   * `ChatCompletionRequest` requires `messages`, so a `Record<string, unknown>` input
   * signature would not accept the real router: the only way to write that was a cast,
   * and the cast is what let a missing field slip through unnoticed.
   */
  /**
   * The router itself.
   *
   * Typed with the package's own request/response types rather than a
   * structurally-built shape: a hand-written signature could not accept the real
   * router (mutable `messages`, `tools` as `ToolDefinition[]`), and the cast that
   * fixed it is what would hide a genuinely wrong field later.
   */
  readonly modelRouter: {
    chatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResponse>;
    chatCompletionStream(
      request: ChatCompletionRequest & {
        // Required by the router: a stream without a delta sink has nowhere to put
        // the text. Optional here would make the deps type unassignable.
        onDelta: (delta: { text?: string; reasoning?: string }) => void | Promise<void>;
      },
    ): Promise<{ text: string; usage: { totalTokens: number } }>;
  };
  readonly scrubber: { scrub(input: string): string };
  readonly publishStage: (text: string) => void;
  readonly publishDelta: (piece: string, reasoningChars: number) => void;
  readonly log: {
    warn(payload: Record<string, unknown>, msg: string): void;
    error(payload: Record<string, unknown>, msg: string): void;
  };
  /** Role-filtered tool surface; empty disables the acting path. */
  readonly chatTools?: readonly ToolDefinition[];
  readonly runChatTool?: (input: {
    agentId: string;
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<{ content: string }>;
}

export interface SidebandReplyInput {
  readonly agentId: string;
  readonly agentRow: Record<string, unknown>;
  readonly activeTaskId: string | null;
  /** The base request: model, routing tag and the three-part prompt. */
  readonly baseRequest: {
    modelId?: string;
    routingTag: string;
    messages: ChatMessage[];
    maxTokens: number;
    quotaContext: Record<string, unknown>;
  };
  /** The status snapshot, used only when both transports fail. */
  readonly fallbackSnapshotText: string;
}

export interface SidebandReplyResult {
  readonly replyText: string;
  readonly tokensUsed: number;
}

export async function produceSidebandReply(
  deps: SidebandReplyDeps,
  input: SidebandReplyInput,
): Promise<SidebandReplyResult> {
  const tools = deps.chatTools ?? [];
  const canUseTools = canRunChatTools({
    hasSurface: Boolean(deps.runChatTool),
    toolCount: tools.length,
    lifecycleState: String(input.agentRow['lifecycle_state']),
    activeTaskId: input.activeTaskId,
  });

  if (canUseTools && deps.runChatTool) {
    let tokensUsed = 0;
    /*
     * This branch used to be unguarded, and an upstream timeout escaped it as a 500.
     *
     * Measured on the live town: a SIDEBAND message from worker-1 returned 500 after
     * 60 528 ms with "The operation was aborted due to timeout", and no AGENT row was
     * written — the owner saw the question with no answer and no reason. The same reply
     * function already answers honestly on the other path; this one has to as well.
     */
    try {
      const ran = await runChatTools(
      {
        tools,
        runTool: (call) => deps.runChatTool!(call).then((r) => ({ content: r.content })),
        stage: deps.publishStage,
        callModel: async (modelInput) => {
          const res = await deps.modelRouter.chatCompletion({
            ...input.baseRequest,
            messages: [...modelInput.messages],
            maxTokens: modelInput.maxTokens,
            ...(modelInput.tools.length > 0
              ? { tools: modelInput.tools as unknown as ToolDefinition[] }
              : {}),
          });
          tokensUsed += res.usage.totalTokens;
          return {
            content: res.message.content,
            toolCalls: (res.message.tool_calls ?? []).map((call) => ({
              id: call.id,
              name: call.function.name,
              args: parseToolArgs(call.function.arguments),
            })),
          };
        },
      },
        { agentId: input.agentId, messages: input.baseRequest.messages },
      );
      const replyText = deps.scrubber.scrub(ran.reply);
      deps.publishDelta(replyText, 0);
      return { replyText, tokensUsed };
    } catch (toolPathErr) {
      const reason = toolPathErr instanceof Error ? toolPathErr.message : String(toolPathErr);
      deps.log.warn({ reason }, 'sideband tool path failed, falling back to a plain reply');
      deps.publishStage('工具通道不可用，回退普通回复');
      try {
        const plain = await deps.modelRouter.chatCompletion({ ...input.baseRequest });
        const replyText = deps.scrubber.scrub(plain.message.content ?? '');
        if (replyText.trim().length === 0) {
          return { replyText: '（模型返回了空回复。）', tokensUsed: plain.usage.totalTokens };
        }
        deps.publishDelta(replyText, 0);
        return { replyText, tokensUsed: plain.usage.totalTokens };
      } catch (err) {
        const detail = err instanceof NoHealthyModelError ? '当前没有可用的健康模型' : reason;
        deps.log.error({ reason: detail }, 'sideband tool path and fallback both failed');
        return {
          replyText: `[模型调用失败] ${detail}。这条不是智能体的回答——请检查「密匙算力库」里的端点与模型配置后重试。`,
          tokensUsed: 0,
        };
      }
    }
  }

  // ---- the conversation path, unchanged ----------------------------------
  deps.publishStage('旁路对话推理中');

  let replyText = input.fallbackSnapshotText;
  let tokensUsed = 0;
  let streamedText = '';
  let reasoningChars = 0;

  try {
    const streamed = await deps.modelRouter.chatCompletionStream({
      ...input.baseRequest,
      onDelta: (delta: { text?: string; reasoning?: string }) => {
        if (delta.reasoning) reasoningChars += delta.reasoning.length;
        if (!delta.text) return;
        const piece = deps.scrubber.scrub(delta.text);
        if (!piece) return;
        streamedText += piece;
        deps.publishDelta(piece, reasoningChars);
      },
    });
    /*
     * Trust the accumulated deltas, not `streamed.text`.
     *
     * The stream helper reports `.text` from its own buffer while the deltas arrive
     * through `onDelta`; when the two disagreed the reply was dropped and `replyText`
     * kept its initial value — the status snapshot. That is the "it only ever answers
     * with its status" symptom, and it survived the prompt rewrite because the reply
     * was thrown away after being billed.
     */
    if (streamedText.trim().length > 0) {
      replyText = streamedText;
    } else if (streamed.text.trim().length > 0) {
      replyText = deps.scrubber.scrub(streamed.text);
    }
    tokensUsed = streamed.usage.totalTokens;
    deps.log.warn(
      { streamedTextLen: streamedText.length, tokens: streamed.usage.totalTokens },
      'sidestream result',
    );
  } catch (streamErr) {
    // Streaming is the preferred transport, not a requirement.
    const streamReason = streamErr instanceof Error ? streamErr.message : String(streamErr);
    deps.publishStage('流式不可用，回退阻塞式推理');
    deps.log.warn({ streamReason }, 'sidestream failed, falling back');
    try {
      const llmRes = await deps.modelRouter.chatCompletion({ ...input.baseRequest });
      if (llmRes.message.content) {
        replyText = deps.scrubber.scrub(llmRes.message.content);
        deps.publishDelta(replyText, 0);
      }
      tokensUsed = llmRes.usage.totalTokens;
    } catch (err) {
      /*
       * Both transports failed. Saying so plainly beats substituting a
       * plausible-looking answer: a status line here is indistinguishable from "the
       * agent only ever answers with its status", the exact symptom this branch was
       * fixed to remove.
       */
      const reason = err instanceof Error ? err.message : String(err);
      deps.log.error({ reason }, 'sidestream+blocking both failed');
      const detail = err instanceof NoHealthyModelError ? '当前没有可用的健康模型' : reason;
      replyText = `[模型调用失败] ${detail}。这条不是智能体的回答——请检查「密匙算力库」里的端点与模型配置后重试。`;
    }
  }

  return { replyText, tokensUsed };
}
