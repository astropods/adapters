import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { forgeEffort, normalizeOptions, permissionRules, systemPromptMeta, _resetWarningsForTests } from "./options.js";
import { createQueryEnvironment } from "./environment.js";
import { resolveForgeBinary } from "./binary.js";
import { fakeForge } from "../tests/helpers.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); _resetWarningsForTests(); });
describe("options", () => {
  test("rejects unsupported controls", () => {
    for (const key of ["resumeSessionAt", "spawnClaudeCodeProcess", "agent"]) {
      expect(() => normalizeOptions({ [key]: true })).toThrow(`options.${key}`);
    }
  });
  test("bypass requires explicit opt-in", () => {
    expect(() => normalizeOptions({ permissionMode: "bypassPermissions" })).toThrow("allowDangerouslySkipPermissions");
    expect(normalizeOptions({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true }).permissionMode).toBe("bypassPermissions");
  });
  test("maps effort and thinking", () => {
    expect(forgeEffort({ thinking: { type: "disabled" } })).toBe("off");
    expect(forgeEffort({ thinking: { type: "adaptive" } })).toBe("auto");
    expect(forgeEffort({ maxThinkingTokens: 500 })).toBe("low");
    expect(forgeEffort({ maxThinkingTokens: 10_000 })).toBe("high");
    expect(forgeEffort({ effort: "max" })).toBe("max");
  });
  test("forge is told only the shell commands it must never run", () => {
    expect(permissionRules({ allowedTools: ["Bash", "Bash(npm test:*)", "Read"], disallowedTools: ["Bash", "Bash(*)", "Bash()", "Bash(rm:*)", "Bash(git push)", "mcp__a__b", "Grep"] })).toEqual({ allow: [], deny: ["Bash(rm:*)", "Bash(git push)"], ask: [] });
  });
  test("system prompt shapes", () => {
    expect(systemPromptMeta({ systemPrompt: "replace" })).toEqual({ mode: "replace", text: "replace" });
    expect(systemPromptMeta({ systemPrompt: { type: "preset", preset: "claude_code", append: "extra" } })).toEqual({ mode: "append", text: "extra" });
  });
});
describe("environment", () => {
  test("sanitizes lineage and writes private config", async () => {
    const root = await mkdtemp(join(tmpdir(), "forge-env-test-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    process.env.FORGE_PARENT_SESSION = "parent";
    process.env.FORGE_APPROVAL = "yolo";
    const environment = createQueryEnvironment(normalizeOptions({ cwd: root, permissionMode: "plan", persistSession: false, model: "m" }));
    cleanup.push(() => environment.cleanup());
    expect(environment.env.FORGE_PARENT_SESSION).toBe("");
    expect(environment.env.FORGE_PARENT_CALL).toBe("");
    expect(environment.env.FORGE_FROM).toBe("");
    expect(environment.env.FORGE_AGENT_PROFILE).toBe("root");
    expect(environment.env.FORGE_APPROVAL).toBeUndefined();
    expect(environment.env.FORGE_NO_AGENTS_MD).toBe("1");
    expect(environment.env.FORGE_SESSION_DIR).toContain(environment.root);
    const config = JSON.parse(await readFile(join(environment.home, "config.json"), "utf8"));
    expect(config).toMatchObject({ approval: { mode: "plan" }, history: false, mcpServers: {}, mcpDescriptions: true });
    expect(config).not.toHaveProperty("provider");
    expect(config).not.toHaveProperty("model");
    delete process.env.FORGE_PARENT_SESSION;
    delete process.env.FORGE_APPROVAL;
  });
});
test("a deny rule that could never apply is refused, not ignored", () => {
  expect(() => normalizeOptions({ disallowedTools: ["WebSearch(secrets)"] })).toThrow("would never apply");
  expect(() => normalizeOptions({ agents: { a: { description: "d", prompt: "p", disallowedTools: ["Job(x)"] } } })).toThrow("would never apply");
  expect(normalizeOptions({ disallowedTools: ["WebSearch", "Bash(rm:*)", "Read(.env)", "Agent(a)", "WebFetch(domain:x)"] }).disallowedTools).toHaveLength(5);
});
describe("binary", () => {
  test("explicit path wins and is absolute", () => {
    const previous = process.env.FORGE_BIN;
    process.env.FORGE_BIN = "/definitely/not/forge";
    expect(resolveForgeBinary({ pathToForgeExecutable: fakeForge })).toBe(fakeForge);
    if (previous === undefined) delete process.env.FORGE_BIN; else process.env.FORGE_BIN = previous;
  });
  test("missing binary gives installation guidance", () => {
    expect(() => resolveForgeBinary({ pathToForgeExecutable: "/definitely/not/forge" })).toThrow("Node.js 22+");
  });
});
