import type { Server } from "bun";
export interface CollectorRequest { url: string; method: string; headers: Record<string, string>; body: Uint8Array }
export class FakeCollector {
  private server: Server | null = null;
  readonly requests: CollectorRequest[] = [];
  start(): { url: string } {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
      this.requests.push({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers.entries()), body: new Uint8Array(await req.arrayBuffer()) });
      return new Response(null, { status: 200 });
    } });
    return { url: `http://127.0.0.1:${this.server.port}` };
  }
  stop(): void { this.server?.stop(true); this.server = null; }
}
