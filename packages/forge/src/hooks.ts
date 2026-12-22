import { logger } from "@astropods/adapter-core";
import type { NormalizedOptions } from "./options.js";
import type { HookCallback, HookInput, HookJSONOutput, SyncHookJSONOutput } from "./types/sdk.js";

const SUPPORTED = new Set([
  "PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "PermissionDenied",
  "UserPromptSubmit", "SessionStart", "SessionEnd", "Stop", "PreCompact",
]);
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied"]);
const warned = new Set<string>();
export class HookDispatcher {
  constructor(private readonly options: NormalizedOptions) {
    for (const name of Object.keys(options.hooks ?? {})) {
      if (!SUPPORTED.has(name) && !warned.has(name)) {
        warned.add(name);
        logger.warn(`@astropods/adapter-forge does not support the ${name} hook event; it will not fire`);
      }
    }
  }
  async run(event: HookInput["hook_event_name"], input: HookInput, signal: AbortSignal, toolUseId?: string, tool?: string): Promise<HookJSONOutput[]> {
    const results: HookJSONOutput[] = [];
    for (const entry of this.options.hooks?.[event] ?? []) {
      if (TOOL_EVENTS.has(event) && !matches(entry.matcher, tool ?? "")) continue;
      for (const hook of entry.hooks) {
        try {
          // Each gets a copy: a hook changes a call by what it answers, not by writing to what it was given.
          const output = await runHook(hook, structuredClone(input), toolUseId, signal, entry.timeout);
          if (output) results.push(output);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (signal.aborted && event !== "PreToolUse") return results;
          if (event === "PreToolUse" || entry.onFailure === "block") results.push({ decision: "block", reason: `${event} hook failed: ${reason}` });
          else logger.warn(`@astropods/adapter-forge ${event} hook failed; continuing: ${reason}`);
        }
      }
    }
    return results;
  }
}
/** A matcher of plain names is those names (`Edit|Write`); anything else is a regular expression, as in the SDK. */
export function matches(matcher: string | undefined, tool: string): boolean {
  if (!matcher || matcher === "*") return true;
  if (/^[\w|]+$/.test(matcher)) return matcher.split("|").includes(tool);
  return new RegExp(matcher).test(tool);
}
/** A hook's answer, or an error once its time is up or the query has ended: a hook that never settles must hold neither. */
async function runHook(hook: HookCallback, input: HookInput, toolUseId: string | undefined, signal: AbortSignal, timeoutSeconds?: number): Promise<HookJSONOutput | void> {
  const timeout = timeoutSeconds && timeoutSeconds > 0 ? AbortSignal.timeout(timeoutSeconds * 1000) : undefined;
  const ended = timeout ? AbortSignal.any([signal, timeout]) : signal;
  let stop = (): void => {};
  const late = new Promise<never>((_, reject) => {
    stop = () => reject(new Error(timeout?.aborted ? `no answer in ${timeoutSeconds} s` : "the query ended"));
    if (ended.aborted) stop();
    else ended.addEventListener("abort", stop, { once: true });
  });
  try { return await Promise.race([(async () => hook(input, toolUseId, { signal: ended }))(), late]); }
  finally { ended.removeEventListener("abort", stop); }
}
const synchronous = (outputs: HookJSONOutput[]): SyncHookJSONOutput[] => outputs.filter((output): output is SyncHookJSONOutput => !("async" in output));
export type PreToolDecision = {
  /** `continue: false`: the call is refused and the turn ends. */
  stop?: string;
  block?: boolean;
  /** true for an explicit allow, false for an explicit ask. */
  allow?: boolean;
  reason?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
};
/** The strictest answer of all the hooks: a deny over an ask, an ask over an allow. */
export function preToolDecision(outputs: HookJSONOutput[]): PreToolDecision {
  const result: PreToolDecision = {};
  const context = contexts(outputs).join("\n");
  if (context) result.additionalContext = context;
  const stop = stopReason(outputs);
  if (stop !== undefined) return { ...result, stop };
  for (const value of synchronous(outputs)) {
    const specific = value.hookSpecificOutput;
    const decision = specific?.permissionDecision ?? (value.decision === "approve" ? "allow" : undefined);
    const reason = specific?.permissionDecisionReason ?? value.reason;
    if (value.decision === "block" || decision === "deny") return { ...result, block: true, allow: false, reason: reason ?? "Blocked by a PreToolUse hook" };
    if (specific?.updatedInput) result.updatedInput = specific.updatedInput;
    if (decision === "ask" || decision === "defer") { result.allow = false; result.reason = reason; }
    else if (decision === "allow" && result.allow !== false) { result.allow = true; result.reason = reason; }
  }
  return result;
}
export function contexts(outputs: HookJSONOutput[]): string[] {
  return synchronous(outputs).flatMap((output) => typeof output.hookSpecificOutput?.additionalContext === "string" && output.hookSpecificOutput.additionalContext ? [output.hookSpecificOutput.additionalContext] : []);
}
/** Why the run stops here, when a hook answered `continue: false`. */
export function stopReason(outputs: HookJSONOutput[]): string | undefined {
  const stopped = synchronous(outputs).find((output) => output.continue === false);
  return stopped && (stopped.stopReason ?? stopped.reason ?? "Stopped by a hook");
}
/** A Stop hook ends the turn, or gives the model something to go on with. */
export function stopDecision(outputs: HookJSONOutput[]): { stop?: string; continueWith?: string } {
  const stop = stopReason(outputs);
  if (stop !== undefined) return { stop };
  const reasons = synchronous(outputs).flatMap((output) => output.decision === "block" ? [output.reason ?? "Continue the task."] : []);
  const said = [...contexts(outputs), ...reasons].join("\n");
  return said ? { continueWith: said } : {};
}
export function retryRequested(outputs: HookJSONOutput[]): boolean {
  return synchronous(outputs).some((output) => output.hookSpecificOutput?.retry === true);
}
/** What the last hook to replace the output put in its place. */
export function updatedToolOutput(outputs: HookJSONOutput[]): { value: unknown } | undefined {
  let replaced: { value: unknown } | undefined;
  for (const { hookSpecificOutput: specific } of synchronous(outputs)) {
    if (specific && specific.updatedToolOutput !== undefined) replaced = { value: specific.updatedToolOutput };
    else if (specific && specific.updatedMCPToolOutput !== undefined) replaced = { value: specific.updatedMCPToolOutput };
  }
  return replaced;
}
