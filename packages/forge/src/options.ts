import { logger } from "@astropods/adapter-core";
import type { ForgeOptions, Options } from "./types/options.js";
import type { PermissionMode } from "./types/sdk.js";

const REJECTED = [
  "forkSession",
  "resumeSessionAt",
  "sessionId",
  "spawnClaudeCodeProcess",
  "agent",
] as const;
const WARNED = [
  "fallbackModel",
  "agents",
  "plugins",
  "sandbox",
  "betas",
  "enableFileCheckpointing",
  "settings",
  "executable",
  "executableArgs",
  "extraArgs",
  "pathToClaudeCodeExecutable",
  "permissionPromptToolName",
  "debug",
  "debugFile",
] as const;
const warned = new Set<string>();
const FORGE_MODES: Record<PermissionMode, string> = {
  default: "strict",
  acceptEdits: "strict",
  bypassPermissions: "yolo",
  plan: "plan",
  dontAsk: "strict",
  auto: "safe-yolo",
};
export type NormalizedOptions = Options & {
  cwd: string;
  permissionMode: PermissionMode;
  forge: ForgeOptions;
};
export function normalizeOptions(input: Options = {}): NormalizedOptions {
  for (const name of REJECTED) {
    if (input[name] !== undefined) {
      throw new Error(`options.${name} is not supported by @astropods/adapter-forge`);
    }
  }
  for (const name of WARNED) warnIgnored(name, input[name]);
  if (input.persistSession === undefined && input.resumeSessionAt !== undefined) {
    throw new Error("options.resumeSessionAt is not supported");
  }
  const permissionMode = input.permissionMode ?? "default";
  if (!(permissionMode in FORGE_MODES)) throw new Error(`Unknown permissionMode: ${permissionMode}`);
  if (permissionMode === "bypassPermissions" && input.allowDangerouslySkipPermissions !== true) {
    throw new Error(
      "permissionMode: 'bypassPermissions' requires allowDangerouslySkipPermissions: true",
    );
  }
  if (input.mcpServers?.structured_output) throw new Error("mcpServers.structured_output is reserved for adapter-owned structured output");
  if (input.outputFormat && input.outputFormat.type !== "json_schema") {
    throw new Error("Only outputFormat.type: 'json_schema' is supported");
  }
  const cwd = input.cwd ?? process.cwd();
  if (!cwd.startsWith("/")) throw new Error(`options.cwd must be absolute; got ${JSON.stringify(cwd)}`);
  return { ...input, cwd, permissionMode, forge: { ...input.forge } };
}
export function warnIgnored(name: string, value: unknown): void {
  if (value === undefined || warned.has(name)) return;
  warned.add(name);
  logger.warn(`@astropods/adapter-forge ignores options.${name}; forge has no equivalent`);
}
export function forgeApprovalMode(options: NormalizedOptions): string {
  return options.forge.approvalMode ?? FORGE_MODES[options.permissionMode];
}
export function forgeEffort(options: Options): string | undefined {
  if (options.effort) return options.effort;
  if (options.thinking?.type === "disabled") return "off";
  if (options.thinking?.type === "adaptive") return "auto";
  const budget = options.thinking?.type === "enabled" ? options.thinking.budgetTokens : options.maxThinkingTokens;
  if (budget === undefined) return undefined;
  if (budget <= 0) return "off";
  if (budget <= 2_000) return "low";
  if (budget <= 8_000) return "medium";
  if (budget <= 24_000) return "high";
  if (budget <= 64_000) return "xhigh";
  return "max";
}
export function systemPromptMeta(options: Options): { mode: "replace" | "append"; text: string } | undefined {
  const prompt = options.systemPrompt;
  if (prompt === undefined) return undefined;
  if (typeof prompt === "string") return { mode: "replace", text: prompt };
  if (Array.isArray(prompt)) return { mode: "replace", text: prompt.join("\n\n") };
  return { mode: "append", text: prompt.append ?? "" };
}
export function permissionRules(options: Options): { allow: string[]; deny: string[]; ask: string[] } {
  const own = (rules?: string[]) => (rules ?? []).filter((r) => !r.startsWith("mcp__"));
  return { allow: own(options.allowedTools), deny: own(options.disallowedTools), ask: [] };
}
export function _resetWarningsForTests(): void {
  warned.clear();
}
