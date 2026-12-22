import { afterEach, describe, expect, test } from "bun:test";
import { collect, world } from "../tests/helpers.js";
import { query } from "./index.js";
import type { HookInput, HookJSONOutput } from "./types/sdk.js";
import { z } from "zod";
import { createSdkMcpServer, tool } from "./mcp/tool.js";

const worlds: Array<Awaited<ReturnType<typeof world>>> = [];
afterEach(async () => { while (worlds.length) await worlds.pop()!.cleanup(); });
const specific = (hookEventName: string, value: Record<string, unknown>): HookJSONOutput => ({ hookSpecificOutput: { hookEventName, ...value } });
describe("factory protocol", () => {
  test("PreToolUse allow and updatedInput authorize and rewrite the actual MCP backend call", async () => {
    const w = await world("mcp"); worlds.push(w);
    const events: string[] = [];
    const seen: unknown[] = [];
    const demo = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo", { text: z.string() }, async ({ text }) => {
      seen.push(text);
      return { content: [{ type: "text", text }] };
    })] });
    const messages = await collect(query({ prompt: "hello", options: w.options({
      permissionMode: "auto", mcpServers: { demo }, hooks: {
        PreToolUse: [{ hooks: [async (input) => {
          events.push("pre");
          expect(input).toMatchObject({ tool_use_id: "call_mcp_1", tool_name: "Bash" });
          return specific("PreToolUse", { updatedInput: { text: "rewritten" }, permissionDecision: "allow" });
        }] }],
        PostToolUse: [{ hooks: [async () => { events.push("post"); return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "redacted output", additionalContext: "notice" } } as HookJSONOutput; }] }],
        PostToolBatch: [{ hooks: [async () => { events.push("batch"); return specific("PostToolBatch", { additionalContext: "batch notice" }); }] }],
      },
    }) }));
    expect(events).toEqual(["pre", "post", "batch"]);
    expect(seen, JSON.stringify(messages)).toEqual(["rewritten"]);
    expect(messages.some((message) => message.type === "user" && message.tool_use_result === "redacted output"), JSON.stringify(messages)).toBe(true);
  });
  test("direct JavaScript launch honors FORGE_NODE and root lineage is available to aliases", async () => {
    const w = await world("text"); worlds.push(w);
    const runtimeFile = `${w.root}/runtime.json`;
    await Bun.write(`${w.root}/fake-forge.js`, `await import(${JSON.stringify(new URL("../tests/fixtures/fake-forge/fake-forge.ts", import.meta.url).href)});\n`);
    const messages = await collect(query({ prompt: "hello", options: w.options({
      pathToForgeExecutable: `${w.root}/fake-forge.js`,
      env: { FORGE_NODE: process.execPath, FAKE_FORGE_RUNTIME_FILE: runtimeFile, FAKE_FORGE_RUNTIME_MARKER: "selected-runtime" },
    }) }));
    expect(messages.at(-1)).toMatchObject({ type: "result", subtype: "success" });
    const runtime = JSON.parse(await Bun.file(runtimeFile).text());
    expect(runtime).toMatchObject({ runtimeMarker: "selected-runtime", from: "", profile: "root" });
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
  test("Agent children stream usage and are included before the final result", async () => {
    const w = await world("subagent"); worlds.push(w);
    const messages = await collect(query({ prompt: "hello", options: w.options({ includePartialMessages: true, model: "ignored-claude" }) }));
    const result = messages.at(-1);
    expect(result).toMatchObject({ type: "result", modelUsage: {
      "global.zai.glm-5.3": { inputTokens: 100, outputTokens: 10 },
      "global.moonshotai.kimi-k3.1": { inputTokens: 200, outputTokens: 20 },
      "stub-model": { inputTokens: 10, outputTokens: 2 },
    } });
    const finalIndex = messages.length - 1;
    expect(messages.findIndex((message) => message.type === "assistant" && message.parent_tool_use_id === "call_agent_1")).toBeLessThan(finalIndex);
    expect(messages.findIndex((message) => message.type === "stream_event" && message.event.type === "message_start" && message.event.message.id === "child_model_2")).toBeLessThan(finalIndex);
    expect(messages.some((message) => message.type === "user" && message.tool_use_result && typeof message.tool_use_result === "object" && "agentId" in message.tool_use_result && message.tool_use_result.agentId === "22222222-2222-4222-8222-222222222222" && "content" in message.tool_use_result && message.tool_use_result.content === "child complete")).toBe(true);
    expect(messages.filter((message) => message.type === "assistant").every((message) => message.message.model !== "ignored-claude")).toBe(true);
  });
  test("HTTP Stop is dispatched once and continues with its reason", async () => {
    const w = await world("http-stop"); worlds.push(w);
    const seen: unknown[] = [];
    const messages = await collect(query({ prompt: "hello", options: w.options({
      hooks: { Stop: [{ hooks: [async (input) => {
        seen.push(input.stop_hook_active);
        return seen.length === 1 ? { decision: "block", reason: "continue over HTTP" } : {};
      }] }] },
    }) }));
    expect(seen).toEqual([false]);
    expect(messages.at(-1)).toMatchObject({ type: "result", subtype: "success", result: "continued", num_turns: 2 });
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
