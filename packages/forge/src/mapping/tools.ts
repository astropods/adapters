import type { AcpUpdate } from "../acp/types.js";

export type NormalizedTool = {
  name: string;
  input: Record<string, unknown>;
  mcp?: { server: string; tool: string; arguments: Record<string, unknown> };
};
export function toolIdentity(update: AcpUpdate): NormalizedTool {
  const meta = update._meta?.forge;
  if (meta?.mcp) {
    return {
      name: `mcp__${meta.mcp.server}__${meta.mcp.tool}`,
      input: { ...meta.mcp.arguments },
      mcp: meta.mcp,
    };
  }
  if (meta?.tool?.name.startsWith("mcp__")) {
    const input = meta.tool.input ?? objectInput(update.rawInput);
    const match = /^mcp__([^_]+)__([^_]+)$/.exec(meta.tool.name);
    return { name: meta.tool.name, input, ...(match ? { mcp: { server: match[1]!, tool: match[2]!, arguments: input } } : {}) };
  }
  // Native alias metadata identifies the adapter-hosted target separately from
  // forge's built-in dispatcher name. Hooks/messages must expose the target.
  const alias = (meta as unknown as { resolved?: { server: string; tool: string; arguments?: Record<string, unknown> }; alias?: { server: string; tool: string; arguments?: Record<string, unknown> } } | undefined)?.resolved
    ?? (meta as unknown as { alias?: { server: string; tool: string; arguments?: Record<string, unknown> } } | undefined)?.alias;
  if (alias) return { name: `mcp__${alias.server}__${alias.tool}`, input: { ...(alias.arguments ?? meta?.tool?.input ?? {}) } };
  const original = meta?.tool?.name ?? inferToolName(update);
  const input = meta?.tool?.input ?? objectInput(update.rawInput);
  return { name: claudeToolName(original), input: normalizeInput(original, input) };
}
export function claudeToolName(name: string): string {
  const canonical = name.toLowerCase();
  if (canonical === "bash") return "Bash";
  if (canonical === "edit") return "Edit";
  if (canonical === "read") return "Read";
  if (canonical === "websearch") return "WebSearch";
  if (canonical === "agent") return "Agent";
  return name;
}
export function normalizeInput(name: string, input: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...input };
  if ((name === "Read" || name === "Edit") && normalized.file_path === undefined && typeof normalized.path === "string") {
    normalized.file_path = normalized.path;
    delete normalized.path;
  }
  return normalized;
}
export function inferToolName(update: AcpUpdate): string {
  const input = objectInput(update.rawInput);
  if (update.kind === "read") return "Read";
  if (update.kind === "edit") return "Edit";
  if (typeof input.command === "string") return "Bash";
  return update.kind === "search" ? "WebSearch" : "Bash";
}
export function objectInput(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}
export function toolRuleMatches(rule: string, toolName: string, input: Record<string, unknown>): boolean {
  const separator = rule.indexOf("(");
  const name = separator < 0 ? rule : rule.slice(0, separator);
  if (name !== toolName) return false;
  if (separator < 0 || !rule.endsWith(")")) return true;
  const expected = rule.slice(separator + 1, -1);
  if (toolName === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    if (expected.endsWith(":*") || expected.endsWith(" *")) return command.startsWith(expected.slice(0, -2));
    return globMatches(expected, command);
  }
  const value = input.file_path ?? input.path ?? input.pattern;
  return globMatches(expected, String(value ?? ""));
}
export function matchesAnyRule(
  rules: string[] | undefined,
  toolName: string,
  input: Record<string, unknown>,
): boolean {
  return (rules ?? []).some((rule) => toolRuleMatches(rule, toolName, input));
}
function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[\\s\\S]*").replaceAll("?", ".");
  return new RegExp(`^${escaped}$`).test(value);
}
