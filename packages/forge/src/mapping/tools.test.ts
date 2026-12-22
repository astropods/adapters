import { describe, expect, test } from "bun:test";
import { toolIdentity, toolRuleMatches } from "./tools.js";

describe("tool normalization", () => {
  test("Read and Edit path become file_path", () => {
    expect(toolIdentity({ sessionUpdate: "tool_call", kind: "read", rawInput: { path: "/tmp/a" } })).toEqual({ name: "Read", input: { file_path: "/tmp/a" } });
    expect(toolIdentity({ sessionUpdate: "tool_call", _meta: { forge: { tool: { name: "Edit", input: { path: "/tmp/a" } } } } }).input).toEqual({ file_path: "/tmp/a" });
  });
  test("route B gets Claude MCP identity", () => {
    expect(toolIdentity({ sessionUpdate: "tool_call", rawInput: { command: "forge mcp call" }, _meta: { forge: { mcp: { server: "demo", tool: "echo", arguments: { text: "hi" } } } } }).name).toBe("mcp__demo__echo");
  });
  test("Claude rule matching", () => {
    expect(toolRuleMatches("Bash(npm test:*)", "Bash", { command: "npm test -- --watch" })).toBe(true);
    expect(toolRuleMatches("mcp__demo__echo", "mcp__demo__echo", {})).toBe(true);
    expect(toolRuleMatches("Bash(git push)", "Bash", { command: "git push origin" })).toBe(false);
  });
});
