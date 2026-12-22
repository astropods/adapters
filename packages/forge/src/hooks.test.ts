import { describe, expect, test } from "bun:test";
import { HookDispatcher, contexts, denialDecision, preToolDecision, stopDecision, updatedToolOutput } from "./hooks.js";
import { normalizeOptions } from "./options.js";

describe("factory hook outputs", () => {
  test("PreToolUse applies updates, allows, and makes a later deny win", () => {
    expect(preToolDecision([
      { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { safe: true }, additionalContext: "context" } },
      { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "not allowed" } },
    ])).toEqual({ block: true, allow: false, reason: "not allowed", updatedInput: { safe: true }, additionalContext: "context" });
  });
  test("an explicit ask supersedes an earlier allow", () => {
    expect(preToolDecision([
      { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } },
      { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } },
    ]).allow).toBe(false);
  });
  test("denial retry, post output, and contexts use hookSpecificOutput", () => {
    expect(denialDecision([{ hookSpecificOutput: { hookEventName: "PermissionDenied", retry: true } }])).toEqual({ retry: true });
    expect(updatedToolOutput([{ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: { redacted: true } } }], "raw")).toEqual({ redacted: true });
    expect(contexts([{ hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext: "notice" } }])).toEqual(["notice"]);
  });
  test("PreToolUse callback failure denies closed and other hooks honor onFailure", async () => {
    const options = normalizeOptions({ hooks: {
      PreToolUse: [{ hooks: [async () => { throw new Error("pre failed"); }] }],
      Stop: [{ hooks: [async () => { throw new Error("stop failed"); }] }],
      PostToolUse: [{ onFailure: "block", hooks: [async () => { throw new Error("post failed"); }] }],
    } });
    const input = { hook_event_name: "PreToolUse", session_id: "s", transcript_path: "t", cwd: "/tmp", tool_name: "Bash", tool_input: {}, tool_use_id: "call" } as const;
    const denied = preToolDecision(await new HookDispatcher(options, new AbortController().signal).run("PreToolUse", input, "call", "Bash"));
    expect(denied).toMatchObject({ block: true, allow: false, reason: "Hook PreToolUse failed: pre failed" });
    expect(await new HookDispatcher(options, new AbortController().signal).run("Stop", { ...input, hook_event_name: "Stop", stop_hook_active: false })).toEqual([]);
    expect(await new HookDispatcher(options, new AbortController().signal).run("PostToolUse", { ...input, hook_event_name: "PostToolUse", tool_response: "" }, "call", "Bash")).toHaveLength(1);
  });
  test("Stop block continues with a reason; continue false ends the turn", () => {
    expect(stopDecision([{ decision: "block", reason: "read the new message" }])).toEqual({ context: "read the new message" });
    expect(stopDecision([{ continue: false, stopReason: "drain" }])).toEqual({ block: true, reason: "drain" });
  });
});
