import Ajv, { type ValidateFunction } from "ajv";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpSdkServerConfigWithInstance, OutputFormat } from "./types/sdk.js";

export const STRUCTURED_OUTPUT_SERVER = "structured_output";
export const STRUCTURED_OUTPUT_PROMPT =
  "Return the final answer by calling the StructuredOutput tool on the structured_output MCP server. " +
  "Discover its schema first, then pass the complete answer as that tool's `value` argument. Do not call it more than once.";
export class StructuredOutputCapture {
  readonly config?: McpSdkServerConfigWithInstance;
  private _value: unknown;
  private _error?: string;
  constructor(format?: OutputFormat) {
    if (format) this.config = this.makeServer(format.schema);
  }
  get value(): unknown { return this._value; }
  beginTurn(): void { this._value = undefined; this._error = undefined; }
  get attempted(): boolean { return this._value !== undefined || this._error !== undefined; }
  get error(): string | undefined { return this._error; }
  private makeServer(schema: Record<string, unknown>): McpSdkServerConfigWithInstance {
    const instance = new McpServer({ name: STRUCTURED_OUTPUT_SERVER, version: "1.0.0" }, { capabilities: { tools: {} } });
    const validate = compile(schema);
    instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{
        name: "StructuredOutput",
        description: "Submit the final answer in the required JSON schema",
        inputSchema: { type: "object", properties: { value: schema }, required: ["value"], additionalProperties: false },
      }],
    }));
    instance.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const value = (request.params.arguments as { value?: unknown } | undefined)?.value;
      if (!validate(value)) {
        this._error = `Structured output does not match the schema: ${validate.errors?.map((e) => `${e.instancePath} ${e.message}`).join("; ")}`;
        return errorResult(this._error);
      }
      this._value = value;
      this._error = undefined;
      return { content: [{ type: "text", text: "Structured output accepted." }] };
    });
    return { type: "sdk", name: STRUCTURED_OUTPUT_SERVER, instance, __adapterOwned: true } as McpSdkServerConfigWithInstance;
  }
}
function compile(schema: Record<string, unknown>): ValidateFunction {
  const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
  return ajv.compile(schema);
}
function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
