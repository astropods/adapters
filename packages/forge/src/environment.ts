import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { forgeRuntimeEnvironment } from "./binary.js";
import { forgeApprovalMode, forgeEffort } from "./options.js";
import { providerConfig, testProviderModel } from "./provider.js";
import { testProvider } from "./internal-test-options.js";
import { real } from "./search.js";
import { offeredTools } from "./tool-aliases.js";
import type { NormalizedOptions } from "./options.js";

const LINEAGE = [
  "FORGE_PARENT_SESSION",
  "FORGE_FROM",
  "FORGE_AGENT_PROFILE",
  "FORGE_AGENT_LIMITS",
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
/** Sign-ins for Claude, which forge has no use for and its shell would show. */
const ANTHROPIC_KEYS = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS)|CLAUDE_CODE_OAUTH_TOKEN|AWS_BEARER_TOKEN_BEDROCK)/;
export type QueryEnvironment = {
  root: string;
  home: string;
  sessionDir: string;
  env: NodeJS.ProcessEnv;
  config: Record<string, unknown>;
  /** Adds to forge's config file. */
  configure(values: Record<string, unknown>): void;
  cleanup(): void;
};
export function createQueryEnvironment(options: NormalizedOptions): QueryEnvironment {
  if (!statSync(options.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`options.cwd is not a directory: ${options.cwd}`);
  const root = mkdtempSync(join(tmpdir(), "astro-forge-"), { encoding: "utf8" });
  removeOnExit(root);
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const sessionDir = options.persistSession === false ? join(root, "sessions") : resolve(options.forge.sessionDir ?? join(homedir(), ".forge", "sessions"));
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const environment: QueryEnvironment = {
    root, home, sessionDir,
    env: childEnvironment(options, home, sessionDir),
    config: configDocument(options),
    configure(values) {
      Object.assign(environment.config, values);
      writeConfig(home, environment.config);
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      roots.delete(root);
    },
  };
  environment.configure({});
  return environment;
}
/** Folders of queries that never got to clean up: the process left while they ran. */
const roots = new Set<string>();
let exitHooked = false;
function removeOnExit(root: string): void {
  roots.add(root);
  if (exitHooked) return;
  exitHooked = true;
  process.once("exit", () => { for (const left of roots) try { rmSync(left, { recursive: true, force: true }); } catch { /* the process is leaving */ } });
}
function childEnvironment(
  options: NormalizedOptions,
  home: string,
  sessionDir: string,
): NodeJS.ProcessEnv {
  // As in the SDK, `env` is the whole environment. Forge still needs a PATH to start and its own sign-in, so those two are carried over.
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  env.PATH ??= process.env.PATH;
  env.GATEWAY_KEY ??= process.env.GATEWAY_KEY;
  if (env.GATEWAY_KEY === undefined) delete env.GATEWAY_KEY;
  for (const key of Object.keys(env)) if (LINEAGE.includes(key) || ANTHROPIC_KEYS.test(key)) delete env[key];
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
  // Always there, so a query that changes to `auto` later is judged from its first call.
  const rules = Object.fromEntries((["environment", "allow", "soft_deny", "hard_deny"] as const).map((key) => [key, settings?.autoMode?.[key] ?? ["$defaults"]]));
  return {
    ...providerConfig(options),
    ...offeredTools(options),
    approval: { mode: forgeApprovalMode(options), rules },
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
  const here = real(cwd);
  for (const name of readdirSync(sessionDir)) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      const path = join(sessionDir, name);
      const { type, payload } = JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]) as { type?: string; payload?: { cwd?: string; parent_session?: string } };
      // A sub-agent's session is not a conversation to continue.
      if (type === "session_start" && payload?.cwd !== undefined && real(payload.cwd) === here && !payload.parent_session) candidates.push({ id: name.slice(0, -6), mtime: statSync(path).mtimeMs });
    } catch {
      // Incomplete transcripts cannot be selected automatically.
    }
  }
  return candidates.sort((a, b) => b.mtime - a.mtime)[0]?.id;
}
