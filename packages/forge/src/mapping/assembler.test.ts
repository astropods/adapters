import { describe, expect, test } from "bun:test";
import { MessageAssembler } from "./assembler.js";
import { normalizeOptions } from "../options.js";

describe("assembler", () => {
  test("does not close a tool on in_progress", () => {
    const assembler = new MessageAssembler(normalizeOptions());
    assembler.setSession("s");
    expect(assembler.update({ sessionUpdate: "tool_call", toolCallId: "c", messageId: "m", rawInput: { command: "pwd" } })).toHaveLength(1);
    expect(assembler.update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "in_progress" })).toHaveLength(0);
    expect(assembler.update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", rawOutput: { exitCode: 0, output: "/tmp" } })).toHaveLength(1);
  });
  test("parallel tool results close the stream only after all finish", () => {
    const assembler = new MessageAssembler(normalizeOptions({ includePartialMessages: true }));
    assembler.setSession("s");
    for (const id of ["a", "b"]) assembler.update({ sessionUpdate: "tool_call", toolCallId: id, messageId: "m", rawInput: { command: "pwd" } });
    const first = assembler.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed", rawOutput: { exitCode: 0, output: "a" } });
    expect(first.some((m) => m.type === "stream_event" && m.event.type === "message_stop")).toBe(false);
    const second = assembler.update({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed", rawOutput: { exitCode: 0, output: "b" } });
    expect(second.some((m) => m.type === "stream_event" && m.event.type === "message_stop")).toBe(false);
    const usage = assembler.update({ sessionUpdate: "usage_update", messageId: "m", _meta: { forge: { messageId: "m", input: 10, output: 5, cache_read: 0, cache_write: 0, stop: "tool_use" } } });
    expect(usage.some((m) => m.type === "stream_event" && m.event.type === "message_stop")).toBe(true);
    expect(usage.filter((m) => m.type === "stream_event" && m.event.type === "message_start")).toHaveLength(0);
  });
  test("text to tool uses monotonically increasing block indices", () => {
    const assembler = new MessageAssembler(normalizeOptions({ includePartialMessages: true }));
    assembler.setSession("s");
    const events = [
      ...assembler.update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "checking" } }),
      ...assembler.update({ sessionUpdate: "tool_call", toolCallId: "c", messageId: "m", rawInput: { command: "pwd" } }),
    ].filter((m) => m.type === "stream_event");
    const starts = events.filter((m) => m.type === "stream_event" && m.event.type === "content_block_start").map((m: any) => m.event.index);
    expect(starts).toEqual([0, 1]);
  });
  test("result text is the final assistant text, not all text concatenated", () => {
    const assembler = new MessageAssembler(normalizeOptions());
    assembler.setSession("s");
    assembler.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "I will check" } });
    assembler.update({ sessionUpdate: "usage_update", messageId: "m1", _meta: { forge: { messageId: "m1", input: 1, output: 1, cache_read: 0, cache_write: 0 } } });
    assembler.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Done" } });
    expect(assembler.result({ stopReason: "end_turn" }, Date.now(), 1, false)).toMatchObject({ subtype: "success", result: "Done" });
  });
  test("refusal result has Claude stop_reason refusal", () => {
    const assembler = new MessageAssembler(normalizeOptions());
    assembler.setSession("s");
    const result = assembler.result({ stopReason: "refusal", _meta: { forge: { status: "refusal" } } }, Date.now(), 1, false);
    expect(result).toMatchObject({ type: "result", subtype: "success", stop_reason: "refusal" });
  });
});
