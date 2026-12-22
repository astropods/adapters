import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createSdkMcpServer } from "./mcp/tool.js";
import { ADAPTER_TOOL_SERVER, forgeToolConfiguration, type ReservedAdapterTool } from "./tool-aliases.js";
import type { McpSdkServerConfigWithInstance } from "./types/sdk.js";
import type { Options } from "./types/options.js";

const exec = promisify(execFile);
const MAX_OUTPUT = 2 * 1024 * 1024;
export type ReservedToolContext = {
  /** Fully qualified plugin:name skills, supplied by the local plugin loader (B5). */
  loadSkill?: (name: string) => Promise<string | undefined> | string | undefined;
  /** Children return through this callback; absence fails closed rather than claiming delivery. */
  handback?: (message: string) => Promise<void> | void;
};

/** Register only requested built-ins. StructuredOutput retains its schema-specific existing server. */
export function reservedToolServer(options: Options, context: ReservedToolContext = {}): McpSdkServerConfigWithInstance | undefined {
  const aliases = forgeToolConfiguration(options).toolAliases;
  const tools: Array<{ name: string; definition: ToolDefinition }> = [];
  for (const name of Object.keys(aliases) as ReservedAdapterTool[]) {
    if (aliases[name]?.server !== ADAPTER_TOOL_SERVER) continue;
    switch (name) {
      case "Glob": tools.push({ name, definition: globTool(options.cwd) }); break;
      case "Grep": tools.push({ name, definition: grepTool(options.cwd) }); break;
      case "Skill": tools.push({ name, definition: skillTool(context.loadSkill) }); break;
      case "SubagentHandback": tools.push({ name, definition: handbackTool(context.handback) }); break;
    }
  }
  if (!tools.length) return undefined;
  return createSdkMcpServer({
    name: ADAPTER_TOOL_SERVER,
    tools: tools.map(({ name, definition }) => ({
      name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      handler: definition.handler,
    })),
  });
}

type ToolDefinition = {
  description: string;
  inputSchema: Record<string, any>;
  handler: (args: any, extra: unknown) => Promise<CallToolResult>;
};
function globTool(cwd = process.cwd()): ToolDefinition {
  return {
    description: "Find files by name using a glob pattern. Returns matching paths, one per line.",
    inputSchema: { pattern: z.string().describe("Glob pattern, for example **/*.ts"), path: z.string().optional().describe("Directory to search (defaults to cwd)") },
    handler: async ({ pattern, path }) => rg(cwd, ["--files", "--glob", pattern], path),
  };
}
function grepTool(cwd = process.cwd()): ToolDefinition {
  return {
    description: "Search file contents with ripgrep. Returns matching lines as path:line:text.",
    inputSchema: {
      pattern: z.string().describe("Rust regular expression to search for"),
      path: z.string().optional().describe("File or directory to search (defaults to cwd)"),
      glob: z.string().optional().describe("Limit matches to files matching this glob"),
      "-i": z.boolean().optional().describe("Case-insensitive search"),
      "-C": z.number().int().nonnegative().optional().describe("Lines of context around each match"),
      output_mode: z.enum(["content", "files_with_matches", "count"]).optional().describe("Result format; content is the default"),
      head_limit: z.number().int().positive().optional().describe("Maximum number of matches per file"),
    },
    handler: async ({ pattern, path, glob, "-i": insensitive, "-C": context, output_mode: outputMode, head_limit: limit }) => {
      const args = ["--line-number", "--color", "never"];
      if (insensitive) args.push("--ignore-case");
      if (context !== undefined) args.push("--context", String(context));
      if (glob !== undefined) args.push("--glob", glob);
      if (limit !== undefined) args.push("--max-count", String(limit));
      if (outputMode === "files_with_matches") args.push("--files-with-matches");
      else if (outputMode === "count") args.push("--count");
      else args.push("--with-filename");
      args.push("--regexp", pattern);
      return rg(cwd, args, path);
    },
  };
}
async function rg(cwd: string, args: string[], path?: string): Promise<CallToolResult> {
  try {
    const { stdout } = await exec("rg", [...args, "--", resolve(cwd, path ?? ".")], { cwd, maxBuffer: MAX_OUTPUT });
    return text(stdout || "No matches found");
  } catch (error) {
    const failure = error as { code?: number; stderr?: string; message?: string };
    if (failure.code === 1 && !failure.stderr) return text("No matches found");
    return { ...text(failure.stderr || failure.message || "ripgrep failed"), isError: true };
  }
}
function skillTool(loadSkill: ReservedToolContext["loadSkill"]): ToolDefinition {
  return {
    description: "Load a named skill's instructions into the conversation.",
    inputSchema: { skill: z.string().describe("The skill name, optionally qualified as plugin:name"), args: z.string().optional().describe("Optional skill arguments") },
    handler: async ({ skill, args }) => {
      const body = await loadSkill?.(skill);
      if (body === undefined) return { ...text(`Unknown or unavailable skill: ${skill}`), isError: true };
      return text(`${body}${args ? `\n\nSkill arguments: ${args}` : ""}`);
    },
  };
}
function handbackTool(handback: ReservedToolContext["handback"]): ToolDefinition {
  return {
    description: "Return the final report from a sub-agent to its parent. Use once, when the assigned work is complete.",
    inputSchema: { message: z.string().describe("The complete report for the parent agent") },
    handler: async ({ message }) => {
      if (!handback) return { ...text("Nothing was sent: SubagentHandback is available only inside a delegated sub-agent"), isError: true };
      await handback(message);
      return text(JSON.stringify({ success: true }));
    },
  };
}
function text(value: string): CallToolResult {
  return { content: [{ type: "text", text: value }] };
}
