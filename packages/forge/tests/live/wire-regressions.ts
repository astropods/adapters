import { startStub, stubProfile } from "../../../../../forge/tests/stub-api.js";
import { query } from "../../src/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const stub = await startStub();
const root = await mkdtemp(join(tmpdir(), "forge-wire-regression-"));
try {
  const profile = stubProfile(stub.url);
  const options = {
    cwd: root,
    pathToForgeExecutable: process.env.FORGE_BIN!,
    permissionMode: "bypassPermissions" as const,
    allowDangerouslySkipPermissions: true,
    model: profile.model,
    env: { FORGE_STUB_KEY: "stub" },
    includePartialMessages: true,
    __forgeTestProvider: {
      providerId: profile.provider,
      provider: { ...profile.providers[profile.provider], models: [{ id: profile.model, catalog: "anthropic/claude-opus-4-5" }] },
    },
    forge: { startupTimeoutMs: 30_000 },
  };
  const messages = [];
  for await (const message of query({ prompt: "SCRIPT:RUN:printf first;;RUN:printf second", options })) messages.push(message);
  const toolMessages = messages.filter((m: any) => m.type === "assistant" && m.message.content.some((b: any) => b.type === "tool_use"));
  if (toolMessages.length !== 2) throw new Error(`expected two tool messages: ${JSON.stringify(messages)}`);
  if (toolMessages[0].message.id === toolMessages[1].message.id) throw new Error("tool-only replies shared a message id");
  const complete = messages.filter((m: any) => m.type === "assistant");
  if (!complete.length || !messages.some((m: any) => m.type === "stream_event")) throw new Error("partial and complete messages did not coexist");
  const result: any = messages.at(-1);
  console.log(JSON.stringify({ toolMessages: toolMessages.length, cost: result.total_cost_usd, subtypes: result.subtype }));
} finally { await stub.close(); await rm(root, { recursive: true, force: true }); }
