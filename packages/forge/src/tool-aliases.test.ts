import { describe, expect, test } from "bun:test";
import { forgeAgents, forgeToolConfiguration, resolvedToolName, resolvedToolRule } from "./tool-aliases.js";

const factoryAliases = { Bash: "mcp__factory__bash", Read: "mcp__factory__read", Write: "mcp__factory__write", Edit: "mcp__factory__edit", AgentKey: "mcp__factory__agent_key" };

describe("tool aliases and allow-list", () => {
  test("the factory's Bash and file tools route to native MCP identities", () => {
    const config = forgeToolConfiguration({ tools: ["Glob", "Grep", "Agent"], toolAliases: factoryAliases });
    expect(config.tools).toEqual(["Glob", "Grep", "Agent", "Bash", "Read", "Write", "Edit", "AgentKey"]);
    expect(config.toolAliases).toEqual({
      Glob: { server: "forge_adapter", tool: "Glob" },
      Grep: { server: "forge_adapter", tool: "Grep" },
      ...Object.fromEntries(Object.entries(factoryAliases).map(([name, target]) => {
        const [, server, tool] = target.split("__");
        return [name, { server, tool }];
      })),
    });
    expect(config.toolAliases.Bash).toEqual({ server: "factory", tool: "bash" });
    expect(resolvedToolName("Bash", { toolAliases: factoryAliases })).toBe("mcp__factory__bash");
    expect(resolvedToolName("Read", { toolAliases: factoryAliases })).toBe("mcp__factory__read");
    expect(resolvedToolName("mcp__factory__read", { toolAliases: factoryAliases })).toBe("mcp__factory__read");
    expect(resolvedToolRule("Bash(git status:*)", { toolAliases: factoryAliases })).toBe("mcp__factory__bash(git status:*)");
  });
  test("reserved tools are installed only when requested", () => {
    expect(forgeToolConfiguration({}).toolAliases).toEqual({});
    expect(forgeToolConfiguration({ tools: ["Skill", "SubagentHandback"] }).toolAliases).toEqual({
      Skill: { server: "forge_adapter", tool: "Skill" },
      SubagentHandback: { server: "forge_adapter", tool: "SubagentHandback" },
    });
    expect(forgeToolConfiguration({ outputFormat: { type: "json_schema", schema: {} } }).toolAliases.StructuredOutput).toEqual({ server: "structured_output", tool: "StructuredOutput" });
    expect(forgeToolConfiguration({ toolAliases: { Glob: "mcp__forge_adapter__Glob" } }).toolAliases.Glob).toEqual({ server: "forge_adapter", tool: "Glob" });
    expect(() => forgeToolConfiguration({ tools: ["Glob"], toolAliases: { Glob: "mcp__other__glob" } })).toThrow("reserved");
    expect(() => forgeToolConfiguration({ toolAliases: { Glob: "mcp__other__glob" } })).toThrow("reserved");
  });
  test("nativeTools supports short names and collision-safe full identities", () => {
    expect(forgeToolConfiguration({ forge: { nativeTools: ["mcp__demo__slack", "mcp__other__bash"] } }).toolAliases).toEqual({
      slack: { server: "demo", tool: "slack" },
      mcp__other__bash: { server: "other", tool: "bash" },
    });
    expect(() => forgeToolConfiguration({ forge: { nativeTools: ["Bash", "demo__slack"] } })).toThrow("mcp__<server>__<tool>");
    expect(() => forgeToolConfiguration({ mcpServers: { forge_adapter: { type: "http", url: "http://localhost:1234" } } })).toThrow("reserved");
  });
  test("agent definitions drop model, filter native aliases and always offer handback", () => {
    const agent = { description: "review", prompt: "inspect", model: "claude-opus", tools: ["Bash", "Grep"], disallowedTools: ["Read"] };
    expect(forgeAgents({ agents: { reviewer: agent }, toolAliases: factoryAliases })).toEqual({
      reviewer: { description: "review", prompt: "inspect", tools: ["Bash", "Grep", "SubagentHandback"], disallowedTools: ["Read"] },
    });
    expect(forgeToolConfiguration({ agents: { reviewer: agent }, toolAliases: factoryAliases }).toolAliases.SubagentHandback).toEqual({ server: "forge_adapter", tool: "SubagentHandback" });
    expect(agent.model).toBe("claude-opus");
  });
});
