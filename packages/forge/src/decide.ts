import { isDeepStrictEqual } from "node:util";
import type { CallRecord, CallRecords } from "./call-records.js";
import { HookDispatcher, contexts, preToolDecision, retryRequested, stopDecision, stopReason, updatedToolOutput } from "./hooks.js";
import { publicAgentOutput, type AgentOutput } from "./mapping/agent-watcher.js";
import { objectInput } from "./mapping/tools.js";
import type { NormalizedOptions } from "./options.js";
import { decideTool } from "./permissions.js";
import { searchText } from "./search.js";
import { publicToolName, type McpMeta, type ToolNames } from "./tool-aliases.js";
import type { HookInput } from "./types/sdk.js";

export const FORGE_HOOK_EVENTS = ["PreToolUse", "PermissionDenied", "PostToolUse", "PostToolBatch", "Stop", "PreCompact", "SessionStart"] as const;
type Reply = Record<string, unknown>;
type Request = Record<string, unknown>;
type Agent = { id: string; type?: string; limits?: string };
export type DecisionHost = {
  rootSession(): string;
  transcriptPath(): string;
  /** Whether the MCP server marks this tool as read-only. */
  readOnly(server: string, tool: string): boolean | undefined;
  /** The result of an Agent call, once its sub-agent has reported. */
  agentOutput(session: string, call: string, text: string, input: Record<string, unknown>): Promise<AgentOutput | undefined>;
  /** `record` is the same object for one call, however often it is refused; an id may come again on a later one. */
  denied(record: Pick<CallRecord, "id" | "tool">): void;
  compacted(tokens: { trigger: "auto" | "manual"; pre_tokens: number; post_tokens?: number; duration_ms?: number }): void;
  /** What to tell a model that finished without the answer it owes, while it may still try. */
  owedAnswer(): string | undefined;
  interrupt(): void;
};
export type McpCall = { session: string; call: string; server: string; tool: string; args: Record<string, unknown>; signal: AbortSignal };
export type McpVerdict = { allow: true; input: Record<string, unknown> } | { allow: false; reason: string };
type Checked = { stop?: string; deny?: string; byHook?: boolean; allow?: boolean; input: Record<string, unknown>; context?: string };

/**
 * The one place a tool call is decided, for the root and every sub-agent. Forge asks over HTTP before each call it dispatches; the MCP
 * bridge asks again when the call arrives there, and gets the same answer once.
 */
export class Decisions {
  /** Hand-over reports, by the sub-agent's session. */
  readonly reports = new Map<string, string>();
  private readonly stops = new Map<string, string>();
  private readonly agents = new Map<string, Agent>();
  private compactStarted = 0;
  constructor(
    private readonly options: NormalizedOptions,
    private readonly names: ToolNames,
    private readonly calls: CallRecords,
    private readonly hooks: HookDispatcher,
    private readonly host: DecisionHost,
    private readonly signal: AbortSignal,
  ) {}

  async answer(request: Request, requestSignal: AbortSignal): Promise<Reply> {
    const signal = AbortSignal.any([this.signal, requestSignal]);
    const session = String(request.session_id ?? "");
    const agent = this.agentOf(request, session);
    switch (request.event) {
      case "PreToolUse": return this.preToolUse(request, session, agent, signal);
      case "PermissionDenied": return this.permissionDenied(request, session, agent, signal);
      case "PostToolUse": return this.postToolUse(request, session, agent, signal);
      case "PostToolBatch": return this.postToolBatch(request, session, agent, signal);
      case "Stop": return agent ? {} : this.stop(request, signal);
      case "PreCompact": return this.preCompact(request, agent, signal);
      case "SessionStart": return this.sessionStart(request, agent, signal);
      default: throw new Error(`Unsupported hook event ${String(request.event)}`);
    }
  }
  /** The bridge's question. A call forge already asked about runs once, with the input that was approved; any other is decided now. */
  async authorize({ session, call, server, tool, args, signal }: McpCall): Promise<McpVerdict> {
    const name = publicToolName(server, tool);
    const known = this.calls.get(session, call);
    if (known?.granted && known.tool.name === name && isDeepStrictEqual(known.tool.input, args)) {
      known.granted = false;
      return { allow: true, input: args };
    }
    // One `forge mcp call` inside a longer shell command: forge's own check saw only the shell line. The headers that say which session
    // it is from are that shell's to write, so they have to name a command that session is running.
    if (!known?.running || !(known.tool.target || known.tool.name === "Bash")) return { allow: false, reason: `${name} was not run: no command of this session is making that call` };
    const record = { id: known.id, tool: { name, input: args, target: { server, tool }, toForge: (input: Record<string, unknown>) => input } };
    const checked = await this.check(record, this.agents.get(session) ?? (session === this.host.rootSession() ? undefined : { id: session }), AbortSignal.any([this.signal, signal]));
    if (checked.stop !== undefined) this.stops.set(session, checked.stop);
    const refusal = checked.stop ?? checked.deny;
    if (refusal !== undefined) return { allow: false, reason: refusal };
    if (!checked.allow) return { allow: false, reason: `${name} could not be checked here. Run \`forge mcp call\` as a command of its own, not inside a longer one` };
    return { allow: true, input: checked.input };
  }

  private async preToolUse(request: Request, session: string, agent: Agent | undefined, signal: AbortSignal): Promise<Reply> {
    const tool = this.names.resolve(String(request.tool_name), objectInput(request.tool_input), request.mcp as McpMeta | undefined);
    const record = this.calls.open(session, String(request.tool_use_id), tool);
    const checked = await this.check(record, agent, signal);
    const context = checked.context ? { additionalContext: checked.context } : {};
    if (checked.stop !== undefined) return { continue: false, stopReason: checked.stop, hookSpecificOutput: { hookEventName: "PreToolUse", ...context } };
    if (checked.deny !== undefined) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: checked.deny, ...context } };
    record.tool = { ...tool, input: checked.input };
    record.granted = tool.target !== undefined;
    record.running = true;
    const changed = !isDeepStrictEqual(checked.input, tool.input);
    return { hookSpecificOutput: { hookEventName: "PreToolUse", ...(checked.allow ? { permissionDecision: "allow" } : {}), ...(changed ? { updatedInput: tool.toForge(checked.input) } : {}), ...context } };
  }
  /** The builder's hooks, then the SDK's permission order, on the input the hooks leave. */
  private async check(record: Pick<CallRecord, "id" | "tool">, agent: Agent | undefined, signal: AbortSignal): Promise<Checked> {
    const { id, tool } = record;
    const outputs = await this.hooks.run("PreToolUse", this.input("PreToolUse", agent, { tool_name: tool.name, tool_input: tool.input, tool_use_id: id }), signal, id, tool.name);
    const hook = preToolDecision(outputs);
    const context = hook.additionalContext;
    if (hook.stop !== undefined) return { stop: hook.stop, input: tool.input, context };
    if (hook.block) return { deny: hook.reason ?? "Blocked by a PreToolUse hook", byHook: true, input: tool.input, context };
    const input = hook.updatedInput ? asSent(hook.updatedInput) : tool.input;
    const { target } = tool;
    const decided = await decideTool(this.options, this.names, {
      tool: { name: tool.name, input, target }, toolUseId: id, agent, signal,
      ...(hook.allow === true ? { hook: "allow" as const } : hook.allow === false ? { hook: "ask" as const } : {}),
      readOnlyHint: target ? this.host.readOnly(target.server, target.tool) : undefined,
    });
    if (decided && !decided.allow) {
      record.tool = { ...tool, input };
      this.host.denied(record);
      if (decided.interrupt) this.host.interrupt();
      return { deny: decided.reason ?? "Permission denied", input, context };
    }
    return { allow: decided?.allow === true, input: decided?.updatedInput ? asSent(decided.updatedInput) : input, context };
  }
  /** Forge's gate said no: the rule judge in `auto`, or an ask that came back refused in the modes that ask. */
  private async permissionDenied(request: Request, session: string, agent: Agent | undefined, signal: AbortSignal): Promise<Reply> {
    const record = this.recordOf(request, session);
    record.granted = record.running = false;
    this.host.denied(record);
    if (this.options.permissionMode !== "auto") return {};
    const { id, tool } = record;
    const outputs = await this.hooks.run("PermissionDenied", this.input("PermissionDenied", agent, { tool_name: tool.name, tool_input: tool.input, tool_use_id: id, reason: String(request.reason ?? "") }), signal, id, tool.name);
    this.holdStop(session, stopReason(outputs));
    return { hookSpecificOutput: { hookEventName: "PermissionDenied", retry: retryRequested(outputs) } };
  }
  private async postToolUse(request: Request, session: string, agent: Agent | undefined, signal: AbortSignal): Promise<Reply> {
    const record = this.recordOf(request, session);
    record.granted = record.running = false;
    const { id, tool } = record;
    const text = String(request.tool_response ?? request.output ?? "");
    const exit = Number(request.exit_code ?? 0);
    if (tool.name === "Agent" && exit !== -1) record.agent = await this.host.agentOutput(session, String(request.tool_use_id), text, tool.input);
    // A sub-agent that handed its report over did its work, whatever limit it met afterwards.
    const done = exit === 0 || record.agent?.handedBack === true;
    const event = done ? "PostToolUse" : "PostToolUseFailure";
    const outputs = await this.hooks.run(event, this.input(event, agent, {
      tool_name: tool.name, tool_input: tool.input, tool_use_id: id, duration_ms: Number(request.duration_ms ?? 0),
      ...(done ? { tool_response: responseOf(record, text) } : { error: text, is_interrupt: exit === -1 }),
    }), signal, id, tool.name);
    this.holdStop(session, stopReason(outputs));
    const replaced = done ? updatedToolOutput(outputs) : undefined;
    if (replaced) record.replaced = replaced;
    const context = [...contexts(outputs), ...outputs.flatMap((output) => !("async" in output) && output.decision === "block" && output.reason ? [output.reason] : [])].join("\n");
    const output = replaced ? modelText(tool.name, replaced.value) : record.agent?.handedBack ? agentText(record.agent) : undefined;
    return { hookSpecificOutput: { hookEventName: "PostToolUse", ...(context ? { additionalContext: context } : {}), ...(output !== undefined ? { updatedToolOutput: output } : {}) } };
  }
  private async postToolBatch(request: Request, session: string, agent: Agent | undefined, signal: AbortSignal): Promise<Reply> {
    const calls = Array.isArray(request.tool_calls) ? request.tool_calls as Request[] : [];
    const outputs = await this.hooks.run("PostToolBatch", this.input("PostToolBatch", agent, {
      tool_calls: calls.map((call) => {
        const record = this.calls.last(session, String(call.tool_use_id), "batch") ?? this.recordOf(call, session);
        return { tool_name: record.tool.name, tool_input: record.tool.input, tool_use_id: record.id, tool_response: record.replaced ? record.replaced.value : responseOf(record, String(call.tool_response ?? "")) };
      }),
    }), signal);
    const block = outputs.find((output) => !("async" in output) && output.decision === "block") as { reason?: string } | undefined;
    const stop = this.stops.get(session) ?? stopReason(outputs) ?? (block ? block.reason ?? "Stopped by a PostToolBatch hook" : undefined);
    this.stops.delete(session);
    const context = contexts(outputs).join("\n");
    return { ...(stop !== undefined ? { continue: false, stopReason: stop } : {}), ...(context ? { hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext: context } } : {}) };
  }
  private async stop(request: Request, signal: AbortSignal): Promise<Reply> {
    const outputs = await this.hooks.run("Stop", this.input("Stop", undefined, { stop_hook_active: request.stop_hook_active === true }), signal);
    const decision = stopDecision(outputs);
    if (decision.stop !== undefined) return { continue: false, stopReason: decision.stop };
    const owed = decision.continueWith ?? this.host.owedAnswer();
    return owed === undefined ? {} : { decision: "block", reason: owed };
  }
  private async preCompact(request: Request, agent: Agent | undefined, signal: AbortSignal): Promise<Reply> {
    if (!agent) this.compactStarted = Date.now();
    await this.hooks.run("PreCompact", this.input("PreCompact", agent, { trigger: request.trigger === "manual" ? "manual" : "auto", custom_instructions: typeof request.custom_instructions === "string" ? request.custom_instructions : null }), signal);
    return {};
  }
  private async sessionStart(request: Request, agent: Agent | undefined, signal: AbortSignal): Promise<Reply> {
    const source = String(request.source ?? "startup");
    // A sub-agent starting is no session start of the SDK's; its context being compacted is.
    if (agent && source !== "compact") return {};
    const outputs = await this.hooks.run("SessionStart", this.input("SessionStart", agent, { source }), signal);
    if (source === "compact" && !agent) {
      this.host.compacted({
        trigger: request.trigger === "manual" ? "manual" : "auto", pre_tokens: Number(request.pre_tokens ?? 0),
        ...(typeof request.post_tokens === "number" ? { post_tokens: request.post_tokens } : {}),
        ...(this.compactStarted ? { duration_ms: Date.now() - this.compactStarted } : {}),
      });
    }
    const context = contexts(outputs).join("\n");
    return context ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } } : {};
  }

  /** The record PreToolUse opened. Forge asks about every call first, so one is missing only when this process never saw the call start. */
  private recordOf(request: Request, session: string): CallRecord {
    const call = String(request.tool_use_id);
    return this.calls.get(session, call) ?? this.calls.open(session, call, this.names.resolve(String(request.tool_name), objectInput(request.tool_input), request.mcp as McpMeta | undefined));
  }
  /** A later event of this batch carries the stop: forge ends a turn when its batch is done, so no call is left without its result. */
  private holdStop(session: string, reason: string | undefined): void { if (reason !== undefined && !this.stops.has(session)) this.stops.set(session, reason); }
  private agentOf(request: Request, session: string): Agent | undefined {
    if (typeof request.agent_id !== "string" || !request.agent_id) return undefined;
    const agent = {
      id: request.agent_id, ...(typeof request.agent_type === "string" ? { type: request.agent_type } : {}),
      ...(typeof request.agent_limits === "string" && request.agent_limits ? { limits: request.agent_limits } : {}),
    };
    this.agents.set(session, agent);
    return agent;
  }
  private input(event: HookInput["hook_event_name"], agent: Agent | undefined, fields: Record<string, unknown>): HookInput {
    return {
      hook_event_name: event, session_id: this.host.rootSession(), transcript_path: this.host.transcriptPath(), cwd: this.options.cwd, permission_mode: this.options.permissionMode,
      ...(agent ? { agent_id: agent.id, ...(agent.type ? { agent_type: agent.type } : {}) } : {}),
      ...fields,
    } as unknown as HookInput;
  }
}
/** What a PostToolUse hook reads: the tool's own shape where it has one, an MCP tool's content blocks, or text. */
function responseOf(record: CallRecord, text: string): unknown {
  if (record.agent) return publicAgentOutput(record.agent);
  return record.result?.structuredContent ?? record.result?.content ?? text;
}
/** The parent's model reads the report its sub-agent handed over, not the line the sub-agent happened to end on. */
function agentText(output: AgentOutput): string { return `${output.content.map((block) => block.text).join("\n")}\n\n[agent ${output.agentId}${output.endedBy ? `, which then stopped: ${output.endedBy}` : ""}]`; }
/** An input as it reaches the tool, which is as JSON: a key whose value is `undefined` is not in it. */
function asSent(input: Record<string, unknown>): Record<string, unknown> { return JSON.parse(JSON.stringify(input)) as Record<string, unknown>; }
/** A replaced output as the text the model reads. */
export function modelText(tool: string, value: unknown): string {
  if (typeof value === "string") return value;
  if ((tool === "Glob" || tool === "Grep") && value && typeof value === "object" && !Array.isArray(value)) return searchText(tool, value as Record<string, unknown>);
  const blocks = Array.isArray(value) ? value : value && typeof value === "object" && "content" in value ? (value as { content: unknown }).content : undefined;
  if (Array.isArray(blocks) && blocks.every((block) => block && typeof block === "object" && (block as { type?: unknown }).type === "text")) return blocks.map((block) => String((block as { text?: unknown }).text ?? "")).join("\n");
  return JSON.stringify(value) ?? "";
}
