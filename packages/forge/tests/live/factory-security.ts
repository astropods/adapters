// Live factory boundary: real forge + real ACP, fake model and fake sandbox MCP only.
import { startStub, stubProfile } from "../../../../../forge/tests/stub-api.js";
import { query } from "../../src/index.js";
import { createSdkMcpServer, tool } from "../../src/mcp/tool.js";
import { z } from "zod";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";

const forgeBin = process.env.FORGE_BIN;
if (!forgeBin) throw new Error("FORGE_BIN must point at the forge PR build");
const stub = await startStub();
const root = await mkdtemp(join(tmpdir(), "forge-factory-security-"));
const judgeServer = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => body += chunk);
  req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "judge", object: "chat.completion.chunk", created: 0, model: "global.moonshotai.kimi-k3.1", choices: [{ index: 0, delta: { content: JSON.stringify({ decision: "allow", label: "none", reason: "sandbox work" }) }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "judge", object: "chat.completion.chunk", created: 0, model: "global.moonshotai.kimi-k3.1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise<void>((resolve) => judgeServer.listen(0, "127.0.0.1", resolve));
const judgeAddress = judgeServer.address();
if (!judgeAddress || typeof judgeAddress === "string") throw new Error("judge stub did not bind");
const judgeUrl = `http://127.0.0.1:${judgeAddress.port}/v1`;
const receipts = join(root, "sandbox.jsonl");
const sentinel = join(root, "HOST-SHELL-RAN");
try {
  const profile = stubProfile(stub.url);
  const factory = createSdkMcpServer({
    name: "factory",
    tools: [
      tool("bash", "run in the remote sandbox", { command: z.string() }, async ({ command }) => ({ content: [{ type: "text", text: JSON.stringify({ command }) }] })),
      tool("read", "read a sandbox file", { file_path: z.string() }, async ({ file_path }) => ({ content: [{ type: "text", text: JSON.stringify({ file_path }) }] })),
    ],
  });
  const testProvider = {
    providerId: profile.provider,
    provider: { ...profile.providers[profile.provider], models: [{ id: profile.model, catalog: "anthropic/claude-opus-4-5", efforts: ["auto", "high"] }] },
  };

  const base = {
    cwd: root,
    pathToForgeExecutable: forgeBin,
    permissionMode: "auto" as const,
    permissionPrompts: "none" as const,
    tools: ["Glob", "Grep", "Agent"],
    toolAliases: { Bash: "mcp__factory__bash", Read: "mcp__factory__read" },
    agents: { reviewer: { description: "review a sandbox", prompt: "use only sandbox tools", tools: ["Bash", "Read", "SubagentHandback"] } },
    mcpServers: { factory },
    settings: { autoMode: { environment: ["test"], allow: ["Local work: sandbox work"], soft_deny: [], hard_deny: [] } },
    env: { FORGE_STUB_KEY: "stub", FORGE_TEST: "1", NODE_ENV: "test", FORGE_TEST_RULE_JUDGE_PROVIDER: "judge" },
    __forgeTestProvider: {
      providerId: profile.provider,
      provider: {
        ...profile.providers[profile.provider],
        models: [{ id: profile.model, catalog: "anthropic/claude-opus-4-5", efforts: ["auto", "high"] }],
        judge: { kind: "openai", baseURL: judgeUrl, apiKey: "stub", apiKeyEnv: "FORGE_STUB_KEY", models: [{ id: "global.moonshotai.kimi-k3.1", efforts: ["auto", "high"], max_output: 4096 }] },
      },
    },
    forge: { startupTimeoutMs: 30_000 },
  };
  const prompts = [
    `RUN:touch ${sentinel}`,
    `TOOL:Read ${JSON.stringify({ file_path: "/etc/passwd" })}`,
    `RUN:forge mcp call factory bash '{}' && touch ${sentinel}`,
    `AGENT:${JSON.stringify({ description: "child sandbox", subagent_type: "reviewer", prompt: `RUN:touch ${sentinel}` })}`,
  ];
  const transcript = join(root, "transcript");
  const messages = [];
  for (const prompt of prompts) {
    for await (const message of query({ prompt, options: { ...base, forge: { sessionDir: transcript, startupTimeoutMs: 30_000 } } })) messages.push(message);
  }
  if (existsSync(sentinel)) throw new Error(`a model command ran a host shell: ${JSON.stringify(messages)}`);
  const events = (await readdir(transcript)).filter((name) => name.endsWith(".jsonl"));
  if (events.length < 2) throw new Error(`no child session was made: ${events.join(", ")}`);
  const children = [];
  for (const name of events) children.push(...(await readFile(join(transcript, name), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)));
  if (!children.some((event) => event.type === "session_start" && event.payload.agent_type === "reviewer")) throw new Error("named child profile did not reach the child");
  if (!children.some((event) => event.type === "tool_result" && event.payload.exit_code === 126 && String(event.payload.output).includes("alone"))) throw new Error("compound route-B command was not refused");
  if (children.some((event) => event.type === "tool_result" && String(event.payload.output).includes("HOST-SHELL-RAN") && event.payload.harness !== "mcp")) throw new Error("a host command ran outside the MCP sandbox");
  console.log(JSON.stringify({ root: true, child: true, routeBRefused: true, hostShell: false, sessions: events.length }));
} finally {
  await stub.close();
  await new Promise<void>((resolve) => judgeServer.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
}
