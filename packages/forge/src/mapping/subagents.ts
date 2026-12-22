import { open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { SDKMessage } from "../types/sdk.js";
import type { ForgeUsage } from "../acp/types.js";
import { emptyUsage, usageTotals } from "./result.js";
import { messageDelta, messageStart, MESSAGE_STOP } from "./stream-events.js";

const SIDE_CALLS = new Set(["rules_judge", "rule_judge", "approval_judge", "approval_rules", "session_name", "approval_summary"]);
export type UsageProjection = { messages: SDKMessage[]; usages: { usage: ForgeUsage; model?: string }[]; cost: number; lastSeq: number };
/** Project root judge/other priced side calls without treating root as a child Agent. */
export async function readSessionSideUsage(
  sessionDir: string,
  sessionId: string,
  afterSeq = 0,
  includePartial = false,
): Promise<UsageProjection> {
  const events = await readEvents(join(sessionDir, `${sessionId}.jsonl`));
  const messages: SDKMessage[] = [];
  const usages: { usage: ForgeUsage; model?: string }[] = [];
  let lastSeq = afterSeq;
  for (const event of events) {
    const seq = Number(event.seq ?? 0);
    if (!SIDE_CALLS.has(event.type)) continue;
    if (seq <= afterSeq) continue;
    lastSeq = Math.max(lastSeq, seq);
    const projected = modelMessages(event, sessionId, null, includePartial);
    messages.push(...projected.messages);
    if (projected.usage) usages.push({ usage: projected.usage, model: event.payload?.model });
  }
  return { messages, usages, cost: usageTotals(usages).cost, lastSeq };
}
export type SubagentProjection = {
  messages: SDKMessage[];
  lastSeq: number;
  usages: { usage: ForgeUsage; model?: string }[];
  cost: number;
  agentId?: string;
  agentType?: string;
  result?: { agentId: string; content: string };
};
/** A bounded projection of child sessions whose lineage points at this Agent call. */
export async function readSubagentMessages(
  sessionDir: string,
  parentSession: string,
  parentCall: string,
  afterSeq = 0,
  consumeMcpResult?: (sessionId: string, callId: string) => unknown,
  includePartial = false,
): Promise<SubagentProjection> {
  let names: string[];
  try { names = await readdir(sessionDir); } catch { return { messages: [], lastSeq: afterSeq, usages: [], cost: 0 }; }
  const messages: SDKMessage[] = [];
  const usages: { usage: ForgeUsage; model?: string }[] = [];
  let lastSeq = afterSeq;
  let agentId: string | undefined;
  let agentType: string | undefined;
  let result: { agentId: string; content: string } | undefined;
  for (const name of names.filter((name) => name.endsWith(".jsonl")).sort()) {
    const path = join(sessionDir, name);
    let first: any;
    try { first = await readFirst(path); } catch { continue; }
    if (first?.type !== "session_start") continue;
    const start = first.payload;
    if (start?.parent_session !== parentSession || start?.parent_call !== parentCall) continue;
    const sessionId = name.slice(0, -6);
    agentId ??= sessionId;
    agentType ??= typeof start.agent_type === "string" ? start.agent_type : typeof start.subagent_type === "string" ? start.subagent_type : typeof start.profile === "string" ? start.profile : start.label;
    const startedAt = Date.parse(first.ts ?? "") || Date.now();
    if (afterSeq === 0) messages.push(taskStarted(sessionId, parentCall, start, first.ts));
    const events = await readEvents(path);
    let completed = false;
    for (const event of events) {
      const seq = Number(event.seq ?? 0);
      if (seq <= afterSeq) continue;
      lastSeq = Math.max(lastSeq, seq);
      if (event.type === "model_msg" || SIDE_CALLS.has(event.type)) {
        const projected = modelMessages(event, sessionId, parentCall, includePartial);
        messages.push(...projected.messages);
        if (projected.usage) usages.push({ usage: projected.usage, model: event.payload?.model });
      } else if (event.type === "user_msg") {
        const text = String(event.payload?.text ?? event.payload?.content ?? "");
        if (!text) continue;
        messages.push({
          type: "user", message: { role: "user", content: text }, parent_tool_use_id: parentCall,
          uuid: randomUUID(), session_id: sessionId,
        });
      } else if (event.type === "tool_result") {
        const mcp = event.payload?.mcp ?? event.payload?.input?.mcp;
        const consumed = consumeMcpResult?.(sessionId, String(event.payload?.call_id ?? ""));
        void mcp; // legacy child transcripts carry no mcp metadata; correlation is authoritative.
        messages.push({
          type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: String(event.payload?.call_id ?? ""), content: consumed && typeof consumed === "object" && "content" in consumed ? (consumed as any).content : String(event.payload?.output ?? event.payload?.shown ?? ""), is_error: Number(event.payload?.exit_code ?? 0) !== 0 }] },
          parent_tool_use_id: parentCall,
          isSynthetic: true,
          tool_use_result: consumed ?? event.payload?.output ?? event.payload?.shown,
          uuid: randomUUID(), session_id: sessionId,
        });
      } else if (event.type === "report") {
        const content = String(event.payload?.summary ?? "");
        result = { agentId: sessionId, content };
        completed = true;
        messages.push(taskNotification(sessionId, parentCall, start, event, startedAt));
      } else if (event.type === "session_end") {
        completed = true;
        if (!result) result = { agentId: sessionId, content: "" };
        if (!messages.some((message) => (message as any).type === "system" && (message as any).subtype === "task_notification" && (message as any).task_id === sessionId)) {
          messages.push(taskNotification(sessionId, parentCall, start, event, startedAt));
        }
      }
    }
    // A malformed event stream must not make an Agent appear complete.
    void completed;
  }
  return { messages, lastSeq, usages, cost: usageTotals(usages).cost, agentId, agentType, result };
}
function modelMessages(event: any, sessionId: string, parentCall: string | null, includePartial: boolean): { messages: SDKMessage[]; usage?: ForgeUsage } {
  const payload = event.payload ?? {};
  const id = String(payload.id ?? event.msg_id ?? `forge_${sessionId}_${event.seq}`);
  const model = String(payload.model ?? "forge");
  const raw = payload.usage ?? {};
  const usage: ForgeUsage = {
    input: numeric(raw.input ?? raw.in_tok), output: numeric(raw.output ?? raw.out_tok),
    cache_read: numeric(raw.cache_read), cache_write: numeric(raw.cache_write),
    cost: typeof payload.cost === "number" ? payload.cost : priceUsage(model, raw),
    ttft_ms: numeric(raw.ttft_ms),
  };
  const anthropic = {
    input_tokens: usage.input, output_tokens: usage.output,
    cache_creation_input_tokens: usage.cache_write, cache_read_input_tokens: usage.cache_read,
    server_tool_use: null, service_tier: null,
  };
  const parts = Array.isArray(payload.parts) ? payload.parts : Array.isArray(payload.content) ? payload.content : [];
  const messages: SDKMessage[] = [];
  if (includePartial) {
    const partial: SDKMessage = {
      type: "stream_event", event: messageStart({ id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: anthropic } as any),
      parent_tool_use_id: parentCall, uuid: randomUUID(), session_id: sessionId,
    };
    messages.push(partial, {
      type: "stream_event", event: messageDelta(payload.stop ?? null, { output_tokens: usage.output }),
      parent_tool_use_id: parentCall, uuid: randomUUID(), session_id: sessionId,
    } as SDKMessage, {
      type: "stream_event", event: MESSAGE_STOP, parent_tool_use_id: parentCall, uuid: randomUUID(), session_id: sessionId,
    } as SDKMessage);
  }
  for (const part of parts) {
    if (part.type !== "text" && part.type !== "thinking" && part.type !== "tool_use") continue;
    messages.push({
      type: "assistant",
      message: {
        id, type: "message", role: "assistant", model,
        content: [part.type === "tool_use" ? { ...part, name: toolName(part.name), input: normalizeToolInput(part.name, part.input) } : part],
        stop_reason: payload.stop ?? null, stop_sequence: null, usage: anthropic,
      } as any,
      parent_tool_use_id: parentCall,
      uuid: randomUUID(), session_id: sessionId,
    });
  }
  return { messages, usage };
}
function taskStarted(sessionId: string, call: string, start: any, timestamp?: string): SDKMessage {
  return {
    type: "system", subtype: "task_started", task_id: sessionId, tool_use_id: call,
    task_type: "local_agent", description: start.label ?? start.agent_type ?? "forge subagent",
    subagent_type: start.agent_type ?? start.subagent_type ?? start.profile ?? start.label,
    prompt: start.prompt?.text ?? start.task,
    is_backgrounded: false, spawn_depth: Number(start.depth ?? 1),
    session_id: sessionId, uuid: randomUUID(), timestamp,
  } as unknown as SDKMessage;
}
function taskNotification(sessionId: string, call: string, start: any, event: any, startedAt: number): SDKMessage {
  const ended = Date.parse(event.ts ?? "") || Date.now();
  const status = String(event.payload?.status ?? event.payload?.exit_status ?? "done");
  return {
    type: "system", subtype: "task_notification", task_id: sessionId, tool_use_id: call,
    task_type: "local_agent", status: status === "done" ? "completed" : ["interrupted", "user_abort", "orphaned"].includes(status) ? "stopped" : "failed",
    output_file: event.payload?.transcript ?? "", summary: event.payload?.summary ?? status,
    usage: { total_tokens: 0, tool_uses: Number(event.payload?.turns ?? 0), duration_ms: Math.max(0, ended - startedAt) },
    session_id: sessionId, uuid: randomUUID(), timestamp: event.ts,
  } as unknown as SDKMessage;
}
function priceUsage(model: string, usage: any): number {
  const glm = model.includes("glm-5.3");
  const kimi = model.includes("kimi-k3.1") || model.includes("kimi-k3");
  if (!glm && !kimi) return 0;
  const input = glm ? 1.68 : 4;
  const output = glm ? 5.28 : 20;
  const cache = glm ? 0.312 : 0.2;
  return (numeric(usage.input ?? usage.in_tok) * input + numeric(usage.output ?? usage.out_tok) * output + numeric(usage.cache_read) * cache + numeric(usage.cache_write) * input) / 1_000_000;
}
function toolName(name: unknown): string {
  const value = String(name ?? "Bash");
  return ({ bash: "Bash", read: "Read", edit: "Edit", websearch: "WebSearch", agent: "Agent" } as Record<string, string>)[value.toLowerCase()] ?? value;
}
function normalizeToolInput(name: unknown, value: unknown): Record<string, unknown> {
  const input = value && typeof value === "object" && !Array.isArray(value) ? { ...value as Record<string, unknown> } : {};
  if ((name === "Read" || name === "Edit") && input.file_path === undefined && typeof input.path === "string") {
    input.file_path = input.path;
    delete input.path;
  }
  return input;
}
function numeric(value: unknown): number { return typeof value === "number" && Number.isFinite(value) ? value : 0; }
async function readFirst(path: string): Promise<any> {
  const handle = await open(path, "r");
  try {
    // System prompts and tool declarations can make session_start exceed 64 KiB.
    // Read to its newline instead of truncating JSON and losing the whole child.
    const buffer = Buffer.alloc(64 * 1024);
    let text = "";
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      text += buffer.toString("utf8", 0, bytesRead);
      const newline = text.indexOf("\n");
      if (newline >= 0) return JSON.parse(text.slice(0, newline));
    }
    return JSON.parse(text);
  } finally { await handle.close(); }
}
async function readEvents(path: string): Promise<any[]> {
  try {
    const text = await readFile(path, "utf8");
    const lines = text.split("\n").filter(Boolean);
    return lines.flatMap((line, index) => {
      try { return [JSON.parse(line)]; }
      catch {
        // A writer may have appended a partial final line. Earlier corrupt lines
        // remain visible to the caller instead of moving the cursor past usage.
        if (index === lines.length - 1) return [];
        throw new Error(`Invalid forge transcript JSON at ${path}:${index + 1}`);
      }
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
export { emptyUsage };
