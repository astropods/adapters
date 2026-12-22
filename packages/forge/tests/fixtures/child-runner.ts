import { spawn } from "bun";
import { fileURLToPath } from "node:url";
export async function runScenario(file: string, env: Record<string, string> = {}, timeoutMs = 15_000) {
  const proc = spawn({ cmd: ["bun", "run", fileURLToPath(new URL(`../scenarios/${file}`, import.meta.url))], env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  let result: any;
  for (const line of stdout.trim().split("\n").reverse()) { try { result = JSON.parse(line); break; } catch {} }
  return { stdout, stderr, exitCode, result };
}
