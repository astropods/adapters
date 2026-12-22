import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { delimiter } from "node:path";
import { randomUUID } from "node:crypto";
import { forgeRuntimeEnvironment } from "./binary.js";
import { forgeApprovalMode, forgeEffort } from "./options.js";
import { providerConfig, testProviderModel } from "./provider.js";
import { testProvider } from "./internal-test-options.js";
import { forgeToolConfiguration } from "./tool-aliases.js";
import type { NormalizedOptions } from "./options.js";
import type { McpServerConfig } from "./types/sdk.js";

const LINEAGE = [
  "FORGE_PARENT_SESSION",
  "FORGE_FROM",
  "FORGE_AGENT_PROFILE",
  "FORGE_SPAWN_TICKET",
  "FORGE_DEPTH",
  "FORGE_TREE_ROOT",
  "FORGE_PARENT_CALL",
  "FORGE_ARGV_FILE",
  "FORGE_APPROVAL",
  "FORGE_POLICY",
  "FORGE_MODEL",
  "FORGE_PROVIDER",
  "FORGE_SERVED_MODEL",
];
const ANTHROPIC_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
];
export type QueryEnvironment = {
  root: string;
  home: string;
  sessionDir: string;
  transcriptPath(sessionId: string): string;
  env: NodeJS.ProcessEnv;
  config: Record<string, unknown>;
  updateMcpServers(servers: Record<string, McpServerConfig>): void;
  cleanup(): void;
};
export function createQueryEnvironment(options: NormalizedOptions): QueryEnvironment {
  const ephemeral = options.persistSession === false;
  const root = mkdtempSync(join(tmpdir(), "astro-forge-"), { encoding: "utf8" });
  chmodSync(root, 0o700);
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const sessionDir = ephemeral
    ? join(root, "sessions")
    : resolve(options.forge.sessionDir ?? join(homedir(), ".forge", "sessions"));
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const env = childEnvironment(options, home, sessionDir);
  const config = configDocument(options);
  const environment: QueryEnvironment = {
    root,
    home,
    sessionDir,
    transcriptPath: (sessionId) => join(sessionDir, `${sessionId}.jsonl`),
    env,
    config,
    updateMcpServers(servers) {
      const latest = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;
      Object.assign(environment.config, latest, { mcpServers: servers });
      writeConfig(home, environment.config);
    },
    cleanup() {
      if (ephemeral) rmSync(sessionDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    },
  };
  writeConfig(home, config);
  return environment;
}
function childEnvironment(
  options: NormalizedOptions,
  home: string,
  sessionDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(options.env ?? {}) };
  for (const key of [...LINEAGE, ...ANTHROPIC_KEYS]) delete env[key];
  env.FORGE_HOME = home;
  env.FORGE_SESSION_DIR = sessionDir;
  env.FORGE_PARENT_SESSION = "";
  env.FORGE_PARENT_CALL = "";
  env.FORGE_FROM = "";
  env.FORGE_AGENT_PROFILE = "root";
  if (testProvider(options)) {
    const credentials = join(homedir(), ".forge", "credentials.json");
    if (existsSync(credentials)) env.FORGE_CREDENTIALS_PATH = credentials;
    else delete env.FORGE_CREDENTIALS_PATH;
  } else {
    // Factory authentication comes only from GATEWAY_KEY, never an option or file.
    delete env.FORGE_CREDENTIALS_PATH;
  }
  const testModel = testProviderModel(options);
  if (testModel) env.FORGE_MODEL = testModel;
  if (options.maxTurns !== undefined) env.FORGE_MAX_TURNS = String(options.maxTurns);
  const effort = forgeEffort(options);
  if (effort) env.FORGE_EFFORT = effort;
  if (options.forge.budgetTokens !== undefined) env.FORGE_BUDGET_TOKENS = String(options.forge.budgetTokens);
  if (options.settingSources && !options.settingSources.includes("project")) env.FORGE_NO_AGENTS_MD = "1";
  else if (!options.settingSources) env.FORGE_NO_AGENTS_MD = "1";
  env.FORGE_NO_TELEMETRY = "1";
  env.FORGE_FLAGS = "off";
  env.FORGE_ACP_CLIENT = "astropods-adapter-forge";
  const binary = options.pathToForgeExecutable ?? process.env.FORGE_BIN;
  if (binary?.includes("/")) env.PATH = `${dirname(resolve(binary))}${delimiter}${env.PATH ?? ""}`;
  return forgeRuntimeEnvironment(env);
}
function configDocument(options: NormalizedOptions): Record<string, unknown> {
  const settings = typeof options.settings === "object" ? options.settings : undefined;
  const approvalRules = options.permissionMode === "auto"
    ? Object.fromEntries((["environment", "allow", "soft_deny", "hard_deny"] as const).map((key) => [key, settings?.autoMode?.[key] ?? ["$defaults"]]))
    : undefined;
  return {
    ...providerConfig(options),
    ...forgeToolConfiguration(options),
    approval: { mode: forgeApprovalMode(options), ...(approvalRules ? { rules: approvalRules } : {}) },
    ...(options.forge.modules ? { modules: options.forge.modules } : {}),
    ...(settings?.autoCompactEnabled !== undefined ? { autoCompact: settings.autoCompactEnabled } : {}),
    ...(settings?.autoCompactWindow !== undefined ? { autoCompactWindow: settings.autoCompactWindow } : {}),
    telemetry: false,
    flags: false,
    update: { check: false },
    memory: { enabled: options.forge.memory ?? false },
    dream: { enabled: false },
    eval: { auto: "off" },
    history: false,
    mcpServers: {},
  };
}
function writeConfig(home: string, config: Record<string, unknown>): void {
  const path = join(home, "config.json");
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}
export function newestSessionForCwd(sessionDir: string, cwd: string): string | undefined {
  const candidates: { id: string; mtime: number }[] = [];
  for (const name of readdirSync(sessionDir)) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      const path = join(sessionDir, name);
      const first = readFileSync(path, "utf8").split("\n", 1)[0];
      const event = JSON.parse(first);
      if (event.type === "session_start" && event.payload?.cwd === cwd) {
        candidates.push({ id: name.slice(0, -6), mtime: statSync(path).mtimeMs });
      }
    } catch {
      // Incomplete transcripts cannot be selected automatically.
    }
  }
  return candidates.sort((a, b) => b.mtime - a.mtime)[0]?.id;
}
export function temporarySessionId(): string {
  return randomUUID();
}
