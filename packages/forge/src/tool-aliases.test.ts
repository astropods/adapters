import { describe, expect, test } from "bun:test";
import { ToolNames, forgeAgents, forgeToolConfiguration, shownMcp } from "./tool-aliases.js";

const toolAliases = { Bash: "mcp__factory__bash", Read: "mcp__factory__read", Write: "mcp__factory__write", AgentKey: "mcp__factory__agent_key" };
describe("what forge is told to declare", () => {
  test("aliases and the hosted tools a caller asks for", () => {
    const config = forgeToolConfiguration({ tools: ["Glob", "Agent"], toolAliases });
    expect(config.tools).toEqual(["Glob", "Agent", "Bash", "Read", "Write", "AgentKey"]);
    expect(config.toolAliases).toEqual({ Glob: { server: "forge_adapter", tool: "Glob" }, Bash: { server: "factory", tool: "bash" }, Read: { server: "factory", tool: "read" }, Write: { server: "factory", tool: "write" }, AgentKey: { server: "factory", tool: "agent_key" } });
    expect(forgeToolConfiguration({}).toolAliases).toEqual({});
    expect(forgeToolConfiguration({ outputFormat: { type: "json_schema", schema: {} } }).toolAliases).toEqual({ StructuredOutput: { server: "structured_output", tool: "StructuredOutput" } });
  });
  test("a list is exact, and none means forge's own", () => {
    expect(forgeToolConfiguration({ tools: ["Glob"] }).tools).toEqual(["Glob"]);
    expect(forgeToolConfiguration({ tools: [] }).tools).toEqual([]);
    expect(forgeToolConfiguration({})).not.toHaveProperty("tools");
  });
  test("a hosted tool cannot be pointed elsewhere, nor its server replaced", () => {
    expect(() => forgeToolConfiguration({ toolAliases: { Glob: "mcp__other__glob" } })).toThrow("reserved");
    expect(() => forgeToolConfiguration({ mcpServers: { forge_adapter: { type: "http", url: "http://localhost:1" } } })).toThrow("reserved");
    expect(() => forgeToolConfiguration({ toolAliases: { Bash: "factory_bash" } })).toThrow("mcp__<server>__<tool>");
  });
  test("nativeTools take their short name unless it is taken", () => {
    expect(forgeToolConfiguration({ forge: { nativeTools: ["mcp__demo__slack", "mcp__other__bash"] } }).toolAliases).toEqual({ slack: { server: "demo", tool: "slack" }, mcp__other__bash: { server: "other", tool: "bash" } });
  });
  test("an agent's tools go by the names forge declares, it always can hand back, and it has no model", () => {
    const agent = { description: "d", prompt: "p", model: "claude-opus", tools: ["mcp__factory__bash", "Read", "Grep"], disallowedTools: ["mcp__factory__write"], maxTurns: 5 };
    expect(forgeAgents({ agents: { reviewer: agent, helper: { description: "d", prompt: "p", skills: ["work:a"] } }, toolAliases }, () => "BODY")).toEqual({
      reviewer: { description: "d", prompt: "p", maxTurns: 5, tools: ["Bash", "Read", "Grep", "SubagentHandback"], disallowedTools: ["Write"] },
      // No list: it inherits every tool of the agent that starts it.
      helper: { description: "d", prompt: "p\n\n## Skill work:a\n\nBODY" },
    });
  });
});
describe("the SDK's name for a call", () => {
  const names = new ToolNames({ tools: ["Glob"], toolAliases });
  test("an alias is the MCP tool it stands for, and an input goes back as it came", () => {
    const bash = names.resolve("Bash", { command: "ls" });
    expect(bash).toMatchObject({ name: "mcp__factory__bash", input: { command: "ls" }, target: { server: "factory", tool: "bash" } });
    expect(bash.toForge({ command: "ls -a" })).toEqual({ command: "ls -a" });
    expect(names.resolve("Glob", {}).name).toBe("Glob");
  });
  test("a `forge mcp call` is the tool it reaches, and a changed input is a command again", () => {
    const called = names.resolve("Bash", { command: "forge mcp call slack post '{}'" }, { server: "slack", tool: "post", arguments: { text: "a" } });
    expect(called).toMatchObject({ name: "mcp__slack__post", input: { text: "a" } });
    expect(called.toForge({ text: "it's" })).toEqual({ command: `forge mcp call slack post '{"text":"it'\\''s"}'` });
    expect(shownMcp("Bash", called.toForge({ text: "it's" }))).toEqual({ server: "slack", tool: "post", arguments: { text: "it's" } });
    expect(shownMcp("Bash", { command: "forge mcp call slack post '{}'; ls" })).toBeUndefined();
    // Only a shell command can hold one: another alias keeps its own name whatever its input looks like.
    expect(names.resolve("Read", {}, { server: "x", tool: "y", arguments: {} }).name).toBe("mcp__factory__read");
  });
  test("forge's own tools take the SDK's names and fields", () => {
    const plain = new ToolNames({});
    expect(plain.resolve("Edit", { path: "/a", old_string: "x" })).toMatchObject({ name: "Edit", input: { file_path: "/a", old_string: "x" } });
    expect(plain.resolve("Edit", { path: "/a" }).toForge({ file_path: "/b" })).toEqual({ path: "/b" });
    expect(names.rule("Bash(git status:*)")).toBe("mcp__factory__bash(git status:*)");
    expect(names.rule("mcp__factory__read")).toBe("mcp__factory__read");
  });
});
