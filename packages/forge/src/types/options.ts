import type {
  CanUseTool,
  EffortLevel,
  HookCallbackMatcher,
  HookEvent,
  McpServerConfig,
  OutputFormat,
  PermissionMode,
  ThinkingConfig,
} from "./sdk.js";

export type SettingSource = "user" | "project" | "local";
export type Options = {
  abortController?: AbortController;
  additionalDirectories?: string[];
  agent?: string;
  agents?: Record<string, unknown>;
  allowedTools?: string[];
  canUseTool?: CanUseTool;
  continue?: boolean;
  cwd?: string;
  disallowedTools?: string[];
  env?: Record<string, string | undefined>;
  executable?: "bun" | "deno" | "node";
  executableArgs?: string[];
  extraArgs?: Record<string, string | null>;
  fallbackModel?: string;
  enableFileCheckpointing?: boolean;
  forkSession?: boolean;
  betas?: string[];
  hooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>;
  includePartialMessages?: boolean;
  thinking?: ThinkingConfig;
  effort?: EffortLevel;
  maxThinkingTokens?: number;
  maxTurns?: number;
  maxBudgetUsd?: number;
  mcpServers?: Record<string, McpServerConfig>;
  model?: string;
  outputFormat?: OutputFormat;
  pathToClaudeCodeExecutable?: string;
  pathToForgeExecutable?: string;
  permissionMode?: PermissionMode;
  allowDangerouslySkipPermissions?: boolean;
  permissionPromptToolName?: string;
  plugins?: unknown[];
  resume?: string;
  sessionId?: string;
  resumeSessionAt?: string;
  sandbox?: unknown;
  settings?: unknown;
  settingSources?: SettingSource[];
  debug?: boolean;
  debugFile?: string;
  stderr?: (data: string) => void;
  strictMcpConfig?: boolean;
  systemPrompt?:
    | string
    | string[]
    | { type: "preset"; preset: "claude_code"; append?: string; excludeDynamicSections?: boolean };
  persistSession?: boolean;
  spawnClaudeCodeProcess?: (...args: any[]) => any;
  forge?: ForgeOptions;
  [unsupportedOption: string]: unknown;
};

export type ForgeProviderDefinition = {
  /** forge provider kind; OpenAI-compatible endpoints use `openai`. */
  kind?: "openai";
  /** @deprecated Use kind. */
  wire?: "openai" | "anthropic-messages";
  endpoint?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  model?: string;
  models?: string[];
  headers?: Record<string, string>;
  [providerOption: string]: unknown;
};
export type ForgeOptions = {
  provider?: ForgeProviderDefinition | string;
  providerId?: string;
  approvalMode?: "strict" | "safe-yolo" | "yolo" | "no-execute" | "plan";
  modules?: Record<string, boolean>;
  memory?: boolean;
  sessionDir?: string;
  credentialsPath?: string;
  budgetTokens?: number;
  startupTimeoutMs?: number;
  /** Minimum forge release, primarily useful for prerelease builds. */
  minimumVersion?: string;
};
export type { McpServerConfig, McpStdioServerConfig, McpHttpServerConfig, McpSSEServerConfig } from "./sdk.js";
