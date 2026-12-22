import { logger } from "@astropods/adapter-core";
import type { NormalizedOptions } from "./options.js";
import type { HookCallback, HookInput, HookJSONOutput } from "./types/sdk.js";

const SUPPORTED = new Set(["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart", "SessionEnd", "Stop"]);
const warned = new Set<string>();
export class HookDispatcher {
  constructor(private readonly options: NormalizedOptions, private readonly signal: AbortSignal) {
    for (const name of Object.keys(options.hooks ?? {})) {
      if (!SUPPORTED.has(name) && !warned.has(name)) {
        warned.add(name);
        logger.warn(`@astropods/adapter-forge does not support the ${name} hook event; it will not fire`);
      }
    }
  }
  async run(event: HookInput["hook_event_name"], input: HookInput, toolUseId?: string, matcher?: string): Promise<HookJSONOutput[]> {
    const callbacks = (this.options.hooks?.[event] ?? []).filter((entry) => !entry.matcher || !matcher || new RegExp(entry.matcher).test(matcher));
    const results: HookJSONOutput[] = [];
    for (const entry of callbacks) {
      for (const hook of entry.hooks) {
        const output = await runHook(hook, input, toolUseId, this.signal);
        if (output) results.push(output);
      }
    }
    return results;
  }
}
async function runHook(
  hook: HookCallback,
  input: HookInput,
  toolUseId: string | undefined,
  signal: AbortSignal,
): Promise<HookJSONOutput | void> {
  return hook(input, toolUseId, { signal });
}
export function preToolDecision(outputs: HookJSONOutput[]): { block?: boolean; reason?: string; updatedInput?: Record<string, unknown> } {
  for (const value of outputs) {
    if ("async" in value) continue;
    const output = value;
    const specific = output.hookSpecificOutput;
    if (output.continue === false || output.decision === "block" || specific?.permissionDecision === "deny") {
      return { block: true, reason: output.stopReason ?? output.reason ?? String(specific?.permissionDecisionReason ?? "Blocked by PreToolUse hook") };
    }
    if (specific?.permissionDecision === "ask") return { block: false, reason: specific.permissionDecisionReason };
    if (specific?.permissionDecision === "allow") return { block: false };
    if (specific?.updatedInput) return { updatedInput: specific.updatedInput };
  }
  return {};
}
