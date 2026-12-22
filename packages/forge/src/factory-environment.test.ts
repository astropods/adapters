import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { logger } from "@astropods/adapter-core";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createQueryEnvironment } from "./environment.js";
import { normalizeOptions, warnModelIgnored, _resetWarningsForTests } from "./options.js";
import { forgeJavaScriptRuntime, forgeRuntimeEnvironment, resolveForgeBinary } from "./binary.js";
import { fakeForge } from "../tests/helpers.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); _resetWarningsForTests(); });
describe("factory model and environment controls", () => {
  test("model choices warn once and never become forge configuration", async () => {
    _resetWarningsForTests();
    const warning = spyOn(logger, "warn");
    const options = normalizeOptions({ model: "claude-opus", fallbackModel: "claude-haiku" });
    warnModelIgnored();
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0]?.[0]).toContain("ignores model, fallbackModel and setModel()");
    const root = await mkdtemp(join(tmpdir(), "forge-model-env-")); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const environment = createQueryEnvironment(normalizeOptions({ ...options, cwd: root, persistSession: false, env: {
      FORGE_MODEL: "claude-inherited", FORGE_PROVIDER: "anthropic", FORGE_SERVED_MODEL: "global.zai.glm-5.3",
      ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer x", AWS_BEARER_TOKEN_BEDROCK: "not-for-forge", ANTHROPIC_API_KEY_JSON: "{}", FORGE_AGENT_LIMITS: "boss",
      ANTHROPIC_API_KEY: "not-for-forge", ANTHROPIC_AUTH_TOKEN: "not-for-forge", CLAUDE_CODE_OAUTH_TOKEN: "not-for-forge",
      GATEWAY_KEY: "placeholder", FORGE_CREDENTIALS_PATH: "/secret/credentials.json",
    } }));
    cleanup.push(() => environment.cleanup());
    for (const key of ["FORGE_MODEL", "FORGE_PROVIDER", "FORGE_SERVED_MODEL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "FORGE_CREDENTIALS_PATH", "ANTHROPIC_CUSTOM_HEADERS", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_API_KEY_JSON", "FORGE_AGENT_LIMITS"]) expect(environment.env[key]).toBeUndefined();
    expect(environment.env.GATEWAY_KEY).toBe("placeholder");
    expect(environment.env.FORGE_FLAGS).toBe("off");
    const config = JSON.parse(await readFile(join(environment.home, "config.json"), "utf8"));
    expect(config).not.toHaveProperty("model");
    expect(config).not.toHaveProperty("provider");
    expect(config).not.toHaveProperty("providers");
    expect(JSON.stringify(config)).not.toContain("claude-");
    expect(warning).toHaveBeenCalledTimes(1);
    warning.mockRestore();
  });
  test("auto mode carries rules, defaults, and compaction settings without prompt cache", async () => {
    const root = await mkdtemp(join(tmpdir(), "forge-settings-env-")); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const rules = { environment: ["factory"], allow: ["reads"], soft_deny: ["writes"], hard_deny: ["secrets"] };
    const environment = createQueryEnvironment(normalizeOptions({ cwd: root, persistSession: false, permissionMode: "auto", settings: { autoMode: rules, autoCompactEnabled: false, autoCompactWindow: 100_000, promptCacheTtl: "1h" } }));
    cleanup.push(() => environment.cleanup());
    expect(environment.config.approval).toEqual({ mode: "safe-yolo", rules });
    expect(environment.config.autoCompact).toBe(false);
    expect(environment.config.autoCompactWindow).toBe(100_000);
    expect(JSON.stringify(environment.config)).not.toContain("promptCacheTtl");
    const fallback = createQueryEnvironment(normalizeOptions({ cwd: root, persistSession: false, permissionMode: "auto" })); cleanup.push(() => fallback.cleanup());
    expect(fallback.config.approval).toEqual({ mode: "safe-yolo", rules: { environment: ["$defaults"], allow: ["$defaults"], soft_deny: ["$defaults"], hard_deny: ["$defaults"] } });
  });
  test("test-only provider is explicit and does not export a production model option", () => {
    process.env.FORGE_ADAPTER_TEST_PROVIDER = "1";
    cleanup.push(() => { delete process.env.FORGE_ADAPTER_TEST_PROVIDER; });
    const normalized = normalizeOptions({ model: "ignored-claude", __forgeTestProvider: { providerId: "stub", provider: { kind: "openai", baseUrl: "http://localhost:9999/v1", models: ["stub-model"] } } });
    const environment = createQueryEnvironment(normalized); cleanup.push(() => environment.cleanup());
    expect(environment.env.FORGE_MODEL).toBe("stub-model");
    expect(environment.config.provider).toBe("stub");
    expect((environment.config.providers as any).stub.baseURL).toBe("http://localhost:9999/v1");
    delete process.env.FORGE_ADAPTER_TEST_PROVIDER;
    const production = createQueryEnvironment(normalized); cleanup.push(() => production.cleanup());
    expect(production.env.FORGE_MODEL).toBeUndefined();
    expect(production.config.provider).toBeUndefined();
    expect(production.config.providers).toBeUndefined();
  });
  test("existing Node or FORGE_NODE wins over Bun", async () => {
    const root = await mkdtemp(join(tmpdir(), "forge-node-preferred-")); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const { writeFile, chmod } = await import("node:fs/promises");
    await writeFile(join(root, "bun"), "#!/bin/sh\n"); await chmod(join(root, "bun"), 0o755);
    await writeFile(join(root, "node"), "#!/bin/sh\n"); await chmod(join(root, "node"), 0o755);
    expect(forgeRuntimeEnvironment({ PATH: root })).toEqual({ PATH: root });
    expect(forgeRuntimeEnvironment({ PATH: "/missing", FORGE_NODE: "/node/pinned" })).toEqual({ PATH: "/missing", FORGE_NODE: "/node/pinned" });
  });
});
describe("binary discovery", () => {
  test("node_modules optional peer is found before PATH and Bun fills FORGE_NODE", async () => {
    const root = await mkdtemp(join(tmpdir(), "forge-binary-discovery-")); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const packageDir = join(root, "node_modules", "@postman-eng", "forge");
    const binDir = join(root, "node_modules", ".bin");
    const runtimeDir = join(root, "runtime");
    const { mkdir, writeFile, chmod, symlink, realpath } = await import("node:fs/promises");
    await mkdir(join(packageDir, "bin"), { recursive: true }); await mkdir(binDir, { recursive: true }); await mkdir(runtimeDir);
    await writeFile(join(packageDir, "package.json"), JSON.stringify({ name: "@postman-eng/forge", bin: { forge: "bin/forge" } }));
    await writeFile(join(packageDir, "bin", "forge"), "#!/bin/sh\n"); await chmod(join(packageDir, "bin", "forge"), 0o755);
    await symlink(join("..", "@postman-eng", "forge", "bin", "forge"), join(binDir, "forge"));
    await writeFile(join(runtimeDir, "bun"), "#!/bin/sh\n"); await chmod(join(runtimeDir, "bun"), 0o755);
    const previousCwd = process.cwd(); const previousBin = process.env.FORGE_BIN;
    delete process.env.FORGE_BIN; process.chdir(root);
    cleanup.push(() => { process.chdir(previousCwd); if (previousBin === undefined) delete process.env.FORGE_BIN; else process.env.FORGE_BIN = previousBin; });
    expect(resolveForgeBinary()).toBe(await realpath(join(packageDir, "bin", "forge")));
    const runtime = forgeRuntimeEnvironment({ PATH: runtimeDir });
    expect(runtime.FORGE_NODE).toBe(join(runtimeDir, "bun"));
    expect(forgeJavaScriptRuntime(runtime)).toBe(join(runtimeDir, "bun"));
    expect(forgeJavaScriptRuntime({ PATH: runtimeDir })).toBe(process.execPath);
    expect(resolveForgeBinary({ pathToForgeExecutable: fakeForge })).toBe(fakeForge);
  });
});
