import type { BetaRawMessageStreamEvent } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { SDKAssistantMessage } from "../types/sdk.js";

export function messageStart(message: SDKAssistantMessage["message"]): BetaRawMessageStreamEvent {
  return { type: "message_start", message } as BetaRawMessageStreamEvent;
}
export function contentBlockStart(index: number, block: unknown): BetaRawMessageStreamEvent {
  return { type: "content_block_start", index, content_block: block } as BetaRawMessageStreamEvent;
}
export function contentBlockDelta(index: number, delta: unknown): BetaRawMessageStreamEvent {
  return { type: "content_block_delta", index, delta } as BetaRawMessageStreamEvent;
}
export function contentBlockStop(index: number): BetaRawMessageStreamEvent {
  return { type: "content_block_stop", index } as BetaRawMessageStreamEvent;
}
export function messageDelta(stopReason: string | null, usage: unknown): BetaRawMessageStreamEvent {
  return {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage,
  } as BetaRawMessageStreamEvent;
}
export const MESSAGE_STOP = { type: "message_stop" } as BetaRawMessageStreamEvent;
