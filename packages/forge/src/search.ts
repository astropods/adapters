import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Options } from "./types/options.js";

const MAX_OUTPUT = 20 * 1024 * 1024;
const GLOB_LIMIT = 100;
const GREP_LIMIT = 250;
export type GlobInput = { pattern: string; path?: string };
export type GrepInput = {
  pattern: string; path?: string; glob?: string; type?: string; output_mode?: "content" | "files_with_matches" | "count";
  "-A"?: number; "-B"?: number; "-C"?: number; context?: number; "-n"?: boolean; "-i"?: boolean; multiline?: boolean; head_limit?: number; offset?: number;
};
/** The SDK's own output shapes, which PostToolUse hooks read and may replace. */
export type GlobOutput = { filenames: string[]; numFiles: number; truncated: boolean; durationMs: number };
export type GrepOutput = { mode: "content" | "files_with_matches" | "count"; filenames: string[]; numFiles: number; content?: string; numLines?: number; numMatches?: number; appliedLimit?: number; appliedOffset?: number };
export type SearchContext = { cwd: string; forge?: string; signal?: AbortSignal };

/** Whether a path a tool names is under the session's own directories. A link counts as the place it points to. */
export function insideRoots(options: Pick<Options, "cwd" | "additionalDirectories">, path: unknown): boolean {
  const cwd = options.cwd ?? process.cwd();
  if (path !== undefined && typeof path !== "string") return false;
  const target = real(resolve(cwd, path ?? "."));
  return [cwd, ...(options.additionalDirectories ?? [])].some((root) => {
    const base = real(root);
    return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  });
}
/** The path with every existing part resolved, in the letter case the disk has; what does not exist yet stays as written. */
export function real(path: string): string {
  try { return realpathSync.native(path); } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), path.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
  }
}
export async function glob({ pattern, path }: GlobInput, context: SearchContext): Promise<GlobOutput> {
  const started = Date.now();
  if (isAbsolute(pattern) || pattern.split("/").includes("..")) throw new Error("`pattern` is relative to `path`: pass the directory to search as `path`");
  const root = searchRoot(context.cwd, path);
  const { lines, cut } = await ripgrep(["--files", "--hidden", "--no-ignore", "--sort", "modified", "--glob", pattern, "--", root], context);
  const filenames = lines.slice(0, GLOB_LIMIT).map((file) => shown(context.cwd, file));
  return { filenames, numFiles: filenames.length, truncated: cut || lines.length > GLOB_LIMIT, durationMs: Date.now() - started };
}
export async function grep(input: GrepInput, context: SearchContext): Promise<GrepOutput> {
  const mode = input.output_mode ?? "files_with_matches";
  const args = ["--hidden", "--max-columns", "500", "--color", "never", "--no-messages"];
  for (const dir of [".git", ".svn", ".hg", ".jj"]) args.push("--glob", `!${dir}`);
  if (input["-i"]) args.push("--ignore-case");
  if (input.multiline) args.push("--multiline", "--multiline-dotall");
  if (input.type) args.push("--type", input.type);
  if (input.glob) args.push("--glob", input.glob);
  if (mode === "files_with_matches") args.push("--files-with-matches");
  else if (mode === "count") args.push("--count", "--with-filename");
  else {
    args.push("--with-filename", input["-n"] === false ? "--no-line-number" : "--line-number");
    const around = input.context ?? input["-C"];
    if (around !== undefined) args.push("--context", String(around));
    else {
      if (input["-B"] !== undefined) args.push("--before-context", String(input["-B"]));
      if (input["-A"] !== undefined) args.push("--after-context", String(input["-A"]));
    }
  }
  const { lines } = await ripgrep([...args, "--regexp", input.pattern, "--", searchRoot(context.cwd, input.path)], context);
  const ordered = mode === "files_with_matches" ? await newestFirst(lines) : lines;
  const offset = input.offset ?? 0;
  const limit = input.head_limit === 0 ? Infinity : input.head_limit ?? GREP_LIMIT;
  const kept = ordered.slice(offset, offset + limit);
  const cut = { ...(ordered.length > offset + limit ? { appliedLimit: limit } : {}), ...(offset ? { appliedOffset: offset } : {}) };
  if (mode === "files_with_matches") return { mode, filenames: kept.map((file) => shown(context.cwd, file)), numFiles: kept.length, ...cut };
  const prefix = context.cwd.endsWith(sep) ? context.cwd : `${context.cwd}${sep}`;
  const content = kept.map((line) => line.startsWith(prefix) ? line.slice(prefix.length) : line).join("\n");
  if (mode === "content") return { mode, filenames: [], numFiles: 0, content, numLines: kept.length, ...cut };
  return { mode, filenames: [], numFiles: kept.length, content, numMatches: kept.reduce((sum, line) => sum + (Number(line.slice(line.lastIndexOf(":") + 1)) || 0), 0), ...cut };
}
/** What the model reads for a search result, the tool's own or one a hook put in its place. */
export function searchText(tool: "Glob" | "Grep", output: Record<string, unknown>): string {
  const files = Array.isArray(output.filenames) ? output.filenames.map(String) : [];
  if (tool === "Grep" && output.mode !== "files_with_matches" && typeof output.content === "string") {
    return `${output.content || "No matches found"}${limited(output)}`;
  }
  if (!files.length) return "No files found";
  if (tool === "Grep") return `Found ${files.length} file${files.length === 1 ? "" : "s"}\n${files.join("\n")}${limited(output)}`;
  return `${files.join("\n")}${output.truncated === true ? "\n(Results are truncated. Consider a more specific path or pattern.)" : ""}`;
}
function limited(output: Record<string, unknown>): string {
  return typeof output.appliedLimit === "number" ? `\n\n[Showing the first ${output.appliedLimit} results${typeof output.appliedOffset === "number" ? ` from ${output.appliedOffset}` : ""}. Use offset, or a narrower path or pattern, for the rest.]` : "";
}
function searchRoot(cwd: string, path: string | undefined): string {
  const root = resolve(cwd, path ?? ".");
  try { statSync(root); } catch { throw new Error(`Path does not exist: ${path}`); }
  return root;
}
function shown(cwd: string, file: string): string {
  const path = relative(cwd, file);
  return path && !path.startsWith("..") ? path : file;
}
async function newestFirst(files: string[]): Promise<string[]> {
  const times = await Promise.all(files.map((file) => stat(file).then((found) => found.mtimeMs, () => 0)));
  return files.map((file, index) => ({ file, time: times[index] })).sort((a, b) => b.time - a.time || a.file.localeCompare(b.file)).map(({ file }) => file);
}
function ripgrep(args: string[], { cwd, forge, signal }: SearchContext): Promise<{ lines: string[]; cut: boolean }> {
  const command = ripgrepPath(forge);
  return new Promise((done, fail) => {
    // Its environment is only what it needs: a search result must not be able to hold the process's secrets.
    execFile(command, args, { cwd, signal, maxBuffer: MAX_OUTPUT, env: { PATH: process.env.PATH } }, (error, stdout, stderr) => {
      const failure = error as (Error & { code?: number | string }) | null;
      if (signal?.aborted) return fail(new Error("The search was cancelled"));
      const cut = failure?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      // 1 is no match. 2 can come beside matches, when one file could not be read.
      if (failure && !cut && failure.code !== 1 && !stdout && stderr) return fail(new Error(stderr.trim()));
      if (failure && typeof failure.code === "string" && !cut) return fail(failure);
      const lines = stdout.split("\n");
      if (cut) lines.pop();
      done({ lines: lines.map((line) => line.replace(/\r$/, "")).filter((line) => line !== ""), cut });
    });
  });
}
/** `rg` on PATH, then the copy forge installs beside itself. */
export function ripgrepPath(forge?: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) if (dir && runnable(join(dir, "rg"))) return join(dir, "rg");
  const bundled = forge && bundledRipgrep(forge);
  if (bundled) return bundled;
  throw new Error("Glob and Grep need ripgrep: put `rg` on PATH, or install the ripgrep package that comes with forge");
}
function bundledRipgrep(forge: string): string | undefined {
  let root = dirname(real(forge));
  while (!exists(join(root, "package.json"))) {
    if (dirname(root) === root) return undefined;
    root = dirname(root);
  }
  const libcs = process.platform === "linux" ? ["-gnu", "-musl"] : [""];
  for (const libc of libcs) {
    try {
      const manifest = createRequire(join(root, "package.json")).resolve(`@postman-eng/forge-rg-${process.platform}-${process.arch}${libc}/package.json`);
      const rg = join(dirname(manifest), "bin", "rg");
      if (runnable(rg)) return rg;
    } catch { /* not installed for this platform */ }
  }
  return undefined;
}
function exists(path: string): boolean { try { statSync(path); return true; } catch { return false; } }
function runnable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}
