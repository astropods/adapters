import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { Options } from "../src/types/options.js";
import type { HookCallback, HookJSONOutput, Query, SDKMessage } from "../src/types/sdk.js";
import { query } from "../src/index.js";
import { scripts, type FakeScript } from "./fixtures/fake-forge/script.js";

export * from "./fixtures/fake-forge/script.js";
export const fakeForge = fileURLToPath(new URL("./fixtures/fake-forge/forge", import.meta.url));
/** A folder of its own for one test, with a fake forge that follows `script`. */
export async function world(script: keyof typeof scripts | FakeScript = "text") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "adapter-forge-test-")));
  const logFile = join(root, "fake-forge.log");
  const scriptFile = join(root, "fake-forge.json");
  await writeFile(scriptFile, JSON.stringify(typeof script === "string" ? scripts[script] : script));
  const env = { PATH: process.env.PATH, HOME: root, FAKE_FORGE_SCRIPT: scriptFile, FAKE_FORGE_LOG: logFile };
  return {
    root, env,
    options(overrides: Options = {}): Options {
      return { cwd: root, pathToForgeExecutable: fakeForge, persistSession: false, ...overrides, env: { ...env, ...overrides.env }, forge: { startupTimeoutMs: 10_000, ...overrides.forge } };
    },
    /** What the fake forge was asked and what its model was told. */
    async log(): Promise<any[]> { return (await readFile(logFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)); },
    /** The tool results and notes the model read. */
    async heard(): Promise<string[]> { return (await this.log()).filter((entry) => entry.kind === "model").map((entry) => String(entry.text)); },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
export type World = Awaited<ReturnType<typeof world>>;
/** Runs one query to its end. */
export async function play(w: World, options: Options = {}, prompt: Parameters<typeof query>[0]["prompt"] = "hello"): Promise<SDKMessage[]> { return collect(query({ prompt, options: w.options(options) })); }
export async function collect(q: Query): Promise<SDKMessage[]> {
  const messages: SDKMessage[] = [];
  try { for await (const message of q) messages.push(message); }
  finally { q.close(); }
  return messages;
}
export const on = (hook: (input: any) => HookJSONOutput | void | Promise<HookJSONOutput | void>, matcher?: string) => [{ ...(matcher ? { matcher } : {}), hooks: [hook as HookCallback] }];
export const specific = (hookEventName: string, value: Record<string, unknown>): HookJSONOutput => ({ hookSpecificOutput: { hookEventName, ...value } });
export const resultOf = (messages: SDKMessage[]): any => messages.findLast((message) => message.type === "result");
/** The tool uses of the root's messages, or of the sub-agent a call started. */
export const toolUses = (messages: SDKMessage[], parent: string | null = null): any[] => messages.flatMap((message) => message.type === "assistant" && message.parent_tool_use_id === parent ? message.message.content.filter((block) => block.type === "tool_use") : []);
export const toolResults = (messages: SDKMessage[]): any[] => messages.filter((message) => message.type === "user" && message.isSynthetic === true && message.tool_use_result !== undefined);
