import type {
  AgentDefinition as ClaudeAgentDefinition,
  CanUseTool as ClaudeCanUseTool,
  EffortLevel as ClaudeEffortLevel,
  HookCallbackMatcher as ClaudeHookCallbackMatcher,
  HookEvent as ClaudeHookEvent,
  ModelInfo as ClaudeModelInfo,
  Options as ClaudeOptions,
  PermissionMode as ClaudePermissionMode,
  PermissionResult as ClaudePermissionResult,
  Query as ClaudeQuery,
  SDKCompactBoundaryMessage as ClaudeSDKCompactBoundaryMessage,
  SdkPluginConfig as ClaudeSdkPluginConfig,
  SessionStartHookInput as ClaudeSessionStartHookInput,
  Settings as ClaudeSettings,
  SDKMessage as ClaudeSDKMessage,
  SDKResultMessage as ClaudeResultMessage,
  SDKUserMessage as ClaudeUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentDefinition,
  CanUseTool,
  EffortLevel,
  HookCallbackMatcher,
  HookEvent,
  ModelInfo,
  Options,
  PermissionMode,
  PermissionResult,
  Query,
  SDKCompactBoundaryMessage,
  SDKMessage,
  SdkPluginConfig,
  SessionStartHookInput,
  Settings,
  SDKResultMessage,
  SDKUserMessage,
} from "../../src/index.js";

// These assertions are deliberately limited to the supported surface. The
// complete Claude SDK has control APIs for features forge intentionally lacks.
type SupportedOptions = Pick<ClaudeOptions,
  | "abortController" | "additionalDirectories" | "allowedTools" | "canUseTool"
  | "continue" | "cwd" | "disallowedTools" | "env" | "hooks"
  | "includePartialMessages" | "thinking" | "effort" | "maxThinkingTokens"
  | "maxTurns" | "maxBudgetUsd" | "mcpServers" | "model" | "outputFormat"
  | "permissionMode" | "allowDangerouslySkipPermissions" | "resume"
  | "settingSources" | "stderr" | "systemPrompt" | "persistSession"
  | "tools" | "toolAliases" | "sessionId" | "forkSession" | "agents"
  | "plugins" | "skills" | "settings" | "permissionPrompts" | "fallbackModel"
>;
declare const claudeOptions: SupportedOptions;
declare const forgeOptions: Options;
const optionsA: Options = claudeOptions;
// Hook callbacks intentionally remain backward-compatible with synchronous void returns.
const optionsB: Omit<SupportedOptions, "hooks"> = forgeOptions;

declare const claudeCallback: ClaudeCanUseTool;
declare const forgeCallback: CanUseTool;
const callbackA: CanUseTool = claudeCallback;
const callbackB: ClaudeCanUseTool = forgeCallback;
declare const claudePermission: ClaudePermissionResult;
declare const forgePermission: PermissionResult;
const permissionA: PermissionResult = claudePermission;
const permissionB: ClaudePermissionResult = forgePermission;
declare const claudeMode: ClaudePermissionMode;
declare const forgeMode: PermissionMode;
const modeA: PermissionMode = claudeMode;
const modeB: ClaudePermissionMode = forgeMode;
declare const claudeModel: ClaudeModelInfo;
declare const forgeModel: ModelInfo;
const modelA: ModelInfo = claudeModel;
const modelB: ClaudeModelInfo = forgeModel;
declare const claudeUser: ClaudeUserMessage;
declare const forgeUser: SDKUserMessage;
const userA: SDKUserMessage = claudeUser;
const userB: ClaudeUserMessage = forgeUser;
type SupportedClaudeMessage = Extract<ClaudeSDKMessage, { type: "system"; subtype: "init" | "compact_boundary" } | { type: "assistant" } | { type: "user" } | { type: "stream_event" } | { type: "result" }>;
declare const claudeMessage: SupportedClaudeMessage;
declare const forgeMessage: SDKMessage;
const messageA: SDKMessage = claudeMessage;
// SDKMessage is intentionally a narrower emitted union, not the full set of
// Claude control notifications. Every supported emitted variant is assignable.
declare const claudeResult: ClaudeResultMessage;
declare const forgeResult: SDKResultMessage;
const resultA: SDKResultMessage = claudeResult;
const resultB: ClaudeResultMessage = forgeResult;

declare const claudeCompact: ClaudeSDKCompactBoundaryMessage;
declare const forgeCompact: SDKCompactBoundaryMessage;
const compactA: SDKCompactBoundaryMessage = claudeCompact;
const compactB: ClaudeSDKCompactBoundaryMessage = forgeCompact;
declare const claudeAgent: ClaudeAgentDefinition;
declare const forgeAgent: AgentDefinition;
const agentA: AgentDefinition = claudeAgent;
const agentB: ClaudeAgentDefinition = forgeAgent;
declare const claudePlugin: ClaudeSdkPluginConfig;
declare const forgePlugin: SdkPluginConfig;
const pluginA: SdkPluginConfig = claudePlugin;
const pluginB: ClaudeSdkPluginConfig = forgePlugin;
declare const claudeSettings: ClaudeSettings;
declare const forgeSettings: Settings;
const settingsA: Settings = claudeSettings;
const settingsB: ClaudeSettings = forgeSettings;
declare const claudeHookMatcher: ClaudeHookCallbackMatcher;
declare const forgeHookMatcher: HookCallbackMatcher;
const matcherA: HookCallbackMatcher = claudeHookMatcher;
// forge accepts legacy sync hooks as well as SDK 0.3.347 Promise-returning hooks.
declare const claudeHookEvent: ClaudeHookEvent;
declare const forgeHookEvent: HookEvent;
const hookEventA: HookEvent = claudeHookEvent;
const hookEventB: ClaudeHookEvent = forgeHookEvent;
declare const claudeEffort: ClaudeEffortLevel;
declare const forgeEffort: EffortLevel;
const effortA: EffortLevel = claudeEffort;
const effortB: ClaudeEffortLevel = forgeEffort;
declare const claudeSessionStart: ClaudeSessionStartHookInput;
declare const forgeSessionStart: SessionStartHookInput;
const sessionStartA: SessionStartHookInput = claudeSessionStart;
const sessionStartB: ClaudeSessionStartHookInput = forgeSessionStart;

export const parity = [optionsA, optionsB, callbackA, callbackB, permissionA, permissionB, modeA, modeB, modelA, modelB, userA, userB, messageA, resultA, resultB, compactA, compactB, agentA, agentB, pluginA, pluginB, settingsA, settingsB, matcherA, hookEventA, hookEventB, effortA, effortB, sessionStartA, sessionStartB];
