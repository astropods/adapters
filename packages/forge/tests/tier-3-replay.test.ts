import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { query } from "../src/index.js";

describe("recorded ACP replay", () => {
  test("message golden from a real-shaped wire transcript", async () => {
    const messages = [];
    for await (const message of query({ prompt: "hello", options: { cwd: "/tmp", pathToForgeExecutable: fileURLToPath(new URL("./fixtures/replay-forge", import.meta.url)), persistSession: false } })) messages.push(message);
    expect(messages.map((message) => message.type)).toEqual(["system", "assistant", "assistant", "user", "result"]);
    expect(messages[1]).toMatchObject({ type: "assistant", message: { id: "replay-message", content: [{ type: "text", text: "replayed response" }] } });
    expect(messages[2]).toMatchObject({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/tmp/replay.txt" } }] } });
    expect(messages[3]).toMatchObject({ type: "user", tool_use_result: "contents" });
    expect(messages[4]).toMatchObject({ type: "result", subtype: "success", result: "replayed response", total_cost_usd: 0.003 });
  });
});
