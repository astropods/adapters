import type { NormalizedOptions } from "./options.js";

/** Only forge-owned child settings belong here; adapters never select a model. */
export function forgeAgentDefinitions(options: NormalizedOptions): Record<string, Record<string, unknown>> | undefined {
  if (!options.agents) return undefined;
  return Object.fromEntries(Object.entries(options.agents).map(([name, definition]) => {
    const { model: _model, tools, disallowedTools, ...rest } = definition;
    return [name, {
      ...rest,
      ...(tools ? { tools: tools.map((tool) => resolveAgentTool(options, tool)) } : {}),
      ...(disallowedTools ? { disallowedTools: disallowedTools.map((tool) => resolveAgentTool(options, tool)) } : {}),
    }];
  }));
}
export function forgeSpawnLimits(options: NormalizedOptions): Record<string, number> | undefined {
  const depth = positiveInteger(options.env?.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH ?? process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH);
  const concurrent = positiveInteger(options.env?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS ?? process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS);
  return depth || concurrent ? { ...(depth ? { maxDepth: depth } : {}), ...(concurrent ? { maxLive: concurrent } : {}) } : undefined;
}
function positiveInteger(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`Subagent spawn limits must be positive integers; got ${raw}`);
  return value;
}
function resolveAgentTool(options: NormalizedOptions, name: string): string {
  const aliases = options.toolAliases as Record<string, string> | undefined;
  return aliases?.[name] ?? name;
}
