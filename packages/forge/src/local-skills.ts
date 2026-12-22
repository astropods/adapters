import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { NormalizedOptions } from "./options.js";

/** `text` is what the model reads: the file without its front matter. */
export type LocalSkill = { name: string; qualified: string; plugin: string; description: string; text: string; path: string };
type Plugins = Pick<NormalizedOptions, "plugins">;
/** The skills the main agent may load, from the plugins' folders. */
export function loadLocalSkills(options: Pick<NormalizedOptions, "plugins" | "skills">): LocalSkill[] {
  const requested = options.skills === "all" ? [...folders(options)].flatMap(([plugin, root]) => skillNames(root).map((name) => `${plugin}:${name}`)) : options.skills ?? [];
  return [...new Set(requested)].map((name) => localSkill(options, name));
}
/** One skill by its `plugin:name`. */
export function localSkill(options: Plugins, qualified: string): LocalSkill {
  const separator = qualified.indexOf(":");
  if (separator < 1 || separator === qualified.length - 1) throw new Error(`Skill ${JSON.stringify(qualified)} must be named plugin:name`);
  const plugin = qualified.slice(0, separator);
  const name = qualified.slice(separator + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`Skill ${JSON.stringify(qualified)} has an unsafe name`);
  const root = folders(options).get(plugin);
  if (!root) throw new Error(`Skill ${qualified} has no local plugin named ${plugin}`);
  const path = join(root, "skills", name, "SKILL.md");
  const file = readFileSync(path, "utf8");
  if (!realpathSync(path).startsWith(`${realpathSync(join(root, "skills"))}${sep}`)) throw new Error(`Skill ${qualified} resolves outside its plugin`);
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(file);
  const description = /^description:\s*(.+)$/m.exec(front?.[1] ?? "")?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
  return { name, qualified, plugin, description: description || name, text: file.slice(front?.[0].length ?? 0).trim(), path: resolve(path) };
}
/** A plugin goes by the name of its folder. */
function folders({ plugins }: Plugins): Map<string, string> {
  return new Map((plugins ?? []).flatMap((plugin) => plugin.type === "local" && typeof plugin.path === "string" ? [[basename(plugin.path), plugin.path]] : []));
}
function skillNames(root: string): string[] {
  try { return readdirSync(join(root, "skills"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); }
  catch { return []; }
}
