import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const scenario = process.env.FAKE_FORGE_SCENARIO ?? "text";
const args = process.argv.slice(2);
if (process.env.FAKE_FORGE_RUNTIME_FILE) {
  const { writeFileSync: recordRuntime } = await import("node:fs");
  recordRuntime(process.env.FAKE_FORGE_RUNTIME_FILE, JSON.stringify({ runtimeMarker: process.env.FAKE_FORGE_RUNTIME_MARKER, execPath: process.execPath, from: process.env.FORGE_FROM, profile: process.env.FORGE_AGENT_PROFILE }));
}
if (args[0] === "mcp") {
  await mcpCommand(args.slice(1));
  process.exit(0);
}
const reader = createInterface({ input: process.stdin });
const iterator = reader[Symbol.asyncIterator]();
const pendingReads: Array<(value: IteratorResult<string>) => void> = [];
const lines: string[] = [];
function nextLine(): Promise<IteratorResult<string>> {
  if (lines.length) return Promise.resolve({ done: false, value: lines.shift()! });
  return new Promise((resolve) => pendingReads.push(resolve));
}
void (async () => {
  for await (const line of reader) {
    const waiter = pendingReads.shift();
    if (waiter) waiter({ done: false, value: line });
    else lines.push(line);
  }
  for (const waiter of pendingReads.splice(0)) waiter({ done: true, value: undefined as any });
})();
function send(value: unknown): void { process.stdout.write(`${JSON.stringify(value)}\n`); }
function reply(id: unknown, result: unknown): void { send({ jsonrpc: "2.0", id, result }); }
function errorReply(id: unknown, code: number, message: string): void { send({ jsonrpc: "2.0", id, error: { code, message } }); }
let sessionId = "11111111-1111-4111-8111-111111111111";
let counter = 0;
const turnCounts = new Map<string, number>();
const counterFile = process.env.FAKE_FORGE_COUNTER_FILE;
if (counterFile && await Bun.file(counterFile).exists()) {
  try { Object.assign(turnCounts, JSON.parse(await Bun.file(counterFile).text())); } catch {}
}
let cancelled = false;
async function nextRequest(): Promise<any | undefined> {
  const next = await nextLine();
  if (next.done || !next.value.trim()) return undefined;
  const request = JSON.parse(next.value);
  if (request.method === "session/cancel") {
    cancelled = true;
    return nextRequest();
  }
  if (request.method === "$/cancel_request") return nextRequest();
  return request;
}
async function inbound(id: string): Promise<any> {
  for (;;) {
    const request = await nextRequest();
    if (!request) throw new Error("client disconnected before permission response");
    if (request.id === id && !request.method) return request;
  }
}
for (;;) {
  const request = await nextRequest();
  if (!request) break;
  if (scenario === "crash" && request.method === "session/prompt") process.exit(17);
  if (scenario === "slow-start" && request.method === "initialize") await Bun.sleep(2_000);
  if (request.method === "initialize") {
    reply(request.id, {
      protocolVersion: 1,
      agentInfo: { name: "forge", version: scenario === "old-forge" ? "2.6.4" : "2.7.0" },
      agentCapabilities: {
        loadSession: true,
        ...(scenario === "old-forge" ? {} : { _meta: { forge: { sdk: 1, features: ["session-meta", "usage", "mcp-metadata", "tool-identity", "permission-reason", "resume-close", "modes", "config-options", "tool-aliases", "http-hooks", "fork", "agents", "approval-rules"] } } }),
      },
      sessionCapabilities: { resume: true, close: true },
      authMethods: [],
    });
  } else if (request.method === "session/new") {
    const forge = request.params?._meta?.forge ?? {};
    if (forge.sessionId) sessionId = forge.sessionId;
    if (forge.forkFrom) {
      mkdirSync(process.env.FORGE_SESSION_DIR!, { recursive: true });
      const source = join(process.env.FORGE_SESSION_DIR!, `${forge.forkFrom}.jsonl`);
      const destination = join(process.env.FORGE_SESSION_DIR!, `${sessionId}.jsonl`);
      if (!existsSync(source)) {
        errorReply(request.id, -32602, `no session ${forge.forkFrom}`);
        continue;
      }
      copyFileSync(source, destination);
    }
    if (scenario === "client-hook" || scenario === "compact-hooks") await factoryHook("SessionStart", { sessionId, source: forge.forkFrom ? "resume" : "startup" });
    reply(request.id, { sessionId, modes: { availableModes: [{ id: "strict", name: "Strict" }, { id: "yolo", name: "Yolo" }], currentModeId: "strict" } });
  } else if (request.method === "session/resume" || request.method === "session/load") {
    sessionId = request.params.sessionId;
    reply(request.id, {});
  } else if (request.method === "session/prompt") {
    await playPrompt(request);
  } else if (request.method === "session/set_mode") {
    reply(request.id, {});
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: request.params.modeId } } });
  } else if (request.method === "session/set_config_option" || request.method === "session/close") {
    reply(request.id, {});
  } else if (request.id !== undefined) {
    errorReply(request.id, -32601, `unknown ${request.method}`);
  }
}
async function playPrompt(request: any): Promise<void> {
  if (counterFile && await Bun.file(counterFile).exists()) {
    try { for (const [id, count] of Object.entries(JSON.parse(await Bun.file(counterFile).text()))) turnCounts.set(id, Number(count)); } catch {}
  }
  process.env.FORGE_PARENT_SESSION = sessionId;
  const turn = (turnCounts.get(sessionId) ?? 0) + 1;
  turnCounts.set(sessionId, turn);
  counter = turn;
  if (counterFile) await Bun.write(counterFile, JSON.stringify(Object.fromEntries(turnCounts)));
  if (scenario === "rpc-error") return errorReply(request.id, -32603, "scripted turn failure");
  if (scenario === "http-stop") {
    const stop = await factoryHook("Stop", { sessionId, stop_hook_active: turn > 1 });
    if (stop.block) return finishPrompt(request, `msg_${turn}_1`, "hook_stopped");
    if (stop.context) {
      update({ sessionUpdate: "agent_message_chunk", messageId: `msg_${turn}_1`, content: { type: "text", text: turn === 1 ? "continued" : "finished" } });
      if (turn === 1) {
        // Forge owns the continuation after an HTTP block; the adapter must not
        // issue a duplicate local Stop callback or a second prompt itself.
        reply(request.id, { stopReason: "end_turn", _meta: { forge: { status: "done", turns: 2 } } });
        return;
      }
    }
  }
  if (scenario === "structured") {
    const output = await mcpCall("structured_output", "StructuredOutput", { value: { answer: "structured answer" } }, "call_structured_1");
    update({ sessionUpdate: "tool_call", toolCallId: "call_structured_1", messageId: `msg_${turn}_1`, title: "StructuredOutput", kind: "other", status: "pending", rawInput: { command: "forge mcp call structured_output StructuredOutput" }, _meta: { forge: { mcp: { server: "structured_output", tool: "StructuredOutput", arguments: { value: { answer: "structured answer" } } } } } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "call_structured_1", status: output.isError ? "failed" : "completed", rawOutput: { exitCode: output.isError ? 1 : 0, output: output.content?.[0]?.text ?? "" } });
  }
  if (scenario === "slow" || scenario === "interrupt") {
    update({ sessionUpdate: "agent_message_chunk", messageId: `msg_${turn}_1`, content: { type: "text", text: "working" } });
    for (;;) {
      const next = await nextLine();
      if (next.done) return;
      const inboundRequest = JSON.parse(next.value);
      if (inboundRequest.method === "session/cancel") {
        reply(request.id, { stopReason: "cancelled", _meta: { forge: { status: "cancelled", turns: 1 } } });
        return;
      }
    }
  }
  const useTools = ["tool", "permission-allow", "permission-deny", "mcp", "partial", "client-hook", "hook-failure", "compact-hooks", "subagent"].includes(scenario);
  const text = scenario === "text" ? "hello from forge" : scenario === "multi-turn" ? `answer ${turn}` : scenario === "structured" ? "structured answer" : scenario === "http-stop" ? "finished" : "tool finished";
  const messageId = `msg_${turn}_1`;
  update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
  if (useTools) {
    const isMcp = scenario === "mcp";
    const isAgent = scenario === "subagent";
    const id = isMcp ? "call_mcp_1" : isAgent ? "call_agent_1" : "call_bash_1";
    let tool = isMcp ? { name: "Bash", input: { command: "forge mcp call demo echo '{\"text\":\"hi\"}'" } } : isAgent ? { name: "Agent", input: { prompt: "review" } } : { name: "Bash", input: { command: "printf forged" } };
    let mcpInput = { text: "hi" };
    if (scenario === "client-hook" || scenario === "mcp" || scenario === "hook-failure" || scenario === "compact-hooks") {
      if (scenario === "hook-failure") {
        await factoryHook("PreToolUse", { sessionId, toolCallId: id, tool: "Bash", input: tool.input, callId: id });
        const permissionId = `permission_${turn}`;
        send({ jsonrpc: "2.0", id: permissionId, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: id, messageId, title: tool.input.command, kind: "execute", status: "pending", rawInput: tool.input, _meta: { forge: { tool } } }, options: [{ optionId: "reject_once", kind: "reject_once", name: "Deny" }] } });
        await inbound(permissionId);
        await factoryHook("PermissionDenied", { sessionId, callId: id, tool: "Bash", input: tool.input, reason: "[rule] unsafe", exit_code: 126 });
        await factoryHook("PostToolUse", { sessionId, callId: id, tool: "Bash", input: tool.input, tool_response: "failure", output: "failure", exit_code: 1, duration_ms: 12 });
        update({ sessionUpdate: "tool_call", toolCallId: id, messageId, title: tool.input.command, kind: "execute", status: "pending", rawInput: tool.input, _meta: { forge: { tool } } });
        update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", rawOutput: { exitCode: 126, output: "[rule] unsafe" } });
        return finishPrompt(request, messageId);
      }
      const decision = await factoryHook("PreToolUse", { sessionId, toolCallId: id, tool: "Bash", input: tool.input, callId: id });
      if (decision.updatedInput) {
        tool = { ...tool, input: decision.updatedInput };
        if (isMcp && "text" in decision.updatedInput) mcpInput = { text: String(decision.updatedInput.text) };
      }
      if (decision.block) {
        update({ sessionUpdate: "tool_call", toolCallId: id, messageId, title: tool.input.command, kind: "execute", status: "pending", rawInput: tool.input, _meta: { forge: { tool } } });
        await factoryHook("PermissionDenied", { sessionId, callId: id, tool: "Bash", input: tool.input, reason: decision.reason, exit_code: 126 });
        update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", rawOutput: { exitCode: 126, output: decision.reason ?? "denied" } });
        return finishPrompt(request, messageId);
      }
    }
    update({
      sessionUpdate: "tool_call", toolCallId: id, messageId, title: tool.input.command, kind: "execute", status: "pending", rawInput: tool.input,
      _meta: { forge: { model: "stub-model", tool, ...(isMcp ? { mcp: { server: "demo", tool: "echo", arguments: { text: "hi" } } } : {}) } },
    });
    if (isAgent) {
      const child = "22222222-2222-4222-8222-222222222222";
      const events = [
        { ts: new Date().toISOString(), type: "session_start", seq: 0, payload: { parent_session: sessionId, parent_call: id, agent_type: "reviewer" } },
        { type: "model_msg", seq: 1, payload: { id: "child_model_1", model: "global.zai.glm-5.3", usage: { input: 100, output: 10 }, parts: [{ type: "text", text: "child working" }] } },
      ];
      writeFileSync(join(process.env.FORGE_SESSION_DIR!, `${child}.jsonl`), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
      await Bun.sleep(250);
      appendFileSync(join(process.env.FORGE_SESSION_DIR!, `${child}.jsonl`), JSON.stringify({ type: "model_msg", seq: 2, payload: { id: "child_model_2", model: "global.moonshotai.kimi-k3.1", usage: { input: 200, output: 20 }, parts: [] } }) + "\n");
      appendFileSync(join(process.env.FORGE_SESSION_DIR!, `${child}.jsonl`), JSON.stringify({ ts: new Date().toISOString(), type: "report", seq: 3, payload: { status: "done", summary: "child complete", turns: 2 } }) + "\n");
      update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: { exitCode: 0, output: "child complete" } });
    } else if (scenario === "permission-allow" || scenario === "permission-deny") {
      const permissionId = `permission_${turn}`;
      send({
        jsonrpc: "2.0", id: permissionId, method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: id, messageId, title: tool.input.command, kind: "execute", status: "pending", rawInput: tool.input, _meta: { forge: { tool } } },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }, { optionId: "allow_always", kind: "allow_always", name: "Always" }, { optionId: "reject_once", kind: "reject_once", name: "Deny" }],
        },
      });
      const answer = await inbound(permissionId);
      if (answer.result?.outcome?.optionId === "reject_once" || answer.result?.outcome?.outcome?.optionId === "reject_once") {
        update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", rawOutput: { exitCode: 126, output: answer.result?._meta?.forge?.reason ?? "denied" } });
      } else update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: { exitCode: 0, output: "forged" } });
    } else if (isMcp && hasMcpServer("demo")) {
      const output = await mcpCall("demo", "echo", mcpInput, id);
      update({ sessionUpdate: "tool_call_update", toolCallId: id, status: output.isError ? "failed" : "completed", rawOutput: { exitCode: output.isError ? 1 : 0, output: output.content?.map((b: any) => b.text ?? JSON.stringify(b)).join("\n") ?? "" } });
    } else update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: { exitCode: 0, output: "forged" } });
    if (scenario === "client-hook" || scenario === "mcp" || scenario === "hook-failure" || scenario === "compact-hooks") {
      const failed = scenario === "hook-failure";
      const originalOutput = isMcp ? mcpInput.text : failed ? "failure" : "forged";
      const post = await factoryHook("PostToolUse", { sessionId, callId: id, tool: "Bash", input: tool.input, tool_response: originalOutput, output: originalOutput, exit_code: failed ? 1 : 0, duration_ms: 12 });
      if (post.updatedToolOutput !== undefined) update({ sessionUpdate: "tool_call_update", toolCallId: id, status: failed ? "failed" : "completed", rawOutput: { exitCode: failed ? 1 : 0, output: post.updatedToolOutput } });
      const batch = await factoryHook("PostToolBatch", { sessionId, callId: id, tool: "Bash", input: tool.input, agent_id: "", agent_type: "root" });
      if ((batch.block || batch.continue === false) && scenario !== "compact-hooks") return finishPrompt(request, messageId, "hook_stopped");
    }
  }
  if (scenario === "compact-hooks") {
    await factoryHook("PreCompact", { sessionId, trigger: "auto", custom_instructions: null });
    await factoryHook("SessionStart", { sessionId, source: "compact" });
    update({ sessionUpdate: "compact_boundary", _meta: { forge: { trigger: "auto", pre_tokens: 100, post_tokens: 20 } } });
  }
  return finishPrompt(request, messageId);
}
async function finishPrompt(request: any, messageId: string, forcedStatus?: string) {
  const status = forcedStatus ?? (scenario === "max-turns" ? "max_turns" : cancelled ? "cancelled" : "done");
  update({
    sessionUpdate: "usage_update", messageId, used: 12, size: 200_000, cost: scenario === "budget" ? 2 : 0.002,
    _meta: { forge: { messageId, model: "stub-model", input: 10, output: 2, cache_read: 0, cache_write: 0, stop: "end_turn", ttft_ms: 1 } },
  });
  reply(request.id, {
    stopReason: status === "max_turns" ? "max_turn_requests" : status === "cancelled" ? "cancelled" : "end_turn",
    _meta: { forge: { status, turns: 1, usage: { input: 10, output: 2, cache_read: 0, cache_write: 0, cost: 0.002 } } },
  });
}
async function factoryHook(event: string, payload: Record<string, unknown>): Promise<any> {
  const config = JSON.parse(readFileSync(join(process.env.FORGE_HOME!, "config.json"), "utf8"));
  const entry = config.hooks?.[event]?.[0];
  if (!entry) return {};
  const response = await fetch(entry.url, { method: "POST", headers: { ...entry.headers, "content-type": "application/json" }, body: JSON.stringify({ event, cwd: process.cwd(), ...payload }) });
  const body = await response.json() as any;
  if (!response.ok) throw new Error(body.reason ?? `hook ${event} failed`);
  return body;
}
function update(value: Record<string, unknown>): void {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } });
}
async function mcpCommand(args: string[]): Promise<void> {
  if (args[0] === "list") { console.log("demo: 1 tools — echo"); return; }
  if (args[0] === "schema") { console.log(JSON.stringify({ type: "object", properties: { text: { type: "string" } }, required: ["text"] })); return; }
  if (args[0] === "call") {
    const output = await mcpCall(args[1], args[2], JSON.parse(args[3] ?? "{}"), process.env.FORGE_PARENT_CALL ?? "direct");
    console.log(output.content?.map((b: any) => b.text ?? JSON.stringify(b)).join("\n") ?? "");
    if (output.isError) process.exitCode = 1;
  }
}
function hasMcpServer(server: string): boolean {
  const config = JSON.parse(readFileSync(join(process.env.FORGE_HOME!, "config.json"), "utf8"));
  return config.mcpServers?.[server] !== undefined;
}
async function mcpCall(server: string, tool: string, args: Record<string, unknown>, callId: string): Promise<any> {
  const config = JSON.parse(readFileSync(join(process.env.FORGE_HOME!, "config.json"), "utf8"));
  const entry = config.mcpServers[server];
  process.env.FORGE_PARENT_SESSION = sessionId;
  process.env.FORGE_FROM = process.env.FAKE_FORGE_CHILD_SESSION ?? "";
  process.env.FORGE_PARENT_CALL = callId;
  const headers = Object.fromEntries(Object.entries(entry.headers as Record<string, string>).map(([name, value]) => [name, value.replace(/\$\{([^}]+)\}/g, (_, key) => process.env[key] ?? "")]));
  const response = await fetch(entry.url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "mcp-call-1", method: "tools/call", params: { name: tool, arguments: args } }),
  });
  if (!response.ok) return { isError: true, content: [{ type: "text", text: `HTTP ${response.status}: ${await response.text()}` }] };
  const payload = await response.json() as any;
  return payload.result ?? { isError: true, content: [{ type: "text", text: JSON.stringify(payload.error) }] };
}
