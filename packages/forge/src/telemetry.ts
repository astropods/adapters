import { context, trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import { getOrCreateAstroTracerProvider } from "@astropods/adapter-core";
import type { AcpUpdate } from "./acp/types.js";
import { toolIdentity } from "./mapping/tools.js";
import type { SDKMessage } from "./types/sdk.js";

const provider = getOrCreateAstroTracerProvider();
const tracer = provider?.getTracer("@astropods/adapter-forge") ?? trace.getTracer("@astropods/adapter-forge");
export class ForgeTelemetry {
  private agent?: Span;
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private readonly llms = new Map<string, { span: Span; started: number }>();
  private readonly tools = new Map<string, Span>();
  start(input: string): void {
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.cacheRead = 0;
    this.cacheWrite = 0;
    const span = tracer.startSpan("ForgeAgent.query", {
      attributes: { "openinference.span.kind": "AGENT", "input.value": input },
    }, context.active());
    this.agent = span;
  }
  beginIteration(): void {
    if (!this.agent) this.start("");
  }
  setInput(input: string): void {
    this.agent?.setAttribute("input.value", input);
  }
  update(update: AcpUpdate): void {
    const id = update.messageId ?? update._meta?.forge?.messageId;
    if ((update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") && id && !this.llms.has(id)) {
      const span = tracer.startSpan(`ForgeLLM.${id}`, { attributes: { "openinference.span.kind": "LLM", "llm.model_name": this.agentModel(), "session.id": this.sessionId } });
      this.llms.set(id, { span, started: Date.now() });
    }
    if (update.sessionUpdate === "usage_update" && id) {
      const llm = this.llms.get(id);
      if (llm) {
        setUsage(llm.span, update._meta?.forge?.input, update._meta?.forge?.output, update._meta?.forge?.cache_read, update._meta?.forge?.cache_write);
        llm.span.setAttribute("llm.model_name", update._meta?.forge?.model ?? this.agentModel());
        llm.span.end();
        this.llms.delete(id);
      }
      this.inputTokens += update._meta?.forge?.input ?? 0;
      this.outputTokens += update._meta?.forge?.output ?? 0;
      this.cacheRead += update._meta?.forge?.cache_read ?? 0;
      this.cacheWrite += update._meta?.forge?.cache_write ?? 0;
      setUsage(this.agent, this.inputTokens, this.outputTokens, this.cacheRead, this.cacheWrite);
    }
    if (update.sessionUpdate === "tool_call" && update.toolCallId) {
      const tool = toolIdentity(update);
      const span = tracer.startSpan(`ForgeTool.${tool.name}`, {
        attributes: {
          "openinference.span.kind": "TOOL",
          "tool.name": tool.name,
          "tool.parameters": JSON.stringify(tool.input),
        },
      });
      this.tools.set(update.toolCallId, span);
    }
    if (update.sessionUpdate === "tool_call_update" && update.toolCallId && (update.status === "completed" || update.status === "failed")) {
      const span = this.tools.get(update.toolCallId);
      if (span) {
        if (update.status === "failed") span.setStatus({ code: SpanStatusCode.ERROR, message: "tool failed" });
        span.end();
        this.tools.delete(update.toolCallId);
      }
    }
  }
  finish(result: SDKMessage): void {
    if (!this.agent) return;
    if (result.type === "assistant") this.agent.setAttribute("output.value", textOf(result.message.content));
    if (result.type === "result") {
      this.agent.setAttribute("output.value", result.subtype === "success" ? result.result : result.errors.join("\n"));
      this.agent.setAttribute("total.cost_usd", result.total_cost_usd);
      this.agent.setAttribute("forge.result_subtype", result.subtype);
      if (result.is_error) this.agent.setStatus({ code: SpanStatusCode.ERROR, message: result.subtype });
    }
  }
  end(error?: unknown): void {
    for (const { span } of this.llms.values()) span.end();
    for (const span of this.tools.values()) span.end();
    this.llms.clear();
    this.tools.clear();
    if (this.agent) {
      if (error) {
        const e = error instanceof Error ? error : new Error(String(error));
        this.agent.recordException(e);
        this.agent.setStatus({ code: SpanStatusCode.ERROR, message: e.message });
      }
      this.agent.end();
      this.agent = undefined;
    }
  }
  setModel(model: string, providerId?: string): void {
    this.model = model;
    this.agent?.setAttribute("llm.model_name", model);
    this.agent?.setAttribute("llm.provider", providerId ?? "forge");
  }
  setSession(sessionId: string): void {
    this.sessionId = sessionId;
    this.agent?.setAttribute("session.id", sessionId);
  }
  private agentModel(): string { return this.model ?? "forge"; }
  private model?: string;
  private sessionId = "";
}
function setUsage(span: Span | undefined, input = 0, output = 0, cacheRead = 0, cacheWrite = 0): void {
  if (!span) return;
  // Per-model-call spans are set directly. The AGENT span is accumulated by
  // ForgeTelemetry, which owns all calls in this user turn.
  span.setAttribute("llm.token_count.prompt", input);
  span.setAttribute("llm.token_count.completion", output);
  span.setAttribute("llm.token_count.prompt_details.cache_read", cacheRead);
  span.setAttribute("llm.token_count.prompt_details.cache_write", cacheWrite);
  span.setAttribute("llm.token_count.total", input + output + cacheRead + cacheWrite);
}
function textOf(content: Array<{ type: string; text?: string }>): string {
  return content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
}
