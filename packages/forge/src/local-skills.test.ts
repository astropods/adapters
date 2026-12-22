import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadLocalSkills, localSkill } from "./local-skills.js";

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });
describe("local plugin skills", () => {
  test("lists only requested skills, without their front matter", async () => {
    const root = await mkdtemp(join(tmpdir(), "skills-")); roots.push(root);
    const plugin = join(root, "factory");
    await mkdir(join(plugin, "skills", "one"), { recursive: true });
    await mkdir(join(plugin, "skills", "two"), { recursive: true });
    await writeFile(join(plugin, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: First skill\n---\nDo the first thing");
    await writeFile(join(plugin, "skills", "two", "SKILL.md"), "not selected");
    expect(loadLocalSkills({ plugins: [{ type: "local", path: plugin }], skills: ["factory:one"] }).map((skill) => [skill.qualified, skill.text, skill.description])).toEqual([["factory:one", "Do the first thing", "First skill"]]);
    expect(loadLocalSkills({ plugins: [{ type: "local", path: plugin }], skills: "all" }).map((skill) => skill.qualified)).toEqual(["factory:one", "factory:two"]);
    expect(localSkill({ plugins: [{ type: "local", path: plugin }] }, "factory:two").text).toBe("not selected");
  });
  test("unqualified and traversal names fail instead of loading another file", async () => {
    const root = await mkdtemp(join(tmpdir(), "skills-safe-")); roots.push(root);
    expect(() => loadLocalSkills({ plugins: [{ type: "local", path: join(root, "factory") }], skills: ["one"] })).toThrow("plugin:name");
    expect(() => loadLocalSkills({ plugins: [{ type: "local", path: join(root, "factory") }], skills: ["factory:../secret"] })).toThrow("unsafe");
  });
});
