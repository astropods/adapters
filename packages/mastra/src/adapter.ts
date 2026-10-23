import { RequestContext } from "@mastra/core/request-context";
import type { Agent } from "@mastra/core/agent";
import type {
  AgentConfig as MessagingAgentConfig,
  RenderableAction,
} from "@astropods/messaging";
import type {
  AgentAdapter,
  AgentConfig,
  AudioInput,
  HistoryInput,
  StreamHooks,
  StreamOptions,
} from "@astropods/adapter-core";
import type { TraceIds } from "@astropods/adapter-core";
import {
  UnsupportedRenderableError,
  createTraceparent,
  logger,
  newTraceIds,
  withActorContext,
  ANONYMOUS_ACTOR_KEY,
} from "@astropods/adapter-core";
import { attachmentNote } from "@astropods/adapter-core/files";

/** The object agent.stream()/approveToolCall()/resumeStream() all resolve to. */
type MastraStream = Awaited<ReturnType<Agent["stream"]>>;

/** Text-block-boundary state carried across pause/resume segments. */
interface BoundaryState {
  lastTextChar: string;
  forceNewBlock: boolean;
}

// Approve / deny a tool-permission ask. A permission has no form to fill, so
// declining is the escape rather than cancelling.
const APPROVAL_ACTIONS: RenderableAction[] = [
  "RENDERABLE_ACTION_SUBMIT",
  "RENDERABLE_ACTION_DECLINE",
];

// Submit the form, answer in your own words, or dismiss. Dismissing aborts the
// turn since Mastra has no way to decline a suspended tool.
const ELICIT_ACTIONS: RenderableAction[] = [
  "RENDERABLE_ACTION_SUBMIT",
  "RENDERABLE_ACTION_RESPOND",
  "RENDERABLE_ACTION_CANCEL",
];

/** Extract a human prompt from a tool's suspend payload, else a generic ask. */
function suspensionMessage(suspendPayload: unknown): string {
  if (suspendPayload && typeof suspendPayload === "object") {
    for (const key of ["message", "prompt", "reason", "question"]) {
      const v = (suspendPayload as Record<string, unknown>)[key];
      if (typeof v === "string" && v.trim()) return v;
    }
  }
  if (typeof suspendPayload === "string" && suspendPayload.trim()) {
    return suspendPayload;
  }
  return "The agent needs more information to continue.";
}

/** Mastra serializes a tool's resumeSchema as a JSON-Schema string. */
function parseResumeSchema(raw: string): object {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Plain-text `key: value` summary of a tool call's arguments, shown as the
 * permission subtext so the user sees what will run (e.g. which file). The
 * client renders the message as plain text, so no markdown here; the tool name
 * is carried separately as the Renderable's schema title.
 */
function argsSummary(args: unknown): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  return Object.entries(args as Record<string, unknown>)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n");
}

const PREVIOUS_TURN_WAIT_MS = 10_000;

const PRIVATE_EVENT_KINDS = new Set<string | undefined>([undefined, "", "EVENT_KIND_UNSPECIFIED", "EVENT_KIND_DM"]);

function settleWithin(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface MastraAdapterOptions {
  supportsFiles?: boolean;
  /** Rebuild the Mastra memory thread from `StreamOptions.history`. Defaults to true. */
  supportsHistory?: boolean;
  /** Models a chat user can pick from, the first being the default. Read the pick from `requestContext.get("model")`. */
  models?: string[];
}

/**
 * Adapts a Mastra Agent to the Astro messaging protocol.
 *
 * Translates Mastra's fullStream chunk types into the StreamHooks lifecycle
 * that the MessagingBridge expects. Mastra's native tool-approval and
 * tool-suspension pauses are bridged to the elicitation API: a paused stream
 * surfaces as a Renderable, and the user's response resumes it.
 */
export class MastraAdapter implements AgentAdapter {
  readonly name: string;
  private readonly supportsFiles: boolean;
  private readonly supportsHistory: boolean;
  private readonly models: string[] | undefined;
  // A stopped run outlives stream(): its tool keeps running, then Mastra saves to memory.
  private readonly inFlight = new Map<string, Promise<void>>();
  // Titles of threads deleted by a reset that failed before it recreated them.
  private readonly resetTitles = new Map<string, string>();

  constructor(private agent: Agent, options: MastraAdapterOptions = {}) {
    this.name = agent.name;
    this.supportsFiles = options.supportsFiles ?? false;
    this.supportsHistory = options.supportsHistory ?? true;
    this.models = options.models;
  }

  async stream(
    prompt: string,
    hooks: StreamHooks,
    options: StreamOptions
  ): Promise<void> {
    const id = options.conversationId;
    const previous = this.inFlight.get(id);
    const runs: Promise<unknown>[] = [];
    const turn = this.runTurn(prompt, hooks, options, previous, runs);
    const settled = turn
      .catch(() => {})
      .then(() => Promise.all(runs))
      .then(() => {});
    this.inFlight.set(id, settled);
    try {
      await turn;
    } finally {
      if (this.inFlight.get(id) === settled) this.inFlight.delete(id);
    }
  }

  private async runTurn(
    prompt: string,
    hooks: StreamHooks,
    options: StreamOptions,
    previous: Promise<void> | undefined,
    runs: Promise<unknown>[]
  ): Promise<void> {
    // Backfill the langfuse trace user_id only (Unauthorized bucket, not Unattributed).
    const traceUserId = options.userId || ANONYMOUS_ACTOR_KEY;

    // Minted here rather than read back off the stream: Mastra reports its
    // trace id only once `agent.stream()` has returned, by which point the
    // gateway call it describes may already be in flight. Supplying the pair
    // instead means Mastra's trace and every gateway call this turn makes
    // share one trace id, which is what lets a trace page join a billed figure
    // to its estimated one. Mastra's spans are not OTel-global, so
    // withActorHeaders has nothing else to read.
    const traceIds = newTraceIds();

    // Active for the whole turn, including every tool-approval/suspension
    // resume below: any of those can issue its own fresh gateway call, and
    // each needs the same actor attribution as the initial one. The AI
    // Gateway client that actually reads this (createOpenAI({ fetch:
    // withActorHeaders() }) in the scaffold template) picks it up through
    // withActorHeaders — see billed-vs-estimated-cost-spec.md, "Telling
    // gateway traffic apart, and merging it".
    return withActorContext({ actorKey: traceUserId, ...traceIds }, () =>
      this.runStream(prompt, hooks, options, traceUserId, previous, runs, traceIds)
    );
  }

  private async runStream(
    prompt: string,
    hooks: StreamHooks,
    options: StreamOptions,
    traceUserId: string,
    previous: Promise<void> | undefined,
    runs: Promise<unknown>[],
    traceIds: TraceIds
  ): Promise<void> {
    // When the message carried images, hand the model a single user message
    // whose content mixes the prompt text with image parts (bytes ride in each
    // image's data-URI `url`). Otherwise pass the plain prompt string so the
    // common text path is untouched.
    const images = options.images ?? [];
    const note = attachmentNote(options.attachments ?? [], images);
    const text = note ? (prompt ? `${prompt}\n\n${note}` : note) : prompt;
    const input =
      images.length > 0
        ? [
            {
              role: "user" as const,
              content: [
                ...(text ? [{ type: "text" as const, text }] : []),
                ...images.map((img) => ({
                  type: "image" as const,
                  image: img.url,
                  // Set mediaType explicitly; a missing one defaults to
                  // image/jpeg, which the model rejects for non-JPEG bytes.
                  mediaType:
                    img.mimeType ?? /^data:([^;,]+)[;,]/.exec(img.url)?.[1],
                })),
              ],
            },
          ]
        : text;

    const requestContext = this.requestContext(options);
    const resource = await this.memoryResource(options, requestContext);
    if (options.history && this.supportsHistory) {
      if (previous) await settleWithin(previous, PREVIOUS_TURN_WAIT_MS);
      await this.replaceThread(options.conversationId, resource, options.history, requestContext);
    }

    const stream = await this.agent.stream(input, {
      memory: {
        thread: options.conversationId,
        resource,
      },
      requestContext,
      tracingOptions: {
        metadata: {
          // Mastra exports metadata as mastra.metadata.<key>. The Astro
          // collector reads the trace user from mastra.metadata.userId, then
          // mastra.metadata.resourceId. In a channel the resource is the
          // conversation, so without userId the trace is filed under it.
          userId: traceUserId,
          "langfuse.user.id": traceUserId,
          "langfuse.session.id": options.conversationId,
        },
        // Same pair withActorContext carries, so this turn's Mastra trace and
        // the gateway calls it makes agree on a trace id.
        traceId: traceIds.traceId,
        parentSpanId: traceIds.spanId,
      },
      // Forward the stop signal so a "stop generating" actually aborts the model
      // call — Mastra force-closes the stream and the LLM request is cancelled,
      // so telemetry records only the partial rather than the full completion.
      abortSignal: options.signal,
    });
    const traceparent = createTraceparent({
      traceId: stream.traceId,
      spanId: stream.spanId,
    });
    if (traceparent) {
      hooks.onTraceContext?.({ traceparent });
    }

    // Track tool names by call ID so we can reference them when the call ends
    // (the end chunk only carries toolCallId, not toolName).
    const toolNames = new Map<string, string>();

    // Mastra brackets each Anthropic text block with `text-start`/`text-end`.
    // When a tool call splits one turn into two text blocks, the second block's
    // first delta often carries no leading whitespace, fusing with the last
    // char of the first block. State persists across pause/resume so a
    // resumed segment's first block also gets bridged from the prior tail.
    const boundary: BoundaryState = { lastTextChar: "", forceNewBlock: false };

    // A tool that needs approval or user input pauses the stream and hands back
    // a continuation to resume. Consume each segment until the turn ends.
    let segment: MastraStream | null = stream;
    while (segment) {
      // Resolves when Mastra's run ends, after its memory write.
      if (typeof segment.getFullOutput === "function") runs.push(segment.getFullOutput().catch(() => {}));
      // Every resumed segment opens what the reader perceives as a new block,
      // whether Mastra emits an explicit `text-start` first or not.
      boundary.forceNewBlock = boundary.lastTextChar !== "";
      segment = await this.consumeSegment(segment, hooks, options, toolNames, boundary);
    }
  }

  // Mastra rejects a thread used with a resource other than the one it was created with.
  private async memoryResource(options: StreamOptions, requestContext: RequestContext): Promise<string> {
    const memory = await this.agent.getMemory({ requestContext });
    const stored = memory ? await memory.getThreadById({ threadId: options.conversationId }) : null;
    if (stored?.resourceId) return stored.resourceId;
    return PRIVATE_EVENT_KINDS.has(options.platformContext?.eventKind) ? options.userId : options.conversationId;
  }

  /** Deleting the thread drops thread-scoped working memory and metadata, not resource-scoped. */
  private async replaceThread(
    threadId: string,
    resourceId: string,
    history: HistoryInput,
    requestContext: RequestContext
  ): Promise<void> {
    const memory = await this.agent.getMemory({ requestContext });
    if (!memory) return;
    await memory.settled();
    const existing = await memory.getThreadById({ threadId });
    const title = existing?.title ?? this.resetTitles.get(threadId);
    if (title) this.resetTitles.set(threadId, title);
    if (existing) await memory.deleteThread(threadId);
    await memory.createThread({ threadId, resourceId, title });
    this.resetTitles.delete(threadId);
    if (history.messages.length === 0) return;
    // Stamped before now so the turn about to run sorts after them.
    const start = Date.now() - history.messages.length;
    await memory.saveMessages({
      messages: history.messages.map((m, i) => ({
        id: m.id || memory.generateId(),
        role: m.role,
        createdAt: new Date(start + i),
        threadId,
        resourceId,
        type: "text",
        content: { format: 2, parts: [{ type: "text", text: m.content }], content: m.content },
      })),
    });
  }

  /**
   * Consume one stream segment. Returns the continuation stream when the agent
   * paused for a Renderable and the user resolved it, or null when the turn
   * ended (finished, aborted, or the user dismissed a suspension).
   */
  // Resolvers read the turn only from here: their signature carries no thread.
  // Mastra keeps none across a suspend, so a resumed run gets it again.
  private requestContext(options: StreamOptions): RequestContext {
    const entries: Array<[string, unknown]> = [
      ["threadId", options.conversationId],
      ["resourceId", options.userId],
    ];
    if (options.userName) entries.push(["userName", options.userName]);
    if (options.model) entries.push(["model", options.model]);
    return new RequestContext(entries);
  }

  private async consumeSegment(
    stream: MastraStream,
    hooks: StreamHooks,
    options: StreamOptions,
    toolNames: Map<string, string>,
    boundary: BoundaryState
  ): Promise<MastraStream | null> {
    const runId = stream.runId;
    let pause:
      | { kind: "approval" | "suspend"; toolCallId: string; toolName: string; args: unknown; resumeSchema: string; suspendPayload?: unknown }
      | null = null;

    let newTextBlock = boundary.forceNewBlock;
    boundary.forceNewBlock = false;

    for await (const chunk of stream.fullStream) {
      // Once stopped, drop any trailing chunks (including a Mastra abort/error
      // chunk) so we neither emit more text nor surface a spurious error.
      if (options.signal?.aborted) return null;
      // A pause closes the segment; ignore anything Mastra emits after it.
      if (pause) continue;
      switch (chunk.type) {
        case "text-start":
          newTextBlock = true;
          break;
        case "text-delta": {
          let t = chunk.payload.text;
          // A block boundary that splits a token like "$" + "500" gets a
          // space too. The trigger is whitespace, not letter class.
          if (
            newTextBlock &&
            boundary.lastTextChar &&
            !/\s/.test(boundary.lastTextChar) &&
            t.length > 0 &&
            !/^\s/.test(t)
          ) {
            t = " " + t;
          }
          if (t.length > 0) {
            newTextBlock = false;
            boundary.lastTextChar = t[t.length - 1];
          }
          hooks.onChunk(t);
          break;
        }

        case "reasoning-start":
          hooks.onStatusUpdate({ status: "THINKING" });
          break;

        case "reasoning-end":
          hooks.onStatusUpdate({ status: "GENERATING" });
          break;

        case "tool-call-input-streaming-start":
          toolNames.set(chunk.payload.toolCallId, chunk.payload.toolName);
          hooks.onStatusUpdate({
            status: "PROCESSING",
            customMessage: `Running ${chunk.payload.toolName}`,
          });
          break;

        case "tool-call-input-streaming-end": {
          const toolName = toolNames.get(chunk.payload.toolCallId) ?? "tool";
          toolNames.delete(chunk.payload.toolCallId);
          hooks.onStatusUpdate({
            status: "ANALYZING",
            customMessage: `Finished ${toolName}`,
          });
          break;
        }

        case "tool-call-approval":
          pause = { kind: "approval", ...chunk.payload };
          break;

        case "tool-call-suspended":
          pause = { kind: "suspend", ...chunk.payload };
          break;

        case "finish":
          hooks.onFinish();
          break;

        case "error":
          hooks.onError(
            chunk.payload.error instanceof Error
              ? chunk.payload.error
              : new Error(String(chunk.payload.error))
          );
          break;
      }
    }

    if (options.signal?.aborted || !pause) return null;
    return pause.kind === "approval"
      ? this.resolveApproval(runId, pause.toolCallId, pause.toolName, pause.args, hooks, options)
      : this.resolveSuspension(runId, pause.toolCallId, pause.resumeSchema, pause.suspendPayload, hooks, options);
  }

  /**
   * Bridge a tool-permission pause: render a permission Renderable and approve
   * or decline the tool call. Without a render surface, or when the surface
   * can't render, deny — declining lets the agent continue and explain.
   */
  private async resolveApproval(
    runId: string,
    toolCallId: string,
    toolName: string,
    args: unknown,
    hooks: StreamHooks,
    options: StreamOptions
  ): Promise<MastraStream | null> {
    const decline = () =>
      this.agent.declineToolCall({
        runId,
        toolCallId,
        abortSignal: options.signal,
        requestContext: this.requestContext(options),
      });
    if (!options.render) return decline();

    let response;
    try {
      response = await options.render({
        // The client renders intent "tool_permission" from schema.title (the
        // tool name, humanized as the heading) and the message (args subtext).
        message: argsSummary(args),
        dataSchema: { title: await this.resolveToolId(toolName) },
        value: args,
        allowedActions: APPROVAL_ACTIONS,
        intent: "tool_permission",
      });
    } catch (err) {
      if (err instanceof UnsupportedRenderableError) return decline();
      throw err;
    }

    return response.action === "RENDERABLE_ACTION_SUBMIT"
      ? this.agent.approveToolCall({
          runId,
          toolCallId,
          abortSignal: options.signal,
          requestContext: this.requestContext(options),
        })
      : decline();
  }

  /**
   * The tool's own `id` (e.g. "delete_file") rather than Mastra's registration
   * key (the JS property name, e.g. "deleteFileTool", which reads oddly).
   * listTools() is async in current Mastra; fall back to the key.
   */
  private async resolveToolId(toolName: string): Promise<string> {
    try {
      const tools = await this.agent.listTools?.();
      const tool = tools?.[toolName] as { id?: string } | undefined;
      if (tool?.id) return tool.id;
    } catch {
      // Fall back to the registration key.
    }
    return toolName;
  }

  /**
   * Bridge a tool-suspension pause: elicit the input described by the tool's
   * resumeSchema and resume the run with it. Dismissing (or no elicit surface)
   * aborts the turn — Mastra has no native way to decline a suspension, so we
   * end cleanly rather than tell the agent to continue.
   */
  private async resolveSuspension(
    runId: string,
    toolCallId: string,
    resumeSchema: string,
    suspendPayload: unknown,
    hooks: StreamHooks,
    options: StreamOptions
  ): Promise<MastraStream | null> {
    const abort = () => {
      hooks.onFinish();
      return null;
    };
    if (!options.elicit) return abort();

    let response;
    try {
      response = await options.elicit(
        suspensionMessage(suspendPayload),
        parseResumeSchema(resumeSchema),
        { allowedActions: ELICIT_ACTIONS }
      );
    } catch (err) {
      if (err instanceof UnsupportedRenderableError) return abort();
      throw err;
    }

    switch (response.action) {
      case "RENDERABLE_ACTION_SUBMIT": {
        const resumeData = response.contentJson ? JSON.parse(response.contentJson) : {};
        return this.agent.resumeStream(resumeData, {
          runId,
          toolCallId,
          abortSignal: options.signal,
          requestContext: this.requestContext(options),
        });
      }
      default:
        // RESPOND / CANCEL / DECLINE all end this turn. For RESPOND the surface
        // starts a fresh turn with the user's prose, so the adapter must not re-feed
        // it here — doing so would double the turn.
        return abort();
    }
  }

  async streamAudio(
    audio: AudioInput,
    hooks: StreamHooks,
    options: StreamOptions
  ): Promise<void> {
    // Active for the whole turn, including the STT and TTS legs below: both
    // are their own gateway-routed calls, same reasoning as stream()'s wrap.
    // The STT and TTS legs do not go through agent.stream(), so there is no
    // tracingOptions to hand the pair to; they still carry it on the gateway
    // request, and the text leg in between picks up its own through stream().
    const traceUserId = options.userId || ANONYMOUS_ACTOR_KEY;
    return withActorContext({ actorKey: traceUserId, ...newTraceIds() }, () =>
      this.runStreamAudio(audio, hooks, options)
    );
  }

  private async runStreamAudio(
    audio: AudioInput,
    hooks: StreamHooks,
    options: StreamOptions
  ): Promise<void> {
    const voice = this.agent.voice;
    if (!voice) {
      logger.error("[MastraAdapter] streamAudio called but agent has no voice provider");
      hooks.onError(new Error("Agent has no voice provider configured"));
      return;
    }

    logger.debug(`[MastraAdapter] streamAudio: encoding=${audio.config.encoding} filetype=${audio.filetype} conversation=${options.conversationId}`);

    // STT: transcribe audio to text
    hooks.onStatusUpdate({ status: "PROCESSING", customMessage: "Transcribing audio" });

    let transcript: string;
    try {
      logger.debug("[MastraAdapter] Calling voice.listen() for STT...");
      const result = await voice.listen(audio.stream, {
        filetype: audio.filetype,
      });
      transcript = typeof result === "string" ? result : String(result ?? "");
      logger.debug(`[MastraAdapter] STT result: "${transcript.substring(0, 100)}${transcript.length > 100 ? "..." : ""}"`);

      // Send transcript back to update the placeholder user message
      hooks.onTranscript(transcript);
    } catch (error) {
      logger.error({ err: error }, "[MastraAdapter] STT failed");
      hooks.onError(
        error instanceof Error ? error : new Error(String(error))
      );
      return;
    }

    if (!transcript.trim()) {
      logger.warn("[MastraAdapter] STT returned empty transcript");
      hooks.onError(new Error("Could not transcribe audio"));
      return;
    }

    // Generate a text response using the transcript as the prompt.
    // When TTS is available, intercept chunks to accumulate text and defer
    // onFinish until after TTS completes. Without TTS, pass hooks through directly.
    logger.debug(`[MastraAdapter] Generating response for transcript...`);

    const hasTTS = !!voice.speak;
    let accumulatedText = "";

    const streamHooks: StreamHooks = hasTTS
      ? {
          ...hooks,
          onChunk: (text: string) => {
            accumulatedText += text;
            hooks.onChunk(text);
          },
          onFinish: () => {
            // Deferred — will be called after TTS completes (or fails)
          },
        }
      : hooks;

    await this.stream(transcript, streamHooks, options);

    if (hasTTS) {
      try {
        hooks.onStatusUpdate({ status: "GENERATING", customMessage: "Generating audio" });

        const audioStream = await voice.speak!(accumulatedText);
        if (audioStream) {
          const reader = (audioStream as unknown as ReadableStream<Uint8Array>).getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            hooks.onAudioChunk(value);
          }
          hooks.onAudioEnd();
        }
      } catch (error) {
        // TTS is best-effort — the text response was already sent
        logger.warn({ err: error }, "[MastraAdapter] TTS failed (text response already sent)");
      }
      hooks.onFinish();
    }
  }

  getConfig(): AgentConfig {
    // getInstructions() is sync when instructions are static strings (the common case).
    // Dynamic instruction functions return a Promise and are skipped here since
    // getConfig() is called once at startup for playground display.
    const instructions = this.agent.getInstructions();
    let systemPrompt = "";
    if (typeof instructions === "string") {
      systemPrompt = instructions;
    } else if (Array.isArray(instructions)) {
      systemPrompt = instructions
        .map((i) => (typeof i === "string" ? i : ""))
        .filter(Boolean)
        .join("\n\n");
    }

    // listTools() is always async in @mastra/core >=1.63.0, so use the
    // synchronous raw-field snapshot instead. Dynamic (function-based) tools
    // are skipped here — getConfig() is a sync introspection call.
    const rawTools = (this.agent as unknown as { __getOverridableFields?(): { tools?: unknown } })
      .__getOverridableFields?.()?.tools;
    let toolConfigs: MessagingAgentConfig["tools"] = [];
    if (rawTools && typeof rawTools === "object" && typeof rawTools !== "function") {
      toolConfigs = Object.entries(rawTools as Record<string, unknown>).map(([name, tool]) => ({
        name,
        title: name,
        description:
          (tool as { description?: string }).description || "",
        type: "other",
      }));
    }

    return {
      systemPrompt,
      tools: toolConfigs,
      supportsFiles: this.supportsFiles,
      supportsHistory: this.supportsHistory,
      ...(this.models ? { models: this.models } : {}),
    };
  }
}
