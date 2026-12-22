import { randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CallRecords } from "../call-records.js";
import { shownMcp, type ToolNames } from "../tool-aliases.js";
import type { SDKMessage } from "../types/sdk.js";
import { anthropicUsage } from "./result.js";
import { MESSAGE_STOP, messageDelta, messageStart } from "./stream-events.js";
import { objectInput } from "./tools.js";
import { EventTail, firstEvent, modelCall, sideCall, type ForgeEvent, type ModelCall } from "./transcript.js";

const POLL_MS = 100;
/** How long watching goes on with nothing to watch: a message to a finished sub-agent wakes it moments after the call that sent it. */
const LINGER_MS = 3_000;
/** How long a finished Agent call waits for its sub-agent's last lines. They are written before the call ends, so this is a guard. */
const SETTLE_MS = 2_000;
/** How often older transcripts are looked at again while a call or a sub-agent runs: any of them may have been woken. */
const RECHECK_MS = 1_000;
/** An Agent call's result, in the shape of the SDK's own Agent tool. */
export type AgentOutput = {
  status: "completed" | "async_launched";
  agentId: string;
  agentType?: string;
  prompt: string;
  /** The last reply's tokens, as in the SDK. */
  usage: ReturnType<typeof anthropicUsage>;
  /** For one started in the background. */
  isAsync?: true;
  description?: string;
  outputFile?: string;
  /** The model of its last reply. Forge chooses one for each. */
  resolvedModel?: string;
  content: { type: "text"; text: string }[];
  totalDurationMs: number;
  totalTokens: number;
  totalToolUseCount: number;
  /** Whether the content is a report the sub-agent handed over, which its parent's model has not read yet. */
  handedBack?: boolean;
  /** What stopped it, when it did not end on its own. */
  endedBy?: string;
};
export function publicAgentOutput({ handedBack: _handedBack, endedBy: _endedBy, ...output }: AgentOutput): Omit<AgentOutput, "handedBack" | "endedBy"> { return output; }
type Start = { type: string; ts: string; parent_session?: string; parent_call?: string; agent_type?: string; label?: string; depth?: number };
type Child = {
  id: string;
  /** The tool_use id its messages carry as their parent. */
  parent: string;
  session: string;
  call: string;
  start: Start;
  since: string;
  tail: EventTail;
  tokens: number;
  toolUses: number;
  model?: string;
  usage: ReturnType<typeof anthropicUsage>;
  begun: string;
  report?: { summary: string; status: string; ts: string };
  /** The Agent call this sub-agent answered has its result. */
  claimed: boolean;
  ended: boolean;
};
export type AgentWatcherOptions = {
  sessionDir: string;
  names: ToolNames;
  calls: CallRecords;
  /** What a sub-agent handed over with SubagentHandback. */
  report(session: string): string | undefined;
  includePartialMessages: boolean;
  emit(message: SDKMessage): void;
  spend(calls: ModelCall[]): void;
  fail(error: Error): void;
};

/**
 * Follows this query's sub-agents. Each is a forge process with a transcript of its own, whose first line names the session and the call
 * that started it, so their messages and tokens are read from those files while they run.
 */
export class AgentWatcher {
  private readonly children = new Map<string, Child>();
  private readonly known = new Set<string>();
  /** Transcripts older than this query. One is looked at again when an Agent call may have woken it. */
  private readonly old = new Set<string>();
  /** First lines of sessions that are not ours, or not known to be yet. */
  private readonly strangers = new Map<string, Start>();
  private recheck = false;
  private rechecked = 0;
  private openedAt = 0;
  private readonly open = new Set<string>();
  private root = "";
  private since = "";
  private scanning: Promise<void> = Promise.resolve();
  private loop?: Promise<void>;
  private stopped = false;
  constructor(private readonly options: AgentWatcherOptions) {}
  /** `since` is the time the root session was opened, on forge's own clock: what older transcripts held before it is not this query's. */
  start(root: string, since: string): void {
    this.root = root;
    this.since = since;
    this.known.add(root);
    this.openedAt = Date.now();
  }
  /** An Agent call is running, or has ended. Watching goes on for as long as a call or a sub-agent does. */
  began(call: string): void { this.open.add(call); this.recheck = true; this.run(); }
  finished(call: string): void { this.open.delete(call); }
  stop(): void { this.stopped = true; }
  async output(session: string, call: string, text: string, input: Record<string, unknown> = {}): Promise<AgentOutput | undefined> {
    const started = Date.now();
    this.recheck = true;
    for (;;) {
      await this.scan();
      const child = [...this.children.values()].reverse().find((entry) => entry.session === session && entry.call === call && !entry.claimed);
      const waited = Date.now() - started;
      // A background launch answers with its session alone, and its report comes later.
      if (child && (child.report || waited > SETTLE_MS || /^session: \S+\s*$/.test(text))) return this.outputOf(child, text, input);
      // No transcript names this call: it managed or messaged an agent instead of starting one.
      if (!child && waited > POLL_MS) return undefined;
      await delay(20);
    }
  }
  claim(agentId: string): void { const child = this.children.get(agentId); if (child?.report) child.claimed = true; }
  scan(): Promise<void> {
    const next = this.scanning.then(() => this.look());
    this.scanning = next.catch(() => {});
    return next;
  }
  private outputOf(child: Child, text: string, input: Record<string, unknown>): AgentOutput {
    const handed = this.options.report(child.id);
    const said = handed ?? child.report?.summary ?? text;
    return {
      status: child.report ? "completed" : "async_launched", agentId: child.id,
      ...(child.start.agent_type ? { agentType: child.start.agent_type } : {}),
      ...(child.model ? { resolvedModel: child.model } : {}),
      prompt: String(input.prompt ?? ""), content: [{ type: "text", text: said }], usage: child.usage,
      ...(child.report ? {} : { isAsync: true as const, description: String(input.description ?? ""), outputFile: join(this.options.sessionDir, `${child.id}.jsonl`) }),
      totalDurationMs: child.report ? elapsed(child.begun, child.report.ts) : 0, totalTokens: child.tokens, totalToolUseCount: child.toolUses,
      ...(handed !== undefined && handed !== child.report?.summary ? { handedBack: true } : {}),
      ...(child.report && child.report.status !== "done" ? { endedBy: child.report.status } : {}),
    };
  }
  private run(): void {
    if (this.loop || this.stopped) return;
    this.loop = (async () => {
      let busy = Date.now();
      while (!this.stopped && Date.now() - busy < LINGER_MS) {
        if (this.open.size || [...this.children.values()].some((child) => !child.ended)) busy = Date.now();
        await this.scan();
        await delay(POLL_MS);
      }
    })().catch((error: unknown) => this.options.fail(error instanceof Error ? error : new Error(String(error)))).finally(() => { this.loop = undefined; });
  }
  private async look(): Promise<void> {
    if (!this.root) return;
    while (await this.discover()) { /* a sub-agent's own sub-agent can only be placed once its parent is */ }
    for (const child of this.children.values()) {
      const events = await child.tail.read();
      if (events.length) child.ended = false;
      for (const event of events) if (!event.ts || event.ts >= child.since) this.project(child, event);
    }
  }
  private async discover(): Promise<boolean> {
    let names: string[];
    try { names = await readdir(this.options.sessionDir); } catch { return false; }
    let found = false;
    if (Date.now() - this.rechecked >= RECHECK_MS) this.recheck = true;
    if (this.recheck) this.rechecked = Date.now();
    for (const name of names) {
      const id = name.endsWith(".jsonl") ? name.slice(0, -6) : "";
      if (!id || this.known.has(id) || (this.old.has(id) && !this.recheck)) continue;
      const start = this.strangers.get(id) ?? await this.startOf(id);
      if (!start || start.type !== "session_start" || !start.parent_call || !start.parent_session || !this.known.has(start.parent_session)) continue;
      this.strangers.delete(id);
      this.old.delete(id);
      this.add(id, start, start.parent_session, start.parent_call);
      found = true;
    }
    this.recheck = false;
    return found;
  }
  private async startOf(id: string): Promise<Start | undefined> {
    const path = join(this.options.sessionDir, `${id}.jsonl`);
    const changed = await stat(path).then((file) => file.mtimeMs, () => 0);
    if (changed < this.openedAt - 1_000) { this.old.add(id); return undefined; }
    const first = await firstEvent(path).catch(() => undefined);
    if (!first) return undefined; // still being written
    const { parent_session, parent_call, agent_type, label, depth } = first.payload ?? {};
    const start = { type: first.type, ts: first.ts ?? "", parent_session, parent_call, agent_type, label, depth };
    this.strangers.set(id, start);
    return start;
  }
  private add(id: string, start: Start, session: string, call: string): void {
    const child: Child = {
      id, start, session, call, parent: this.options.calls.publicId(session, call), since: start.ts > this.since ? start.ts : this.since, begun: start.ts,
      tail: new EventTail(join(this.options.sessionDir, `${id}.jsonl`)), tokens: 0, toolUses: 0, usage: anthropicUsage({ input: 0, output: 0, cache_read: 0, cache_write: 0 }), claimed: false, ended: false,
    };
    this.known.add(id);
    this.children.set(id, child);
    this.options.emit(this.system(child, {
      subtype: "task_started", description: start.label ?? start.agent_type ?? "sub-agent", ...(start.agent_type ? { subagent_type: start.agent_type } : {}),
      task_type: "local_agent", spawn_depth: Number(start.depth ?? 1),
    }));
  }
  private project(child: Child, event: ForgeEvent): void {
    const payload = event.payload ?? {};
    switch (event.type) {
      case "model_msg": return this.reply(child, event);
      case "user_msg": {
        const text = String(payload.text ?? "");
        if (text) this.message(child, { type: "user", message: { role: "user", content: text }, ...(payload.from === "forge:hook" ? { isSynthetic: true } : {}) });
        return;
      }
      case "tool_result": return this.result(child, payload);
      case "report":
        child.report = { summary: String(payload.summary ?? ""), status: String(payload.status ?? "done"), ts: event.ts ?? child.begun };
        child.claimed = false;
        this.options.emit(this.system(child, {
          subtype: "task_notification", status: taskStatus(child.report.status), summary: child.report.summary, output_file: String(payload.transcript ?? ""),
          usage: { total_tokens: child.tokens, tool_uses: child.toolUses, duration_ms: elapsed(child.begun, child.report.ts) },
        }));
        return;
      case "session_end": child.ended = true; return;
      default: {
        const side = sideCall(event);
        if (side) this.count(child, side);
      }
    }
  }
  private reply(child: Child, event: ForgeEvent): void {
    const { payload } = event;
    const call = modelCall(event);
    child.model = call.model;
    child.usage = anthropicUsage(call.usage);
    this.count(child, call);
    for (const part of Array.isArray(payload.parts) ? payload.parts : []) {
      if (!["text", "thinking", "tool_use"].includes(part?.type)) continue;
      let block = part;
      if (part.type === "tool_use") {
        const input = objectInput(part.input);
        const tool = this.options.names.resolve(String(part.name), input, shownMcp(String(part.name), input));
        child.toolUses++;
        block = { type: "tool_use", id: this.options.calls.publicId(child.id, String(part.id)), name: tool.name, input: tool.input };
      }
      this.message(child, { type: "assistant", message: { id: call.id, type: "message", role: "assistant", model: call.model, content: [block], stop_reason: payload.stop ?? null, stop_sequence: null, usage: anthropicUsage(call.usage) } });
    }
  }
  private result(child: Child, payload: any): void {
    const call = String(payload.call_id ?? "");
    const record = this.options.calls.last(child.id, call, "message");
    const text = String(payload.shown ?? payload.output ?? "");
    const { content, value, failed } = toolResult(record, text, Number(payload.exit_code ?? 0) !== 0);
    if (record?.agent) this.claim(record.agent.agentId);
    this.message(child, {
      type: "user", isSynthetic: true, tool_use_result: value,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: this.options.calls.publicId(child.id, call), content, is_error: failed }] },
    });
  }
  private count(child: Child, call: ModelCall): void {
    child.tokens += call.usage.input + call.usage.output + call.usage.cache_read + call.usage.cache_write;
    this.options.spend([call]);
    if (this.options.includePartialMessages) for (const event of usageEvents(call)) this.message(child, { type: "stream_event", event });
  }
  private message(child: Child, message: Record<string, unknown>): void {
    this.options.emit({ ...message, parent_tool_use_id: child.parent, session_id: this.root, uuid: randomUUID() } as unknown as SDKMessage);
  }
  private system(child: Child, fields: Record<string, unknown>): SDKMessage {
    return { type: "system", task_id: child.id, tool_use_id: child.parent, ...fields, session_id: this.root, uuid: randomUUID() } as unknown as SDKMessage;
  }
}
/** One finished call as the stream events that carry its tokens, for callers who meter from those. */
export function usageEvents(call: ModelCall) {
  const usage = anthropicUsage(call.usage);
  return [
    messageStart({ id: call.id, type: "message", role: "assistant", model: call.model, content: [], stop_reason: null, stop_sequence: null, usage } as never),
    messageDelta(null, { output_tokens: call.usage.output }), MESSAGE_STOP,
  ];
}
/** A tool result for the transcript (`content`) and for the caller (`value`), from what the call's own server returned where that is known. */
export function toolResult(record: { result?: { content?: unknown; structuredContent?: unknown }; agent?: AgentOutput; replaced?: { value: unknown } } | undefined, text: string, exited: boolean): { content: any; value: unknown; failed: boolean } {
  // A sub-agent whose report arrived has answered its call, whatever stopped it afterwards.
  const failed = exited && !record?.agent?.handedBack;
  if (failed) return { content: text, value: `Error: ${text}`, failed };
  if (record?.replaced) return { content: text, value: record.replaced.value, failed };
  if (record?.agent) {
    const output = publicAgentOutput(record.agent);
    return { content: output.content, value: output, failed };
  }
  if (record?.result) return { content: record.result.content ?? text, value: record.result.structuredContent ?? record.result.content ?? text, failed };
  return { content: text, value: text, failed };
}
function taskStatus(status: string): "completed" | "stopped" | "failed" {
  if (status === "done") return "completed";
  return ["interrupted", "user_abort", "orphaned", "cancelled"].includes(status) ? "stopped" : "failed";
}
/** Both times are forge's, which carry no zone, so only their difference means anything. */
function elapsed(from: string, to: string): number { const span = Date.parse(to) - Date.parse(from); return Number.isFinite(span) && span > 0 ? span : 0; }
