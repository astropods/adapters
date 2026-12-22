import { createServer, type Server } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { QueryEnvironment } from "./environment.js";
import type { NormalizedOptions } from "./options.js";
import { HookDispatcher, contexts, denialDecision, preToolDecision, stopDecision, updatedToolOutput } from "./hooks.js";
import type { HookInput, HookJSONOutput } from "./types/sdk.js";

/** One loopback endpoint shared by forge's root and every spawned child. */
export class FactoryHookServer {
  private server?: Server;
  private readonly token = randomBytes(32).toString("base64url");
  private readonly controllers = new Set<AbortController>();
  constructor(
    private readonly options: NormalizedOptions,
    private readonly environment: QueryEnvironment,
    private readonly signal: AbortSignal,
    private readonly transcriptPath: () => string,
    private readonly preAuthorized?: (callId: string, input: Record<string, unknown>) => void,
    private readonly toolOutput?: (callId: string, output: unknown) => void,
    private readonly stopHandled?: () => void,
  ) {}
  async start(): Promise<void> {
    if (!Object.keys(this.options.hooks ?? {}).length) return;
    this.server = createServer((req, res) => {
      const controller = new AbortController();
      this.controllers.add(controller);
      const abort = () => controller.abort(new Error("forge disconnected the hook"));
      req.once("aborted", abort);
      res.once("close", abort);
      void this.handle(req.method, req.url, req.headers.authorization, readBody(req), controller.signal)
        .then((body) => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
          }
        })
        .catch((error) => {
          if (!res.writableEnded) {
            res.writeHead(403, { "content-type": "application/json" });
            // A PreToolUse URL failure is a deny, not an allow. The same closed
            // response for other events gives them no authority to change a turn.
            res.end(JSON.stringify({ block: true, decision: "deny", reason: error instanceof Error ? error.message : String(error) }));
          }
        })
        .finally(() => {
          this.controllers.delete(controller);
          req.off("aborted", abort);
          res.off("close", abort);
        });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("factory hook server did not bind a port");
    const entry = { url: `http://127.0.0.1:${address.port}/hooks`, headers: { Authorization: `Bearer ${this.token}` }, timeoutMs: 600_000 };
    const path = join(this.environment.home, "config.json");
    // MCP discovery writes this file just before hooks start. Re-read it so the
    // in-memory config from environment creation cannot remove connected servers.
    const latest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    Object.assign(this.environment.config, latest);
    this.environment.config.hooks = Object.fromEntries([
      "PreToolUse", "PermissionDenied", "PostToolUse", "PostToolBatch", "Stop", "PreCompact", "SessionStart",
    ].map((event) => [event, [entry]]));
    writeFileSync(path, `${JSON.stringify(this.environment.config, null, 2)}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  async close(): Promise<void> {
    for (const controller of this.controllers) controller.abort(new Error("query closed"));
    this.controllers.clear();
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }
  private async handle(method: string | undefined, url: string | undefined, authorization: string | undefined, body: Promise<unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (method !== "POST" || url !== "/hooks" || !this.authorized(authorization)) throw new Error("Unauthorized factory hook request");
    const request = await body as Record<string, unknown>;
    const event = String(request.event ?? request.hook_event_name ?? "");
    if (!["PreToolUse", "PermissionDenied", "PostToolUse", "PostToolBatch", "Stop", "PreCompact", "SessionStart"].includes(event)) {
      throw new Error(`Unsupported factory hook event ${event}`);
    }
    const input = this.input(event, request);
    const callbackEvent = event === "PostToolUse" && input.hook_event_name === "PostToolUseFailure" ? "PostToolUseFailure" : event;
    const tool = toolFields(request, event);
    const outputs = await new HookDispatcher(this.options, AbortSignal.any([this.signal, signal])).run(
      callbackEvent as HookInput["hook_event_name"], input, tool.toolUseId, tool.matcher,
    );
    if (event === "PreToolUse") {
      const decision = preToolDecision(outputs);
      if (decision.allow && !decision.block && tool.toolUseId) this.preAuthorized?.(tool.toolUseId, decision.updatedInput ?? tool.input ?? {});
      return decision;
    }
    if (event === "PermissionDenied") return denialDecision(outputs);
    if (event === "Stop") {
      this.stopHandled?.();
      return stopDecision(outputs);
    }
    if (event === "PostToolUse") {
      const updated = updatedToolOutput(outputs, request.tool_response ?? request.output);
      if (updated !== (request.tool_response ?? request.output) && tool.toolUseId) this.toolOutput?.(tool.toolUseId, updated);
      return {
        additionalContext: contexts(outputs).join("\n") || undefined,
        updatedToolOutput: updated,
        ...stopDecision(outputs),
      };
    }
    if (event === "PostToolBatch") return { additionalContext: contexts(outputs).join("\n") || undefined, ...stopDecision(outputs) };
    return { additionalContext: contexts(outputs).join("\n") || undefined };
  }
  private input(event: string, request: Record<string, unknown>): HookInput {
    const tool = toolFields(request, event);
    const input: Record<string, unknown> = {
      ...request,
      hook_event_name: event,
      session_id: request.session_id ?? request.sessionId ?? "",
      transcript_path: request.transcript_path ?? this.transcriptPath(),
      cwd: request.cwd ?? this.options.cwd,
      permission_mode: request.permission_mode ?? this.options.permissionMode,
      agent_id: request.agent_id ?? request.agentId ?? request.subagent_id,
      agent_type: request.agent_type ?? request.agentType ?? request.subagent_type ?? request.profile,
      ...(event === "Stop" ? { stop_hook_active: request.stop_hook_active ?? request.stopHookActive ?? false } : {}),
    };
    if (tool.toolUseId !== undefined) input.tool_use_id = tool.toolUseId;
    if (tool.name !== undefined) input.tool_name = tool.name;
    if (tool.input !== undefined) input.tool_input = tool.input;
    if (event === "PostToolUse" && Number(request.exit_code ?? request.exitCode ?? 0) !== 0) {
      input.hook_event_name = "PostToolUseFailure";
      input.error = String(request.tool_response ?? request.output ?? request.error ?? "Tool failed");
      input.is_interrupt = Number(request.exit_code ?? request.exitCode) === -1;
    }
    if (event === "PostToolBatch") {
      const calls = Array.isArray(request.tool_calls) ? request.tool_calls : Array.isArray(request.calls) ? request.calls : [request];
      input.tool_calls = calls.map((call) => {
        const fields = toolFields(call as Record<string, unknown>, "PostToolUse");
        return { tool_name: fields.name, tool_input: fields.input, tool_use_id: fields.toolUseId, tool_response: (call as any).tool_response ?? (call as any).output };
      });
    }
    return input as HookInput;
  }
  private authorized(supplied: string | undefined): boolean {
    const expected = `Bearer ${this.token}`;
    const value = supplied ?? "";
    return value.length === expected.length && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
  }
}
function toolFields(request: Record<string, unknown>, event: string): { toolUseId?: string; name?: string; input?: Record<string, unknown>; matcher?: string } {
  const nested = request.tool && typeof request.tool === "object" && !Array.isArray(request.tool) ? request.tool as Record<string, unknown> : {};
  const toolUseId = stringOrUndefined(request.tool_use_id ?? request.toolUseId ?? request.call_id ?? request.callId);
  const name = stringOrUndefined(request.tool_name ?? request.toolName ?? (typeof request.tool === "string" ? request.tool : nested.name));
  const raw = request.tool_input ?? request.toolInput ?? request.input ?? nested.input;
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : event === "PreToolUse" ? {} : undefined;
  return { toolUseId, name, input, matcher: name };
}
function stringOrUndefined(value: unknown): string | undefined { return typeof value === "string" ? value : value === undefined ? undefined : String(value); }
async function readBody(req: import("node:http").IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 10 * 1024 * 1024) throw new Error("Factory hook request is too large");
  }
  const value = text ? JSON.parse(text) : {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Factory hook request must be a JSON object");
  return value;
}
export function hookSpecific(output: HookJSONOutput): Record<string, unknown> {
  return "async" in output ? {} : output.hookSpecificOutput ?? {};
}
