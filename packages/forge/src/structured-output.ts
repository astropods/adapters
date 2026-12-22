import Ajv, { type ValidateFunction } from "ajv";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpSdkServerConfigWithInstance, OutputFormat } from "./types/sdk.js";

export const STRUCTURED_OUTPUT_SERVER = "structured_output";
const MAX_REMINDERS = 5;
export const STRUCTURED_OUTPUT_PROMPT = "Give your final answer by calling the StructuredOutput tool once, with the complete answer as its `value`.";
export class StructuredOutputCapture {
  readonly config?: McpSdkServerConfigWithInstance;
  private _value: unknown;
  private _error?: string;
  private asked = 0;
  constructor(format?: OutputFormat) {
    if (format) this.config = this.makeServer(format.schema);
  }
  get value(): unknown { return this._value; }
  beginTurn(): void { this._value = undefined; this._error = undefined; this.asked = 0; }
  /** Why the turn has no answer in the schema, once it has ended. */
  get missing(): string | undefined {
    return !this.config || this._value !== undefined ? undefined : this._error ?? "The model did not return structured output";
  }
  /** What to tell a model that stopped without its answer, as many times as the SDK does. */
  reminder(): string | undefined {
    if (this.missing === undefined || this.asked >= MAX_REMINDERS) return undefined;
    this.asked++;
    return `You must call the StructuredOutput tool with your final answer to finish.${this._error ? ` Your last call was refused: ${this._error}` : ""}`;
  }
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
        this._error = `Structured output does not match the schema: ${validate.errors?.map((e) => `${e.instancePath || "value"} ${e.message}`).join("; ")}`;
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
