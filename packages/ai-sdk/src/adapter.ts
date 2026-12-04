import * as ai from "ai";
import type { Agent, Experimental_Steering, ModelMessage, ToolSet } from "ai";
import type { AgentConfig as MessagingAgentConfig } from "@astropods/messaging";
import type {
  AgentAdapter,
  AgentConfig,
  SteerInput,
  SteerResult,
  StreamHooks,
  StreamOptions,
} from "@astropods/adapter-core";

import { attachmentNote } from "@astropods/adapter-core/files";
import { ConversationHistory } from "./history";

export interface AISDKAdapterOptions<CALL_OPTIONS = never> {
  name?: string;
  /** The AI SDK `Agent` interface exposes no `instructions` field, so accept them here for the playground. */
  instructions?: string;
  /**
   * Builds the agent's call options for each turn, for an agent declared with
   * `callOptionsSchema`. Its `prepareCall` receives them, which is how the
   * agent reads per-turn context such as `userName`.
   */
  callOptions?: (options: StreamOptions) => CALL_OPTIONS;
  /** Models a chat user can pick from, the first being the default. The pick arrives as `StreamOptions.model`. */
  models?: string[];
  /** Send each conversation's earlier turns to the model as `messages`. Defaults to `true`; `false` sends only `prompt`. */
  memory?: boolean;
  /** Declare that the agent reads attached files, which enables web chat uploads. Defaults to `false`. */
  supportsFiles?: boolean;
  /** Turns of history each conversation keeps. Defaults to 20. */
  maxTurns?: number;
  /** Serialized size a conversation's history may reach, in bytes. Defaults to 256 KiB, about 64K tokens. */
  maxHistoryBytes?: number;
  /** Conversations kept in process; the least recently used is forgotten first. Defaults to 200. */
  maxConversations?: number;
}

/** Steering arrived as experimental in ai 7; on older versions it is undefined. */
const createSteering = (ai as Record<string, unknown>).experimental_createSteering as
  | (() => Experimental_Steering)
  | undefined;

export class AISDKAdapter<TOOLS extends ToolSet = ToolSet, CALL_OPTIONS = never>
  implements AgentAdapter
{
  readonly name: string;
  private readonly instructions: string;
  private readonly supportsFiles: boolean;
  private readonly callOptions?: (options: StreamOptions) => CALL_OPTIONS;
  private readonly history: ConversationHistory | undefined;
  private readonly models: string[] | undefined;
  private readonly steering = new Map<string, SteeredRun>();

  constructor(
    private agent: Agent<CALL_OPTIONS, TOOLS, any>,
    options: AISDKAdapterOptions<CALL_OPTIONS> = {}
  ) {
    this.name = options.name ?? agent.id ?? "AI SDK Agent";
    this.instructions = options.instructions ?? "";
    this.supportsFiles = options.supportsFiles ?? false;
    this.callOptions = options.callOptions;
    this.models = options.models;
    const history = new ConversationHistory({
      maxTurns: options.maxTurns ?? 20,
      maxHistoryBytes: options.maxHistoryBytes ?? 256 * 1024,
      maxConversations: options.maxConversations ?? 200,
    });
    this.history = options.memory !== false && history.enabled ? history : undefined;
  }

  async stream(
    prompt: string,
    hooks: StreamHooks,
    options: StreamOptions
  ): Promise<void> {
    const conversationId = options.conversationId;
    const history = conversationId ? this.history : undefined;
    if (history && options.history) {
      history.replace(
        conversationId,
        options.history.messages.map(({ role, content }) => ({ role, content }) as ModelMessage)
      );
    }
    const images = options.images ?? [];
    const note = attachmentNote(options.attachments ?? [], images);
    const text = note ? (prompt ? `${prompt}\n\n${note}` : note) : prompt;
    const turn: ModelMessage =
      images.length === 0
        ? { role: "user", content: text }
        : {
            role: "user",
            content: [
              ...(text ? [{ type: "text" as const, text }] : []),
              ...images.map((img) => ({
                type: "image" as const,
                image: img.url,
                // Without a mediaType the model reads the bytes as image/jpeg.
                mediaType: img.mimeType ?? /^data:([^;,]+)[;,]/.exec(img.url)?.[1],
              })),
            ],
          };
    // One image's data URI can fill maxHistoryBytes, so history keeps only the names.
    const remembered: ModelMessage =
      images.length === 0
        ? turn
        : {
            role: "user",
            content: [text, `(Attached images: ${images.map((img) => img.name).join(", ")})`]
              .filter(Boolean)
              .join("\n\n"),
          };
    let failed = false;
    let aborted = false;

    const steering = conversationId ? createSteering?.() : undefined;
    const run: SteeredRun | undefined = steering
      ? { steering, streamed: new Set(), waiting: new Map(), ended: false }
      : undefined;
    if (run) this.steering.set(conversationId, run);

    try {
      const base = history
        ? { messages: [...history.messages(conversationId), turn], abortSignal: options.signal }
        : images.length > 0
          ? { messages: [turn], abortSignal: options.signal }
          : { prompt: text, abortSignal: options.signal };
      const input = steering ? { ...base, experimental_steering: steering } : base;
      // `options` is required or forbidden depending on CALL_OPTIONS, which a
      // generic class cannot narrow.
      const result = await this.agent.stream(
        (this.callOptions ? { ...input, options: this.callOptions(options) } : input) as Parameters<
          Agent<CALL_OPTIONS, TOOLS, any>["stream"]
        >[0]
      );
      // Rejects after an abort or an error, on paths that never await it.
      const turnMessages = responseMessages(result);
      turnMessages.catch(() => {});

      // tool-input-end carries only the call id; track id → name on -start.
      const toolNames = new Map<string, string>();

      for await (const part of result.fullStream) {
        switch (part.type) {
          case "text-delta":
            hooks.onChunk(part.text);
            break;

          case "steering-message":
            hooks.onSteerDelivered?.(part.id);
            if (run) streamedSteer(run, part.id);
            break;

          case "reasoning-start":
            hooks.onStatusUpdate({ status: "THINKING" });
            break;

          case "reasoning-end":
            hooks.onStatusUpdate({ status: "GENERATING" });
            break;

          case "tool-input-start":
            toolNames.set(part.id, part.toolName);
            hooks.onStatusUpdate({
              status: "PROCESSING",
              customMessage: `Running ${part.toolName}`,
            });
            break;

          case "tool-input-end": {
            const toolName = toolNames.get(part.id) ?? "tool";
            toolNames.delete(part.id);
            hooks.onStatusUpdate({
              status: "ANALYZING",
              customMessage: `Finished ${toolName}`,
            });
            break;
          }

          case "tool-error":
            hooks.onError(
              part.error instanceof Error
                ? part.error
                : new Error(String(part.error))
            );
            break;

          case "finish":
            hooks.onFinish();
            break;

          case "abort":
            aborted = true;
            break;

          case "error":
            failed = true;
            hooks.onError(
              part.error instanceof Error
                ? part.error
                : new Error(String(part.error))
            );
            break;
        }
      }

      if (!history) return;
      if (aborted || options.signal?.aborted) return;
      if (failed) {
        history.shrink(conversationId);
        return;
      }
      history.append(conversationId, [remembered, ...(await turnMessages)]);
    } catch (err) {
      if (history && !options.signal?.aborted) history.shrink(conversationId);
      throw err;
    } finally {
      if (run) {
        run.ended = true;
        if (this.steering.get(conversationId) === run) this.steering.delete(conversationId);
        for (const settle of run.waiting.values()) settle(false);
        run.waiting.clear();
      }
    }
  }

  async steer(conversationId: string, message: SteerInput): Promise<SteerResult> {
    const run = this.steering.get(conversationId);
    if (!run) return { delivered: false, reason: "no-run" };
    const outcome = await run.steering.steer(message.content, { id: message.id });
    if (outcome.type !== "delivered") return { delivered: false, reason: outcome.reason };
    // The SDK accepts a steer before its steering-message part streams; resolving then would report it ahead of the prior output.
    const streamed =
      run.streamed.delete(message.id) ||
      (!run.ended && (await new Promise<boolean>((settle) => run.waiting.set(message.id, settle))));
    // A run that ended first never showed the model this message.
    return streamed ? { delivered: true } : { delivered: false, reason: "finished" };
  }

  getConfig(): AgentConfig {
    // An Agent created without a `tools` option has `tools === undefined`,
    // so default to an empty set before enumerating.
    const tools = (this.agent.tools ?? {}) as Record<
      string,
      { description?: string; title?: string }
    >;

    const toolConfigs: MessagingAgentConfig["tools"] = Object.entries(tools).map(
      ([name, tool]) => ({
        name,
        title: tool.title ?? name,
        description: tool.description ?? "",
        type: "other",
      })
    );

    return {
      systemPrompt: this.instructions,
      tools: toolConfigs,
      // With memory off the agent keeps its own, which the adapter cannot reset.
      supportsHistory: this.history !== undefined,
      supportsFiles: this.supportsFiles,
      supportsSteering: createSteering !== undefined,
      ...(this.models ? { models: this.models } : {}),
    };
  }
}

/** A steered user message goes before the step that received it. ai 6 has `response.messages`, not `responseMessages`. */
async function responseMessages(result: object): Promise<ModelMessage[]> {
  if ("steps" in result) {
    const steps = (await (result as { steps: PromiseLike<SteppedResult[]> }).steps) ?? [];
    if (steps.some((step) => (step.experimental_steeringMessages?.length ?? 0) > 0)) {
      return steps.flatMap((step) => [...(step.experimental_steeringMessages ?? []), ...step.response.messages]);
    }
  }
  if ("responseMessages" in result) {
    return await (result as { responseMessages: PromiseLike<ModelMessage[]> }).responseMessages;
  }
  return (await (result as { response: PromiseLike<{ messages: ModelMessage[] }> }).response).messages;
}

interface SteeredRun {
  steering: Experimental_Steering;
  // Steers whose steering-message part streamed before steer() asked, and steer() calls waiting for theirs.
  streamed: Set<string>;
  waiting: Map<string, (streamed: boolean) => void>;
  ended: boolean;
}

function streamedSteer(run: SteeredRun, id: string): void {
  const settle = run.waiting.get(id);
  if (settle) {
    run.waiting.delete(id);
    settle(true);
  } else {
    run.streamed.add(id);
  }
}

interface SteppedResult {
  experimental_steeringMessages?: ModelMessage[];
  response: { messages: ModelMessage[] };
}
