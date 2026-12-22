import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { collect, world } from "../tests/helpers.js";
import { query } from "./index.js";
import { createSdkMcpServer, tool } from "./mcp/tool.js";
import { ForgeProcessError, ForgeVersionError } from "./errors.js";
import { normalizeOptions } from "./options.js";
import type { SDKMessage } from "./types/sdk.js";

const worlds: Array<Awaited<ReturnType<typeof world>>> = [];
afterEach(async () => { while (worlds.length) await worlds.pop()!.cleanup(); });
async function runScenario(scenario: string, options: Parameters<ReturnType<typeof world>["options"]>[0] = {}, prompt: any = "hello"): Promise<SDKMessage[]> {
  const w = await world(scenario); worlds.push(w);
  return collect(query({ prompt, options: w.options(options) }));
}
describe("query goldens", { timeout: 15_000 }, () => {
  test("text turn and usage", async () => {
    const messages = await runScenario("text");
    expect(messages[0]).toMatchObject({ type: "system", subtype: "init", session_id: "11111111-1111-4111-8111-111111111111" });
    expect(messages.filter((m) => m.type === "assistant").map((m) => m.type === "assistant" && m.message.content[0])).toEqual([{ type: "text", text: "hello from forge", citations: null }]);
    expect(messages.at(-1)).toMatchObject({ type: "result", subtype: "success", result: "hello from forge", total_cost_usd: 0.002, usage: { input_tokens: 10, output_tokens: 2 } });
  });
  test("tool use and result", async () => {
    const messages = await runScenario("tool");
    expect(messages.some((m) => m.type === "assistant" && m.message.content.some((b) => b.type === "tool_use" && b.name === "Bash"))).toBe(true);
    expect(messages.some((m) => m.type === "user" && m.tool_use_result === "forged")).toBe(true);
  });
  test("permission allow and deny with reason", async () => {
    const allowed: any[] = [];
    const allow = await runScenario("permission-allow", { canUseTool: async (_name, _input, context) => { allowed.push(context); return { behavior: "allow" }; } });
    expect(allowed[0]).toMatchObject({ toolUseID: "call_bash_1" });
    expect(allowed[0].requestId).toBeString();
    expect(allow.at(-1)).toMatchObject({ subtype: "success" });
    const deny = await runScenario("permission-deny", { canUseTool: async () => ({ behavior: "deny", message: "not safe" }) });
    expect(deny.some((m) => m.type === "user" && m.tool_use_result === "not safe")).toBe(true);
    expect(deny.at(-1)).toMatchObject({ permission_denials: [{ tool_name: "Bash", tool_use_id: "call_bash_1" }] });
  });
  test("SDK tool through the real bridge", async () => {
    const seen: any[] = [];
    const server = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo text", { text: z.string() }, async ({ text }) => { seen.push(text); return { content: [{ type: "text", text: `echo:${text}` }] }; })] });
    const messages = await runScenario("mcp", { mcpServers: { demo: server }, allowedTools: ["mcp__demo__echo"] });
    expect(seen).toEqual(["hi"]);
    expect(messages.some((m) => m.type === "assistant" && m.message.content.some((b) => b.type === "tool_use" && b.name === "mcp__demo__echo"))).toBe(true);
    expect(messages.some((m) => m.type === "user" && JSON.stringify(m.tool_use_result).includes("echo:hi"))).toBe(true);
  });
  test("updatedInput reaches the SDK handler", async () => {
    const seen: any[] = [];
    const server = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo text", { text: z.string() }, async ({ text }) => { seen.push(text); return { content: [{ type: "text", text }] }; })] });
    const postInputs: unknown[] = [];
    const messages = await runScenario("mcp", { mcpServers: { demo: server }, canUseTool: async () => ({ behavior: "allow", updatedInput: { text: "updated" } }) });
    expect(seen).toEqual(["updated"]);
    expect(postInputs).toEqual([]);
    expect(messages.some((m) => m.type === "assistant" && m.message.content.some((b) => b.type === "tool_use" && JSON.stringify(b.input).includes("updated")))).toBe(true);
  });
  test("denied SDK tool never invokes handler", async () => {
    let invoked = false;
    const server = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo text", { text: z.string() }, async () => { invoked = true; return { content: [] }; })] });
    const messages = await runScenario("mcp", { mcpServers: { demo: server } });
    expect(invoked).toBe(false);
    expect(messages.some((m) => m.type === "user" && JSON.stringify(m.tool_use_result).includes("Permission denied"))).toBe(true);
    expect(messages.at(-1)).toMatchObject({ permission_denials: [{ tool_name: "mcp__demo__echo", tool_use_id: "call_mcp_1" }] });
  });
  test("an allowed MCP execution error is not a permission denial", async () => {
    const server = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo text", { text: z.string() }, async () => ({ content: [{ type: "text", text: "tool failed" }], isError: true }))] });
    const messages = await runScenario("mcp", { mcpServers: { demo: server }, allowedTools: ["mcp__demo__echo"] });
    expect(messages.at(-1)).toMatchObject({ permission_denials: [] });
  });
  test("failed MCP backend is reported without aborting the query", async () => {
    expect(() => normalizeOptions({ mcpServers: { structured_output: createSdkMcpServer({ name: "structured_output" }) } })).toThrow("reserved");
    const messages = await runScenario("text", { mcpServers: { broken: { type: "stdio", command: "/definitely/not/a/server" } } });
    expect(messages[0]).toMatchObject({ type: "system", mcp_servers: [{ name: "broken", status: "failed" }] });
    expect(messages.at(-1)).toMatchObject({ type: "result", subtype: "success" });
  });
  test("partial stream has complete Anthropic lifecycle", async () => {
    const messages = await runScenario("text", { includePartialMessages: true });
    const events = messages.filter((m) => m.type === "stream_event").map((m) => m.type === "stream_event" && m.event.type);
    expect(events[0]).toBe("message_start");
    expect(events).toContain("content_block_delta");
    expect(events.at(-1)).toBe("message_stop");
    expect(messages.some((m) => m.type === "assistant" && m.message.content.some((b) => b.type === "text" && b.text === "hello from forge"))).toBe(true);
  });
  test("max turns and RPC error map to result subtypes", async () => {
    expect((await runScenario("max-turns")).at(-1)).toMatchObject({ subtype: "error_max_turns" });
    const messages = await runScenario("rpc-error");
    expect(messages.some((message) => message.type === "assistant" && message.error === "unknown" && message.message.content[0]?.type === "text" && message.message.content[0].text === "scripted turn failure")).toBe(true);
    expect(messages.at(-1)).toMatchObject({ subtype: "error_during_execution", terminal_reason: "api_error", errors: ["scripted turn failure"] });
  });
  test("old forge fails at feature negotiation", async () => {
    const w = await world("old-forge"); worlds.push(w);
    expect(collect(query({ prompt: "hello", options: w.options() }))).rejects.toThrow(ForgeVersionError);
  });
  test("crash throws ForgeProcessError", async () => {
    const w = await world("crash"); worlds.push(w);
    expect(collect(query({ prompt: "hello", options: w.options() }))).rejects.toThrow(ForgeProcessError);
  });
});
