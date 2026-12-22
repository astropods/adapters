import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServerConfig, McpServerStatus } from "../types/sdk.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

export class McpBackend {
  readonly client: Client;
  private _status: McpServerStatus;
  private _tools: Tool[] = [];
  constructor(readonly name: string, readonly config: McpServerConfig, readonly internal = false) {
    this.client = new Client({ name: "astropods-adapter-forge", version: "0.1.0" });
    this._status = { name, status: "pending", config };
  }
  get status(): McpServerStatus { return { ...this._status, tools: this._tools.map((t) => ({ name: t.name, description: t.description })) }; }
  get tools(): Tool[] { return this._tools; }
  async connect(environment: NodeJS.ProcessEnv): Promise<void> {
    try {
      if (this.config.type === "sdk") {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await this.config.instance.connect(serverTransport);
        await this.client.connect(clientTransport);
      } else await this.client.connect(this.transport(environment));
      const listed = await this.client.listTools();
      this._tools = listed.tools;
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
    return await this.client.callTool({ name: tool, arguments: args }, undefined, { signal }) as CallToolResult;
  }
  async close(): Promise<void> {
    try { await this.client.close(); } catch { /* connection may have failed part-way through initialize */ }
  }
  private transport(environment: NodeJS.ProcessEnv) {
    if (this.config.type === "sdk") throw new Error("SDK transports are connected in connect()");
    if (this.config.type === "http") {
      return new StreamableHTTPClientTransport(new URL(this.config.url), {
        requestInit: { headers: this.config.headers },
      });
    }
    if (this.config.type === "sse") {
      return new SSEClientTransport(new URL(this.config.url), {
        requestInit: { headers: this.config.headers },
      });
    }
    return new StdioClientTransport({
      command: this.config.command,
      args: this.config.args ?? [],
      env: Object.fromEntries(Object.entries({ ...environment, ...this.config.env }).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      stderr: "pipe",
    });
  }
}
export class McpBackends {
  private readonly map = new Map<string, McpBackend>();
  constructor(configs: Record<string, McpServerConfig>) {
    for (const [name, config] of Object.entries(configs)) this.map.set(name, new McpBackend(name, config, name === "structured_output" && (config as any).__adapterOwned === true));
  }
  get(name: string): McpBackend | undefined { return this.map.get(name); }
  get statuses(): McpServerStatus[] { return [...this.map.values()].map((b) => b.status); }
  get tools(): string[] {
    return [...this.map.values()].flatMap((b) => b.status.status === "connected" ? b.tools.map((t) => `mcp__${b.name}__${t.name}`) : []);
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
