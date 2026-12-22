import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { bash, call, collect, mcpCall, on, play, resultOf, specific, toolResults, toolUses, world, type FakeScript, type World } from "../tests/helpers.js";
import { AbortError, ForgeProcessError, ForgeVersionError } from "./errors.js";
import { query } from "./index.js";
import { createSdkMcpServer, tool } from "./mcp/tool.js";
import { normalizeOptions } from "./options.js";
import type { SDKMessage, SDKUserMessage } from "./types/sdk.js";

const worlds: World[] = [];
afterEach(async () => { while (worlds.length) await worlds.pop()!.cleanup(); });
const make = async (script: Parameters<typeof world>[0]): Promise<World> => { const w = await world(script); worlds.push(w); return w; };
const turns = (...all: FakeScript["turns"]): FakeScript => ({ turns: all });
const user = (text: string): SDKUserMessage => ({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
// A temp folder of this file's own, so what other tests leave there for a moment is not counted here.
process.env.TMPDIR = mkdtempSync(join(tmpdir(), "adapter-forge-query-"));
const folders = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith("astro-forge-")).sort();
const events = (messages: SDKMessage[]): any[] => messages.flatMap((message) => message.type === "stream_event" ? [message.event] : []);
const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

describe("messages", () => {
  test("a text turn", async () => {
    const messages = await play(await make("text"), { sessionId: "11111111-1111-4111-8111-111111111111" });
    expect(messages.map((message) => message.type)).toEqual(["system", "assistant", "result"]);
    expect(messages[0]).toMatchObject({ subtype: "init", session_id: "11111111-1111-4111-8111-111111111111", model: "auto" });
    expect(messages[1]).toMatchObject({ message: { model: "stub-model", content: [{ type: "text", text: "hello from forge" }], usage: { input_tokens: 10, output_tokens: 2 } } });
    expect(messages[2]).toMatchObject({ subtype: "success", result: "hello from forge", total_cost_usd: 0.002, num_turns: 1, usage: { input_tokens: 10, output_tokens: 2 } });
  });
  test("streaming follows the API: one start per reply, blocks in order, and its stop after the tools it asked for", async () => {
    const messages = await play(await make(turns([{ thinking: "hm", text: "checking the files", calls: [bash("c1", "printf one"), bash("c2", "printf two")] }, { text: "done" }])), { includePartialMessages: true, allowedTools: ["Bash"] });
    const seen = events(messages);
    expect(seen.filter((event) => event.type === "message_start").map((event) => event.message.id)).toEqual(["msg_1_1", "msg_1_2"]);
    expect(seen.filter((event) => event.type === "message_stop")).toHaveLength(2);
    const first = seen.slice(0, seen.findIndex((event) => event.type === "message_stop"));
    expect(first.filter((event) => event.type === "content_block_start").map((event) => [event.index, event.content_block.type])).toEqual([[0, "thinking"], [1, "text"], [2, "tool_use"]]);
    expect(first.filter((event) => event.type === "content_block_start").length).toBe(first.filter((event) => event.type === "content_block_stop").length);
    expect(first.filter((event) => event.delta?.type === "text_delta").map((event) => event.delta.text).join("")).toBe("checking the files");
    expect(toolUses(messages).map((block) => block.id)).toEqual(["c1", "c2"]);
    expect(toolResults(messages).map((message) => message.tool_use_result)).toEqual(["one", "two"]);
  });
  test("cost and per-model figures add up over the conversation, a turn's usage does not", async () => {
    const messages = await play(await make("multi-turn"), {}, (async function* () { yield user("one"); yield user("two"); })());
    const results = messages.filter((message) => message.type === "result") as any[];
    expect(results.map((result) => [result.result, result.total_cost_usd, result.usage.input_tokens, result.modelUsage["stub-model"].inputTokens])).toEqual([["answer 1", 0.002, 10, 10], ["answer 2", 0.004, 10, 20]]);
  });
  test("init lists the tools and servers a caller configured, and none of the adapter's own", async () => {
    const demo = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo", {}, async () => ({ content: [] }))] });
    const messages = await play(await make("text"), { mcpServers: { demo, broken: { type: "stdio", command: "/definitely/not/a/server" } }, tools: ["Bash", "Glob"], toolAliases: { Bash: "mcp__demo__echo" }, outputFormat: { type: "json_schema", schema } });
    expect(messages[0]).toMatchObject({ tools: ["mcp__demo__echo", "Glob", "StructuredOutput"], mcp_servers: [{ name: "demo", status: "connected" }, { name: "broken", status: "failed" }] });
  });
});
describe("structured output", () => {
  test("is returned when the model gives it", async () => {
    expect(resultOf(await play(await make("structured"), { outputFormat: { type: "json_schema", schema } }))).toMatchObject({ subtype: "success", structured_output: { answer: "structured answer" } });
  });
  test("is asked for again when the model stops without it, and its refusals say why", async () => {
    const give = (value: unknown) => ({ calls: [call("s", "StructuredOutput", { value })] });
    const w = await make(turns([{ text: "here you go" }, give({ wrong: 1 }), { text: "done" }, give({ answer: "yes" }), { text: "done" }]));
    expect(resultOf(await play(w, { outputFormat: { type: "json_schema", schema } }))).toMatchObject({ subtype: "success", structured_output: { answer: "yes" } });
    const heard = await w.heard();
    expect(heard[0]).toContain("You must call the StructuredOutput tool");
    expect(heard.join("\n")).toContain("must have required property 'answer'");
  });
  test("ends in the SDK's error when it never comes, unless a hook ended the run", async () => {
    expect(resultOf(await play(await make("text"), { outputFormat: { type: "json_schema", schema } }))).toMatchObject({ subtype: "error_max_structured_output_retries", terminal_reason: "structured_output_retry_exhausted", num_turns: 6 });
    expect(resultOf(await play(await make("text"), { outputFormat: { type: "json_schema", schema }, hooks: { Stop: on(() => ({ continue: false, stopReason: "suspended" })) } }))).toMatchObject({ subtype: "success", terminal_reason: "hook_stopped" });
  });
});
describe("ending", () => {
  test("a model API failure is a typed assistant error right before the result", async () => {
    const cases = { "Error: 429 Too many requests": "rate_limit", "[forge] Error: 401 Incorrect API key": "authentication_failed", "[forge] Error: 529 overloaded_error": "overloaded", "Error: 503 upstream": "server_error", "[forge] Error: Connection error.": "server_error", "something else in line 4290": "unknown" };
    await Promise.all(Object.entries(cases).map(async ([rpcError, error]) => {
      const messages = await play(await make({ turns: [], rpcError }));
      expect(messages.at(-2)).toMatchObject({ type: "assistant", error });
      expect(messages.at(-1)).toMatchObject({ subtype: "error_during_execution", terminal_reason: "api_error", errors: [rpcError] });
    }));
  });
  test("limits have their own subtypes", async () => {
    expect(resultOf(await play(await make("max-turns")))).toMatchObject({ subtype: "error_max_turns" });
    expect(resultOf(await play(await make("budget"), { maxBudgetUsd: 1 }))).toMatchObject({ subtype: "error_max_budget_usd" });
    const two = await play(await make("budget"), { maxBudgetUsd: 3 }, (async function* () { yield user("one"); yield user("two"); })());
    expect(two.filter((message) => message.type === "result").map((message: any) => message.subtype)).toEqual(["success", "error_max_budget_usd"]);
  });
  test("an old forge and a crashed one throw", async () => {
    await expect(play(await make("old-forge"))).rejects.toThrow(ForgeVersionError);
    await expect(play(await make("crash"))).rejects.toThrow(ForgeProcessError);
  });
  test("a missing folder fails at once and says so", async () => {
    const started = Date.now();
    await expect(play(await make("text"), { cwd: "/definitely/not/here" })).rejects.toThrow("options.cwd is not a directory: /definitely/not/here");
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
describe("control", () => {
  test("a run the judge keeps refusing ends as an error, not as an answer", async () => {
    const schemaed = { outputFormat: { type: "json_schema" as const, schema } };
    for (const options of [{}, schemaed]) {
      expect(resultOf(await play(await make(turns([{ text: "stopped after three denials", status: "denied" }])), options))).toMatchObject({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools", errors: [expect.stringContaining("denied")] });
    }
  });
  test("an abort ends the query while a hook of the run's start or end never answers", async () => {
    for (const event of ["UserPromptSubmit", "SessionEnd", "SessionStart"] as const) {
      const controller = new AbortController();
      const reached = Promise.withResolvers<void>();
      const reading = play(await make("text"), { abortController: controller, hooks: { [event]: on(() => { reached.resolve(); return new Promise<void>(() => {}); }) } });
      await reached.promise;
      controller.abort();
      expect(await Promise.race([reading.then(() => "ended", (error) => error.constructor.name), Bun.sleep(3_000).then(() => "stuck")])).toBe("AbortError");
    }
  });
  test("a call cancelled before it began still has its tool_use before its result", async () => {
    const w = await make(turns([{ text: "on it", calls: [bash("c1", "deploy"), bash("c2", "never asked")] }]));
    const messages: SDKMessage[] = [];
    const q = query({ prompt: "hello", options: w.options({ permissionMode: "auto", hooks: { PreToolUse: on(async () => { void q.interrupt(); await Bun.sleep(50); }) } }) });
    for await (const message of q) messages.push(message);
    const asked = toolUses(messages).map((block) => block.id);
    expect(asked[0]).toBe("c1");
    expect(toolUses(messages)[0]).toMatchObject({ name: "Bash", input: { command: "deploy" } });
    for (const result of toolResults(messages)) expect(asked).toContain(result.message.content[0].tool_use_id);
    expect(messages.findIndex((message) => message.type === "assistant" && JSON.stringify(message).includes('"c1"'))).toBeLessThan(messages.findIndex((message) => message.type === "user"));
  });
  test("a prompt forge cannot take fails its own turn, and a document is read or said to be missing", async () => {
    const w = await make("multi-turn");
    const image = { type: "image", source: { type: "base64", media_type: "image/bmp", data: "AA==" } };
    const documents = [{ type: "document", title: "notes", source: { type: "text", media_type: "text/plain", data: "remember the milk" } }, { type: "document", title: "scan", source: { type: "base64", media_type: "application/pdf", data: "AA==" } }];
    const say = (content: unknown): SDKUserMessage => ({ type: "user", message: { role: "user", content: content as never }, parent_tool_use_id: null });
    const messages = await play(w, {}, (async function* () { yield say([image]); yield say(documents); })());
    expect(messages.filter((message) => message.type === "result").map((message: any) => message.subtype)).toEqual(["error_during_execution", "success"]);
    const sent = JSON.stringify((await w.log()).filter((entry) => entry.kind === "prompt").at(-1));
    expect(sent).toContain("remember the milk");
    expect(sent).toContain("\\\"scan\\\" was attached and cannot be read here");
  });
  test("queries that run at once can share an in-process server, and either may end first", async () => {
    let calls = 0;
    const demo = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo", {}, async () => { calls++; return { content: [{ type: "text", text: "hi" }] }; })] });
    const options = { mcpServers: { demo }, permissionMode: "bypassPermissions" as const, allowDangerouslySkipPermissions: true };
    const w = await make(turns([{ calls: [mcpCall("c1", "demo", "echo", {})] }, { text: "done" }]));
    const all = await Promise.all([play(w, options), play(w, options), play(w, options)]);
    all.push(await play(w, options));
    expect(all.map((messages) => [(messages[0] as any).mcp_servers[0].status, toolResults(messages)[0].tool_use_result])).toEqual(Array(4).fill(["connected", [{ type: "text", text: "hi" }]]));
    expect(calls).toBe(4);
  });
  test("interrupt ends the turn and keeps the conversation, and the caller's controller", async () => {
    const w = await make("interrupt");
    const controller = new AbortController();
    const q = query({ prompt: (async function* () { yield user("one"); yield user("two"); })(), options: w.options({ abortController: controller }) });
    const messages: SDKMessage[] = [];
    for await (const message of q) {
      messages.push(message);
      if (message.type === "system") setTimeout(() => void q.interrupt(), 50);
    }
    const results = messages.filter((message) => message.type === "result") as any[];
    expect(results.map((result) => [result.subtype, result.result ?? result.stop_reason])).toEqual([["error_during_execution", "cancelled"], ["success", "answer 2"]]);
    expect(JSON.stringify(messages[1])).toContain("working");
    expect(controller.signal.aborted).toBe(false);
  });
  test("an abort during a turn throws, and one that came first starts nothing", async () => {
    const w = await make("interrupt");
    const controller = new AbortController();
    const q = query({ prompt: "hello", options: w.options({ abortController: controller }) });
    await q.next();
    controller.abort();
    await expect(collect(q)).rejects.toThrow(AbortError);
    const before = folders();
    const late = query({ prompt: "hello", options: w.options({ abortController: controller }) });
    await expect(late.next()).rejects.toThrow(AbortError);
    expect((await w.log()).filter((entry) => entry.kind === "started")).toHaveLength(1);
    expect(folders()).toEqual(before);
  });
  test("nothing is left behind by a query that is never read, aborted before it is, aborted while it starts, or refused", async () => {
    const w = await make({ ...turns([{ text: "hello" }]), startDelayMs: 300 });
    const before = folders();
    query({ prompt: "hello", options: w.options() });
    const controller = new AbortController();
    const unread = query({ prompt: "hello", options: w.options({ abortController: controller }) });
    controller.abort();
    await expect(unread.next()).rejects.toThrow(AbortError);
    expect(() => query({ prompt: "hello", options: w.options({ skills: ["none:none"] }) })).toThrow("no local plugin");
    const starting = new AbortController();
    const early = query({ prompt: "hello", options: w.options({ abortController: starting }) });
    const reading = early.next();
    setTimeout(() => starting.abort(), 100);
    await expect(reading).rejects.toThrow(AbortError);
    await early.return();
    expect(folders()).toEqual(before);
  });
  test("closing twice, and leaving the loop early, both end it", async () => {
    const w = await make("interrupt");
    for await (const message of query({ prompt: "hello", options: w.options() })) if (message.type === "system") break;
    const q = query({ prompt: "hello", options: w.options() });
    const reading = collect(q);
    q.close();
    q.close();
    await reading;
    expect(await q.next()).toEqual({ done: true, value: undefined });
  });
  test("no signal handler is added: what a signal means is the host's to say", async () => {
    const counts = () => (["SIGTERM", "SIGINT"] as const).map((signal) => process.listenerCount(signal));
    const before = counts();
    await play(await make("text"));
    expect(counts()).toEqual(before);
  });
  test("streamInput adds turns", async () => {
    const w = await make("multi-turn");
    const q = query({ prompt: (async function* () { yield user("one"); await Bun.sleep(300); })(), options: w.options() });
    const reading = collect(q);
    await q.streamInput((async function* () { yield user("two"); })());
    expect((await reading).filter((message) => message.type === "result")).toHaveLength(2);
  });
  test("setPermissionMode asks for the same consent as the option, and `auto` is judged from its first call", async () => {
    const w = await make(turns([{ text: "ready" }], [{ calls: [bash("c1", "printf JUDGE-DENY"), bash("c2", "printf fine")] }, { text: "done" }]));
    let release!: () => void;
    const changed = new Promise<void>((resolve) => { release = resolve; });
    const q = query({ prompt: (async function* () { yield user("one"); await changed; yield user("two"); })(), options: w.options() });
    const reading = collect(q);
    await expect(q.setPermissionMode("bypassPermissions")).rejects.toThrow("allowDangerouslySkipPermissions");
    await expect(q.setPermissionMode("everything" as never)).rejects.toThrow("Unknown permissionMode");
    await q.setPermissionMode("auto");
    release();
    const messages = await reading;
    expect(toolResults(messages).map((message) => message.message.content[0].is_error)).toEqual([true, false]);
    expect(resultOf(messages).permission_denials).toMatchObject([{ tool_use_id: "c1" }]);
  });
  test("a model choice is accepted and does nothing", async () => {
    const q = query({ prompt: "hello", options: (await make("text")).options({ model: "ignored" }) });
    await q.setModel("different");
    expect(await q.supportedModels()).toMatchObject([{ value: "auto" }]);
    expect((await collect(q))[0]).toMatchObject({ model: "auto" });
  });
  test("a prompt hook can add to a prompt or stop it", async () => {
    const w = await make("text");
    await play(w, { hooks: { UserPromptSubmit: on(() => specific("UserPromptSubmit", { additionalContext: "remember this" })) } });
    expect(JSON.stringify((await w.log()).find((entry) => entry.kind === "prompt"))).toContain("remember this");
    const blocked = await make("text");
    expect(resultOf(await play(blocked, { hooks: { UserPromptSubmit: on(() => ({ decision: "block", reason: "not today" })) } }))).toMatchObject({ is_error: true, errors: ["The prompt was not sent: not today"] });
    expect((await blocked.log()).some((entry) => entry.kind === "prompt")).toBe(false);
  });
  test("session hooks fire in order", async () => {
    const order: string[] = [];
    const note = (name: string) => on(() => { order.push(name); });
    await play(await make("tool"), { allowedTools: ["Bash"], hooks: Object.fromEntries(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolBatch", "Stop", "SessionEnd"].map((name) => [name, note(name)])) });
    expect(order).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolBatch", "Stop", "SessionEnd"]);
  });
});
describe("sessions", () => {
  test("a fork goes on from a copied folder under a new id, and does not pay for what the first run spent", async () => {
    const w = await make(turns([{ calls: [bash("c1", "printf one")] }, { text: "done" }]));
    const first = { sessionId: "11111111-1111-4111-8111-111111111111", permissionMode: "auto" as const, persistSession: true };
    const home = join(w.root, "claude-a");
    await play(w, { ...first, env: { CLAUDE_CONFIG_DIR: home } });
    const project = join(home, "projects", readdirSync(join(home, "projects"))[0]);
    const lines = readFileSync(join(project, `${first.sessionId}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => line.type)).toEqual(["system", "user", "assistant", "user", "assistant", "system"]);
    expect(lines[1]).toMatchObject({ message: { content: "hello" } });
    expect(lines.slice(1).map((line) => line.parentUuid)).toEqual(lines.slice(0, -1).map((line) => line.uuid));
    await cp(home, join(w.root, "claude-b"), { recursive: true });
    const id = "22222222-2222-4222-8222-222222222222";
    const messages = await play(w, { env: { CLAUDE_CONFIG_DIR: join(w.root, "claude-b") }, persistSession: true, resume: first.sessionId, forkSession: true, sessionId: id });
    expect(messages[0]).toMatchObject({ session_id: id });
    expect(Object.keys(resultOf(messages).modelUsage)).toEqual(["stub-model"]);
    expect((await w.log()).filter((entry) => entry.kind === "session").at(-1).params._meta.forge).toMatchObject({ sessionId: id, forkFrom: first.sessionId });
  });
  test("resume keeps the id, and says what is missing", async () => {
    const w = await make("multi-turn");
    const env = { CLAUDE_CONFIG_DIR: join(w.root, "claude") };
    const first = await play(w, { env, persistSession: true });
    const id = (first[0] as any).session_id;
    expect((await play(w, { env, persistSession: true, resume: id }))[0]).toMatchObject({ session_id: id });
    await expect(play(w, { env, persistSession: true, resume: "99999999-9999-4999-8999-999999999999" })).rejects.toThrow("Cannot resume session");
    await expect(play(w, { resume: id, sessionId: id })).rejects.toThrow("requires options.forkSession");
  });
  test("continue finds the folder's newest session, by whatever path the folder is named", async () => {
    const w = await make("multi-turn");
    const link = `${w.root}-link`;
    symlinkSync(w.root, link);
    try {
      const forge = { sessionDir: join(w.root, "sessions") };
      const first = await play(w, { persistSession: true, forge });
      expect((await play(w, { persistSession: true, forge, continue: true, cwd: link }))[0]).toMatchObject({ session_id: (first[0] as any).session_id });
    } finally { rmSync(link); }
  });
  test("persistSession false writes nothing outside its own folder", async () => {
    const w = await make("text");
    await play(w, { env: { CLAUDE_CONFIG_DIR: join(w.root, "claude") } });
    expect(existsSync(join(w.root, "claude"))).toBe(false);
  });
  test("a long transcript is appended to, not written again for every message", async () => {
    const size = 1_500;
    const w = await make(turns([{ calls: Array.from({ length: size }, (_, index) => call(`c${index}`, "Read", { path: "x".repeat(4_000) })) }, { text: "done" }]));
    const started = Date.now();
    await play(w, { env: { CLAUDE_CONFIG_DIR: join(w.root, "claude") }, persistSession: true, allowedTools: ["Read"] });
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);
});
describe("the process forge runs in", () => {
  test("gets the environment the caller gives, with forge's sign-in and nothing else of the host's", async () => {
    const w = await make("text");
    Object.assign(process.env, { FACTORY_SECRET: "x", GATEWAY_KEY: "placeholder", ANTHROPIC_API_KEY: "x" });
    try {
      await play(w, { env: { MINE: "1", ANTHROPIC_API_KEY: "y" } });
      const [{ env }] = await w.log();
      expect(env).toContain("MINE");
      expect(env).toContain("GATEWAY_KEY");
      expect(env).not.toContain("FACTORY_SECRET");
      expect(env).not.toContain("ANTHROPIC_API_KEY");
    } finally { for (const name of ["FACTORY_SECRET", "GATEWAY_KEY", "ANTHROPIC_API_KEY"]) delete process.env[name]; }
  });
  test("offers skills by name and puts an agent's skills in its prompt", async () => {
    const w = await make(turns([{ calls: [call("s1", "Skill", { skill: "work:review" }), call("s2", "Skill", { skill: "work:other" })] }, { text: "done" }]));
    const plugin = join(w.root, "work");
    mkdirSync(join(plugin, "skills", "review"), { recursive: true });
    writeFileSync(join(plugin, "skills", "review", "SKILL.md"), "---\ndescription: Review a change\n---\nLook twice.");
    const options = { plugins: [{ type: "local" as const, path: plugin }], skills: ["work:review"] };
    const messages = await play(w, options);
    expect(toolResults(messages).map((message) => [message.message.content[0].is_error, JSON.stringify(message.tool_use_result).includes("Look twice")])).toEqual([[false, true], [true, false]]);
    expect(messages[0]).toMatchObject({ skills: ["work:review"] });
    // A sub-agent's skills come from the plugins, whether or not the main agent may load them.
    const agents = { a: { description: "d", prompt: "p", skills: ["work:review"] } };
    expect(resultOf(await play(await make("text"), { plugins: options.plugins, agents }))).toMatchObject({ subtype: "success" });
    await expect(play(await make("text"), { ...options, agents: { a: { ...agents.a, skills: ["work:absent"] } } })).rejects.toThrow("SKILL.md");
  });
});
test("reserved server names are refused", () => {
  expect(() => normalizeOptions({ mcpServers: { structured_output: createSdkMcpServer({ name: "structured_output" }) } })).toThrow("reserved");
});
test("an SDK tool's own error is an error result and no denial", async () => {
  const demo = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo", { text: z.string() }, async () => ({ content: [{ type: "text", text: "tool failed" }], isError: true }))] });
  const messages = await play(await make(turns([{ calls: [mcpCall("c1", "demo", "echo", { text: "hi" })] }, { text: "done" }])), { mcpServers: { demo }, allowedTools: ["mcp__demo__echo"] });
  expect(toolResults(messages)[0].message.content[0]).toMatchObject({ is_error: true, content: "tool failed" });
  expect(resultOf(messages).permission_denials).toEqual([]);
});
