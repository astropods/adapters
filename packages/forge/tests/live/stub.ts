import { startStub, stubProfile } from "../../../../../forge/tests/stub-api.js";
import { query } from "../../src/index.js";
import { createSdkMcpServer, tool } from "../../src/mcp/tool.js";
import { z } from "zod";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const forgeBin = process.env.FORGE_BIN;
if (!forgeBin) throw new Error("FORGE_BIN must point at the forge PR build");
const stub = await startStub();
const root = await mkdtemp(join(tmpdir(), "forge-adapter-live-"));
try {
  const provider = stubProfile(stub.url);
  const server = createSdkMcpServer({ name: "demo", tools: [tool("echo", "Echo a required string", { text: z.string() }, async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }))] });
  const options = {
    cwd: root,
    env: { FORGE_STUB_KEY: "stub" },
    pathToForgeExecutable: forgeBin,
    permissionMode: "bypassPermissions" as const,
    allowDangerouslySkipPermissions: true,
    model: provider.model,
    mcpServers: { demo: server },
    __forgeTestProvider: {
      providerId: provider.provider,
      provider: { ...provider.providers[provider.provider], models: [{ id: provider.model, catalog: "anthropic/claude-opus-4-5" }] },
    },
    forge: { startupTimeoutMs: 30_000 },
  };
  const q = query({ prompt: "SAY:live-hello", options });
  const messages = [];
  for await (const message of q) messages.push(message);
  const result = messages.at(-1);
  if (result?.type !== "result" || result.subtype !== "success" || result.result !== "live-hello") throw new Error(`unexpected live text result ${JSON.stringify(messages)}`);
  const bash = query({ prompt: "RUN:printf live-bash", options });
  const bashMessages = [];
  for await (const message of bash) bashMessages.push(message);
  if (!bashMessages.some((m) => m.type === "user" && String(m.tool_use_result).includes("live-bash"))) throw new Error(`missing live Bash result ${JSON.stringify(bashMessages)}`);
  const mcp = query({ prompt: "SCRIPT:RUN:forge mcp list demo;;RUN:forge mcp schema demo echo;;RUN:forge mcp call demo echo '{\"text\":\"live-mcp\"}'", options });
  const mcpMessages = [];
  for await (const message of mcp) mcpMessages.push(message);
  if (!mcpMessages.some((m) => m.type === "assistant" && m.message.content.some((b) => b.type === "tool_use" && b.name === "mcp__demo__echo"))) throw new Error(`missing live MCP identity ${JSON.stringify(mcpMessages)}`);
  if (mcpMessages.some((m) => m.type === "user" && m.tool_use_result === "[interrupted]")) throw new Error(`duplicate interrupted tool result ${JSON.stringify(mcpMessages)}`);
  if (!mcpMessages.some((m) => m.type === "user" && JSON.stringify(m.tool_use_result).includes("echo:live-mcp"))) throw new Error(`missing live MCP result ${JSON.stringify(mcpMessages)}`);
  console.log(JSON.stringify({ text: result.result, bash: true, mcp: true, requests: stub.requests.length }));
} finally {
  await stub.close();
  await rm(root, { recursive: true, force: true });
}
