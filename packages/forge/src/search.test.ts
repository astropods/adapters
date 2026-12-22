import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { glob, grep, ripgrepPath, searchText } from "./search.js";

let installed = true;
try { ripgrepPath(); } catch { installed = false; }
let cwd = "";
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), "adapter-search-")));
  await mkdir(join(cwd, "src"));
  await mkdir(join(cwd, ".git"));
  await writeFile(join(cwd, "src", "one.ts"), "const needle = true;\nconst other = false;\n");
  await writeFile(join(cwd, "src", "two.ts"), "// NEEDLE\n");
  await writeFile(join(cwd, "notes.txt"), "needle\n");
  await writeFile(join(cwd, ".git", "config"), "needle\n");
  await utimes(join(cwd, "src", "one.ts"), new Date(), new Date(Date.now() - 60_000));
});
afterEach(() => rm(cwd, { recursive: true, force: true }));
describe.skipIf(!installed)("search with ripgrep", () => {
  test("Glob finds files by name, relative to the working directory", async () => {
    expect(await glob({ pattern: "**/*.ts" }, { cwd })).toMatchObject({ filenames: ["src/one.ts", "src/two.ts"], numFiles: 2, truncated: false });
    expect(await glob({ pattern: "*.ts", path: "src" }, { cwd })).toMatchObject({ numFiles: 2 });
    expect(await glob({ pattern: "*.md" }, { cwd })).toMatchObject({ filenames: [], numFiles: 0 });
    for (const pattern of ["/etc/*", "../*", "a/../../*"]) await expect(glob({ pattern }, { cwd })).rejects.toThrow("relative to `path`");
    await expect(glob({ pattern: "*", path: "absent" }, { cwd })).rejects.toThrow("Path does not exist: absent");
  });
  test("Glob stops at 100 files and says so", async () => {
    await Promise.all(Array.from({ length: 120 }, (_, index) => writeFile(join(cwd, `f${index}.md`), "")));
    const found = await glob({ pattern: "*.md" }, { cwd });
    expect(found).toMatchObject({ numFiles: 100, truncated: true });
    expect(searchText("Glob", found)).toContain("truncated");
  });
  test("Grep has the SDK's three modes", async () => {
    expect(await grep({ pattern: "needle", "-i": true }, { cwd })).toEqual({ mode: "files_with_matches", filenames: expect.arrayContaining(["src/two.ts", "src/one.ts", "notes.txt"]), numFiles: 3 });
    expect((await grep({ pattern: "needle", glob: "*.ts" }, { cwd })).filenames).toEqual(["src/one.ts"]);
    expect(await grep({ pattern: "needle", output_mode: "content", type: "ts" }, { cwd })).toMatchObject({ content: "src/one.ts:1:const needle = true;", numLines: 1 });
    expect((await grep({ pattern: "needle", output_mode: "content", type: "ts", "-A": 1, "-n": false }, { cwd })).content).toBe("src/one.ts:const needle = true;\nsrc/one.ts-const other = false;");
    expect(await grep({ pattern: "needle", output_mode: "count" }, { cwd })).toMatchObject({ numFiles: 2, numMatches: 2 });
    expect((await grep({ pattern: "true;\\nconst", multiline: true }, { cwd })).numFiles).toBe(1);
  });
  test("Grep pages through results", async () => {
    await writeFile(join(cwd, "many.log"), Array.from({ length: 300 }, (_, index) => `line ${index}`).join("\n"));
    const page = await grep({ pattern: "line", output_mode: "content", glob: "*.log" }, { cwd });
    expect(page).toMatchObject({ numLines: 250, appliedLimit: 250 });
    expect(searchText("Grep", page)).toContain("Showing the first 250");
    expect(await grep({ pattern: "line", output_mode: "content", glob: "*.log", head_limit: 2, offset: 299 }, { cwd })).toMatchObject({ content: "many.log:300:line 299", appliedOffset: 299 });
  });
  test("a pattern is never an option, and a bad one is an error", async () => {
    expect((await grep({ pattern: "--files" }, { cwd })).numFiles).toBe(0);
    await expect(grep({ pattern: "(" }, { cwd })).rejects.toThrow("regex parse error");
  });
  test("a file that cannot be read does not hide the ones that can", async () => {
    await writeFile(join(cwd, "secret.txt"), "needle");
    await chmod(join(cwd, "secret.txt"), 0);
    expect((await grep({ pattern: "needle", glob: "*.txt" }, { cwd })).filenames).toContain("notes.txt");
  });
  test("a link out of the folder is not followed, and a cancel ends the search", async () => {
    await symlink("/etc", join(cwd, "out"));
    expect((await glob({ pattern: "**/hosts" }, { cwd })).filenames).toEqual([]);
    await expect(grep({ pattern: "x" }, { cwd, signal: AbortSignal.abort() })).rejects.toThrow("cancelled");
  });
});
test("forge's own ripgrep is used when there is none on PATH", async () => {
  const root = join(cwd, "forge");
  const libc = process.platform === "linux" ? "-gnu" : "";
  const bundled = join(root, "node_modules", "@postman-eng", `forge-rg-${process.platform}-${process.arch}${libc}`);
  await mkdir(join(bundled, "bin"), { recursive: true });
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "package.json"), "{}");
  await writeFile(join(root, "bin", "forge"), "");
  await writeFile(join(bundled, "package.json"), "{}");
  await writeFile(join(bundled, "bin", "rg"), "#!/bin/sh\n", { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = join(cwd, "src");
  try {
    expect(ripgrepPath(join(root, "bin", "forge"))).toBe(join(bundled, "bin", "rg"));
    expect(() => ripgrepPath()).toThrow("need ripgrep");
  } finally { process.env.PATH = PATH; }
});
test("a result a hook put in place reads like the tool's own", () => {
  expect(searchText("Glob", { filenames: ["a", "b"], numFiles: 2, truncated: false })).toBe("a\nb");
  expect(searchText("Grep", { mode: "files_with_matches", filenames: ["a"], numFiles: 1 })).toBe("Found 1 file\na");
  expect(searchText("Grep", { mode: "content", content: "" })).toBe("No matches found");
  expect(searchText("Glob", { filenames: [] })).toBe("No files found");
});
