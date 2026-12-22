import type {
  CanUseTool as ClaudeCanUseTool,
  ModelInfo as ClaudeModelInfo,
  Options as ClaudeOptions,
  PermissionMode as ClaudePermissionMode,
  PermissionResult as ClaudePermissionResult,
  Query as ClaudeQuery,
  SDKMessage as ClaudeSDKMessage,
  SDKResultMessage as ClaudeResultMessage,
  SDKUserMessage as ClaudeUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  CanUseTool,
  ModelInfo,
  Options,
  PermissionMode,
  PermissionResult,
  Query,
  SDKMessage,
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
>;
declare const claudeOptions: SupportedOptions;
declare const forgeOptions: Options;
const optionsA: Options = claudeOptions;
const optionsB: SupportedOptions = forgeOptions;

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
type SupportedClaudeMessage = Extract<ClaudeSDKMessage, { type: "system"; subtype: "init" } | { type: "assistant" } | { type: "user" } | { type: "stream_event" } | { type: "result" }>;
declare const claudeMessage: SupportedClaudeMessage;
declare const forgeMessage: SDKMessage;
const messageA: SDKMessage = claudeMessage;
// SDKMessage is intentionally a narrower emitted union, not the full set of
// Claude control notifications. Every supported emitted variant is assignable.
declare const claudeResult: ClaudeResultMessage;
declare const forgeResult: SDKResultMessage;
const resultA: SDKResultMessage = claudeResult;
const resultB: ClaudeResultMessage = forgeResult;

export const parity = [optionsA, optionsB, callbackA, callbackB, permissionA, permissionB, modeA, modeB, modelA, modelB, userA, userB, messageA, resultA, resultB];
