import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readSessionSideUsage, readSubagentMessages } from "./subagents.js";

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });
describe("subagent projection", () => {
  test("links child messages to the Agent call", async () => {
    const root = await mkdtemp(join(tmpdir(), "subagents-")); roots.push(root);
    const start = { ts: "2026-12-21", type: "session_start", seq: 0, payload: { parent_session: "parent", parent_call: "agent_1" } };
    const model = { type: "model_msg", seq: 1, payload: { id: "m1", model: "m", parts: [{ type: "text", text: "child answer" }] } };
    const result = { type: "tool_result", seq: 2, payload: { call_id: "child_call", output: "plain" } };
    await writeFile(join(root, "child.jsonl"), `${JSON.stringify(start)}\n${JSON.stringify(model)}\n${JSON.stringify(result)}\n`);
    const other = structuredClone(start); other.payload.parent_call = "other";
    await writeFile(join(root, "other.jsonl"), `${JSON.stringify(other)}\n${JSON.stringify(model)}\n`);
    const { messages, lastSeq } = await readSubagentMessages(root, "parent", "agent_1", 0, () => ({ content: [{ type: "text", text: "structured child result" }] }), true);
    expect(lastSeq).toBe(2);
    expect(messages).toHaveLength(6);
    expect(messages[0]).toMatchObject({ type: "system", subtype: "task_started", task_id: "child", tool_use_id: "agent_1" });
    expect(messages[1]).toMatchObject({ type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: "agent_1", session_id: "child" });
    expect(messages.some((message) => message.type === "assistant" && message.parent_tool_use_id === "agent_1" && message.session_id === "child")).toBe(true);
    expect(messages.at(-1)).toMatchObject({ type: "user", parent_tool_use_id: "agent_1", session_id: "child", tool_use_result: { content: [{ type: "text", text: "structured child result" }] } });
  });
  test("projects usage streams, judge cost, report result and advances a cursor", async () => {
    const root = await mkdtemp(join(tmpdir(), "subagents-usage-")); roots.push(root);
    const start = { ts: "2026-12-21T00:00:00Z", type: "session_start", seq: 0, payload: { parent_session: "parent", parent_call: "agent_1", agent_type: "reviewer", depth: 1 } };
    const model = { type: "model_msg", seq: 1, payload: { id: "m1", model: "global.zai.glm-5.3", usage: { input: 1_000_000, output: 100, cache_read: 0, cache_write: 0 }, parts: [{ type: "text", text: "child answer" }] } };
    const judge = { type: "rules_judge", seq: 2, payload: { id: "j1", model: "global.moonshotai.kimi-k3.1", usage: { input: 100, output: 5, cache_read: 0, cache_write: 0 }, parts: [] } };
    const report = { ts: "2026-12-21T00:00:02Z", type: "report", seq: 3, payload: { status: "done", summary: "finished", turns: 1, transcript: join(root, "child.jsonl") } };
    await writeFile(join(root, "child.jsonl"), `${JSON.stringify(start)}\n${JSON.stringify(model)}\n${JSON.stringify(judge)}\n${JSON.stringify(report)}\n`);
    const first = await readSubagentMessages(root, "parent", "agent_1", 0, undefined, true);
    expect(first.agentId).toBe("child");
    expect(first.agentType).toBe("reviewer");
    expect(first.result).toEqual({ agentId: "child", content: "finished" });
    expect(first.usages).toHaveLength(2);
    expect(first.cost).toBeGreaterThan(1.68);
    expect(first.messages.some((message) => message.type === "stream_event" && message.event.type === "message_start" && message.parent_tool_use_id === "agent_1")).toBe(true);
    expect(first.messages.some((message) => message.type === "stream_event" && message.event.type === "message_delta" && message.parent_tool_use_id === "agent_1")).toBe(true);
    expect(first.messages.some((message) => message.type === "system" && (message as any).subtype === "task_notification" && (message as any).task_id === "child")).toBe(true);
    const second = await readSubagentMessages(root, "parent", "agent_1", first.lastSeq, undefined, true);
    expect(second.messages).toEqual([]);
    expect(second.usages).toEqual([]);
    expect(second.cost).toBe(0);
  });
  test("root judge usage is projected once without a sub-agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "root-side-usage-")); roots.push(root);
    const events = [
      { type: "session_start", seq: 0, payload: {} },
      { type: "model_msg", seq: 1, payload: { id: "ordinary", usage: { input: 1, output: 1 }, parts: [] } },
      { type: "rules_judge", seq: 2, payload: { id: "judge", model: "global.moonshotai.kimi-k3.1", usage: { input: 100, output: 5 }, parts: [] } },
    ];
    await writeFile(join(root, "root.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    const first = await readSessionSideUsage(root, "root", 0, true);
    expect(first.lastSeq).toBe(2);
    expect(first.usages).toHaveLength(1);
    expect(first.messages.filter((message) => message.type === "stream_event").map((message) => message.event.type)).toEqual(["message_start", "message_delta", "message_stop"]);
    expect(first.messages.every((message) => message.parent_tool_use_id === null)).toBe(true);
    const second = await readSessionSideUsage(root, "root", first.lastSeq, true);
    expect(second.usages).toEqual([]);
    expect(second.messages).toEqual([]);
  });
  test("large session_start and large tool results do not lose older usage", async () => {
    const root = await mkdtemp(join(tmpdir(), "subagents-large-")); roots.push(root);
    const start = { type: "session_start", seq: 0, payload: { parent_session: "parent", parent_call: "agent_1", system: "x".repeat(80_000) } };
    const model = { type: "model_msg", seq: 1, payload: { id: "m1", model: "global.zai.glm-5.3", usage: { input: 1_000_000, output: 1 }, parts: [{ type: "tool_use", id: "child_call", name: "Bash", input: {} }] } };
    const output = { type: "tool_result", seq: 2, payload: { call_id: "child_call", output: "y".repeat(300_000) } };
    const later = { type: "model_msg", seq: 3, payload: { id: "m2", model: "global.zai.glm-5.3", usage: { input: 1_000_000, output: 1 }, parts: [] } };
    await writeFile(join(root, "child.jsonl"), [start, model, output, later].map((event) => JSON.stringify(event)).join("\n") + "\n");
    const projected = await readSubagentMessages(root, "parent", "agent_1", 0, undefined, true);
    expect(projected.agentId).toBe("child");
    expect(projected.lastSeq).toBe(3);
    expect(projected.usages).toHaveLength(2);
    expect(projected.cost).toBeGreaterThan(3.3);
    const toolOnly = projected.messages.filter((message) => message.type === "assistant" && message.message.id === "m2");
    expect(toolOnly).toHaveLength(0);
    expect(projected.messages.some((message) => message.type === "stream_event" && message.event.type === "message_start" && message.event.message.id === "m2")).toBe(true);
  });
});
