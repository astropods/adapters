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
  const requested = new Set(Array.isArray(options.tools) ? options.tools : []);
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

/** The target identity is what hooks, permissions and SDK messages must expose. */
export function resolvedToolName(name: string, options: Options): string {
  if (name.startsWith("mcp__")) return name;
  const aliases = forgeToolConfiguration(options).toolAliases;
  const target = aliases[name];
  return target && !name.startsWith("mcp__") ? `mcp__${target.server}__${target.tool}` : name;
}

export function resolvedToolRule(rule: string, options: Options): string {
  const separator = rule.indexOf("(");
  const name = separator < 0 ? rule : rule.slice(0, separator);
  return `${resolvedToolName(name, options)}${separator < 0 ? "" : rule.slice(separator)}`;
}

/** B5 mapping: child definitions inherit forge's model, never a Claude model. */
export function forgeAgents(options: Options): Record<string, Record<string, unknown>> | undefined {
  if (!options.agents) return undefined;
  return Object.fromEntries(Object.entries(options.agents).map(([name, definition]) => {
    const { model: _model, tools, disallowedTools, ...rest } = definition;
    return [name, {
      ...rest,
      // Forge filters its model-visible alias names here, not MCP target identities.
      // Hooks and SDK messages still expose the resolved MCP identity.
      ...(tools ? { tools: [...new Set([...tools, "SubagentHandback"])] } : { tools: ["SubagentHandback"] }),
      ...(disallowedTools ? { disallowedTools } : {}),
    }];
  }));
}

export function parseMcpToolName(value: string, context = "tool"): ForgeToolAlias {
  const match = /^mcp__([A-Za-z0-9][A-Za-z0-9_-]*)__([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(value);
  if (!match) throw new Error(`${context} must name mcp__<server>__<tool>; got ${JSON.stringify(value)}`);
  return { server: match[1], tool: match[2] };
}
