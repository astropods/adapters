import { randomUUID } from "node:crypto";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { AcpPromptResult } from "./acp/types.js";
import type { SDKAssistantMessage, SDKAssistantMessageError, SDKCompactBoundaryMessage, TerminalReason } from "./types/sdk.js";

/** Map forge terminal outcomes to the SDK 0.3.347 result field. */
export function terminalReason(prompt: AcpPromptResult): TerminalReason {
  const supplied = prompt._meta?.forge?.terminal_reason;
  if (isTerminalReason(supplied)) return supplied;
  const status = prompt._meta?.forge?.status;
  if (status === "max_turns" || prompt.stopReason === "max_turn_requests") return "max_turns";
  if (status === "hook_stopped") return "hook_stopped";
  if (status === "budget") return "budget_exhausted";
  if (status === "cancelled" || status === "denied" || prompt.stopReason === "cancelled") return "aborted_tools";
  if (status === "error") return "api_error";
  if (status === "approval_pending") return "turn_setup_failed";
  return "completed";
}
const TERMINAL_REASONS = new Set<TerminalReason>(["blocking_limit", "rapid_refill_breaker", "prompt_too_long", "image_error", "model_error", "api_error", "malformed_tool_use_exhausted", "aborted_streaming", "aborted_tools", "stop_hook_prevented", "hook_stopped", "tool_deferred", "max_turns", "background_requested", "completed", "budget_exhausted", "five_hour_line_reached", "structured_output_retry_exhausted", "tool_deferred_unavailable", "turn_setup_failed"]);
function isTerminalReason(value: unknown): value is TerminalReason {
  return typeof value === "string" && TERMINAL_REASONS.has(value as TerminalReason);
}

/** An API failure is an assistant message, not merely a process-level exception. */
export function assistantError(
  sessionId: string,
  error: unknown,
  messageId = `forge_error_${randomUUID()}`,
): SDKAssistantMessage {
  const classified = classifyModelError(error);
  const message: BetaMessage = {
    id: messageId,
    type: "message",
    role: "assistant",
    model: "auto",
    content: [{ type: "text", text: classified.message, citations: null }],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0, server_tool_use: null, service_tier: null,
    },
  } as BetaMessage;
  return { type: "assistant", message, error: classified.code, parent_tool_use_id: null, uuid: randomUUID(), session_id: sessionId };
}
export function classifyModelError(error: unknown): { code: SDKAssistantMessageError; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  // Forge reports a failed call as text, which starts with the status its provider answered.
  const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : Number(/(?:^|[\s:(])([45]\d\d)(?=[\s:)]|$)/.exec(message)?.[1] ?? NaN) || undefined;
  const code: SDKAssistantMessageError = status === 401 || status === 403 ? "authentication_failed"
    : status === 402 ? "billing_error"
      : status === 404 ? "model_not_found"
        : status === 429 ? "rate_limit"
          : status === 400 ? "invalid_request"
            : status === 529 || /overloaded/i.test(message) ? "overloaded"
              : (status !== undefined && status >= 500) || /connection error|fetch failed|ECONNRESET|ETIMEDOUT|timed out/i.test(message) ? "server_error" : "unknown";
  return { code, message };
}

export function compactBoundary(sessionId: string, compact_metadata: SDKCompactBoundaryMessage["compact_metadata"]): SDKCompactBoundaryMessage {
  return { type: "system", subtype: "compact_boundary", compact_metadata, uuid: randomUUID(), session_id: sessionId };
}
