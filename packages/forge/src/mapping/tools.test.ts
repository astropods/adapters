import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { toolRuleMatches } from "./tools.js";

const bash = (rule: string, command: string, kind?: "allow" | "deny") => toolRuleMatches(rule, "Bash", { command }, kind);
test("a rule names a tool, a server or a command", () => {
  expect(toolRuleMatches("Bash", "Bash", {})).toBe(true);
  expect(toolRuleMatches("mcp__demo__echo", "mcp__demo__echo", {})).toBe(true);
  expect(toolRuleMatches("mcp__demo", "mcp__demo__echo", {})).toBe(true);
  expect(toolRuleMatches("mcp__demo__*", "mcp__demo__echo", {})).toBe(true);
  expect(toolRuleMatches("mcp__de", "mcp__demo__echo", {})).toBe(false);
  expect(toolRuleMatches("mcp__demo__ec", "mcp__demo__echo", {})).toBe(false);
  expect(toolRuleMatches("Edit(src/*)", "Edit", { file_path: "src/a.ts" })).toBe(true);
});
test("an allow covers one plain command and nothing joined to it", () => {
  expect(bash("Bash(npm test:*)", "npm test -- --watch")).toBe(true);
  expect(bash("Bash(npm test *)", "npm test a")).toBe(true);
  expect(bash("Bash(git push)", "git push origin")).toBe(false);
  for (const command of ["npm testevil", "npm test; rm x", "npm test && rm x", "npm test | sh", "npm test > /etc/x", "npm test `rm x`", "npm test $(rm x)", "npm test\nrm x", "npm test & rm x"]) expect(bash("Bash(npm test:*)", command)).toBe(false);
});
test("a deny finds its command in any part of a line", () => {
  for (const command of ["rm x", "ls; rm x", "ls && rm x", "ls | rm x", "echo $(rm x)", "echo `rm x`", "ls\nrm x"]) expect(bash("Bash(rm:*)", command, "deny")).toBe(true);
  expect(bash("Bash(rm:*)", "echo rm", "deny")).toBe(false);
});
test("a path rule covers the place, however the path to it is written", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-rules-")));
  const cwd = join(root, "work");
  for (const dir of ["work/src/deep", "outside"]) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ["work/.env", "work/src/a.ts", "outside/key"]) writeFileSync(join(root, file), "");
  symlinkSync(join(root, "outside"), join(cwd, "link"));
  symlinkSync(cwd, join(root, "alias"));
  const read = (rule: string, path: string, kind: "allow" | "deny", from = cwd) => toolRuleMatches(`Read(${rule})`, "Read", { file_path: path }, kind, from);
  for (const path of [".env", "./.env", join(cwd, ".env"), "src/../.env", "src/.env", join(root, "alias/.env")]) expect([path, read(".env", path, "deny")]).toEqual([path, true]);
  for (const path of [".env.example", "env", "src/a.ts"]) expect(read(".env", path, "deny")).toBe(false);
  for (const rule of ["src", "src/", "/src/**", "./src/*", `/${cwd}/src/**`, "**/a.ts", "*.ts"]) expect([rule, read(rule, "src/a.ts", "deny")]).toEqual([rule, true]);
  expect(read(`/${root}/outside/**`, "link/key", "deny")).toBe(true);
  expect(read("~/.ssh/**", join(homedir(), ".ssh/id"), "deny")).toBe(true);
  // An allow rule is for the place it names, and nothing a path or a link leads out to.
  for (const path of ["src/a.ts", join(cwd, "src/deep/b.ts")]) expect(read("src/**", path, "allow")).toBe(true);
  expect(read("src/**", "src/a.ts", "allow", join(root, "alias"))).toBe(true);
  for (const path of ["src/../.env", "../outside/key", "/etc/passwd"]) expect([path, read("src/*", path, "allow")]).toEqual([path, false]);
  expect(read("*", "link/key", "allow")).toBe(false);
  // An MCP server's folders are its own.
  const mcp = (path: string, kind: "allow" | "deny") => toolRuleMatches("mcp__box__read(/work/*)", "mcp__box__read", { path }, kind, cwd);
  expect([mcp("/work/a", "allow"), mcp("/work/../etc/passwd", "allow"), mcp("/work/x/../a", "deny")]).toEqual([true, false, true]);
});
test("a rule may name a sub-agent's type or a skill", () => {
  const agent = (rule: string, input: Record<string, unknown>) => toolRuleMatches(rule, "Agent", input, "deny");
  expect([agent("Agent(reviewer)", { subagent_type: "reviewer" }), agent("Agent(reviewer)", { subagent_type: "builder" }), agent("Agent(general-purpose)", {}), agent("Agent(reviewer)", {})]).toEqual([true, false, true, false]);
  const skill = (rule: string, name: string, kind: "allow" | "deny" = "deny") => toolRuleMatches(rule, "Skill", { skill: name }, kind);
  expect([skill("Skill(deploy)", "deploy"), skill("Skill(deploy)", "ops:deploy"), skill("Skill(ops:deploy)", "deploy"), skill("Skill(deploy)", "other")]).toEqual([true, true, true, false]);
  expect([skill("Skill(deploy)", "deploy", "allow"), skill("Skill(deploy)", "ops:deploy", "allow")]).toEqual([true, false]);
});
