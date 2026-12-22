import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { ForgeAcpClient, terminate } from "./acp/client.js";
import { FactoryHookServer } from "./decide.js";
import { configureClaudeSessionEnvironment, claudeSessionLayout, type SessionTranscripts } from "./session-transcript.js";
import { loadLocalSkills } from "./local-skills.js";
import { forgeSpawnLimits } from "./factory-options.js";
import { forgeAgents } from "./tool-aliases.js";
import { reservedToolServer } from "./reserved-tools.js";
import { assistantError, compactBoundary } from "./message-extensions.js";
import type { AcpContentBlock, AcpPromptResult, AcpUpdate } from "./acp/types.js";
import { AbortError, ForgeProcessError } from "./errors.js";
import { createQueryEnvironment, newestSessionForCwd, type QueryEnvironment } from "./environment.js";
import { HookDispatcher, contexts, stopDecision } from "./hooks.js";
import { MessageAssembler, usageCost } from "./mapping/assembler.js";
import { toolIdentity } from "./mapping/tools.js";
import { readSessionSideUsage, readSubagentMessages } from "./mapping/subagents.js";
import { McpBackends } from "./mcp/backends.js";
import { McpBridge } from "./mcp/bridge.js";
import { normalizeOptions, warnModelIgnored, type NormalizedOptions } from "./options.js";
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
  private factoryHooks?: FactoryHookServer;
  private transcripts: SessionTranscripts;
  private runner?: Promise<void>;
  private initPromise?: Promise<SDKSystemMessage>;
  private inputQueue: SDKUserMessage[] = [];
  private inputDone = false;
  private promptResult?: AcpPromptResult;
  private promptError?: Error;
  private cost = 0;
  private budgetExceeded = false;
  private interrupted = false;
  private done = false;
  private failure?: Error;
  private closing = false;
  private cleanupPromise?: Promise<void>;
  private currentPrompt = "";
  private sessionStartContext?: string;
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
    this.transcripts = claudeSessionLayout(this.options, this.environment);
    configureClaudeSessionEnvironment(this.options, this.environment, this.transcripts);
    this.environment.config = {
      ...this.environment.config,
      ...(forgeAgents(this.options) ? { agents: forgeAgents(this.options) } : {}),
      ...(forgeSpawnLimits(this.options) ? { spawn: forgeSpawnLimits(this.options) } : {}),
    };
    // FactoryHookServer starts after MCP discovery has written its servers; give
    // it an atomic config writer so neither integration can erase the other.
    this.writeForgeConfig();
    const structured = new StructuredOutputCapture(this.options.outputFormat);
    this.structured = structured;
    const servers = { ...this.options.mcpServers };
    const skills = loadLocalSkills(this.options);
    this.localSkills = skills;
    const skillByName = new Map(skills.flatMap((skill) => [[skill.qualified, skill], [skill.name, skill]] as const));
    let handbackRecorder: ((message: string) => void) | undefined;
    let handbackSession = "";
    const reserved = reservedToolServer(this.options, {
      loadSkill: (name) => skillByName.get(name)?.text,
      handback: (message) => { handbackRecorder?.(message); },
    });
    if (reserved) servers[reserved.name] = reserved;
    if (structured.config) servers[structured.config.name] = structured.config;
    const backends = new McpBackends(servers);
    this.bridge = new McpBridge(this.options, this.environment, backends, ({ callId }) => this.preAuthorizedCalls.has(callId)
      ? { updatedInput: this.hookUpdatedInputs.get(callId) }
      : false);
    this.bridge.onResult = (_session, call, result, updatedInput, permissionDenied) => {
      if (updatedInput) this.updatedToolInputs.set(call, updatedInput);
      if (permissionDenied) this.permissionDeniedCalls.add(call);
    };
    this.bridge.onHandback = (agentId, message) => {
      this.handbacks.set(agentId, message);
      handbackSession = agentId;
      handbackRecorder = (value) => { if (value === message && handbackSession === agentId) this.handbacks.set(agentId, value); };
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
    this.interrupted = true;
    this.controller.abort(new AbortError());
    this.inputDone = true;
    this.poke();
    return undefined;
  }
  async setPermissionMode(mode: Parameters<Query["setPermissionMode"]>[0]): Promise<void> {
    this.options.permissionMode = mode;
    await this.ensureStarted();
    await this.client?.setMode(mode);
  }
  async setModel(model?: string): Promise<void> {
    warnModelIgnored(model !== undefined);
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
    return [{ value: "auto", displayName: "Auto", description: "Forge chooses the model", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }];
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
      this.factoryHooks = new FactoryHookServer(this.options, this.environment, this.permissionController.signal,
        () => this.client?.sessionId ? this.transcripts.path(this.client.sessionId) : "",
        (callId, input) => {
          this.preAuthorizedCalls.add(callId);
          this.hookUpdatedInputs.set(callId, input);
        },
        (callId, output) => { this.hookToolOutputs.set(callId, output); },
        () => { this.httpStopHandled = true; });
      await this.factoryHooks.start();
      // Forge interpolates these for its in-process alias transport too. Explicit
      // root values keep placeholders out of hook/bridge correlation headers.
      this.environment.env.FORGE_AGENT_PROFILE ??= "root";
      this.environment.env.FORGE_FROM ??= "";
      this.client = new ForgeAcpClient(this.options, this.environment, {
        update: (update) => this.onUpdate(update),
        permission: async (request) => {
          const decision = await gateAcpPermission(this.options, request, this.permissionController.signal);
          if (decision.allow && request.toolCall.toolCallId) this.preAuthorizedCalls.add(request.toolCall.toolCallId);
          if (!decision.allow) this.assembler.recordDenial(request.toolCall);
          if (decision.interrupt) this.client?.interrupt();
          return acpOutcome(decision, decision.remember === true && request.options.some((option) => option.optionId === "allow_always"));
        },
      });
      await this.client.initialize();
      const resume = this.options.resume ?? (this.options.continue ? newestSessionForCwd(this.environment.sessionDir, this.options.cwd) : undefined);
      if (resume && this.options.forkSession && !this.options.sessionId) throw new Error("options.forkSession with options.resume requires options.sessionId");
      if (this.options.sessionId && !resume && this.options.forkSession) throw new Error("options.forkSession requires options.resume");
      const targetSession = this.options.sessionId;
      if (targetSession) this.transcripts.prepare(targetSession, resume, this.options.forkSession === true);
      const sessionId = resume && !this.options.forkSession
        ? (await this.client.resumeSession(resume), targetSession ?? resume)
        : await this.client.newSession(targetSession, this.options.forkSession ? resume : undefined);
      if (targetSession && sessionId !== targetSession) throw new Error(`forge returned ${sessionId} instead of requested session ${targetSession}`);
      if (targetSession && !resume) this.transcripts.prepare(targetSession);
      this.assembler.setSession(sessionId);
      // The AGENT span exists before init is exposed: Factory resolves its trace URL
      // from that message, before the first model chunk arrives.
      this.telemetry.start("");
      this.telemetry.setSession(sessionId);
      this.telemetry.setModel("auto");
      const init = await this.initializationMessage();
      this.emit(init);
      // SessionStart is emitted by forge over HTTP (startup/resume/compact). The
      // local callback remains for non-tool SDK events only, so do not duplicate it here.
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
        this.telemetry.beginIteration();
        this.telemetry.setInput(this.currentPrompt);
        await this.runPrompt(next);
        this.telemetry.end();
        if (!channelActive(this.options) && this.inputDone && this.inputQueue.length === 0) break;
        if (channelActive(this.options) && (this.options as any)._forgeInputChannel?.ended) break;
      }
      await this.hooks.run("SessionEnd", this.hookInput("SessionEnd", { reason: "other" }) as HookInput);
    } catch (error) {
      if (this.interrupted) {
        this.emit(this.assembler.result({ stopReason: "cancelled", _meta: { forge: { status: "cancelled" } } }, Date.now(), 0, false));
        this.promptResult = { stopReason: "cancelled", _meta: { forge: { status: "cancelled" } } };
      } else this.failure = this.controller.signal.aborted ? new AbortError() : error instanceof Error ? error : new Error(String(error));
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
    const additions = [this.sessionStartContext, contexts(blocked).join("\n") || undefined, this.options.outputFormat ? STRUCTURED_OUTPUT_PROMPT : undefined].filter((value): value is string => !!value);
    this.sessionStartContext = undefined;
    const prompt = toAcpPrompt(input, additions.join("\n\n") || undefined);
    this.httpStopHandled = false;
    await this.awaitPrompt(this.client!.prompt(prompt));
    let rpcError: string | undefined;
    let stopHookActive = false;
    for (let stopAttempts = 0; stopAttempts < 32; stopAttempts++) {
      if (this.httpStopHandled) {
        this.httpStopHandled = false;
        break;
      }
      await this.drainUpdates();
      const stopped = await this.hooks!.run("Stop", this.hookInput("Stop", { stop_hook_active: stopHookActive }) as HookInput);
      const decision = stopDecision(stopped);
      if (decision.block) {
        this.promptResult = { stopReason: "end_turn", _meta: { forge: { status: "hook_stopped", terminal_reason: "hook_stopped", reason: decision.reason } } };
        break;
      }
      if (!decision.context) break;
      stopHookActive = true;
      this.assembler.beginContinuation();
      await this.awaitPrompt(this.client!.prompt([{ type: "text", text: `<hook>\n${decision.context}\n</hook>` }]));
    }
    const promptFailure = this.promptError as unknown;
    if (promptFailure) {
      const code = (promptFailure as { code?: number }).code;
      if (code === -32603 && this.client!.peer.process.exitCode === null) {
        rpcError = promptFailure instanceof Error ? promptFailure.message : String(promptFailure);
        this.emit(assistantError(this.client!.sessionId!, promptFailure));
        this.promptResult = { stopReason: "end_turn", _meta: { forge: { status: "error" } } };
      } else throw promptFailure;
    }
    if (this.controller.signal.aborted) throw new AbortError();
    await this.drainUpdates();
    await this.projectRootSideUsage();
    this.enforceBudget();
    // An Agent's terminal ACP update can precede its child's durable report. Let
    // the child reader finish before usage and the final result freeze.
    await this.waitForAgentResults();
    const resultMessage = this.assembler.result(this.promptResult!, promptStarted, Date.now() - promptStarted, this.budgetExceeded, this.structured.value, rpcError ? [rpcError] : undefined);
    let finalMessage = resultMessage;
    if (this.options.outputFormat && this.structured.value === undefined && resultMessage.type === "result" && resultMessage.subtype === "success") {
      const { result: _result, structured_output: _structured, ...rest } = resultMessage as any;
      finalMessage = { ...rest, subtype: "error_max_structured_output_retries", is_error: true, errors: [this.structured.error ?? "The model did not return valid structured output"] };
    }
    await this.drainUpdates();
    this.emit(finalMessage);
  }
  private async drainUpdates(): Promise<void> {
    while (this.processingUpdate || this.pendingUpdates.length) await delay(1);
  }
  private async awaitPrompt(pending: Promise<AcpPromptResult>): Promise<void> {
    const settled = await pending.then(
      (result) => ({ result, error: undefined }),
      (error: unknown) => ({ result: undefined, error }),
    );
    // Do not clear a previous prompt's result here. ACP can deliver the next
    // prompt's updates before this promise callback runs; settlement is local.
    this.promptResult = settled.result;
    this.promptError = settled.error instanceof Error ? settled.error : settled.error === undefined ? undefined : new Error(String(settled.error));
    this.poke();
    if (!this.promptResult && !this.promptError) {
      const client = this.client;
      if (client && client.peer.process.exitCode !== null) {
        throw new ForgeProcessError("forge exited mid-turn", client.peer.process.exitCode, client.peer.stderr);
      }
      throw new Error("forge returned neither a prompt result nor an error");
    }
  }
  private onUpdate(update: AcpUpdate): void {
    if (this.processingUpdate) {
      this.pendingUpdates.push(update);
      return;
    }
    this.processingUpdate = true;
    void this.processUpdate(update).catch((error) => {
      this.failure = error instanceof Error ? error : new Error(String(error));
      this.poke();
    }).finally(() => {
      this.processingUpdate = false;
      const next = this.pendingUpdates.shift();
      if (next) this.onUpdate(next);
    });
  }
  private processingUpdate = false;
  private readonly pendingUpdates: AcpUpdate[] = [];
  private async processUpdate(update: AcpUpdate): Promise<void> {
    const compact = compactBoundary(update, this.client?.sessionId ?? "");
    if (compact) {
      this.emit(compact);
      return;
    }
    this.telemetry.update(update);
    const meta = update._meta?.forge;
    const id = update.toolCallId ?? "";
    if (update.sessionUpdate === "tool_call" && id) {
      this.lastToolUpdates.set(id, { ...update, _meta: { ...update._meta, forge: { ...update._meta?.forge, tool: update._meta?.forge?.tool ? { ...update._meta.forge.tool, name: toolIdentity(update).name } : update._meta?.forge?.tool } } });
      this.toolStartedAt.set(id, Date.now());
      if (toolIdentity(update).name === "Agent") this.trackAgent(id);
    }
    const started = id ? this.lastToolUpdates.get(id) : undefined;
    const isTerminal = update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed");
    const result = isTerminal && (meta?.mcp || (started && toolIdentity(started).mcp))
      ? this.hookToolOutputs.has(id) ? this.hookToolOutputs.get(id) : this.bridge?.takeResult(this.client?.sessionId ?? "", id)
      : undefined;
    if (isTerminal && typeof result === "object" && result !== null && "isError" in result && result.isError && started && this.permissionDeniedCalls.has(id)) this.assembler.recordDenial(started);
    if (isTerminal && started && toolIdentity(started).name === "Agent") {
      this.completedAgentCalls.add(id);
      this.trackAgent(id, update);
    }
    if (update.sessionUpdate === "usage_update") {
      this.cost += usageCost(update);
      this.enforceBudget();
    }
    const updated = id && started ? this.bridge?.takeUpdatedInput(this.client?.sessionId ?? "", id) : undefined;
    if (updated && started) {
      this.updatedToolInputs.set(id, updated);
      if (started._meta?.forge?.mcp) started._meta.forge.mcp.arguments = updated;
      if (started._meta?.forge?.tool) started._meta.forge.tool.input = updated;
    }
    const corrections = updated ? this.assembler.updateToolInput(id, updated) : [];
    const messages = isTerminal && started && toolIdentity(started).name === "Agent"
      ? []
      : this.assembler.update(update, result);
    messages.unshift(...corrections);
    for (const message of messages) {
      this.telemetry.finish(message);
      this.emit(message);
    }
  }
  private enforceBudget(): void {
    if (this.options.maxBudgetUsd !== undefined && this.cost >= this.options.maxBudgetUsd && !this.budgetExceeded) {
      this.budgetExceeded = true;
      this.client?.interrupt();
    }
  }
  private async waitForAgentResults(): Promise<void> {
    while (this.agentPolls.size && !this.closing) {
      await Promise.allSettled([...this.agentPolls.values()]);
    }
  }
  private async projectRootSideUsage(): Promise<void> {
    const sessionId = this.client?.sessionId;
    if (!sessionId) return;
    const projected = await readSessionSideUsage(this.environment.sessionDir, sessionId, this.rootSideCursor, this.options.includePartialMessages);
    this.rootSideCursor = Math.max(this.rootSideCursor, projected.lastSeq);
    this.assembler.addExternalUsage(projected.usages);
    this.cost += projected.cost;
    for (const message of projected.messages) this.emit(message);
  }
  private trackAgent(callId: string, terminal?: AcpUpdate): void {
    if (this.agentPolls.has(callId)) return;
    const poll = (async () => {
      let final = false;
      let terminalSeen = terminal !== undefined;
      for (let attempt = 0; !final && !this.closing; attempt++) {
        const sessionId = this.client?.sessionId;
        if (!sessionId) return;
        const after = this.subagentCursors.get(callId) ?? 0;
        const projected = await readSubagentMessages(this.environment.sessionDir, sessionId, callId, after,
          (childSession, childCall) => this.bridge?.takeResult(childSession, childCall), this.options.includePartialMessages);
        this.subagentCursors.set(callId, projected.lastSeq);
        this.assembler.addExternalUsage(projected.usages);
        this.cost += projected.cost;
        this.enforceBudget();
        for (const message of projected.messages) this.emit(message);
        if (projected.agentId) this.agentIds.set(callId, projected.agentId);

        final = projected.result !== undefined;
        terminalSeen ||= this.completedAgentCalls.has(callId);
        if (final) {
          this.emit(this.assembler.agentToolResult(callId, this.agentResult(projected.result!)));
          break;
        }
        // A separate forge process may run for a long turn. Keep projecting its
        // usage while the parent waits, not only when the Agent result arrives.
        await delay(terminalSeen ? 10 : 50);
      }
      if (!final) {
        const sessionId = this.client?.sessionId;
        const projected = sessionId ? await readSubagentMessages(this.environment.sessionDir, sessionId, callId, this.subagentCursors.get(callId) ?? 0, undefined, this.options.includePartialMessages) : undefined;
        if (projected?.result) {
          this.assembler.addExternalUsage(projected.usages);
          this.cost += projected.cost;
          for (const message of projected.messages) this.emit(message);
          this.emit(this.assembler.agentToolResult(callId, this.agentResult(projected.result)));
        } else {
          const text = String(terminal?.rawOutput?.output ?? "");
          this.emit(this.assembler.agentToolResult(callId, { agentId: this.agentIds.get(callId) ?? callId, content: text }));
        }
      }
    })().catch((error) => {
      this.failure = error instanceof Error ? error : new Error(String(error));
      this.poke();
    }).finally(() => this.agentPolls.delete(callId));
    this.agentPolls.set(callId, poll);
  }
  private agentResult(result: { agentId: string; content: string }): { agentId: string; content: string } {
    return { ...result, content: this.handbacks.get(result.agentId) ?? result.content };
  }
  private findTool(id: string): { id: string; name: string; input: Record<string, unknown> } | undefined {
    const update = this.lastToolUpdates.get(id);
    if (!update) return undefined;
    const identity = toolIdentity(update);
    const updated = this.updatedToolInputs.get(id);
    return { id, name: identity.name, input: updated ?? identity.input };
  }
  private localSkills: ReturnType<typeof loadLocalSkills> = [];
  private readonly transcriptWrites = new Set<Promise<void>>();
  private readonly handbacks = new Map<string, string>();
  private readonly lastToolUpdates = new Map<string, AcpUpdate>();
  private readonly updatedToolInputs = new Map<string, Record<string, unknown>>();
  private readonly permissionDeniedCalls = new Set<string>();
  private readonly preAuthorizedCalls = new Set<string>();
  private readonly hookUpdatedInputs = new Map<string, Record<string, unknown>>();
  private readonly hookToolOutputs = new Map<string, unknown>();
  private httpStopHandled = false;
  private rootSideCursor = 0;
  private readonly subagentCursors = new Map<string, number>();
  private readonly agentPolls = new Map<string, Promise<void>>();
  private readonly completedAgentCalls = new Set<string>();
  private readonly agentIds = new Map<string, string>();
  private readonly toolStartedAt = new Map<string, number>();
  private async initializationMessage(): Promise<SDKSystemMessage> {
    if (!this.initPromise) this.initPromise = Promise.resolve().then(() => {
      if (!this.client?.sessionId) throw new Error("forge session is not initialized");
      return {
        type: "system", subtype: "init", session_id: this.client.sessionId, uuid: randomUUID(),
        cwd: this.options.cwd, model: "auto", tools: ["Bash", "Edit", "Read", "WebSearch", ...this.bridge!.backends.tools],
        mcp_servers: this.bridge!.backends.statuses.map((s) => ({ name: s.name, status: s.status })),
        permissionMode: this.options.permissionMode, apiKeySource: "none", claude_code_version: this.client.initializeResult?.agentInfo?.version ?? "unknown",
        slash_commands: [], output_style: "default", skills: this.localSkills.map((skill) => skill.qualified),
        plugins: (this.options.plugins ?? []).map((plugin) => ({ name: plugin.path.split("/").at(-1) ?? plugin.path, path: plugin.path })), capabilities: ["forge_acp_sdk_v1"],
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
    await Promise.allSettled([...this.agentPolls.values()]);
    await Promise.allSettled([...this.transcriptWrites]);
    await this.factoryHooks?.close();
    await bridge?.close();
    this.environment.cleanup();
  }
  private emit(message: SDKMessage): void {
    const writing = this.transcripts.append(message);
    if (writing) {
      this.transcriptWrites.add(writing);
      void writing.catch((error) => { this.failure = error instanceof Error ? error : new Error(String(error)); }).finally(() => this.transcriptWrites.delete(writing));
    }
    this.queue.push(message);
    this.poke();
  }
  private writeForgeConfig(): void {
    const path = `${this.environment.home}/config.json`;
    const previous = readFileSync(path, "utf8");
    const parsed = JSON.parse(previous) as Record<string, unknown>;
    Object.assign(parsed, this.environment.config);
    writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  }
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
