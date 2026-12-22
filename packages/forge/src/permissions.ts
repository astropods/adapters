import { randomUUID } from "node:crypto";
import type { AcpPermissionRequest } from "./acp/types.js";
import type { NormalizedOptions } from "./options.js";
import type { PermissionResult } from "./types/sdk.js";
import { matchesAnyRule, toolIdentity } from "./mapping/tools.js";

export type McpGateInput = {
  internal?: boolean;
  server: string;
  tool: string;
  args: Record<string, unknown>;
  toolUseId: string;
  readOnlyHint?: boolean;
  signal: AbortSignal;
  /** Aliased/native calls have already passed PreToolUse and forge's gate. */
  preAuthorized?: boolean | { updatedInput?: Record<string, unknown> };
};
export type PermissionDecision = {
  allow: boolean;
  reason?: string;
  updatedInput?: Record<string, unknown>;
  interrupt?: boolean;
  remember?: boolean;
  retry?: boolean;
};
export async function gateMcpTool(options: NormalizedOptions, input: McpGateInput): Promise<PermissionDecision> {
  const name = `mcp__${input.server}__${input.tool}`;
  if (matchesAnyRule(options.disallowedTools, name, input.args)) {
    return { allow: false, reason: `Tool ${name} is disallowed by disallowedTools` };
  }
  if (input.preAuthorized) return { allow: true, updatedInput: typeof input.preAuthorized === "object" ? input.preAuthorized.updatedInput : undefined };
  if (input.internal && input.server === "structured_output" && input.tool === "StructuredOutput") return { allow: true };
  const mode = options.permissionMode;
  if (mode === "bypassPermissions" || matchesAnyRule(options.allowedTools, name, input.args)) {
    return { allow: true };
  }
  if (mode === "auto") return { allow: false, reason: `Tool ${name} requires forge's auto-mode rule judge; a direct MCP bridge call has no PreToolUse decision` };
  if (mode === "plan" && input.readOnlyHint === true) return { allow: true };
  if (mode === "dontAsk" || mode === "plan") {
    return { allow: false, reason: `Tool ${name} is not permitted in ${mode} mode` };
  }
  return askCanUseTool(options, name, input.args, {
    toolUseID: input.toolUseId,
    signal: input.signal,
    title: `Run ${input.tool} on MCP server ${input.server}`,
  });
}
export async function gateAcpPermission(
  options: NormalizedOptions,
  request: AcpPermissionRequest,
  signal: AbortSignal,
): Promise<PermissionDecision> {
  const tool = toolIdentity(request.toolCall);
  if (matchesAnyRule(options.disallowedTools, tool.name, tool.input)) {
    return { allow: false, reason: `Tool ${tool.name} is disallowed by disallowedTools` };
  }
  if (options.permissionMode === "acceptEdits" && tool.name === "Edit") return { allow: true };
  if (options.permissionMode === "bypassPermissions" || matchesAnyRule(options.allowedTools, tool.name, tool.input)) return { allow: true };
  if (options.permissionMode === "auto") {
    // A5's rule judge denies definitively. Never turn that into an interactive
    // canUseTool ask (Factory explicitly sets permissionPrompts: "none").
    return { allow: true };
  }
  if (options.permissionMode === "dontAsk" || options.permissionMode === "plan" || !options.canUseTool || options.permissionPrompts === "none") {
    return { allow: false, reason: `Tool ${tool.name} is not permitted in ${options.permissionMode} mode${options.permissionPrompts === "none" ? " with permissionPrompts: none" : ""}` };
  }
  const decision = await askCanUseTool(options, tool.name, tool.input, {
    toolUseID: request.toolCall.toolCallId ?? randomUUID(),
    signal,
    title: request.toolCall.title,
  });
  if (decision.allow && decision.updatedInput && !sameJson(decision.updatedInput, tool.input)) {
    return { allow: false, reason: "updatedInput must be applied by a PreToolUse hook before forge's permission gate" };
  }
  return decision;
}
export async function askCanUseTool(
  options: NormalizedOptions,
  toolName: string,
  input: Record<string, unknown>,
  context: { toolUseID: string; signal: AbortSignal; title?: string },
): Promise<PermissionDecision> {
  if (!options.canUseTool || options.permissionPrompts === "none") return { allow: false, reason: "Permission denied: permission prompts are disabled or no canUseTool callback is configured" };
  const requestId = `perm_${randomUUID()}`;
  let result: PermissionResult | null;
  try {
    result = await options.canUseTool(toolName, input, { ...context, requestId });
  } catch (error) {
    return { allow: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (!result) return { allow: false, reason: "Permission callback returned no decision" };
  if (result.behavior === "deny") {
    return { allow: false, reason: result.message, interrupt: result.interrupt };
  }
  const updates = result.updatedPermissions ?? [];
  const supported = updates.every((update) => update.type === "addRules" && update.destination === "session" && update.behavior === "allow");
  if (updates.length && !supported) {
    return { allow: false, reason: "forge supports only session-scoped addRules allow permission updates" };
  }
  if (updates.length) {
    const rules = updates.flatMap((update) => update.type === "addRules" ? update.rules.map((rule) => rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName) : []);
    options.allowedTools = [...new Set([...(options.allowedTools ?? []), ...rules])];
  }
  return { allow: true, updatedInput: result.updatedInput, remember: updates.length > 0 };
}
export function acpOutcome(decision: PermissionDecision, canRemember: boolean): Record<string, unknown> {
  return {
    outcome: {
      outcome: "selected",
      optionId: decision.allow ? (canRemember ? "allow_always" : "allow_once") : "reject_once",
    },
    ...(!decision.allow && decision.reason ? { _meta: { forge: { reason: decision.reason, retry: decision.retry === true } } } : {}),
  };
}
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
