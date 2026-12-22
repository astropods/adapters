import { accessSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ForgeNotFoundError } from "./errors.js";

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function command(name: string, path = process.env.PATH ?? ""): string | undefined {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (executable(candidate)) return candidate;
  }
  return undefined;
}

/** Explicit option, FORGE_BIN, node_modules, then PATH. The chosen path is not realpath'd. */
export function resolveForgeBinary(options: { pathToForgeExecutable?: string } = {}): string {
  const explicit = options.pathToForgeExecutable ?? process.env.FORGE_BIN;
  if (explicit) return checkedForge(explicit, "Install @postman-eng/forge (Node.js 22+), or pass options.pathToForgeExecutable / FORGE_BIN.");
  const local = installedForge();
  if (local) return local;
  const onPath = command("forge");
  if (onPath) return onPath;
  throw new ForgeNotFoundError(
    "Could not find forge. @astropods/adapter-forge does not bundle forge; install the optional " +
      "@postman-eng/forge peer, set FORGE_BIN, pass options.pathToForgeExecutable, or put forge on PATH (Node.js 22+).",
  );
}
function checkedForge(path: string, guidance: string): string {
  const absolute = isAbsolute(path) ? path : resolve(path);
  if ((!absolute.endsWith(".js") && !executable(absolute)) || (absolute.endsWith(".js") && !existsSync(absolute))) {
    throw new ForgeNotFoundError(`forge executable is not runnable at ${JSON.stringify(absolute)}. ${guidance}`);
  }
  return absolute;
}
function installedForge(): string | undefined {
  const roots = [process.cwd()];
  try { roots.push(dirname(fileURLToPath(import.meta.url))); } catch { /* non-URL runtimes */ }
  for (const root of roots) {
    try {
      const require = createRequire(join(root, "adapter-binary-resolver.cjs"));
      let packageDir: string | undefined;
      try { packageDir = dirname(require.resolve("@postman-eng/forge/package.json")); }
      catch { packageDir = dirname(require.resolve("@postman-eng/forge/dist/forge.js")); }
      const launcher = join(packageDir, "bin", "forge");
      if (executable(launcher)) return launcher;
      const entry = join(packageDir, "dist", "forge.js");
      if (existsSync(entry)) return entry;
    } catch { /* optional peer not installed at this resolution root */ }
  }
  return undefined;
}

export function forgePathEnvironment(forgePath: string, inherited = process.env.PATH ?? ""): string {
  const directory = isAbsolute(forgePath) ? dirname(forgePath) : undefined;
  return directory ? `${directory}${delimiter}${inherited}` : inherited;
}

/** Bun can run forge's launcher and dist/forge.js directly; no Node installation is required. */
/** @internal ACP uses this only for a direct forge.js entry. */
export function forgeJavaScriptRuntime(env: NodeJS.ProcessEnv): string {
  return env.FORGE_NODE ?? process.execPath;
}

export function forgeRuntimeEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (env.FORGE_NODE || command("node", env.PATH ?? "")) return env;
  const bun = command("bun", env.PATH ?? "");
  if (bun) env.FORGE_NODE = bun;
  return env;
}
