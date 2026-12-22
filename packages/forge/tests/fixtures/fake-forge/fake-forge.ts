/**
 * A stand-in for `forge acp` that follows the real one's order: for each call it asks the PreToolUse hook, reports the call, asks its own
 * gate, runs the tool, and asks PostToolUse; then PostToolBatch, and Stop when a reply has no calls. Hook answers are read as
 * docs/reference.md in forge says ("HTTP hooks"), so an answer in any other shape changes nothing here either. The model is a script.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { FakeCall, FakeReply, FakeScript } from "./script.js";

const env = process.env;
const args = process.argv.slice(2);
const readConfig = (): any => JSON.parse(readFileSync(join(env.FORGE_HOME!, "config.json"), "utf8"));
if (args[0] === "mcp") {
  const [, , server, tool, input] = args;
  const result = await callMcp(server, tool, JSON.parse(input ?? "{}"), env.FORGE_PARENT_CALL ?? "", env.FORGE_PARENT_SESSION ?? "");
  console.log(textOf(result));
  process.exit(result.isError ? 1 : 0);
}
const script: FakeScript = JSON.parse(readFileSync(env.FAKE_FORGE_SCRIPT!, "utf8"));
const log = (entry: Record<string, unknown>): void => { if (env.FAKE_FORGE_LOG) appendFileSync(env.FAKE_FORGE_LOG, `${JSON.stringify(entry)}\n`); };
log({ kind: "started", env: Object.keys(env).sort(), execPath: process.execPath, cwd: process.cwd() });

// ---- the wire
let nextId = 1;
const answers = new Map<string, (value: any) => void>();
const send = (value: unknown): void => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...(value as object) })}\n`); };
const update = (value: Record<string, unknown>): void => send({ method: "session/update", params: { sessionId: root, update: value } });
let root = "";
let mode = readConfig().approval?.mode ?? "strict";
let cancelled = new AbortController();
let prompts = 0;
let replies = 0;
let seq = 0;
const types = new Map<string, string>();
/** The named agent whose tools bound a child that has no name of its own. */
const limits = new Map<string, string>();

async function handle({ id, method, params }: any): Promise<void> {
  const reply = (result: unknown): void => send({ id, result });
  switch (method) {
    case "initialize":
      if (script.startDelayMs) await Bun.sleep(script.startDelayMs);
      return reply({
        protocolVersion: 1, agentInfo: { name: "forge", version: script.old ? "2.6.4" : "2.7.0" }, authMethods: [],
        agentCapabilities: { loadSession: true, ...(script.old ? {} : { _meta: { forge: { sdk: 1, features: ["session-meta", "usage", "mcp-metadata", "tool-identity", "permission-reason", "resume-close", "modes", "config-options", "tool-aliases", "http-hooks", "fork", "agents", "approval-rules"] } } }) },
      });
    case "session/new": {
      const forge = params._meta?.forge ?? {};
      const missing = await missingAlias();
      if (missing) return send({ id, error: { code: -32603, message: missing } });
      root = forge.sessionId ?? randomUUID();
      if (forge.forkFrom && !existsSync(transcript(forge.forkFrom))) return send({ id, error: { code: -32602, message: `no session ${forge.forkFrom}` } });
      const copied = forge.forkFrom ? readFileSync(transcript(forge.forkFrom), "utf8").split("\n").filter(Boolean).slice(1) : [];
      write(root, "session_start", { cwd: params.cwd, ...(forge.forkFrom ? { forked_from: forge.forkFrom } : {}) });
      for (const line of copied) appendFileSync(transcript(root), `${line}\n`);
      log({ kind: "session", method, params });
      await context(await hook("SessionStart", { source: forge.forkFrom ? "fork" : "startup" }, root));
      return reply({ sessionId: root });
    }
    case "session/resume":
      root = params.sessionId;
      prompts = existsSync(transcript(root)) ? readFileSync(transcript(root), "utf8").split("\n").filter((line) => line.includes('"from":"prompt"')).length : 0;
      write(root, "session_resume", {});
      log({ kind: "session", method, params });
      await context(await hook("SessionStart", { source: "resume" }, root));
      return reply({});
    case "session/prompt": {
      cancelled = new AbortController();
      log({ kind: "prompt", prompt: params.prompt });
      if (params.prompt.some((block: any) => block.type === "image" && block.mimeType === "image/bmp")) return send({ id, error: { code: -32602, message: "unsupported image type image/bmp" } });
      write(root, "user_msg", { from: "prompt" });
      const answer = await prompt(prompts++);
      return "error" in answer ? send({ id, error: answer.error }) : reply(answer);
    }
    case "session/set_mode": mode = params.modeId; log({ kind: "mode", mode }); return reply({});
    case "session/cancel": log({ kind: "cancel" }); cancelled.abort(); for (const answer of answers.values()) answer({ outcome: { outcome: "cancelled" } }); return;
    default: if (id !== undefined) reply({});
  }
}

// ---- a turn
async function prompt(turn: number): Promise<any> {
  if (script.crash) process.exit(17);
  if (script.rpcError) return { error: { code: -32603, message: script.rpcError } };
  const status = await run(script.turns[Math.min(turn, script.turns.length - 1)], turn);
  const stopReason = status === "cancelled" ? "cancelled" : status === "max_turns" ? "max_turn_requests" : "end_turn";
  return { stopReason, _meta: { forge: { status, turns: replies, ...(status === "hook_stopped" ? { terminal_reason: "hook_stopped" } : {}) } } };
}
async function run(turn: FakeReply[], number: number): Promise<string> {
  replies = 0;
  const left = [...turn];
  for (let stops = 0; ;) {
    const reply = left.shift() ?? { text: "nothing more" };
    if (cancelled.signal.aborted) return "cancelled";
    replies++;
    const messageId = `msg_${number + 1}_${replies}`;
    if (reply.thinking) update({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text: reply.thinking } });
    for (const chunk of reply.text?.match(/[\s\S]{1,8}/g) ?? []) update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: chunk } });
    if (reply.hang) {
      await new Promise<void>((resolve) => { if (cancelled.signal.aborted) resolve(); else cancelled.signal.addEventListener("abort", () => resolve(), { once: true }); });
      return "cancelled";
    }
    if (reply.compact) {
      await hook("PreCompact", { trigger: "auto", custom_instructions: null, pre_tokens: 190_000 }, root);
      write(root, "user_msg", { from: "forge:compact", text: "Summarize" });
      write(root, "model_msg", { model: "global.zai.glm-5.3", parts: [], usage: { input: 1_000_000, output: 0 } });
      write(root, "compact", {});
      await context(await hook("SessionStart", { source: "compact", pre_tokens: 190_000, post_tokens: 20_000 }, root));
    }
    const calls = reply.calls ?? [];
    const usage = { input: 10, output: 2, cache_read: 0, cache_write: 0, ...reply.usage };
    update({
      sessionUpdate: "usage_update", messageId, used: 12, size: 200_000, cost: { amount: reply.cost ?? 0.002, currency: "USD" },
      _meta: { forge: { messageId, model: "stub-model", ...usage, stop: calls.length ? "tool_use" : "end", ttft_ms: 1 } },
    });
    if (reply.status) return reply.status;
    if (!calls.length) {
      const stop = await hook("Stop", { status: "done", stop_hook_active: stops > 0 }, root);
      if (stop.stop) return "hook_stopped";
      if (!stop.block || stops++ >= 32) return "done";
      log({ kind: "model", text: stop.reason });
      continue;
    }
    if (await batch(calls, root, messageId)) return "hook_stopped";
  }
}
/** The calls of one reply. True when a hook ends the turn. */
async function batch(calls: FakeCall[], session: string, messageId?: string): Promise<boolean> {
  const done = [];
  for (const call of calls) done.push(await runCall(call, session, messageId));
  const answer = await hook("PostToolBatch", { tool_calls: done.map(({ payload, output }) => ({ ...payload, tool_response: output })) }, session);
  await context({ context: [answer.context, ...done.map((entry) => entry.context)].filter(Boolean).join("\n") });
  return answer.stop === true || done.some((entry) => entry.stop);
}
async function runCall(call: FakeCall, session: string, messageId?: string): Promise<{ payload: Record<string, unknown>; output: string; context?: string; stop?: boolean }> {
  const { toolAliases = {} } = readConfig();
  const alias = toolAliases[call.name];
  const routed = call.name === "Bash" ? /^forge mcp call (\S+) (\S+)(?: '([^']*)')?$/.exec(String(call.input.command)) : null;
  const payloadOf = (input: Record<string, unknown>) => {
    const mcp = call.name === "Bash" ? /^forge mcp call (\S+) (\S+)(?: '([^']*)')?$/.exec(String(input.command)) : null;
    return { call_id: call.id, tool_use_id: call.id, tool_name: call.name, tool_input: input, command: String(input.command ?? call.name), ...(mcp ? { mcp: { server: mcp[1], tool: mcp[2], arguments: JSON.parse(mcp[3] ?? "{}") } } : {}) };
  };
  const show = (value: Record<string, unknown>): void => { if (session === root) update({ toolCallId: call.id, ...value }); };
  const before = await hook("PreToolUse", payloadOf(call.input), session);
  // Cancelled while the hook was thinking: the call ends without having been announced.
  if (cancelled.signal.aborted) {
    show({ sessionUpdate: "tool_call_update", messageId, status: "failed", rawOutput: { exitCode: -1, output: "[Request interrupted by user]" } });
    return { payload: payloadOf(call.input), output: "[Request interrupted by user]" };
  }
  show({ sessionUpdate: "tool_call", messageId, title: call.name, status: "pending", rawInput: call.input, _meta: { forge: { model: "stub-model", messageId, tool: { name: call.name, input: call.input }, ...(payloadOf(call.input).mcp ? { mcp: payloadOf(call.input).mcp } : {}) } } });
  const input = before.updatedInput ?? call.input;
  const payload = payloadOf(input);
  const end = (exitCode: number, output: string): void => {
    show({ sessionUpdate: "tool_call_update", messageId, status: exitCode ? "failed" : "completed", rawOutput: { exitCode, output } });
    if (session !== root) write(session, "tool_result", { call_id: call.id, exit_code: exitCode, output });
    log({ kind: "model", call: call.id, exitCode, text: output });
  };
  const refuse = (reason: string, more: { context?: string; stop?: boolean } = {}) => { end(126, reason); return { payload, output: reason, ...more }; };
  if (before.block || before.stop) return refuse(`[blocked by a hook] ${before.reason}`, { context: before.context, stop: before.stop });
  if (!before.allow) {
    const refusal = await gate(call, input, Boolean(alias || routed), session, messageId);
    if (refusal !== undefined) {
      const denied = await hook("PermissionDenied", { ...payload, reason: refusal }, session);
      if (denied.retry) log({ kind: "model", text: "may be retried" });
      return refuse(refusal);
    }
  }
  const mcp = payload.mcp as { server: string; tool: string; arguments: Record<string, unknown> } | undefined;
  const result = alias && !mcp ? await callMcp(alias.server, alias.tool, input, call.id, session) : mcp ? await callMcp(mcp.server, mcp.tool, mcp.arguments, call.id, session) : undefined;
  const ran = result ? { exitCode: result.isError ? 1 : 0, output: textOf(result) } : await builtIn(call, input, session);
  const after = await hook("PostToolUse", { ...payload, output: ran.output, tool_response: ran.output, exit_code: ran.exitCode, duration_ms: 12 }, session);
  const output = after.updatedToolOutput === undefined ? ran.output : String(after.updatedToolOutput);
  end(ran.exitCode, output);
  return { payload, output, context: [before.context, after.context].filter(Boolean).join("\n") };
}
/** Undefined lets the call run. The judge of `safe-yolo` refuses a call whose input says JUDGE-DENY. */
async function gate(call: FakeCall, input: Record<string, unknown>, mcp: boolean, session: string, messageId?: string): Promise<string | undefined> {
  if (mode === "yolo") return undefined;
  if (mode === "safe-yolo") {
    write(session, "rules_judge", { id: `judge_${call.id}`, call_id: call.id, model: "global.moonshotai.kimi-k3.1", usage: { input: 1_000, output: 100 } });
    return JSON.stringify(input).includes("JUDGE-DENY") ? "[unsafe] the rules do not allow this" : undefined;
  }
  if (mcp) return undefined;
  const id = `ask_${nextId++}`;
  const answer = new Promise<any>((resolve) => answers.set(id, resolve));
  send({ id, method: "session/request_permission", params: {
    sessionId: root, toolCall: { toolCallId: call.id, messageId, title: String(input.command ?? call.name), status: "pending", rawInput: input, _meta: { forge: { tool: { name: call.name, input } } } },
    options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }, { optionId: "allow_always", kind: "allow_always", name: "Always" }, { optionId: "reject_once", kind: "reject_once", name: "Deny" }],
  } });
  const { outcome, _meta } = await answer;
  answers.delete(id);
  return outcome?.optionId?.startsWith("allow") ? undefined : _meta?.forge?.reason ?? "denied";
}
async function builtIn(call: FakeCall, input: Record<string, unknown>, session: string): Promise<{ exitCode: number; output: string }> {
  if (call.name === "Agent") return call.child ? agent(call, session) : { exitCode: 0, output: "no agents" };
  if (call.name !== "Bash") return { exitCode: 0, output: `${call.name} ran` };
  const shell = Bun.spawn(["sh", "-c", String(input.command)], {
    env: { ...env, PATH: `${dirname(import.meta.path)}:${env.PATH}`, FORGE_PARENT_CALL: call.id, FORGE_PARENT_SESSION: session }, stdout: "pipe", stderr: "pipe", signal: cancelled.signal,
  });
  const output = `${await new Response(shell.stdout).text()}${await new Response(shell.stderr).text()}`;
  return { exitCode: await shell.exited, output };
}
/** A sub-agent: a session of its own that asks the same hooks, whose transcript names the call that started it. */
async function agent(call: FakeCall, parent: string): Promise<{ exitCode: number; output: string }> {
  const { session = randomUUID(), replies: said, report, delayMs = 0, status = "done" } = call.child!;
  write(session, "session_start", { parent_session: parent, parent_call: call.id, agent_type: call.input.subagent_type, label: call.input.description, depth: 1 });
  types.set(session, String(call.input.subagent_type ?? ""));
  const bound = types.get(session) && types.get(session) !== "fork" ? undefined : limits.get(parent) ?? (types.get(parent) === "fork" ? undefined : types.get(parent));
  if (bound) limits.set(session, bound);
  write(session, "user_msg", { text: String(call.input.prompt ?? "") });
  for (const [index, reply] of said.entries()) {
    if (delayMs) await Bun.sleep(delayMs);
    write(session, "model_msg", {
      id: `child_${index + 1}_${session.slice(0, 4)}`, model: reply.model ?? "global.zai.glm-5.3", usage: { input: 100, output: 10, ...reply.usage },
      parts: [...(reply.text ? [{ type: "text", text: reply.text }] : []), ...(reply.calls ?? []).map(({ id, name, input }) => ({ type: "tool_use", id, name, input }))],
    });
    if (reply.calls && await batch(reply.calls, session)) break;
  }
  await hook("Stop", { status: "done", stop_hook_active: false }, session);
  write(session, "report", { status, summary: report, turns: said.length });
  write(session, "session_end", { exit_status: status });
  if (status !== "done") return { exitCode: 1, output: `\n\nreport: {"status":"${status}"}` };
  return { exitCode: 0, output: `${report}\n\nreport: {"status":"done"}\n\ntranscript: ${transcript(session)}` };
}

// ---- forge's files, hooks and MCP client
function transcript(session: string): string { return join(env.FORGE_SESSION_DIR!, `${session}.jsonl`); }
function write(session: string, type: string, payload: Record<string, unknown>): void {
  mkdirSync(env.FORGE_SESSION_DIR!, { recursive: true });
  // Forge's clock is Los Angeles time, written without a zone.
  const ts = `${new Date().toLocaleString("sv", { timeZone: "America/Los_Angeles" }).replace(" ", "T")}.${String(Date.now() % 1000).padStart(3, "0")}`;
  const line = `${JSON.stringify({ ts, session_id: session, seq: seq++, type, payload })}\n`;
  if (type === "session_start") writeFileSync(transcript(session), line);
  else appendFileSync(transcript(session), line);
}
type HookReply = { block?: boolean; stop?: boolean; allow?: boolean; reason?: string; context?: string; updatedInput?: Record<string, unknown>; updatedToolOutput?: unknown; retry?: boolean };
async function hook(event: string, payload: Record<string, unknown>, session: string): Promise<HookReply> {
  const entry = readConfig().hooks?.[event]?.[0];
  if (!entry) return {};
  const child = session !== root;
  const body = { event, session_id: session, parent_session_id: child ? root : null, agent_id: child ? session : null, ...(child && types.get(session) ? { agent_type: types.get(session) } : {}), agent_limits: limits.get(session) ?? null, transcript_path: transcript(session), cwd: process.cwd(), ...payload };
  let answer: any;
  try {
    const response = await fetch(entry.url, { method: "POST", headers: { ...entry.headers, "content-type": "application/json" }, body: JSON.stringify(body), signal: cancelled.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    answer = await response.json();
  } catch (error) { return event === "PreToolUse" ? { block: true, reason: `the hook failed: ${String(error)}` } : {}; }
  const specific = answer.hookSpecificOutput ?? answer;
  const reason = [specific.permissionDecisionReason, answer.stopReason, answer.reason].find((value) => typeof value === "string");
  const pre = event === "PreToolUse";
  return {
    ...(reason ? { reason } : {}),
    ...(specific.updatedInput ? { updatedInput: specific.updatedInput } : {}),
    ...(typeof specific.additionalContext === "string" ? { context: specific.additionalContext } : {}),
    ...("updatedToolOutput" in specific ? { updatedToolOutput: specific.updatedToolOutput } : {}),
    ...(specific.retry === true ? { retry: true } : {}),
    ...(answer.continue === false ? { stop: true } : {}),
    ...(answer.decision === "block" || (pre && (answer.decision === "deny" || specific.permissionDecision === "deny")) ? { block: true } : {}),
    ...(pre && specific.permissionDecision === "allow" ? { allow: true } : {}),
  };
}
async function context(answer: { context?: string }): Promise<void> { if (answer.context) log({ kind: "model", text: answer.context }); }
async function callMcp(server: string, tool: string, input: Record<string, unknown>, call: string, session: string): Promise<any> {
  const entry = readConfig().mcpServers?.[server];
  if (!entry) return { isError: true, content: [{ type: "text", text: `unknown MCP server ${server}` }] };
  const values: Record<string, string> = { FORGE_PARENT_CALL: call, FORGE_PARENT_SESSION: session };
  const headers = Object.fromEntries(Object.entries(entry.headers as Record<string, string>).map(([name, value]) => [name, value.replace(/\$\{([^}]+)\}/g, (_, key) => values[key] ?? "")]));
  const payload = await askMcp(entry.url, headers, "tools/call", { name: tool, arguments: input });
  return payload.result ?? { isError: true, content: [{ type: "text", text: JSON.stringify(payload.error ?? payload) }] };
}
async function askMcp(url: string, headers: Record<string, string>, method: string, params: Record<string, unknown>): Promise<any> {
  const response = await fetch(url, {
    method: "POST", headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return await response.json();
}
/** Forge opens no session with an alias for a tool its server does not list. */
async function missingAlias(): Promise<string | undefined> {
  const { toolAliases = {}, mcpServers = {} } = readConfig();
  for (const [name, { server, tool }] of Object.entries(toolAliases as Record<string, { server: string; tool: string }>)) {
    const entry = mcpServers[server];
    if (!entry) return `[forge] unknown MCP server "${server}"`;
    const { result } = await askMcp(entry.url, entry.headers, "tools/list", {});
    if (!result.tools.some((listed: { name: string }) => listed.name === tool)) return `[forge] toolAliases.${name}: MCP server "${server}" has no tool "${tool}"`;
  }
  return undefined;
}
function textOf(result: any): string { return (result.content ?? []).map((block: any) => block.text ?? JSON.stringify(block)).join("\n"); }

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message.method) void handle(message);
  else answers.get(String(message.id))?.(message.result);
}
process.exit(0);
