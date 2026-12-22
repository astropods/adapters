import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createSdkMcpServer } from "./mcp/tool.js";
import { glob, grep, searchText, type GlobInput, type GrepInput } from "./search.js";
import { ADAPTER_TOOL_SERVER, forgeToolConfiguration, type ReservedAdapterTool } from "./tool-aliases.js";
import type { McpSdkServerConfigWithInstance, SdkMcpToolDefinition } from "./types/sdk.js";
import type { Options } from "./types/options.js";

export type ReservedToolContext = {
  /** The text of a skill by its `plugin:name` or bare name. */
  loadSkill?: (name: string) => string | undefined;
  /** What the model is told it can load. */
  skills?: { qualified: string; description: string }[];
  /** The forge executable, beside which its own ripgrep may be installed. */
  forge?: () => string | undefined;
};
/** Register only requested built-ins. StructuredOutput has a server of its own, because its schema is the query's. */
export function reservedToolServer(options: Options, context: ReservedToolContext = {}): McpSdkServerConfigWithInstance | undefined {
  const aliases = forgeToolConfiguration(options).toolAliases;
  const cwd = options.cwd ?? process.cwd();
  const tools: SdkMcpToolDefinition<any>[] = [];
  for (const name of Object.keys(aliases) as ReservedAdapterTool[]) {
    if (aliases[name]?.server !== ADAPTER_TOOL_SERVER) continue;
    if (name === "Glob") tools.push(globTool(cwd, context));
    else if (name === "Grep") tools.push(grepTool(cwd, context));
    else if (name === "Skill") tools.push(skillTool(context));
    else if (name === "SubagentHandback") tools.push(handbackTool());
  }
  return tools.length ? createSdkMcpServer({ name: ADAPTER_TOOL_SERVER, tools }) : undefined;
}
const lines = z.number().int().nonnegative();
function globTool(cwd: string, context: ReservedToolContext): SdkMcpToolDefinition<any> {
  return {
    name: "Glob",
    description: "Find files by name. Takes a glob pattern such as **/*.ts and returns the matching paths, oldest change first.",
    inputSchema: {
      pattern: z.string().describe("The glob pattern, relative to `path`"),
      path: z.string().optional().describe("The directory to search. Leave it out for the working directory"),
    },
    handler: (input: GlobInput, extra: { signal?: AbortSignal }) => searched("Glob", () => glob(input, { cwd, forge: context.forge?.(), signal: extra?.signal })),
  };
}
function grepTool(cwd: string, context: ReservedToolContext): SdkMcpToolDefinition<any> {
  return {
    name: "Grep",
    description: "Search the contents of files with ripgrep. Returns the names of matching files, or their matching lines or counts with `output_mode`.",
    inputSchema: {
      pattern: z.string().describe("The regular expression, in ripgrep's syntax"),
      path: z.string().optional().describe("The file or directory to search. Leave it out for the working directory"),
      glob: z.string().optional().describe("Only search files matching this glob, such as *.ts"),
      type: z.string().optional().describe("Only search files of this ripgrep type, such as js or py"),
      output_mode: z.enum(["content", "files_with_matches", "count"]).optional().describe("What to return. files_with_matches is the default"),
      "-A": lines.optional().describe("Lines to show after each match, with output_mode content"),
      "-B": lines.optional().describe("Lines to show before each match, with output_mode content"),
      "-C": lines.optional().describe("Lines to show around each match, with output_mode content"),
      context: lines.optional().describe("The same as -C"),
      "-n": z.boolean().optional().describe("Show line numbers, with output_mode content. On by default"),
      "-i": z.boolean().optional().describe("Ignore case"),
      multiline: z.boolean().optional().describe("Let the pattern match across lines"),
      head_limit: lines.optional().describe("How many results to return. 250 by default, 0 for all"),
      offset: lines.optional().describe("How many results to skip first"),
    },
    handler: (input: GrepInput, extra: { signal?: AbortSignal }) => searched("Grep", () => grep(input, { cwd, forge: context.forge?.(), signal: extra?.signal })),
  };
}
async function searched(tool: "Glob" | "Grep", run: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const output = await run();
    return { ...text(searchText(tool, output)), structuredContent: output };
  } catch (error) { return { ...text(error instanceof Error ? error.message : String(error)), isError: true }; }
}
function skillTool({ loadSkill, skills = [] }: ReservedToolContext): SdkMcpToolDefinition<any> {
  return {
    name: "Skill",
    description: ["Load a skill's instructions into the conversation, then follow them.", ...(skills.length ? ["The skills you can load:", ...skills.map((skill) => `- ${skill.qualified}: ${skill.description}`)] : [])].join("\n"),
    inputSchema: { skill: z.string().describe("The skill's name"), args: z.string().optional().describe("Arguments for the skill") },
    handler: async ({ skill, args }: { skill: string; args?: string }) => {
      const body = loadSkill?.(skill);
      if (body === undefined) return { ...text(`Unknown skill: ${skill}`), isError: true };
      return text(`${body}${args ? `\n\nSkill arguments: ${args}` : ""}`);
    },
  };
}
/** The report itself is taken where the call is checked, which is where the sub-agent it is from is known. */
function handbackTool(): SdkMcpToolDefinition<any> {
  return {
    name: "SubagentHandback",
    description: "Send your final report to the agent that started you. Call it once, when your work is complete.",
    inputSchema: { message: z.string().describe("The complete report") },
    handler: async () => ({ ...text(JSON.stringify({ success: true })), structuredContent: { success: true } }),
  };
}
function text(value: string): CallToolResult { return { content: [{ type: "text", text: value }] }; }
