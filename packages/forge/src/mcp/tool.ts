import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpSdkServerConfigWithInstance, SdkMcpToolDefinition } from "../types/sdk.js";

export function tool<Schema extends Record<string, any>>(
  name: string,
  description: string,
  inputSchema: Schema,
  handler: (args: any, extra: unknown) => Promise<CallToolResult>,
  extras?: { annotations?: SdkMcpToolDefinition<Schema>["annotations"]; _meta?: Record<string, unknown>; alwaysLoad?: boolean },
): SdkMcpToolDefinition<Schema> {
  return {
    name,
    description,
    inputSchema,
    handler,
    annotations: extras?.annotations,
    _meta: {
      ...extras?._meta,
      ...(extras?.alwaysLoad ? { "anthropic/alwaysLoad": true } : {}),
    },
  };
}
export function createSdkMcpServer(options: {
  name: string;
  version?: string;
  instructions?: string;
  tools?: Array<SdkMcpToolDefinition<any>>;
  alwaysLoad?: boolean;
}): McpSdkServerConfigWithInstance {
  const instance = new McpServer(
    { name: options.name, version: options.version ?? "1.0.0" },
    { capabilities: { tools: options.tools ? {} : undefined }, instructions: options.instructions },
  );
  for (const definition of options.tools ?? []) {
    instance.registerTool(definition.name, {
      description: definition.description,
      inputSchema: definition.inputSchema,
      annotations: definition.annotations,
      _meta: {
        ...definition._meta,
        ...(options.alwaysLoad ? { "anthropic/alwaysLoad": true } : {}),
      },
    }, definition.handler);
  }
  return { type: "sdk", name: options.name, instance };
}
