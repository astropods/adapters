import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { publicToolName } from "../tool-aliases.js";
import type { McpServerConfig, McpServerStatus } from "../types/sdk.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

/** The longest a timer can wait, about 24 days. A tool runs until it answers or is cancelled, and the MCP client has no way to say so. */
const NO_TIMEOUT = 2 ** 31 - 1;
const newClient = (): Client => new Client({ name: "astropods-adapter-forge", version: "0.1.0" });
/** An in-process server takes one connection, and a caller may give the same one to queries that run at the same time, so they share its client. */
const shared = new WeakMap<McpServer, { client: Promise<Client>; users: number }>();
const ending = new WeakMap<McpServer, Promise<void>>();
function share(server: McpServer): Promise<Client> {
  const entry = shared.get(server) ?? { client: connected(server), users: 0 };
  shared.set(server, entry);
  entry.users++;
  return entry.client;
}
async function connected(server: McpServer): Promise<Client> {
  await ending.get(server);
  const client = newClient();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}
async function leave(server: McpServer): Promise<void> {
  const entry = shared.get(server);
  if (!entry || --entry.users > 0) return;
  shared.delete(server);
  const end = entry.client.then((client) => client.close()).catch(() => {});
  ending.set(server, end);
  await end;
}
export class McpBackend {
  private client: Client = newClient();
  private sharing?: McpServer;
  private _status: McpServerStatus;
  private _tools: Tool[] = [];
  constructor(readonly name: string, readonly config: McpServerConfig) {
    this._status = { name, status: "pending", config };
  }
  get status(): McpServerStatus { return { ...this._status, tools: this._tools.map((t) => ({ name: t.name, description: t.description })) }; }
  get tools(): Tool[] { return this._tools; }
  async connect(environment: NodeJS.ProcessEnv): Promise<void> {
    try {
      if (this.config.type === "sdk") {
        this.sharing = this.config.instance;
        this.client = await share(this.sharing);
      } else await this.client.connect(this.transport(environment));
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await this.client.listTools(cursor ? { cursor } : {});
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      this._tools = tools;
      this._status = {
        name: this.name,
        status: "connected",
        config: this.config,
        serverInfo: this.client.getServerVersion(),
      };
    } catch (error) {
      this._status = { name: this.name, status: "failed", config: this.config, error: message(error) };
      await this.close();
    }
  }
  async call(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    return await this.client.callTool({ name: tool, arguments: args }, undefined, { signal, timeout: NO_TIMEOUT }) as CallToolResult;
  }
  async close(): Promise<void> {
    if (this.sharing) {
      const server = this.sharing;
      this.sharing = undefined;
      return leave(server);
    }
    if (this.config.type === "sdk") return;
    try { await this.client.close(); } catch { /* connection may have failed part-way through initialize */ }
  }
  private transport(environment: NodeJS.ProcessEnv) {
    const config = expandConfig(this.config, environment);
    if (config.type === "sdk") throw new Error("SDK servers are connected in connect()");
    if (config.type === "http") return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
    if (config.type === "sse") return new SSEClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
    const env = Object.fromEntries(Object.entries({ ...environment, ...config.env }).filter((entry): entry is [string, string] => entry[1] !== undefined));
    // Forge's sign-in and its session settings are for forge alone.
    for (const name of Object.keys(env)) if (name === "GATEWAY_KEY" || name.startsWith("FORGE_")) if (config.env?.[name] === undefined) delete env[name];
    return new StdioClientTransport({ command: config.command, args: config.args ?? [], env, stderr: "ignore" });
  }
}
/** `${NAME}` and `${NAME:-default}` in a server's settings, as the SDK reads them. A name with neither a value nor a default is an error, so a missing token is not sent as text. */
export function expandConfig(config: McpServerConfig, environment: NodeJS.ProcessEnv): McpServerConfig {
  if (config.type === "sdk") return config;
  const text = (value: string): string => value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, fallback: string | undefined) => {
    const found = environment[name] ?? fallback;
    if (found === undefined) throw new Error(`Environment variable ${name} is not set`);
    return found;
  });
  const each = (values?: Record<string, string>) => values && Object.fromEntries(Object.entries(values).map(([key, value]) => [key, text(value)]));
  if (config.type === "http" || config.type === "sse") return { ...config, url: text(config.url), headers: each(config.headers) };
  return { ...config, command: text(config.command), args: config.args?.map(text), env: each(config.env) };
}
export class McpBackends {
  private readonly map = new Map<string, McpBackend>();
  constructor(configs: Record<string, McpServerConfig>) {
    for (const [name, config] of Object.entries(configs)) this.map.set(name, new McpBackend(name, config));
  }
  get(name: string): McpBackend | undefined { return this.map.get(name); }
  get connected(): McpBackend[] { return [...this.map.values()].filter((backend) => backend.status.status === "connected"); }
  get statuses(): McpServerStatus[] { return [...this.map.values()].map((b) => b.status); }
  get tools(): string[] {
    return this.connected.flatMap((backend) => backend.tools.map((tool) => publicToolName(backend.name, tool.name)));
  }
  async connectAll(environment: NodeJS.ProcessEnv): Promise<void> {
    await Promise.all([...this.map.values()].map((backend) => backend.connect(environment)));
  }
  async close(): Promise<void> {
    await Promise.allSettled([...this.map.values()].map((backend) => backend.close()));
  }
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
