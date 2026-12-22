import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { NormalizedOptions } from "./options.js";

export const LOCAL_SKILLS_SERVER = "local_skills";
export type LocalSkill = { name: string; qualified: string; plugin: string; description: string; text: string; path: string };
export function loadLocalSkills(options: Pick<NormalizedOptions, "plugins" | "skills">): LocalSkill[] {
  const plugins = new Map<string, string>();
  for (const raw of options.plugins ?? []) {
    const plugin = raw as { type?: string; path?: string };
    if (plugin.type !== "local" || typeof plugin.path !== "string") continue;
    plugins.set(basename(plugin.path), plugin.path);
  }
  const requested = options.skills === "all"
    ? [...plugins].flatMap(([plugin, root]) => {
      try { return readdirSync(join(root, "skills"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `${plugin}:${entry.name}`); }
      catch { return []; }
    })
    : [...(options.skills ?? [])];
  const skills: LocalSkill[] = [];
  for (const qualified of new Set(requested)) {
    const separator = qualified.indexOf(":");
    if (separator < 1 || separator === qualified.length - 1) throw new Error(`Skill ${JSON.stringify(qualified)} must be named plugin:name`);
    const plugin = qualified.slice(0, separator);
    const name = qualified.slice(separator + 1);
    if (!/^[A-Za-z0-9_-]+$/.test(name) || name === "." || name === "..") throw new Error(`Skill ${JSON.stringify(qualified)} has an unsafe name`);
    const root = plugins.get(plugin);
    if (!root) throw new Error(`Skill ${qualified} has no local plugin named ${plugin}`);
    const path = join(root, "skills", name, "SKILL.md");
    const text = readFileSync(path, "utf8");
    const canonicalRoot = realpathSync(join(root, "skills"));
    const canonical = realpathSync(path);
    if (canonical !== canonicalRoot && !canonical.startsWith(`${canonicalRoot}${sep}`)) throw new Error(`Skill ${qualified} resolves outside its plugin`);
    skills.push({ name, qualified, plugin, description: skillDescription(text, name), text, path: resolve(path) });
  }
  return skills;
}
function skillDescription(text: string, fallback: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const description = /^description:\s*(.+)$/m.exec(front ?? "")?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
  return description || fallback;
}
function errorResult(message: string): CallToolResult { return { content: [{ type: "text", text: message }], isError: true }; }
