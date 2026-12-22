import { randomUUID } from "node:crypto";
import type { AcpPermissionRequest } from "./acp/types.js";
import type { NormalizedOptions } from "./options.js";
import type { PermissionResult } from "./types/sdk.js";
import { matchesAnyRule, toolIdentity } from "./mapping/tools.js";
import { RESERVED_ADAPTER_TOOLS, type ResolvedTool, type ToolNames } from "./tool-aliases.js";
import { insideRoots } from "./search.js";

export type PermissionDecision = {
  allow: boolean;
  reason?: string;
  updatedInput?: Record<string, unknown>;
  interrupt?: boolean;
  remember?: boolean;
};
export type ToolRequest = {
  tool: Pick<ResolvedTool, "name" | "input" | "target">;
  toolUseId: string;
  /** The sub-agent the call is from; undefined for the root. */
  agent?: { id: string; type?: string; limits?: string };
  hook?: "allow" | "ask";
  readOnlyHint?: boolean;
  signal: AbortSignal;
};
/** Adapter-hosted tools read, load or report, so they need no permission, except a search outside the session's directories. */
function needsNone(options: NormalizedOptions, tool: ToolRequest["tool"]): boolean {
  if (!(RESERVED_ADAPTER_TOOLS as readonly string[]).includes(tool.name)) return false;
  return (tool.name !== "Glob" && tool.name !== "Grep") || insideRoots(options, tool.input.path);
}

/**
 * The SDK's permission order for one call, for the root and for every sub-agent. `undefined` leaves the call to forge's own gate:
 * the rule judge in `auto`, or an ask that comes back to `gateAcpPermission`.
 */
export async function decideTool(options: NormalizedOptions, names: ToolNames, request: ToolRequest): Promise<PermissionDecision | undefined> {
  const { tool, agent, signal } = request;
  const covered = (rules: string[] | undefined, kind: "allow" | "deny") => matchesAnyRule(rules?.map((rule) => names.rule(rule)), tool.name, tool.input, kind, options.cwd);
  const refused = outsideAgent(options, tool.name, agent, covered);
  if (refused) return { allow: false, reason: refused };
  if (covered(options.disallowedTools, "deny")) return { allow: false, reason: `Tool ${tool.name} is disallowed by disallowedTools` };
  const ask = () => askCanUseTool(options, tool.name, tool.input, { toolUseID: request.toolUseId, signal, ...(agent ? { agentID: agent.id } : {}), title: tool.target ? `Run ${tool.target.tool} on MCP server ${tool.target.server}` : `Run ${tool.name}` });
  // A hook that wants a person asked is heard before any rule or mode that would let the call through.
  if (request.hook === "ask") return ask();
  if (request.hook === "allow" || covered(options.allowedTools, "allow") || needsNone(options, tool)) return { allow: true };
  if (options.permissionMode === "bypassPermissions") return { allow: true };
  if (options.permissionMode === "auto") return undefined;
  if (!tool.target) {
    if (options.permissionMode === "acceptEdits" && tool.name === "Edit" && insideRoots(options, tool.input.file_path)) return { allow: true };
    return agent && mayAsk(options) && gated(options, tool) ? ask() : undefined;
  }
  // Forge never asks about a call it hands to an MCP server, so the modes that ask are decided here.
  if (options.permissionMode === "plan") return request.readOnlyHint ? { allow: true } : { allow: false, reason: `Tool ${tool.name} is not permitted in plan mode` };
  if (options.permissionMode === "dontAsk") return { allow: false, reason: `Tool ${tool.name} is not permitted in dontAsk mode` };
  return ask();
}
/** A sub-agent's forge has nobody to ask, so its own gate denies what the root's would ask about. Those calls are asked about here. */
function mayAsk(options: NormalizedOptions): boolean {
  return (options.permissionMode === "default" || options.permissionMode === "acceptEdits") && options.canUseTool !== undefined && options.permissionPrompts !== "none";
}
function gated(options: NormalizedOptions, tool: ToolRequest["tool"]): boolean {
  return tool.name === "Bash" || tool.name === "Edit" || (tool.name === "Read" && !insideRoots(options, tool.input.file_path));
}
function outsideAgent(options: NormalizedOptions, name: string, agent: ToolRequest["agent"], covered: (rules: string[] | undefined, kind: "allow" | "deny") => boolean): string | undefined {
  if (!agent) return name === "SubagentHandback" ? "SubagentHandback is available only inside a sub-agent" : undefined;
  if (name === "SubagentHandback") return undefined;
  if (name === "StructuredOutput") return "StructuredOutput is the main agent's final answer. Send yours with SubagentHandback";
  // A fork, or a sub-agent started without a type, has the tools of the named one it was started inside.
  const type = [agent.type, agent.limits].find((name) => name !== undefined && options.agents !== undefined && Object.hasOwn(options.agents, name));
  const definition = type === undefined ? undefined : options.agents![type];
  if (!definition) return undefined;
  if (covered(definition.disallowedTools, "deny") || (definition.tools && !covered(definition.tools, "allow"))) return `Tool ${name} is not available to the ${type} agent`;
  return undefined;
}
/** Forge's own ask about a tool that is not an MCP call, after its gate could not settle it. */
export async function gateAcpPermission(options: NormalizedOptions, request: AcpPermissionRequest, signal: AbortSignal): Promise<PermissionDecision> {
  const tool = toolIdentity(request.toolCall);
  // `auto` is judged by forge and never asks; an ask that arrives anyway is not one the judge allowed.
  if (["dontAsk", "plan", "auto"].includes(options.permissionMode) || !options.canUseTool || options.permissionPrompts === "none") {
    return { allow: false, reason: `Tool ${tool.name} is not permitted in ${options.permissionMode} mode${options.permissionPrompts === "none" ? " with permissionPrompts: none" : ""}` };
  }
  const decision = await askCanUseTool(options, tool.name, tool.input, {
    toolUseID: request.toolCall.toolCallId ?? randomUUID(),
    signal,
    title: request.toolCall.title,
  });
  if (decision.allow && decision.updatedInput && !sameJson(decision.updatedInput, tool.input)) {
    return { allow: false, reason: "canUseTool changed the input of one of forge's own tools, which forge cannot apply; change it in a PreToolUse hook" };
  }
  return decision;
}
export async function askCanUseTool(
  options: NormalizedOptions,
  toolName: string,
  input: Record<string, unknown>,
  context: { toolUseID: string; signal: AbortSignal; title?: string; agentID?: string },
): Promise<PermissionDecision> {
  if (!options.canUseTool || options.permissionPrompts === "none") return { allow: false, reason: "Permission denied: permission prompts are disabled or no canUseTool callback is configured" };
  const requestId = `perm_${randomUUID()}`;
  let result: PermissionResult | null;
  try {
    result = await options.canUseTool(toolName, structuredClone(input), { ...context, requestId });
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
    ...(!decision.allow && decision.reason ? { _meta: { forge: { reason: decision.reason } } } : {}),
  };
}
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
