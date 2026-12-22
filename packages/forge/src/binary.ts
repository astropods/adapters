import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { ForgeNotFoundError } from "./errors.js";

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Explicit option, then FORGE_BIN, then PATH. The given path is not realpath'd. */
export function resolveForgeBinary(options: { pathToForgeExecutable?: string } = {}): string {
  const explicit = options.pathToForgeExecutable ?? process.env.FORGE_BIN;
  if (explicit) {
    const path = isAbsolute(explicit) ? explicit : resolve(explicit);
    if (!path.endsWith(".js") && !executable(path)) {
      throw new ForgeNotFoundError(
        `forge executable is not runnable at ${JSON.stringify(path)}. ` +
          "Install forge (Node.js 22+) or pass options.pathToForgeExecutable / FORGE_BIN.",
      );
    }
    return path;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "forge");
    if (executable(candidate)) return candidate;
  }
  throw new ForgeNotFoundError(
    "Could not find the forge executable on PATH. @astropods/adapter-forge does not bundle forge; " +
      "install it with Node.js 22+, set FORGE_BIN, or pass options.pathToForgeExecutable.",
  );
}

export function forgePathEnvironment(forgePath: string, inherited = process.env.PATH ?? ""): string {
  const directory = isAbsolute(forgePath) ? join(forgePath, "..") : undefined;
  return directory ? `${directory}${delimiter}${inherited}` : inherited;
}
