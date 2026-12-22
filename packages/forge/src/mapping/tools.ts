import type { AcpUpdate } from "../acp/types.js";

export type NormalizedTool = { name: string; input: Record<string, unknown> };
/** The tool an update is about. Forge's own names are resolved once, where updates arrive (`ForgeQuery`), so this only reads them. */
export function toolIdentity(update: AcpUpdate): NormalizedTool {
  const tool = update._meta?.forge?.tool;
  const original = tool?.name ?? inferToolName(update);
  return { name: claudeToolName(original), input: normalizeInput(original, tool?.input ?? objectInput(update.rawInput)) };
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
/** `normalizeInput` undone, for an input a hook changed. */
export function forgeInput(name: string, input: Record<string, unknown>): Record<string, unknown> {
  if ((name !== "Read" && name !== "Edit") || typeof input.file_path !== "string") return input;
  const { file_path, ...rest } = input;
  return { ...rest, path: file_path };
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
/** A character that could make a command more than the one program its first words name. */
const SHELL_SYNTAX = /[;&|<>`$()\n\r]/;
const SEGMENTS = /(?:&&|\|\||[;|&\n\r()`]|\$\()/;

/**
 * Whether a permission rule covers a call. `Tool`, `Tool(specifier)`, `mcp__server` and `mcp__server__*` are the SDK's forms.
 * An allow rule on a shell command covers one plain command: `Bash(npm test:*)` says nothing about what `; rm -rf x` adds to it.
 * A deny rule covers a command when any part of it matches.
 */
export function toolRuleMatches(rule: string, toolName: string, input: Record<string, unknown>, kind: "allow" | "deny" = "allow"): boolean {
  const separator = rule.indexOf("(");
  const name = separator < 0 ? rule : rule.slice(0, separator);
  if (name !== toolName) return separator < 0 && serverRule(name, toolName);
  if (separator < 0) return true;
  if (!rule.endsWith(")")) return false;
  const expected = rule.slice(separator + 1, -1);
  if (typeof input.command === "string") {
    const command = input.command.trim();
    if (kind === "allow") return !SHELL_SYNTAX.test(command) && commandMatches(expected, command);
    return [command, ...command.split(SEGMENTS)].some((part) => commandMatches(expected, part.trim()));
  }
  return globMatches(expected, String(input.file_path ?? input.path ?? input.pattern ?? ""));
}
/** `mcp__server` and `mcp__server__*` name every tool of that server. */
function serverRule(rule: string, toolName: string): boolean {
  if (!rule.startsWith("mcp__")) return false;
  const server = rule.endsWith("__*") ? rule.slice(0, -3) : rule;
  return !server.slice(5).includes("__") && toolName.startsWith(`${server}__`);
}
function commandMatches(expected: string, command: string): boolean {
  if (!expected.endsWith(":*") && !expected.endsWith(" *")) return globMatches(expected, command);
  const prefix = expected.slice(0, -2);
  return command === prefix || command.startsWith(`${prefix} `);
}
export function matchesAnyRule(rules: string[] | undefined, toolName: string, input: Record<string, unknown>, kind: "allow" | "deny" = "allow"): boolean {
  return (rules ?? []).some((rule) => toolRuleMatches(rule, toolName, input, kind));
}
function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[\\s\\S]*").replaceAll("?", ".");
  return new RegExp(`^${escaped}$`).test(value);
}
