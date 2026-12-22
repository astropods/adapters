import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { QueryEnvironment } from "./environment.js";
import type { NormalizedOptions } from "./options.js";
import type { SDKMessage } from "./types/sdk.js";

/** Forge's source of truth plus the Claude-shaped projection Factory archives and renders. */
export type SessionTranscripts = {
  directory: string;
  path(sessionId: string): string;
  forgePath(sessionId: string): string;
  prepare(sessionId: string, resume?: string, fork?: boolean): void;
  append(message: SDKMessage): Promise<void> | void;
};
export function claudeSessionLayout(options: NormalizedOptions, environment: QueryEnvironment): SessionTranscripts {
  const configDir = options.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR;
  if (!configDir) {
    return {
      directory: environment.sessionDir,
      path: (id) => join(environment.sessionDir, `${id}.jsonl`),
      forgePath: (id) => join(environment.sessionDir, `${id}.jsonl`),
      prepare() {},
      append() {},
    };
  }
  const project = join(resolve(configDir), "projects", cwdSlug(options.cwd));
  const directory = join(project, "forge");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const writes = new Map<string, Promise<void>>();
  return {
    directory,
    path: (id) => join(project, `${id}.jsonl`),
    forgePath: (id) => join(directory, `${id}.jsonl`),
    prepare(id, resume, fork) {
      const path = join(project, `${id}.jsonl`);
      if (resume) {
        const source = join(directory, `${resume}.jsonl`);
        if (!existsSync(source)) throw new Error(`Cannot resume forge session ${resume}: ${source} does not exist beside the copied Claude transcript`);
        if (fork) {
          // Forge owns the fork: session/new rewrites lineage and ids, and rejects
          // a destination that already exists. Only the Claude rendering is copied here.
          const prior = join(project, `${resume}.jsonl`);
          if (existsSync(prior)) copyFileSync(prior, path);
        }
      }
      if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
    },
    append(message) {
      if (message.type === "stream_event") return;
      const session = "session_id" in message ? message.session_id : undefined;
      if (!session) return;
      const projected = claudeTranscriptMessage(message);
      const line = `${JSON.stringify(projected)}\n`;
      const path = join(project, `${session}.jsonl`);
      // One atomic replacement prevents a writer/reader pair from observing a
      // partial line while Factory copies a transcript for its next run.
      const temporary = join(project, `.${session}.${process.pid}.tmp`);
      const write = (writes.get(session) ?? Promise.resolve()).then(() => {
        const previous = existsSync(path) ? readFileSync(path, "utf8") : "";
        writeFileSync(temporary, `${previous}${line}`, { mode: 0o600 });
        renameSync(temporary, path);
      });
      writes.set(session, write.catch(() => {}));
      return write;
    },
  };
}
export function configureClaudeSessionEnvironment(options: NormalizedOptions, environment: QueryEnvironment, transcripts: SessionTranscripts): void {
  if (transcripts.directory === environment.sessionDir) return;
  environment.sessionDir = transcripts.directory;
  environment.env.FORGE_SESSION_DIR = transcripts.directory;
  environment.transcriptPath = transcripts.path;
  // Keep the caller's persistent Claude directory; environment cleanup owns only
  // its temporary FORGE_HOME and, for ephemeral sessions, its original session dir.
  environment.env.CLAUDE_CONFIG_DIR = options.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR;
  // Config was written before this override; preserve the new directory for any
  // forge implementation that reads it from config rather than its environment.
  environment.config.sessionDir = transcripts.directory;
}
export function cwdSlug(cwd: string): string {
  const resolved = resolve(cwd);
  const slug = resolved.replace(/[^A-Za-z0-9_-]/g, "-");
  return slug || "-";
}
function claudeTranscriptMessage(message: Exclude<SDKMessage, { type: "stream_event" }>): Record<string, unknown> {
  const timestamp = new Date().toISOString();
  if (message.type === "assistant" || message.type === "user") {
    return { ...message, timestamp, parentUuid: null };
  }
  if (message.type === "result") {
    return {
      type: "system",
      subtype: "result",
      content: message.subtype === "success" ? message.result : message.errors.join("\n"),
      result: message,
      session_id: message.session_id,
      uuid: message.uuid,
      timestamp,
    };
  }
  return { ...message, content: message.subtype === "init" ? `forge session ${message.session_id}` : message.subtype, timestamp };
}
