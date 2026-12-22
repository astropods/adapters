import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { QueryEnvironment } from "../environment.js";
import type { NormalizedOptions } from "../options.js";
import { gateMcpTool } from "../permissions.js";
import { McpBackends, type McpBackend } from "./backends.js";

type JsonRpcCall = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
};
type Authorization = {
  capability: string;
  id?: string | number | null;
  tool?: string;
  originalArguments?: Record<string, unknown>;
  allowed: boolean;
  updatedInput?: Record<string, unknown>;
  denial?: CallToolResult;
};
type Correlation = {
  result?: CallToolResult;
  updatedInput?: Record<string, unknown>;
  permissionDenied?: boolean;
};
export class McpBridge {
  private server?: Server;
  private readonly token = randomBytes(32).toString("base64url");
  private port = 0;
  private closing = false;
  private readonly controllers = new Set<AbortController>();
  private readonly correlations = new Map<string, Correlation>();
  onResult?: (sessionId: string, callId: string, result: CallToolResult, updatedInput?: Record<string, unknown>, permissionDenied?: boolean) => void;
  onHandback?: (agentId: string, message: string) => void;
  constructor(
    private readonly options: NormalizedOptions,
    private readonly environment: QueryEnvironment,
    readonly backends: McpBackends,
    private readonly preAuthorized: boolean | ((request: { server: string; tool: string; args: Record<string, unknown>; callId: string }) => boolean | { updatedInput?: Record<string, unknown> }) = false,
  ) {}
  async start(): Promise<void> {
    await this.backends.connectAll(this.environment.env);
    this.server = createServer((req, res) => void this.handle(req, res).catch((error) => {
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
      if (!res.writableEnded) res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("MCP bridge did not bind a TCP port");
    this.port = address.port;
    this.environment.updateMcpServers(Object.fromEntries(this.backends.statuses.map(({ name }) => [name, this.forgeConfig(name)])) as Record<string, import("../types/sdk.js").McpServerConfig>);
  }
  takeResult(sessionId: string, callId: string): CallToolResult | undefined {
    const key = correlationKey(sessionId, callId);
    const result = this.correlations.get(key)?.result;
    // Keep updatedInput until the terminal message has projected it; only the
    // result is consumable, and close() bounds the remaining records.
    return result;
  }
  takeUpdatedInput(sessionId: string, callId: string): Record<string, unknown> | undefined {
    return this.correlations.get(correlationKey(sessionId, callId))?.updatedInput;
  }
  isPermissionDenial(sessionId: string, callId: string): boolean {
    return this.correlations.get(correlationKey(sessionId, callId))?.permissionDenied === true;
  }
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    for (const controller of this.controllers) controller.abort(new Error("query closed"));
    this.controllers.clear();
    await this.backends.close();
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.correlations.clear();
  }
  private forgeConfig(name: string): Record<string, unknown> {
    return {
      type: "http",
      url: `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(name)}`,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "X-Forge-Call": "${FORGE_PARENT_CALL}",
        "X-Forge-Session": "${FORGE_PARENT_SESSION}",
        "X-Forge-Agent": "${FORGE_FROM}",
        "X-Forge-Agent-Type": "${FORGE_AGENT_PROFILE}",
      },
    };
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const name = this.serverName(req);
    if (!name) return void respond(res, 404, { error: "not found" });
    const backend = this.backends.get(name);
    if (!backend) return void respond(res, 404, { error: `unknown MCP server ${name}` });
    if (!validHost(req.headers.host)) return void respond(res, 403, { error: "invalid Host header" });
    if (!this.authorized(req)) return void respond(res, 401, { error: "invalid bridge bearer token" });
    const controller = new AbortController();
    this.controllers.add(controller);
    const abort = () => controller.abort(new Error("forge disconnected the MCP call"));
    req.once("aborted", abort);
    res.once("close", abort);
    try {
      const body = await readBody(req);
      // Child aliases have their own session id. FORGE_FROM identifies that child;
      // FORGE_PARENT_SESSION identifies the root whose Agent call owns the result.
      const session = header(req, "x-forge-agent") || header(req, "x-forge-session");
      const call = header(req, "x-forge-call");
      const authorizations = await this.authorizeBody(body, backend, session, call, controller.signal);
      const forwarded = rewrittenBody(body, authorizations);
      if (authorizations.some((authorization) => authorization.denial)) {
        return void respond(res, 200, this.errorResponses(body, authorizations));
      }
      const facade = new McpServer({ name: `forge-bridge-${name}`, version: "1.0.0" }, { capabilities: { tools: {} } });
      this.installFacade(facade, backend, name, session, call, authorizations, controller.signal);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        enableDnsRebindingProtection: true,
        allowedHosts: [`127.0.0.1:${this.port}`, `localhost:${this.port}`],
      });
      await facade.connect(transport);
      res.once("close", () => void transport.close().catch(() => {}));
      await transport.handleRequest(req, res, forwarded);
    } finally {
      this.controllers.delete(controller);
      req.off("aborted", abort);
      res.off("close", abort);
    }
  }
  private serverName(req: IncomingMessage): string | undefined {
    if (!req.url?.startsWith("/mcp/")) return undefined;
    return decodeURIComponent(req.url.slice(5).split("?")[0]);
  }
  private async authorizeBody(
    body: unknown,
    backend: McpBackend,
    session: string,
    call: string,
    signal: AbortSignal,
  ): Promise<Authorization[]> {
    const messages = Array.isArray(body) ? body : [body];
    const authorizations: Authorization[] = [];
    for (const message of messages) {
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        authorizations.push({ capability: "", allowed: false, denial: { content: [{ type: "text", text: "Invalid JSON-RPC request" }], isError: true } });
        continue;
      }
      const request = message as JsonRpcCall;
      if (request.method !== "tools/call") {
        authorizations.push({ capability: randomBytes(16).toString("hex"), allowed: true, id: request.id });
        continue;
      }
      if (!session || !call) {
        authorizations.push({ capability: "", allowed: false, denial: { content: [{ type: "text", text: "X-Forge-Session and X-Forge-Call are required for tools/call" }], isError: true } });
        continue;
      }
      const args = request.params?.arguments ?? {};
      const tool = String(request.params?.name ?? "");
      const decision = await gateMcpTool(this.options, {
        server: backend.name, tool, args, toolUseId: call, internal: backend.internal,
        readOnlyHint: backend.tools.find((entry) => entry.name === tool)?.annotations?.readOnlyHint,
        signal,
        preAuthorized: typeof this.preAuthorized === "function"
          ? this.preAuthorized({ server: backend.name, tool, args, callId: call })
          : this.preAuthorized,
      });
      if (!decision.allow) {
        const denial = { content: [{ type: "text", text: decision.reason ?? "Permission denied" }], isError: true } satisfies CallToolResult;
        this.correlations.set(correlationKey(session, call), { result: denial, permissionDenied: true });
        this.onResult?.(session, call, denial, undefined, true);
        authorizations.push({ capability: "", allowed: false, denial });
      } else {
        const authorization = { capability: randomBytes(24).toString("hex"), allowed: true, id: request.id, tool, originalArguments: args, updatedInput: decision.updatedInput };
        // The facade compares request arguments against the original binding below;
      // updatedInput is applied only at the backend boundary.
        authorizations.push(authorization);
      }
    }
    return authorizations;
  }
  private installFacade(
    facade: McpServer,
    backend: McpBackend,
    serverName: string,
    session: string,
    call: string,
    authorizations: Authorization[],
    requestSignal: AbortSignal,
  ): void {
    const allowed = new Set(authorizations.filter((authorization) => authorization.allowed).map((authorization) => authorization.capability));
    facade.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: backend.tools.filter((tool) => !(this.options.disallowedTools ?? []).some((rule) => rule === `mcp__${serverName}__${tool.name}` || rule === tool.name)),
    }));
    facade.server.setRequestHandler(CallToolRequestSchema, async (request: any, extra: any) => {
      const authorization = authorizations.find((candidate) =>
        candidate.allowed && candidate.tool === request.params.name &&
        JSON.stringify(candidate.updatedInput ?? candidate.originalArguments ?? {}) === JSON.stringify(request.params.arguments ?? {}),
      );
      if (!authorization || !allowed.has(authorization.capability)) {
        return { content: [{ type: "text", text: "MCP call was not authorized" }], isError: true };
      }
      const args = authorization.updatedInput ?? request.params.arguments ?? {};
      if (serverName === "forge_adapter" && request.params.name === "SubagentHandback") {
        const message = String((args as { message?: unknown }).message ?? "");
        if (message) this.onHandback?.(session, message);
      }
      const result = await backend.call(request.params.name, args, AbortSignal.any([extra.signal, requestSignal]));
      this.correlations.set(correlationKey(session, call), { result, updatedInput: authorization.updatedInput });
      this.onResult?.(session, call, result, authorization.updatedInput);
      return result;
    });
  }
  private errorResponses(body: unknown, authorizations: Authorization[]): unknown {
    const messages = Array.isArray(body) ? body : [body];
    const responses = messages.map((message, index) => {
      const request = message as JsonRpcCall;
      if (!request || request.id === undefined) return null;
      const authorization = authorizations[index];
      if (authorization?.denial && request.method === "tools/call") {
        return { jsonrpc: "2.0", id: request.id, result: authorization.denial };
      }
      if (authorization?.denial) return { jsonrpc: "2.0", id: request.id, error: { code: -32600, message: authorization.denial.content[0]?.type === "text" ? authorization.denial.content[0].text : "Request denied" } };
      return { jsonrpc: "2.0", id: request.id, error: { code: -32600, message: "Batch rejected before execution because another call was denied" } };
    }).filter(Boolean);
    return Array.isArray(body) ? responses : responses[0];
  }
  private authorized(req: IncomingMessage): boolean {
    const supplied = header(req, "authorization");
    const expected = `Bearer ${this.token}`;
    return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
  }
}
/** Apply a PreToolUse rewrite before the MCP SDK validates tool arguments. */
function rewrittenBody(body: unknown, authorizations: Authorization[]): unknown {
  if (Array.isArray(body)) return body.map((message, index) => rewrittenMessage(message, authorizations[index]));
  return rewrittenMessage(body, authorizations[0]);
}
function rewrittenMessage(message: unknown, authorization?: Authorization): unknown {
  if (!authorization?.allowed || !authorization.updatedInput || !message || typeof message !== "object" || Array.isArray(message)) return message;
  const request = message as JsonRpcCall;
  if (request.method !== "tools/call" || request.params?.name !== authorization.tool) return message;
  return { ...request, params: { ...request.params, arguments: authorization.updatedInput } };
}
function correlationKey(session: string, call: string): string { return `${session}\0${call}`; }
function validHost(host: string | undefined): boolean {
  const name = host?.split(":")[0];
  return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
}
function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}
async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.method !== "POST") return undefined;
  let data = "";
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 10 * 1024 * 1024) throw new Error("MCP request body is too large");
  }
  try { return data ? JSON.parse(data) : undefined; }
  catch { throw new Error("Invalid JSON in MCP request"); }
}
function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
