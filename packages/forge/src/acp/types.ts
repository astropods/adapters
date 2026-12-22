export type ForgeMeta = {
  sdk?: number;
  features?: string[];
  messageId?: string;
  model?: string;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  ttft_ms?: number;
  cost?: number | null;
  stop?: string;
  status?: string;
  turns?: number;
  usage?: ForgeUsage;
  tool?: { name: string; input: Record<string, unknown> };
  mcp?: { server: string; tool: string; arguments: Record<string, unknown> };
  reason?: string;
  terminal_reason?: string;
  error?: string;
  trigger?: "manual" | "auto";
  pre_tokens?: number;
  post_tokens?: number;
  duration_ms?: number;
};
export type ForgeUsage = {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cost?: number | null;
  ttft_ms?: number;
};
export type MetaCarrier = { _meta?: { forge?: ForgeMeta } & Record<string, unknown> };
export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | { type: "resource_link"; uri: string; name?: string; mimeType?: string };
export type AcpUpdate = MetaCarrier & {
  sessionUpdate: string;
  content?: AcpContentBlock;
  messageId?: string;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  rawInput?: unknown;
  rawOutput?: { exitCode?: number; output?: string; [key: string]: unknown };
  locations?: unknown[];
  diff?: unknown;
  used?: number;
  size?: number;
  cost?: number | { amount: number; currency: string };
  currentModeId?: string;
};
export type AcpInitializeResult = {
  protocolVersion: number;
  agentInfo?: { name: string; version: string };
  agentCapabilities: MetaCarrier & { loadSession?: boolean; sessionCapabilities?: { resume?: unknown; close?: unknown }; [key: string]: unknown };
  sessionCapabilities?: { resume?: unknown; close?: unknown };
  [key: string]: unknown;
};
export type AcpPromptResult = MetaCarrier & { stopReason: string };
export type AcpPermissionRequest = {
  sessionId: string;
  toolCall: AcpUpdate;
  options: { optionId: string; name: string; kind: string }[];
};
export type AcpSessionParams = {
  cwd: string;
  sessionId?: string;
  mcpServers: never[];
  additionalDirectories?: string[];
  _meta?: { forge?: Record<string, unknown> };
};
