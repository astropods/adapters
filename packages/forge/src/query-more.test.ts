import { afterEach, describe, expect, test } from "bun:test";
import { collect, world } from "../tests/helpers.js";
import { query } from "./index.js";
import type { SDKMessage, SDKUserMessage } from "./types/sdk.js";

const worlds: Array<Awaited<ReturnType<typeof world>>> = [];
afterEach(async () => { while (worlds.length) await worlds.pop()!.cleanup(); });
function user(text: string): SDKUserMessage { return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null }; }
describe("additional query behavior", () => {
  test("multi-turn async iterable", async () => {
    const w = await world("multi-turn"); worlds.push(w);
    const messages = await collect(query({ prompt: (async function* () { yield user("one"); yield user("two"); })(), options: w.options() }));
    expect(messages.filter((m) => m.type === "result").map((m) => m.type === "result" && m.subtype === "success" && m.result)).toEqual(["answer 1", "answer 2"]);
  });
  test("streamInput", async () => {
    const w = await world("multi-turn"); worlds.push(w);
    const q = query({ prompt: (async function* () { yield user("one"); })(), options: w.options() });
    const reading = collect(q);
    await q.streamInput((async function* () { yield user("two"); })());
    const messages = await reading;
    expect(messages.filter((m) => m.type === "result")).toHaveLength(2);
  });
  test("interrupt produces a cancelled result", async () => {
    const w = await world("interrupt"); worlds.push(w);
    const q = query({ prompt: "hello", options: w.options() });
    const reading = collect(q);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await q.interrupt();
    const messages = await reading;
    expect(messages.at(-1)).toMatchObject({ subtype: "error_during_execution", stop_reason: "cancelled" });
  });
  test("adapter USD budget cancels the turn", async () => {
    const w = await world("budget"); worlds.push(w);
    const messages = await collect(query({ prompt: "hello", options: w.options({ maxBudgetUsd: 1 }) }));
    expect(messages.at(-1)).toMatchObject({ subtype: "error_max_budget_usd" });
  });
  test("USD budget is cumulative across turns", async () => {
    const w = await world("budget"); worlds.push(w);
    const messages = await collect(query({ prompt: (async function* () { yield user("one"); yield user("two"); })(), options: w.options({ maxBudgetUsd: 3 }) }));
    expect(messages.filter((m) => m.type === "result").at(-1)).toMatchObject({ subtype: "error_max_budget_usd" });
  });
  test("structured output missing or invalid is an error", async () => {
    const w = await world("text"); worlds.push(w);
    const messages = await collect(query({ prompt: "hello", options: w.options({ outputFormat: { type: "json_schema", schema: { type: "object", required: ["answer"] } } }) }));
    expect(messages.at(-1)).toMatchObject({ subtype: "error_max_structured_output_retries" });
  });
  test("blocked UserPromptSubmit returns a bounded result", async () => {
    const w = await world("text"); worlds.push(w);
    const messages = await collect(query({ prompt: "hello", options: w.options({ hooks: { UserPromptSubmit: [{ hooks: [async () => ({ decision: "block", reason: "blocked" })] }] } }) }));
    expect(messages.at(-1)).toMatchObject({ type: "result", subtype: "error_during_execution" });
  });
  test("structured output is validated and returned", async () => {
    const w = await world("structured"); worlds.push(w);
    const messages = await collect(query({ prompt: "hello", options: w.options({ outputFormat: { type: "json_schema", schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } } }) }));
    expect(messages.at(-1)).toMatchObject({ subtype: "success", structured_output: { answer: "structured answer" } });
  });
  test("setModel before iteration initializes the session", async () => {
    const w = await world("text"); worlds.push(w);
    const q = query({ prompt: "hello", options: w.options({ model: "changed-model" }) });
    await q.setModel("changed-model");
    const messages = await collect(q);
    expect(messages[0]).toMatchObject({ type: "system", subtype: "init" });
    expect(messages.at(-1)).toMatchObject({ type: "result", subtype: "success" });
  });
  test("a different model is rejected without changing the session model", async () => {
    const w = await world("text"); worlds.push(w);
    const q = query({ prompt: "hello", options: w.options() });
    await expect(q.setModel("different-model")).rejects.toThrow("not supported");
    q.close();
  });
  test("close is idempotent", async () => {
    const w = await world("text"); worlds.push(w);
    const q = query({ prompt: "hello", options: w.options() });
    const reading = collect(q);
    q.close();
    q.close();
    await reading;
    await q.return();
  });
  test("client PreToolUse hook fires", async () => {
    const w = await world("client-hook"); worlds.push(w);
    let calls = 0;
    const messages = await collect(query({ prompt: "hello", options: w.options({ hooks: { PreToolUse: [{ hooks: [async (input) => { calls++; expect(input).toMatchObject({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "call_bash_1" }); return { continue: true }; }] }] } }) }));
    expect(calls).toBe(1);
    expect(messages.at(-1)).toMatchObject({ type: "result", subtype: "success" });
  });
  test("prompt, session, post-tool and stop hooks fire", async () => {
    const w = await world("client-hook"); worlds.push(w);
    const events: string[] = [];
    const callbacks = (name: string) => async () => { events.push(name); return { continue: true }; };
    await collect(query({ prompt: "hello", options: w.options({ hooks: {
      SessionStart: [{ hooks: [callbacks("SessionStart")] }],
      UserPromptSubmit: [{ hooks: [callbacks("UserPromptSubmit")] }],
      PreToolUse: [{ hooks: [callbacks("PreToolUse")] }],
      PostToolUse: [{ hooks: [callbacks("PostToolUse")] }],
      Stop: [{ hooks: [callbacks("Stop")] }],
      SessionEnd: [{ hooks: [callbacks("SessionEnd")] }],
    } }) }));
    expect(events).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"]);
  });
  test("resume sends the requested session id", async () => {
    const w = await world("text"); worlds.push(w);
    const messages = await collect(query({ prompt: "hello", options: w.options({ resume: "22222222-2222-4222-8222-222222222222" }) }));
    expect(messages[0]).toMatchObject({ type: "system", session_id: "22222222-2222-4222-8222-222222222222" });
  });
});
