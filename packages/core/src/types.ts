import type {
  SaveConversationResponse,
  ThreadMessage,
  AgentConfig as MessagingAgentConfig,
  AudioStreamConfig,
  PlatformContext,
  RenderableAction,
  RenderableResponse,
  RenderKind,
  StatusUpdate,
  TraceContext,
} from "@astropods/messaging";

// The wire type is the source of truth; re-export it so adapters get a single
// TraceContext shared with the messaging SDK rather than a parallel copy.
export type { TraceContext } from "@astropods/messaging";
// The wire status is the source of truth; re-export so adapters switch on one type.
export type {
  SaveConversationResponse,
  SaveConversationStatus,
  ThreadMessage,
} from "@astropods/messaging";

/** Lifecycle hooks called by an adapter as the agent streams a response. */
export interface StreamHooks {
  /** W3C trace context for the current assistant turn. */
  onTraceContext?(traceContext: TraceContext): void;
  onChunk(text: string): void;
  onStatusUpdate(status: StatusUpdate): void;
  onError(error: Error): void;
  onFinish(): void;
  /** Send the transcribed text of the user's audio input to update the placeholder. */
  onTranscript(text: string): void;
  /** Send a chunk of TTS audio back to the client. */
  onAudioChunk(data: Uint8Array): void;
  /** Signal end of the current audio response segment. */
  onAudioEnd(): void;
  /**
   * Attach a file the agent produced to the reply, rendered as a download chip.
   * The agent must first write the bytes into its files dir (AGENT_FILES_DIR),
   * then call this with the filename; the file is delivered on the END chunk.
   */
  onFile(file: OutgoingFile): void;
  /**
   * Report that a steered message joined the turn, before streaming any output of
   * the model call that received it, so the platform places it between the reply's parts.
   */
  onSteerDelivered?(messageId: string): void;
}

/** A user message sent to a running turn. */
export interface SteerInput {
  /** Platform id of the message; pass it back to {@link StreamHooks.onSteerDelivered}. */
  id: string;
  content: string;
}

/** Whether a steered message joined the running turn. */
export interface SteerResult {
  delivered: boolean;
  /** Why it did not, for example "finished". */
  reason?: string;
}

/** A file attached to the incoming message — the user's context for this turn.
 *  The bytes are staged on the agent's shared files volume. */
export interface AttachmentInput {
  /** Opaque files-API key. */
  key: string;
  /** Original filename. */
  name: string;
  /**
   * Absolute path to the file on the agent's shared files volume. Present only
   * when the message carried the storage key (i.e. the sidecar/proto supports
   * it); omitted otherwise, since the filename alone can't locate the on-disk
   * blob (`<key>.blob`). When absent, an agent should fall back to scanning its
   * files dir rather than guessing a path.
   */
  path?: string;
  /** MIME type, if known. */
  mimeType?: string;
  /** Size in bytes, if known. */
  size?: number;
}

/** An image the user attached, for the adapter to hand straight to the model. The
 *  bridge reads an image staged on the files volume into a `url` data URI. */
export interface ImageInput {
  /** Files-API key of the same upload, when the message carried one. */
  key?: string;
  /** Original filename, when known. */
  name: string;
  /** Data URI (`data:<mime>;base64,…`) or a fetchable image URL. */
  url: string;
  /** MIME type, if known. */
  mimeType?: string;
  /** Size in bytes, if known. */
  size?: number;
}

/** A file the agent hands back to the user (rendered as a download chip). The
 *  agent must have written the bytes into its files dir first; `name` is the
 *  filename there (also its files-API key). */
export interface OutgoingFile {
  name: string;
  mimeType?: string;
  size?: number;
}

/**
 * Input to {@link StreamOptions.render}. A friendlier shape than the wire
 * `Renderable`: pass the data schema and value as objects and the bridge
 * serializes them, generates a correlation `id`, and fills defaults.
 */
export interface RenderableInput {
  /** Correlation id. Auto-generated when omitted. */
  id?: string;
  /** Render strategy. Defaults to a declarative form. */
  kind?: RenderKind;
  /** Prompt / title text (markdown where the surface supports it). */
  message: string;
  /** JSON Schema describing the expected response. */
  dataSchema: object;
  /** Proposed / prefilled data for edit-in-place. */
  value?: unknown;
  /** Response actions offered. Defaults to submit + cancel. */
  allowedActions?: RenderableAction[];
  /** Open-vocabulary tag; "tool_permission" is recognized. */
  intent?: string;
}

/** One turn of an external conversation being copied in. */
export interface SavedMessageInput {
  role: "user" | "assistant";
  /** Original sender's display name. Set it when the copy has several speakers,
   *  or every turn renders as the owner's own. */
  author?: string;
  content: string;
  /** When the turn happened at the source. Defaults to now. */
  timestamp?: Date;
}

/** Input to {@link StreamOptions.saveConversation}. */
export interface SaveConversationInput {
  /** Astro user id that owns the copy. Defaults to this turn's `userId`. */
  userId?: string;
  /** Stable per source conversation and user, e.g. `slack:C123:1699.0001`. */
  idempotencyKey: string;
  title?: string;
  /** Shown with the copy, e.g. "#eng-support". */
  sourceLabel?: string;
  /** Deep link back to the source. */
  sourceUrl?: string;
  messages: SavedMessageInput[];
  /**
   * What to do when the copy already exists. Defaults to `SKIP`, which refreshes
   * a copy the user has not touched and leaves a diverged one alone. `APPEND`
   * adds these messages after whatever is there. `REPLACE` overwrites, throwing
   * away the user's own turns.
   */
  onConflict?: "SKIP" | "REPLACE" | "APPEND";
}

/** One turn of {@link StreamOptions.history}. */
export interface HistoryMessageInput {
  id: string;
  role: "user" | "assistant";
  /** Text only, without attachments. */
  content: string;
}

/** The turns before this message on the user's current branch. */
export interface HistoryInput {
  /** Oldest first. */
  messages: HistoryMessageInput[];
  /** False when older turns were left out to bound the size. */
  isComplete: boolean;
}

export type AgentConfig = MessagingAgentConfig & {
  /** Replaces stored memory with {@link StreamOptions.history}; required for chat editing. */
  supportsHistory?: boolean;
  /** Models a chat user can pick from, the first being the default. Two or more show a picker. */
  models?: string[];
  /** The adapter implements {@link AgentAdapter.steer}. */
  supportsSteering?: boolean;
};

/** Options for {@link StreamOptions.elicit}, the MCP-elicitation-shaped convenience. */
export interface ElicitOptions {
  value?: unknown;
  allowedActions?: RenderableAction[];
  intent?: string;
  id?: string;
}

/** Per-request context passed to the adapter's stream method. */
export interface StreamOptions {
  conversationId: string;
  userId: string;
  /**
   * The sender's name on the source platform, such as their full name in
   * Slack. Undefined when the platform supplied none. `userId` may be
   * the linked Astro user ID instead of a platform ID.
   */
  userName?: string;
  /**
   * Platform-specific context from the source event (channel/thread IDs,
   * workspace, event kind, raw platform user ID, etc.). Undefined when the
   * message did not originate from a platform adapter (e.g. playground or
   * direct gRPC). See `PlatformContext` in `@astropods/messaging` for the
   * full field set.
   */
  platformContext?: PlatformContext;
  /**
   * Files the user attached to this message — the immediate context for the
   * turn. The bytes are staged on the agent's shared files volume; read them at
   * each attachment's `path`. Empty/omitted when the message carried no files.
   */
  attachments?: AttachmentInput[];
  /**
   * Images the user attached to this message, delivered inline (bytes in each
   * image's `url` data URI) so the adapter can pass them to the model as visual
   * content in the same turn. Distinct from `attachments`, which are files
   * staged on the shared volume by path. Empty/omitted when the message carried
   * no images.
   */
  images?: ImageInput[];
  /**
   * Set when the earlier turns differ from what the agent last answered. Replace
   * what you store for `conversationId` with these turns, then handle the prompt.
   */
  history?: HistoryInput;
  /** The model the user picked in chat, one of `getConfig().models`. Undefined when none was picked. */
  model?: string;
  /**
   * Aborted when the user stops generation (a `StreamControl` STOP arrives for
   * this conversation, e.g. the chat "stop generating" button). Adapters should
   * forward it to the underlying model call so generation actually halts —
   * otherwise the model runs to completion and its full output is still recorded
   * in telemetry (and can resurface on reload).
   */
  signal?: AbortSignal;
  /**
   * Emit a blocking Renderable and resolve with the user's response: SUBMIT,
   * DECLINE, CANCEL, or (when allowed) RESPOND. A strict ask that reaches a
   * surface which cannot render it rejects with `UnsupportedRenderableError`.
   * Provided by the bridge on the text-message path; optional so non-bridge
   * callers may omit it. Audio surfaces do not render forms in v1.
   *
   * Await (or attach `.catch` to) the returned promise: it also rejects if the
   * turn is stopped, superseded, or the bridge shuts down before a response
   * arrives, so a fire-and-forget call risks an unhandled rejection.
   */
  render?(input: RenderableInput): Promise<RenderableResponse>;
  /**
   * MCP-elicitation-shaped convenience over {@link render}. When `allowedActions`
   * is omitted it defaults to the MCP triple: submit / decline / cancel.
   */
  elicit?(
    message: string,
    dataSchema: object,
    opts?: ElicitOptions
  ): Promise<RenderableResponse>;
  /**
   * Copy a conversation from somewhere else (a Slack thread, an email chain)
   * into a user's Astro chat history, and return the id it lands on.
   *
   * Saving again under the same `idempotencyKey` replaces the copy, so an agent
   * that re-reads its whole source and re-sends it propagates edits and
   * deletions. A copy the user deleted is never recreated, which is how they
   * stop an agent that saves on every source message.
   *
   * Await the status. A copy can be deleted, or the user can have replied in
   * it, and only the agent can decide what to do about either.
   */
  saveConversation?(
    input: SaveConversationInput
  ): Promise<SaveConversationResponse>;
  /**
   * Read the source thread this turn belongs to, hydrated from the platform so
   * edits and deletions are reflected. The prompt only carries the message that
   * triggered the turn; this is how an agent sees the rest of the conversation.
   */
  getThreadHistory?(maxMessages?: number): Promise<ThreadMessage[]>;
}

/**
 * Inbound feedback from the platform (thumbs up/down, free-form comment,
 * etc.). Passed to {@link AgentAdapter.onFeedback} when the user interacts
 * with a feedback affordance the adapter renders alongside an agent reply.
 *
 * `kind` is a string discriminator. The proto's
 * `PlatformFeedback.feedback` oneof is the source of truth. Current
 * values:
 *  - `"thumbs_up"`, `"thumbs_down"` — synthesized from
 *    `MessageReaction.ReactionType` (THUMBS_UP=1, THUMBS_DOWN=2).
 *  - `"reaction"` — `MessageReaction` with `CUSTOM_EMOJI`. `text` holds
 *    the emoji name.
 *  - `"text"` — `TextFeedback` (modal submission). `text` holds the
 *    user-typed body; `prompt` holds the modal's label.
 *  - `"button_click"`, `"prompt_selection"`, `"stream_control"`,
 *    `"message_edit"`, `"message_delete"` — proto oneof field names.
 *
 * Adapters should handle unknown kinds defensively (ignore or log) so
 * new proto variants don't break existing handlers.
 */
export interface FeedbackEvent {
  conversationId: string;
  /** Platform message ID the feedback is attached to. */
  responseId: string;
  /** Trace context for the referenced assistant response, when available. */
  traceContext?: TraceContext;
  kind: string;
  userId: string;
  userName: string;
  text?: string;
  prompt?: string;
}

/** Audio input delivered to an adapter for processing. */
export interface AudioInput {
  /** ReadableStream of raw audio bytes. */
  stream: ReadableStream<Uint8Array>;
  /** Encoding metadata from the audio session setup. */
  config: AudioStreamConfig;
  /** Mastra-compatible filetype string derived from config.encoding. */
  filetype: string;
}

/**
 * Framework-agnostic interface that any agent adapter must implement.
 * The messaging bridge calls these methods — adapters translate them
 * into the underlying agent framework's API.
 */
export interface AgentAdapter {
  /** Display name for the agent, used in logs and registration. */
  name: string;

  /** Stream a response for the given prompt, invoking hooks as the agent progresses. */
  stream(
    prompt: string,
    hooks: StreamHooks,
    options: StreamOptions
  ): Promise<void>;

  /**
   * Handle audio input — transcribe and respond.
   * Optional: adapters that don't support voice can omit this.
   */
  streamAudio?(
    audio: AudioInput,
    hooks: StreamHooks,
    options: StreamOptions
  ): Promise<void>;

  /** Return agent metadata for playground display (system prompt, tool list) and capabilities. */
  getConfig(): AgentConfig;

  /**
   * Receive inbound platform feedback (thumbs up/down, free-form comment,
   * button click, prompt selection, etc.). Optional — adapters that don't
   * persist feedback can omit this. May return `void` or a Promise; the
   * bridge does not await the result so callbacks should not block the
   * stream reader on slow IO.
   */
  onFeedback?(feedback: FeedbackEvent): void | Promise<void>;

  /**
   * Apply a Renderable response that arrived with no live in-process awaiter:
   * a checkpointed framework that yielded the turn, or recovery after a
   * restart. Optional; when absent, an orphaned response is logged and
   * dropped. The bridge does not await the result.
   */
  onResume?(
    conversationId: string,
    response: RenderableResponse
  ): void | Promise<void>;

  /**
   * Add a user message to the running turn before its next model call. Without it,
   * or when it reports undelivered, the platform runs the message as the next turn.
   * Set {@link AgentConfig.supportsSteering} when implemented.
   */
  steer?(conversationId: string, message: SteerInput): Promise<SteerResult>;
}

/** Options for the serve() entry point and MessagingBridge. */
export interface ServeOptions {
  /** gRPC server address. Defaults to process.env.GRPC_SERVER_ADDR || 'localhost:9090'. */
  serverAddress?: string;
}
