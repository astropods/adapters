import { randomUUID } from "node:crypto";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { AcpPromptResult, AcpUpdate, ForgeUsage } from "../acp/types.js";
import type { NormalizedOptions } from "../options.js";
import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKPermissionDenial,
  SDKUserMessage,
} from "../types/sdk.js";
import { toolIdentity } from "./tools.js";
import { buildResult, emptyUsage } from "./result.js";
import {
  MESSAGE_STOP,
  contentBlockDelta,
  contentBlockStart,
  contentBlockStop,
  messageDelta,
  messageStart,
} from "./stream-events.js";

export type AssembledTurn = {
  text: string;
  lastText: string;
  usages: { usage: ForgeUsage; model?: string }[];
  denials: SDKPermissionDenial[];
  externalUsages: { usage: ForgeUsage; model?: string }[];
};
type ModelMessage = {
  id: string;
  model: string;
  text: string;
  thinking: string;
  tools: { id: string; name: string; input: Record<string, unknown>; emitted: boolean }[];
  textEmitted: boolean;
  thinkingEmitted: boolean;
  usage?: ForgeUsage;
  stop?: string;
};
export class MessageAssembler {
  private readonly models = new Map<string, ModelMessage>();
  private current?: ModelMessage;
  private currentStream?: { messageId: string; block: number; kind?: "text" | "thinking" | "tool" };
  private turn: AssembledTurn = { text: "", lastText: "", usages: [], denials: [], externalUsages: [] };
  private readonly finishedTools = new Set<string>();
  private sessionId = "";
  constructor(private readonly options: NormalizedOptions) {}
  setSession(sessionId: string): void {
    this.sessionId = sessionId;
    for (const model of this.models.values()) model.textEmitted = false;
  }
  get transcript(): AssembledTurn { return this.turn; }
  recordDenial(update: AcpUpdate, input?: Record<string, unknown>): void {
    const tool = toolIdentity(update);
    const key = update.toolCallId ?? "";
    if (this.turn.denials.some((denial) => denial.tool_use_id === key)) return;
    this.turn.denials.push({ tool_name: tool.name, tool_use_id: key, tool_input: input ?? tool.input });
  }
  addExternalUsage(usages: { usage: ForgeUsage; model?: string }[]): void {
    this.turn.externalUsages.push(...usages);
    this.turn.usages.push(...usages);
  }
  agentToolResult(id: string, result: { agentId: string; content: string }): SDKMessage {
    return this.toolResultMessage(id, result, false);
  }
  replaceToolResult(id: string, output: unknown, isError: boolean): SDKMessage {
    return this.toolResultMessage(id, output, isError);
  }
  beginTurn(): void {
    this.turn = { text: "", lastText: "", usages: [], denials: [], externalUsages: [] };
    this.finishedTools.clear();
    this.closeStream();
  }
  beginContinuation(): void {
    this.turn.text = "";
    this.turn.lastText = "";
    this.closeStream();
  }
  update(update: AcpUpdate, mcpResult?: unknown): SDKMessage[] {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": return this.chunk(update, "text");
      case "agent_thought_chunk": return this.chunk(update, "thinking");
      case "tool_call": return this.toolStart(update);
      case "tool_call_update": return this.toolEnd(update, mcpResult);
      case "usage_update": return this.usage(update);
      default: return [];
    }
  }
  result(prompt: AcpPromptResult, startedAt: number, apiMs: number, budgetExceeded: boolean, structuredOutput?: unknown, errors?: string[]): SDKMessage {
    return buildResult({
      prompt,
      sessionId: this.sessionId,
      startedAt,
      apiMs,
      usages: this.turn.usages,
      text: this.turn.lastText || this.turn.text,
      denials: this.turn.denials,
      budgetExceeded,
      structuredOutput,
      errors,
    });
  }
  private chunk(update: AcpUpdate, kind: "text" | "thinking"): SDKMessage[] {
    const content = update.content;
    if (!content || content.type !== "text") return [];
    const id = messageId(update);
    const model = this.model(id, update._meta?.forge?.model);
    if (model.text.length === 0 && model.thinking.length === 0 && model.tools.length === 0) this.turn.lastText = "";
    model[kind] += content.text;
    if (kind === "text") {
      this.turn.text += content.text;
      this.turn.lastText += content.text;
    }
    const complete = this.completeBlocks(model, kind, content.text);
    const stream = this.options.includePartialMessages
      ? this.streamDelta(model, kind, content.text, update)
      : [];
    return [...complete, ...stream];
  }
  private toolStart(update: AcpUpdate): SDKMessage[] {
    const id = update.toolCallId ?? randomUUID();
    const tool = toolIdentity(update);
    const model = this.model(update.messageId ?? update._meta?.forge?.messageId ?? this.current?.id ?? "forge_message_0", update._meta?.forge?.model);
    model.tools.push({ id, name: tool.name, input: tool.input, emitted: false });
    const messages = this.flushModel(model);
    if (this.options.includePartialMessages) {
      messages.push(...this.streamTool(model, model.tools.at(-1)!));
    }
    if (update.status === "failed") this.denial(id, tool.name, tool.input);
    return messages;
  }
  private toolEnd(update: AcpUpdate, mcpResult?: unknown): SDKMessage[] {
    const id = update.toolCallId ?? "";
    const terminal = update.status === "completed" || update.status === "failed" || update.rawOutput !== undefined;
    if (!terminal) return [];
    const exitCode = Number(update.rawOutput?.exitCode ?? (update.status === "completed" ? 0 : 1));
    const isError = update.status === "failed" || exitCode !== 0;
    const rawText = String(update.rawOutput?.output ?? textContent(update) ?? (isError ? "[interrupted]" : ""));
    const content = mcpResult !== undefined ? mcpResult : rawText;
    return [this.toolResultMessage(id, content, isError, mcpResult)];
  }
  private usage(update: AcpUpdate): SDKMessage[] {
    const id = messageId(update);
    const model = this.model(id, update._meta?.forge?.model);
    model.model = update._meta?.forge?.model ?? model.model;
    const usage: ForgeUsage = {
      input: update._meta?.forge?.input ?? 0,
      output: update._meta?.forge?.output ?? 0,
      cache_read: update._meta?.forge?.cache_read ?? 0,
      cache_write: update._meta?.forge?.cache_write ?? 0,
      cost: usageCost(update),
      ttft_ms: update._meta?.forge?.ttft_ms,
    };
    model.usage = usage;
    model.stop = update._meta?.forge?.stop;
    this.turn.usages.push({ usage, model: model.model });
    return [...this.flushModel(model), ...this.closeStream(model)];
  }
  private model(id: string, name?: string): ModelMessage {
    let model = this.models.get(id) ?? (id === "forge_message_0" ? this.current : undefined);
    if (!model) {
      model = { id, model: name ?? "auto", text: "", thinking: "", tools: [], textEmitted: false, thinkingEmitted: false };
      this.models.set(id, model);
    }
    if (name) model.model = name;
    this.current = model;
    return model;
  }
  private completeBlocks(_model: ModelMessage, _kind: "text" | "thinking", _text: string): SDKMessage[] {
    // Deltas are buffered until flushModel: emitting the first chunk as a complete
    // assistant message would silently drop every later delta.
    return [];
  }
  private flushModel(model: ModelMessage): SDKMessage[] {
    const messages: SDKMessage[] = [];
    if (model.thinking && !model.thinkingEmitted) {
      model.thinkingEmitted = true;
      messages.push(this.assistant(model, [{ type: "thinking", thinking: model.thinking, signature: "" } as any]));
    }
    if (model.text && !model.textEmitted) {
      model.textEmitted = true;
      messages.push(this.assistant(model, [{ type: "text", text: model.text, citations: null }]));
    }
    for (const tool of model.tools.filter((t) => !t.emitted)) {
      tool.emitted = true;
      messages.push(this.assistant(model, [{ type: "tool_use", id: tool.id, name: tool.name, input: tool.input }]));
    }
    return messages;
  }
  private assistant(model: ModelMessage, content: BetaMessage["content"]): SDKAssistantMessage {
    const usage = model.usage;
    return {
      type: "assistant",
      message: {
        id: model.id,
        type: "message",
        role: "assistant",
        model: model.model,
        content,
        stop_reason: model.stop as BetaMessage["stop_reason"] ?? null,
        stop_sequence: null,
        usage: usage ? {
          input_tokens: usage.input,
          output_tokens: usage.output,
          cache_creation_input_tokens: usage.cache_write,
          cache_read_input_tokens: usage.cache_read,
          server_tool_use: null,
          service_tier: null,
        } : emptyUsage(),
      } as BetaMessage,
      parent_tool_use_id: null,
      uuid: randomUUID(),
      session_id: this.sessionId,
    };
  }
  private streamDelta(model: ModelMessage, kind: "text" | "thinking", text: string, update: AcpUpdate): SDKMessage[] {
    const out: SDKMessage[] = [];
    if (!this.currentStream || this.currentStream.messageId !== model.id) {
      out.push(...this.closeStream());
      out.push(this.stream(model, messageStart(this.assistant(model, []).message)));
      this.currentStream = { messageId: model.id, block: 0 };
    }
    const stream = this.currentStream!;
    const currentKind = stream.kind;
    if (currentKind !== kind) {
      if (currentKind) out.push(this.stream(model, contentBlockStop(stream.block)));
      stream.block += currentKind ? 1 : 0;
      stream.kind = kind;
      const block = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
      out.push(this.stream(model, contentBlockStart(stream.block, block)));
    }
    out.push(this.stream(model, contentBlockDelta(stream.block, { type: `${kind}_delta`, [kind === "text" ? "text" : "thinking"]: text })));
    if (update._meta?.forge?.stop) model.stop = update._meta.forge.stop;
    return out;
  }
  private streamTool(model: ModelMessage, tool: { id: string; name: string; input: Record<string, unknown> }): SDKMessage[] {
    const out: SDKMessage[] = [];
    if (!this.currentStream || this.currentStream.messageId !== model.id) {
      out.push(this.stream(model, messageStart(this.assistant(model, []).message)));
      this.currentStream = { messageId: model.id, block: 0 };
    }
    const stream = this.currentStream!;
    if (stream.kind) {
      out.push(this.stream(model, contentBlockStop(stream.block)));
      if (stream.kind !== "tool") stream.block++;
    }
    stream.kind = "tool";
    out.push(this.stream(model, contentBlockStart(stream.block, { type: "tool_use", id: tool.id, name: tool.name, input: {} })));
    out.push(this.stream(model, contentBlockDelta(stream.block, { type: "input_json_delta", partial_json: JSON.stringify(tool.input) })));
    out.push(this.stream(model, contentBlockStop(stream.block)));
    stream.block++;
    stream.kind = undefined;
    return out;
  }
  private closeStream(model?: ModelMessage): SDKMessage[] {
    const stream = this.currentStream;
    if (!stream) return [];
    this.currentStream = undefined;
    const owner = model ?? this.models.get(stream.messageId) ?? this.current;
    if (!owner) return [];
    const out: SDKMessage[] = [];
    if (stream.kind) out.push(this.stream(owner, contentBlockStop(stream.block)));
    out.push(this.stream(owner, messageDelta(owner.stop ?? null, { output_tokens: owner.usage?.output ?? 0 })));
    out.push(this.stream(owner, MESSAGE_STOP));
    return out;
  }
  private stream(model: ModelMessage, event: any): SDKPartialAssistantMessage {
    return { type: "stream_event", event, parent_tool_use_id: null, uuid: randomUUID(), session_id: this.sessionId };
  }
  updateToolInput(id: string, input: Record<string, unknown>): SDKMessage[] {
    const model = [...this.models.values()].find((candidate) => candidate.tools.some((tool) => tool.id === id));
    const tool = model?.tools.find((entry) => entry.id === id);
    if (!model || !tool || JSON.stringify(tool.input) === JSON.stringify(input)) return [];
    tool.input = input;
    // ACP has already shown the model's original request; the terminal
    // correction makes the input that actually ran explicit.
    return [this.assistant(model, [{ type: "tool_use", id, name: tool.name, input }])];
  }
  private denial(id: string, name: string, input: Record<string, unknown>): void {
    if (!this.turn.denials.some((denial) => denial.tool_use_id === id)) this.turn.denials.push({ tool_name: name, tool_use_id: id, tool_input: input });
  }
  private toolResultMessage(id: string, content: unknown, isError: boolean, mcpResult?: unknown): SDKUserMessage {
    const rich = mcpResult && typeof mcpResult === "object" && "content" in mcpResult ? (mcpResult as any).content : content;
    const blocks = typeof rich === "string" || Array.isArray(rich) ? rich : rich === undefined ? "" : JSON.stringify(rich);
    return {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: blocks as any, is_error: isError }] },
      tool_use_result: content,
      parent_tool_use_id: null,
      isSynthetic: true,
      uuid: randomUUID(),
      session_id: this.sessionId,
    };
  }
}
function messageId(update: AcpUpdate): string {
  return update.messageId ?? update._meta?.forge?.messageId ?? "forge_message_0";
}
export function usageCost(update: AcpUpdate): number {
  return typeof update.cost === "number" ? update.cost : update.cost?.amount ?? update._meta?.forge?.cost ?? update._meta?.forge?.usage?.cost ?? 0;
}
function textContent(update: AcpUpdate): string | undefined {
  const content = (update as any).content;
  if (!Array.isArray(content)) return undefined;
  return content.map((item) => item?.content?.text ?? "").filter(Boolean).join("\n");
}
