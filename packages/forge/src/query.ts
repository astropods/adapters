import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ForgeAcpClient, terminate } from "./acp/client.js";
import type { AcpContentBlock, AcpPromptResult, AcpUpdate } from "./acp/types.js";
import { AbortError, ForgeProcessError } from "./errors.js";
import { createQueryEnvironment, newestSessionForCwd, type QueryEnvironment } from "./environment.js";
import { HookDispatcher, preToolDecision } from "./hooks.js";
import { MessageAssembler, usageCost } from "./mapping/assembler.js";
import { toolIdentity } from "./mapping/tools.js";
import { readSubagentMessages } from "./mapping/subagents.js";
import { McpBackends } from "./mcp/backends.js";
import { McpBridge } from "./mcp/bridge.js";
import { normalizeOptions, type NormalizedOptions } from "./options.js";
import { acpOutcome, gateAcpPermission } from "./permissions.js";
import { StructuredOutputCapture, STRUCTURED_OUTPUT_PROMPT } from "./structured-output.js";
import { ForgeTelemetry } from "./telemetry.js";
import type { Options } from "./types/options.js";
import type {
  AccountInfo,
  HookInput,
  McpServerStatus,
  ModelInfo,
  Query,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKSystemMessage,
  SDKUserMessage,
} from "./types/sdk.js";

export function query(params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query {
  return new ForgeQuery(params.prompt, params.options);
}
export class ForgeQuery implements Query {
  private readonly options: NormalizedOptions;
  private readonly controller: AbortController;
  private readonly queue: SDKMessage[] = [];
  private readonly wake = new Set<() => void>();
  private readonly environment: QueryEnvironment;
  private readonly assembler: MessageAssembler;
  private readonly structured: StructuredOutputCapture;
  private readonly telemetry = new ForgeTelemetry();
  private readonly startedAt = Date.now();
  private readonly permissionController = new AbortController();
  private client?: ForgeAcpClient;
  private bridge?: McpBridge;
  private hooks?: HookDispatcher;
  private runner?: Promise<void>;
  private initPromise?: Promise<SDKSystemMessage>;
  private inputQueue: SDKUserMessage[] = [];
  private inputDone = false;
  private promptResult?: AcpPromptResult;
  private promptError?: Error;
  private cost = 0;
  private budgetExceeded = false;
  private done = false;
  private failure?: Error;
  private closing = false;
  private cleanupPromise?: Promise<void>;
  private currentPrompt = "";
  private externalStream?: AsyncIterator<SDKUserMessage>;
  private internalNextInput?: () => Promise<IteratorResult<SDKUserMessage, void>>;
  private streamedInputPromise?: Promise<void>;
  constructor(
    prompt: string | AsyncIterable<SDKUserMessage>,
    options: Options = {},
  ) {
    this.options = normalizeOptions(options);
    this.controller = options.abortController ?? new AbortController();
    this.environment = createQueryEnvironment(this.options);
    const structured = new StructuredOutputCapture(this.options.outputFormat);
    this.structured = structured;
    const servers = { ...this.options.mcpServers };
    if (structured.config) servers[structured.config.name] = structured.config;
    const backends = new McpBackends(servers);
    this.bridge = new McpBridge(this.options, this.environment, backends);
    this.bridge.onResult = (_session, call, result, updatedInput, permissionDenied) => {
      if (updatedInput) this.updatedToolInputs.set(call, updatedInput);
      if (permissionDenied) this.permissionDeniedCalls.add(call);
    };
    this.assembler = new MessageAssembler(this.options);
    const channel = (options as any)._forgeInputChannel as { next(): Promise<IteratorResult<SDKUserMessage, void>>; ended: boolean } | undefined;
    if (channel) {
      this.internalNextInput = () => channel.next();
      this.inputDone = false;
    }
    if (typeof prompt === "string") {
      this.inputQueue.push(userPrompt(prompt));
      this.inputDone = true;
    } else if (!this.internalNextInput) {
      this.externalStream = prompt[Symbol.asyncIterator]();
      void this.consumeExternalStream();
    }
    this.controller.signal.addEventListener("abort", () => {
      this.permissionController.abort(this.controller.signal.reason);
      this.client?.interrupt();
      void this.closeResources();
    }, { once: true });
  }
  [Symbol.asyncIterator](): AsyncGenerator<SDKMessage, void> { return this; }
  async next(): Promise<IteratorResult<SDKMessage, void>> {
    if (this.closing && !this.queue.length) {
      await this.cleanupPromise;
      return { done: true, value: undefined };
    }
    if (!this.runner) this.runner = this.run().catch((error) => { this.failure = error; this.done = true; this.poke(); });
    while (!this.queue.length) {
      if (this.done) {
        if (this.failure) throw this.failure;
        return { done: true, value: undefined };
      }
      await new Promise<void>((resolve) => { this.wake.add(resolve); });
      this.wake.clear();
    }
    return { done: false, value: this.queue.shift()! };
  }
  async return(): Promise<IteratorResult<SDKMessage, void>> {
    this.close();
    await Promise.race([this.runner?.catch(() => {}), this.cleanupPromise]);
    await this.cleanupPromise;
    return { done: true, value: undefined };
  }
  async throw(error?: unknown): Promise<IteratorResult<SDKMessage, void>> {
    this.failure = error instanceof Error ? error : new Error(String(error));
    this.close();
    throw this.failure;
  }
  async interrupt(): Promise<undefined> {
    this.client?.interrupt();
    return undefined;
  }
  async setPermissionMode(mode: Parameters<Query["setPermissionMode"]>[0]): Promise<void> {
    this.options.permissionMode = mode;
    await this.ensureStarted();
    await this.client?.setMode(mode);
  }
  async setModel(model?: string): Promise<void> {
    if (model) {
      await this.ensureStarted();
      await this.client?.setModel(model);
      this.options.model = model;
    }
  }
  async setMaxThinkingTokens(maxThinkingTokens: number | null): Promise<void> {
    await this.ensureStarted();
    this.options.maxThinkingTokens = maxThinkingTokens ?? undefined;
    const effort = maxThinkingTokens === null ? "auto" : maxThinkingTokens <= 0 ? "off" : maxThinkingTokens <= 2_000 ? "low" : maxThinkingTokens <= 8_000 ? "medium" : maxThinkingTokens <= 24_000 ? "high" : maxThinkingTokens <= 64_000 ? "xhigh" : "max";
    await this.client?.setEffort(effort);
  }
  async initializationResult(): Promise<SDKControlInitializeResponse> {
    const init = await this.initializationMessage();
    return { commands: [], agents: [], output_style: "default", available_output_styles: ["default"], models: await this.supportedModels(), account: await this.accountInfo(), ...({ system: init } as any) };
  }
  async supportedModels(): Promise<ModelInfo[]> {
    const current = this.options.model;
    return [{ value: current ?? "default", displayName: current ?? "Forge default", description: "The model configured for this forge session", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }];
  }
  async supportedCommands(): Promise<[]> { return []; }
  async mcpServerStatus(): Promise<McpServerStatus[]> {
    await this.ensureStarted();
    return this.bridge?.backends.statuses ?? [];
  }
  async accountInfo(): Promise<AccountInfo> {
    return { apiKeySource: "none", tokenSource: "forge", apiProvider: "gateway" };
  }
  rewindFiles(): Promise<never> { return Promise.reject(this.unsupported("rewindFiles")); }
  setMcpServers(): Promise<never> { return Promise.reject(this.unsupported("setMcpServers")); }
  reconnectMcpServer(): Promise<never> { return Promise.reject(this.unsupported("reconnectMcpServer")); }
  toggleMcpServer(): Promise<never> { return Promise.reject(this.unsupported("toggleMcpServer")); }
  async streamInput(stream: AsyncIterable<SDKUserMessage>): Promise<void> {
    if (this.streamedInputPromise) await this.streamedInputPromise;
    this.streamedInputPromise = (async () => {
      for await (const message of stream) {
        this.inputQueue.push(message);
        this.poke();
      }
      this.inputDone = true;
    })();
    await this.streamedInputPromise;
  }
  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
    await this.runner?.catch(() => {});
  }
  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.client?.interrupt();
    this.inputDone = true;
    this.inputQueue.length = 0;
    void this.closeResources().finally(() => {
      this.done = true;
      this.poke();
    });
  }
  private async ensureStarted(): Promise<void> {
    if (!this.runner) this.runner = this.run().catch((error) => { this.failure = error; this.done = true; this.poke(); });
    while (!this.client?.sessionId && !this.failure && !this.done) await delay(5);
    if (this.failure) throw this.failure;
  }
  private async run(): Promise<void> {
    try {
      this.hooks = new HookDispatcher(this.options, this.permissionController.signal);
      await this.bridge!.start();
      this.client = new ForgeAcpClient(this.options, this.environment, {
        update: (update) => this.onUpdate(update),
        permission: async (request) => {
          const decision = await gateAcpPermission(this.options, request, this.permissionController.signal);
          if (!decision.allow) this.assembler.recordDenial(request.toolCall);
          if (decision.interrupt) this.client?.interrupt();
          return acpOutcome(decision, decision.remember === true && request.options.some((option) => option.optionId === "allow_always"));
        },
        preToolUse: async (params) => {
          const output = await this.hooks!.run("PreToolUse", this.hookInput("PreToolUse", {
            tool_name: String(params.tool ?? "Bash"),
            tool_input: params.input ?? {},
            tool_use_id: String(params.toolCallId ?? ""),
          }) as HookInput, String(params.toolCallId ?? ""), String(params.tool ?? ""));
          return preToolDecision(output);
        },
      });
      await this.client.initialize();
      const resume = this.options.resume ?? (this.options.continue ? newestSessionForCwd(this.environment.sessionDir, this.options.cwd) : undefined);
      const sessionId = resume ? (await this.client.resumeSession(resume), resume) : await this.client.newSession();
      this.assembler.setSession(sessionId);
      this.telemetry.setSession(sessionId);
      const init = await this.initializationMessage();
      this.emit(init);
      await this.hooks.run("SessionStart", this.hookInput("SessionStart", { source: resume ? "resume" : "startup" }) as HookInput);
      this.telemetry.setModel(this.options.model ?? "default", this.options.forge.providerId);
      for (;;) {
        const next = await this.nextInput();
        if (!next) {
          if (this.closing) break;
          if (this.internalNextInput) {
            if ((this.options as any)._forgeInputChannel?.ended) break;
            continue;
          }
          break;
        }
        this.currentPrompt = promptText(next);
        this.telemetry.start(this.currentPrompt);
        await this.runPrompt(next);
        this.telemetry.end();
        if (!channelActive(this.options) && this.inputDone && this.inputQueue.length === 0) break;
        if (channelActive(this.options) && (this.options as any)._forgeInputChannel?.ended) break;
      }
      await this.hooks.run("SessionEnd", this.hookInput("SessionEnd", { reason: "other" }) as HookInput);
    } catch (error) {
      this.failure = this.controller.signal.aborted ? new AbortError() : error instanceof Error ? error : new Error(String(error));
      this.telemetry.end(this.failure);
    } finally {
      await this.closeResources();
      this.done = true;
      this.poke();
    }
  }
  private async runPrompt(input: SDKUserMessage): Promise<void> {
    const promptStarted = Date.now();
    this.promptResult = undefined;
    this.promptError = undefined;
    this.assembler.beginTurn();
    this.budgetExceeded = false;
    this.structured.beginTurn();
    const blocked = await this.hooks!.run("UserPromptSubmit", this.hookInput("UserPromptSubmit", { prompt: this.currentPrompt }) as HookInput);
    if (blocked.some((output) => !("async" in output) && (output.decision === "block" || output.continue === false))) {
      this.promptResult = { stopReason: "end_turn", _meta: { forge: { status: "error" } } };
      this.emit(this.assembler.result(this.promptResult, promptStarted, Date.now() - promptStarted, false, undefined, ["Prompt blocked by UserPromptSubmit hook"]));
      return;
    }
    const prompt = toAcpPrompt(input, this.options.outputFormat ? STRUCTURED_OUTPUT_PROMPT : undefined);
    const pending = this.client!.prompt(prompt);
    void pending.then((result) => { this.promptResult = result; this.poke(); }, (error) => { this.promptError = error; this.poke(); });
    while (!this.promptResult && !this.promptError) {
      const client = this.client;
      if (!client) throw new AbortError("The query was closed");
      if (client.peer.process.exitCode !== null) throw this.promptError ?? new ForgeProcessError("forge exited mid-turn", client.peer.process.exitCode, client.peer.stderr);
      await delay(5);
    }
    let rpcError: string | undefined;
    const promptFailure = this.promptError as unknown;
    if (promptFailure) {
      const code = (promptFailure as { code?: number }).code;
      if (code === -32603 && this.client!.peer.process.exitCode === null) {
        rpcError = promptFailure instanceof Error ? promptFailure.message : String(promptFailure);
        this.promptResult = { stopReason: "end_turn", _meta: { forge: { status: "error" } } };
      } else throw promptFailure;
    }
    if (this.controller.signal.aborted) throw new AbortError();
    const resultMessage = this.assembler.result(this.promptResult!, promptStarted, Date.now() - promptStarted, this.budgetExceeded, this.structured.value, rpcError ? [rpcError] : undefined);
    let finalMessage = resultMessage;
    if (this.options.outputFormat && this.structured.value === undefined && resultMessage.type === "result" && resultMessage.subtype === "success") {
      const { result: _result, structured_output: _structured, ...rest } = resultMessage as any;
      finalMessage = { ...rest, subtype: "error_max_structured_output_retries", is_error: true, errors: [this.structured.error ?? "The model did not return valid structured output"] };
    }
    this.emit(finalMessage);
    await this.hooks!.run("Stop", this.hookInput("Stop", { stop_hook_active: false }) as HookInput);
  }
  private onUpdate(update: AcpUpdate): void {
    this.telemetry.update(update);
    const meta = update._meta?.forge;
    const id = update.toolCallId ?? "";
    if (update.sessionUpdate === "tool_call" && id) {
      this.lastToolUpdates.set(id, update);
      if (toolIdentity(update).name === "Agent" && this.client?.sessionId) void this.emitSubagents(id);
    }
    const started = id ? this.lastToolUpdates.get(id) : undefined;
    const isTerminal = update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed");
    const result = isTerminal && (meta?.mcp || (started && toolIdentity(started).mcp))
      ? this.bridge?.takeResult(this.client?.sessionId ?? "", id)
      : undefined;
    if (isTerminal && result?.isError && started && this.permissionDeniedCalls.has(id)) this.assembler.recordDenial(started);
    if (isTerminal && started && toolIdentity(started).name === "Agent") void this.emitSubagents(id);
    if (update.sessionUpdate === "usage_update") {
      this.cost += usageCost(update);
      if (this.options.maxBudgetUsd !== undefined && this.cost >= this.options.maxBudgetUsd && !this.budgetExceeded) {
        this.budgetExceeded = true;
        this.client?.interrupt();
      }
    }
    const updated = id && started ? this.bridge?.takeUpdatedInput(this.client?.sessionId ?? "", id) : undefined;
    if (updated && started?._meta?.forge?.mcp) {
      this.updatedToolInputs.set(id, updated);
      started._meta.forge.mcp.arguments = updated;
    }
    const corrections = updated ? this.assembler.updateToolInput(id, updated) : [];
    const messages = this.assembler.update(update, result);
    messages.unshift(...corrections);
    for (const message of messages) {
      this.telemetry.finish(message);
      this.emit(message);
      if (message.type === "user" && message.message.role === "user") {
        const content = message.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block === "object" && block.type === "tool_result") {
              const tool = this.findTool(String(block.tool_use_id));
              if (tool) void this.hooks?.run("PostToolUse", this.hookInput("PostToolUse", { tool_name: tool.name, tool_input: tool.input, tool_use_id: tool.id, tool_response: message.tool_use_result }) as HookInput, tool.id, tool.name);
            }
          }
        }
      }
    }
  }
  private async emitSubagents(callId: string): Promise<void> {
    const sessionId = this.client?.sessionId;
    if (!sessionId) return;
    const after = this.subagentCursors.get(callId) ?? 0;
    const { messages, lastSeq } = await readSubagentMessages(this.environment.sessionDir, sessionId, callId, after, (childSession, childCall) => this.bridge?.takeResult(childSession, childCall));
    this.subagentCursors.set(callId, lastSeq);
    for (const message of messages) this.emit(message);
  }
  private findTool(id: string): { id: string; name: string; input: Record<string, unknown> } | undefined {
    const update = this.lastToolUpdates.get(id);
    if (!update) return undefined;
    const identity = toolIdentity(update);
    const updated = this.updatedToolInputs.get(id);
    return { id, name: identity.name, input: updated ?? identity.input };
  }
  private readonly lastToolUpdates = new Map<string, AcpUpdate>();
  private readonly updatedToolInputs = new Map<string, Record<string, unknown>>();
  private readonly permissionDeniedCalls = new Set<string>();
  private readonly subagentCursors = new Map<string, number>();
  private async initializationMessage(): Promise<SDKSystemMessage> {
    if (!this.initPromise) this.initPromise = Promise.resolve().then(() => {
      if (!this.client?.sessionId) throw new Error("forge session is not initialized");
      return {
        type: "system", subtype: "init", session_id: this.client.sessionId, uuid: randomUUID(),
        cwd: this.options.cwd, model: this.options.model ?? "default", tools: ["Bash", "Edit", "Read", "WebSearch", ...this.bridge!.backends.tools],
        mcp_servers: this.bridge!.backends.statuses.map((s) => ({ name: s.name, status: s.status })),
        permissionMode: this.options.permissionMode, apiKeySource: "none", claude_code_version: this.client.initializeResult?.agentInfo?.version ?? "unknown",
        slash_commands: [], output_style: "default", skills: [], plugins: [], capabilities: ["forge_acp_sdk_v1"],
      };
    });
    return this.initPromise;
  }
  private hookInput(event: HookInput["hook_event_name"], extra: Record<string, unknown>): Record<string, unknown> {
    return {
      hook_event_name: event,
      session_id: this.client?.sessionId ?? "",
      transcript_path: this.client?.sessionId ? this.environment.transcriptPath(this.client.sessionId) : "",
      cwd: this.options.cwd,
      permission_mode: this.options.permissionMode,
      ...extra,
    };
  }
  private async nextInput(): Promise<SDKUserMessage | undefined> {
    if (this.closing) return undefined;
    if (this.internalNextInput) {
      const next = await this.internalNextInput();
      return next.done ? undefined : next.value;
    }
    while (!this.inputQueue.length && !this.inputDone) await delay(5);
    return this.inputQueue.shift();
  }
  private async consumeExternalStream(): Promise<void> {
    try {
      if (!this.externalStream) return;
      for (;;) {
        const next = await this.externalStream.next();
        if (next.done) break;
        this.inputQueue.push(next.value);
      }
    } catch (error) { this.failure = error instanceof Error ? error : new Error(String(error)); }
    finally { this.inputDone = true; this.poke(); }
  }
  private closeResources(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.cleanupPromise = this.performCloseResources();
    return this.cleanupPromise;
  }
  private async pendingPrompt(): Promise<void> {
    while (!this.promptResult && !this.promptError) await delay(5);
  }
  private async performCloseResources(): Promise<void> {
    if (!this.client && !this.bridge) { this.environment.cleanup(); return; }
    const client = this.client;
    const bridge = this.bridge;
    client?.interrupt();
    const exited = client ? client.peer.exited : Promise.resolve({ code: 0, signal: null });
    await client?.shutdown();
    if (this.promptResult === undefined && this.promptError === undefined) {
      await Promise.race([this.pendingPrompt(), delay(250)]);
    }
    await Promise.race([exited, delay(5_000)]);
    if (client && client.process.exitCode === null && client.process.signalCode === null) {
      terminate(client.process, "SIGTERM");
      await Promise.race([exited, delay(1_000)]);
      if (client.process.exitCode === null && client.process.signalCode === null) terminate(client.process, "SIGKILL");
    }
    await bridge?.close();
    this.environment.cleanup();
  }
  private emit(message: SDKMessage): void { this.queue.push(message); this.poke(); }
  private poke(): void { for (const wake of this.wake) wake(); }
  private unsupported(method: string): Error { return new Error(`Query.${method} is not supported by @astropods/adapter-forge`); }
}
function channelActive(options: Options): boolean {
  return (options as any)._forgeInputChannel !== undefined;
}
function userPrompt(text: string): SDKUserMessage {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, uuid: randomUUID() };
}
function promptText(message: SDKUserMessage): string {
  const content = message.message.content;
  return typeof content === "string" ? content : content.map((block) => typeof block === "string" ? block : "text" in block ? block.text : "").join("");
}
function toAcpPrompt(message: SDKUserMessage, appended?: string): AcpContentBlock[] {
  const content = message.message.content;
  const blocks: AcpContentBlock[] = [];
  if (typeof content === "string") blocks.push({ type: "text", text: content });
  else for (const block of content) {
    if (typeof block === "string") blocks.push({ type: "text", text: block });
    else if (block.type === "text") blocks.push({ type: "text", text: block.text });
    else if (block.type === "image" && block.source.type === "base64") blocks.push({ type: "image", data: block.source.data, mimeType: block.source.media_type });
    else if (block.type === "image" && block.source.type === "url") blocks.push({ type: "resource_link", uri: block.source.url, mimeType: "image/*" });
  }
  if (appended) blocks.push({ type: "text", text: appended });
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}
