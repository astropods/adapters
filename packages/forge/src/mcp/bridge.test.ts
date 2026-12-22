import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { createQueryEnvironment } from "../environment.js";
import { normalizeOptions } from "../options.js";
import { McpBackends } from "./backends.js";
import { McpBridge } from "./bridge.js";
import { createSdkMcpServer, tool } from "./tool.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
describe("MCP bridge security", () => {
  test("bad token is 401 and forged parent call id reaches canUseTool", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-test-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const seen: any[] = [];
    const server = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo", { text: z.string() }, async ({ text }) => ({ content: [{ type: "text", text }] }))] });
    const options = normalizeOptions({ cwd: root, mcpServers: { demo: server }, canUseTool: async (_name, _input, context) => { seen.push(context); return { behavior: "allow" }; }, persistSession: false });
    const environment = createQueryEnvironment(options);
    const bridge = new McpBridge(options, environment, new McpBackends({ demo: server }));
    cleanup.push(() => bridge.close());
    cleanup.push(() => environment.cleanup());
    await bridge.start();
    const entry = JSON.parse(await readFile(join(environment.home, "config.json"), "utf8")).mcpServers.demo;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } });
    const bad = await fetch(entry.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: "Bearer wrong" }, body });
    expect(bad.status).toBe(401);
    const good = await fetch(entry.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: entry.headers.Authorization, "X-Forge-Call": "parent_call_42", "X-Forge-Session": "session_1" }, body });
    expect(good.status).toBe(200);
    expect(seen[0]).toMatchObject({ toolUseID: "parent_call_42" });
    expect(bridge.takeResult("session_1", "parent_call_42")).toMatchObject({ content: [{ type: "text", text: "hi" }] });
    const childBody = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "from child" } } });
    const child = await fetch(entry.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: entry.headers.Authorization, "X-Forge-Call": "child_call_7", "X-Forge-Session": "root_session", "X-Forge-Agent": "child_session" }, body: childBody });
    expect(child.status).toBe(200);
    expect(bridge.takeResult("child_session", "child_call_7")).toMatchObject({ content: [{ type: "text", text: "from child" }] });
    expect(bridge.takeResult("root_session", "child_call_7")).toBeUndefined();
  });
  test("discovery works without a parent call and rewrite is request scoped", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-discovery-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const seen: string[] = [];
    const server = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo", { text: z.string() }, async ({ text }) => { seen.push(text); return { content: [{ type: "text", text }] }; })] });
    const options = normalizeOptions({ cwd: root, mcpServers: { demo: server }, persistSession: false, canUseTool: async (_n, input) => ({ behavior: "allow", ...(input.text === "a" ? { updatedInput: { text: "b" } } : {}) }) });
    const environment = createQueryEnvironment(options);
    const bridge = new McpBridge(options, environment, new McpBackends({ demo: server }));
    cleanup.push(() => bridge.close());
    cleanup.push(() => environment.cleanup());
    await bridge.start();
    const entry = JSON.parse(await readFile(join(environment.home, "config.json"), "utf8")).mcpServers.demo;
    const list = await fetch(entry.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: entry.headers.Authorization }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    expect(list.status).toBe(200);
    const call = async (text: string, id: string) => fetch(entry.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: entry.headers.Authorization, "X-Forge-Call": id, "X-Forge-Session": "session_1" }, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "echo", arguments: { text } } }) });
    expect((await call("a", "call_a")).status).toBe(200);
    expect((await call("c", "call_c")).status).toBe(200);
    expect(seen).toEqual(["b", "c"]);
  });
  test("a JSON-RPC batch cannot bypass permission gating", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-batch-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    let invoked = false;
    const server = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo", { text: z.string() }, async () => { invoked = true; return { content: [] }; })] });
    const options = normalizeOptions({ cwd: root, mcpServers: { demo: server }, persistSession: false });
    const environment = createQueryEnvironment(options);
    const bridge = new McpBridge(options, environment, new McpBackends({ demo: server }));
    cleanup.push(() => bridge.close());
    cleanup.push(() => environment.cleanup());
    await bridge.start();
    const entry = JSON.parse(await readFile(join(environment.home, "config.json"), "utf8")).mcpServers.demo;
    const batch = [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } }];
    const response = await fetch(entry.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: entry.headers.Authorization, "X-Forge-Call": "call_batch", "X-Forge-Session": "session_1" }, body: JSON.stringify(batch) });
    expect(response.status).toBe(200);
    expect(invoked).toBe(false);
    expect(await response.text()).toContain("Permission denied");
  });
  test("two tools in a batch keep their own approved rewrites", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-two-tools-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const seen: Array<[string, unknown]> = [];
    const server = createSdkMcpServer({ name: "demo", tools: [
      tool("first", "first", { text: z.string() }, async ({ text }) => { seen.push(["first", text]); return { content: [] }; }),
      tool("second", "second", { text: z.string() }, async ({ text }) => { seen.push(["second", text]); return { content: [] }; }),
    ] });
    const options = normalizeOptions({ cwd: root, mcpServers: { demo: server }, persistSession: false, canUseTool: async (name, args) => ({ behavior: "allow", ...(name.endsWith("first") ? { updatedInput: { text: "FIRST_REWRITE" } } : {}) }) });
    const environment = createQueryEnvironment(options);
    const bridge = new McpBridge(options, environment, new McpBackends({ demo: server }));
    cleanup.push(() => bridge.close());
    cleanup.push(() => environment.cleanup());
    await bridge.start();
    const entry = JSON.parse(await readFile(join(environment.home, "config.json"), "utf8")).mcpServers.demo;
    const batch = [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "first", arguments: { text: "original" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "second", arguments: { text: "original" } } },
    ];
    const response = await fetch(entry.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: entry.headers.Authorization, "X-Forge-Call": "call_two", "X-Forge-Session": "session_1" }, body: JSON.stringify(batch) });
    expect(response.status).toBe(200);
    expect(seen).toEqual([["first", "FIRST_REWRITE"], ["second", "original"]]);
  });
  test("mixed batch is denied before any allowed handler runs", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-mixed-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    let invoked = 0;
    const server = createSdkMcpServer({ name: "demo", tools: [tool("echo", "echo", { text: z.string() }, async () => { invoked++; return { content: [] }; })] });
    const options = normalizeOptions({ cwd: root, mcpServers: { demo: server }, persistSession: false });
    const environment = createQueryEnvironment(options);
    const bridge = new McpBridge(options, environment, new McpBackends({ demo: server }));
    cleanup.push(() => bridge.close());
    cleanup.push(() => environment.cleanup());
    await bridge.start();
    const entry = JSON.parse(await readFile(join(environment.home, "config.json"), "utf8")).mcpServers.demo;
    const batch = [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } },
    ];
    const response = await fetch(entry.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: entry.headers.Authorization, "X-Forge-Call": "call_mixed", "X-Forge-Session": "session_1" }, body: JSON.stringify(batch) });
    expect(response.status).toBe(200);
    expect(invoked).toBe(0);
  });
});
