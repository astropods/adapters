import { describe, expect, test } from "bun:test";
import { normalizeOptions } from "./options.js";
import { gateMcpTool } from "./permissions.js";
import type { PermissionMode } from "./types/sdk.js";

const modes: PermissionMode[] = ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"];
describe("permission matrix", () => {
  for (const mode of modes) {
    test(`${mode} without callback`, async () => {
      const options = normalizeOptions({ permissionMode: mode, allowDangerouslySkipPermissions: true });
      const decision = await gateMcpTool(options, { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal });
      expect(decision.allow).toBe(mode === "bypassPermissions");
    });
    test(`${mode} with callback`, async () => {
      const options = normalizeOptions({ permissionMode: mode, allowDangerouslySkipPermissions: true, canUseTool: async () => ({ behavior: "allow" }) });
      const decision = await gateMcpTool(options, { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal });
      expect(decision.allow).toBe(mode !== "dontAsk" && mode !== "plan" && mode !== "auto");
    });
  }
  test("plan allows a read-only MCP tool", async () => {
    const decision = await gateMcpTool(normalizeOptions({ permissionMode: "plan" }), { server: "s", tool: "t", args: {}, toolUseId: "id", readOnlyHint: true, signal: new AbortController().signal });
    expect(decision.allow).toBe(true);
  });
  test("disallowed beats bypass and allow lists", async () => {
    const decision = await gateMcpTool(normalizeOptions({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, allowedTools: ["mcp__s__t"], disallowedTools: ["mcp__s__t"] }), { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal });
    expect(decision.allow).toBe(false);
  });
  test("session addRules persists for later MCP calls", async () => {
    const options = normalizeOptions({ canUseTool: async () => ({ behavior: "allow", updatedPermissions: [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "mcp__s__t" }] }] }) });
    await gateMcpTool(options, { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal });
    expect(options.allowedTools).toContain("mcp__s__t");
  });
  test("unsupported permission updates are denied, not blanket allow", async () => {
    const decision = await gateMcpTool(normalizeOptions({ canUseTool: async () => ({ behavior: "allow", updatedPermissions: [{ type: "setMode", mode: "bypassPermissions", destination: "session" }] }) }), { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal });
    expect(decision.allow).toBe(false);
  });
  test("updatedInput is preserved", async () => {
    const decision = await gateMcpTool(normalizeOptions({ canUseTool: async () => ({ behavior: "allow", updatedInput: { safe: true } }) }), { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal });
    expect(decision.updatedInput).toEqual({ safe: true });
  });
});

describe("factory permission order", () => {
  test("pre-authorized calls skip only the bridge's duplicate gate", async () => {
    const options = normalizeOptions({ permissionMode: "auto" });
    expect((await gateMcpTool(options, { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal, preAuthorized: true })).allow).toBe(true);
    expect((await gateMcpTool(options, { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal })).allow).toBe(false);
  });
  test("pre-authorization never overrides disallowedTools", async () => {
    const options = normalizeOptions({ permissionMode: "auto", disallowedTools: ["mcp__s__t"] });
    expect(await gateMcpTool(options, { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal, preAuthorized: true })).toMatchObject({ allow: false, reason: "Tool mcp__s__t is disallowed by disallowedTools" });
  });
  test("permissionPrompts none denies even with a canUseTool callback", async () => {
    let called = false;
    const options = normalizeOptions({ permissionPrompts: "none", canUseTool: async () => { called = true; return { behavior: "allow" }; } });
    const decision = await gateMcpTool(options, { server: "s", tool: "t", args: {}, toolUseId: "id", signal: new AbortController().signal });
    expect(decision.allow).toBe(false);
    expect(called).toBe(false);
  });
});
