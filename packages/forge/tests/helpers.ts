import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { Options } from "../src/types/options.js";
import type { Query, SDKMessage } from "../src/types/sdk.js";
import { query } from "../src/index.js";

export const fakeForge = fileURLToPath(new URL("./fixtures/fake-forge/forge", import.meta.url));
export async function world(scenario = "text") {
  const root = await mkdtemp(join(tmpdir(), "adapter-forge-test-"));
  const previous = process.env.FAKE_FORGE_SCENARIO;
  process.env.FAKE_FORGE_SCENARIO = scenario;
  process.env.FAKE_FORGE_COUNTER_FILE = join(root, "fake-turns.json");
  return {
    root,
    options(overrides: Options = {}): Options {
      return {
        cwd: root,
        pathToForgeExecutable: fakeForge,
        persistSession: false,
        forge: { startupTimeoutMs: 3_000, ...overrides.forge },
        ...overrides,
      };
    },
    async cleanup() {
      if (previous === undefined) delete process.env.FAKE_FORGE_SCENARIO;
      else process.env.FAKE_FORGE_SCENARIO = previous;
      delete process.env.FAKE_FORGE_COUNTER_FILE;
      await rm(root, { recursive: true, force: true });
    },
  };
}
export async function collect(q: Query): Promise<SDKMessage[]> {
  const messages: SDKMessage[] = [];
  try { for await (const message of q) messages.push(message); }
  finally { q.close(); }
  return messages;
}
