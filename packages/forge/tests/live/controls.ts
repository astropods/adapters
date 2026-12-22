import { startStub, stubProfile } from "../../../../../forge/tests/stub-api.js";
import { query } from "../../src/index.js";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const forgeBin = process.env.FORGE_BIN;
if (!forgeBin) throw new Error("FORGE_BIN is required");
const stub = await startStub();
const root = await mkdtemp(join(tmpdir(), "forge-adapter-controls-"));
try {
  const profile = stubProfile(stub.url);
  const options = {
    cwd: root,
    pathToForgeExecutable: forgeBin,
    model: profile.model,
    env: { FORGE_STUB_KEY: "stub" },
    __forgeTestProvider: {
      providerId: profile.provider,
      provider: { ...profile.providers[profile.provider], models: [{ id: profile.model, catalog: "anthropic/claude-opus-4-5" }] },
    },
    forge: { sessionDir: join(root, "sessions"), startupTimeoutMs: 30_000 },
  };
  const deniedReasons: string[] = [];
  const denied = query({ prompt: "RUN:rm -rf /tmp/not-a-real-target", options: { ...options, canUseTool: async () => ({ behavior: "deny" as const, message: "factory denied this command" }) } });
  for await (const message of denied) {
    if (message.type === "user") deniedReasons.push(String(message.tool_use_result));
  }
  if (!deniedReasons.some((text) => text.includes("factory denied this command"))) throw new Error(`denial reason did not reach tool result: ${JSON.stringify(deniedReasons)}`);
  const first = query({ prompt: "SAY:first-turn", options });
  let sessionId = "";
  for await (const message of first) if (message.type === "system") sessionId = message.session_id;
  const resumed = query({ prompt: "SAY:resumed-turn", options: { ...options, resume: sessionId } });
  let resumedResult: any;
  for await (const message of resumed) if (message.type === "result") resumedResult = message;
  if (resumedResult?.result !== "resumed-turn" || resumedResult.session_id !== sessionId) throw new Error(`resume failed ${JSON.stringify(resumedResult)}`);
  const controlled = query({ prompt: "SAY:controls", options });
  await controlled.setPermissionMode("plan");
  await controlled.setModel(profile.model);
  let modelChangeRefused = false;
  try { await controlled.setModel("another-model"); } catch (error) { modelChangeRefused = (error as { code?: number }).code === -32602; }
  if (!modelChangeRefused) throw new Error("changing model did not fail as reserved by forge");
  for await (const _message of controlled) {}
  const files = await readdir(join(root, "sessions"));
  if (!files.some((name) => name.startsWith(sessionId))) throw new Error("transcript was not persisted");
  console.log(JSON.stringify({ denied: true, resumed: true, controls: true }));
} finally {
  await stub.close();
  await rm(root, { recursive: true, force: true });
}
