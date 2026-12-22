import { expect, test } from "bun:test";
import { toolRuleMatches } from "./tools.js";

const bash = (rule: string, command: string, kind?: "allow" | "deny") => toolRuleMatches(rule, "Bash", { command }, kind);
test("a rule names a tool, a server or a command", () => {
  expect(toolRuleMatches("Bash", "Bash", {})).toBe(true);
  expect(toolRuleMatches("mcp__demo__echo", "mcp__demo__echo", {})).toBe(true);
  expect(toolRuleMatches("mcp__demo", "mcp__demo__echo", {})).toBe(true);
  expect(toolRuleMatches("mcp__demo__*", "mcp__demo__echo", {})).toBe(true);
  expect(toolRuleMatches("mcp__de", "mcp__demo__echo", {})).toBe(false);
  expect(toolRuleMatches("mcp__demo__ec", "mcp__demo__echo", {})).toBe(false);
  expect(toolRuleMatches("Edit(src/*)", "Edit", { file_path: "src/a.ts" })).toBe(true);
});
test("an allow covers one plain command and nothing joined to it", () => {
  expect(bash("Bash(npm test:*)", "npm test -- --watch")).toBe(true);
  expect(bash("Bash(npm test *)", "npm test a")).toBe(true);
  expect(bash("Bash(git push)", "git push origin")).toBe(false);
  for (const command of ["npm testevil", "npm test; rm x", "npm test && rm x", "npm test | sh", "npm test > /etc/x", "npm test `rm x`", "npm test $(rm x)", "npm test\nrm x", "npm test & rm x"]) expect(bash("Bash(npm test:*)", command)).toBe(false);
});
test("a deny finds its command in any part of a line", () => {
  for (const command of ["rm x", "ls; rm x", "ls && rm x", "ls | rm x", "echo $(rm x)", "echo `rm x`", "ls\nrm x"]) expect(bash("Bash(rm:*)", command, "deny")).toBe(true);
  expect(bash("Bash(rm:*)", "echo rm", "deny")).toBe(false);
});
