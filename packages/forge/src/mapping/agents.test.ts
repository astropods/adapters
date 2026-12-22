import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { bash, call, on, play, resultOf, specific, toolResults, toolUses, world, type FakeCall, type World } from "../../tests/helpers.js";
import { createSdkMcpServer, tool } from "../mcp/tool.js";
import type { SDKMessage } from "../types/sdk.js";

const worlds: World[] = [];
afterEach(async () => { while (worlds.length) await worlds.pop()!.cleanup(); });
const of = async (...calls: FakeCall[]): Promise<World> => { const w = await world({ turns: [[{ text: "sending one", calls }, { text: "all done" }]] }); worlds.push(w); return w; };
const CHILD = "22222222-2222-4222-8222-222222222222";
const GRANDCHILD = "33333333-3333-4333-8333-333333333333";
const agents = { reviewer: { description: "Reviews", prompt: "Review it", tools: ["mcp__factory__bash", "Agent"] } };
const start = (id: string, child: FakeCall["child"]): FakeCall => call(id, "Agent", { description: "review", prompt: "look at it", subagent_type: "reviewer" }, child);
const system = (messages: SDKMessage[], subtype: string): any[] => messages.filter((message) => message.type === "system" && (message as any).subtype === subtype);
function sandbox() {
  const ran: unknown[] = [];
  const factory = createSdkMcpServer({ name: "factory", tools: [tool("bash", "Run", { command: z.string() }, async (input) => { ran.push(input.command); return { content: [{ type: "text", text: `ran ${input.command}` }] }; })] });
  return { ran, options: { mcpServers: { factory }, toolAliases: { Bash: "mcp__factory__bash" }, agents, permissionMode: "auto" as const } };
}
describe("sub-agents", () => {
  test("a child's calls are its own: their input, their agent, their permissions", async () => {
    const { ran, options } = sandbox();
    const w = await of(start("agent_1", { session: CHILD, replies: [{ text: "looking", calls: [bash("bash_0", "ls"), bash("bash_1", "JUDGE-DENY")] }, { text: "ok" }], report: "it is fine" }));
    const hooks: any[] = [];
    const messages = await play(w, { ...options, hooks: { PreToolUse: on((input) => { hooks.push(input); return input.tool_name === "Agent" ? specific("PreToolUse", { permissionDecision: "allow" }) : {}; }) } });
    expect(ran).toEqual(["ls"]);
    const root = resultOf(messages).session_id;
    expect(hooks.map((input) => [input.tool_name, input.agent_id, input.agent_type, input.session_id])).toEqual([["Agent", undefined, undefined, root], ["mcp__factory__bash", CHILD, "reviewer", root], ["mcp__factory__bash", CHILD, "reviewer", root]]);
    expect("agent_id" in hooks[0]).toBe(false);
    expect(toolUses(messages, "agent_1").map((block) => [block.id, block.name, block.input])).toEqual([["bash_0", "mcp__factory__bash", { command: "ls" }], ["bash_1", "mcp__factory__bash", { command: "JUDGE-DENY" }]]);
    const childResults = messages.filter((message) => message.type === "user" && message.parent_tool_use_id === "agent_1" && message.tool_use_result !== undefined) as any[];
    expect(childResults.map((message) => message.message.content[0].is_error)).toEqual([false, true]);
    expect(childResults[0].message.content[0].content).toEqual([{ type: "text", text: "ran ls" }]);
    expect(resultOf(messages).permission_denials).toHaveLength(1);
  });
  test("the report a child hands over is what its parent, the hook and the caller read", async () => {
    const { options } = sandbox();
    const w = await of(start("agent_1", { session: CHILD, replies: [{ calls: [call("hand_0", "SubagentHandback", { message: "VERDICT: pass" })] }, { text: "bye" }], report: "bye" }));
    const responses: any[] = [];
    const messages = await play(w, { ...options, hooks: { PostToolUse: on((input) => { responses.push([input.tool_name, input.agent_id, input.tool_response]); }) } });
    expect(responses[0]).toEqual(["SubagentHandback", CHILD, { success: true }]);
    expect(responses[1]).toMatchObject(["Agent", undefined, { status: "completed", agentId: CHILD, agentType: "reviewer", resolvedModel: "global.zai.glm-5.3", content: [{ type: "text", text: "VERDICT: pass" }], totalToolUseCount: 1 }]);
    expect((await w.heard()).find((text) => text.includes("VERDICT"))).toContain(`[agent ${CHILD}]`);
    expect(toolResults(messages).at(-1)).toMatchObject({ parent_tool_use_id: null, tool_use_result: { agentId: CHILD, content: [{ type: "text", text: "VERDICT: pass" }] }, message: { content: [{ tool_use_id: "agent_1", content: [{ type: "text", text: "VERDICT: pass" }] }] } });
    expect(messages.at(-1)!.type).toBe("result");
  });
  test("a report handed over before a sub-agent met a limit is still its answer, and its end is told first", async () => {
    const { options } = sandbox();
    const w = await of(start("agent_1", { session: CHILD, replies: [{ calls: [call("hand_0", "SubagentHandback", { message: "VERDICT: pass" })] }, { text: "more" }], report: "", status: "max_turns" }));
    const events: string[] = [];
    const note = (name: string) => on((input) => { if (input.tool_name === "Agent") events.push(`${name} ${input.tool_response?.content[0].text ?? input.error}`); });
    const messages = await play(w, { ...options, hooks: { PostToolUse: note("ran"), PostToolUseFailure: note("failed") } });
    expect(events).toEqual(["ran VERDICT: pass"]);
    expect((await w.heard()).find((text) => text.includes("VERDICT"))).toContain(`[agent ${CHILD}, which then stopped: max_turns]`);
    const answer = messages.findIndex((message) => message.type === "user" && message.parent_tool_use_id === null);
    expect(messages[answer]).toMatchObject({ tool_use_result: { status: "completed", prompt: "look at it", usage: { input_tokens: 100, output_tokens: 10 }, content: [{ text: "VERDICT: pass" }] }, message: { content: [{ is_error: false }] } });
    const told = messages.findIndex((message) => (message as any).subtype === "task_notification");
    expect(messages[told]).toMatchObject({ status: "failed" });
    expect(told).toBeLessThan(answer);
    // With nothing handed over, the call failed and says how.
    const silent = await play(await of(start("agent_1", { session: CHILD, replies: [{ text: "more" }], report: "", status: "max_turns" })), options);
    expect(toolResults(silent).at(-1)!.message.content[0]).toMatchObject({ is_error: true, content: expect.stringContaining("max_turns") });
    expect(silent.findIndex((message) => (message as any).subtype === "task_notification")).toBeLessThan(silent.findIndex((message) => message.type === "user" && message.parent_tool_use_id === null));
  });
  test("a finished call reports once, however long its hook takes", async () => {
    for (const wait of [0, 0, 150, 300]) {
      const { options } = sandbox();
      const w = await of(start("agent_1", { session: CHILD, replies: [{ text: "a" }, { text: "b" }], report: "it is fine", delayMs: 60 }));
      const messages = await play(w, { ...options, hooks: { PostToolUse: on(async () => { await Bun.sleep(wait); }) } });
      expect(system(messages, "task_started")).toMatchObject([{ task_id: CHILD, tool_use_id: "agent_1", subagent_type: "reviewer" }]);
      expect(system(messages, "task_notification")).toMatchObject([{ task_id: CHILD, tool_use_id: "agent_1", status: "completed", summary: "it is fine" }]);
      expect(toolResults(messages).filter((message) => message.message.content[0].tool_use_id === "agent_1")).toHaveLength(1);
      expect(resultOf(messages)).toMatchObject({ subtype: "success", result: "all done" });
    }
  });
  test("the final answer is the main agent's to give, not a sub-agent's", async () => {
    const { options } = sandbox();
    const give = (id: string, answer: string) => call(id, "StructuredOutput", { value: { answer } });
    const w = await of(start("agent_1", { session: CHILD, replies: [{ calls: [give("s1", "the child's")] }], report: "done" }), give("s2", "the parent's"));
    const messages = await play(w, { ...options, agents: { reviewer: { description: "d", prompt: "p" } }, outputFormat: { type: "json_schema", schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } } });
    expect(resultOf(messages).structured_output).toEqual({ answer: "the parent's" });
    expect((await w.heard())[0]).toContain("SubagentHandback");
  });
  test("an id used again names the sub-agent it started this time", async () => {
    const { options } = sandbox();
    const w = await world({ turns: [[{ calls: [start("agent_0", { session: CHILD, replies: [{ text: "a" }], report: "first" })] }, { calls: [start("agent_0", { session: GRANDCHILD, replies: [{ text: "b" }], report: "second" })] }, { calls: [call("agent_0", "Agent", { action: "list" })] }, { text: "done" }]] });
    worlds.push(w);
    expect(toolResults(await play(w, options)).filter((message) => message.parent_tool_use_id === null).map((message) => message.tool_use_result.content?.[0].text ?? message.tool_use_result)).toEqual(["first", "second", "no agents"]);
  });
  test("an Agent call that starts nothing ends like any other", async () => {
    const { options } = sandbox();
    const blocked = await play(await of(start("agent_1", { replies: [], report: "" })), { ...options, hooks: { PreToolUse: on(() => specific("PreToolUse", { permissionDecision: "deny", permissionDecisionReason: "no delegates here" })) } });
    expect(toolResults(blocked)[0].message.content[0]).toMatchObject({ is_error: true, content: expect.stringContaining("no delegates here") });
    expect(resultOf(blocked).subtype).toBe("success");
    const listed = await play(await of(call("agent_1", "Agent", { action: "list" })), options);
    expect(toolResults(listed)[0].tool_use_result).toBe("no agents");
  });
  test("a child's child is followed too, and every token of both is counted once", async () => {
    const { options } = sandbox();
    const nested = start("agent_1", { session: GRANDCHILD, replies: [{ text: "deep", usage: { input: 7 } }], report: "deep report" });
    const w = await of(start("agent_1", { session: CHILD, replies: [{ text: "asking", calls: [nested], usage: { input: 50 } }, { text: "ok", usage: { input: 60 } }], report: "top report" }));
    const messages = await play(w, { ...options, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, includePartialMessages: true });
    // The two calls have one id between them, and a message's parent has to name just one.
    const inner = `agent_1_${CHILD.slice(0, 8)}`;
    expect(system(messages, "task_started").map((message) => [message.task_id, message.tool_use_id])).toEqual([[CHILD, "agent_1"], [GRANDCHILD, inner]]);
    expect(toolUses(messages, "agent_1")[0]).toMatchObject({ id: inner, name: "Agent" });
    expect(messages.some((message) => message.type === "assistant" && message.parent_tool_use_id === inner && JSON.stringify(message).includes("deep"))).toBe(true);
    expect(resultOf(messages).modelUsage["global.zai.glm-5.3"]).toMatchObject({ inputTokens: 117, outputTokens: 30 });
    const started = messages.filter((message) => message.type === "stream_event" && message.event.type === "message_start" && message.parent_tool_use_id !== null);
    expect(started).toHaveLength(3);
  });
  test("spending is seen while a sub-agent runs, and a budget stops it", async () => {
    const { options } = sandbox();
    const w = await of(start("agent_1", { session: CHILD, replies: [{ text: "one", usage: { input: 2_000_000 } }, { text: "two" }, { text: "three" }], report: "late", delayMs: 400 }));
    const messages = await play(w, { ...options, maxBudgetUsd: 1 });
    expect(resultOf(messages)).toMatchObject({ subtype: "error_max_budget_usd", terminal_reason: "budget_exhausted" });
  });
  test("a sub-agent cannot get past its tools by starting one that has no list", async () => {
    const { ran, options } = sandbox();
    const inner = (input: Record<string, unknown>) => call("agent_1", "Agent", { description: "d", prompt: "p", ...input }, { session: GRANDCHILD, replies: [{ calls: [bash("bash_0", "ls")] }], report: "done" });
    for (const input of [{}, { subagent_type: "fork" }]) {
      await play(await of(start("agent_1", { session: CHILD, replies: [{ calls: [inner(input)] }], report: "done" })), { ...options, agents: { reviewer: { ...agents.reviewer, tools: ["Agent"] } } });
      expect(ran).toEqual([]);
    }
  });
  test("a sub-agent uses only the tools its definition lists", async () => {
    const { ran, options } = sandbox();
    const w = await of(start("agent_1", { session: CHILD, replies: [{ calls: [bash("bash_0", "ls"), call("glob_0", "Glob", { pattern: "*" })] }], report: "done" }));
    const messages = await play(w, { ...options, tools: ["Agent", "Glob"], agents: { reviewer: { ...agents.reviewer, tools: ["Glob"] } } });
    expect(ran).toEqual([]);
    expect(resultOf(messages).permission_denials).toMatchObject([{ tool_name: "mcp__factory__bash" }]);
  });
});
