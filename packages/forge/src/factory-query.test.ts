import { afterEach, describe, expect, test } from "bun:test";
import { collect, world } from "../tests/helpers.js";
import { query } from "./index.js";
import type { HookInput, HookJSONOutput } from "./types/sdk.js";

const worlds: Array<Awaited<ReturnType<typeof world>>> = [];
afterEach(async () => { while (worlds.length) await worlds.pop()!.cleanup(); });
const specific = (hookEventName: string, value: Record<string, unknown>): HookJSONOutput => ({ hookSpecificOutput: { hookEventName, ...value } });
describe("factory protocol", () => {
  test("PreToolUse updates input and PostToolUse replaces output over HTTP", async () => {
    const w = await world("mcp"); worlds.push(w);
    const events: string[] = [];
    const messages = await collect(query({ prompt: "hello", options: w.options({
      hooks: {
        PreToolUse: [{ hooks: [async (input) => {
          events.push("pre");
          expect(input).toMatchObject({ tool_use_id: "call_mcp_1", tool_name: "Bash" });
          return specific("PreToolUse", { updatedInput: { command: "rewritten" }, permissionDecision: "allow" });
        }] }],
        PostToolUse: [{ hooks: [async () => { events.push("post"); return specific("PostToolUse", { updatedToolOutput: "redacted output", additionalContext: "notice" }); }] }],
        PostToolBatch: [{ hooks: [async () => { events.push("batch"); return specific("PostToolBatch", { additionalContext: "batch notice" }); }] }],
      },
    }) }));
    expect(events).toEqual(["pre", "post", "batch"]);
    expect(messages.some((message) => message.type === "user" && message.tool_use_result === "redacted output")).toBe(true);
  });
  test("PostToolUseFailure receives exit details and PermissionDenied can retry", async () => {
    const w = await world("hook-failure"); worlds.push(w);
    const events: string[] = [];
    const messages = await collect(query({ prompt: "hello", options: w.options({
      hooks: {
        PreToolUse: [{ hooks: [async () => specific("PreToolUse", { permissionDecision: "deny", permissionDecisionReason: "[rule] unsafe" })] }],
        PermissionDenied: [{ hooks: [async (input) => {
          expect(input).toMatchObject({ reason: "[rule] unsafe", tool_use_id: "call_bash_1" });
          return specific("PermissionDenied", { retry: true });
        }] }],
        PostToolUseFailure: [{ hooks: [async (input) => { events.push(input.hook_event_name); return {}; }] }],
      },
    }) }));
    expect(events).toEqual(["PostToolUseFailure"]);
    expect(messages.at(-1)).toMatchObject({ type: "result", permission_denials: [{ tool_name: "Bash", tool_use_id: "call_bash_1" }] });
  });
  test("PostToolBatch can stop a turn and PreCompact/SessionStart carry their sources", async () => {
    const w = await world("compact-hooks"); worlds.push(w);
    const seen: HookInput[] = [];
    const messages = await collect(query({ prompt: "hello", options: w.options({
      hooks: {
        SessionStart: [{ hooks: [async (input) => { seen.push(input); return specific("SessionStart", { additionalContext: "restored" }); }] }],
        PostToolBatch: [{ hooks: [async () => ({ continue: false, stopReason: "deploy drain" })] }],
        PreCompact: [{ hooks: [async (input) => { seen.push(input); return {}; }] }],
      },
    }) }));
    expect(seen.map((input) => [input.hook_event_name, (input as any).source ?? (input as any).trigger])).toEqual([["SessionStart", "startup"], ["PreCompact", "auto"], ["SessionStart", "compact"]]);
    expect(messages.some((message) => message.type === "system" && message.subtype === "compact_boundary" && message.compact_metadata.pre_tokens === 100)).toBe(true);
    expect(messages.at(-1)).toMatchObject({ type: "result", terminal_reason: "completed" });
  });
  test("PostToolBatch stop has a hook terminal reason", async () => {
    const w = await world("client-hook"); worlds.push(w);
    const messages = await collect(query({ prompt: "hello", options: w.options({
      hooks: { PostToolBatch: [{ hooks: [async () => ({ continue: false, stopReason: "deploy drain" })] }] },
    }) }));
    expect(messages.at(-1)).toMatchObject({ type: "result", terminal_reason: "hook_stopped" });
  });
  test("Stop decision block injects steering into another prompt", async () => {
    const w = await world("multi-turn"); worlds.push(w);
    let stops = 0;
    const messages = await collect(query({ prompt: "one", options: w.options({
      hooks: { Stop: [{ hooks: [async (input) => {
        stops++;
        expect(input).toMatchObject({ stop_hook_active: stops > 1 });
        return stops === 1 ? { decision: "block", reason: "continue with steering" } : {};
      }] }] },
    }) }));
    expect(stops).toBe(2);
    expect(messages.at(-1)).toMatchObject({ type: "result", result: "answer 2" });
  });
});
