import { claudeToolName, forgeInput, normalizeInput, toolRuleMatches } from "./mapping/tools.js";
import type { Options } from "./types/options.js";

/** Private bridge server for built-ins that forge does not implement. */
export const ADAPTER_TOOL_SERVER = "forge_adapter";
export const RESERVED_ADAPTER_TOOLS = ["Glob", "Grep", "Skill", "StructuredOutput", "SubagentHandback"] as const;
export type ReservedAdapterTool = typeof RESERVED_ADAPTER_TOOLS[number];
export const FORGE_BUILT_IN_TOOLS = ["Bash", "Agent", "AgentMessage", "Job", "Read", "Edit", "WebSearch", "CompanyMemory"] as const;

export type ForgeToolAlias = { server: string; tool: string };
export type ForgeToolConfiguration = {
  toolAliases: Record<string, ForgeToolAlias>;
  tools?: string[];
  mcpDescriptions: true;
};

/** What forge is told to offer: everything configured but what `disallowedTools` names whole, which the SDK does not show the model either. */
export function offeredTools(options: Options): ForgeToolConfiguration {
  const config = forgeToolConfiguration(options);
  const names = new ToolNames(options);
  const off = (options.disallowedTools ?? []).filter((rule) => !rule.includes("(")).map((rule) => names.rule(rule));
  const dropped = (name: string): boolean => {
    const alias = Object.hasOwn(config.toolAliases, name) ? config.toolAliases[name] : undefined;
    // Forge's own Bash is also the way to every MCP tool with no alias, so it stays, and each command is refused where calls are decided.
    if (!alias && name === "Bash") return false;
    return off.some((rule) => toolRuleMatches(rule, alias ? publicToolName(alias.server, alias.tool) : name, {}, "deny"));
  };
  const listed = config.tools ?? (Object.keys(config.toolAliases).some(dropped) ? [...FORGE_BUILT_IN_TOOLS, ...Object.keys(config.toolAliases)] : undefined);
  return {
    ...config, toolAliases: Object.fromEntries(Object.entries(config.toolAliases).filter(([name]) => !dropped(name))),
    ...(listed ? { tools: [...new Set(listed)].filter((name) => !dropped(name) || (name === "Bash" && !config.tools)) } : {}),
  };
}
/** Config for A1. A present tools array is an exact built-in allow-list, not a hint. */
export function forgeToolConfiguration(options: Options): ForgeToolConfiguration {
  if (options.mcpServers?.[ADAPTER_TOOL_SERVER]) {
    throw new Error(`mcpServers.${ADAPTER_TOOL_SERVER} is reserved for adapter-hosted tools`);
  }
  const toolAliases: Record<string, ForgeToolAlias> = {};
  const add = (name: string, target: string, native = false): void => {
    const { server, tool } = parseMcpToolName(target, `tool alias ${name}`);
    if ((!native && name.startsWith("mcp__")) || !name || name.includes("(")) {
      throw new Error(`Invalid tool alias name ${JSON.stringify(name)}; use a model-visible tool name`);
    }
    if (toolAliases[name] && (toolAliases[name].server !== server || toolAliases[name].tool !== tool)) {
      throw new Error(`Tool ${name} has conflicting aliases`);
    }
    toolAliases[name] = { server, tool };
  };
  // With no exact list, a sub-agent may ask for one of these by itself.
  const requested = new Set(Array.isArray(options.tools) ? options.tools : Object.values(options.agents ?? {}).flatMap((agent) => agent.tools ?? []).map(bareName));
  for (const name of RESERVED_ADAPTER_TOOLS) {
    const target = name === "StructuredOutput" ? "mcp__structured_output__StructuredOutput" : `mcp__${ADAPTER_TOOL_SERVER}__${name}`;
    const explicit = options.toolAliases?.[name];
    if (explicit !== undefined && explicit !== target) {
      throw new Error(`${name} is reserved for an adapter-hosted tool and cannot be aliased elsewhere`);
    }
    const needed = requested.has(name) || explicit !== undefined || (name === "StructuredOutput" && options.outputFormat !== undefined)
      || (name === "Skill" && (options.skills === "all" || (options.skills?.length ?? 0) > 0))
      || (name === "SubagentHandback" && options.agents !== undefined);
    if (needed) add(name, target);
  }
  for (const [name, target] of Object.entries(options.toolAliases ?? {})) {
    if ((RESERVED_ADAPTER_TOOLS as readonly string[]).includes(name) && !toolAliases[name]) {
      throw new Error(`${name} is reserved for an adapter-hosted tool`);
    }
    if (!toolAliases[name]) add(name, target);
  }
  const nativeNames = new Set<string>([...FORGE_BUILT_IN_TOOLS, ...RESERVED_ADAPTER_TOOLS, ...Object.keys(toolAliases)]);
  for (const target of options.forge?.nativeTools ?? []) {
    const { tool } = parseMcpToolName(target, "forge.nativeTools");
    // The short name is convenient when unambiguous. A full MCP identity is also
    // a valid native function name and makes collisions unambiguous.
    const name = [...nativeNames].some((existing) => existing.toLowerCase() === tool.toLowerCase()) ? target : tool;
    add(name, target, true);
    nativeNames.add(name);
  }
  const listedTools = Array.isArray(options.tools)
    ? [...options.tools, ...Object.keys(toolAliases)]
    : options.tools?.type === "preset"
      ? [...FORGE_BUILT_IN_TOOLS, ...Object.keys(toolAliases)]
      : undefined;
  return {
    toolAliases,
    ...(listedTools ? { tools: [...new Set(listedTools)] } : {}),
    mcpDescriptions: true,
  };
}

/** An adapter-hosted tool keeps its Claude name; any other MCP tool is `mcp__<server>__<tool>`. */
export function publicToolName(server: string, tool: string): string {
  return server === ADAPTER_TOOL_SERVER || server === "structured_output" ? tool : `mcp__${server}__${tool}`;
}
export type McpMeta = { server: string; tool: string; arguments: Record<string, unknown> };
export type ResolvedTool = {
  name: string;
  input: Record<string, unknown>;
  /** The MCP tool the call reaches, through an alias or a `forge mcp call` command. */
  target?: ForgeToolAlias;
  /** Turns an input a hook or callback changed back into what forge's own tool takes. */
  toForge(input: Record<string, unknown>): Record<string, unknown>;
};
/** The one mapping from the tool forge names to the tool the Claude SDK would: hooks, permissions, messages and spans all use it. */
export class ToolNames {
  readonly aliases: Record<string, ForgeToolAlias>;
  constructor(options: Options) { this.aliases = forgeToolConfiguration(options).toolAliases; }
  /** `mcp` is what forge says a Bash command reaches, when that command is one `forge mcp call`. */
  resolve(name: string, input: Record<string, unknown>, mcp?: McpMeta): ResolvedTool {
    const alias = Object.hasOwn(this.aliases, name) ? this.aliases[name] : undefined;
    if (mcp && (name === "Bash" || !alias)) {
      const { server, tool } = mcp;
      return { name: publicToolName(server, tool), input: { ...mcp.arguments }, target: { server, tool }, toForge: (changed) => ({ command: routeCommand(server, tool, changed) }) };
    }
    if (alias) return { name: publicToolName(alias.server, alias.tool), input: { ...input }, target: alias, toForge: (changed) => changed };
    return { name: claudeToolName(name), input: normalizeInput(name, input), toForge: (changed) => forgeInput(name, changed) };
  }
  /** A rule or a tool list may use the short name (`Bash`) of a tool that is an alias here. */
  rule(rule: string): string {
    const at = rule.indexOf("(");
    const name = at < 0 ? rule : rule.slice(0, at);
    const alias = Object.hasOwn(this.aliases, name) ? this.aliases[name] : undefined;
    return alias ? `${publicToolName(alias.server, alias.tool)}${at < 0 ? "" : rule.slice(at)}` : rule;
  }
}
/** The MCP call a plain `forge mcp call server tool '{…}'` names, for showing it. Permission checks use what forge itself parsed. */
export function shownMcp(name: string, input: Record<string, unknown>): McpMeta | undefined {
  const match = name === "Bash" && typeof input.command === "string" ? /^\s*forge mcp call ([\w-]+) ([\w-]+)(?:\s+'((?:[^']|'\\'')*)')?\s*$/.exec(input.command) : null;
  if (!match) return undefined;
  try {
    const args = match[3] === undefined ? {} : JSON.parse(match[3].replaceAll("'\\''", "'")) as unknown;
    return args && typeof args === "object" && !Array.isArray(args) ? { server: match[1], tool: match[2], arguments: args as Record<string, unknown> } : undefined;
  } catch { return undefined; }
}
function routeCommand(server: string, tool: string, args: Record<string, unknown>): string {
  return `forge mcp call ${server} ${tool} '${JSON.stringify(args).replaceAll("'", `'\\''`)}'`;
}
const bareName = (rule: string): string => rule.split("(", 1)[0];
/** A child definition for forge: no model, since a child runs on its parent's, tools under the names forge declares them by, and its skills in its prompt. */
export function forgeAgents(options: Options, skillText: (name: string) => string = () => ""): Record<string, Record<string, unknown>> | undefined {
  if (!options.agents) return undefined;
  const { toolAliases } = forgeToolConfiguration(options);
  const declared = (rule: string): string => ((name) => Object.entries(toolAliases).find(([, a]) => publicToolName(a.server, a.tool) === name || `mcp__${a.server}__${a.tool}` === name)?.[0] ?? name)(bareName(rule));
  // Forge knows whole tools. A rule about some of a tool's calls is applied where calls are decided.
  const whole = (rules: string[] = []): string[] => rules.filter((rule) => !rule.includes("("));
  return Object.fromEntries(Object.entries(options.agents).map(([name, definition]) => {
    const { description, prompt, effort, tools, disallowedTools, maxTurns, skills } = definition;
    return [name, {
      description,
      prompt: [prompt, ...(skills ?? []).map((skill) => `## Skill ${skill}\n\n${skillText(skill)}`)].join("\n\n"),
      ...(typeof effort === "string" ? { effort } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      // A definition with no list inherits every tool, as in the SDK.
      ...(tools ? { tools: [...new Set([...tools.map(declared), "SubagentHandback"])] } : {}),
      ...(whole(disallowedTools).length ? { disallowedTools: whole(disallowedTools).map(declared) } : {}),
    }];
  }));
}

export function parseMcpToolName(value: string, context = "tool"): ForgeToolAlias {
  const match = /^mcp__([A-Za-z0-9][A-Za-z0-9_-]*)__([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(value);
  if (!match) throw new Error(`${context} must name mcp__<server>__<tool>; got ${JSON.stringify(value)}`);
  return { server: match[1], tool: match[2] };
}
