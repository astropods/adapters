import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readSubagentMessages } from "./subagents.js";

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
    const { messages, lastSeq } = await readSubagentMessages(root, "parent", "agent_1", 0, () => ({ content: [{ type: "text", text: "structured child result" }] }));
    expect(lastSeq).toBe(2);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ type: "system", subtype: "task_started", task_id: "child", tool_use_id: "agent_1" });
    expect(messages[1]).toMatchObject({ type: "assistant", parent_tool_use_id: "agent_1", session_id: "child" });
    expect(messages[2]).toMatchObject({ type: "user", parent_tool_use_id: "agent_1", session_id: "child", tool_use_result: { content: [{ type: "text", text: "structured child result" }] } });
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
});
