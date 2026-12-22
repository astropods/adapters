import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

const MAX_BODY = 32 * 1024 * 1024;
/** The loopback endpoint forge's hooks call, for the root and for every sub-agent. A failure is an HTTP error, which forge reads as a denial of a tool call. */
export class HookServer {
  private server?: Server;
  private readonly token = randomBytes(32).toString("base64url");
  private readonly controllers = new Set<AbortController>();
  constructor(private readonly answer: (request: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>) {}
  /** Starts listening and returns the hook entry for forge's config. */
  async start(): Promise<{ url: string; headers: Record<string, string>; timeoutMs: number }> {
    this.server = createServer((req, res) => {
      const controller = new AbortController();
      this.controllers.add(controller);
      const abort = () => controller.abort(new Error("forge disconnected the hook"));
      res.once("close", abort);
      const send = (status: number, body: unknown) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      void this.handle(req, controller.signal)
        .then(([status, body]) => send(status, body), (error: unknown) => send(500, { reason: error instanceof Error ? error.message : String(error) }))
        .finally(() => { this.controllers.delete(controller); res.off("close", abort); });
    });
    // An approval can take minutes, and Node ends a request that has not finished in five.
    this.server.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("The hook server did not bind a port");
    return { url: `http://127.0.0.1:${address.port}/hooks`, headers: { Authorization: `Bearer ${this.token}` }, timeoutMs: 600_000 };
  }
  async close(): Promise<void> {
    for (const controller of this.controllers) controller.abort(new Error("query closed"));
    const server = this.server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  private async handle(req: IncomingMessage, signal: AbortSignal): Promise<[number, Record<string, unknown>]> {
    if (!bearerMatches(req.headers.authorization, this.token)) return [401, { reason: "invalid hook token" }];
    if (req.method !== "POST" || req.url !== "/hooks") return [404, { reason: "not found" }];
    const body = await readJson(req, MAX_BODY);
    if (!body || typeof body !== "object" || Array.isArray(body)) return [400, { reason: "a hook request must be a JSON object" }];
    return [200, await this.answer(body as Record<string, unknown>, signal)];
  }
}
export function bearerMatches(supplied: string | undefined, token: string): boolean {
  const given = Buffer.from(supplied ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
export async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error(`request body is over ${limit} bytes`);
    chunks.push(chunk as Buffer);
  }
  return size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}
