import type { NormalizedOptions } from "./options.js";

/** The SDK takes these two limits from its environment. */
export function forgeSpawnLimits(options: NormalizedOptions): Record<string, number> | undefined {
  const env = options.env ?? process.env;
  const depth = positiveInteger(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH);
  const concurrent = positiveInteger(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS);
  return depth || concurrent ? { ...(depth ? { maxDepth: depth } : {}), ...(concurrent ? { maxLive: concurrent } : {}) } : undefined;
}
function positiveInteger(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`Subagent spawn limits must be positive integers; got ${raw}`);
  return value;
}
