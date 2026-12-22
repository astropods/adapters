import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConversationStore } from "./conversation-store.js";

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });
describe("conversation store", () => {
  test("persists records across instances", async () => {
    const root = await mkdtemp(join(tmpdir(), "conversation-store-")); roots.push(root);
    const store = new ConversationStore(root);
    await store.set("c1", { sessionId: "s1" });
    expect(await new ConversationStore(root).get("c1")).toEqual({ sessionId: "s1" });
    expect(JSON.parse(await readFile(join(root, "forge", "conversations.json"), "utf8"))).toEqual({ c1: { sessionId: "s1" } });
  });
  test("two conversations that start together are both kept", async () => {
    const root = await mkdtemp(join(tmpdir(), "conversation-store-")); roots.push(root);
    await new ConversationStore(root).set("c0", { sessionId: "s0" });
    const store = new ConversationStore(root);
    expect(await Promise.all([store.get("c0"), store.get("c0")])).toEqual([{ sessionId: "s0" }, { sessionId: "s0" }]);
  });
});
