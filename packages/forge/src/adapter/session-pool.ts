import { query } from "../query.js";
import type { Query, SDKMessage, SDKUserMessage } from "../types/sdk.js";
import type { Options } from "../types/options.js";
import type { ConversationStore } from "./conversation-store.js";
import type { ForgeAdapterConfiguration } from "./forge-adapter.js";

export type WarmSession = {
  run(conversationId: string, message: SDKUserMessage, onMessage: (message: SDKMessage) => void, model?: string, signal?: AbortSignal): Promise<SDKMessage>;
  close(): Promise<void>;
};
class WarmForgeSession implements WarmSession {
  private readonly query: Query;
  private readonly messages: SDKMessage[] = [];
  get processInitCount(): number { return this.messages.filter((message) => message.type === "system" && message.subtype === "init").length; }
  private readonly waiting = new Set<() => void>();
  private failure?: Error;
  private ended = false;
  private readonly channel: TurnChannel;
  constructor(options: Options, _sessionId: string | undefined, private readonly onSession: (sessionId: string, model?: string) => Promise<void>) {
    this.channel = new TurnChannel();
    this.query = query({ prompt: this.channel.iterable(), options: { ...options, _forgeInputChannel: this.channel } });
    void this.consume();
  }
  async run(_conversationId: string, message: SDKUserMessage, onMessage: (message: SDKMessage) => void, model?: string, signal?: AbortSignal): Promise<SDKMessage> {
    if (this.failure) throw this.failure;
    if (this.ended) throw new Error("forge conversation is closed");
    while (!this.messages.some((item) => item.type === "system" && item.subtype === "init")) {
      if (this.failure) throw this.failure;
      if (this.ended) throw new Error("forge conversation ended during initialization");
      await new Promise<void>((resolve) => this.waiting.add(resolve));
    }
    let cursor = this.messages.length;
    if (model) await this.query.setModel(model);
    const abort = () => { void this.query.interrupt(); };
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      this.channel.beginTurn(message);
      return await this.waitForResult(cursor, onMessage, signal);
    } finally { signal?.removeEventListener("abort", abort); }
  }
  async close(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.channel.close();
    this.query.close();
    await this.query.return().catch(() => {});
    this.wake();
  }
  private async waitForResult(cursor: number, onMessage: (message: SDKMessage) => void, signal?: AbortSignal): Promise<SDKMessage> {
    for (;;) {
      const unseen = this.messages.slice(cursor);
      cursor = this.messages.length;
      for (const item of unseen) {
        onMessage(item);
        if (item.type === "result") return item;
      }
      if (signal?.aborted) throw Object.assign(new Error("The conversation was aborted"), { name: "AbortError" });
      if (this.failure) throw this.failure;
      if (this.ended) throw new Error("forge conversation ended before a result");
      await Promise.race([
        new Promise<void>((resolve) => this.waiting.add(resolve)),
        signal ? new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("The conversation was aborted"), { name: "AbortError" })), { once: true })) : new Promise<never>(() => {}),
      ]);
    }
  }
  private async consume(): Promise<void> {
    try {
      for await (const message of this.query) {
        this.messages.push(message);
        if (message.type === "system" && message.subtype === "init") await this.onSession(message.session_id);
        this.wake();
      }
      this.ended = true;
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      this.ended = true;
    } finally { this.wake(); }
  }
  private wake(): void { for (const resolve of this.waiting) resolve(); this.waiting.clear(); }
}
class TurnChannel {
  private readonly queue: SDKUserMessage[] = [];
  private readonly waiting = new Set<() => void>();
  ended = false;
  beginTurn(message: SDKUserMessage): void { this.queue.push(message); this.wake(); }
  close(): void { this.ended = true; this.wake(); }
  iterable(): AsyncGenerator<SDKUserMessage, void> { return this.generator(); }
  next(): Promise<IteratorResult<SDKUserMessage, void>> { return this.nextTurn(); }
  private async *generator(): AsyncGenerator<SDKUserMessage, void> {
    for (;;) {
      const next = await this.nextTurn();
      if (next.done) return;
      yield next.value;
    }
  }
  private async nextTurn(): Promise<IteratorResult<SDKUserMessage, void>> {
    while (!this.queue.length) {
      if (this.ended) return { done: true, value: undefined };
      await new Promise<void>((resolve) => this.waiting.add(resolve));
    }
    return { done: false, value: this.queue.shift()! };
  }
  private wake(): void { for (const resolve of this.waiting) resolve(); this.waiting.clear(); }
}
type Entry = { session: WarmSession; idle?: NodeJS.Timeout; active: number };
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
  async run(conversationId: string, message: SDKUserMessage, onMessage: (message: SDKMessage) => void, model?: string, signal?: AbortSignal): Promise<SDKMessage> {
    if (this.closed) throw new Error("forge session pool is closed");
    return this.serialize(conversationId, async () => {
      const entry = await this.acquire(conversationId);
      entry.active++;
      try { return await entry.session.run(conversationId, message, onMessage, model, signal); }
      finally {
        entry.active--;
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
    const session = new WarmForgeSession({ ...options, ...(record?.model ? { model: record.model } : {}) }, record?.sessionId, async (sessionId, model) => {
      await this.store.set(conversationId, { sessionId, model });
    });
    const entry: Entry = { session, active: 0, idle: undefined };
    this.entries.set(conversationId, entry);
    await this.evictIfNeeded(conversationId);
    return entry;
  }
  warmInitCount(conversationId: string): number {
    const entry = this.entries.get(conversationId);
    return entry?.session instanceof WarmForgeSession ? entry.session.processInitCount : 0;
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
