import { describe, expect, test } from "bun:test";
import { assistantError, compactBoundary, terminalReason } from "./message-extensions.js";

describe("SDK 0.3.347 message extensions", () => {
  test("terminal reasons preserve forge detail and infer hook/API/budget completion", () => {
    expect(terminalReason({ stopReason: "end_turn", _meta: { forge: { terminal_reason: "image_error" } } })).toBe("image_error");
    expect(terminalReason({ stopReason: "end_turn", _meta: { forge: { status: "hook_stopped" } } })).toBe("hook_stopped");
    expect(terminalReason({ stopReason: "end_turn", _meta: { forge: { status: "error" } } })).toBe("api_error");
    expect(terminalReason({ stopReason: "max_turn_requests", _meta: { forge: { status: "max_turns" } } })).toBe("max_turns");
    expect(terminalReason({ stopReason: "end_turn", _meta: { forge: { status: "done" } } })).toBe("completed");
  });
  test("model API failures become typed assistant messages", () => {
    const error = assistantError("session", Object.assign(new Error("rate limited"), { status: 429 }));
    expect(error.type).toBe("assistant");
    expect(error.error).toBe("rate_limit");
    expect(error.message.content[0]).toMatchObject({ type: "text", text: "rate limited" });
    expect(error.message.usage.input_tokens).toBe(0);
    expect(assistantError("session", new Error("failed"), "message").message.id).toBe("message");
  });
  test("compact boundaries use compact_metadata with both token counts", () => {
    expect(compactBoundary({ sessionUpdate: "compact_boundary", _meta: { forge: { trigger: "auto", pre_tokens: 190_000, post_tokens: 20_000, duration_ms: 17 } } }, "session")).toMatchObject({
      type: "system", subtype: "compact_boundary", session_id: "session",
      compact_metadata: { trigger: "auto", pre_tokens: 190_000, post_tokens: 20_000, duration_ms: 17 },
    });
    expect(compactBoundary({ sessionUpdate: "usage_update" }, "session")).toBeUndefined();
  });
});
