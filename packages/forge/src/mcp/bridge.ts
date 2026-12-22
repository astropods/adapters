import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpCall, McpVerdict } from "../decide.js";
import { bearerMatches, readJson } from "../hook-server.js";
import type { McpServerConfig } from "../types/sdk.js";
import type { McpBackend, McpBackends } from "./backends.js";

const MAX_BODY = 32 * 1024 * 1024;
export type BridgeOptions = {
  authorize(call: McpCall): Promise<McpVerdict>;
  /** A tool answered. The session and call are forge's own. */
  answered(call: McpCall, result: CallToolResult): void;
  /** Names a listing leaves out. */
  hidden(server: string, tool: string): boolean;
};
/**
 * The loopback MCP server forge reaches every configured server through, in-process SDK servers included. Each request carries the token
 * of this query, and each call the session and id forge knows it by; a call is made only when `authorize` allows it.
 */
export class McpBridge {
  private server?: Server;
  private readonly token = randomBytes(32).toString("base64url");
  private port = 0;
  private closing = false;
  private readonly controllers = new Set<AbortController>();
  constructor(readonly backends: McpBackends, private readonly options: BridgeOptions) {}
  /** Connects the servers, starts listening, and returns the entries for forge's config. */
  async start(environment: NodeJS.ProcessEnv): Promise<Record<string, McpServerConfig>> {
    await this.backends.connectAll(environment);
    if (this.closing) throw new Error("The query is closed");
    this.server = createServer((req, res) => void this.handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) respond(res, 400, { error: error instanceof Error ? error.message : String(error) });
      else res.destroy();
    }));
    // A tool may run for an hour, and Node ends a request that has not finished in five minutes.
    this.server.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("The MCP bridge did not bind a port");
    this.port = address.port;
    return Object.fromEntries(this.backends.connected.map(({ name }) => [name, this.forgeConfig(name)]));
  }
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    for (const controller of this.controllers) controller.abort(new Error("query closed"));
    await this.backends.close();
    const { server } = this;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  private forgeConfig(name: string): McpServerConfig {
    return {
      type: "http", url: `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(name)}`,
      headers: { Authorization: `Bearer ${this.token}`, "X-Forge-Call": "${FORGE_PARENT_CALL}", "X-Forge-Session": "${FORGE_PARENT_SESSION}" },
    };
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? "";
    const name = url.startsWith("/mcp/") ? decodeURIComponent(url.slice(5).split("?")[0]) : "";
    if (!["127.0.0.1", "localhost"].includes((req.headers.host ?? "").split(":")[0])) return respond(res, 403, { error: "invalid Host header" });
    if (!bearerMatches(req.headers.authorization, this.token)) return respond(res, 401, { error: "invalid bridge token" });
    const backend = this.backends.get(name);
    if (!backend) return respond(res, 404, { error: "unknown MCP server" });
    const controller = new AbortController();
    this.controllers.add(controller);
    const abort = () => controller.abort(new Error("forge cancelled the call"));
    res.once("close", abort);
    try {
      const body = req.method === "POST" ? await readJson(req, MAX_BODY) : undefined;
      // A batch would put several calls under the one call id in the headers.
      if (Array.isArray(body)) return respond(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batched MCP requests are not supported" } });
      const facade = this.facade(backend, String(req.headers["x-forge-session"] ?? ""), String(req.headers["x-forge-call"] ?? ""), controller.signal);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await facade.connect(transport);
      const answered = new Promise<void>((resolve) => res.once("close", resolve));
      await transport.handleRequest(req, res, body);
      await answered;
      await facade.close();
    } finally {
      this.controllers.delete(controller);
      res.off("close", abort);
    }
  }
  private facade(backend: McpBackend, session: string, call: string, signal: AbortSignal): McpServer {
    const facade = new McpServer({ name: `forge-bridge-${backend.name}`, version: "1.0.0" }, { capabilities: { tools: {} } });
    facade.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: backend.tools.filter((tool) => !this.options.hidden(backend.name, tool.name)) }));
    facade.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (!session || !call) return failed("This call does not say which forge call it is for, so it was not made");
      const request = { session, call, server: backend.name, tool: params.name, args: params.arguments ?? {}, signal };
      const verdict = await this.options.authorize(request);
      if (!verdict.allow) return failed(verdict.reason);
      const result = await backend.call(params.name, verdict.input, signal).catch((error: unknown) => failed(error instanceof Error ? error.message : String(error)));
      this.options.answered({ ...request, args: verdict.input }, result);
      return result;
    });
    return facade;
  }
}
function failed(text: string): CallToolResult { return { content: [{ type: "text", text }], isError: true }; }
function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
