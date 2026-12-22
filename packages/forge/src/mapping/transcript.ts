import { open } from "node:fs/promises";
import type { ForgeUsage } from "../acp/types.js";

/** One line of a forge transcript. */
export type ForgeEvent = { type: string; ts?: string; seq?: number; session_id?: string; payload?: any };
/** Reads what a transcript gained since the last read. Only whole lines are taken, so a line still being written is read next time. */
export class EventTail {
  private reading: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string, private offset = 0) {}
  read(): Promise<ForgeEvent[]> {
    const next = this.reading.then(() => this.take());
    this.reading = next.catch(() => {});
    return next;
  }
  private async take(): Promise<ForgeEvent[]> {
    let handle;
    try { handle = await open(this.path, "r"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const { size } = await handle.stat();
      if (size <= this.offset) return [];
      const buffer = Buffer.alloc(size - this.offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.offset);
      const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
      const start = this.offset;
      this.offset += end;
      return buffer.toString("utf8", 0, end).split("\n").filter(Boolean).map((line) => {
        try { return JSON.parse(line) as ForgeEvent; }
        catch { throw new Error(`Unreadable line in forge transcript ${this.path} after byte ${start}`); }
      });
    } finally { await handle.close(); }
  }
}
/** The first line, which names a session's parent. Undefined while it is still being written. */
export async function firstEvent(path: string): Promise<ForgeEvent | undefined> {
  const handle = await open(path, "r");
  try {
    const chunks: Buffer[] = [];
    let position = 0;
    for (;;) {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) return undefined;
      position += bytesRead;
      const newline = buffer.subarray(0, bytesRead).indexOf(10);
      chunks.push(buffer.subarray(0, newline < 0 ? bytesRead : newline));
      if (newline >= 0) return JSON.parse(Buffer.concat(chunks).toString("utf8")) as ForgeEvent;
    }
  } finally { await handle.close(); }
}
/** Model calls forge makes beside the conversation. They cost money and are no part of what the assistant said. */
const SIDE_CALLS = new Set(["rules_judge", "session_name", "approval_summary"]);
export type ModelCall = { id: string; model: string; usage: ForgeUsage };
export function sideCall(event: ForgeEvent): ModelCall | undefined {
  return SIDE_CALLS.has(event.type) && event.payload?.usage ? modelCall(event) : undefined;
}
export function modelCall(event: ForgeEvent): ModelCall {
  const { payload = {} } = event;
  const model = String(payload.model ?? "forge");
  const raw = payload.usage ?? {};
  return {
    id: String(payload.id ?? `forge_${event.session_id ?? ""}_${event.seq ?? 0}`), model,
    usage: {
      input: count(raw.input), output: count(raw.output), cache_read: count(raw.cache_read), cache_write: count(raw.cache_write),
      cost: typeof payload.cost === "number" ? payload.cost : listPrice(model, raw), ttft_ms: count(raw.ttft_ms),
    },
  };
}
/** Dollars at list price for the two models forge serves. A transcript records tokens and no price. */
function listPrice(model: string, usage: Record<string, unknown>): number {
  const rate = model.includes("glm-5.3") ? { input: 1.68, output: 5.28, cache: 0.312 } : model.includes("kimi-k3") ? { input: 4, output: 20, cache: 0.2 } : undefined;
  if (!rate) return 0;
  return ((count(usage.input) + count(usage.cache_write)) * rate.input + count(usage.output) * rate.output + count(usage.cache_read) * rate.cache) / 1_000_000;
}
function count(value: unknown): number { return typeof value === "number" && Number.isFinite(value) ? value : 0; }
