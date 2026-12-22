import { homedir } from "node:os";
import { join, normalize, resolve } from "node:path";
import type { AcpUpdate } from "../acp/types.js";
import { real } from "../search.js";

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
 * A deny rule covers a command when any part of it matches. `cwd` is where a path in a rule or a call starts.
 */
export function toolRuleMatches(rule: string, toolName: string, input: Record<string, unknown>, kind: "allow" | "deny" = "allow", cwd = process.cwd()): boolean {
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
  if (toolName === "Agent") return agentTypes(input).some((type) => globMatches(expected, type));
  if (toolName === "Skill") return skillNames(String(input.skill ?? ""), kind).some((skill) => skillNames(expected, kind).some((name) => commandMatches(name, skill)));
  const path = input.file_path ?? input.path;
  if (typeof path !== "string") return globMatches(expected, String(input.pattern ?? ""));
  // An MCP server's paths are its own, so only their text is compared.
  if (toolName.startsWith("mcp__") && kind === "allow") return globMatches(expected, normalize(path));
  return pathMatches(expected, path, kind, resolve(cwd)) || (kind === "deny" && toolName.startsWith("mcp__") && globMatches(expected, normalize(path)));
}
/** A sub-agent started without a type is the SDK's general-purpose one. */
const agentTypes = ({ subagent_type: type }: Record<string, unknown>): string[] => typeof type === "string" && type ? [type] : ["general-purpose", "default"];
/** A skill answers to its bare name as well as to `plugin:name`, so a deny rule has to cover both. */
const skillNames = (name: string, kind: "allow" | "deny"): string[] => kind === "deny" && /^[^:]+:[^:*]+/.test(name) ? [name, name.slice(name.indexOf(":") + 1)] : [name];
/**
 * A path rule as the SDK reads it: `//x` starts at the root of the disk, `~/x` at home, and anything else in the working directory.
 * A deny rule also covers what is under a folder it names, a bare name at any depth, and a path that reaches the place through a link;
 * an allow rule covers a path only when the place it leads to is one the rule names.
 */
function pathMatches(expected: string, path: string, kind: "allow" | "deny", cwd: string): boolean {
  const at = resolve(cwd, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
  const rules = patterns(expected, kind, cwd);
  const written = rules.some((rule) => globMatches(rule, at));
  const leadsTo = rules.some((rule) => globMatches(followed(rule), real(at)));
  return kind === "deny" ? written || leadsTo : written && leadsTo;
}
/** A path pattern with the links in the part before its first wildcard followed. */
function followed(pattern: string): string {
  const parts = pattern.split("/");
  const wild = parts.findIndex((part) => /[*?]/.test(part));
  return wild < 0 ? real(pattern) : wild < 2 ? pattern : [real(parts.slice(0, wild).join("/")).replace(/\/$/, ""), ...parts.slice(wild)].join("/");
}
function patterns(expected: string, kind: "allow" | "deny", base: string): string[] {
  const rule = expected.replace(/\/+$/, "") || "/";
  const inside = (path: string): string => join(base === "/" ? "" : base, "/", path);
  const start = rule.startsWith("//") ? rule.slice(1) : rule.startsWith("~/") ? join(homedir(), rule.slice(2)) : inside(rule);
  if (kind === "allow") return [start];
  const all = [start, ...(rule.startsWith("/") && !rule.startsWith("//") ? [rule] : []), ...(rule.replace(/^\*\*\//, "").includes("/") ? [] : [`*/${rule.replace(/^\*\*\//, "")}`])];
  return all.flatMap((pattern) => [pattern, `${pattern}/*`]);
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
export function matchesAnyRule(rules: string[] | undefined, toolName: string, input: Record<string, unknown>, kind: "allow" | "deny" = "allow", cwd?: string): boolean {
  return (rules ?? []).some((rule) => toolRuleMatches(rule, toolName, input, kind, cwd));
}
function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/|\*|\?/g, (wild) => wild === "?" ? "." : wild === "*" ? "[\\s\\S]*" : "(?:[\\s\\S]*/)?");
  return new RegExp(`^${escaped}$`).test(value);
}
