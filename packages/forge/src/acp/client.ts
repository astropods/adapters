import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolveForgeBinary } from "../binary.js";
import { ForgeVersionError } from "../errors.js";
import type { QueryEnvironment } from "../environment.js";
import type { NormalizedOptions } from "../options.js";
import { permissionRules, systemPromptMeta } from "../options.js";
import { JsonRpcPeer } from "./peer.js";
import type {
  AcpContentBlock,
  AcpInitializeResult,
  AcpPermissionRequest,
  AcpPromptResult,
  AcpSessionParams,
  AcpUpdate,
} from "./types.js";
import type { PermissionMode } from "../types/sdk.js";

const MINIMUM_RELEASE = "2.7.0";
export type AcpClientHandlers = {
  update(update: AcpUpdate): void;
  permission(request: AcpPermissionRequest): Promise<unknown>;
};
export class ForgeAcpClient {
  readonly peer: JsonRpcPeer;
  private child: ChildProcessWithoutNullStreams;
  private initialization?: AcpInitializeResult;
  private _sessionId?: string;
  private closed = false;
  private shutdownPromise?: Promise<void>;
  constructor(
    private readonly options: NormalizedOptions,
    private readonly environment: QueryEnvironment,
    private readonly handlers: AcpClientHandlers,
  ) {
    const binary = resolveForgeBinary(options);
    const command = binary.endsWith(".js") ? process.execPath : binary;
    const args = binary.endsWith(".js") ? [binary, "acp"] : ["acp"];
    this.child = spawn(command, args, {
      cwd: options.cwd,
      env: environment.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.peer = new JsonRpcPeer(childOrThrow(this.child), {
      request: (method, params) => this.onRequest(method, params),
      notification: (method, params) => this.onNotification(method, params),
    }, options.stderr);
    registerProcess(this);
  }
  get sessionId(): string | undefined { return this._sessionId; }
  get process(): ChildProcessWithoutNullStreams { return this.child; }
  get initializeResult(): AcpInitializeResult | undefined { return this.initialization; }
  async initialize(): Promise<AcpInitializeResult> {
    this.initialization = await this.peer.request<AcpInitializeResult>("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "astropods-adapter-forge", version: "0.1.0" },
    }, this.options.forge.startupTimeoutMs ?? 30_000);
    const feature = this.initialization.agentCapabilities?._meta?.forge;
    const required = ["session-meta", "usage", "tool-identity", "permission-reason", "mcp-metadata", "resume-close", "modes", "config-options"];
    const factoryFeatures = ["tool-aliases", "http-hooks", "fork", "agents", "approval-rules"];
    if (feature?.sdk !== 1 || [...required, ...factoryFeatures].some((name) => !feature.features?.includes(name))) {
      throw new ForgeVersionError(
        `This adapter requires forge ${this.options.forge.minimumVersion ?? MINIMUM_RELEASE} or later ` +
          "with ACP SDK support. The installed forge did not advertise agentCapabilities._meta.forge.sdk = 1.",
      );
    }
    return this.initialization;
  }
  async newSession(sessionId?: string, forkFrom?: string): Promise<string> {
    const result = await this.peer.request<{ sessionId: string }>("session/new", this.sessionParams(undefined, sessionId, forkFrom));
    this._sessionId = result.sessionId;
    if (sessionId && result.sessionId !== sessionId) throw new Error(`forge did not honor requested sessionId ${sessionId}; it returned ${result.sessionId}`);
    return result.sessionId;
  }
  async resumeSession(sessionId: string): Promise<void> {
    await this.peer.request("session/resume", this.sessionParams(sessionId));
    this._sessionId = sessionId;
  }
  prompt(prompt: AcpContentBlock[]): Promise<AcpPromptResult> {
    if (!this._sessionId) return Promise.reject(new Error("No forge session; create or resume one first"));
    return this.peer.request<AcpPromptResult>("session/prompt", { sessionId: this._sessionId, prompt });
  }
  interrupt(): void {
    if (this._sessionId) this.peer.notify("session/cancel", { sessionId: this._sessionId });
  }
  async setMode(mode: PermissionMode): Promise<void> {
    const forgeMode = { default: "strict", acceptEdits: "strict", bypassPermissions: "yolo", plan: "plan", dontAsk: "strict", auto: "safe-yolo" }[mode];
    await this.peer.request("session/set_mode", { sessionId: this.requiredSession(), modeId: forgeMode });
  }
  async setModel(model: string): Promise<void> {
    if (model === this.options.model) return;
    throw Object.assign(new Error("forge chooses the model at session start; changing it mid-session is not supported"), { code: -32602 });
  }
  async setEffort(value: string): Promise<void> {
    await this.peer.request("session/set_config_option", {
      sessionId: this.requiredSession(), configId: "effort", value,
    });
  }
  async closeSession(): Promise<void> {
    if (!this._sessionId) return;
    try { await this.peer.request("session/close", { sessionId: this._sessionId }, 2_000); }
    catch { this.interrupt(); }
  }
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = (async () => {
      this.interrupt();
      await this.closeSession();
      this.peer.endInput();
      this.closed = true;
    })();
    return this.shutdownPromise;
  }
  close(): void { void this.shutdown(); }
  private requiredSession(): string {
    if (!this._sessionId) throw new Error("No forge session");
    return this._sessionId;
  }
  private sessionParams(sessionId?: string, newSessionId?: string, forkFrom?: string): AcpSessionParams {
    const systemPrompt = systemPromptMeta(this.options);
    const forge: Record<string, unknown> = {
      ...(systemPrompt ? { systemPrompt } : {}),
      permissionRules: permissionRules(this.options),
      ...(newSessionId ? { sessionId: newSessionId } : {}),
      ...(forkFrom ? { forkFrom } : {}),
    };
    return {
      cwd: this.options.cwd,
      ...(sessionId ? { sessionId } : {}),
      mcpServers: [],
      ...(this.options.additionalDirectories ? { additionalDirectories: this.options.additionalDirectories } : {}),
      ...(Object.keys(forge).length ? { _meta: { forge } } : {}),
    };
  }
  private async onRequest(method: string, params: unknown): Promise<unknown> {
    if (method === "session/request_permission") return this.handlers.permission(params as AcpPermissionRequest);
    throw Object.assign(new Error(`Unsupported forge client request: ${method}`), { code: -32601 });
  }
  private onNotification(method: string, params: unknown): void {
    if (method === "session/update") this.handlers.update((params as { update: AcpUpdate }).update);
  }
}
function childOrThrow(child: ReturnType<typeof spawn>): ChildProcessWithoutNullStreams {
  if (!child.stdin || !child.stdout || !child.stderr) throw new Error("Could not open forge ACP pipes");
  return child as ChildProcessWithoutNullStreams;
}
const LIVE = new Set<ForgeAcpClient>();
let cleanupInstalled = false;
function registerProcess(client: ForgeAcpClient): void {
  LIVE.add(client);
  client.peer.exited.finally(() => LIVE.delete(client)).catch(() => {});
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  const cleanup = () => {
    for (const live of LIVE) terminate(live.process, "SIGKILL");
  };
  process.once("exit", cleanup);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, cleanup);
}
function terminate(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* already gone */ }
}
export { terminate };
