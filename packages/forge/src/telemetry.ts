import { context, trace, SpanStatusCode, type Context, type Span } from "@opentelemetry/api";
import { getOrCreateAstroTracerProvider } from "@astropods/adapter-core";
import type { AcpUpdate } from "./acp/types.js";
import { toolIdentity } from "./mapping/tools.js";
import type { SDKMessage } from "./types/sdk.js";

const provider = getOrCreateAstroTracerProvider();
const tracer = provider?.getTracer("@astropods/adapter-forge") ?? trace.getTracer("@astropods/adapter-forge");
type Totals = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** One AGENT span per turn, with each model call and each tool under it, in the OpenInference vocabulary. */
export class ForgeTelemetry {
  private caller: Context = context.active();
  private agent?: Span;
  private sessionId = "";
  private totals: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private readonly llms = new Map<string, Span>();
  private readonly tools = new Map<string, Span>();
  /** Opens the first turn's span where the caller starts iterating, so it joins the caller's trace and can be found from there before anything has run. */
  open(): void {
    this.caller = context.active();
    this.begin("");
  }
  begin(input: string): void {
    if (!this.agent) {
      this.totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      this.agent = tracer.startSpan("ForgeAgent.query", { attributes: { "openinference.span.kind": "AGENT", "llm.provider": "forge", ...(this.sessionId ? { "session.id": this.sessionId } : {}) } }, this.caller);
    }
    if (input) this.agent.setAttribute("input.value", input);
  }
  setSession(sessionId: string): void {
    this.sessionId = sessionId;
    this.agent?.setAttribute("session.id", sessionId);
  }
  update(update: AcpUpdate): void {
    const meta = update._meta?.forge;
    const id = update.messageId ?? meta?.messageId;
    if ((update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") && id) this.llm(id);
    if (update.sessionUpdate === "usage_update" && id) {
      const span = this.llm(id);
      const call = { input: meta?.input ?? 0, output: meta?.output ?? 0, cacheRead: meta?.cache_read ?? 0, cacheWrite: meta?.cache_write ?? 0 };
      setUsage(span, call);
      span.setAttribute("llm.model_name", meta?.model ?? "auto");
      span.end();
      this.llms.delete(id);
      for (const key of Object.keys(call) as (keyof Totals)[]) this.totals[key] += call[key];
      if (this.agent) {
        setUsage(this.agent, this.totals);
        this.agent.setAttribute("llm.model_name", meta?.model ?? "auto");
      }
    }
    const call = update.toolCallId;
    if (update.sessionUpdate === "tool_call" && call) {
      const { name, input } = toolIdentity(update);
      this.tools.set(call, this.child(`ForgeTool.${name}`, { "openinference.span.kind": "TOOL", "tool.name": name, "tool.parameters": JSON.stringify(input) }));
    }
    if (update.sessionUpdate === "tool_call_update" && call && (update.status === "completed" || update.status === "failed")) {
      const span = this.tools.get(call);
      if (update.status === "failed") span?.setStatus({ code: SpanStatusCode.ERROR, message: "tool failed" });
      span?.end();
      this.tools.delete(call);
    }
  }
  finish(message: SDKMessage): void {
    if (!this.agent || message.type !== "result") return;
    this.agent.setAttribute("output.value", message.subtype === "success" ? message.result : message.errors.join("\n"));
    this.agent.setAttribute("total.cost_usd", message.total_cost_usd);
    this.agent.setAttribute("forge.result_subtype", message.subtype);
    if (message.is_error) this.agent.setStatus({ code: SpanStatusCode.ERROR, message: message.subtype });
  }
  end(error?: Error): void {
    for (const span of [...this.llms.values(), ...this.tools.values()]) span.end();
    this.llms.clear();
    this.tools.clear();
    if (error) {
      this.agent?.recordException(error);
      this.agent?.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
    }
    this.agent?.end();
    this.agent = undefined;
  }
  private llm(id: string): Span {
    let span = this.llms.get(id);
    if (!span) this.llms.set(id, span = this.child("ForgeLLM", { "openinference.span.kind": "LLM", "llm.message_id": id }));
    return span;
  }
  private child(name: string, attributes: Record<string, string>): Span {
    const parent = this.agent ? trace.setSpan(this.caller, this.agent) : this.caller;
    return tracer.startSpan(name, { attributes: { ...attributes, ...(this.sessionId ? { "session.id": this.sessionId } : {}) } }, parent);
  }
}
function setUsage(span: Span, { input, output, cacheRead, cacheWrite }: Totals): void {
  span.setAttribute("llm.token_count.prompt", input);
  span.setAttribute("llm.token_count.completion", output);
  span.setAttribute("llm.token_count.prompt_details.cache_read", cacheRead);
  span.setAttribute("llm.token_count.prompt_details.cache_write", cacheWrite);
  span.setAttribute("llm.token_count.total", input + output + cacheRead + cacheWrite);
}
