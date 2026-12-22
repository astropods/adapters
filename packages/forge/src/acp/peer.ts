import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { ForgeProcessError, ForgeProtocolError } from "../errors.js";

export type RpcId = string | number;
export type PeerHandlers = {
  request(method: string, params: unknown, id: RpcId): Promise<unknown>;
  notification(method: string, params: unknown): void;
};
type Pending = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  method: string;
};
/** Bidirectional newline-delimited JSON-RPC 2.0, matching `forge acp`. */
export class JsonRpcPeer {
  private readonly pending = new Map<RpcId, Pending>();
  private readonly timers = new Map<RpcId, NodeJS.Timeout>();
  private readonly cancelled = new Set<RpcId>();
  private buffer = "";
  private nextId = 1;
  private closed = false;
  private stderrTail = "";
  private exitError: Error | undefined;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly handlers: PeerHandlers,
    stderr?: (text: string) => void,
  ) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.receive(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-16_384);
      stderr?.(chunk);
    });
    this.exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.closed = true;
        this.exitError = new ForgeProcessError(
          `forge exited${code === null ? ` on ${signal}` : ` with code ${code}`}: ${this.stderrTail.trim()}`,
          code,
          this.stderrTail,
        );
        this.rejectAll(this.exitError);
        resolve({ code, signal });
      });
    });
    child.once("error", (error) => {
      this.closed = true;
      this.rejectAll(error);
    });
  }
  request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed || this.child.stdin.destroyed) return Promise.reject(this.exitError ?? new Error("forge is closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method });
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          this.notify("$/cancel_request", { requestId: id });
          reject(new ForgeProtocolError(`${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();
      }
      const originalResolve = resolve;
      const originalReject = reject;
      if (timer) this.timers.set(id, timer);
      this.pending.set(id, {
        method,
        resolve: (value) => { if (timer) clearTimeout(timer); originalResolve(value as T); },
        reject: (error) => { if (timer) clearTimeout(timer); originalReject(error); },
      });
      this.send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }
  respond(id: RpcId, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }
  respondError(id: RpcId, code: number, message: string): void {
    this.send({ jsonrpc: "2.0", id, error: { code, message } });
  }
  notify(method: string, params?: unknown): void {
    if (!this.closed && !this.child.stdin.destroyed) {
      this.send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
    }
  }
  cancelRequest(id: RpcId): void {
    this.cancelled.add(id);
    this.notify("$/cancel_request", { requestId: id });
  }
  endInput(): void {
    if (!this.child.stdin.destroyed) this.child.stdin.end();
  }
  close(): void {
    this.closed = true;
    this.rejectAll(new Error("forge ACP peer closed"));
  }
  get process(): ChildProcessWithoutNullStreams { return this.child; }
  get stderr(): string { return this.stderrTail; }
  private send(message: unknown): void {
    if (this.closed || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  private receive(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.receiveLine(line);
    }
  }
  private receiveLine(line: string): void {
    let message: any;
    try { message = JSON.parse(line); }
    catch {
      this.rejectAll(new ForgeProtocolError(`Non-JSON output from forge: ${line.slice(0, 500)}`));
      return;
    }
    if (typeof message?.method === "string") {
      if (message.id !== undefined && message.id !== null) this.handleRequest(message);
      else {
        try { this.handlers.notification(message.method, message.params); }
        catch (error) { this.rejectAll(error instanceof Error ? error : new Error(String(error))); }
      }
    } else if (message && message.id !== undefined) this.handleResponse(message);
  }
  private handleResponse(message: any): void {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    const timer = this.timers.get(message.id);
    if (timer) clearTimeout(timer);
    this.timers.delete(message.id);
    if (this.cancelled.delete(message.id)) {
      pending.reject(new ForgeProtocolError(`Request ${pending.method} was cancelled`, -32800));
    } else if (message.error) {
      pending.reject(new ForgeProtocolError(
        message.error.message ?? "forge JSON-RPC error",
        message.error.code,
        message.error.data,
      ));
    } else pending.resolve(message.result);
  }
  private handleRequest(message: any): void {
    const run = async (): Promise<void> => {
      try { this.respond(message.id, await this.handlers.request(message.method, message.params, message.id)); }
      catch (error) {
        const e = error as { code?: number; message?: string };
        this.respondError(message.id, typeof e.code === "number" ? e.code : -32603, e.message ?? String(error));
      }
    };
    void run();
  }
  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
export function requestId(): string {
  return `req_${randomUUID()}`;
}
