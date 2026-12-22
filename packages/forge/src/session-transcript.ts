import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { QueryEnvironment } from "./environment.js";
import type { NormalizedOptions } from "./options.js";
import type { SDKMessage } from "./types/sdk.js";

/**
 * Where a query's transcripts are. Forge's own are what it resumes from. With `CLAUDE_CONFIG_DIR` set, a copy in the SDK's layout is kept
 * beside them, for hosts that archive, render or resume sessions from that folder.
 */
export type SessionTranscripts = {
  directory: string;
  path(sessionId: string): string;
  forgePath(sessionId: string): string;
  prepare(sessionId: string, resume?: string, fork?: boolean): void;
  append(message: SDKMessage): void;
  /** Resolves once every message given to `append` is on disk. */
  written(): Promise<void>;
};
export function sessionTranscripts(options: NormalizedOptions, environment: QueryEnvironment): SessionTranscripts {
  const configDir = (options.env ?? process.env).CLAUDE_CONFIG_DIR;
  const forge = (id: string) => join(environment.sessionDir, `${id}.jsonl`);
  if (!configDir || options.persistSession === false) {
    return { directory: environment.sessionDir, path: forge, forgePath: forge, prepare() {}, append() {}, written: () => Promise.resolve() };
  }
  const project = join(resolve(configDir), "projects", cwdSlug(options.cwd));
  const directory = join(project, "forge");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  environment.sessionDir = directory;
  environment.env.FORGE_SESSION_DIR = directory;
  const path = (id: string) => join(project, `${id}.jsonl`);
  const forgePath = (id: string) => join(directory, `${id}.jsonl`);
  let parent: string | null = null;
  let pending = "";
  let writing: Promise<void> = Promise.resolve();
  return {
    directory, path, forgePath,
    prepare(id, resume, fork) {
      if (resume && !existsSync(forgePath(resume))) throw new Error(`Cannot resume session ${resume}: ${forgePath(resume)} does not exist. Copy the "forge" folder along with the transcript beside it`);
      // Forge copies its own transcript for a fork, under the new id.
      if (resume && fork && existsSync(path(resume))) copyFileSync(path(resume), path(id));
      if (!existsSync(path(id))) writeFileSync(path(id), "", { mode: 0o600 });
    },
    append(message) {
      const session = "session_id" in message ? message.session_id : undefined;
      if (message.type === "stream_event" || !session) return;
      const uuid = message.uuid ?? null;
      const line = `${JSON.stringify({ ...claudeTranscriptMessage(message), parentUuid: parent, sessionId: session, cwd: options.cwd, isSidechain: "parent_tool_use_id" in message && message.parent_tool_use_id !== null, timestamp: new Date().toISOString() })}\n`;
      parent = uuid;
      const first = pending === "";
      pending += line;
      if (first) writing = writing.then(async () => { const text = pending; pending = ""; await appendFile(path(session), text, { mode: 0o600 }); });
    },
    written: () => writing,
  };
}
/** The SDK's name for a working directory's folder. */
export function cwdSlug(cwd: string): string { return resolve(cwd).replace(/[^A-Za-z0-9]/g, "-"); }
function claudeTranscriptMessage(message: Exclude<SDKMessage, { type: "stream_event" }>): Record<string, unknown> {
  if (message.type === "assistant" || message.type === "user") return { ...message };
  if (message.type === "result") {
    return { type: "system", subtype: "result", content: message.subtype === "success" ? message.result : message.errors.join("\n"), result: message, session_id: message.session_id, uuid: message.uuid };
  }
  return { ...message, content: message.subtype === "init" ? `forge session ${message.session_id}` : message.subtype };
}
