import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import type { McpCall } from "../decide.js";
import type { McpServerConfig } from "../types/sdk.js";
import { McpBackends, expandConfig } from "./backends.js";
import { McpBridge } from "./bridge.js";
import { createSdkMcpServer, tool } from "./tool.js";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
async function bridge(authorize: (call: McpCall) => { allow: true; input: Record<string, unknown> } | { allow: false; reason: string } = ({ args }) => ({ allow: true, input: args })) {
  const ran: unknown[] = [];
  const answered: unknown[] = [];
  const demo = createSdkMcpServer({ name: "demo", tools: [
    tool("echo", "echo", { text: z.string() }, async ({ text }) => { ran.push(text); return { content: [{ type: "text", text }] }; }),
    tool("hidden", "hidden", {}, async () => ({ content: [] })),
  ] });
  const instance = new McpBridge(new McpBackends({ demo }), { authorize: async (call) => authorize(call), answered: ({ session, call }, result) => answered.push([session, call, result.content]), hidden: (_server, name) => name === "hidden" });
  cleanup.push(() => instance.close());
  const { demo: entry } = await instance.start({}) as Record<string, { url: string; headers: Record<string, string> }>;
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(entry.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: entry.headers.Authorization, "X-Forge-Call": "c1", "X-Forge-Session": "s1", ...headers }, body: JSON.stringify(body) });
  const echo = (text: string, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "echo", arguments: { text } } });
  return { instance, entry, ran, answered, post, echo };
}
describe("the MCP bridge", () => {
  test("answers only this query's token, on loopback", async () => {
    const { post, echo, ran, entry } = await bridge();
    for (const Authorization of ["", "Bearer wrong", `${entry.headers.Authorization}x`, `Bearer ${"é".repeat(43)}`]) expect((await post(echo("hi"), { Authorization: encodeURI(Authorization).replaceAll("%20", " ") })).status).toBe(401);
    expect((await post(echo("hi"), { Host: "evil.example" })).status).toBe(403);
    expect(ran).toEqual([]);
  });
  test("asks once per call, with the session and call forge names, and runs the input that was approved", async () => {
    const asked: unknown[] = [];
    const { post, echo, ran, answered } = await bridge(({ session, call, server, tool, args }) => { asked.push([session, call, server, tool, args]); return { allow: true, input: { text: "approved" } }; });
    expect((await (await post(echo("asked"))).json()).result.content).toEqual([{ type: "text", text: "approved" }]);
    expect(asked).toEqual([["s1", "c1", "demo", "echo", { text: "asked" }]]);
    expect(ran).toEqual(["approved"]);
    expect(answered).toEqual([["s1", "c1", [{ type: "text", text: "approved" }]]]);
  });
  test("a refused call, a call with no id and a batch run nothing", async () => {
    const { post, echo, ran } = await bridge(() => ({ allow: false, reason: "not this one" }));
    expect((await (await post(echo("hi"))).json()).result).toEqual({ content: [{ type: "text", text: "not this one" }], isError: true });
    const open = await bridge();
    expect((await (await open.post(echo("hi"), { "X-Forge-Call": "" })).json()).result.isError).toBe(true);
    expect((await open.post([echo("a"), echo("b", 2)])).status).toBe(400);
    expect([...ran, ...open.ran]).toEqual([]);
  });
  test("lists without a call id, and leaves out what is hidden", async () => {
    const { post } = await bridge();
    const { result } = await (await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { "X-Forge-Call": "", "X-Forge-Session": "" })).json();
    expect(result.tools.map((entry: { name: string }) => entry.name)).toEqual(["echo"]);
  });
  test("a tool has no time limit of the client's, and closing cancels it", async () => {
    const { instance, post, echo } = await bridge();
    const backend = instance.backends.get("demo")!;
    const callTool = spyOn(backend.client, "callTool").mockImplementation((_params, _schema, options) => new Promise((_, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("cancelled")))));
    const running = post(echo("long")).catch(() => "closed");
    while (!callTool.mock.calls.length) await Bun.sleep(5);
    // The client's own default is 60 seconds.
    expect(callTool.mock.calls[0][2]!.timeout).toBeGreaterThan(24 * 60 * 60 * 1000);
    await instance.close();
    expect(["closed", 200, 400]).toContain(await running.then((answer) => typeof answer === "string" ? answer : answer.status));
  });
});
describe("a server's settings", () => {
  test("take their variables from the environment", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => { seen.push(String(req.headers.authorization)); res.writeHead(404).end(); }).listen(0, "127.0.0.1");
    cleanup.push(() => server.close());
    await new Promise((resolve) => server.once("listening", resolve));
    const url = "http://127.0.0.1:${PORT}/mcp";
    const headers = { Authorization: "Bearer ${TOKEN}" };
    const backends = new McpBackends({ remote: { type: "http", url, headers }, missing: { type: "http", url, headers: { Authorization: "Bearer ${ABSENT}" } } });
    await backends.connectAll({ PORT: String((server.address() as AddressInfo).port), TOKEN: "secret" });
    expect(seen[0]).toBe("Bearer secret");
    expect(seen).not.toContain("Bearer ${ABSENT}");
    expect(backends.statuses.find(({ name }) => name === "missing")).toMatchObject({ status: "failed", error: "Environment variable ABSENT is not set" });
  });
  test("a default stands in for a variable that is not set", () => {
    const config: McpServerConfig = { command: "${BIN:-node}", args: ["--key=${KEY}"], env: { REGION: "${REGION:-}" } };
    expect(expandConfig(config, { KEY: "k" })).toEqual({ command: "node", args: ["--key=k"], env: { REGION: "" } });
  });
  test("a stdio server gets the query's environment without forge's sign-in", async () => {
    const backends = new McpBackends({ s: { command: process.execPath, args: ["-e", "await Bun.write(process.env.OUT, JSON.stringify(process.env))"] } });
    const out = `${process.env.TMPDIR ?? "/tmp"}/forge-stdio-${process.pid}.json`;
    await backends.connectAll({ PATH: process.env.PATH, OUT: out, MINE: "1", GATEWAY_KEY: "k", FORGE_HOME: "/h" });
    const env = JSON.parse(await Bun.file(out).text());
    expect(env.MINE).toBe("1");
    expect(env).not.toHaveProperty("GATEWAY_KEY");
    expect(env).not.toHaveProperty("FORGE_HOME");
  });
});
