import { logger } from "@astropods/adapter-core";
import type { NormalizedOptions } from "./options.js";
import type { HookCallback, HookInput, HookJSONOutput } from "./types/sdk.js";

const SUPPORTED = new Set([
  "PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "PermissionDenied",
  "UserPromptSubmit", "SessionStart", "SessionEnd", "Stop", "PreCompact",
]);
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied"]);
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
    const callbacks = (this.options.hooks?.[event] ?? []).filter((entry) => {
      if (!entry.matcher || !TOOL_EVENTS.has(event)) return true;
      // SDK matchers apply to tool names. Without a tool identity (malformed input),
      // do not silently run a guarded callback against an unrelated call.
      return matcher !== undefined && new RegExp(entry.matcher).test(matcher);
    });
    const results: HookJSONOutput[] = [];
    for (const entry of callbacks) {
      for (const hook of entry.hooks) {
        try {
          const output = await runHook(hook, input, toolUseId, this.signal, entry.timeout);
          if (output) results.push(output);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (event === "PreToolUse" || entry.onFailure === "block") {
            results.push({ continue: false, decision: "block", stopReason: `Hook ${event} failed: ${reason}` });
          } else {
            logger.warn(`@astropods/adapter-forge ${event} hook failed; continuing: ${reason}`);
          }
        }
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
  timeoutSeconds?: number,
): Promise<HookJSONOutput | void> {
  if (!timeoutSeconds || timeoutSeconds <= 0) return hook(input, toolUseId, { signal });
  const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
  return hook(input, toolUseId, { signal: AbortSignal.any([signal, timeout]) });
}
export type PreToolDecision = {
  block?: boolean;
  allow?: boolean;
  reason?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
};
export function preToolDecision(outputs: HookJSONOutput[]): PreToolDecision {
  const result: PreToolDecision = {};
  for (const value of outputs) {
    if ("async" in value) continue;
    const specific = value.hookSpecificOutput;
    const reason = value.stopReason ?? value.reason ?? stringValue(specific?.permissionDecisionReason);
    if (specific?.updatedInput) result.updatedInput = specific.updatedInput;
    if (typeof specific?.additionalContext === "string") {
      result.additionalContext = [result.additionalContext, specific.additionalContext].filter(Boolean).join("\n");
    }
    if (value.continue === false || value.decision === "block" || specific?.permissionDecision === "deny") {
      return { ...result, block: true, allow: false, reason: reason ?? "Blocked by PreToolUse hook" };
    }
    if (specific?.permissionDecision === "allow") {
      result.allow = true;
      result.reason = reason;
    } else if (specific?.permissionDecision === "ask" || specific?.permissionDecision === "defer") {
      // A later hook may still deny. An earlier allow cannot make an explicit ask run.
      result.allow = false;
      result.reason = reason;
    }
  }
  return result;
}
export function contexts(outputs: HookJSONOutput[]): string[] {
  return outputs.flatMap((output) => "async" in output ? [] : typeof output.hookSpecificOutput?.additionalContext === "string"
    ? [output.hookSpecificOutput.additionalContext]
    : []);
}
export function stopDecision(outputs: HookJSONOutput[]): { block?: boolean; reason?: string; context?: string } {
  const context = contexts(outputs).join("\n") || undefined;
  for (const output of outputs) {
    if ("async" in output) continue;
    if (output.continue === false) return { block: true, reason: output.stopReason ?? output.reason ?? "Stopped by hook" };
    if (output.decision === "block") return { context: [context, output.reason].filter(Boolean).join("\n") };
  }
  return { context };
}
export function denialDecision(outputs: HookJSONOutput[]): { retry: boolean } {
  return { retry: outputs.some((output) => !("async" in output) && output.hookSpecificOutput?.retry === true) };
}
export function updatedToolOutput(outputs: HookJSONOutput[], original: unknown): unknown {
  let output = original;
  for (const value of outputs) {
    if ("async" in value) continue;
    const specific = value.hookSpecificOutput as { updatedToolOutput?: unknown; updatedMCPToolOutput?: unknown } | undefined;
    if (specific && "updatedToolOutput" in specific) output = specific.updatedToolOutput;
    else if (specific && "updatedMCPToolOutput" in specific) output = specific.updatedMCPToolOutput;
  }
  return output;
}
function stringValue(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
