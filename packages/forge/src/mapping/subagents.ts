import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { SDKMessage } from "../types/sdk.js";

const TAIL_BYTES = 64 * 1024;
/** A bounded projection of child sessions whose lineage points at this Agent call. */
export async function readSubagentMessages(
  sessionDir: string,
  parentSession: string,
  parentCall: string,
  afterSeq = 0,
  consumeMcpResult?: (sessionId: string, callId: string) => unknown,
): Promise<{ messages: SDKMessage[]; lastSeq: number }> {
  let names: string[];
  try { names = await readdir(sessionDir); } catch { return { messages: [], lastSeq: afterSeq }; }
  const messages: SDKMessage[] = [];
  let lastSeq = afterSeq;
  for (const name of names.filter((name) => name.endsWith(".jsonl"))) {
    const path = join(sessionDir, name);
    let first: any;
    try { first = await readFirst(path); } catch { continue; }
    if (first?.type !== "session_start") continue;
    const start = first.payload;
    const events = await readTail(path);
    if (start?.parent_session !== parentSession || start?.parent_call !== parentCall) continue;
    const sessionId = name.slice(0, -6);
    for (const event of events) {
      if ((event.seq ?? 0) <= afterSeq) continue;
      lastSeq = Math.max(lastSeq, event.seq ?? 0);
      if (event.type === "model_msg") {
        for (const part of event.payload?.parts ?? event.payload?.content ?? []) {
          if (part.type !== "text" && part.type !== "thinking" && part.type !== "tool_use") continue;
          messages.push({
            type: "assistant",
            message: {
              id: String(event.payload?.id ?? randomUUID()),
              type: "message", role: "assistant", model: event.payload?.model ?? "forge",
              content: [part], stop_reason: null, stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
            } as any,
            parent_tool_use_id: parentCall,
            uuid: randomUUID(), session_id: sessionId,
          });
        }
      } else if (event.type === "tool_result") {
        const mcp = event.payload?.mcp ?? event.payload?.input?.mcp;
        const result = consumeMcpResult?.(sessionId, String(event.payload?.call_id ?? ""));
        messages.push({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: String(event.payload?.call_id ?? ""), content: result && typeof result === "object" && "content" in result ? (result as any).content : String(event.payload?.output ?? ""), is_error: Number(event.payload?.exit_code ?? 0) !== 0 }] },
          parent_tool_use_id: parentCall,
          isSynthetic: true,
          tool_use_result: result ?? event.payload?.output,
          uuid: randomUUID(), session_id: sessionId,
        });
      }
    }
  }
  return { messages, lastSeq };
}
async function readFirst(path: string): Promise<any> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(65_536);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return JSON.parse(buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0]);
  } finally { await handle.close(); }
}
async function readTail(path: string): Promise<any[]> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const info = await stat(path);
    const size = Math.min(info.size, TAIL_BYTES);
    const start = info.size - size;
    handle = await open(path, "r");
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, start);
    const text = buffer.toString("utf8");
    const lines = text.split("\n").filter(Boolean);
    if (start > 0) lines.shift();
    return lines.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  } catch { return []; }
  finally { await handle?.close(); }
}
