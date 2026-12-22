import { describe, expect, test } from "bun:test";
import type { AcpUpdate } from "../acp/types.js";
import type { SDKMessage } from "../types/sdk.js";
import { MessageAssembler } from "./assembler.js";

const text = (messageId: string, value: string): AcpUpdate => ({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: value } });
const usage = (messageId: string, stop: string, input = 10): AcpUpdate => ({ sessionUpdate: "usage_update", messageId, _meta: { forge: { messageId, model: "glm", input, output: 5, cache_read: 0, cache_write: 0, stop } } });
const tool = (messageId: string, toolCallId: string): AcpUpdate => ({ sessionUpdate: "tool_call", toolCallId, messageId, _meta: { forge: { tool: { name: "Bash", input: { command: "pwd" } } } } });
const ended = (toolCallId: string, status: AcpUpdate["status"] = "completed"): AcpUpdate => ({ sessionUpdate: "tool_call_update", toolCallId, status, ...(status === "in_progress" ? {} : { rawOutput: { exitCode: status === "completed" ? 0 : 1, output: "out" } }) });
const play = (assembler: MessageAssembler, ...updates: AcpUpdate[]): SDKMessage[] => updates.flatMap((update) => assembler.update(update));
const kinds = (messages: SDKMessage[]): string[] => messages.map((message) => message.type === "stream_event" ? message.event.type : message.type);
describe("the message assembler", () => {
  test("a reply with tools streams as one message that stops when its first tool ends", () => {
    const messages = play(new MessageAssembler({ includePartialMessages: true }), text("m", "checking"), usage("m", "tool_use"), tool("m", "a"), tool("m", "b"), ended("a", "in_progress"), ended("a"), ended("b"));
    expect(kinds(messages)).toEqual([
      "message_start", "content_block_start", "content_block_delta", "assistant",
      "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "assistant",
      "content_block_start", "content_block_delta", "content_block_stop", "assistant",
      "message_delta", "message_stop", "user", "user",
    ]);
  });
  test("a tool that starts after its message has stopped is reported whole", () => {
    const messages = play(new MessageAssembler({ includePartialMessages: true }), usage("m", "tool_use"), tool("m", "a"), ended("a"), tool("m", "b"), ended("b"));
    expect(kinds(messages).filter((kind) => kind === "message_start")).toHaveLength(1);
    expect(messages.filter((message) => message.type === "assistant").map((message: any) => message.message.content[0].id)).toEqual(["a", "b"]);
  });
  test("the result is the last thing the model said, with every call counted", () => {
    const assembler = new MessageAssembler({});
    play(assembler, text("m1", "I will check"), usage("m1", "tool_use"), tool("m1", "a"), ended("a"), text("m2", "Do"), text("m2", "ne"), usage("m2", "end"));
    assembler.spend({ usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, cost: 1 }, model: "kimi" });
    expect(assembler.result({ prompt: { stopReason: "end_turn" }, startedAt: Date.now(), apiMs: 1 })).toMatchObject({ subtype: "success", result: "Done", usage: { input_tokens: 21 }, total_cost_usd: 1, modelUsage: { glm: { inputTokens: 20 }, kimi: { inputTokens: 1 } } });
  });
  test("what a reply cut short had said is kept", () => {
    const assembler = new MessageAssembler({ includePartialMessages: true });
    play(assembler, text("m", "half a sent"));
    expect(kinds(assembler.settle())).toEqual(["assistant", "content_block_stop", "message_delta", "message_stop"]);
    expect(assembler.settle()).toEqual([]);
  });
  test("a refusal is a result with its own stop reason", () => {
    expect(new MessageAssembler({}).result({ prompt: { stopReason: "refusal", _meta: { forge: { status: "refusal" } } }, startedAt: Date.now(), apiMs: 1 })).toMatchObject({ subtype: "success", stop_reason: "refusal" });
  });
});
