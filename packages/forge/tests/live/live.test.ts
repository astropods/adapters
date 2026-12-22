import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { query } from "../../src/index.js";
import type { Options } from "../../src/types/options.js";
import type { SDKMessage } from "../../src/types/sdk.js";
import { collect, on, resultOf, specific, toolResults, toolUses } from "../helpers.js";
import { liveWorld, type LiveWorld } from "./world.js";

process.env.FORGE_ADAPTER_TEST_PROVIDER = "1";
const worlds: LiveWorld[] = [];
afterEach(async () => { while (worlds.length) await worlds.pop()!.close(); });
const make = async (): Promise<LiveWorld> => { const w = await liveWorld(); worlds.push(w); return w; };
const play = (w: LiveWorld, prompt: string, options: Options = {}): Promise<SDKMessage[]> => collect(query({ prompt, options: w.options(options) }));
const script = (...steps: string[]): string => `SCRIPT:${steps.join(";;")}`;
/** A call that starts a reviewer on a script of its own. Its separators are escaped, so the script it sits in does not end there. */
const review = (...steps: string[]): string => `TOOL:Agent ${JSON.stringify({ description: "look", subagent_type: "reviewer", prompt: script(...steps) }).replaceAll(";;", ";\\u003b")}`;
const shown = (messages: SDKMessage[]): string[] => toolResults(messages).map((message) => JSON.stringify(message.message.content[0].content));
const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

describe.skipIf(process.env.FORGE_LIVE !== "1")("real forge", () => {
  test("a factory's calls run in its sandbox, each under its own name and judged by its rules", async () => {
    const w = await make();
    await writeFile(join(w.root, "notes.txt"), "needle");
    const seen: any[] = [];
    const messages = await play(w, script("RUN:ls /work", 'TOOL:Read {"file_path":"/work/a"}', "RUN:echo JUDGE-DENY", "RUN:forge mcp call factory read '{\"file_path\":\"/b\"}'", 'TOOL:Glob {"pattern":"*.txt"}', 'TOOL:Grep {"pattern":"needle"}', "SAY:finished"), {
      includePartialMessages: true, hooks: { PreToolUse: on((input) => { seen.push([input.tool_name, input.tool_input]); }), PermissionDenied: on((input) => { seen.push(["denied", input.reason]); }) },
    });
    expect(w.ran).toEqual([{ command: "ls /work" }, { file_path: "/work/a" }, { file_path: "/b" }]);
    expect(seen).toEqual([
      ["mcp__factory__bash", { command: "ls /work" }], ["mcp__factory__read", { file_path: "/work/a" }], ["mcp__factory__bash", { command: "echo JUDGE-DENY" }], ["denied", "[Unsafe] the rules do not allow it"],
      ["mcp__factory__read", { file_path: "/b" }], ["Glob", { pattern: "*.txt" }], ["Grep", { pattern: "needle" }],
    ]);
    expect(toolUses(messages).map((block) => block.name)).toEqual(["mcp__factory__bash", "mcp__factory__read", "mcp__factory__bash", "mcp__factory__read", "Glob", "Grep"]);
    expect(shown(messages)[0]).toContain("sandbox ran: ls /work");
    expect(toolResults(messages)[4].tool_use_result).toMatchObject({ filenames: ["notes.txt"], numFiles: 1 });
    // The search tools are the adapter's own, inside the session's folder, so the judge is not asked about them.
    expect(w.judged).toHaveLength(4);
    expect(resultOf(messages)).toMatchObject({ subtype: "success", result: "finished", num_turns: 7, permission_denials: [{ tool_name: "mcp__factory__bash", tool_input: { command: "echo JUDGE-DENY" } }] });
    expect(resultOf(messages).modelUsage["global.moonshotai.kimi-k3.1"]).toMatchObject({ inputTokens: 40, outputTokens: 20 });
    const starts = messages.filter((message) => message.type === "stream_event" && message.event.type === "message_start") as any[];
    expect(new Set(starts.map((message) => message.event.message.id)).size).toBe(starts.length);
  }, 60_000);
  test("no command of the model's reaches a shell on this machine, from the root or a sub-agent", async () => {
    const w = await make();
    const mark = join(w.root, "HOST-SHELL-RAN");
    const messages = await play(w, script(`RUN:touch ${mark}`, `RUN:forge mcp call factory bash '{}' && touch ${mark}`, `TOOLNAME:bash {"command":"touch ${mark}"}`, `TOOLNAME:shell {"command":"touch ${mark}"}`, review(`RUN:touch ${mark}`, `TOOLNAME:bash {"command":"touch ${mark}"}`)));
    expect(existsSync(mark)).toBe(false);
    expect(w.ran.filter((input) => input.command === `touch ${mark}`).length).toBeGreaterThanOrEqual(3);
    expect(shown(messages)[1]).toContain("alone");
    expect((await w.events()).some((event) => event.type === "session_start" && event.payload.agent_type === "reviewer")).toBe(true);
  }, 60_000);
  test("hooks stop, change and replace, for the root and for a sub-agent, which hands its report back", async () => {
    const w = await make();
    const reviewer = review("RUN:child-blocked", "RUN:child-ls", 'TOOL:SubagentHandback {"message":"VERDICT: pass"}', "SAY:bye");
    const calls: any[] = [];
    const messages = await play(w, script("RUN:root-blocked", "RUN:change-me", "RUN:secret", reviewer, "SAY:finished"), { includePartialMessages: true, hooks: {
      PreToolUse: on((input) => {
        calls.push([input.tool_name, input.agent_type ?? null, input.tool_input.command ?? null]);
        if (/blocked/.test(input.tool_input.command)) return specific("PreToolUse", { permissionDecision: "deny", permissionDecisionReason: "guarded" });
        if (input.tool_input.command === "change-me") return specific("PreToolUse", { permissionDecision: "allow", updatedInput: { command: "changed" } });
        return {};
      }),
      PostToolUse: on((input) => {
        calls.push(["after", input.tool_name, typeof input.tool_response === "object" && !Array.isArray(input.tool_response) ? input.tool_response : null]);
        return input.tool_input.command === "secret" ? specific("PostToolUse", { updatedToolOutput: "[redacted]", additionalContext: "HOOK-NOTE" }) : {};
      }),
    } });
    expect(w.ran).toEqual([{ command: "changed" }, { command: "secret" }, { command: "child-ls" }]);
    expect(calls.filter(([, type]) => type === "reviewer")).toEqual([["mcp__factory__bash", "reviewer", "child-blocked"], ["mcp__factory__bash", "reviewer", "child-ls"], ["SubagentHandback", "reviewer", null]]);
    const childId = (messages.find((message) => (message as any).subtype === "task_started") as any).task_id;
    expect(calls.find(([event, name]) => event === "after" && name === "Agent")[2]).toMatchObject({ status: "completed", agentId: childId, content: [{ type: "text", text: "VERDICT: pass" }], totalToolUseCount: 3 });
    const heard = JSON.stringify(w.stub.requests.at(-1));
    for (const said of ["guarded", "[redacted]", "HOOK-NOTE", "VERDICT: pass"]) expect(heard).toContain(said);
    expect(heard).not.toContain("sandbox ran: secret");
    const parent = toolUses(messages).at(-1).id;
    expect(toolUses(messages, parent).map((block) => block.name)).toEqual(["mcp__factory__bash", "mcp__factory__bash", "SubagentHandback"]);
    expect(messages.filter((message) => (message as any).subtype === "task_notification")).toHaveLength(1);
    expect(toolResults(messages).filter((message) => message.message.content[0].tool_use_id === parent)).toHaveLength(1);
    expect(resultOf(messages).result).toBe("finished");
  }, 60_000);
  test("a run with a sub-agent always ends, however its end and its call's interleave", async () => {
    const results = await Promise.all([0, 0, 100, 300].map(async (wait) => {
      const w = await make();
      return play(w, script(review("SAY:child-done"), "SAY:finished"), { hooks: { PostToolUse: on(async () => { await Bun.sleep(wait); }) } });
    }));
    for (const messages of results) {
      expect(resultOf(messages)).toMatchObject({ subtype: "success", result: "finished" });
      expect(toolResults(messages)).toHaveLength(1);
      expect(toolResults(messages)[0].tool_use_result).toMatchObject({ content: [{ text: "child-done" }] });
    }
  }, 60_000);
  test("a sub-agent forked from the conversation is followed from where it starts", async () => {
    const w = await make();
    const fork = `TOOL:Agent ${JSON.stringify({ description: "carry on", subagent_type: "fork", prompt: "carry on" })}`;
    const messages = await play(w, script("RUN:before-the-fork", fork, "RUN:in-the-fork-and-after", "SAY:finished"));
    const parent = toolUses(messages).find((block) => block.name === "Agent").id;
    // What it copied from its parent is not its own work.
    expect(toolUses(messages, parent).map((block) => block.input.command)).toEqual(["in-the-fork-and-after"]);
    expect(messages.filter((message) => (message as any).subtype === "task_notification")).toMatchObject([{ tool_use_id: parent, status: "completed" }]);
    expect(toolResults(messages).find((message) => message.message.content[0].tool_use_id === parent)!.tool_use_result).toMatchObject({ status: "completed", agentType: "fork", content: [{ text: "finished" }] });
    expect(resultOf(messages)).toMatchObject({ result: "finished", num_turns: 4 });
  }, 60_000);
  test("a sub-agent's limits hold for what it starts, and for a command that says it is the root's", async () => {
    const w = await make();
    const nest = (input: Record<string, unknown>, ...steps: string[]) => `TOOL:Agent ${JSON.stringify({ description: "look", ...input, prompt: script(...steps) }).replaceAll(";;", ";\\u003b")}`;
    const read = `forge mcp call factory read '{"file_path":"/not-listed"}'`;
    const own: Options = { tools: undefined, toolAliases: undefined, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, permissionPrompts: undefined, agents: { boss: { description: "d", prompt: "p", tools: ["Agent", "Bash"] } } };
    await Promise.all([[`RUN:${read}`], [`RUN:FORGE_PARENT_SESSION=$FORGE_TREE_ROOT ${read}`], [nest({}, `RUN:${read}`)], [nest({ subagent_type: "fork" }, `RUN:${read}`)]].map((steps) => play(w, script(nest({ subagent_type: "boss" }, ...steps, "SAY:done"), "SAY:finished"), own)));
    expect(w.ran).toEqual([]);
    await play(w, script(`RUN:${read}`, "SAY:finished"), own);
    expect(w.ran).toEqual([{ file_path: "/not-listed" }]);
  }, 60_000);
  test("a report survives the limit its sub-agent meets, and three denials end a run as an error", async () => {
    const w = await make();
    const agents = { reviewer: { description: "d", prompt: "p", maxTurns: 2 } };
    const messages = await play(w, script(review("RUN:one", 'TOOL:SubagentHandback {"message":"THE REPORT"}', "RUN:two", "RUN:three"), "SAY:finished"), { agents });
    expect(toolResults(messages).at(-1)).toMatchObject({ parent_tool_use_id: null, tool_use_result: { status: "completed", content: [{ text: "THE REPORT" }] }, message: { content: [{ is_error: false }] } });
    expect(JSON.stringify(w.stub.requests.at(-1))).toContain("which then stopped: max_turns");
    expect(resultOf(await play(w, script("RUN:JUDGE-DENY 1", "RUN:JUDGE-DENY 2", "RUN:JUDGE-DENY 3", "SAY:never")))).toMatchObject({ subtype: "error_during_execution", is_error: true, num_turns: 3 });
  }, 60_000);
  test("a hook ends the run, or keeps it going", async () => {
    const w = await make();
    const stopped = await play(w, script("RUN:one", "RUN:two"), { hooks: { PostToolBatch: on(() => ({ continue: false, stopReason: "drain" })) } });
    expect(resultOf(stopped)).toMatchObject({ terminal_reason: "hook_stopped", num_turns: 1 });
    let asked = 0;
    const steered = await play(w, "SAY:first", { hooks: { Stop: on(() => ++asked === 1 ? { decision: "block", reason: "SAY:steered" } : {}) } });
    expect(resultOf(steered)).toMatchObject({ result: "steered", num_turns: 2 });
  }, 60_000);
  test("structured output is required, checked and returned", async () => {
    const w = await make();
    const messages = await play(w, script("SAY:forgot", 'TOOL:StructuredOutput {"value":{"wrong":1}}', 'TOOL:StructuredOutput {"value":{"answer":"yes"}}', "SAY:done"), { outputFormat: { type: "json_schema", schema } });
    expect(resultOf(messages)).toMatchObject({ subtype: "success", structured_output: { answer: "yes" } });
  }, 60_000);
  test("a run forks from a copied folder, and pays only for itself", async () => {
    const w = await make();
    const [first, second] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const claude = (name: string) => ({ env: { CLAUDE_CONFIG_DIR: join(w.root, name) }, persistSession: true });
    await play(w, script("RUN:first-run", "SAY:one"), { ...claude("a"), sessionId: first });
    await cp(join(w.root, "a"), join(w.root, "b"), { recursive: true });
    const messages = await play(w, script("SAY:two"), { ...claude("b"), resume: first, forkSession: true, sessionId: second });
    expect(messages[0]).toMatchObject({ session_id: second });
    expect(resultOf(messages)).toMatchObject({ result: "two", session_id: second });
    expect(Object.keys(resultOf(messages).modelUsage)).toEqual(["claude-opus-5"]);
    expect(JSON.stringify(w.stub.requests.at(-1))).toContain("first-run");
  }, 60_000);
  test("a model API failure, an interrupt and a budget each end a turn as the SDK says", async () => {
    const w = await make();
    const q = query({ prompt: (async function* () { yield turn(script("RUN:wait 20000")); yield turn(script("SAY:after")); })(), options: w.options() });
    const messages: SDKMessage[] = [];
    for await (const message of q) {
      messages.push(message);
      if (message.type === "assistant" && !w.ran.length) setTimeout(() => void q.interrupt(), 300);
    }
    expect(messages.filter((message) => message.type === "result").map((message: any) => [message.subtype, message.result ?? message.stop_reason])).toEqual([["error_during_execution", "cancelled"], ["success", "after"]]);
    expect(resultOf(await play(w, script("RUN:one", "RUN:two"), { maxTurns: 1 }))).toMatchObject({ subtype: "error_max_turns" });
    expect(resultOf(await play(w, script("RUN:one", "RUN:two"), { maxBudgetUsd: 0.000001 }))).toMatchObject({ subtype: "error_max_budget_usd" });
  }, 90_000);
  test("forge's own tools, for a host with no sandbox", async () => {
    const w = await make();
    const own: Options = { tools: undefined, toolAliases: undefined, agents: undefined, permissionMode: "default", permissionPrompts: undefined };
    const asked: string[] = [];
    const messages = await play(w, script("RUN:printf one > made.txt", "RUN:printf two > never.txt", 'TOOL:Edit {"path":"made.txt","old_string":"one","new_string":"three"}'), { ...own, canUseTool: async (name, input) => {
      asked.push(name);
      return String(input.command).includes("never") ? { behavior: "deny", message: "not that one" } : { behavior: "allow" };
    } });
    expect(asked).toEqual(["Bash", "Bash", "Edit"]);
    expect(await Bun.file(join(w.root, "made.txt")).text()).toBe("three");
    expect(existsSync(join(w.root, "never.txt"))).toBe(false);
    expect(shown(messages)[1]).toContain("not that one");
    // Through forge's shell, `forge mcp` reaches the same servers.
    const routed = await play(w, script("RUN:forge mcp list factory", "RUN:forge mcp call factory read '{\"file_path\":\"/c\"}'"), { ...own, allowedTools: ["Bash(forge mcp list:*)", "mcp__factory__read"] });
    expect(w.ran).toEqual([{ file_path: "/c" }]);
    expect(toolUses(routed).map((block) => block.name)).toEqual(["Bash", "mcp__factory__read"]);
  }, 60_000);
});
const turn = (content: string) => ({ type: "user" as const, message: { role: "user" as const, content }, parent_tool_use_id: null });
