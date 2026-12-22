import type {
  AgentDefinition,
  CanUseTool,
  EffortLevel,
  HookCallbackMatcher,
  HookEvent,
  McpServerConfig,
  OutputFormat,
  PermissionMode,
  SdkPluginConfig,
  Settings,
  ThinkingConfig,
} from "./sdk.js";

export type SettingSource = "user" | "project" | "local";
export type Options = {
  abortController?: AbortController;
  additionalDirectories?: string[];
  agent?: string;
  agents?: Record<string, AgentDefinition>;
  allowedTools?: string[];
  /** Redirect built-in calls to an MCP tool, for example Bash to mcp__factory__bash. */
  toolAliases?: Record<string, string>;
  /** The exact set of forge built-ins to offer. Aliased tools are declared separately. */
  tools?: string[] | { type: "preset"; preset: "claude_code" };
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
  permissionPrompts?: "host" | "none";
  plugins?: SdkPluginConfig[];
  skills?: string[] | "all";
  resume?: string;
  sessionId?: string;
  resumeSessionAt?: string;
  sandbox?: unknown;
  settings?: Settings | string;
  settingSources?: SettingSource[];
  debug?: boolean;
  debugFile?: string;
  stderr?: (data: string) => void;
  strictMcpConfig?: boolean;
  systemPrompt?:
    | string
    | string[]
    | { type: "custom"; prompt: string | string[]; snapshot?: boolean }
    | { type: "preset"; preset: "claude_code"; append?: string; excludeDynamicSections?: boolean; snapshot?: boolean };
  persistSession?: boolean;
  spawnClaudeCodeProcess?: (...args: any[]) => any;
  forge?: ForgeOptions;
  [unsupportedOption: string]: unknown;
};

export type ForgeOptions = {
  /** Additional mcp__server__tool identities to expose as native model tools. */
  nativeTools?: string[];
  approvalMode?: "strict" | "safe-yolo" | "yolo" | "no-execute" | "plan";
  modules?: Record<string, boolean>;
  memory?: boolean;
  sessionDir?: string;
  budgetTokens?: number;
  startupTimeoutMs?: number;
  /** Minimum forge release, primarily useful for prerelease builds. */
  minimumVersion?: string;
};
export type { McpServerConfig, McpStdioServerConfig, McpHttpServerConfig, McpSSEServerConfig } from "./sdk.js";
