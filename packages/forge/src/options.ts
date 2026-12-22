import { logger } from "@astropods/adapter-core";
import type { ForgeOptions, Options } from "./types/options.js";
import type { PermissionMode } from "./types/sdk.js";

const REJECTED = [
  "resumeSessionAt",
  "spawnClaudeCodeProcess",
  "agent",
] as const;
const WARNED = [
  "sandbox",
  "betas",
  "enableFileCheckpointing",
  "executable",
  "executableArgs",
  "extraArgs",
  "pathToClaudeCodeExecutable",
  "permissionPromptToolName",
  "debug",
  "debugFile",
] as const;
/** Tools with nothing in their input that a rule in brackets could be about. */
const WHOLE_TOOLS = new Set(["AgentMessage", "Job", "WebSearch", "CompanyMemory", "StructuredOutput", "SubagentHandback"]);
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
  // Model selections are accepted for source compatibility, but forge always routes.
  // One process-wide notice covers model, fallbackModel and Query.setModel().
  warnModelIgnored(input.model !== undefined || input.fallbackModel !== undefined);
  warnIgnored("settings.promptCacheTtl", typeof input.settings === "object" ? input.settings.promptCacheTtl : undefined);
  if (input.tools !== undefined && !Array.isArray(input.tools)) {
    if (input.tools.type !== "preset" || input.tools.preset !== "claude_code") {
      throw new Error("options.tools must be an allow-list or the claude_code preset");
    }
  }
  if (input.persistSession === undefined && input.resumeSessionAt !== undefined) {
    throw new Error("options.resumeSessionAt is not supported");
  }
  const permissionMode = input.permissionMode ?? "default";
  if (!isPermissionMode(permissionMode)) throw new Error(`Unknown permissionMode: ${permissionMode}`);
  requireBypassConsent(permissionMode, input);
  if (input.mcpServers?.structured_output) throw new Error("mcpServers.structured_output is reserved for adapter-owned structured output");
  if (input.outputFormat && input.outputFormat.type !== "json_schema") {
    throw new Error("Only outputFormat.type: 'json_schema' is supported");
  }
  for (const rule of [input.disallowedTools, ...Object.values(input.agents ?? {}).map((agent) => agent.disallowedTools)].flatMap((rules) => rules ?? [])) {
    if (WHOLE_TOOLS.has(rule.split("(", 1)[0]) && rule.includes("(")) throw new Error(`disallowedTools ${JSON.stringify(rule)} would never apply: that tool can only be disallowed as a whole`);
  }
  const cwd = input.cwd ?? process.cwd();
  if (!cwd.startsWith("/")) throw new Error(`options.cwd must be absolute; got ${JSON.stringify(cwd)}`);
  return { ...input, cwd, permissionMode, forge: { ...input.forge } };
}
export function requireBypassConsent(mode: PermissionMode, options: Options): void {
  if (mode === "bypassPermissions" && options.allowDangerouslySkipPermissions !== true) {
    throw new Error("permissionMode: 'bypassPermissions' requires allowDangerouslySkipPermissions: true");
  }
}
export function isPermissionMode(mode: string): mode is PermissionMode { return Object.hasOwn(FORGE_MODES, mode); }
export function warnIgnored(name: string, value: unknown): void {
  if (value === undefined || warned.has(name)) return;
  warned.add(name);
  logger.warn(`@astropods/adapter-forge ignores options.${name}; forge has no equivalent`);
}
export function warnModelIgnored(ignored = true): void {
  if (!ignored || warned.has("model")) return;
  warned.add("model");
  logger.warn("@astropods/adapter-forge ignores model, fallbackModel and setModel(); forge chooses the model");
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
  if (prompt.type === "custom") return { mode: "replace", text: Array.isArray(prompt.prompt) ? prompt.prompt.join("\n\n") : prompt.prompt };
  return { mode: "append", text: prompt.append ?? "" };
}
/** The adapter decides every call itself (`decide.ts`). Forge is given the shell commands it must never run as well, since it reads a command more closely than a pattern can. */
export function permissionRules(options: Options): { allow: string[]; deny: string[]; ask: string[] } {
  return { allow: [], deny: (options.disallowedTools ?? []).filter((rule) => /^Bash\((?!\s*(?:\*|:\*)?\s*\)$)[\s\S]+\)$/.test(rule)), ask: [] };
}
export function _resetWarningsForTests(): void {
  warned.clear();
}
