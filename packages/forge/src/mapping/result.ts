import type { AcpPromptResult, ForgeUsage } from "../acp/types.js";
import type { ModelUsage, NonNullableUsage, SDKResultMessage } from "../types/sdk.js";
import { randomUUID } from "node:crypto";
import { terminalReason } from "../message-extensions.js";

export function resultSubtype(
  prompt: AcpPromptResult,
  budgetExceeded = false,
): SDKResultMessage["subtype"] {
  if (budgetExceeded) return "error_max_budget_usd";
  const status = prompt._meta?.forge?.status;
  if (status === "max_turns" || prompt.stopReason === "max_turn_requests") return "error_max_turns";
  if (["stuck", "budget", "denied", "approval_pending", "cancelled", "interrupted", "error"].includes(status ?? "") || prompt.stopReason === "cancelled") {
    return "error_during_execution";
  }
  return "success";
}
function stoppedWith(prompt: AcpPromptResult): string {
  const status = prompt._meta?.forge?.status ?? prompt.stopReason;
  return status === "denied" ? "forge ended the turn: too many calls in a row were denied" : `forge stopped with ${status}`;
}
export function emptyUsage(): NonNullableUsage {
  return {
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard",
  } as NonNullableUsage;
}
/** One call's tokens in the API's own field names. */
export function anthropicUsage(usage: ForgeUsage) {
  return {
    input_tokens: usage.input, output_tokens: usage.output, cache_creation_input_tokens: usage.cache_write, cache_read_input_tokens: usage.cache_read,
    server_tool_use: null, service_tier: null,
  };
}
export function usageTotals(usages: Iterable<{ usage: ForgeUsage; model?: string }>): {
  usage: NonNullableUsage;
  modelUsage: Record<string, ModelUsage>;
  cost: number;
} {
  const usage = emptyUsage();
  const modelUsage: Record<string, ModelUsage> = {};
  let cost = 0;
  for (const { usage: u, model = "forge" } of usages) {
    usage.input_tokens += u.input;
    usage.output_tokens += u.output;
    usage.cache_read_input_tokens += u.cache_read;
    usage.cache_creation_input_tokens += u.cache_write;
    cost += u.cost ?? 0;
    const row = modelUsage[model] ?? {
      inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      webSearchRequests: 0, costUSD: 0, contextWindow: 0, maxOutputTokens: 0,
    };
    row.inputTokens += u.input;
    row.outputTokens += u.output;
    row.cacheReadInputTokens += u.cache_read;
    row.cacheCreationInputTokens += u.cache_write;
    row.costUSD += u.cost ?? 0;
    modelUsage[model] = row;
  }
  return { usage, modelUsage, cost };
}
export function buildResult(params: {
  prompt: AcpPromptResult;
  sessionId: string;
  startedAt: number;
  apiMs: number;
  /** This turn's calls. */
  usages: { usage: ForgeUsage; model?: string }[];
  /** Every call since the query started, which the SDK's cost and per-model figures cover. */
  all: { usage: ForgeUsage; model?: string }[];
  text: string;
  denials: { tool_name: string; tool_use_id: string; tool_input: Record<string, unknown> }[];
  budgetExceeded?: boolean;
  structuredOutput?: unknown;
  /** The turn ended well and never gave the answer `outputFormat` asks for. */
  unanswered?: string;
  errors?: string[];
}): SDKResultMessage {
  const ended = resultSubtype(params.prompt, params.budgetExceeded);
  const subtype = ended === "success" && params.unanswered !== undefined ? "error_max_structured_output_retries" : ended;
  const { usage } = usageTotals(params.usages);
  const totals = usageTotals(params.all);
  const base = {
    type: "result" as const,
    duration_ms: Date.now() - params.startedAt,
    duration_api_ms: params.apiMs,
    is_error: subtype !== "success",
    num_turns: params.prompt._meta?.forge?.turns ?? params.usages.length,
    stop_reason: params.prompt._meta?.forge?.status === "refusal" ? "refusal" : params.prompt.stopReason,
    terminal_reason: params.budgetExceeded ? "budget_exhausted" as const : subtype === "error_max_structured_output_retries" ? "structured_output_retry_exhausted" as const : terminalReason(params.prompt),
    total_cost_usd: totals.cost,
    usage,
    modelUsage: totals.modelUsage,
    permission_denials: params.denials,
    uuid: randomUUID(),
    session_id: params.sessionId,
  };
  if (subtype === "success") {
    return {
      ...base,
      subtype,
      result: params.text,
      ...(params.structuredOutput !== undefined ? { structured_output: params.structuredOutput } : {}),
    };
  }
  return {
    ...base,
    subtype,
    errors: params.errors?.length ? params.errors : params.unanswered !== undefined && ended === "success" ? [params.unanswered] : [stoppedWith(params.prompt)],
  };
}
