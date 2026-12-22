import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeOptions } from "./options.js";
import { decideTool } from "./permissions.js";
import { ToolNames } from "./tool-aliases.js";
import type { Options } from "./types/options.js";
import type { PermissionMode } from "./types/sdk.js";

const ask = (options: Options, name = "mcp__s__t", input: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => {
  const normalized = normalizeOptions({ allowDangerouslySkipPermissions: true, ...options });
  const target = name.startsWith("mcp__") || ["Glob", "Grep", "Skill"].includes(name) ? { server: "s", tool: "t" } : undefined;
  return decideTool(normalized, new ToolNames(normalized), { tool: { name, input, target }, toolUseId: "id", signal: new AbortController().signal, ...more });
};
const yes = async () => ({ behavior: "allow" as const });
describe("the SDK's permission order", () => {
  // allow, deny, or undefined: forge's own gate decides.
  const expected: Record<PermissionMode, { mcp: [boolean | undefined, boolean | undefined]; bash: boolean | undefined }> = {
    default: { mcp: [false, true], bash: undefined }, acceptEdits: { mcp: [false, true], bash: undefined }, plan: { mcp: [false, false], bash: undefined },
    dontAsk: { mcp: [false, false], bash: undefined }, bypassPermissions: { mcp: [true, true], bash: true }, auto: { mcp: [undefined, undefined], bash: undefined },
  };
  for (const [permissionMode, { mcp, bash }] of Object.entries(expected) as [PermissionMode, typeof expected[PermissionMode]][]) {
    test(`${permissionMode}: an MCP tool without and with a callback, and a command`, async () => {
      expect((await ask({ permissionMode }))?.allow).toBe(mcp[0]);
      expect((await ask({ permissionMode, canUseTool: yes }))?.allow).toBe(mcp[1]);
      expect((await ask({ permissionMode }, "Bash", { command: "ls" }))?.allow).toBe(bash);
    });
  }
  test("disallowedTools comes first, then a hook's allow and allowedTools, then the mode", async () => {
    expect((await ask({ permissionMode: "bypassPermissions", allowedTools: ["mcp__s__t"], disallowedTools: ["mcp__s__t"] }, undefined, {}, { hook: "allow" }))?.allow).toBe(false);
    expect((await ask({ permissionMode: "dontAsk" }, undefined, {}, { hook: "allow" }))?.allow).toBe(true);
    expect((await ask({ permissionMode: "dontAsk", allowedTools: ["mcp__s"] }))?.allow).toBe(true);
    expect((await ask({ permissionMode: "auto" }, undefined, {}, { hook: "ask" }))?.allow).toBe(false);
  });
  test("a hook that wants a person asked is heard before a rule or mode that would allow the call", async () => {
    for (const options of [{ permissionMode: "bypassPermissions" as const }, { permissionMode: "auto" as const, allowedTools: ["mcp__s__t"] }]) {
      let asked = 0;
      const canUseTool = async () => { asked++; return { behavior: "deny" as const, message: "a person said no" }; };
      expect(await ask({ ...options, canUseTool }, undefined, {}, { hook: "ask" })).toMatchObject({ allow: false, reason: "a person said no" });
      expect(asked).toBe(1);
    }
  });
  test("plan runs a tool its server marks as read-only", async () => { expect((await ask({ permissionMode: "plan" }, undefined, {}, { readOnlyHint: true }))?.allow).toBe(true); });
  test("permissionPrompts none asks nobody", async () => {
    let called = false;
    expect((await ask({ permissionPrompts: "none", canUseTool: async () => { called = true; return { behavior: "allow" }; } }))?.allow).toBe(false);
    expect(called).toBe(false);
  });
  test("a rule a callback adds holds for the session, and an update forge cannot make is a denial", async () => {
    const options = normalizeOptions({ canUseTool: async () => ({ behavior: "allow", updatedPermissions: [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "mcp__s__t" }] }] }) });
    await decideTool(options, new ToolNames(options), { tool: { name: "mcp__s__t", input: {}, target: { server: "s", tool: "t" } }, toolUseId: "id", signal: new AbortController().signal });
    expect(options.allowedTools).toContain("mcp__s__t");
    expect((await ask({ canUseTool: async () => ({ behavior: "allow", updatedPermissions: [{ type: "setMode", mode: "bypassPermissions", destination: "session" }] }) }))?.allow).toBe(false);
  });
  test("a sub-agent's call is held to its definition, and names its agent to the callback", async () => {
    const agents = { worker: { description: "d", prompt: "p", tools: ["mcp__s__other"], disallowedTools: ["Bash"] } };
    const agent = { id: "child", type: "worker" };
    expect((await ask({ agents, permissionMode: "bypassPermissions" }, "mcp__s__t", {}, { agent }))?.reason).toContain("not available to the worker agent");
    expect((await ask({ agents, permissionMode: "bypassPermissions" }, "mcp__s__other", {}, { agent }))?.allow).toBe(true);
    let asked: unknown;
    await ask({ canUseTool: async (_name, _input, { agentID }) => { asked = agentID; return { behavior: "allow" }; } }, undefined, {}, { agent: { id: "child" } });
    expect(asked).toBe("child");
  });
  test("a sub-agent with no definition of its own is held to the one it was started inside", async () => {
    const agents = { boss: { description: "d", prompt: "p", tools: ["mcp__s__other"] }, free: { description: "d", prompt: "p" } };
    const may = async (agent: Record<string, string>) => (await ask({ agents, permissionMode: "bypassPermissions" }, "mcp__s__t", {}, { agent: { id: "child", ...agent } }))?.allow;
    expect(await Promise.all([may({ limits: "boss" }), may({ type: "fork", limits: "boss" }), may({ type: "fork" }), may({}), may({ type: "free" })])).toEqual([false, false, true, true, true]);
  });
  test("what forge would ask about in the root is asked about for a sub-agent, when there is somebody to ask", async () => {
    const agent = { id: "child" };
    for (const permissionMode of ["default", "acceptEdits"] as const) {
      expect((await ask({ permissionMode, canUseTool: yes }, "Bash", { command: "make" }, { agent }))?.allow).toBe(true);
      expect(await ask({ permissionMode, canUseTool: yes }, "Read", { file_path: "a" }, { agent })).toBeUndefined();
      expect(await ask({ permissionMode, canUseTool: yes }, "Agent", {}, { agent })).toBeUndefined();
      expect(await ask({ permissionMode }, "Bash", { command: "ls" }, { agent })).toBeUndefined();
    }
    expect(await ask({ permissionMode: "dontAsk", canUseTool: yes }, "Bash", { command: "ls" }, { agent })).toBeUndefined();
  });
  test("a search inside the session's folders needs no permission, and one outside them does", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-roots-"));
    const [cwd, extra, other] = ["cwd", "extra", "other"].map((name) => { mkdirSync(join(root, name)); return join(root, name); });
    symlinkSync(other, join(cwd, "link"));
    const search = async (path: string | undefined) => (await ask({ cwd, additionalDirectories: [extra], permissionMode: "dontAsk" }, "Grep", { pattern: "x", ...(path ? { path } : {}) }))?.allow;
    expect(await Promise.all([undefined, ".", "sub/not-there", extra].map(search))).toEqual([true, true, true, true]);
    expect(await Promise.all([other, "../other", "link", "/proc/self", `${cwd}-sibling`].map(search))).toEqual([false, false, false, false, false]);
    // In auto it is the judge's to say.
    expect(await ask({ cwd, permissionMode: "auto" }, "Glob", { pattern: "*", path: other })).toBeUndefined();
    expect((await ask({ cwd, permissionMode: "acceptEdits" }, "Edit", { file_path: join(cwd, "a") }))?.allow).toBe(true);
    expect(await ask({ cwd, permissionMode: "acceptEdits" }, "Edit", { file_path: join(other, "a") })).toBeUndefined();
  });
});
