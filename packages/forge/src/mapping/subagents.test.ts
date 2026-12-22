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
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ type: "assistant", parent_tool_use_id: "agent_1", session_id: "child" });
    expect(messages[1]).toMatchObject({ type: "user", parent_tool_use_id: "agent_1", session_id: "child", tool_use_result: { content: [{ type: "text", text: "structured child result" }] } });
  });
});
