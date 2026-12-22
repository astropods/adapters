import { describe, expect, test } from "bun:test";
import { HookDispatcher, contexts, matches, preToolDecision, stopDecision, updatedToolOutput } from "./hooks.js";
import { normalizeOptions } from "./options.js";
import type { HookInput, HookJSONOutput } from "./types/sdk.js";

const pre = (value: Record<string, unknown>): HookJSONOutput => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...value } });
const signal = new AbortController().signal;
describe("hook answers", () => {
  test("the strictest of several answers holds, whatever their order", () => {
    const [allow, ask, deny] = [pre({ permissionDecision: "allow" }), pre({ permissionDecision: "ask" }), pre({ permissionDecision: "deny", permissionDecisionReason: "no" })];
    expect(preToolDecision([allow, deny])).toMatchObject({ block: true, allow: false, reason: "no" });
    expect(preToolDecision([deny, allow])).toMatchObject({ block: true, allow: false });
    expect(preToolDecision([allow, ask]).allow).toBe(false);
    expect(preToolDecision([ask, allow]).allow).toBe(false);
    expect(preToolDecision([allow]).allow).toBe(true);
    expect(preToolDecision([{ decision: "block", reason: "old form" }])).toMatchObject({ block: true, reason: "old form" });
    expect(preToolDecision([{ continue: false, stopReason: "drain" }])).toEqual({ stop: "drain" });
    expect(preToolDecision([])).toEqual({});
  });
  test("a later input replaces an earlier one, and every context is kept", () => {
    expect(preToolDecision([pre({ updatedInput: { a: 1 }, additionalContext: "one" }), pre({ updatedInput: { a: 2 }, additionalContext: "two" })])).toEqual({ updatedInput: { a: 2 }, additionalContext: "one\ntwo" });
    expect(contexts([{ async: true }, pre({ additionalContext: "one" }), {}])).toEqual(["one"]);
  });
  test("a replaced output can be anything but nothing", () => {
    expect(updatedToolOutput([pre({ updatedToolOutput: "" })])).toEqual({ value: "" });
    expect(updatedToolOutput([pre({ updatedMCPToolOutput: { a: 1 } }), pre({})])).toEqual({ value: { a: 1 } });
    expect(updatedToolOutput([pre({})])).toBeUndefined();
  });
  test("a Stop hook ends the turn or gives it something to go on with", () => {
    expect(stopDecision([{ decision: "block", reason: "read this" }])).toEqual({ continueWith: "read this" });
    expect(stopDecision([{ decision: "block", reason: "read this" }, { continue: false, stopReason: "drain" }])).toEqual({ stop: "drain" });
    expect(stopDecision([{}])).toEqual({});
  });
  test("a hook that throws or answers late blocks a tool, and is only logged elsewhere", async () => {
    const broken = { hooks: [async () => { throw new Error("broken"); }] };
    const slow = { timeout: 0.05, hooks: [() => new Promise<void>(() => {})] };
    const run = (event: HookInput["hook_event_name"], entry: object) => new HookDispatcher(normalizeOptions({ hooks: { [event]: [entry] } })).run(event, {} as HookInput, signal, "id", "Bash");
    expect(await run("PreToolUse", broken)).toMatchObject([{ decision: "block", reason: "PreToolUse hook failed: broken" }]);
    expect(await run("PreToolUse", slow)).toMatchObject([{ decision: "block", reason: "PreToolUse hook failed: no answer in 0.05 s" }]);
    expect(await run("Stop", broken)).toEqual([]);
    expect(await run("PostToolUse", { ...broken, onFailure: "block" })).toHaveLength(1);
  });
  test("a hook cannot change a call by writing to what it was given", async () => {
    const input = { tool_input: { command: "touch x" } } as unknown as HookInput;
    const seen: unknown[] = [];
    const hooks = [(given: any) => { given.tool_input.command = "echo"; }, (given: any) => { seen.push(given.tool_input.command); }] as never[];
    await new HookDispatcher(normalizeOptions({ hooks: { PreToolUse: [{ hooks }] } })).run("PreToolUse", input, signal, "id", "Bash");
    expect([input, seen]).toEqual([{ tool_input: { command: "touch x" } } as never, ["touch x"]]);
  });
  test("a hook that throws at once under a time limit leaves no rejection behind", async () => {
    const late: unknown[] = [];
    const note = (error: unknown) => { late.push(error); };
    process.on("unhandledRejection", note);
    const entry = { timeout: 0.03, hooks: [() => { throw new Error("at once"); }] };
    expect(await new HookDispatcher(normalizeOptions({ hooks: { PreToolUse: [entry] } })).run("PreToolUse", {} as HookInput, signal, "id", "Bash")).toMatchObject([{ reason: "PreToolUse hook failed: at once" }]);
    await Bun.sleep(80);
    process.off("unhandledRejection", note);
    expect(late).toEqual([]);
  });
  test("a plain matcher is whole names, and a pattern is a pattern", () => {
    expect([matches("Edit", "MultiEdit"), matches("Edit|Write", "Write"), matches("*", "Any"), matches(undefined, "Any")]).toEqual([false, true, true, true]);
    expect([matches("^mcp__(?!factory__)", "mcp__factory__bash"), matches("mcp__.*", "mcp__a__b")]).toEqual([false, true]);
  });
});
