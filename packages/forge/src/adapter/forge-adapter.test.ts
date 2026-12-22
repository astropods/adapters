import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { StreamHooks } from "@astropods/adapter-core";
import { ForgeAdapter } from "./forge-adapter.js";
import { world } from "../../tests/helpers.js";

const worlds: Array<Awaited<ReturnType<typeof world>>> = [];
const adapters: ForgeAdapter[] = [];
afterEach(async () => {
  while (adapters.length) await adapters.pop()!.close();
  while (worlds.length) await worlds.pop()!.cleanup();
});
function recorder() {
  const calls: Array<[string, unknown]> = [];
  const hooks: StreamHooks = {
    onTraceContext: (value) => calls.push(["trace", value]),
    onChunk: (value) => calls.push(["chunk", value]),
    onStatusUpdate: (value) => calls.push(["status", value]),
    onError: (value) => calls.push(["error", value.message]),
    onFinish: () => calls.push(["finish", undefined]),
    onTranscript: () => {},
    onAudioChunk: () => {},
    onAudioEnd: () => {},
    onFile: () => {},
  };
  return { calls, hooks };
}
describe("ForgeAdapter", () => {
  test("streams and calls onFinish exactly once", async () => {
    const w = await world("text"); worlds.push(w);
    const adapter = new ForgeAdapter({ name: "forge-test", dataDir: join(w.root, "data"), options: { cwd: w.root, pathToForgeExecutable: (await import("../../tests/helpers.js")).fakeForge } });
    adapters.push(adapter);
    const { calls, hooks } = recorder();
    await adapter.stream("hello", hooks, { conversationId: "c1", userId: "u1" });
    expect(calls[0]?.[0]).toBe("trace");
    expect(calls.filter(([name]) => name === "finish"), JSON.stringify(calls)).toHaveLength(1);
    expect(calls.filter(([name]) => name === "error")).toHaveLength(0);
    expect(calls.filter(([name, value]) => name === "chunk" && value === "hello from forge")).toHaveLength(1);
    const saved = JSON.parse(await readFile(join(w.root, "data", "forge", "conversations.json"), "utf8"));
    expect(saved.c1.sessionId).toBe("11111111-1111-4111-8111-111111111111");
  });
  test("reuses the conversation and resumes from dataDir after restart", async () => {
    const w = await world("multi-turn"); worlds.push(w);
    const options = { pathToForgeExecutable: (await import("../../tests/helpers.js")).fakeForge };
    const first = new ForgeAdapter({ name: "forge-test", dataDir: join(w.root, "data"), options }); adapters.push(first);
    const a = recorder();
    await first.stream("one", a.hooks, { conversationId: "c1", userId: "u1" });
    await first.close(); adapters.pop();
    const second = new ForgeAdapter({ name: "forge-test", dataDir: join(w.root, "data"), options }); adapters.push(second);
    const b = recorder();
    await second.stream("two", b.hooks, { conversationId: "c1", userId: "u1" });
    expect(b.calls.filter(([name]) => name === "finish")).toHaveLength(1);
    expect(b.calls.some(([name, value]) => name === "chunk" && value === "answer 2")).toBe(true);
  });
  test("concurrent first turns are serialized", async () => {
    const w = await world("multi-turn"); worlds.push(w);
    const adapter = new ForgeAdapter({ name: "forge-test", dataDir: join(w.root, "data"), options: { cwd: w.root, pathToForgeExecutable: (await import("../../tests/helpers.js")).fakeForge } }); adapters.push(adapter);
    const a = recorder();
    const b = recorder();
    await Promise.all([
      adapter.stream("one", a.hooks, { conversationId: "same", userId: "u1" }),
      adapter.stream("two", b.hooks, { conversationId: "same", userId: "u1" }),
    ]);
    expect(a.calls.filter(([name, value]) => name === "chunk" && value === "answer 1")).toHaveLength(1);
    expect(b.calls.filter(([name, value]) => name === "chunk" && value === "answer 2"), JSON.stringify(b.calls)).toHaveLength(1);
    const saved = JSON.parse(await readFile(join(w.root, "data", "forge", "conversations.json"), "utf8"));
    expect(Object.keys(saved)).toEqual(["same"]);
    expect(adapter.warmProcessCount("same")).toBe(1);
  });
  test("abort calls onError exactly once", async () => {
    const w = await world("interrupt"); worlds.push(w);
    const adapter = new ForgeAdapter({ name: "forge-test", dataDir: join(w.root, "data"), options: { cwd: w.root, pathToForgeExecutable: (await import("../../tests/helpers.js")).fakeForge } }); adapters.push(adapter);
    const controller = new AbortController();
    const r = recorder();
    const running = adapter.stream("hello", r.hooks, { conversationId: "c1", userId: "u1", signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await running;
    expect(r.calls.filter(([name]) => name === "error")).toHaveLength(1);
    expect(r.calls.filter(([name]) => name === "finish")).toHaveLength(0);
  });
  test("maxProcesses zero is rejected", async () => {
    const w = await world("text"); worlds.push(w);
    const pathToForgeExecutable = (await import("../../tests/helpers.js")).fakeForge;
    expect(() => new ForgeAdapter({ name: "forge-test", dataDir: join(w.root, "data"), maxProcesses: 0, options: { cwd: w.root, pathToForgeExecutable } })).toThrow("maxProcesses");
  });
  test("closeAll rejects queued turns", async () => {
    const w = await world("multi-turn"); worlds.push(w);
    const adapter = new ForgeAdapter({ name: "forge-test", dataDir: join(w.root, "data"), options: { cwd: w.root, pathToForgeExecutable: (await import("../../tests/helpers.js")).fakeForge } }); adapters.push(adapter);
    const a = recorder();
    const b = recorder();
    const first = adapter.stream("one", a.hooks, { conversationId: "same", userId: "u" });
    const second = adapter.stream("two", b.hooks, { conversationId: "same", userId: "u" });
    await adapter.close();
    await Promise.all([first, second]);
    expect(b.calls.some(([name]) => name === "error")).toBe(true);
  });
  test("closeAll cancels an active turn before waiting", async () => {
    const w = await world("interrupt"); worlds.push(w);
    const adapter = new ForgeAdapter({ name: "forge-test", dataDir: join(w.root, "data"), options: { cwd: w.root, pathToForgeExecutable: (await import("../../tests/helpers.js")).fakeForge } }); adapters.push(adapter);
    const r = recorder();
    const running = adapter.stream("hello", r.hooks, { conversationId: "active", userId: "u" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await adapter.close();
    await running;
    expect(r.calls.filter(([name]) => name === "error")).toHaveLength(1);
  });
  test("forge always advertises auto and ignores a per-turn model", async () => {
    const w = await world("text"); worlds.push(w);
    const adapter = new ForgeAdapter({ name: "forge-test", dataDir: join(w.root, "data"), options: { cwd: w.root, pathToForgeExecutable: (await import("../../tests/helpers.js")).fakeForge } }); adapters.push(adapter);
    expect(adapter.getConfig()).toMatchObject({ models: ["auto"], supportsHistory: false });
    const r = recorder();
    await adapter.stream("hello", r.hooks, { conversationId: "c1", userId: "u1", model: "claude-opus" });
    expect(r.calls.filter(([name]) => name === "error"), JSON.stringify(r.calls)).toHaveLength(0);
    expect(r.calls.filter(([name]) => name === "finish")).toHaveLength(1);
  });
});
