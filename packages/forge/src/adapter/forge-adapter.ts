import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { trace, SpanStatusCode } from "@opentelemetry/api";
import { createTraceparent, logger, type AgentAdapter, type AgentConfig, type StreamHooks, type StreamOptions } from "@astropods/adapter-core";
import type { Options } from "../types/options.js";
import type { SDKMessage, SDKUserMessage } from "../types/sdk.js";
import { warnModelIgnored } from "../options.js";
import { ConversationStore } from "./conversation-store.js";
import { SessionPool } from "./session-pool.js";

export type ForgeAdapterConfiguration = {
  name: string;
  options?: Omit<Options, "resume" | "continue" | "abortController" | "forge" | number | symbol> & { forge?: Options["forge"] };
  dataDir?: string;
  idleTtlMs?: number;
  maxProcesses?: number;
};
export class ForgeAdapter implements AgentAdapter {
  readonly name: string;
  private readonly pool: SessionPool;
  private readonly options: NonNullable<ForgeAdapterConfiguration["options"]>;
  constructor(config: ForgeAdapterConfiguration) {
    this.name = config.name;
    this.options = config.options ?? {};
    const dataDir = config.dataDir ?? "/data";
    const store = new ConversationStore(dataDir);
    this.pool = new SessionPool(this.options, store, join(dataDir, "forge", "sessions"), config.idleTtlMs, config.maxProcesses);
  }
  getConfig(): AgentConfig {
    const tools = Object.entries(this.options?.mcpServers ?? {}).map(([name]) => ({
      name: `mcp__${name}`,
      title: name,
      description: `Tools provided by the ${name} MCP server`,
      type: "other" as const,
    }));
    return {
      systemPrompt: systemPromptText(this.options?.systemPrompt),
      tools,
      models: ["auto"],
      supportsHistory: false,
    };
  }
  async stream(prompt: string, hooks: StreamHooks, options: StreamOptions): Promise<void> {
    await trace.getTracer("@astropods/adapter-forge").startActiveSpan(this.name, async (span) => {
      const context = span.spanContext();
      hooks.onTraceContext?.({ traceparent: createTraceparent(context) });
      span.setAttribute("langfuse.user.id", options.userId || "anonymous");
      span.setAttribute("langfuse.session.id", options.conversationId);
      span.setAttribute("langfuse.trace.input", prompt);
      let output = "";
      try {
        warnModelIgnored(options.model !== undefined);
        const content = await promptBlocks(prompt, options);
        const message: SDKUserMessage = {
          type: "user",
          message: { role: "user", content },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: options.conversationId,
        };
        const result = await this.pool.run(options.conversationId, message, (update) => {
          emitStatus(update, hooks);
          // What a sub-agent writes is for the agent that started it, not for the person.
          if ("parent_tool_use_id" in update && update.parent_tool_use_id) return;
          if (update.type === "stream_event" && update.event.type === "content_block_delta" && update.event.delta.type === "text_delta") {
            output += update.event.delta.text;
            hooks.onChunk(update.event.delta.text);
          }
          if (update.type === "assistant" && !this.options?.includePartialMessages) {
            for (const block of update.message.content) {
              if (block.type === "text") {
                output += block.text;
                hooks.onChunk(block.text);
              }
            }
          }
        }, options.signal);
        if (options.signal?.aborted) throw abortError();
        if (result.type === "result" && result.is_error) {
          throw new Error(result.subtype === "success" ? result.result : result.errors.join("\n"));
        }
        span.setAttribute("langfuse.trace.output", output);
        hooks.onFinish();
      } catch (error) {
        const e = error instanceof Error ? error : new Error(String(error));
        span.recordException(e);
        span.setStatus({ code: SpanStatusCode.ERROR, message: e.message });
        span.setAttribute("langfuse.trace.output", output);
        hooks.onError(e);
      } finally {
        span.end();
      }
    });
  }
  async close(): Promise<void> { await this.pool.closeAll(); }
  /** Test/diagnostic hook: number of ACP process initializations for a warm conversation. */
  warmProcessCount(conversationId: string): number { return this.pool.warmInitCount(conversationId); }
}
function emitStatus(message: SDKMessage, hooks: StreamHooks): void {
  if (message.type === "user" && Array.isArray(message.message.content) && message.message.content.some((block) => typeof block === "object" && block.type === "tool_result")) {
    hooks.onStatusUpdate({ status: "ANALYZING", customMessage: "Finished tool call" });
    return;
  }
  if (message.type === "stream_event") {
    if (message.event.type === "content_block_delta" && message.event.delta.type === "thinking_delta") hooks.onStatusUpdate({ status: "THINKING" });
    if (message.event.type === "content_block_delta" && message.event.delta.type === "text_delta") hooks.onStatusUpdate({ status: "GENERATING" });
    return;
  }
  if (message.type !== "assistant") return;
  for (const block of message.message.content) {
    if (block.type === "thinking") hooks.onStatusUpdate({ status: "THINKING" });
    if (block.type === "text") hooks.onStatusUpdate({ status: "GENERATING" });
    if (block.type === "tool_use") {
      hooks.onStatusUpdate({
        status: block.name === "WebSearch" ? "SEARCHING" : "PROCESSING",
        customMessage: `Running ${block.name}`,
      });
    }
  }
}
async function promptBlocks(prompt: string, options: StreamOptions): Promise<any[]> {
  const blocks: any[] = [{ type: "text", text: prompt }];
  for (const image of options.images ?? []) {
    const media = image.mimeType ?? image.url.match(/^data:([^;,]+)/)?.[1];
    if (!media || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(media)) {
      logger.warn(`Skipping image ${image.name}: forge accepts png, jpeg, gif and webp`);
      continue;
    }
    const data = image.url.startsWith("data:") ? image.url.split(",", 2)[1] : Buffer.from(await (await fetch(image.url)).arrayBuffer()).toString("base64");
    blocks.push({ type: "image", source: { type: "base64", media_type: media, data } });
  }
  for (const attachment of options.attachments ?? []) {
    const uri = attachment.path ? pathToFileUrl(attachment.path) : `attachment://${encodeURIComponent(attachment.key)}`;
    blocks.push({ type: "resource_link", uri, name: attachment.name, mimeType: attachment.mimeType });
  }
  return blocks;
}
function pathToFileUrl(path: string): string {
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}
function systemPromptText(prompt: Options["systemPrompt"] | unknown): string {
  if (typeof prompt === "string") return prompt;
  if (Array.isArray(prompt)) return prompt.join("\n\n");
  return typeof prompt === "object" && prompt !== null && "append" in prompt && typeof prompt.append === "string" ? prompt.append : "";
}
function abortError(): Error {
  return Object.assign(new Error("The conversation was aborted"), { name: "AbortError" });
}
