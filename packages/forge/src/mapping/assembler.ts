import { randomUUID } from "node:crypto";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { CallRecord } from "../call-records.js";
import type { AcpPromptResult, AcpUpdate, ForgeUsage } from "../acp/types.js";
import type { NormalizedOptions } from "../options.js";
import type { SDKAssistantMessage, SDKMessage, SDKPermissionDenial, SDKResultMessage } from "../types/sdk.js";
import { toolResult } from "./agent-watcher.js";
import { anthropicUsage, buildResult, emptyUsage } from "./result.js";
import { MESSAGE_STOP, contentBlockDelta, contentBlockStart, contentBlockStop, messageDelta, messageStart } from "./stream-events.js";
import { toolIdentity } from "./tools.js";

type Spent = { usage: ForgeUsage; model?: string };
type Reply = { id: string; model: string; text: string; thinking: string; said: { text: boolean; thinking: boolean }; usage?: ForgeUsage; stop?: string };
/** What the adapter knows of a call that ended. */
type EndedCall = (NonNullable<Parameters<typeof toolResult>[0]> & { tool?: Pick<CallRecord["tool"], "name" | "input"> }) | undefined;
type Turn = { text: string; spent: Spent[]; denials: SDKPermissionDenial[]; refused: Set<object>; /** Tool uses whose results have not come. */ open: Set<string> };
const newTurn = (): Turn => ({ text: "", spent: [], denials: [], refused: new Set(), open: new Set() });
type Stream = { reply: Reply; block: number; kind?: "text" | "thinking" };

/** Turns forge's updates for the root session into the SDK's messages: one assistant message per finished block, and the stream events that led to it. */
export class MessageAssembler {
  private reply?: Reply;
  private stream?: Stream;
  /** Replies whose stream has ended. A tool of theirs that starts late is reported whole, and their stream is not opened twice. */
  private readonly streamed = new Set<string>();
  private readonly spent: Spent[] = [];
  private turn = newTurn();
  private sessionId = "";
  constructor(private readonly options: Pick<NormalizedOptions, "includePartialMessages">) {}
  setSession(sessionId: string): void { this.sessionId = sessionId; }
  beginTurn(): void {
    this.turn = newTurn();
    this.reply = undefined;
    this.stream = undefined;
    this.streamed.clear();
  }
  /** Counts a refused call once. It is told apart by its record, since a model may give a later call the same id. */
  deny(record: Pick<CallRecord, "id" | "tool">): void {
    if (this.turn.refused.has(record)) return;
    this.turn.refused.add(record);
    this.turn.denials.push({ tool_name: record.tool.name, tool_use_id: record.id, tool_input: record.tool.input });
  }
  /** Tokens of a call that is not one of the root's replies: a sub-agent's, a rule judge's, a compaction's. */
  spend(call: Spent): void {
    this.turn.spent.push(call);
    this.spent.push(call);
  }
  /** `record` is what the adapter knows of a call that ended: its full result, its sub-agent, or what a hook put in its place. */
  update(update: AcpUpdate, record?: EndedCall): SDKMessage[] {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": return this.chunk(update, "text");
      case "agent_thought_chunk": return this.chunk(update, "thinking");
      case "tool_call": return this.toolStart(update);
      case "tool_call_update": return this.toolEnd(update, record);
      case "usage_update": return this.usage(update);
      default: return [];
    }
  }
  /** Whatever is still open when a turn ends: a reply cut short keeps what it had said. */
  settle(): SDKMessage[] { return [...(this.reply ? this.blocks(this.reply) : []), ...this.endStream()]; }
  result(params: { prompt: AcpPromptResult; startedAt: number; apiMs: number; budgetExceeded?: boolean; structuredOutput?: unknown; unanswered?: string; errors?: string[] }): SDKResultMessage {
    return buildResult({ ...params, sessionId: this.sessionId, usages: this.turn.spent, all: this.spent, text: this.turn.text, denials: this.turn.denials });
  }
  private chunk(update: AcpUpdate, kind: "text" | "thinking"): SDKMessage[] {
    const { content } = update;
    if (!content || content.type !== "text" || !content.text) return [];
    const before = this.reply;
    const reply = this.replyOf(update);
    const out = before && before !== reply ? [...this.blocks(before), ...this.endStream()] : [];
    if (!reply.text && kind === "text") this.turn.text = "";
    reply[kind] += content.text;
    if (kind === "text") this.turn.text += content.text;
    if (!this.options.includePartialMessages) return out;
    const stream = this.openStream(reply, out);
    if (stream.kind !== kind) {
      this.endBlock(stream, out);
      stream.kind = kind;
      out.push(this.event(contentBlockStart(stream.block, kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "", signature: "" })));
    }
    out.push(this.event(contentBlockDelta(stream.block, { type: `${kind}_delta`, [kind]: content.text })));
    return out;
  }
  private usage(update: AcpUpdate): SDKMessage[] {
    const reply = this.replyOf(update);
    const meta = update._meta?.forge;
    reply.usage = { input: meta?.input ?? 0, output: meta?.output ?? 0, cache_read: meta?.cache_read ?? 0, cache_write: meta?.cache_write ?? 0, cost: usageCost(update), ttft_ms: meta?.ttft_ms };
    reply.stop = meta?.stop === "end" ? "end_turn" : meta?.stop;
    this.spend({ usage: reply.usage, model: reply.model });
    const out = this.blocks(reply);
    if (this.options.includePartialMessages && !this.streamed.has(reply.id)) this.openStream(reply, out);
    // The reply's tools start next, and belong to its stream.
    return reply.stop === "tool_use" ? out : [...out, ...this.endStream()];
  }
  private toolStart(update: AcpUpdate): SDKMessage[] {
    const id = update.toolCallId ?? randomUUID();
    const { name, input } = toolIdentity(update);
    this.turn.open.add(id);
    const reply = this.replyOf(update);
    const out = [...this.blocks(reply), this.assistant(reply, [{ type: "tool_use", id, name, input }] as BetaMessage["content"])];
    if (!this.options.includePartialMessages || this.streamed.has(reply.id)) return out;
    const events: SDKMessage[] = [];
    const stream = this.openStream(reply, events);
    this.endBlock(stream, events);
    events.push(
      this.event(contentBlockStart(stream.block, { type: "tool_use", id, name, input: {} })),
      this.event(contentBlockDelta(stream.block, { type: "input_json_delta", partial_json: JSON.stringify(input) })),
      this.event(contentBlockStop(stream.block++)),
    );
    return [...events, ...out];
  }
  private toolEnd(update: AcpUpdate, record: EndedCall): SDKMessage[] {
    if (update.status !== "completed" && update.status !== "failed") return [];
    const exited = update.status === "failed" || Number(update.rawOutput?.exitCode ?? 0) !== 0;
    const text = String(update.rawOutput?.output ?? textContent(update) ?? (exited ? "[Request interrupted by user]" : ""));
    const { content, value, failed } = toolResult(record, text, exited);
    // Forge announces a call once its hooks have answered, so one cancelled before that ends without having started.
    const unannounced = !this.turn.open.delete(update.toolCallId ?? "");
    const tool = record?.tool ?? update._meta?.forge?.tool;
    if (unannounced && !tool) return [];
    const started = unannounced ? this.toolStart({ ...update, _meta: { ...update._meta, forge: { ...update._meta?.forge, tool: { name: tool!.name, input: tool!.input } } } }) : [];
    this.turn.open.delete(update.toolCallId ?? "");
    return [...started, ...this.endStream(), {
      type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: update.toolCallId ?? "", content, is_error: failed }] },
      tool_use_result: value, parent_tool_use_id: null, isSynthetic: true, uuid: randomUUID(), session_id: this.sessionId,
    }];
  }
  private replyOf(update: AcpUpdate): Reply {
    const id = update.messageId ?? update._meta?.forge?.messageId ?? this.reply?.id ?? `forge_${randomUUID()}`;
    const model = update._meta?.forge?.model;
    if (this.reply?.id !== id) this.reply = { id, model: model ?? "auto", text: "", thinking: "", said: { text: false, thinking: false } };
    if (model) this.reply.model = model;
    return this.reply;
  }
  /** The finished text and thinking of a reply, once. */
  private blocks(reply: Reply): SDKMessage[] {
    const out: SDKMessage[] = [];
    if (reply.thinking && !reply.said.thinking) {
      reply.said.thinking = true;
      out.push(this.assistant(reply, [{ type: "thinking", thinking: reply.thinking, signature: "" }]));
    }
    if (reply.text && !reply.said.text) {
      reply.said.text = true;
      out.push(this.assistant(reply, [{ type: "text", text: reply.text, citations: null }]));
    }
    return out;
  }
  private assistant(reply: Reply, content: BetaMessage["content"]): SDKAssistantMessage {
    return {
      type: "assistant",
      message: {
        id: reply.id, type: "message", role: "assistant", model: reply.model, content, stop_reason: (reply.stop as BetaMessage["stop_reason"]) ?? null, stop_sequence: null,
        usage: reply.usage ? anthropicUsage(reply.usage) : emptyUsage(),
      } as BetaMessage,
      parent_tool_use_id: null, uuid: randomUUID(), session_id: this.sessionId,
    };
  }
  private openStream(reply: Reply, out: SDKMessage[]): Stream {
    if (this.stream?.reply === reply) return this.stream;
    out.push(...this.endStream());
    this.stream = { reply, block: 0 };
    out.push(this.event(messageStart(this.assistant(reply, []).message)));
    return this.stream;
  }
  private endBlock(stream: Stream, out: SDKMessage[]): void {
    if (!stream.kind) return;
    out.push(this.event(contentBlockStop(stream.block++)));
    stream.kind = undefined;
  }
  private endStream(): SDKMessage[] {
    const { stream } = this;
    if (!stream) return [];
    this.stream = undefined;
    this.streamed.add(stream.reply.id);
    const out: SDKMessage[] = [];
    this.endBlock(stream, out);
    out.push(this.event(messageDelta(stream.reply.stop ?? null, stream.reply.usage ? anthropicUsage(stream.reply.usage) : { output_tokens: 0 })), this.event(MESSAGE_STOP));
    return out;
  }
  private event(event: ReturnType<typeof messageStart>): SDKMessage {
    return { type: "stream_event", event, parent_tool_use_id: null, uuid: randomUUID(), session_id: this.sessionId };
  }
}
export function usageCost(update: AcpUpdate): number {
  return typeof update.cost === "number" ? update.cost : update.cost?.amount ?? update._meta?.forge?.cost ?? 0;
}
function textContent(update: AcpUpdate): string | undefined {
  const { content } = update as { content?: unknown };
  if (!Array.isArray(content)) return undefined;
  return content.map((item) => item?.content?.text ?? "").filter(Boolean).join("\n") || undefined;
}
