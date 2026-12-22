import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { createSdkMcpServer, tool } from "../../src/mcp/tool.js";
import type { Options } from "../../src/types/options.js";

/**
 * Real forge over its real wire. Only the two ends that would cost money or touch a sandbox are stand-ins: the model answers from a
 * script in the prompt (forge's own tests/stub-script.ts says how), and the rule judge denies a call whose text says JUDGE-DENY.
 */
export const forgeBin = process.env.FORGE_BIN ?? resolve(import.meta.dir, "../../../../../forge/bin/forge");
export async function liveWorld() {
  const { startStub, stubProfile } = await import(join(dirname(dirname(forgeBin)), "tests", "stub-api.ts"));
  const stub = await startStub();
  const root = await realpath(await mkdtemp(join(tmpdir(), "forge-adapter-live-")));
  const judged: string[] = [];
  const judge = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const story = String(JSON.parse(body).messages.at(-1).content?.[0]?.text ?? JSON.parse(body).messages.at(-1).content);
    const proposed = story.slice(story.toLowerCase().lastIndexOf("proposed"));
    judged.push(proposed);
    const verdict = proposed.includes("JUDGE-DENY") ? { decision: "deny", label: "Unsafe", reason: "the rules do not allow it" } : { decision: "allow", label: "none", reason: "sandbox work" };
    const chunk = (value: object) => `data: ${JSON.stringify({ id: "judge", object: "chat.completion.chunk", created: 0, model: "global.moonshotai.kimi-k3.1", ...value })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${chunk({ choices: [{ index: 0, delta: { content: JSON.stringify(verdict) }, finish_reason: "stop" }] })}${chunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}data: [DONE]\n\n`);
  });
  await new Promise<void>((done) => judge.listen(0, "127.0.0.1", done));
  const profile = stubProfile(stub.url);
  const ran: Record<string, unknown>[] = [];
  const answer = (text: string) => ({ content: [{ type: "text" as const, text }] });
  const factory = () => createSdkMcpServer({ name: "factory", tools: [
    tool("bash", "Run a command in the sandbox", { command: z.string() }, async (input) => { ran.push(input); if (input.command.startsWith("wait")) await Bun.sleep(Number(input.command.slice(5))); return input.command === "fail" ? { ...answer("exit 1"), isError: true } : answer(`sandbox ran: ${input.command}`); }),
    tool("read", "Read a sandbox file", { file_path: z.string() }, async (input) => { ran.push(input); return answer("sandbox contents"); }),
  ] });
  return {
    root, stub, ran, judged,
    /** The options a factory gives: its tools in place of forge's, everything judged by its rules, nobody to ask. */
    options(overrides: Options = {}): Options {
      return {
        cwd: root, pathToForgeExecutable: forgeBin, permissionMode: "auto", permissionPrompts: "none", tools: ["Glob", "Grep", "Agent"],
        toolAliases: { Bash: "mcp__factory__bash", Read: "mcp__factory__read" }, mcpServers: { factory: factory() },
        agents: { reviewer: { description: "Reviews a change", prompt: "Use only the sandbox.", tools: ["mcp__factory__bash", "Grep"] } },
        settings: { autoMode: { allow: ["Local work: sandbox work"], soft_deny: ["$defaults"], hard_deny: ["$defaults"], environment: ["a test"] } },
        ...overrides,
        env: { PATH: process.env.PATH, HOME: root, FORGE_STUB_KEY: "stub", FORGE_TEST: "1", NODE_ENV: "test", FORGE_TEST_RULE_JUDGE_PROVIDER: "judge", ...overrides.env },
        forge: { startupTimeoutMs: 30_000, sessionDir: join(root, "sessions"), ...overrides.forge },
        __forgeTestProvider: { providerId: profile.provider, provider: {
          ...profile.providers[profile.provider], models: [{ id: profile.model, catalog: "anthropic/claude-opus-4-5", efforts: ["auto", "high"] }],
          judge: { kind: "openai", baseURL: `http://127.0.0.1:${(judge.address() as AddressInfo).port}/v1`, apiKey: "stub", apiKeyEnv: "FORGE_STUB_KEY", models: [{ id: "global.moonshotai.kimi-k3.1", efforts: ["auto", "high"], max_output: 4096 }] },
        } },
      };
    },
    /** Every event of every session, the sub-agents' too. */
    async events(): Promise<any[]> {
      const dir = join(root, "sessions");
      const files = await readdir(dir).catch(() => [] as string[]);
      return (await Promise.all(files.filter((name) => name.endsWith(".jsonl")).map((name) => readFile(join(dir, name), "utf8")))).flatMap((text) => text.split("\n").filter(Boolean).map((line) => JSON.parse(line)));
    },
    async close(): Promise<void> {
      await stub.close();
      judge.closeAllConnections();
      await new Promise<void>((done) => judge.close(() => done()));
      await rm(root, { recursive: true, force: true });
    },
  };
}
export type LiveWorld = Awaited<ReturnType<typeof liveWorld>>;
