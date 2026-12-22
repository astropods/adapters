import { describe, expect, test } from "bun:test";
import { contexts, denialDecision, preToolDecision, stopDecision, updatedToolOutput } from "./hooks.js";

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
  test("Stop block continues with a reason; continue false ends the turn", () => {
    expect(stopDecision([{ decision: "block", reason: "read the new message" }])).toEqual({ context: "read the new message" });
    expect(stopDecision([{ continue: false, stopReason: "drain" }])).toEqual({ block: true, reason: "drain" });
  });
});
