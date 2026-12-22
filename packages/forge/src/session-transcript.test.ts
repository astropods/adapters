import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueryEnvironment } from "./environment.js";
import { normalizeOptions } from "./options.js";
import { cwdSlug, sessionTranscripts } from "./session-transcript.js";
import type { SDKMessage } from "./types/sdk.js";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function layout() {
  const cwd = mkdtempSync(join(tmpdir(), "transcripts-"));
  const config = join(cwd, "claude");
  const options = normalizeOptions({ cwd, env: { CLAUDE_CONFIG_DIR: config } });
  const environment = createQueryEnvironment(options);
  cleanup.push(() => { environment.cleanup(); rmSync(cwd, { recursive: true, force: true }); });
  return { cwd, config, environment, transcripts: sessionTranscripts(options, environment) };
}
const [first, second] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
describe("transcripts in the SDK's layout", () => {
  test("are appended in order beside forge's own", async () => {
    const { cwd, config, environment, transcripts } = layout();
    expect(environment.env.FORGE_SESSION_DIR).toBe(join(config, "projects", cwdSlug(cwd), "forge"));
    transcripts.prepare(first);
    for (let index = 0; index < 50; index++) transcripts.append({ type: "user", message: { role: "user", content: `message ${index}` }, parent_tool_use_id: null, uuid: crypto.randomUUID(), session_id: first } as SDKMessage);
    transcripts.append({ type: "stream_event" } as SDKMessage);
    await transcripts.written();
    const lines = readFileSync(transcripts.path(first), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => line.message.content)).toEqual(Array.from({ length: 50 }, (_, index) => `message ${index}`));
    expect(lines[1].parentUuid).toBe(lines[0].uuid);
  });
  test("a fork copies the readable one and leaves forge's to forge", () => {
    const { transcripts } = layout();
    expect(() => transcripts.prepare(second, first, true)).toThrow("Cannot resume session");
    writeFileSync(transcripts.forgePath(first), "{}\n");
    writeFileSync(transcripts.path(first), "before\n");
    transcripts.prepare(second, first, true);
    expect(readFileSync(transcripts.path(second), "utf8")).toBe("before\n");
    expect(existsSync(transcripts.forgePath(second))).toBe(false);
  });
  test("a folder is named as the SDK names it", () => { expect(cwdSlug("/work/my_app.v2")).toBe("-work-my-app-v2"); });
});
