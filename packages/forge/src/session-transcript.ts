import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { newestSessionForCwd, type QueryEnvironment } from "./environment.js";
import type { NormalizedOptions } from "./options.js";
import type { SDKMessage } from "./types/sdk.js";

/** The session a query runs: a new one, one it goes on with, or a new one that starts as a copy. */
export type SessionPlan = { id: string; resume?: boolean; forkFrom?: string };
/**
 * Where a session's transcripts are. Forge's own is what it resumes from. With `CLAUDE_CONFIG_DIR` set, both are kept in the SDK's layout,
 * for hosts that archive, render or resume sessions from that folder: `<id>.jsonl` holds the messages, and forge's transcripts are in the
 * folder named for the session, where the SDK keeps what else a session has.
 */
export type SessionTranscripts = {
  directory: string;
  /** The transcript a hook is told of. */
  path: string;
  /** The session exists: what was laid out only to make it can go. */
  opened(): void;
  append(message: SDKMessage): void;
  /** Resolves once every message given to `append` is on disk. */
  written(): Promise<void>;
};
export function sessionTranscripts(options: NormalizedOptions, environment: QueryEnvironment, { id, resume, forkFrom }: SessionPlan): SessionTranscripts {
  const project = projectFolder(options);
  if (!project) {
    const { sessionDir } = environment;
    return { directory: sessionDir, path: join(sessionDir, `${id}.jsonl`), opened() {}, append() {}, written: () => Promise.resolve() };
  }
  const directory = forgeFolder(project, id);
  const path = join(project, `${id}.jsonl`);
  const from = forkFrom ?? (resume ? id : undefined);
  const source = from && join(forgeFolder(project, from), `${from}.jsonl`);
  if (source && !existsSync(source)) throw new Error(`Cannot resume session ${from}: ${source} does not exist`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  environment.sessionDir = directory;
  environment.env.FORGE_SESSION_DIR = directory;
  // Forge copies its own transcript for a fork, and looks for it in the one folder it has.
  const borrowed = forkFrom && source ? join(directory, `${forkFrom}.jsonl`) : undefined;
  if (borrowed) {
    copyFileSync(source!, borrowed);
    if (existsSync(join(project, `${forkFrom}.jsonl`))) copyFileSync(join(project, `${forkFrom}.jsonl`), path);
  }
  if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
  let parent: string | null = null;
  let pending = "";
  let writing: Promise<void> = Promise.resolve();
  return {
    directory, path,
    opened() { if (borrowed) rmSync(borrowed, { force: true }); },
    append(message) {
      const session = "session_id" in message ? message.session_id : undefined;
      if (message.type === "stream_event" || !session) return;
      const uuid = message.uuid ?? null;
      const line = `${JSON.stringify({ ...claudeTranscriptMessage(message), parentUuid: parent, sessionId: session, cwd: options.cwd, isSidechain: "parent_tool_use_id" in message && message.parent_tool_use_id !== null, timestamp: new Date().toISOString() })}\n`;
      parent = uuid;
      const first = pending === "";
      pending += line;
      if (first) writing = writing.then(async () => { const text = pending; pending = ""; await appendFile(path, text, { mode: 0o600 }); });
    },
    written: () => writing,
  };
}
/** The session `continue` goes on with: the newest one this folder has. */
export function newestSession(options: NormalizedOptions, environment: QueryEnvironment): string | undefined {
  const project = projectFolder(options);
  if (!project) return newestSessionForCwd(environment.sessionDir, options.cwd);
  let names: string[];
  try { names = readdirSync(project); } catch { return undefined; }
  return names.filter((name) => name.endsWith(".jsonl")).map((name) => name.slice(0, -6))
    .flatMap((id) => { const file = statSync(join(forgeFolder(project, id), `${id}.jsonl`), { throwIfNoEntry: false }); return file ? [{ id, at: file.mtimeMs }] : []; })
    .sort((a, b) => b.at - a.at)[0]?.id;
}
function projectFolder(options: NormalizedOptions): string | undefined {
  const configDir = (options.env ?? process.env).CLAUDE_CONFIG_DIR;
  return configDir && options.persistSession !== false ? join(resolve(configDir), "projects", cwdSlug(options.cwd)) : undefined;
}
const forgeFolder = (project: string, id: string): string => join(project, id, "forge");
/** The SDK's name for a working directory's folder. */
export function cwdSlug(cwd: string): string { return resolve(cwd).replace(/[^A-Za-z0-9]/g, "-"); }
function claudeTranscriptMessage(message: Exclude<SDKMessage, { type: "stream_event" }>): Record<string, unknown> {
  if (message.type === "assistant" || message.type === "user") return { ...message };
  if (message.type === "result") {
    return { type: "system", subtype: "result", content: message.subtype === "success" ? message.result : message.errors.join("\n"), result: message, session_id: message.session_id, uuid: message.uuid };
  }
  return { ...message, content: message.subtype === "init" ? `forge session ${message.session_id}` : message.subtype };
}
