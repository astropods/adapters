import { randomUUID } from "node:crypto";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { AcpPromptResult, AcpUpdate } from "./acp/types.js";
import type { SDKAssistantMessage, SDKAssistantMessageError, SDKCompactBoundaryMessage, TerminalReason } from "./types/sdk.js";

/** Map forge terminal outcomes to the SDK 0.3.347 result field. */
export function terminalReason(prompt: AcpPromptResult): TerminalReason {
  const supplied = prompt._meta?.forge?.terminal_reason;
  if (isTerminalReason(supplied)) return supplied;
  const status = prompt._meta?.forge?.status;
  if (status === "max_turns" || prompt.stopReason === "max_turn_requests") return "max_turns";
  if (status === "hook_stopped") return "hook_stopped";
  if (status === "budget") return "budget_exhausted";
  if (status === "cancelled" || prompt.stopReason === "cancelled") return "aborted_tools";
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
  const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const code: SDKAssistantMessageError = status === 401 || status === 403 ? "authentication_failed"
    : status === 402 ? "billing_error"
      : status === 404 ? "model_not_found"
        : status === 429 ? "rate_limit"
          : status === 400 ? "invalid_request"
            : status === 529 ? "overloaded"
              : status !== undefined && status >= 500 ? "server_error" : "unknown";
  return { code, message };
}

export function compactBoundary(update: AcpUpdate, sessionId: string): SDKCompactBoundaryMessage | undefined {
  if (update.sessionUpdate !== "compact_boundary") return undefined;
  const meta = update._meta?.forge;
  return {
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: {
      trigger: meta?.trigger ?? "auto",
      pre_tokens: meta?.pre_tokens ?? 0,
      ...(meta?.post_tokens !== undefined ? { post_tokens: meta.post_tokens } : {}),
      ...(meta?.duration_ms !== undefined ? { duration_ms: meta.duration_ms } : {}),
    },
    uuid: randomUUID(),
    session_id: sessionId,
  };
}
