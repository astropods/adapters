import { query } from "../query.js";
import type { Query, SDKMessage, SDKUserMessage } from "../types/sdk.js";
import type { Options } from "../types/options.js";
import type { ConversationStore } from "./conversation-store.js";
import type { ForgeAdapterConfiguration } from "./forge-adapter.js";

/** How long a cancelled turn may take to end before its process is given up. */
const CANCEL_MS = 15_000;
/** A conversation's forge process, kept between its turns. */
class WarmForgeSession {
  private readonly query: Query;
  private readonly input = new TurnChannel();
  processInitCount = 0;
  /** Set once this process can take no more turns. */
  ended = false;
  constructor(options: Options, private readonly onSession: (sessionId: string) => Promise<void>) {
    this.query = query({ prompt: this.input, options });
  }
  async run(message: SDKUserMessage, onMessage: (message: SDKMessage) => void, signal?: AbortSignal): Promise<SDKMessage> {
    if (signal?.aborted) throw aborted();
    this.input.push(message);
    const turn = this.readTurn((update) => { if (!signal?.aborted) onMessage(update); });
    if (!signal) return turn;
    let cancel!: () => void;
    let asking: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      cancel = () => {
        const since = Date.now();
        // Asked until it ends: a cancel can come while forge is still starting, with no turn to end yet.
        asking = setInterval(() => {
          void this.query.interrupt();
          if (Date.now() - since < CANCEL_MS) return;
          this.ended = true;
          reject(aborted());
        }, 50);
      };
    });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      // The cancelled turn is read to its end, so the next one starts at its own first message.
      const result = await Promise.race([turn, late]);
      if (signal.aborted) throw aborted();
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
      clearInterval(asking);
      turn.catch(() => {});
    }
  }
  async close(): Promise<void> {
    this.ended = true;
    this.input.close();
    await this.query.return();
  }
  private async readTurn(onMessage: (message: SDKMessage) => void): Promise<SDKMessage> {
    try {
      for (;;) {
        const { value, done } = await this.query.next();
        if (done || !value) throw new Error("The forge conversation ended before its result");
        if (value.type === "system" && value.subtype === "init") {
          this.processInitCount++;
          await this.onSession(value.session_id);
        }
        onMessage(value);
        if (value.type === "result") return value;
      }
    } catch (error) {
      this.ended = true;
      throw error;
    }
  }
}
function aborted(): Error { return Object.assign(new Error("The conversation was aborted"), { name: "AbortError" }); }
class TurnChannel implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private wake?: () => void;
  private closed = false;
  push(message: SDKUserMessage): void { this.queue.push(message); this.wake?.(); }
  close(): void { this.closed = true; this.wake?.(); }
  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    while (!this.closed) {
      const next = this.queue.shift();
      if (next) yield next;
      else await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
}
type Entry = { session: WarmForgeSession; idle?: NodeJS.Timeout; active: number };
export class SessionPool {
  private readonly entries = new Map<string, Entry>();
  private closed = false;
  private readonly locks = new Map<string, Promise<void>>();
  constructor(
    private readonly options: NonNullable<ForgeAdapterConfiguration["options"]>,
    private readonly store: ConversationStore,
    private readonly sessionDir: string,
    private readonly idleTtlMs = 300_000,
    private readonly maxProcesses = 8,
  ) {
    if (!Number.isInteger(maxProcesses) || maxProcesses < 1) throw new Error("maxProcesses must be at least 1");
  }
  async run(conversationId: string, message: SDKUserMessage, onMessage: (message: SDKMessage) => void, signal?: AbortSignal): Promise<SDKMessage> {
    if (this.closed) throw new Error("forge session pool is closed");
    return this.serialize(conversationId, async () => {
      const entry = await this.acquire(conversationId);
      entry.active++;
      try { return await entry.session.run(message, onMessage, signal); }
      finally {
        entry.active--;
        // Its transcript is kept, so the next message starts a new process that resumes it.
        if (entry.session.ended && this.entries.get(conversationId) === entry) {
          this.entries.delete(conversationId);
          await entry.session.close().catch(() => {});
        }
        this.armIdle(conversationId, entry);
        await this.evictIfNeeded(conversationId);
      }
    });
  }
  async closeAll(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    // Cancel active sessions before waiting on their per-conversation locks;
    // otherwise closeAll() and an in-flight turn wait on each other forever.
    await Promise.allSettled(entries.map((entry) => { clearTimeout(entry.idle); return entry.session.close(); }));
    await Promise.allSettled([...this.locks.values()]);
  }
  private async serialize<T>(conversationId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(conversationId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    this.locks.set(conversationId, tail);
    await previous;
    try { return await action(); }
    finally {
      release();
      if (this.locks.get(conversationId) === tail) this.locks.delete(conversationId);
    }
  }
  private async acquire(conversationId: string): Promise<Entry> {
    if (this.closed) throw new Error("forge session pool is closed");
    const existing = this.entries.get(conversationId);
    if (existing) {
      clearTimeout(existing.idle);
      this.entries.delete(conversationId);
      this.entries.set(conversationId, existing);
      return existing;
    }
    while (this.entries.size >= this.maxProcesses && ![...this.entries.values()].some((entry) => entry.active === 0)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      if (this.closed) throw new Error("forge session pool is closed");
    }
    const record = await this.store.get(conversationId);
    const options: Options = {
      ...this.options,
      ...(record ? { resume: record.sessionId } : {}),
      forge: { ...this.options.forge, sessionDir: this.sessionDir },
    };
    const session = new WarmForgeSession(options, (sessionId) => this.store.set(conversationId, { sessionId }));
    const entry: Entry = { session, active: 0, idle: undefined };
    this.entries.set(conversationId, entry);
    await this.evictIfNeeded(conversationId);
    return entry;
  }
  warmInitCount(conversationId: string): number {
    return this.entries.get(conversationId)?.session.processInitCount ?? 0;
  }
  private armIdle(conversationId: string, entry: Entry): void {
    if (this.entries.get(conversationId) !== entry || entry.active > 0) return;
    clearTimeout(entry.idle);
    entry.idle = setTimeout(() => {
      this.entries.delete(conversationId);
      void entry.session.close();
    }, this.idleTtlMs);
    entry.idle.unref();
  }
  private async evictIfNeeded(protectedId: string): Promise<void> {
    while (this.entries.size > this.maxProcesses) {
      const oldest = [...this.entries.entries()].find(([id, entry]) => id !== protectedId && entry.active === 0);
      if (!oldest) return;
      const [id, entry] = oldest;
      this.entries.delete(id);
      clearTimeout(entry.idle);
      await entry.session.close();
    }
  }
}
