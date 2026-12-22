import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createQueryEnvironment } from "./environment.js";
import { normalizeOptions } from "./options.js";
import { cwdSlug, newestSession, sessionTranscripts } from "./session-transcript.js";
import type { SDKMessage } from "./types/sdk.js";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const [first, second] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
function folder() {
  const cwd = mkdtempSync(join(tmpdir(), "transcripts-"));
  const options = normalizeOptions({ cwd, env: { CLAUDE_CONFIG_DIR: join(cwd, "claude") } });
  const environment = createQueryEnvironment(options);
  cleanup.push(() => { environment.cleanup(); rmSync(cwd, { recursive: true, force: true }); });
  const project = join(cwd, "claude", "projects", cwdSlug(cwd));
  /** A session as an earlier run left it. */
  const left = (id: string) => { mkdirSync(join(project, id, "forge"), { recursive: true }); writeFileSync(join(project, id, "forge", `${id}.jsonl`), "{}\n"); writeFileSync(join(project, `${id}.jsonl`), "before\n"); };
  return { options, environment, project, left };
}
describe("transcripts in the SDK's layout", () => {
  test("messages are appended in order, and everything a session has is named for it", async () => {
    const { options, environment, project } = folder();
    const transcripts = sessionTranscripts(options, environment, { id: first });
    expect(environment.env.FORGE_SESSION_DIR).toBe(join(project, first, "forge"));
    for (let index = 0; index < 50; index++) transcripts.append({ type: "user", message: { role: "user", content: `message ${index}` }, parent_tool_use_id: null, uuid: crypto.randomUUID(), session_id: first } as SDKMessage);
    transcripts.append({ type: "stream_event" } as SDKMessage);
    await transcripts.written();
    const lines = readFileSync(transcripts.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => line.message.content)).toEqual(Array.from({ length: 50 }, (_, index) => `message ${index}`));
    expect(lines[1].parentUuid).toBe(lines[0].uuid);
    expect(readdirSync(project).every((name) => name.startsWith(first))).toBe(true);
  });
  test("a fork borrows the first session's transcript only until it is made", () => {
    const { options, environment, project, left } = folder();
    expect(() => sessionTranscripts(options, environment, { id: second, forkFrom: first })).toThrow("Cannot resume session");
    left(first);
    const transcripts = sessionTranscripts(options, environment, { id: second, forkFrom: first });
    expect(readFileSync(transcripts.path, "utf8")).toBe("before\n");
    expect(existsSync(join(transcripts.directory, `${first}.jsonl`))).toBe(true);
    transcripts.opened();
    expect(readdirSync(transcripts.directory)).toEqual([]);
    expect(existsSync(join(project, first, "forge", `${first}.jsonl`))).toBe(true);
  });
  test("continue takes the newest session the folder has", async () => {
    const { options, environment, left } = folder();
    expect(newestSession(options, environment)).toBeUndefined();
    left(first);
    await Bun.sleep(20);
    left(second);
    expect(newestSession(options, environment)).toBe(second);
    expect(dirname(sessionTranscripts(options, environment, { id: second, resume: true }).directory)).toEndWith(second);
  });
  test("a folder is named as the SDK names it", () => { expect(cwdSlug("/work/my_app.v2")).toBe("-work-my-app-v2"); });
});
