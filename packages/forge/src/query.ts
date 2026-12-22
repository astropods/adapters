import { randomUUID } from "node:crypto";
import { logger } from "@astropods/adapter-core";
import type { DocumentBlockParam as DocumentBlock } from "@anthropic-ai/sdk/resources/messages/messages.js";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ForgeAcpClient, terminate } from "./acp/client.js";
import type { AcpContentBlock, AcpPermissionRequest, AcpPromptResult, AcpUpdate } from "./acp/types.js";
import { resolveForgeBinary } from "./binary.js";
import { CallRecords } from "./call-records.js";
import { Decisions, FORGE_HOOK_EVENTS } from "./decide.js";
import { createQueryEnvironment, type QueryEnvironment } from "./environment.js";
import { AbortError } from "./errors.js";
import { forgeSpawnLimits } from "./factory-options.js";
import { HookServer } from "./hook-server.js";
import { HookDispatcher, contexts, stopReason } from "./hooks.js";
import { loadLocalSkills, localSkill, type LocalSkill } from "./local-skills.js";
import { AgentWatcher, usageEvents } from "./mapping/agent-watcher.js";
import { MessageAssembler, usageCost } from "./mapping/assembler.js";
import { objectInput, toolRuleMatches } from "./mapping/tools.js";
import { EventTail, firstEvent, modelCall, sideCall, type ModelCall } from "./mapping/transcript.js";
import { McpBackends } from "./mcp/backends.js";
import { McpBridge } from "./mcp/bridge.js";
import { assistantError, compactBoundary } from "./message-extensions.js";
import { isPermissionMode, normalizeOptions, requireBypassConsent, warnModelIgnored, type NormalizedOptions } from "./options.js";
import { acpOutcome, gateAcpPermission } from "./permissions.js";
import { reservedToolServer } from "./reserved-tools.js";
import { newestSession, sessionTranscripts, type SessionPlan, type SessionTranscripts } from "./session-transcript.js";
import { STRUCTURED_OUTPUT_PROMPT, STRUCTURED_OUTPUT_SERVER, StructuredOutputCapture } from "./structured-output.js";
import { ForgeTelemetry } from "./telemetry.js";
import { ADAPTER_TOOL_SERVER, FORGE_BUILT_IN_TOOLS, ToolNames, forgeAgents, publicToolName } from "./tool-aliases.js";
import type { Options } from "./types/options.js";
import type { AccountInfo, HookInput, McpServerConfig, McpServerStatus, ModelInfo, Query, SDKControlInitializeResponse, SDKMessage, SDKSystemInitMessage, SDKUserMessage } from "./types/sdk.js";

const OWN_SERVERS = new Set<string>([ADAPTER_TOOL_SERVER, STRUCTURED_OUTPUT_SERVER]);

export function query(params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query {
  return new ForgeQuery(params.prompt, params.options);
}
/** One conversation: a forge process, the loopback servers it calls back to, and the messages they add up to. Nothing is started until it is read. */
export class ForgeQuery implements Query {
  private readonly options: NormalizedOptions;
  private readonly controller: AbortController;
  /** Ends every hook, permission callback and tool call still running when the query does. */
  private readonly work = new AbortController();
  private readonly names: ToolNames;
  private readonly calls = new CallRecords();
  private readonly skills: LocalSkill[];
  private readonly structured: StructuredOutputCapture;
  private readonly assembler: MessageAssembler;
  private readonly telemetry = new ForgeTelemetry();
  private readonly hooks: HookDispatcher;
  private readonly decisions: Decisions;
  private readonly bridge: McpBridge;
  private readonly hookServer: HookServer;
  private environment?: QueryEnvironment;
  private transcripts?: SessionTranscripts;
  private client?: ForgeAcpClient;
  private agents?: AgentWatcher;
  private side?: EventTail;
  private servers?: Promise<[Record<string, McpServerConfig>, { url: string }]>;
  private init?: SDKSystemInitMessage;

  private readonly output: SDKMessage[] = [];
  private readonly input: SDKUserMessage[] = [];
  private readonly waiting = new Set<() => void>();
  private inputDone = false;
  private runner?: Promise<void>;
  private updates: Promise<void> = Promise.resolve();
  private cleanup?: Promise<void>;
  private failure?: Error;
  private done = false;
  private closing = false;
  /** The turn forge is running, and whether something here has asked it to end. */
  private turn?: { interrupted: boolean; overBudget: boolean };
  private cost = 0;
  private compacting = false;

  constructor(prompt: string | AsyncIterable<SDKUserMessage>, options: Options = {}) {
    this.options = normalizeOptions(options);
    this.controller = options.abortController ?? new AbortController();
    this.names = new ToolNames(this.options);
    this.skills = loadLocalSkills(this.options);
    this.structured = new StructuredOutputCapture(this.options.outputFormat);
    this.assembler = new MessageAssembler(this.options);
    this.hooks = new HookDispatcher(this.options);
    const servers = { ...this.options.mcpServers };
    const hosted = reservedToolServer(this.options, { loadSkill: (name) => this.skills.find((skill) => skill.qualified === name || skill.name === name)?.text, skills: this.skills, forge: () => resolveForgeBinary(this.options) });
    if (hosted) servers[hosted.name] = hosted;
    if (this.structured.config) servers[this.structured.config.name] = this.structured.config;
    this.decisions = new Decisions(this.options, this.names, this.calls, this.hooks, {
      rootSession: () => this.client?.sessionId ?? "",
      transcriptPath: () => this.transcriptPath(),
      readOnly: (server, tool) => this.bridge.backends.get(server)?.tools.find((entry) => entry.name === tool)?.annotations?.readOnlyHint,
      agentOutput: async (session, call, text, input) => this.agents?.output(session, call, text, input),
      denied: (record) => this.assembler.deny(record),
      compacted: (tokens) => this.emit(compactBoundary(this.client?.sessionId ?? "", tokens)),
      owedAnswer: () => this.turn?.overBudget ? undefined : this.structured.reminder(),
      interrupt: () => { void this.interrupt(); },
    }, this.work.signal);
    this.hookServer = new HookServer((request, signal) => this.decisions.answer(request, signal));
    this.bridge = new McpBridge(new McpBackends(servers), {
      authorize: (call) => this.decisions.authorize(call),
      answered: ({ session, call, server, tool, args }, result) => {
        const name = publicToolName(server, tool);
        const record = this.calls.get(session, call);
        if (record?.tool.name === name) record.result = result;
        if (name === "SubagentHandback" && !result.isError) this.decisions.reports.set(session, String(args.message ?? ""));
      },
      hidden: (server, tool) => (this.options.disallowedTools ?? []).some((rule) => !rule.includes("(") && toolRuleMatches(this.names.rule(rule), publicToolName(server, tool), {}, "deny")),
    });
    if (typeof prompt === "string") {
      this.input.push(userPrompt(prompt));
      this.inputDone = true;
    } else void this.readInput(prompt).catch((error: unknown) => this.fail(error)).finally(() => { this.inputDone = true; this.wake(); });
    this.controller.signal.addEventListener("abort", this.onAbort, { once: true });
  }

  [Symbol.asyncIterator](): AsyncGenerator<SDKMessage, void> {
    if (!this.runner && !this.closing) this.telemetry.open();
    return this;
  }
  async next(): Promise<IteratorResult<SDKMessage, void>> {
    this.run();
    for (;;) {
      const message = this.output.shift();
      if (message) return { done: false, value: message };
      if (this.done) {
        const { failure } = this;
        this.failure = undefined;
        if (failure) throw failure;
        return { done: true, value: undefined };
      }
      await this.change();
    }
  }
  async return(): Promise<IteratorResult<SDKMessage, void>> {
    this.close();
    await this.runner;
    this.output.length = 0;
    this.failure = undefined;
    return { done: true, value: undefined };
  }
  async throw(error?: unknown): Promise<IteratorResult<SDKMessage, void>> {
    await this.return();
    throw error;
  }
  /** Ends the turn that is running. The conversation stays open for the next message, as in the SDK. */
  async interrupt(): Promise<undefined> {
    if (!this.turn) return undefined;
    this.turn.interrupted = true;
    this.client?.interrupt();
    return undefined;
  }
  async setPermissionMode(mode: Parameters<Query["setPermissionMode"]>[0]): Promise<void> {
    if (!isPermissionMode(mode)) throw new Error(`Unknown permissionMode: ${String(mode)}`);
    requireBypassConsent(mode, this.options);
    await this.started();
    await this.client!.setMode(mode);
    this.options.permissionMode = mode;
  }
  async setModel(model?: string): Promise<void> { warnModelIgnored(model !== undefined); }
  async setMaxThinkingTokens(maxThinkingTokens: number | null): Promise<void> {
    await this.started();
    this.options.maxThinkingTokens = maxThinkingTokens ?? undefined;
    const tokens = maxThinkingTokens;
    await this.client!.setEffort(tokens === null ? "auto" : tokens <= 0 ? "off" : tokens <= 2_000 ? "low" : tokens <= 8_000 ? "medium" : tokens <= 24_000 ? "high" : tokens <= 64_000 ? "xhigh" : "max");
  }
  async initializationResult(): Promise<SDKControlInitializeResponse> {
    await this.started();
    return { commands: [], agents: [], output_style: "default", available_output_styles: ["default"], models: await this.supportedModels(), account: await this.accountInfo() };
  }
  async supportedModels(): Promise<ModelInfo[]> {
    return [{ value: "auto", displayName: "Auto", description: "Forge chooses the model", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }];
  }
  async supportedCommands(): Promise<[]> { return []; }
  async mcpServerStatus(): Promise<McpServerStatus[]> {
    await this.started();
    return this.serverStatuses();
  }
  async accountInfo(): Promise<AccountInfo> { return { apiKeySource: "none", tokenSource: "forge", apiProvider: "gateway" }; }
  rewindFiles(): Promise<never> { return unsupported("rewindFiles"); }
  setMcpServers(): Promise<never> { return unsupported("setMcpServers"); }
  reconnectMcpServer(): Promise<never> { return unsupported("reconnectMcpServer"); }
  toggleMcpServer(): Promise<never> { return unsupported("toggleMcpServer"); }
  async streamInput(stream: AsyncIterable<SDKUserMessage>): Promise<void> { await this.readInput(stream); }
  async [Symbol.asyncDispose](): Promise<void> { await this.return(); }
  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.input.length = 0;
    this.inputDone = true;
    this.work.abort(new AbortError());
    const released = this.release();
    this.runner ??= released.finally(() => this.finish());
    this.wake();
  }

  private readonly onAbort = (): void => {
    if (this.done) return;
    this.failure ??= new AbortError();
    this.close();
  };
  private run(): void {
    if (this.runner) return;
    if (this.controller.signal.aborted) return this.onAbort();
    this.telemetry.begin("");
    this.runner = this.converse()
      .catch((error: unknown) => { if (!this.closing) this.fail(error); })
      .finally(async () => {
        this.telemetry.end(this.failure);
        await this.release();
        this.finish();
      });
  }
  private async converse(): Promise<void> {
    await this.start();
    for (;;) {
      const message = await this.nextInput();
      if (!message || this.closing) break;
      await this.converseOnce(message);
      this.telemetry.end();
      if (this.failure) throw this.failure;
    }
    if (!this.closing) await this.hooks.run("SessionEnd", this.hookInput("SessionEnd", { reason: "other" }), this.work.signal);
  }
  private async start(): Promise<void> {
    const environment = this.environment = createQueryEnvironment(this.options);
    const plan = this.plan(environment);
    const transcripts = this.transcripts = sessionTranscripts(this.options, environment, plan);
    this.servers = Promise.all([this.bridge.start(this.options.env ?? process.env), this.hookServer.start()]);
    const [mcpServers, hook] = await this.servers;
    const agents = forgeAgents(this.options, (name) => localSkill(this.options, name).text);
    const spawn = forgeSpawnLimits(this.options);
    environment.configure({ mcpServers, hooks: Object.fromEntries(FORGE_HOOK_EVENTS.map((event) => [event, [hook]])), ...(agents ? { agents } : {}), ...(spawn ? { spawn } : {}) });
    if (this.closing) throw new AbortError();
    this.client = new ForgeAcpClient(this.options, environment, {
      update: (update) => { this.updates = this.updates.then(() => this.onUpdate(update)).catch((error: unknown) => this.fail(error)); },
      permission: (request) => this.onPermission(request),
    });
    await this.client.initialize();
    const sessionId = plan.id;
    if (plan.resume) await this.client.resumeSession(sessionId);
    else await this.client.newSession(sessionId, plan.forkFrom);
    transcripts.opened();
    this.assembler.setSession(sessionId);
    this.telemetry.setSession(sessionId);
    await this.watch(sessionId, transcripts);
    this.init = this.initMessage(sessionId);
    this.emit(this.init);
    this.wake();
  }
  private plan(environment: QueryEnvironment): SessionPlan {
    const { sessionId, forkSession } = this.options;
    const resume = this.options.resume ?? (this.options.continue ? newestSession(this.options, environment) : undefined);
    if (forkSession && !resume) throw new Error("options.forkSession requires options.resume");
    if (sessionId && resume && !forkSession) throw new Error("options.sessionId with options.resume requires options.forkSession: a resumed session keeps its id");
    return resume && !forkSession ? { id: resume, resume: true } : { id: sessionId ?? randomUUID(), ...(resume ? { forkFrom: resume } : {}) };
  }
  /** Reads the session's own transcript from here on: what it held before was paid for by the run it came from. */
  private async watch(sessionId: string, transcripts: SessionTranscripts): Promise<void> {
    const path = join(transcripts.directory, `${sessionId}.jsonl`);
    const size = await stat(path).then((file) => file.size, () => 0);
    const tail = new EventTail(path);
    const past = size ? await tail.read() : [];
    this.side = tail;
    this.agents = new AgentWatcher({
      sessionDir: transcripts.directory, names: this.names, calls: this.calls, report: (session) => this.decisions.reports.get(session),
      includePartialMessages: this.options.includePartialMessages === true,
      emit: (message) => this.emit(message), spend: (calls) => calls.forEach((call) => this.spend(call)), fail: (error) => this.fail(error),
    });
    this.agents.start(sessionId, past.at(-1)?.ts ?? (await firstEvent(path).catch(() => undefined))?.ts ?? "");
  }

  private async converseOnce(message: SDKUserMessage): Promise<void> {
    const startedAt = Date.now();
    const turn = this.turn = { interrupted: false, overBudget: false };
    this.assembler.beginTurn();
    this.structured.beginTurn();
    const text = promptText(message);
    this.telemetry.begin(text);
    const outputs = await this.hooks.run("UserPromptSubmit", this.hookInput("UserPromptSubmit", { prompt: text }), this.work.signal);
    if (this.closing) return;
    const blocked = stopReason(outputs) ?? (outputs.find((output) => !("async" in output) && output.decision === "block") as { reason?: string } | undefined);
    if (blocked !== undefined) {
      const reason = typeof blocked === "string" ? blocked : blocked.reason ?? "a UserPromptSubmit hook blocked it";
      return this.emit(this.assembler.result({ prompt: { stopReason: "end_turn", _meta: { forge: { status: "error", terminal_reason: "hook_stopped" } } }, startedAt, apiMs: 0, errors: [`The prompt was not sent: ${reason}`] }));
    }
    this.transcripts?.append({ ...message, uuid: message.uuid ?? randomUUID(), session_id: this.client!.sessionId! });
    const additions = [...contexts(outputs), ...(this.options.outputFormat ? [STRUCTURED_OUTPUT_PROMPT] : [])].join("\n\n");
    let prompt: AcpPromptResult = { stopReason: "cancelled", _meta: { forge: { status: "cancelled" } } };
    let apiError: Error | undefined;
    if (!turn.interrupted) {
      try { prompt = await this.client!.prompt(acpPrompt(message, additions)); }
      catch (error) {
        // Forge answers a turn that failed, or a prompt it cannot take, and stays usable. Anything else means it is gone.
        const code = (error as { code?: number }).code;
        if ((code !== -32603 && code !== -32602) || this.client!.process.exitCode !== null) throw error;
        apiError = error as Error;
        prompt = { stopReason: "end_turn", _meta: { forge: { status: "error" } } };
      }
    }
    await this.updates;
    await this.agents?.scan();
    await this.readSide();
    if (this.closing) return;
    this.turn = undefined;
    for (const left of this.assembler.settle()) this.emit(left);
    if (apiError) this.emit(assistantError(this.client!.sessionId!, apiError));
    const stopped = prompt._meta?.forge?.terminal_reason === "hook_stopped" || prompt._meta?.forge?.status === "hook_stopped";
    this.emit(this.assembler.result({
      prompt, startedAt, apiMs: Date.now() - startedAt, budgetExceeded: turn.overBudget, structuredOutput: this.structured.value,
      ...(stopped ? {} : { unanswered: this.structured.missing }),
      ...(apiError ? { errors: [apiError.message] } : {}),
    }));
  }

  private async onUpdate(update: AcpUpdate): Promise<void> {
    const session = this.client?.sessionId ?? "";
    const call = update.toolCallId;
    this.name(update, session);
    this.telemetry.update(update);
    const ended = update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed");
    const name = update._meta?.forge?.tool?.name;
    if (call && update.sessionUpdate === "tool_call" && (name === "Agent" || name === "AgentMessage")) this.agents?.began(call);
    const record = call && ended ? this.calls.last(session, call, "message") : undefined;
    if (call && ended) {
      this.agents?.finished(call);
      if (record?.agent) {
        await this.agents?.scan();
        this.agents?.claim(record.agent.agentId);
      }
      await this.readSide();
    }
    if (update.sessionUpdate === "usage_update") this.charge(usageCost(update));
    for (const message of this.assembler.update(update, record)) this.emit(message);
  }
  /** Gives an update the SDK's names, inputs and ids, so nothing after this has to know forge's. */
  private name(update: AcpUpdate, session: string): void {
    const forge = update._meta?.forge;
    if (forge?.tool) {
      const { name, input } = this.names.resolve(forge.tool.name, objectInput(forge.tool.input), forge.mcp);
      forge.tool = { name, input };
    }
    if (update.toolCallId) update.toolCallId = this.calls.publicId(session, update.toolCallId);
  }
  private async onPermission(request: AcpPermissionRequest): Promise<Record<string, unknown>> {
    const session = this.client?.sessionId ?? "";
    this.name(request.toolCall, session);
    const decision = await gateAcpPermission(this.options, request, this.work.signal);
    if (decision.interrupt) void this.interrupt();
    return acpOutcome(decision, decision.remember === true && request.options.some((option) => option.optionId === "allow_always"));
  }
  /** Model calls forge made beside the root's replies. They reach the session's transcript and no ACP message. */
  private async readSide(): Promise<void> {
    for (const event of await this.side?.read() ?? []) {
      // A compaction asks for its summary in the conversation's own transcript.
      if (event.type === "user_msg") this.compacting = event.payload?.from === "forge:compact" && event.payload?.mode !== "steering";
      const call = sideCall(event) ?? (event.type === "model_msg" && this.compacting ? modelCall(event) : undefined);
      if (!call) continue;
      if (event.type === "model_msg") this.compacting = false;
      this.spend(call);
      if (this.options.includePartialMessages) for (const partial of usageEvents(call)) this.emit({ type: "stream_event", event: partial, parent_tool_use_id: null, uuid: randomUUID(), session_id: this.client?.sessionId ?? "" });
    }
  }
  private spend(call: ModelCall): void {
    this.assembler.spend(call);
    this.charge(call.usage.cost ?? 0);
  }
  private charge(cost: number): void {
    this.cost += cost;
    const { maxBudgetUsd } = this.options;
    if (maxBudgetUsd === undefined || this.cost < maxBudgetUsd || !this.turn || this.turn.overBudget) return;
    this.turn.overBudget = true;
    this.client?.interrupt();
  }

  private initMessage(sessionId: string): SDKSystemInitMessage {
    const { tools } = this.options;
    const aliased = new Set(Object.keys(this.names.aliases));
    const builtIn = FORGE_BUILT_IN_TOOLS.filter((name) => !aliased.has(name) && (!Array.isArray(tools) || tools.includes(name)));
    return {
      type: "system", subtype: "init", session_id: sessionId, uuid: randomUUID(), cwd: this.options.cwd, model: "auto",
      tools: [...builtIn, ...this.bridge.backends.tools], mcp_servers: this.serverStatuses().map(({ name, status }) => ({ name, status })),
      permissionMode: this.options.permissionMode, apiKeySource: "none", claude_code_version: this.client?.initializeResult?.agentInfo?.version ?? "unknown",
      slash_commands: [], output_style: "default", skills: this.skills.map((skill) => skill.qualified),
      plugins: (this.options.plugins ?? []).map((plugin) => ({ name: plugin.path.split("/").at(-1) ?? plugin.path, path: plugin.path })), capabilities: ["forge_acp_sdk_v1"],
    };
  }
  private serverStatuses(): McpServerStatus[] { return this.bridge.backends.statuses.filter(({ name }) => !OWN_SERVERS.has(name)); }
  private transcriptPath(): string { return this.transcripts?.path ?? ""; }
  private hookInput(event: HookInput["hook_event_name"], extra: Record<string, unknown>): HookInput {
    return { hook_event_name: event, session_id: this.client?.sessionId ?? "", transcript_path: this.transcriptPath(), cwd: this.options.cwd, permission_mode: this.options.permissionMode, ...extra } as unknown as HookInput;
  }

  private async readInput(stream: AsyncIterable<SDKUserMessage>): Promise<void> {
    for await (const message of stream) {
      if (this.closing) return;
      this.input.push(message);
      this.wake();
    }
  }
  private async nextInput(): Promise<SDKUserMessage | undefined> {
    while (!this.input.length && !this.inputDone && !this.failure) await this.change();
    return this.failure ? undefined : this.input.shift();
  }
  private async started(): Promise<void> {
    this.run();
    while (!this.init && !this.failure && !this.done) await this.change();
    if (this.failure) throw this.failure;
    if (!this.init) throw new Error("The query is closed");
  }
  private emit(message: SDKMessage): void {
    this.transcripts?.append(message);
    this.telemetry.finish(message);
    this.output.push(message);
    this.wake();
  }
  private fail(error: unknown): void {
    this.failure ??= error instanceof Error ? error : new Error(String(error));
    this.client?.interrupt();
    this.wake();
  }
  private finish(): void {
    this.done = true;
    this.controller.signal.removeEventListener("abort", this.onAbort);
    this.wake();
  }
  private change(): Promise<void> { return new Promise((resolve) => this.waiting.add(resolve)); }
  private wake(): void {
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const resolve of waiting) resolve();
  }
  private release(): Promise<void> { return this.cleanup ??= this.releaseAll().catch((error: unknown) => { if (!this.closing) this.fail(error); }); }
  private async releaseAll(): Promise<void> {
    const { client } = this;
    if (client) {
      const { exited } = client.peer;
      await client.shutdown();
      await Promise.race([exited, delay(5_000, undefined, { ref: false })]);
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (client.process.exitCode !== null || client.process.signalCode !== null) break;
        terminate(client.process, signal);
        await Promise.race([exited, delay(1_000, undefined, { ref: false })]);
      }
      await this.updates;
    }
    this.agents?.stop();
    this.work.abort(new AbortError());
    // Closing the bridge also ends a server that is still being connected to, so the start it belongs to settles.
    await this.bridge.close();
    await this.servers?.catch(() => {});
    await Promise.allSettled([this.hookServer.close(), this.transcripts?.written()]);
    this.environment?.cleanup();
  }
}
function unsupported(method: string): Promise<never> { return Promise.reject(new Error(`Query.${method} is not supported by @astropods/adapter-forge`)); }
function userPrompt(text: string): SDKUserMessage {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, uuid: randomUUID() };
}
function promptText({ message: { content } }: SDKUserMessage): string {
  return typeof content === "string" ? content : content.map((block) => "text" in block ? block.text : "").join("");
}
/** Forge reads text and images. A document that is neither is named, so the model can say it did not get it. */
function documentText({ title, source }: DocumentBlock): string {
  const name = title ? `Document ${JSON.stringify(title)}` : "Document";
  if (source.type === "text") return `${name}:\n${source.data}`;
  if (source.type === "content" && typeof source.content === "string") return `${name}:\n${source.content}`;
  logger.warn(`@astropods/adapter-forge cannot send a ${source.type} document to forge; the model is told it is missing`);
  return `[${name} was attached and cannot be read here]`;
}
function acpPrompt({ message: { content } }: SDKUserMessage, appended: string): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  if (typeof content === "string") blocks.push({ type: "text", text: content });
  else for (const block of content) {
    if (block.type === "text") blocks.push({ type: "text", text: block.text });
    else if (block.type === "image" && block.source.type === "base64") blocks.push({ type: "image", data: block.source.data, mimeType: block.source.media_type });
    else if (block.type === "image" && block.source.type === "url") blocks.push({ type: "resource_link", uri: block.source.url, mimeType: "image/*" });
    else if ((block as { type: string }).type === "resource_link") blocks.push(block as unknown as AcpContentBlock);
    else if (block.type === "document") blocks.push({ type: "text", text: documentText(block) });
  }
  if (appended) blocks.push({ type: "text", text: appended });
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}
