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
    await store.set("c1", { sessionId: "s1", model: "m" });
    expect(await new ConversationStore(root).get("c1")).toEqual({ sessionId: "s1", model: "m" });
    expect(JSON.parse(await readFile(join(root, "forge", "conversations.json"), "utf8"))).toEqual({ c1: { sessionId: "s1", model: "m" } });
  });
});
