import { describe, expect, test } from "bun:test";
import { spawn } from "bun";
import { fileURLToPath } from "node:url";

const enabled = process.env.FORGE_LIVE === "1";
describe("live forge", { skip: !enabled, timeout: 120_000 }, () => {
  test("real forge against a scripted OpenAI-compatible endpoint", { timeout: 120_000 }, async () => {
    if (!enabled) return;
    const proc = spawn({ cmd: ["bun", fileURLToPath(new URL("./stub.ts", import.meta.url))], env: { ...process.env, FORGE_ADAPTER_TEST_PROVIDER: "1", FORGE_BIN: process.env.FORGE_BIN ?? new URL("../../../../../forge/bin/forge", import.meta.url).pathname }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ text: "live-hello" });
  });
  test("deny reason, resume and controls", { timeout: 120_000 }, async () => {
    if (!enabled) return;
    const proc = spawn({ cmd: ["bun", fileURLToPath(new URL("./controls.ts", import.meta.url))], env: { ...process.env, FORGE_ADAPTER_TEST_PROVIDER: "1", FORGE_BIN: process.env.FORGE_BIN ?? new URL("../../../../../forge/bin/forge", import.meta.url).pathname }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
  });
  test("real-wire textless tools, partial messages and cost", { timeout: 120_000 }, async () => {
    if (!enabled) return;
    const proc = spawn({ cmd: ["bun", fileURLToPath(new URL("./wire-regressions.ts", import.meta.url))], env: { ...process.env, FORGE_ADAPTER_TEST_PROVIDER: "1", FORGE_BIN: process.env.FORGE_BIN ?? new URL("../../../../../forge/bin/forge", import.meta.url).pathname }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(result.toolMessages).toBe(2);
    expect(result.cost).toBeGreaterThan(0);
  });
});
