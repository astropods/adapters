import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { bash, call, mcpCall, on, play, resultOf, specific, toolResults, toolUses, world, type FakeReply, type World } from "../tests/helpers.js";
import { CallRecords } from "./call-records.js";
import { Decisions } from "./decide.js";
import { HookDispatcher } from "./hooks.js";
import { createSdkMcpServer, tool } from "./mcp/tool.js";
import { normalizeOptions } from "./options.js";
import { ToolNames } from "./tool-aliases.js";
import type { Options } from "./types/options.js";

const worlds: World[] = [];
afterEach(async () => { while (worlds.length) await worlds.pop()!.cleanup(); });
const of = async (...turn: FakeReply[]): Promise<World> => { const w = await world({ turns: [[...turn, { text: "done" }]] }); worlds.push(w); return w; };
/** A sandbox server like a factory's: what reaches it is what ran. */
function sandbox() {
  const ran: unknown[] = [];
  const server = createSdkMcpServer({ name: "factory", tools: [
    tool("bash", "Run a command in the sandbox", { command: z.string() }, async (input) => { ran.push(input); return input.command === "fail" ? { content: [{ type: "text", text: "exit 1" }], isError: true } : { content: [{ type: "text", text: `ran ${input.command}` }] }; }),
    tool("read", "Read a file", { file_path: z.string() }, async (input) => { ran.push(input); return { content: [{ type: "text", text: "contents" }] }; }, { annotations: { readOnlyHint: true } }),
  ] });
  const options = { mcpServers: { factory: server }, toolAliases: { Bash: "mcp__factory__bash", Read: "mcp__factory__read" } } satisfies Options;
  return { ran, options };
}
const allow = specific("PreToolUse", { permissionDecision: "allow" });
const deny = (reason: string) => specific("PreToolUse", { permissionDecision: "deny", permissionDecisionReason: reason });

describe("a hook's answer to a call", () => {
  for (const permissionMode of ["auto", "bypassPermissions", "default"] as const) {
    test(`a deny stops the call in ${permissionMode}, and so does a hook that throws`, async () => {
      for (const hook of [() => deny("not here"), () => { throw new Error("broken guard"); }]) {
        const { ran, options } = sandbox();
        const w = await of({ calls: [bash("c1", "deploy")] });
        const messages = await play(w, { ...options, permissionMode, allowDangerouslySkipPermissions: true, canUseTool: async () => ({ behavior: "allow" }), hooks: { PreToolUse: on(hook) } });
        expect(ran).toEqual([]);
        expect(toolResults(messages)[0].message.content[0].content).toMatch(/not here|broken guard/);
        // A hook's own block is not a permission denial, as in the SDK.
        expect(resultOf(messages).permission_denials).toEqual([]);
      }
    });
  }
  test("a deny stops forge's own tools too", async () => {
    const w = await of({ calls: [bash("c1", "touch made"), call("c2", "Edit", { path: "a" })] });
    const messages = await play(w, { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, hooks: { PreToolUse: on(() => deny("guarded")) } });
    expect(await Bun.file(`${w.root}/made`).exists()).toBe(false);
    expect(toolResults(messages).map((message) => message.message.content[0].content)).toEqual(["[blocked by a hook] guarded", "[blocked by a hook] guarded"]);
  });
  test("hooks see the SDK's names and only its fields, and an allow with a new input runs that input", async () => {
    const { ran, options } = sandbox();
    const w = await of({ calls: [bash("c1", "ls"), mcpCall("c2", "factory", "read", { file_path: "/a" }), call("c3", "Glob", { pattern: "*.none" })] });
    const seen: any[] = [];
    const messages = await play(w, { ...options, tools: ["Glob"], permissionMode: "auto", hooks: {
      PreToolUse: on((input) => { seen.push(input); return input.tool_name === "mcp__factory__bash" ? specific("PreToolUse", { permissionDecision: "allow", updatedInput: { command: "ls -a" } }) : input.tool_name === "mcp__factory__read" ? specific("PreToolUse", { updatedInput: { file_path: "/b" } }) : {}; }),
    } });
    expect(seen.map(({ tool_name, tool_input, tool_use_id }) => [tool_name, tool_input, tool_use_id])).toEqual([["mcp__factory__bash", { command: "ls" }, "c1"], ["mcp__factory__read", { file_path: "/a" }, "c2"], ["Glob", { pattern: "*.none" }, "c3"]]);
    expect(Object.keys(seen[0]).sort()).toEqual(["cwd", "hook_event_name", "permission_mode", "session_id", "tool_input", "tool_name", "tool_use_id", "transcript_path"]);
    expect(ran).toEqual([{ command: "ls -a" }, { file_path: "/b" }]);
    // The model's own input is what it is shown to have asked for.
    expect(toolUses(messages).map(({ name, input }) => [name, input])).toEqual([["mcp__factory__bash", { command: "ls" }], ["mcp__factory__read", { file_path: "/a" }], ["Glob", { pattern: "*.none" }]]);
  });
  test("a matcher is a name, a list of names or an expression", async () => {
    const { options } = sandbox();
    const w = await of({ calls: [bash("c1", "ls"), call("c2", "Glob", { pattern: "*" })] });
    const hits: string[] = [];
    const note = (matcher: string) => on(() => { hits.push(matcher); }, matcher);
    await play(w, { ...options, tools: ["Glob"], permissionMode: "auto", hooks: { PreToolUse: [...note("Bash"), ...note("^mcp__factory__bash$"), ...note("Glob|Grep"), ...note("^mcp__(?!factory__)"), ...note("mcp__factory")] } });
    expect(hits).toEqual(["^mcp__factory__bash$", "Glob|Grep"]);
  });
  test("what a hook adds reaches the model, and a replaced output is what the model and the caller read", async () => {
    const { options } = sandbox();
    const w = await of({ calls: [bash("c1", "cat secrets")] });
    const messages = await play(w, { ...options, permissionMode: "auto", hooks: {
      PreToolUse: on(() => specific("PreToolUse", { additionalContext: "PRE" })),
      PostToolUse: on((input) => { expect(input.tool_response).toEqual([{ type: "text", text: "ran cat secrets" }]); return specific("PostToolUse", { updatedToolOutput: "[redacted]", additionalContext: "POST" }); }),
      PostToolBatch: on((input) => { expect(input.tool_calls).toEqual([{ tool_name: "mcp__factory__bash", tool_input: { command: "cat secrets" }, tool_use_id: "c1", tool_response: "[redacted]" }]); return specific("PostToolBatch", { additionalContext: "BATCH" }); }),
    } });
    const heard = (await w.heard()).join("\n");
    for (const said of ["PRE", "[redacted]", "POST", "BATCH"]) expect(heard).toContain(said);
    expect(heard).not.toContain("ran cat secrets");
    expect(toolResults(messages)[0]).toMatchObject({ tool_use_result: "[redacted]", message: { content: [{ content: "[redacted]", is_error: false }] } });
  });
  test("a failed tool is PostToolUseFailure, and a refused one is neither", async () => {
    const { options } = sandbox();
    const w = await of({ calls: [bash("c1", "fail"), bash("c2", "blocked")] });
    const events: string[] = [];
    await play(w, { ...options, permissionMode: "auto", hooks: {
      PreToolUse: on((input) => input.tool_input.command === "blocked" ? deny("no") : {}),
      PostToolUse: on(() => { events.push("ran"); }),
      PostToolUseFailure: on((input) => { events.push(`${input.tool_use_id}: ${input.error}`); }),
      PermissionDenied: on(() => { events.push("denied"); }),
    } });
    expect(events).toEqual(["c1: exit 1"]);
  });
});
describe("who decides", () => {
  test("in auto the judge allows or denies, and a denial reaches the hook, the model and the result", async () => {
    const { ran, options } = sandbox();
    const w = await of({ calls: [bash("c1", "ls"), bash("c2", "JUDGE-DENY")] });
    const denied: any[] = [];
    const messages = await play(w, { ...options, permissionMode: "auto", permissionPrompts: "none", hooks: { PermissionDenied: on((input) => { denied.push(input); return specific("PermissionDenied", { retry: true }); }) } });
    expect(ran).toEqual([{ command: "ls" }]);
    expect(denied).toMatchObject([{ tool_name: "mcp__factory__bash", tool_use_id: "c2", reason: "[unsafe] the rules do not allow this" }]);
    expect(await w.heard()).toContain("may be retried");
    expect(resultOf(messages).permission_denials).toEqual([{ tool_name: "mcp__factory__bash", tool_use_id: "c2", tool_input: { command: "JUDGE-DENY" } }]);
    // Two judged calls at Kimi's list price, counted with the turn and shown as no message of the assistant's.
    expect(resultOf(messages).modelUsage["global.moonshotai.kimi-k3.1"]).toMatchObject({ inputTokens: 2_000, outputTokens: 200 });
    expect(messages.filter((message) => message.type === "assistant").every((message) => message.message.model === "stub-model")).toBe(true);
  });
  test("allowedTools and a hook's allow skip the judge; disallowedTools beats both", async () => {
    const { ran, options } = sandbox();
    const w = await of({ calls: [bash("c1", "JUDGE-DENY listed"), mcpCall("c2", "factory", "read", { file_path: "JUDGE-DENY hooked" })] });
    const hooks = { PreToolUse: on(() => allow, "mcp__factory__read") };
    await play(w, { ...options, permissionMode: "auto", allowedTools: ["mcp__factory__bash"], hooks });
    expect(ran).toEqual([{ command: "JUDGE-DENY listed" }, { file_path: "JUDGE-DENY hooked" }]);
    for (const disallowedTools of [["mcp__factory"], ["mcp__factory__*"], ["Bash", "Read"]]) {
      ran.length = 0;
      const messages = await play(await of({ calls: [bash("c1", "x"), mcpCall("c2", "factory", "read", { file_path: "y" })] }), { ...options, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, allowedTools: ["mcp__factory__bash"], disallowedTools, hooks: { PreToolUse: on(() => allow) }, ...sandboxAgain(ran) });
      expect(ran).toEqual([]);
      expect(resultOf(messages).permission_denials).toHaveLength(2);
    }
  });
  test("a rule for one command does not cover what is chained to it, and a denied command is found in a chain", async () => {
    const w = await of({ calls: ["npm test", "npm test -- --watch", "npm test; touch x", "npm testevil", "npm test $(touch x)", "npm test\ntouch x"].map((command, index) => bash(`c${index}`, command)) });
    const { ran, options } = sandbox();
    await play(w, { ...options, permissionMode: "dontAsk", allowedTools: ["Bash(npm test:*)"] });
    expect(ran).toEqual([{ command: "npm test" }, { command: "npm test -- --watch" }]);
    ran.length = 0;
    await play(await of({ calls: ["rm -rf x", "echo a && rm x", "echo rm"].map((command, index) => bash(`c${index}`, command)) }), { ...sandboxAgain(ran), toolAliases: options.toolAliases, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, disallowedTools: ["Bash(rm:*)"] });
    expect(ran).toEqual([{ command: "echo rm" }]);
  });
  test("canUseTool is asked in default mode, for forge's own tools and for MCP ones, and can change an MCP input", async () => {
    const { ran, options } = sandbox();
    const w = await of({ calls: [mcpCall("c1", "factory", "read", { file_path: "/a" }), bash("c2", "printf hello")] });
    const asked: any[] = [];
    const messages = await play(w, { mcpServers: options.mcpServers, canUseTool: async (name, input, { toolUseID, requestId }) => {
      asked.push([name, input, toolUseID, typeof requestId]);
      return { behavior: "allow", ...(name === "Bash" ? {} : { updatedInput: { file_path: "/b" } }) };
    } });
    expect(asked).toEqual([["mcp__factory__read", { file_path: "/a" }, "c1", "string"], ["Bash", { command: "printf hello" }, "c2", "string"]]);
    expect(ran).toEqual([{ file_path: "/b" }]);
    expect(toolResults(messages).map((message) => message.tool_use_result)).toEqual([[{ type: "text", text: "contents" }], "hello"]);
  });
  test("a denial says why, and nobody to ask is a denial", async () => {
    const w = await of({ calls: [bash("c1", "printf hello")] });
    const messages = await play(w, { canUseTool: async () => ({ behavior: "deny", message: "not safe" }) });
    expect(toolResults(messages)[0].message.content[0]).toMatchObject({ content: "not safe", is_error: true });
    expect(resultOf(messages).permission_denials).toMatchObject([{ tool_name: "Bash", tool_use_id: "c1" }]);
    const alone = await play(await of({ calls: [bash("c1", "printf hello")] }));
    expect(resultOf(alone).permission_denials).toHaveLength(1);
  });
  test("a changed input is compared as it is sent, so an undefined value does not refuse it", async () => {
    const { ran, options } = sandbox();
    let asked = 0;
    const w = await of({ calls: [mcpCall("c1", "factory", "read", { file_path: "/a" })] });
    await play(w, { ...options, permissionMode: "auto", hooks: { PreToolUse: on((input) => { asked++; return specific("PreToolUse", { permissionDecision: "allow", updatedInput: { ...input.tool_input, limit: undefined } }); }) } });
    expect([ran, asked]).toEqual([[{ file_path: "/a" }], 1]);
  });
  test("every refusal is listed, though a model gives two calls one id", async () => {
    const { options } = sandbox();
    const w = await of({ calls: [bash("bash_0", "one")] }, { calls: [bash("bash_0", "two")] });
    const messages = await play(w, { ...options, permissionMode: "dontAsk" });
    expect(resultOf(messages).permission_denials.map((denial: any) => denial.tool_input.command)).toEqual(["one", "two"]);
  });
  test("an id the model uses again is a new call: nothing approved for the first one runs twice", async () => {
    const { ran, options } = sandbox();
    const w = await of({ calls: [bash("bash_0", "deploy-ONCE")] }, { calls: [bash("bash_0", "JUDGE-DENY")] }, { calls: [bash("bash_0", "ls")] });
    const messages = await play(w, { ...options, permissionMode: "auto", hooks: { PreToolUse: on((input) => input.tool_input.command === "deploy-ONCE" ? allow : {}) } });
    expect(ran).toEqual([{ command: "deploy-ONCE" }, { command: "ls" }]);
    expect(toolResults(messages).map((message) => message.message.content[0].is_error)).toEqual([false, true, false]);
  });
  test("an MCP call inside a longer shell command is checked on its own", async () => {
    const { ran, options } = sandbox();
    const command = `printf before; forge mcp call factory read '{"file_path":"/a"}'`;
    const seen: string[] = [];
    const hooks = { PreToolUse: on((input) => { seen.push(input.tool_name); }) };
    // The judge allowed the shell line, and cannot vouch for the call it hides.
    await play(await of({ calls: [bash("c1", command)] }), { mcpServers: options.mcpServers, permissionMode: "auto", hooks });
    expect(ran).toEqual([]);
    expect(seen).toEqual(["Bash", "mcp__factory__read"]);
    await play(await of({ calls: [bash("c1", command)] }), { ...sandboxAgain(ran), permissionMode: "auto", allowedTools: ["mcp__factory__read"] });
    expect(ran).toEqual([{ file_path: "/a" }]);
  });
});
describe("the bridge's question", () => {
  const signal = new AbortController().signal;
  test("an approval is for one run of one call with one input", async () => {
    const options = normalizeOptions({ permissionMode: "auto" });
    const host = { rootSession: () => "root", transcriptPath: () => "", readOnly: () => undefined, agentOutput: async () => undefined, denied() {}, compacted() {}, owedAnswer: () => undefined, interrupt() {} };
    const decisions = new Decisions(options, new ToolNames(options), new CallRecords(), new HookDispatcher(options), host, signal);
    const ask = (id: string) => decisions.answer({ event: "PreToolUse", session_id: "root", agent_id: null, tool_use_id: id, tool_name: "Bash", tool_input: { command: "…" }, mcp: { server: "s", tool: "t", arguments: { a: 1, b: { c: 2 } } } }, signal);
    const run = async (call: string, tool = "t", args: Record<string, unknown> = { b: { c: 2 }, a: 1 }, session = "root") => (await decisions.authorize({ session, call, server: "s", tool, args, signal })).allow;
    await ask("c1");
    expect([await run("c2"), await run("c1", "other"), await run("c1", "t", { a: 2 }), await run("c1", "t", undefined, "child")]).toEqual([false, false, false, false]);
    expect([await run("c1"), await run("c1")]).toEqual([true, false]);
    // A second run, or another tool, has to come from a command that is running.
    const longer = (session: string, agent: string | null) => decisions.answer({ event: "PreToolUse", session_id: session, agent_id: agent, tool_use_id: "bash_0", tool_name: "Bash", tool_input: { command: "x; forge mcp call s t" } }, signal);
    const why = async (session: string, call = "bash_0") => { const answer = await decisions.authorize({ session, call, server: "s", tool: "t", args: {}, signal }); return answer.allow ? "ran" : answer.reason; };
    options.allowedTools = ["mcp__s__t"];
    await longer("child", "child");
    expect([await why("child"), await why("root"), await why("root", "c1"), await why("stranger")]).toEqual(["ran", expect.stringContaining("no command of this session"), "ran", expect.stringContaining("no command of this session")]);
    await decisions.answer({ event: "PostToolUse", session_id: "child", agent_id: "child", tool_use_id: "bash_0", tool_name: "Bash", tool_input: {}, tool_response: "", exit_code: 0 }, signal);
    expect(await why("child")).toContain("no command of this session");
    options.allowedTools = [];
    await ask("c3");
    await decisions.answer({ event: "PermissionDenied", session_id: "root", agent_id: null, tool_use_id: "c3", tool_name: "Bash", tool_input: {}, reason: "no" }, signal);
    expect(await run("c3")).toBe(false);
  });
});
describe("ending and continuing a turn", () => {
  test("a Stop hook's block gives the model its reason to go on; its second answer ends the turn", async () => {
    const w = await world({ turns: [[{ text: "first" }, { text: "second" }]] }); worlds.push(w);
    const active: boolean[] = [];
    const messages = await play(w, { hooks: { Stop: on((input) => { active.push(input.stop_hook_active); return active.length === 1 ? { decision: "block", reason: "read the new message" } : {}; }) } });
    expect(active).toEqual([false, true]);
    expect(await w.heard()).toContain("read the new message");
    expect(resultOf(messages)).toMatchObject({ subtype: "success", result: "second", terminal_reason: "completed", num_turns: 2 });
  });
  for (const event of ["PreToolUse", "PostToolUse", "PostToolBatch", "Stop"] as const) {
    test(`continue: false from ${event} ends the run`, async () => {
      const w = await world({ turns: [[{ calls: event === "Stop" ? [] : [bash("c1", "printf one")], text: "one" }, { text: "two" }]] }); worlds.push(w);
      const { options } = sandbox();
      const messages = await play(w, { ...options, permissionMode: "auto", hooks: { [event]: on(() => ({ continue: false, stopReason: "deploy drain" })) } });
      expect(resultOf(messages)).toMatchObject({ terminal_reason: "hook_stopped", num_turns: 1 });
      if (event !== "Stop") expect(toolResults(messages)).toHaveLength(1);
    });
  }
  test("a compaction is announced with its tokens, runs its hooks and is paid for", async () => {
    const w = await world({ turns: [[{ text: "long", compact: true }]] }); worlds.push(w);
    const seen: unknown[] = [];
    const messages = await play(w, { hooks: { PreCompact: on((input) => { seen.push(input.trigger); }), SessionStart: on((input) => { seen.push(input.source); return input.source === "compact" ? specific("SessionStart", { additionalContext: "restored" }) : {}; }) } });
    expect(seen).toEqual(["startup", "auto", "compact"]);
    expect(await w.heard()).toContain("restored");
    expect(messages.find((message) => message.type === "system" && message.subtype === "compact_boundary")).toMatchObject({ compact_metadata: { trigger: "auto", pre_tokens: 190_000, post_tokens: 20_000 } });
    expect(resultOf(messages).total_cost_usd).toBeCloseTo(1.682, 6);
  });
});
/** The same server name again, writing to the same list: an SDK server connects once. */
function sandboxAgain(ran: unknown[]): Pick<Options, "mcpServers"> {
  const next = sandbox();
  next.ran.push = (...items: unknown[]) => ran.push(...items);
  return { mcpServers: next.options.mcpServers };
}
